/**
 * LinEDA - 单元测试：ModelProvider 契约与插件化多轮 Mock 会话
 */

import test from "node:test";
import assert from "node:assert/strict";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  AgentRunnerKey,
  ModelProviderKey,
  PolicyServiceKey,
  SessionServiceKey
} from "../../src/contracts/services.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";

async function createMockChatRuntime(
  provider: MockModelProvider,
  systemPrompt = "系统提示"
): Promise<PluginRuntime> {
  const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
  await runtime.startAll([
    {
      plugin: {
        id: "test-model",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        provides: [ModelProviderKey],
        activate(ctx) {
          ctx.provide(ModelProviderKey, provider);
        }
      }
    },
    {
      plugin: {
        id: "test-policy",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        provides: [PolicyServiceKey],
        activate(ctx) {
          ctx.provide(PolicyServiceKey, {
            async evaluate() {
              return { decision: "deny", reason: "mock-chat" };
            }
          });
        }
      }
    },
    { plugin: createToolsPlugin() as PluginDefinition<unknown>, config: {} },
    { plugin: createMemorySessionPlugin() as PluginDefinition<unknown>, config: { systemPrompt } },
    { plugin: createBasicContextPlugin() as PluginDefinition<unknown>, config: {} },
    { plugin: createAgentLoopPlugin() as PluginDefinition<unknown>, config: {} }
  ]);
  return runtime;
}

test("Mock 模型与多轮插件化会话测试", async (t) => {
  await t.test("连续两轮对话应保留上下文历史", async () => {
    const provider = new MockModelProvider(["第一轮回复", "第二轮回复"]);
    const runtime = await createMockChatRuntime(provider, "系统提示");
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);

      const r1 = await runner.runTurn("你好");
      assert.equal(r1.reply, "第一轮回复");
      assert.equal(session.getHistory().length, 3);

      const r2 = await runner.runTurn("继续");
      assert.equal(r2.reply, "第二轮回复");
      assert.equal(session.getHistory().length, 5);

      // 验证第二轮发给模型的消息确实包含了第一轮对话
      const secondReqMessages = provider.recordedRequests[1]?.messages ?? [];
      assert.ok(secondReqMessages.some((m) => m.role === "user" && m.content === "你好"));
      assert.ok(secondReqMessages.some((m) => m.role === "assistant" && m.content === "第一轮回复"));
      assert.ok(secondReqMessages.some((m) => m.role === "user" && m.content === "继续"));
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("空输入应拒绝且不污染历史", async () => {
    const provider = new MockModelProvider(["不会用到"]);
    const runtime = await createMockChatRuntime(provider, "");
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);

      await assert.rejects(() => runner.runTurn("   "), /不能为空/);
      assert.equal(session.getHistory().length, 0);
      assert.equal(provider.recordedRequests.length, 0);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("取消信号与预设耗尽时的容错行为", async () => {
    const provider = new MockModelProvider(["仅一条"]);
    const runtime = await createMockChatRuntime(provider, "");
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const controller = new AbortController();
      controller.abort();

      const cancelled = await runner.runTurn("被取消", controller.signal);
      assert.equal(cancelled.status, "cancelled");

      const ok = await runner.runTurn("第一条");
      assert.equal(ok.reply, "仅一条");

      await assert.rejects(() => runner.runTurn("第二条"), /已耗尽/);
    } finally {
      await runtime.shutdown();
    }
  });
});
