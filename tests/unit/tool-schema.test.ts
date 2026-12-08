import assert from "node:assert/strict";
import test from "node:test";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  PolicyServiceKey,
  ToolExecutorKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";

function createAllowPolicyPlugin(onEvaluate: () => void): PluginDefinition {
  return {
    id: "test-allow-policy",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [PolicyServiceKey],
    activate(ctx) {
      ctx.provide(PolicyServiceKey, {
        async evaluate() {
          onEvaluate();
          return { decision: "allow" as const };
        }
      });
    }
  };
}

function createSchemaToolPlugin(onExecute: () => void): PluginDefinition {
  return {
    id: "test-schema-tool",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    activate(ctx) {
      const registry = ctx.get(ToolRegistryKey);
      ctx.onDispose(
        registry.register({
          name: "schema_demo",
          description: "用于验证参数结构校验",
          parameters: {
            type: "object",
            properties: {
              mode: { type: "string", enum: ["fast", "safe"] },
              count: { type: "number" },
              items: {
                type: "array",
                items: {
                  type: "object",
                  properties: { label: { type: "string" } },
                  required: ["label"],
                  additionalProperties: false
                }
              }
            },
            required: ["mode"],
            additionalProperties: false
          },
          async execute() {
            onExecute();
            return "ok";
          }
        })
      );
    }
  };
}

test("工具参数在策略评估前完成轻量结构校验", async () => {
  let policyCalls = 0;
  let executions = 0;
  const runtime = new PluginRuntime();
  await runtime.startAll([
    { plugin: createAllowPolicyPlugin(() => { policyCalls += 1; }) },
    { plugin: createToolsPlugin() },
    { plugin: createSchemaToolPlugin(() => { executions += 1; }) }
  ]);

  try {
    const executor = runtime.getService(ToolExecutorKey);
    const run = async (args: Record<string, unknown>) =>
      executor.execute({
        id: `call-${policyCalls}-${executions}`,
        name: "schema_demo",
        rawArguments: JSON.stringify(args)
      });

    const invalidCases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["缺少必填", { count: 1 }, /缺少必填字段 'mode'/],
      ["类型错误", { mode: "fast", count: "1" }, /'参数\.count' 必须是 number/],
      ["枚举错误", { mode: "turbo" }, /不在允许范围内/],
      ["未知字段", { mode: "fast", extra: true }, /未知字段 'extra'/],
      ["嵌套缺失", { mode: "fast", items: [{ label: 1 }] }, /'参数\.items\[0\]\.label' 必须是 string/]
    ];

    for (const [label, args, pattern] of invalidCases) {
      const result = await run(args);
      assert.equal(result.ok, false, `${label} 应被拒绝`);
      assert.match(result.output, pattern, `${label} 应返回明确错误`);
    }
    assert.equal(policyCalls, 0, "非法参数不应进入策略评估");
    assert.equal(executions, 0, "非法参数不应执行工具");

    const valid = await run({ mode: "fast", count: 2, items: [{ label: "a" }, { label: "b" }] });
    assert.equal(valid.ok, true);
    assert.equal(valid.output, "ok");
    assert.equal(policyCalls, 1);
    assert.equal(executions, 1);
  } finally {
    await runtime.shutdown();
  }
});
