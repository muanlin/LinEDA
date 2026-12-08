/**
 * LinEDA - 单元测试：插件化 Agent 循环与计算工具闭环
 */

import test from "node:test";
import assert from "node:assert/strict";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import type { ToolDefinition } from "../../src/contracts/tool.ts";
import {
  AgentRunnerKey,
  ModelProviderKey,
  PolicyServiceKey,
  SessionServiceKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { calculatorTool } from "../../src/tools/calculator.ts";

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

async function startAgentRuntime(options: {
  provider: MockModelProvider;
  tools?: readonly ToolDefinition[];
  maxSteps?: number;
  maxToolCalls?: number;
  toolTimeoutMs?: number;
}): Promise<PluginRuntime> {
  const modelPlugin: PluginDefinition<unknown> = {
    id: "test-model",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],
    activate(ctx) {
      ctx.provide(ModelProviderKey, options.provider);
    }
  };

  const allowAllPolicy: PluginDefinition<unknown> = {
    id: "test-policy-allow",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [PolicyServiceKey],
    activate(ctx) {
      ctx.provide(PolicyServiceKey, {
        async evaluate() {
          return { decision: "allow" };
        }
      });
    }
  };

  const extraToolsPlugin: PluginDefinition<unknown> = {
    id: "test-extra-tools",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    activate(ctx) {
      const registry = ctx.get(ToolRegistryKey);
      for (const t of options.tools ?? []) {
        ctx.onDispose(registry.register(t));
      }
    }
  };

  const runtime = new PluginRuntime(silentLogger);
  await runtime.startAll([
    { plugin: modelPlugin },
    { plugin: allowAllPolicy },
    { plugin: createToolsPlugin() as PluginDefinition<unknown>, config: { timeoutMs: options.toolTimeoutMs } },
    { plugin: extraToolsPlugin },
    { plugin: createMemorySessionPlugin() as PluginDefinition<unknown>, config: { systemPrompt: "" } },
    { plugin: createBasicContextPlugin() as PluginDefinition<unknown>, config: {} },
    {
      plugin: createAgentLoopPlugin() as PluginDefinition<unknown>,
      config: {
        maxSteps: options.maxSteps ?? 8,
        maxToolCalls: options.maxToolCalls ?? 16
      }
    }
  ]);
  return runtime;
}

test("插件化 Agent 循环与计算工具测试", async (t) => {
  await t.test("完整工具闭环：用户提问 2+3 -> 调用 calculator -> 回填结果 -> 最终回答", async () => {
    const provider = new MockModelProvider([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "call-1", name: "calculator", rawArguments: '{"op":"add","a":2,"b":3}' }]
      },
      {
        content: "2 + 3 的结果是 5。",
        finishReason: "stop"
      }
    ]);

    const runtime = await startAgentRuntime({ provider, tools: [calculatorTool] });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const res = await runner.runTurn("计算 2 + 3");

      assert.equal(res.status, "completed");
      assert.equal(res.reply, "2 + 3 的结果是 5。");
      assert.equal(res.steps, 2);
      assert.equal(res.toolCallsExecuted, 1);

      // 验证第二次请求模型时，上下文中已包含 tool 结果 "5"
      const secondReq = provider.recordedRequests[1];
      const toolMsg = secondReq?.messages.find((m) => m.role === "tool");
      assert.equal(toolMsg?.toolCallId, "call-1");
      assert.equal(toolMsg?.content, "5");
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("异常工具参数、未知工具与除零：转为结构化错误回填，不崩溃", async () => {
    const provider = new MockModelProvider([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "c-unknown", name: "hack_shell", rawArguments: "{}" },
          { id: "c-bad-json", name: "calculator", rawArguments: "{bad" },
          { id: "c-div-zero", name: "calculator", rawArguments: '{"op":"div","a":10,"b":0}' }
        ]
      },
      {
        content: "收到错误信息，已停止计算。",
        finishReason: "stop"
      }
    ]);

    const runtime = await startAgentRuntime({ provider, tools: [calculatorTool] });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const res = await runner.runTurn("测试异常工具");

      assert.equal(res.status, "completed");
      assert.equal(res.toolCallsExecuted, 3);

      const toolMsgs = session.getHistory().filter((m) => m.role === "tool");
      assert.equal(toolMsgs.length, 3);
      assert.match(toolMsgs[0]?.content ?? "", /未知工具/);
      assert.match(toolMsgs[1]?.content ?? "", /不是合法的 JSON/);
      assert.match(toolMsgs[2]?.content ?? "", /除数不能为零/);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("预算耗尽保护：无限请求工具的 Mock 在达到 maxSteps 时受控停止", async () => {
    const infiniteToolReply = {
      content: "",
      finishReason: "tool_calls" as const,
      toolCalls: [{ id: "loop-call", name: "calculator", rawArguments: '{"op":"add","a":1,"b":1}' }]
    };
    const provider = new MockModelProvider([
      infiniteToolReply,
      infiniteToolReply,
      infiniteToolReply
    ]);

    const runtime = await startAgentRuntime({
      provider,
      tools: [calculatorTool],
      maxSteps: 2,
      maxToolCalls: 10
    });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const res = await runner.runTurn("一直算下去");

      assert.equal(res.status, "budget_exhausted");
      assert.equal(res.steps, 2);
      assert.equal(res.toolCallsExecuted, 2);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("取消信号：请求前取消应返回 cancelled", async () => {
    const provider = new MockModelProvider(["不会到达"]);
    const controller = new AbortController();
    controller.abort();

    const runtime = await startAgentRuntime({ provider, tools: [calculatorTool] });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const res = await runner.runTurn("被取消的任务", controller.signal);
      assert.equal(res.status, "cancelled");
      assert.equal(res.steps, 0);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("同批多个 toolCalls 执行中途取消时为所有剩余调用补齐 tool 结果", async () => {
    const controller = new AbortController();
    const abortingTool: ToolDefinition = {
      name: "abort_on_first",
      description: "触发取消的工具",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() {
        controller.abort();
        return "first-ok";
      }
    };
    const provider = new MockModelProvider([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "c1", name: "abort_on_first", rawArguments: "{}" },
          { id: "c2", name: "abort_on_first", rawArguments: "{}" }
        ]
      }
    ]);

    const runtime = await startAgentRuntime({ provider, tools: [abortingTool] });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const res = await runner.runTurn("批量取消", controller.signal);
      assert.equal(res.status, "cancelled");
      const toolMsgs = session.getHistory().filter((m) => m.role === "tool");
      assert.equal(toolMsgs.length, 2);
      assert.deepEqual(
        toolMsgs.map((m) => m.toolCallId),
        ["c1", "c2"]
      );
      assert.match(toolMsgs[1]?.content ?? "", /已取消/);
    } finally {
      await runtime.shutdown();
    }
  });
});
