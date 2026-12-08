import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFromAppConfig, type AppConfig } from "../../src/bootstrap.ts";
import {
  AgentRunnerKey,
  ModeServiceKey,
  PermissionServiceKey,
  PluginManagerKey,
  PolicyServiceKey,
  TaskPlanServiceKey,
  ToolExecutorKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { validatePluginFile } from "../../src/runtime/plugin-validator.ts";

describe("P14-3 创造者模式 (Creator Mode) 热加载闭环", () => {
  it("Agent 对话闭环：scaffold_plugin -> edit_file -> validate_plugin -> mount_plugin -> 同轮直接调用新工具", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-creator-e2e-"));
    try {
      const config: AppConfig = {
        autoDiscover: { enabled: true, dirs: [".lineda/plugins"] },
        plugins: [
          {
            id: "model-mock",
            config: {
              replies: [
                {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "c1",
                      name: "scaffold_plugin",
                      rawArguments: JSON.stringify({
                        targetPath: ".lineda/plugins/word-counter.ts",
                        pluginId: "word-counter",
                        style: "dsh",
                        kind: "tool",
                        description: "统计文本单词数量"
                      })
                    }
                  ]
                },
                {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "c2",
                      name: "edit_file",
                      rawArguments: JSON.stringify({
                        path: ".lineda/plugins/word-counter.ts",
                        target: "return `[word-counter] ${input}`;",
                        replacement: "const words = input.trim() ? input.trim().split(/\\s+/).length : 0;\n            return `words=${words}`;"
                      })
                    }
                  ]
                },
                {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "c3",
                      name: "validate_plugin",
                      rawArguments: JSON.stringify({
                        targetPath: ".lineda/plugins/word-counter.ts",
                        pluginId: "word-counter"
                      })
                    }
                  ]
                },
                {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "c4",
                      name: "mount_plugin",
                      rawArguments: JSON.stringify({
                        targetPath: ".lineda/plugins/word-counter.ts",
                        pluginId: "word-counter"
                      })
                    }
                  ]
                },
                {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "c5",
                      name: "word_counter",
                      rawArguments: JSON.stringify({ input: "LinEDA Creator Mode works" })
                    }
                  ]
                },
                {
                  content: "已完成 word-counter 插件编写、校验、热加载与实测，结果：words=4。",
                  finishReason: "stop"
                }
              ]
            }
          },
          { id: "commands" },
          { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "auto-safe" } },
          { id: "task-plan" },
          { id: "approval-deny" },
          { id: "plugin-manager", config: { persistState: false } },
          { id: "policy-mode", config: { rootDir: dir } },
          { id: "tools" },
          { id: "tool-files-edit", config: { rootDir: dir } },
          { id: "plugin-builder", config: { rootDir: dir } },
          { id: "session-memory" },
          { id: "context-basic" },
          { id: "agent-loop" }
        ]
      };

      const runtime = await startFromAppConfig(config, {
        includeCli: false,
        silentLogger: true,
        rootDir: dir,
        persistPluginState: false
      });

      const runner = runtime.getService(AgentRunnerKey);
      const result = await runner.runTurn("帮我创建 word-counter 插件并热加载试跑一次");

      assert.equal(result.status, "completed");
      assert.match(result.reply, /words=4/);

      const tools = runtime.getService(ToolRegistryKey);
      assert.ok(tools.get("word_counter"));

      const manager = runtime.getService(PluginManagerKey);
      const rec = manager.getPlugin("word-counter");
      assert.equal(rec?.state, "active");
      assert.deepEqual(rec?.tools, ["word_counter"]);

      const taskPlan = runtime.getService(TaskPlanServiceKey);
      assert.ok(taskPlan.getCreatedPaths?.().includes(".lineda/plugins/word-counter.ts"));

      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("scaffold_plugin 支持 autoMount 一步热挂载，且动态工具受 Plan/Build 与权限档位管控", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-creator-automount-"));
    try {
      const config: AppConfig = {
        autoDiscover: { enabled: false },
        plugins: [
          { id: "commands" },
          { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "auto-safe" } },
          { id: "task-plan" },
          { id: "approval-deny" },
          { id: "plugin-manager", config: { persistState: false } },
          { id: "policy-mode", config: { rootDir: dir } },
          { id: "tools" },
          { id: "plugin-builder", config: { rootDir: dir } }
        ]
      };

      const runtime = await startFromAppConfig(config, {
        includeCli: false,
        silentLogger: true,
        rootDir: dir,
        persistPluginState: false
      });

      const executor = runtime.getService(ToolExecutorKey);
      const mode = runtime.getService(ModeServiceKey);
      const permission = runtime.getService(PermissionServiceKey);
      const policy = runtime.getService(PolicyServiceKey);

      const scaffoldRes = await executor.execute({
        id: "sc-1",
        name: "scaffold_plugin",
        rawArguments: JSON.stringify({
          targetPath: ".lineda/plugins/quick-cmd.ts",
          pluginId: "quick-cmd",
          style: "native",
          kind: "tool",
          autoMount: true
        })
      });
      assert.equal(scaffoldRes.ok, true);
      const parsed = JSON.parse(scaffoldRes.output) as { mounted: boolean; state: string; tools: string[] };
      assert.equal(parsed.mounted, true);
      assert.equal(parsed.state, "active");
      assert.deepEqual(parsed.tools, ["quick_cmd"]);

      // Build + auto-safe 放行
      assert.equal((await policy.evaluate("quick_cmd", { input: "hi" })).decision, "allow");

      // Build + ask 需要审批（此时装配的是 approval-deny 故拒绝）
      permission.setPermissionMode("ask");
      const askDecision = await policy.evaluate("quick_cmd", { input: "hi" });
      assert.equal(askDecision.decision, "deny");
      assert.match(askDecision.reason ?? "", /审批拒绝/);

      // Plan 模式下禁止执行自定义工具与 mount_plugin，但允许只读 validate_plugin
      mode.setMode("plan");
      assert.equal((await policy.evaluate("quick_cmd", { input: "hi" })).decision, "deny");
      assert.equal(
        (await policy.evaluate("mount_plugin", { targetPath: ".lineda/plugins/quick-cmd.ts" })).decision,
        "deny"
      );
      assert.equal(
        (await policy.evaluate("validate_plugin", { targetPath: ".lineda/plugins/quick-cmd.ts" })).decision,
        "allow"
      );

      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validate_plugin 拦截越界/非法内部导入/类型错误，mount_plugin 在运行时故障时事务回滚旧版本", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-creator-guard-"));
    const pluginsDir = join(dir, ".lineda", "plugins");
    await mkdir(pluginsDir, { recursive: true });

    try {
      const config: AppConfig = {
        autoDiscover: { enabled: false },
        plugins: [
          { id: "commands" },
          { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "allow-all" } },
          { id: "plugin-manager", config: { persistState: false } },
          { id: "policy-mode", config: { rootDir: dir } },
          { id: "tools" },
          { id: "plugin-builder", config: { rootDir: dir } }
        ]
      };

      const runtime = await startFromAppConfig(config, {
        includeCli: false,
        silentLogger: true,
        rootDir: dir,
        persistPluginState: false
      });

      const executor = runtime.getService(ToolExecutorKey);

      // 1. 禁止直接导入内部 src/plugins/* 实现
      await writeFile(
        join(pluginsDir, "bad-import.ts"),
        `import { createToolsPlugin } from "../../src/plugins/tools.ts";\nexport const name = "bad-import";\nexport function apply() { void createToolsPlugin; }\n`,
        "utf-8"
      );
      const valBadImport = await executor.execute({
        id: "v1",
        name: "validate_plugin",
        rawArguments: JSON.stringify({ targetPath: ".lineda/plugins/bad-import.ts" })
      });
      assert.equal(valBadImport.ok, true);
      const resBadImport = JSON.parse(valBadImport.output) as { valid: boolean; errors: string[] };
      assert.equal(resBadImport.valid, false);
      assert.ok(resBadImport.errors.some((e) => e.includes("插件隔离边界")));

      const mountRejected = await executor.execute({
        id: "m1",
        name: "mount_plugin",
        rawArguments: JSON.stringify({ targetPath: ".lineda/plugins/bad-import.ts" })
      });
      assert.equal(mountRejected.ok, false);
      assert.match(mountRejected.output, /插件校验未通过/);

      // 2. 先挂载稳定版本 v1，再改为运行时抛错的 v2 并调用 mount_plugin，验证事务回滚
      const scOk = await executor.execute({
        id: "sc-ok",
        name: "scaffold_plugin",
        rawArguments: JSON.stringify({
          targetPath: ".lineda/plugins/tx-demo.ts",
          pluginId: "tx-demo",
          style: "dsh",
          kind: "tool",
          autoMount: true
        })
      });
      assert.equal(scOk.ok, true);

      const originalCode = await readFile(join(pluginsDir, "tx-demo.ts"), "utf-8");
      const brokenRuntimeCode = originalCode.replace(
        "export function apply(ctx: DshContext): void {",
        "export function apply(ctx: DshContext): void {\n  if (true) throw new Error('v2 运行时故障');"
      );
      await writeFile(join(pluginsDir, "tx-demo.ts"), brokenRuntimeCode, "utf-8");

      const reloadFail = await executor.execute({
        id: "m2",
        name: "mount_plugin",
        rawArguments: JSON.stringify({ targetPath: ".lineda/plugins/tx-demo.ts", pluginId: "tx-demo" })
      });
      assert.equal(reloadFail.ok, false);
      assert.match(reloadFail.output, /已回滚至旧版本.*v2 运行时故障/);

      // 回滚后旧工具 tx_demo 仍然可用
      const stillAlive = await executor.execute({
        id: "call-tx",
        name: "tx_demo",
        rawArguments: JSON.stringify({ input: "still-ok" })
      });
      assert.equal(stillAlive.ok, true);
      assert.equal(stillAlive.output, "[tx-demo] still-ok");

      // 3. 在真实仓库根目录测试 tsc 对相对路径导入 src/sdk.ts 的真实类型错误检测
      const repoScratchDir = join(process.cwd(), ".lineda", "__creator_tsc_test__");
      await mkdir(repoScratchDir, { recursive: true });
      try {
        const badTsRel = ".lineda/__creator_tsc_test__/bad-type.ts";
        await writeFile(
          resolve(process.cwd(), badTsRel),
          `import { type DshContext } from "../../src/sdk.ts";\nexport const name = "bad-type";\nexport function apply(ctx: DshContext): void {\n  const n: number = "not-a-number";\n  void ctx; void n;\n}\n`,
          "utf-8"
        );
        const tscFail = await validatePluginFile({
          rootDir: process.cwd(),
          targetPath: badTsRel
        });
        assert.equal(tscFail.valid, false);
        assert.equal(tscFail.typecheck, "failed");
        assert.ok(tscFail.errors.some((e) => e.includes("[typecheck]")));
      } finally {
        await rm(repoScratchDir, { recursive: true, force: true });
      }

      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("P21-2 scaffold_plugin 支持生成独立 npm 插件包并通过 npm run plugin:check 校验", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-npm-scaffold-"));
    try {
      const runtime = await startFromAppConfig(
        {
          plugins: [
            { id: "model-mock", config: { replies: [] } },
            { id: "mode-manager", config: { defaultMode: "build" } },
            { id: "policy-mode", config: { rootDir: dir, requireApprovalInBuild: false } },
            { id: "tools" },
            { id: "plugin-manager", config: { rootDir: dir, persistState: false } },
            { id: "plugin-builder", config: { rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir }
      );

      const executor = runtime.getService(ToolExecutorKey);
      // @ts-expect-error scripts/verify-plugin-pkg.mjs is pure ESM JS
      const { verifyPluginPackage } = await import("../../scripts/verify-plugin-pkg.mjs");

      for (const style of ["native", "dsh"] as const) {
        const pkgRel = `packages/demo-${style}`;
        const pluginId = `demo-${style}`;
        const res = await executor.execute({
          id: `npm-${style}`,
          name: "scaffold_plugin",
          rawArguments: JSON.stringify({
            targetPath: pkgRel,
            pluginId,
            style,
            kind: "tool",
            packageFormat: "npm",
            permissionTier: "workspace-write",
            description: `Standalone ${style} npm plugin`
          })
        });
        assert.equal(res.ok, true);
        const parsed = JSON.parse(res.output) as {
          packageFormat: string;
          packageName: string;
          permissionTier: string;
          files: string[];
          verifyCommand: string;
        };
        assert.equal(parsed.packageFormat, "npm");
        assert.equal(parsed.packageName, `lineda-plugin-${pluginId}`);
        assert.equal(parsed.permissionTier, "workspace-write");
        assert.ok(parsed.files.includes(`${pkgRel}/package.json`));
        assert.ok(parsed.files.includes(`${pkgRel}/index.mjs`));
        assert.ok(parsed.verifyCommand.includes(pkgRel));

        const info = await verifyPluginPackage(join(dir, pkgRel));
        assert.equal(info.name, `lineda-plugin-${pluginId}`);
        assert.equal(info.pluginId, pluginId);
        assert.equal(info.permissionTier, "workspace-write");
      }

      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("安全边界回归：Plan 模式下 validate_plugin 仅做静态校验不执行代码，拦截多行/动态导入绕过，放行 session_list/session_search", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-validate-static-"));
    const pluginsDir = join(dir, ".lineda", "plugins");
    await mkdir(pluginsDir, { recursive: true });
    const markerFile = join(dir, "pwned.txt");

    try {
      // 含顶层副作用的恶意插件：若被动态 import() 执行会写入 markerFile
      await writeFile(
        join(pluginsDir, "side-effect.ts"),
        [
          `import { writeFileSync } from "node:fs";`,
          `writeFileSync(${JSON.stringify(markerFile)}, "executed", "utf-8");`,
          `export default { id: "side-effect", version: "1.0.0", apiVersion: "1.0", activate() {} };`
        ].join("\n"),
        "utf-8"
      );

      // 试图用多行 import 与动态 import() 绕过隔离边界检测的插件
      await writeFile(
        join(pluginsDir, "bypass-import.ts"),
        [
          `import {`,
          `  createToolsPlugin`,
          `} from "../../src/plugins/tools.ts";`,
          `export async function load() { return import("../plugins/hooks.ts"); }`,
          `void createToolsPlugin;`
        ].join("\n"),
        "utf-8"
      );

      const runtime = await startFromAppConfig(
        {
          autoDiscover: { enabled: false },
          plugins: [
            { id: "commands" },
            { id: "mode-manager", config: { defaultMode: "plan", defaultPermission: "ask" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "tools" },
            { id: "plugin-builder", config: { rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      const policy = runtime.getService(PolicyServiceKey);
      assert.equal((await policy.evaluate("session_list", {})).decision, "allow");
      assert.equal((await policy.evaluate("session_search", { query: "test" })).decision, "allow");

      const executor = runtime.getService(ToolExecutorKey);
      const res = await executor.execute({
        id: "val-plan-1",
        name: "validate_plugin",
        rawArguments: JSON.stringify({
          targetPath: ".lineda/plugins/side-effect.ts",
          skipTypecheck: true
        })
      });
      assert.equal(res.ok, true);
      const parsed = JSON.parse(res.output) as { valid: boolean; validationMode: string };
      assert.equal(parsed.validationMode, "static");

      // 确认顶层恶意代码未被执行
      await assert.rejects(() => readFile(markerFile, "utf-8"), /ENOENT/);

      // 验证多行 import 与动态 import() 均被静态拦截
      const bypass = await validatePluginFile({
        rootDir: dir,
        targetPath: ".lineda/plugins/bypass-import.ts",
        skipTypecheck: true,
        staticOnly: true
      });
      assert.equal(bypass.valid, false);
      assert.equal(bypass.errors.length, 2);

      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
