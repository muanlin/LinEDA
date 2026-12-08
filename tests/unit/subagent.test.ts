import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import type { ModelProvider, ModelRequest, ModelResponse } from "../../src/contracts/model.ts";
import {
  CommandRegistryKey,
  ContextBuilderKey,
  DialogServiceKey,
  ModelProviderKey,
  SessionServiceKey,
  SubagentServiceKey,
  ToolExecutorKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createJsonlSessionPlugin } from "../../src/plugins/storage-jsonl.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createDialogSelectorPlugin } from "../../src/plugins/dialog-selector.ts";
import { createSubagentPlugin } from "../../src/plugins/subagent.ts";

function createScriptedModelPlugin(
  handler: (req: ModelRequest, callIndex: number) => Promise<ModelResponse> | ModelResponse
): PluginDefinition {
  let count = 0;
  const provider: ModelProvider = {
    name: "scripted-mock",
    async complete(req) {
      count += 1;
      return await handler(req, count);
    }
  };
  return {
    id: "scripted-model",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],
    activate(ctx) {
      ctx.provide(ModelProviderKey, provider);
    }
  };
}

describe("P15-1 子代理编排服务 (SubagentServiceKey)", () => {
  it("1. 隔离模式 (isolated)：子代理多轮工具调用不污染主会话历史", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createScriptedModelPlugin((_req, idx) => {
            if (idx === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [{ id: "tc_1", name: "echo_ro", rawArguments: '{"msg":"hi"}' }]
              };
            }
            return { content: "子代理完成", finishReason: "stop" };
          })
        },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "main-sys" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createModeManagerPlugin(), config: { defaultMode: "plan" } },
        {
          plugin: createModePolicyPlugin(),
          config: { rootDir: process.cwd(), readOnlyTools: ["echo_ro"] }
        },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin(), config: { readOnlyTools: ["echo_ro"] } }
      ]);

      const registry = runtime.getService(ToolRegistryKey);
      registry.register({
        name: "echo_ro",
        description: "只读测试工具",
        parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
        async execute(args) {
          return `echo:${String(args["msg"])}`;
        }
      });

      const session = runtime.getService(SessionServiceKey);
      session.append({ role: "user", content: "主会话消息" });
      const beforeLen = session.getHistory().length;

      const subagent = runtime.getService(SubagentServiceKey);
      const record = await subagent.spawn({ task: "执行只读调研", role: "researcher" });

      assert.equal(record.status, "completed");
      assert.equal(record.reply, "子代理完成");
      assert.equal(record.steps, 2);
      assert.equal(record.toolCallsExecuted, 1);
      assert.equal(session.getHistory().length, beforeLen);
    } finally {
      await runtime.shutdown();
    }
  });

  it("2. 分叉模式 (fork)：继承前缀切片并补齐未闭合 toolCalls，主会话保持不变", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-subagent-fork-"));
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      let seenMessagesCount = 0;
      await runtime.startAll([
        {
          plugin: createScriptedModelPlugin((req) => {
            seenMessagesCount = req.messages.length;
            return { content: "分叉完成", finishReason: "stop" };
          })
        },
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir, sessionId: "parent-s", systemPrompt: "sys" }
        },
        { plugin: createBasicContextPlugin() },
        { plugin: createModeManagerPlugin(), config: { defaultMode: "plan" } },
        { plugin: createModePolicyPlugin(), config: { rootDir: dir } },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin() }
      ]);

      const session = runtime.getService(SessionServiceKey);
      session.append({ role: "user", content: "q1" });
      session.append({
        role: "assistant",
        content: "",
        toolCalls: [{ id: "unclosed_1", name: "list_files", rawArguments: "{}" }]
      });
      session.append({ role: "tool", toolCallId: "unclosed_1", content: "ok" });

      const subagent = runtime.getService(SubagentServiceKey);
      const record = await subagent.spawn({
        task: "基于历史继续",
        mode: "fork",
        forkUpToIndex: 2
      });

      assert.equal(record.status, "completed");
      assert.equal(session.getSessionId?.(), "parent-s");
      assert.ok(seenMessagesCount >= 4);
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("3. 并行调度 (spawnParallel)：受 maxConcurrency=2 限制且全部有序返回", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    let currentRunning = 0;
    let maxObserved = 0;
    try {
      await runtime.startAll([
        {
          plugin: createScriptedModelPlugin(async (req) => {
            currentRunning += 1;
            maxObserved = Math.max(maxObserved, currentRunning);
            await new Promise((r) => setTimeout(r, 25));
            currentRunning -= 1;
            const last = req.messages[req.messages.length - 1]?.content ?? "";
            return { content: `done:${last}`, finishReason: "stop" };
          })
        },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createModePolicyPlugin(), config: { rootDir: process.cwd() } },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin(), config: { maxConcurrency: 2 } }
      ]);

      const subagent = runtime.getService(SubagentServiceKey);
      const results = await subagent.spawnParallel([
        { task: "t1" },
        { task: "t2" },
        { task: "t3" }
      ]);

      assert.equal(results.length, 3);
      assert.ok(maxObserved <= 2, `期望最大并发 <= 2，实际 ${maxObserved}`);
      assert.equal(results[0]?.reply, "done:t1");
      assert.equal(results[1]?.reply, "done:t2");
      assert.equal(results[2]?.reply, "done:t3");
    } finally {
      await runtime.shutdown();
    }
  });

  it("4. 共享预算耗尽：累计步数超过 maxSharedStepsPerTurn 时返回 budget_exhausted", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createScriptedModelPlugin(() => ({
            content: "",
            finishReason: "tool_calls",
            toolCalls: [{ id: "tc", name: "noop_ro", rawArguments: "{}" }]
          }))
        },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        {
          plugin: createModePolicyPlugin(),
          config: { rootDir: process.cwd(), readOnlyTools: ["noop_ro"] }
        },
        { plugin: createToolsPlugin() },
        {
          plugin: createSubagentPlugin(),
          config: { maxSharedStepsPerTurn: 3, defaultMaxSteps: 10, readOnlyTools: ["noop_ro"] }
        }
      ]);

      runtime.getService(ToolRegistryKey).register({
        name: "noop_ro",
        description: "noop",
        parameters: { type: "object", properties: {}, required: [] },
        async execute() {
          return "ok";
        }
      });

      const subagent = runtime.getService(SubagentServiceKey);
      const r1 = await subagent.spawn({ task: "consume 2", budget: { maxSteps: 2 } });
      assert.equal(r1.status, "budget_exhausted");
      assert.equal(r1.steps, 2);

      const r2 = await subagent.spawn({ task: "consume remaining", budget: { maxSteps: 5 } });
      assert.equal(r2.status, "budget_exhausted");
      assert.equal(r2.steps, 1);
    } finally {
      await runtime.shutdown();
    }
  });

  it("5. 父子取消传播：父级 AbortSignal 触发后在途子代理立即返回 cancelled", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createScriptedModelPlugin(
            (req) =>
              new Promise((_resolve, reject) => {
                req.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                  once: true
                });
              })
          )
        },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createModePolicyPlugin(), config: { rootDir: process.cwd() } },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin() }
      ]);

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 20);
      const res = await runtime.getService(SubagentServiceKey).spawn({ task: "slow" }, ac.signal);
      assert.equal(res.status, "cancelled");
    } finally {
      await runtime.shutdown();
    }
  });

  it("6. 递归深度保护：超出 maxDepth 时拒绝派生", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createScriptedModelPlugin(() => ({ content: "ok", finishReason: "stop" })) },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createModePolicyPlugin(), config: { rootDir: process.cwd() } },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin(), config: { maxDepth: 1 } }
      ]);

      const subagent = runtime.getService(SubagentServiceKey);
      const first = await subagent.spawn({ task: "level 1" });
      assert.equal(first.depth, 1);

      await assert.rejects(
        () => subagent.spawn({ task: "level 2", parentRunId: first.runId }),
        /嵌套深度/
      );
    } finally {
      await runtime.shutdown();
    }
  });

  it("7. Plan 模式只读收窄：即使传入 write_tool 也会被过滤且执行被拒绝", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      let exposedTools: string[] = [];
      await runtime.startAll([
        {
          plugin: createScriptedModelPlugin((req) => {
            exposedTools = (req.tools ?? []).map((t) => t.name);
            return { content: "only-ro", finishReason: "stop" };
          })
        },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createModeManagerPlugin(), config: { defaultMode: "plan" } },
        {
          plugin: createModePolicyPlugin(),
          config: { rootDir: process.cwd(), readOnlyTools: ["ro_tool"], buildTools: ["wr_tool"] }
        },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin(), config: { readOnlyTools: ["ro_tool"] } }
      ]);

      const registry = runtime.getService(ToolRegistryKey);
      registry.register({
        name: "ro_tool",
        description: "ro",
        parameters: { type: "object", properties: {}, required: [] },
        async execute() {
          return "ro";
        }
      });
      registry.register({
        name: "wr_tool",
        description: "wr",
        parameters: { type: "object", properties: {}, required: [] },
        async execute() {
          return "wr";
        }
      });

      const res = await runtime.getService(SubagentServiceKey).spawn({
        task: "try write",
        allowedTools: ["ro_tool", "wr_tool"]
      });
      assert.equal(res.status, "completed");
      assert.deepEqual(exposedTools, ["ro_tool"]);
    } finally {
      await runtime.shutdown();
    }
  });

  it("8. 插件卸载清理：unmount 后工具、命令与服务全部注销", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createScriptedModelPlugin(() => ({ content: "ok", finishReason: "stop" })) },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createCommandsPlugin() },
        { plugin: createModePolicyPlugin(), config: { rootDir: process.cwd() } },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin() }
      ]);

      const registry = runtime.getService(ToolRegistryKey);
      const commands = runtime.getService(CommandRegistryKey);
      assert.ok(registry.get("spawn_subagent"));
      assert.ok(commands.get("agents"));

      await runtime.unmount("subagent");
      assert.equal(runtime.hasService(SubagentServiceKey), false);
      assert.equal(registry.get("spawn_subagent"), undefined);
      assert.equal(commands.get("agents"), undefined);
    } finally {
      await runtime.shutdown();
    }
  });

  it("子代理自动过滤 interactive 工具（如 question），防止后台子代理抢占用户输入", async () => {
    let seenToolNames: string[] = [];
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    const interactiveToolPlugin: PluginDefinition = {
      id: "test-interactive-tool",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ToolRegistryKey],
      activate(ctx) {
        ctx.get(ToolRegistryKey).register({
          name: "question",
          interactive: true,
          description: "交互式提问",
          parameters: { type: "object", properties: {} },
          async execute() {
            return "ok";
          }
        });
      }
    };

    try {
      await runtime.startAll([
        {
          plugin: createScriptedModelPlugin((req) => {
            seenToolNames = (req.tools ?? []).map((t) => t.name);
            return { content: "done", finishReason: "stop" };
          })
        },
        { plugin: createModeManagerPlugin() },
        { plugin: createModePolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: interactiveToolPlugin },
        { plugin: createMemorySessionPlugin() },
        { plugin: createBasicContextPlugin() },
        { plugin: createSubagentPlugin() }
      ]);

      const service = runtime.getService(SubagentServiceKey);
      const res = await service.spawn({ task: "检查可用工具" });
      assert.equal(res.status, "completed");
      assert.equal(seenToolNames.includes("question"), false);
    } finally {
      await runtime.shutdown();
    }
  });

  it("P20-3 共享预算快照与 /agents 实时观测弹窗支持详情与一键取消", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createScriptedModelPlugin(async (req) => {
            if (req.messages.some((m) => m.role === "user" && m.content.includes("hang"))) {
              await new Promise((_resolve, reject) => {
                req.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                  once: true
                });
              });
            }
            return { content: "done-fast", finishReason: "stop" };
          })
        },
        { plugin: createModeManagerPlugin() },
        { plugin: createModePolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createMemorySessionPlugin() },
        { plugin: createBasicContextPlugin() },
        { plugin: createCommandsPlugin() },
        { plugin: createDialogSelectorPlugin() },
        { plugin: createSubagentPlugin(), config: { maxSharedStepsPerTurn: 12 } }
      ]);

      const service = runtime.getService(SubagentServiceKey);
      const commands = runtime.getService(CommandRegistryKey);
      const dialog = runtime.getService(DialogServiceKey);

      await service.spawn({ task: "quick check", role: "checker" });
      const snap1 = service.getBudgetSnapshot?.();
      assert.ok(snap1);
      assert.equal(snap1.usedSteps, 1);
      assert.equal(snap1.maxTotalSteps, 12);
      assert.equal(snap1.totalRuns, 1);

      // 启动一个挂起的后台子代理，通过 /agents 弹窗触发单条取消 (key='c')
      const hangingPromise = service.spawn({ task: "hang task", role: "worker-hang" });
      await new Promise((r) => setTimeout(r, 25));

      const io = { info: () => {}, warn: () => {}, error: () => {}, raw: () => {} };
      await commands.execute("/agents", process.cwd(), io);
      assert.equal(dialog.isModalOpen(), true);
      const state = dialog.getRenderState?.();
      assert.ok(state?.subtitle?.includes("共享步数 2/12"));
      assert.ok(state?.items.some((i) => i.label.includes("worker-hang")));

      const hangIdx = state!.items.findIndex((i) => i.label.includes("worker-hang"));
      if (hangIdx > 0) {
        dialog.handleScroll?.(hangIdx);
      }
      dialog.handleAction?.("c");

      const hungOutcome = await hangingPromise;
      assert.equal(hungOutcome.status, "cancelled");
      assert.ok(dialog.getRenderState?.()?.statusMessage?.includes("已取消子代理"));

      // 点击条目进入详情子视图
      dialog.handleSelectItem?.(0, state!.items[0]!);
      assert.ok(dialog.getRenderState?.()?.title.includes("子代理详情"));
      dialog.popModal?.();

      // P23-3: 验证 subagent:progress 实时广播 steps / toolCallsExecuted / budget 快照
      const progressEvents: Array<{ steps?: number; toolCallsExecuted?: number; budget?: { usedSteps: number } }> = [];
      await runtime.mount({
        plugin: {
          id: "progress-observer",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          activate(ctx) {
            ctx.onDispose(
              ctx.on<{ steps?: number; toolCallsExecuted?: number; budget?: { usedSteps: number } }>(
                "subagent:progress",
                (ev) => {
                  progressEvents.push(ev);
                }
              )
            );
          }
        }
      });
      await service.spawn({ task: "quick progress check", role: "tracer" });
      assert.ok(
        progressEvents.some((ev) => typeof ev.steps === "number" && ev.steps >= 1 && (ev.budget?.usedSteps ?? 0) >= 1)
      );
    } finally {
      await runtime.shutdown();
    }
  });
});
