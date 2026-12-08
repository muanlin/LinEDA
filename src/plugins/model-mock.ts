/**
 * LinEDA - Mock 模型插件 (model-mock)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ModelProviderKey } from "../contracts/services.ts";
import { MockModelProvider, type MockReply } from "../model/mock-provider.ts";

export interface MockModelConfig {
  replies: MockReply[];
}

export function createMockModelPlugin(): PluginDefinition<MockModelConfig> {
  return {
    id: "model-mock",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],

    validateConfig(raw: unknown): MockModelConfig {
      if (typeof raw === "object" && raw !== null && "replies" in raw) {
        const replies = (raw as { replies: unknown }).replies;
        if (Array.isArray(replies) && replies.length > 0) {
          return { replies: replies as MockReply[] };
        }
      }
      return {
        replies: [
          "你好！我是插件化 Mock 模型。当前已通过 PluginRuntime 装配完成。",
          "收到，你可以继续测试多轮对话，或输入 /exit 退出。"
        ]
      };
    },

    activate(ctx, config) {
      const provider = new MockModelProvider(config.replies);
      ctx.provide(ModelProviderKey, provider);
    }
  };
}
