import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import {
  AgentRunnerKey,
  ApprovalPortKey,
  CommandRegistryKey,
  ModeServiceKey,
  ModelProviderKey,
  PermissionServiceKey,
  PolicyServiceKey,
  SessionServiceKey,
  ToolExecutorKey,
  type SlashCommandIo
} from "../../src/contracts/services.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import type { ModelRequest, ModelResponse } from "../../src/contracts/model.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createPluginBuilderPlugin } from "../../src/plugins/plugin-builder.ts";
import { createShellToolPlugin } from "../../src/plugins/tool-shell.ts";
import { createTuiApprovalPlugin, type ApprovalUiEvent } from "../../src/plugins/approval-tui.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { TuiRenderer, formatModelDisplayName } from "../../src/plugins/cli-tui/renderer.ts";
import { RawTuiInput } from "../../src/plugins/cli-tui/input.ts";

function createTestIo(): { io: SlashCommandIo; logs: string[] } {
  const logs: string[] = [];
  return {
    logs,
    io: {
      info: (msg) => logs.push(`[info] ${msg}`),
      warn: (msg) => logs.push(`[warn] ${msg}`),
      error: (msg) => logs.push(`[error] ${msg}`),
      raw: (line) => logs.push(line)
    }
  };
}

describe("Plan / Build 模式、终端命令与插件构建功能", () => {
  it("mode-manager 支持默认 build 模式与 toggleMode，且已精简移除 /mode /build /plan 命令", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      { plugin: createCommandsPlugin() },
      { plugin: createModeManagerPlugin() }
    ]);

    const modeService = runtime.getService(ModeServiceKey);
    const commands = runtime.getService(CommandRegistryKey);
    assert.equal(modeService.getMode(), "build");

    const observed: string[] = [];
    const disposeListener = modeService.onChange((m) => observed.push(m));

    modeService.setMode("plan");
    assert.equal(modeService.getMode(), "plan");
    assert.equal(modeService.toggleMode(), "build");
    assert.equal(modeService.getMode(), "build");
    assert.equal(modeService.toggleMode(), "plan");
    assert.deepEqual(observed, ["plan", "build", "plan"]);

    const { io } = createTestIo();
    assert.equal(await commands.execute("/mode toggle", process.cwd(), io), false);
    assert.equal(await commands.execute("/build", process.cwd(), io), false);
    assert.equal(await commands.execute("/plan", process.cwd(), io), false);

    disposeListener();
    await runtime.shutdown();
  });

  it("policy-mode 在 Plan 模式下拒绝写入与命令执行，切换到 Build 模式后放行并拦截高危命令", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      { plugin: createModeManagerPlugin(), config: { defaultMode: "plan" } },
      { plugin: createModePolicyPlugin() }
    ]);

    const modeService = runtime.getService(ModeServiceKey);
    const policy = runtime.getService(PolicyServiceKey);

    assert.equal((await policy.evaluate("read_file", { path: "README.md" })).decision, "allow");
    assert.equal((await policy.evaluate("inspect_plugin_contracts", {})).decision, "allow");

    const planWrite = await policy.evaluate("write_file", { path: "a.ts", content: "x" });
    assert.equal(planWrite.decision, "deny");
    assert.match(planWrite.reason ?? "", /Plan 只读模式/);

    const planShell = await policy.evaluate("run_command", { command: "echo hi" });
    assert.equal(planShell.decision, "deny");

    modeService.setMode("build");

    assert.equal(
      (await policy.evaluate("write_file", { path: "a.ts", content: "x" })).decision,
      "allow"
    );
    assert.equal(
      (await policy.evaluate("scaffold_plugin", { targetPath: "a.ts", pluginId: "demo" })).decision,
      "allow"
    );
    assert.equal(
      (await policy.evaluate("run_command", { command: "npm run typecheck" })).decision,
      "allow"
    );
    assert.equal(
      (await policy.evaluate("run_command", { command: "rm -rf /" })).decision,
      "deny"
    );
    assert.equal((await policy.evaluate("unknown_tool", {})).decision, "deny");

    await runtime.shutdown();
  });

  it("tool-shell 在 Build 模式下可执行受控命令并拦截越界 cwd", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build" } },
      { plugin: createModePolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createShellToolPlugin(), config: { rootDir: process.cwd() } }
    ]);

    const executor = runtime.getService(ToolExecutorKey);
    const okRes = await executor.execute({
      id: "sh-1",
      name: "run_command",
      rawArguments: JSON.stringify({ command: 'node -e "console.log(21 * 2)"' })
    });
    assert.equal(okRes.ok, true);
    const parsed = JSON.parse(okRes.output) as { exitCode: number; stdout: string };
    assert.equal(parsed.exitCode, 0);
    // 兼容外层终端开启 FORCE_COLOR 时 Node 对数字的 ANSI 着色
    const cleanStdout = parsed.stdout.replace(/\x1B\[[0-9;]*m/g, "").trim();
    assert.equal(cleanStdout, "42");

    const badCwdRes = await executor.execute({
      id: "sh-2",
      name: "run_command",
      rawArguments: JSON.stringify({ command: "echo hi", cwd: "../.." })
    });
    assert.equal(badCwdRes.ok, false);
    assert.match(badCwdRes.output, /权限拒绝/);

    await runtime.shutdown();
  });

  it("approval-tui 无 UI 监听时默认拒绝，有 UI 监听响应时返回对应结果", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([{ plugin: createTuiApprovalPlugin() }]);
    const approval = runtime.getService(ApprovalPortKey);

    const denied = await approval.requestApproval({
      toolName: "write_file",
      targetScope: "demo.ts",
      summary: "write demo",
      argsHash: "abc123"
    });
    assert.equal(denied, false);
    await runtime.shutdown();

    const uiResponderPlugin: PluginDefinition = {
      id: "ui-responder",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        ctx.on<ApprovalUiEvent>("ui:approval:request", (ev) => {
          ev.respond(ev.request.toolName === "write_file");
        });
      }
    };

    const runtime2 = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime2.startAll([
      { plugin: createTuiApprovalPlugin() },
      { plugin: uiResponderPlugin }
    ]);
    const approval2 = runtime2.getService(ApprovalPortKey);
    assert.equal(
      await approval2.requestApproval({
        toolName: "write_file",
        targetScope: "demo.ts",
        summary: "write demo",
        argsHash: "abc123"
      }),
      true
    );
    await runtime2.shutdown();
  });

  it("plugin-builder 在 Build 模式下可生成 native 与 dsh 插件", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "lineda-build-"));
    try {
      const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      await runtime.startAll([
        { plugin: createModeManagerPlugin(), config: { defaultMode: "plan" } },
        { plugin: createModePolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createPluginBuilderPlugin(), config: { rootDir: tempDir } }
      ]);

      const modeService = runtime.getService(ModeServiceKey);
      const executor = runtime.getService(ToolExecutorKey);

      const inspectRes = await executor.execute({
        id: "call-1",
        name: "inspect_plugin_contracts",
        rawArguments: "{}"
      });
      assert.equal(inspectRes.ok, true);
      assert.match(inspectRes.output, /"apiVersion": "1\.0"/);
      assert.match(inspectRes.output, /ModeServiceKey/);

      const deniedRes = await executor.execute({
        id: "call-2",
        name: "scaffold_plugin",
        rawArguments: JSON.stringify({ targetPath: "plugins/demo.ts", pluginId: "demo-tool" })
      });
      assert.equal(deniedRes.ok, false);
      assert.match(deniedRes.output, /Plan 只读模式/);

      modeService.setMode("build");

      const nativeRes = await executor.execute({
        id: "call-3",
        name: "scaffold_plugin",
        rawArguments: JSON.stringify({
          targetPath: "plugins/native-demo.ts",
          pluginId: "native-demo",
          style: "native",
          kind: "tool"
        })
      });
      assert.equal(nativeRes.ok, true);
      const nativeCode = await readFile(join(tempDir, "plugins/native-demo.ts"), "utf-8");
      assert.match(nativeCode, /PLUGIN_API_VERSION/);
      assert.match(nativeCode, /ToolRegistryKey/);
      assert.match(nativeCode, /ctx\.onDispose/);

      const dshRes = await executor.execute({
        id: "call-4",
        name: "scaffold_plugin",
        rawArguments: JSON.stringify({
          targetPath: "plugins/dsh-demo.ts",
          pluginId: "dsh-demo",
          style: "dsh",
          kind: "command"
        })
      });
      assert.equal(dshRes.ok, true);
      const dshCode = await readFile(join(tempDir, "plugins/dsh-demo.ts"), "utf-8");
      assert.match(dshCode, /export const name = "dsh-demo"/);
      assert.match(dshCode, /export const inject = \["commands"\]/);
      assert.match(dshCode, /ctx\.effect/);

      await runtime.shutdown();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("agent-loop 在 Build 模式下向模型注入 Build 提示词且不污染会话历史", async () => {
    const capturedRequests: ModelRequest[] = [];
    const spyModelPlugin: PluginDefinition = {
      id: "model-spy",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ModelProviderKey],
      activate(ctx) {
        ctx.provide(ModelProviderKey, {
          name: "spy-model",
          async complete(req: ModelRequest): Promise<ModelResponse> {
            capturedRequests.push(req);
            return { content: "ok", finishReason: "stop" };
          }
        });
      }
    };

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      { plugin: spyModelPlugin },
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build" } },
      { plugin: createModePolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() }
    ]);

    const runner = runtime.getService(AgentRunnerKey);
    const session = runtime.getService(SessionServiceKey);

    await runner.runTurn("帮我新建一个插件");

    assert.equal(capturedRequests.length, 1);
    assert.equal(capturedRequests[0]!.messages[0]!.role, "system");
    assert.match(capturedRequests[0]!.messages[0]!.content, /Build 模式/);
    assert.equal(
      session.getHistory().some((m) => m.content.includes("当前处于 LinEDA Build 模式")),
      false
    );

    await runtime.shutdown();
  });

  it("TuiRenderer 与 RawTuiInput 支持 Plan 蓝 / Build 紫主题切换与 Tab 切换", () => {
    const writes: string[] = [];
    const renderer = new TuiRenderer(
      {
        isTTY: true,
        columns: 100,
        rows: 24,
        write: (text) => writes.push(text)
      },
      false
    );

    assert.equal(formatModelDisplayName("XfyunSpark:spark-x2.6-4b"), "Spark X2.6 4b");
    assert.equal(formatModelDisplayName("DeepSeek:deepseek-chat"), "DeepSeek Chat");

    renderer.renderBanner({
      modelName: "mock-v1",
      cwd: "E:\\LinEDA",
      toolNames: ["read_file", "write_file", "run_command"],
      sessionCount: 0,
      mode: "plan"
    });
    assert.match(writes.join(""), /Plan · Mock V1 · 默认/);
    assert.match(writes.join(""), /tab mode/);

    writes.length = 0;
    renderer.setMode("build");
    assert.match(writes.join(""), /Build · Mock V1 · 默认/);

    writes.length = 0;
    renderer.setModelName("GLM:glm-4.6", "enabled");
    assert.match(writes.join(""), /Build · GLM 4\.6 · 思考: 开启/);

    // 欢迎页执行命令输出提示时不应强制跳转到会话页面
    writes.length = 0;
    renderer.renderInfo("当前权限档位: ask");
    const welcomeOut = writes.join("");
    assert.match(welcomeOut, /当前权限档位: ask/);
    assert.doesNotMatch(welcomeOut, /New Session/);

    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;
    let toggled = 0;
    let busy = false;
    const rawInput = new RawTuiInput(fakeStdin, {
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      isBusy: () => busy,
      onModeToggle: () => {
        toggled += 1;
      }
    });

    rawInput.start();
    fakeStdin.emit("keypress", undefined, { name: "tab" });
    fakeStdin.emit("keypress", "a", { name: "a" });
    busy = true;
    fakeStdin.emit("keypress", undefined, { name: "tab" });
    rawInput.stop();

    assert.equal(toggled, 2);

    const colorWrites: string[] = [];
    const colorRenderer = new TuiRenderer(
      {
        isTTY: true,
        columns: 100,
        rows: 24,
        write: (text) => colorWrites.push(text)
      },
      true
    );
    colorRenderer.renderBanner({
      modelName: "mock-v1",
      cwd: "E:\\LinEDA",
      toolNames: ["read_file"],
      sessionCount: 0,
      mode: "plan"
    });
    assert.match(colorWrites.join(""), /\x1b\[38;5;75/);
    assert.doesNotMatch(colorWrites.join(""), /\x1b\[38;5;141/);

    colorWrites.length = 0;
    colorRenderer.setMode("build");
    assert.match(colorWrites.join(""), /\x1b\[38;5;141/);
    assert.doesNotMatch(colorWrites.join(""), /\x1b\[38;5;75/);

    // 历史 turn_summary 冻结输出时的模式名称与颜色，不随后续模式切换而改变
    colorRenderer.appendUserMessage("hi");
    colorRenderer.onTurnEnd({ status: "completed", steps: 1, toolCallsExecuted: 0, mode: "build" });
    colorWrites.length = 0;
    colorRenderer.setMode("plan");
    const afterSwitch = colorWrites.join("");
    assert.match(afterSwitch, /\x1b\[38;5;141mBuild\x1b\[0m/);
    assert.match(afterSwitch, /\x1b\[38;5;75mPlan\x1b\[0m/);
  });

  it("configs/build-tui.json 可通过 startFromAppConfig 正常装配并默认进入 Build 模式", async () => {
    const raw = await readFile("configs/build-tui.json", "utf-8");
    const runtime = await startFromAppConfig(JSON.parse(raw), {
      includeCli: false,
      silentLogger: true
    });
    const modeService = runtime.getService(ModeServiceKey);
    const permissionService = runtime.getService(PermissionServiceKey);
    assert.equal(modeService.getMode(), "build");
    assert.equal(permissionService.getPermissionMode(), "ask");
    await runtime.shutdown();
  });

  it("PermissionService 支持 /perm 命令与四档审批策略 (ask / auto-safe / allow-all / deny-all)", async () => {
    let approvalCalls = 0;
    let nextApprovalResult = true;
    const mockApprovalPlugin: PluginDefinition = {
      id: "test-mock-approval",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ApprovalPortKey],
      activate(ctx) {
        ctx.provide(ApprovalPortKey, {
          async requestApproval() {
            approvalCalls += 1;
            return nextApprovalResult;
          }
        });
      }
    };

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      { plugin: createCommandsPlugin() },
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "ask" } },
      { plugin: mockApprovalPlugin },
      { plugin: createModePolicyPlugin() }
    ]);

    const permission = runtime.getService(PermissionServiceKey);
    const policy = runtime.getService(PolicyServiceKey);
    const commands = runtime.getService(CommandRegistryKey);
    const { io } = createTestIo();

    // 1. ask 模式：write_file 与 run_command 都需要审批
    assert.equal(permission.getPermissionMode(), "ask");
    assert.equal((await policy.evaluate("write_file", { path: "a.ts", content: "1" })).decision, "allow");
    assert.equal(approvalCalls, 1);
    nextApprovalResult = false;
    assert.equal((await policy.evaluate("run_command", { command: "git status" })).decision, "deny");
    assert.equal(approvalCalls, 2);

    // 2. auto-safe 模式：write_file 与安全只读命令自动放行，未知命令仍询问
    assert.equal(await commands.execute("/perm auto-safe", process.cwd(), io), true);
    assert.equal(permission.getPermissionMode(), "auto-safe");
    assert.equal((await policy.evaluate("write_file", { path: "a.ts", content: "1" })).decision, "allow");
    assert.equal((await policy.evaluate("run_command", { command: "git status" })).decision, "allow");
    assert.equal(approvalCalls, 2); // 未触发弹窗
    nextApprovalResult = false;
    assert.equal((await policy.evaluate("run_command", { command: "node custom.js" })).decision, "deny");
    assert.equal(approvalCalls, 3);

    // 3. allow-all 模式：普通命令自动放行，高危命令依然拦截
    assert.equal(await commands.execute("/perm next", process.cwd(), io), true);
    assert.equal(permission.getPermissionMode(), "allow-all");
    assert.equal((await policy.evaluate("run_command", { command: "node custom.js" })).decision, "allow");
    assert.equal(approvalCalls, 3);
    assert.equal((await policy.evaluate("run_command", { command: "rm -rf /" })).decision, "deny");

    // 4. deny-all 模式：拦截写入与命令，仅放行只读工具
    assert.equal(await commands.execute("/perm deny-all", process.cwd(), io), true);
    assert.equal((await policy.evaluate("read_file", { path: "README.md" })).decision, "allow");
    assert.equal((await policy.evaluate("write_file", { path: "a.ts", content: "1" })).decision, "deny");
    assert.equal((await policy.evaluate("run_command", { command: "git status" })).decision, "deny");

    await runtime.shutdown();
  });

  it("无参数执行 /perm 在存在 DialogService 时弹出权限档位选择弹窗", async () => {
    const { createDialogSelectorPlugin } = await import("../../src/plugins/dialog-selector.ts");
    const { DialogServiceKey } = await import("../../src/contracts/services.ts");
    const runtime = new PluginRuntime();
    await runtime.startAll([
      { plugin: createCommandsPlugin() as PluginDefinition<unknown> },
      { plugin: createDialogSelectorPlugin() as PluginDefinition<unknown> },
      {
        plugin: createModeManagerPlugin() as PluginDefinition<unknown>,
        config: { defaultMode: "build", defaultPermission: "ask" }
      }
    ]);

    const commands = runtime.getService(CommandRegistryKey);
    const dialog = runtime.getService(DialogServiceKey);
    const permission = runtime.getService(PermissionServiceKey);
    const infos: string[] = [];
    const io = {
      info: (m: string) => infos.push(m),
      warn: () => {},
      error: () => {},
      raw: () => {}
    };

    assert.equal(await commands.execute("/perm", process.cwd(), io), true);
    assert.equal(dialog.isModalOpen(), true);
    const items = dialog.getRenderState?.()?.items ?? [];
    const autoSafeIdx = items.findIndex((i) => i.id === "auto-safe");
    assert.ok(autoSafeIdx >= 0);
    dialog.handleSelectItem?.(autoSafeIdx, items[autoSafeIdx]!);
    assert.equal(dialog.isModalOpen(), false);
    assert.equal(permission.getPermissionMode(), "auto-safe");
    assert.equal(infos.length, 0);

    await runtime.shutdown();
  });
});
