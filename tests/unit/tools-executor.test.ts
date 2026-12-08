import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { ToolExecutorKey, ToolRegistryKey } from "../../src/contracts/services.ts";

describe("ToolExecutor 超时竞态与全局输出截断", () => {
  it("忽略 AbortSignal 的挂起工具按时超时拒绝", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: { allowedTools: ["hang_tool"] } },
        { plugin: createToolsPlugin(), config: { toolTimeoutMs: 40 } }
      ]);

      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      registry.register({
        name: "hang_tool",
        description: "故意忽略 AbortSignal 的挂起工具",
        parameters: { type: "object", properties: {}, required: [] },
        execute: () =>
          new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve("late"), 5_000);
          })
      });

      const res = await executor.execute({
        id: "call_hang_1",
        name: "hang_tool",
        rawArguments: "{}"
      });

      assert.equal(res.ok, false);
      assert.match(res.output, /超时/);
    } finally {
      if (timer) clearTimeout(timer);
      await runtime.shutdown();
    }
  });

  it("外部 AbortSignal 取消挂起工具时立即中止", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: { allowedTools: ["hang_tool"] } },
        { plugin: createToolsPlugin(), config: { toolTimeoutMs: 5_000 } }
      ]);

      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      registry.register({
        name: "hang_tool",
        description: "挂起工具",
        parameters: { type: "object", properties: {}, required: [] },
        execute: () =>
          new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve("late"), 5_000);
          })
      });

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 20);
      const res = await executor.execute(
        {
          id: "call_cancel_1",
          name: "hang_tool",
          rawArguments: "{}"
        },
        ac.signal
      );

      assert.equal(res.ok, false);
      assert.match(res.output, /取消/);
    } finally {
      if (timer) clearTimeout(timer);
      await runtime.shutdown();
    }
  });

  it("超大工具输出会被统一截断至 maxOutputChars", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));

    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: { allowedTools: ["huge_tool"] } },
        { plugin: createToolsPlugin(), config: { toolTimeoutMs: 2_000, maxOutputChars: 120 } }
      ]);

      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      registry.register({
        name: "huge_tool",
        description: "返回超长输出的工具",
        parameters: { type: "object", properties: {}, required: [] },
        execute: async () => "x".repeat(500)
      });

      const res = await executor.execute({
        id: "call_huge_1",
        name: "huge_tool",
        rawArguments: "{}"
      });

      assert.equal(res.ok, true);
      assert.ok(res.output.length <= 120);
      assert.match(res.output, /输出已截断/);
    } finally {
      await runtime.shutdown();
    }
  });
});
