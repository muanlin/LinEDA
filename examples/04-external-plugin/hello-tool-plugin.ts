/**
 * LinEDA - P8-1 独立示例外部插件
 * 仅依赖 src/sdk.ts，通过配置中的 modulePath 显式加载，无需修改 Agent 源码。
 */

import {
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition
} from "../../src/sdk.ts";

export default function createExternalHelloPlugin(): PluginDefinition {
  return {
    id: "external-echo-upper",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    activate(ctx) {
      const registry = ctx.get(ToolRegistryKey);
      const unregister = registry.register({
        name: "echo_upper",
        description: "外部插件示例工具：将输入文本转换为大写并返回。",
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "待转换的文本" }
          },
          required: ["text"],
          additionalProperties: false
        },
        async execute(args) {
          const text = args["text"];
          if (typeof text !== "string") {
            throw new Error("参数校验失败: text 必须是字符串");
          }
          return text.toUpperCase();
        }
      });

      ctx.onDispose(unregister);
    }
  };
}
