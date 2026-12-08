/**
 * LinEDA - 计算工具插件 (tool-calculator)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ToolRegistryKey } from "../contracts/services.ts";
import { calculatorTool } from "../tools/calculator.ts";

export function createCalculatorToolPlugin(): PluginDefinition {
  return {
    id: "tool-calculator",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    activate(ctx) {
      const registry = ctx.get(ToolRegistryKey);
      const unregister = registry.register(calculatorTool);
      ctx.onDispose(unregister);
    }
  };
}
