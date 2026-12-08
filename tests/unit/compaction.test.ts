import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  CommandRegistryKey,
  CompactionServiceKey,
  ContextBuilderKey,
  ModelProviderKey,
  SessionServiceKey
} from "../../src/contracts/services.ts";
import type { ChatMessage, ModelProvider, ModelRequest, ModelResponse } from "../../src/contracts/model.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createJsonlSessionPlugin } from "../../src/plugins/storage-jsonl.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createCompactionBasicPlugin } from "../../src/plugins/compaction-basic.ts";
import {
  estimateHistoryTokens,
  planCompactionSplit,
  pruneToolResultHeadTail
} from "../../src/context/compaction.ts";

const silentLoggerFactory = () => ({
  info: () => {},
  warn: () => {},
  error: () => {}
});

function createTestModelPlugin(
  handler: (req: ModelRequest) => Promise<ModelResponse>
): PluginDefinition<Record<string, never>> {
  return {
    id: "model-test",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],
    validateConfig: () => ({}),
    activate(ctx) {
      const provider: ModelProvider = {
        name: "model-test",
        complete: handler
      };
      ctx.provide(ModelProviderKey, provider);
    }
  };
}

describe("P17 上下文自动压缩与预算治理 (compaction)", () => {
  it("Tier 1: pruneToolResultHeadTail 保留头尾内容并折叠中间冗余行", () => {
    const lines = Array.from({ length: 60 }, (_, idx) => `line-${idx + 1}: payload data content`);
    const raw = lines.join("\n");
    const pruned = pruneToolResultHeadTail(raw, 400);

    assert.ok(pruned.length < raw.length);
    assert.ok(pruned.includes("line-1:"), "应保留开头内容");
    assert.ok(pruned.includes("line-60:"), "应保留末尾结果或报错栈");
    assert.ok(pruned.includes("已折叠中间"), "应包含折叠提示标记");
  });

  it("planCompactionSplit 严格保持 assistant.toolCalls 与 tool 结果成对不被拆散", () => {
    const dialog: ChatMessage[] = [
      { role: "user", content: "第1轮问题" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-1", name: "read_file", rawArguments: "{}" }]
      },
      { role: "tool", toolCallId: "tc-1", content: "file content 1" },
      { role: "assistant", content: "第1轮回答" },
      { role: "user", content: "第2轮问题" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-2", name: "read_file", rawArguments: "{}" }]
      },
      { role: "tool", toolCallId: "tc-2", content: "file content 2" },
      { role: "assistant", content: "第2轮回答" }
    ];

    const split = planCompactionSplit(dialog, 0, 2);
    assert.ok(split.nextCompactedUpToIndex > 0);
    const tail = dialog.slice(split.nextCompactedUpToIndex);
    assert.notEqual(tail[0]?.role, "tool", "切分边界绝不能落在 tool 消息上");
    assert.equal(split.preservedGroups.length, 2);
  });

  it("支持手动 /compact 摘要压缩、保留原始历史并通过 ContextBuilder 投影", async () => {
    const runtime = new PluginRuntime(silentLoggerFactory);
    let summaryCalled = 0;

    await runtime.startAll([
      {
        plugin: createTestModelPlugin(async () => {
          summaryCalled += 1;
          return {
            content: "- 目标: 重构认证模块\n- 已完成: 读取 auth.ts 并定位校验逻辑",
            finishReason: "stop"
          };
        }) as PluginDefinition<unknown>,
        config: {}
      },
      {
        plugin: createMemorySessionPlugin() as PluginDefinition<unknown>,
        config: { systemPrompt: "系统提示" }
      },
      { plugin: createCommandsPlugin() as PluginDefinition<unknown>, config: {} },
      {
        plugin: createCompactionBasicPlugin() as PluginDefinition<unknown>,
        config: { maxContextTokens: 10_000, thresholdRatio: 0.8, preserveRecentGroups: 2 }
      },
      { plugin: createBasicContextPlugin() as PluginDefinition<unknown>, config: {} }
    ]);

    const session = runtime.getService(SessionServiceKey);
    const compaction = runtime.getService(CompactionServiceKey);
    const contextBuilder = runtime.getService(ContextBuilderKey);
    const commands = runtime.getService(CommandRegistryKey);

    for (let i = 1; i <= 4; i += 1) {
      session.append({ role: "user", content: `用户第 ${i} 轮提问：检查文件 ${i}` });
      session.append({ role: "assistant", content: `助手第 ${i} 轮回复：已完成检查 ${i}` });
    }

    const beforeCount = session.getHistory().length;
    const autoBefore = await compaction.compactIfNeeded();
    assert.equal(autoBefore.compacted, false);
    assert.equal(autoBefore.reason, "below_threshold");

    let compactedEventCount = 0;
    await runtime.mount({
      plugin: {
        id: "compaction-observer",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        validateConfig: () => ({}),
        activate(ctx) {
          ctx.on("context:compacted", () => {
            compactedEventCount += 1;
          });
        }
      },
      config: {}
    });

    const infos: string[] = [];
    const handled = await commands.execute("/compact 保留 auth.ts 路径", process.cwd(), {
      info: (m) => infos.push(m),
      warn: () => {},
      error: () => {},
      raw: () => {}
    });

    assert.equal(handled, true);
    assert.equal(summaryCalled, 1);
    assert.equal(compactedEventCount, 1);
    assert.ok(infos.some((line) => line.includes("模型语义摘要")));

    // 原始历史绝不被篡改
    assert.equal(session.getHistory().length, beforeCount);

    // ContextBuilder 投影包含系统提示 + 历史摘要 + 最近 2 组交互
    const projected = contextBuilder.buildMessages(session.getHistory());
    assert.equal(projected[0]?.role, "system");
    assert.equal(projected[0]?.content, "系统提示");
    assert.equal(projected[1]?.role, "system");
    assert.ok(projected[1]?.content.includes("[历史上下文摘要"));
    assert.ok(projected[1]?.content.includes("重构认证模块"));
    assert.equal(projected.length, 4); // 1 system + 1 summary + 2 recent messages

    await runtime.shutdown();
  });

  it("模型摘要失败时自动回退到确定性抽取摘要，且阈值触发自动压缩", async () => {
    const runtime = new PluginRuntime(silentLoggerFactory);

    await runtime.startAll([
      {
        plugin: createTestModelPlugin(async () => {
          throw new Error("模拟网络超时");
        }) as PluginDefinition<unknown>,
        config: {}
      },
      {
        plugin: createMemorySessionPlugin() as PluginDefinition<unknown>,
        config: { systemPrompt: "sys" }
      },
      {
        plugin: createCompactionBasicPlugin() as PluginDefinition<unknown>,
        config: { maxContextTokens: 300, thresholdRatio: 0.7, preserveRecentGroups: 2 }
      },
      { plugin: createBasicContextPlugin() as PluginDefinition<unknown>, config: {} }
    ]);

    const session = runtime.getService(SessionServiceKey);
    const compaction = runtime.getService(CompactionServiceKey);

    for (let i = 1; i <= 5; i += 1) {
      session.append({ role: "user", content: `任务步骤 ${i}: ${"x".repeat(120)}` });
      session.append({ role: "assistant", content: `完成步骤 ${i}: ${"y".repeat(120)}` });
    }

    // 模拟模型回报真实 usage 触发阈值
    compaction.recordUsage("default", {
      promptTokens: 250,
      completionTokens: 20,
      totalTokens: 270
    });

    const pressure = compaction.evaluatePressure(session.getHistory(), "default");
    assert.equal(pressure.needsCompaction, true);
    assert.ok(estimateHistoryTokens(session.getHistory()) > 0);

    const res = await compaction.compactIfNeeded("default");
    assert.equal(res.compacted, true);
    assert.equal(res.reason, "threshold");
    assert.equal(res.usedFallbackSummary, true);

    const state = compaction.getState("default");
    assert.ok(state && state.summary.includes("用户目标记录"));

    await runtime.shutdown();
  });

  it("旁路持久化 <sessionId>.compact.json 在重启后恢复并在 /clear 后清理", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineda-compact-"));
    try {
      const runtime1 = new PluginRuntime(silentLoggerFactory);
      await runtime1.startAll([
        {
          plugin: createTestModelPlugin(async () => ({
            content: "持久化摘要内容",
            finishReason: "stop"
          })) as PluginDefinition<unknown>,
          config: {}
        },
        {
          plugin: createJsonlSessionPlugin() as PluginDefinition<unknown>,
          config: { dir, sessionId: "s1", systemPrompt: "sys" }
        },
        {
          plugin: createCompactionBasicPlugin() as PluginDefinition<unknown>,
          config: { preserveRecentGroups: 2 }
        }
      ]);

      const session1 = runtime1.getService(SessionServiceKey);
      const compaction1 = runtime1.getService(CompactionServiceKey);
      for (let i = 1; i <= 3; i += 1) {
        session1.append({ role: "user", content: `u${i}` });
        session1.append({ role: "assistant", content: `a${i}` });
      }
      const res = await compaction1.compact({ sessionId: "s1", force: true });
      assert.equal(res.compacted, true);
      assert.ok(existsSync(join(dir, "s1.compact.json")));
      await runtime1.shutdown();

      // 重启新运行时，验证能从磁盘自动恢复压缩状态
      const runtime2 = new PluginRuntime(silentLoggerFactory);
      await runtime2.startAll([
        {
          plugin: createTestModelPlugin(async () => ({
            content: "unused",
            finishReason: "stop"
          })) as PluginDefinition<unknown>,
          config: {}
        },
        {
          plugin: createJsonlSessionPlugin() as PluginDefinition<unknown>,
          config: { dir, sessionId: "s1", systemPrompt: "sys" }
        },
        {
          plugin: createCompactionBasicPlugin() as PluginDefinition<unknown>,
          config: { preserveRecentGroups: 2 }
        },
        { plugin: createBasicContextPlugin() as PluginDefinition<unknown>, config: {} }
      ]);

      const compaction2 = runtime2.getService(CompactionServiceKey);
      const restored = compaction2.getState("s1");
      assert.ok(restored);
      assert.equal(restored.summary, "持久化摘要内容");

      const session2 = runtime2.getService(SessionServiceKey);
      session2.clear();
      await compaction2.clearState("s1");
      assert.equal(compaction2.getState("s1"), undefined);
      assert.equal(existsSync(join(dir, "s1.compact.json")), false);

      await runtime2.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("session:active-deleted 事件按 oldSessionId 清理被删会话，不误清新建会话状态", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineda-compact-del-"));
    try {
      let emitEvent: ((ev: string, payload: unknown) => Promise<void>) | undefined;
      const emitterPlugin: PluginDefinition<unknown> = {
        id: "test-emitter",
        version: "1.0.0",
        apiVersion: "1.0",
        activate(ctx) {
          emitEvent = (ev, payload) => ctx.emit(ev, payload);
        }
      };

      const runtime = new PluginRuntime(silentLoggerFactory);
      await runtime.startAll([
        {
          plugin: createTestModelPlugin(async () => ({
            content: "旧会话摘要",
            finishReason: "stop"
          })) as PluginDefinition<unknown>,
          config: {}
        },
        {
          plugin: createJsonlSessionPlugin() as PluginDefinition<unknown>,
          config: { dir, sessionId: "old-s", systemPrompt: "sys" }
        },
        {
          plugin: createCompactionBasicPlugin() as PluginDefinition<unknown>,
          config: { preserveRecentGroups: 2 }
        },
        { plugin: emitterPlugin, config: {} }
      ]);

      const session = runtime.getService(SessionServiceKey);
      const compaction = runtime.getService(CompactionServiceKey);
      for (let i = 1; i <= 3; i += 1) {
        session.append({ role: "user", content: `old-u${i}` });
        session.append({ role: "assistant", content: `old-a${i}` });
      }
      await compaction.compact({ sessionId: "old-s", force: true });
      assert.ok(existsSync(join(dir, "old-s.compact.json")));

      // 模拟 session-manager 删除旧会话后切换到新会话并派发 { oldSessionId, newSessionId }
      await session.switchSession?.("new-s");
      for (let i = 1; i <= 3; i += 1) {
        session.append({ role: "user", content: `new-u${i}` });
        session.append({ role: "assistant", content: `new-a${i}` });
      }
      await compaction.compact({ sessionId: "new-s", force: true });
      assert.ok(existsSync(join(dir, "new-s.compact.json")));

      await emitEvent!("session:active-deleted", {
        oldSessionId: "old-s",
        newSessionId: "new-s"
      });

      assert.equal(compaction.getState("old-s"), undefined);
      assert.equal(existsSync(join(dir, "old-s.compact.json")), false);
      assert.ok(compaction.getState("new-s"), "新建会话的压缩状态不应被误清");
      assert.equal(existsSync(join(dir, "new-s.compact.json")), true);

      await runtime.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("长对话优化：未压缩消息数达 maxUncompactedMessages 自动触发压缩，且历史旧工具输出按 Tier 1 渐进老化", async () => {
    const runtime = new PluginRuntime(silentLoggerFactory);
    await runtime.startAll([
      {
        plugin: createTestModelPlugin(async () => ({
          content: "- 规格: 12V->3.3V/5V LMR14030 双路降压\n- 已选器件: C206125, SS54",
          finishReason: "stop"
        })) as PluginDefinition<unknown>,
        config: {}
      },
      {
        plugin: createMemorySessionPlugin() as PluginDefinition<unknown>,
        config: { systemPrompt: "sys" }
      },
      {
        plugin: createCompactionBasicPlugin() as PluginDefinition<unknown>,
        config: {
          maxContextTokens: 96_000,
          thresholdRatio: 0.8,
          preserveRecentGroups: 2,
          maxUncompactedMessages: 10
        }
      },
      {
        plugin: createBasicContextPlugin() as PluginDefinition<unknown>,
        config: {
          maxMessages: 40,
          maxToolOutputChars: 3000,
          olderToolOutputChars: 300,
          recentFullGroups: 2,
          maxTotalChars: 100_000
        }
      }
    ]);

    try {
      const session = runtime.getService(SessionServiceKey);
      const compaction = runtime.getService(CompactionServiceKey);
      const contextBuilder = runtime.getService(ContextBuilderKey);

      const bigPayload = Array.from({ length: 40 }, (_, i) => `pin-${i + 1}: x=${i * 10}, y=0`).join("\n");
      // 模拟 4 组工具交互（每组 2 条 = 8 条 + 2 条用户消息 = 10 条 >= maxUncompactedMessages）
      session.append({ role: "user", content: "设计 12V 转 3.3V 和 5V 电源板" });
      for (let i = 1; i <= 4; i += 1) {
        session.append({
          role: "assistant",
          content: "",
          toolCalls: [{ id: `tc-${i}`, name: "eda_lib_search", rawArguments: `{"q":"part-${i}"}` }]
        });
        session.append({ role: "tool", toolCallId: `tc-${i}`, content: `part-${i}\n${bigPayload}` });
      }
      session.append({ role: "user", content: "继续生成 DesignSpec" });

      // 1. 在尚未压缩前，验证 context-basic 的 Tier 1 渐进老化：较早的工具结果被裁剪至 ~300 字符，最近 2 组保持完整
      const beforeView = contextBuilder.buildMessages(session.getHistory());
      const earlyTool = beforeView.find((m) => m.role === "tool" && m.toolCallId === "tc-1");
      const recentTool = beforeView.find((m) => m.role === "tool" && m.toolCallId === "tc-4");
      assert.ok(earlyTool && earlyTool.content.includes("已折叠中间"), "较早的历史工具输出应按 olderToolOutputChars 老化折叠");
      assert.ok(recentTool && !recentTool.content.includes("已折叠中间"), "最近的 recentFullGroups 工具输出应保留完整");

      // 2. 即使 Token 远未达到 96,000 * 0.8，因消息数已达 maxUncompactedMessages=10，也会主动触发自动压缩
      const pressure = compaction.evaluatePressure(session.getHistory());
      assert.equal(pressure.needsCompaction, true);
      const res = await compaction.compactIfNeeded();
      assert.equal(res.compacted, true);
      assert.ok(res.compactedMessages > 0);

      const afterView = contextBuilder.buildMessages(session.getHistory());
      assert.ok(
        afterView.some((m) => m.role === "system" && m.content.includes("LMR14030")),
        "压缩后应通过结构化摘要保留早期关键规格与器件信息"
      );
    } finally {
      await runtime.shutdown();
    }
  });

  it("1M 上下文模式 (maxUncompactedMessages=0) 在远未达 Token 阈值时不提前自动压缩", async () => {
    const runtime = new PluginRuntime(silentLoggerFactory);
    await runtime.startAll([
      {
        plugin: createTestModelPlugin(async () => ({
          content: "should not be called",
          finishReason: "stop"
        })) as PluginDefinition<unknown>,
        config: {}
      },
      {
        plugin: createMemorySessionPlugin() as PluginDefinition<unknown>,
        config: { systemPrompt: "sys" }
      },
      {
        plugin: createCompactionBasicPlugin() as PluginDefinition<unknown>,
        config: {
          maxContextTokens: 1_000_000,
          thresholdRatio: 0.75,
          preserveRecentGroups: 12,
          maxUncompactedMessages: 0
        }
      }
    ]);

    try {
      const session = runtime.getService(SessionServiceKey);
      const compaction = runtime.getService(CompactionServiceKey);
      for (let i = 1; i <= 70; i += 1) {
        session.append({ role: "user", content: `第 ${i} 步交互` });
        session.append({ role: "assistant", content: `完成第 ${i} 步` });
      }
      compaction.recordUsage("default", {
        promptTokens: 90_000,
        completionTokens: 2_000,
        totalTokens: 92_000
      });
      const pressure = compaction.evaluatePressure(session.getHistory(), "default");
      assert.equal(pressure.needsCompaction, false, "92k / 1M (9.2%) 不应提前触发自动压缩");
      const res = await compaction.compactIfNeeded("default");
      assert.equal(res.compacted, false);
      assert.equal(res.reason, "below_threshold");
    } finally {
      await runtime.shutdown();
    }
  });
});
