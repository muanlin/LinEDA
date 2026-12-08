/**
 * LinEDA - P5 集成测试：验证插件化装配、工具开关、策略强制与模型替换
 */

import test from "node:test";
import assert from "node:assert/strict";
import { startFromAppConfig, type AppConfig } from "../../src/bootstrap.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import type { JsonSchemaObject } from "../../src/contracts/tool.ts";
import {
  AgentRunnerKey,
  ModelProviderKey,
  PolicyServiceKey,
  SessionServiceKey,
  ToolExecutorKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";

test("P5 能力插件化与配置装配集成测试", async (t) => {
  await t.test("1. 通过插件配置装配后完整执行 2+3 计算工具链", async () => {
    const config: AppConfig = {
      plugins: [
        // 故意打乱插件顺序，验证拓扑排序独立于配置顺序
        { id: "agent-loop" },
        { id: "tool-calculator" },
        {
          id: "model-mock",
          config: {
            replies: [
              {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [{ id: "p5-1", name: "calculator", rawArguments: '{"op":"add","a":2,"b":3}' }]
              },
              { content: "插件化计算结果是 5。", finishReason: "stop" }
            ]
          }
        },
        { id: "session-memory" },
        { id: "context-basic" },
        { id: "tools" },
        { id: "policy-readonly" }
      ]
    };

    const runtime = await startFromAppConfig(config, { includeCli: false, silentLogger: true });
    const runner = runtime.getService(AgentRunnerKey);
    const res = await runner.runTurn("请计算 2 + 3");

    assert.equal(res.status, "completed");
    assert.equal(res.reply, "插件化计算结果是 5。");
    assert.equal(res.toolCallsExecuted, 1);

    await runtime.shutdown();
  });

  await t.test("2. 禁用 tool-files-read 后，其 schema 与执行入口均消失", async () => {
    const config: AppConfig = {
      plugins: [
        { id: "model-mock" },
        { id: "policy-readonly" },
        { id: "tools" },
        { id: "tool-calculator" },
        { id: "tool-files-read", enabled: false },
        { id: "session-memory" },
        { id: "context-basic" },
        { id: "agent-loop" }
      ]
    };

    const runtime = await startFromAppConfig(config, { includeCli: false, silentLogger: true });
    const registry = runtime.getService(ToolRegistryKey);
    const executor = runtime.getService(ToolExecutorKey);

    const names = registry.listSpecs().map((s) => s.name);
    assert.deepEqual(names, ["calculator"]);

    const denied = await executor.execute({
      id: "c-read",
      name: "read_file",
      rawArguments: '{"path":"package.json"}'
    });
    assert.equal(denied.ok, false);
    assert.match(denied.output, /未知工具/);

    await runtime.shutdown();
  });

  await t.test("3. 缺少策略插件 policy-readonly 时，启动前即拒绝", async () => {
    const config: AppConfig = {
      plugins: [
        { id: "model-mock" },
        { id: "tools" },
        { id: "tool-calculator" },
        { id: "session-memory" },
        { id: "context-basic" },
        { id: "agent-loop" }
      ]
    };

    await assert.rejects(
      () => startFromAppConfig(config, { includeCli: false, silentLogger: true }),
      /缺少必需服务.*policy\.service/
    );
  });
});

function createAllowAllPolicyPlugin(): PluginDefinition {
  return {
    id: "test-allow-all-policy",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [PolicyServiceKey],
    activate(ctx) {
      ctx.provide(PolicyServiceKey, {
        async evaluate() {
          return { decision: "allow" as const };
        }
      });
    }
  };
}

function createAbortToolPlugin(controller: AbortController): PluginDefinition {
  return {
    id: "test-abort-tool",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    activate(ctx) {
      ctx.get(ToolRegistryKey).register({
        name: "abort_tool",
        description: "测试工具：执行时中止父取消信号",
        parameters: { type: "object", properties: {} },
        async execute() {
          controller.abort();
          return "已中止";
        }
      });
    }
  };
}

function createThrowingExecutorPlugin(): PluginDefinition {
  return {
    id: "test-throwing-executor",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ToolRegistryKey, ToolExecutorKey],
    activate(ctx) {
      const parameters: JsonSchemaObject = { type: "object", properties: {} };
      const tool = {
        name: "boom",
        description: "测试工具：执行器直接抛错",
        parameters,
        async execute() {
          return "";
        }
      };
      ctx.provide(ToolRegistryKey, {
        register: () => () => {},
        list: () => [tool],
        listSpecs: () => [{ name: tool.name, description: tool.description, parameters }],
        get: (name: string) => (name === tool.name ? tool : undefined)
      });
      ctx.provide(ToolExecutorKey, {
        async execute(call) {
          throw new Error(`执行器内部崩溃: ${call.name}`);
        }
      });
    }
  };
}

test("agent-loop 在取消或执行器异常时补齐同一批 toolCalls 的结果", async (t) => {
  await t.test("取消发生在同批工具调用中途时，为剩余调用补取消结果", async () => {
    const controller = new AbortController();
    const runtime = new PluginRuntime();
    try {
      await runtime.startAll([
        {
          plugin: createMockModelPlugin(),
          config: {
            replies: [
              {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  { id: "a1", name: "abort_tool", rawArguments: "{}" },
                  { id: "a2", name: "abort_tool", rawArguments: "{}" }
                ]
              },
              { content: "不应到达", finishReason: "stop" }
            ]
          }
        },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createAllowAllPolicyPlugin() },
        { plugin: createAgentLoopPlugin(), config: { maxSteps: 4, maxToolCalls: 10 } },
        { plugin: createAbortToolPlugin(controller) }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      const result = await runner.runTurn("触发同批工具调用中途取消", controller.signal);
      assert.equal(result.status, "cancelled");

      const history = runtime.getService(SessionServiceKey).getHistory();
      const toolMessages = history.filter((m) => m.role === "tool");
      assert.equal(toolMessages.length, 2);
      assert.deepEqual(toolMessages.map((m) => m.toolCallId), ["a1", "a2"]);
      assert.match(toolMessages[1]?.content ?? "", /取消/);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("工具执行器抛错时转为结构化 tool 结果，不破坏历史配对", async () => {
    const runtime = new PluginRuntime();
    try {
      await runtime.startAll([
        {
          plugin: createMockModelPlugin(),
          config: {
            replies: [
              {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  { id: "b1", name: "boom", rawArguments: "{}" },
                  { id: "b2", name: "boom", rawArguments: "{}" }
                ]
              },
              { content: "已收到错误并停止", finishReason: "stop" }
            ]
          }
        },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createThrowingExecutorPlugin() },
        { plugin: createAgentLoopPlugin(), config: { maxSteps: 4, maxToolCalls: 10 } }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      const result = await runner.runTurn("触发执行器异常");
      assert.equal(result.status, "completed");
      assert.equal(result.reply, "已收到错误并停止");

      const history = runtime.getService(SessionServiceKey).getHistory();
      const toolMessages = history.filter((m) => m.role === "tool");
      assert.equal(toolMessages.length, 2);
      assert.deepEqual(toolMessages.map((m) => m.toolCallId), ["b1", "b2"]);
      assert.match(toolMessages[0]?.content ?? "", /工具执行异常/);
      assert.match(toolMessages[1]?.content ?? "", /工具执行异常/);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("6. 模型调用抛出异常时仍发射 agent:turn:end (status: error)", async () => {
    const turnEndEvents: Array<{ status: string; steps: number; error?: string }> = [];

    const createFailingModelPlugin = (): PluginDefinition => ({
      id: "failing-model",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ModelProviderKey],
      activate(ctx) {
        ctx.provide(ModelProviderKey, {
          name: "failing-mock",
          async complete() {
            throw new Error("模拟 503 服务不可用");
          }
        });
      }
    });

    const createObserverPlugin = (): PluginDefinition => ({
      id: "turn-end-observer",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        ctx.on<{ status: string; steps: number; error?: string }>("agent:turn:end", (ev) => {
          turnEndEvents.push(ev);
        });
      }
    });

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createFailingModelPlugin() },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createThrowingExecutorPlugin() },
        { plugin: createAgentLoopPlugin(), config: { maxSteps: 3, maxToolCalls: 5 } },
        { plugin: createObserverPlugin() }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      await assert.rejects(() => runner.runTurn("触发模型异常"), /模拟 503 服务不可用/);

      assert.equal(turnEndEvents.length, 1);
      assert.equal(turnEndEvents[0]?.status, "error");
      assert.equal(turnEndEvents[0]?.steps, 1);
      assert.match(turnEndEvents[0]?.error ?? "", /模拟 503 服务不可用/);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("7. P30 流式输出中途取消时保留已生成部分内容到会话历史", async () => {
    const controller = new AbortController();
    const createStreamCancelModel = (): PluginDefinition => ({
      id: "stream-cancel-model",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ModelProviderKey],
      activate(ctx) {
        ctx.provide(ModelProviderKey, {
          name: "stream-cancel",
          async complete() {
            throw new Error("should use completeStream");
          },
          async *completeStream() {
            yield { type: "text_delta" as const, delta: "前半段分析完成，" };
            controller.abort();
            throw new Error("aborted");
          }
        });
      }
    });

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createStreamCancelModel() },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createThrowingExecutorPlugin() },
        { plugin: createAgentLoopPlugin(), config: { maxSteps: 3, maxToolCalls: 5 } }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const res = await runner.runTurn("测试中途取消", controller.signal);

      assert.equal(res.status, "cancelled");
      assert.equal(res.reply, "前半段分析完成，");

      const history = session.getHistory();
      assert.equal(history.length, 2);
      assert.equal(history[1]?.role, "assistant");
      assert.match(history[1]?.content ?? "", /前半段分析完成，/);
      assert.match(history[1]?.content ?? "", /\[生成已取消\]/);
    } finally {
      await runtime.shutdown();
    }
  });
});
