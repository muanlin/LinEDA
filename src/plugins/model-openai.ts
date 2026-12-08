/**
 * LinEDA - OpenAI 兼容模型插件 (model-openai)
 * 支持通过配置切换 DeepSeek、讯飞星辰 MaaS 等任意 OpenAI 兼容服务。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ModelProviderKey } from "../contracts/services.ts";
import { OpenAICompatibleProvider } from "../model/openai-compatible-provider.ts";

export interface OpenAIModelPluginConfig {
  providerLabel: string;
  baseUrl: string;
  model: string;
  apiKeyEnvName: string;
  timeoutMs?: number | undefined;
  maxCalls?: number | undefined;
  defaultMaxTokens?: number | undefined;
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
}

export function createOpenAIModelPlugin(): PluginDefinition<OpenAIModelPluginConfig> {
  return {
    id: "model-openai",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],

    validateConfig(raw: unknown): OpenAIModelPluginConfig {
      if (typeof raw !== "object" || raw === null) {
        throw new Error("model-openai 配置必须是对象");
      }
      const r = raw as Record<string, unknown>;
      const providerLabel = r["providerLabel"];
      const baseUrl = r["baseUrl"];
      const model = r["model"];
      const apiKeyEnvName = r["apiKeyEnvName"];

      if (
        typeof providerLabel !== "string" ||
        typeof baseUrl !== "string" ||
        typeof model !== "string" ||
        typeof apiKeyEnvName !== "string"
      ) {
        throw new Error(
          "model-openai 配置必须包含字符串字段: providerLabel, baseUrl, model, apiKeyEnvName"
        );
      }

      return {
        providerLabel,
        baseUrl,
        model,
        apiKeyEnvName,
        timeoutMs: typeof r["timeoutMs"] === "number" ? r["timeoutMs"] : undefined,
        maxCalls: typeof r["maxCalls"] === "number" ? r["maxCalls"] : undefined,
        defaultMaxTokens:
          typeof r["defaultMaxTokens"] === "number" && r["defaultMaxTokens"] > 0
            ? r["defaultMaxTokens"]
            : undefined,
        contextWindow:
          typeof r["contextWindow"] === "number" && r["contextWindow"] >= 1024
            ? Math.floor(r["contextWindow"])
            : undefined,
        maxOutputTokens:
          typeof r["maxOutputTokens"] === "number" && r["maxOutputTokens"] >= 256
            ? Math.floor(r["maxOutputTokens"])
            : undefined
      };
    },

    activate(ctx, config) {
      const apiKey = process.env[config.apiKeyEnvName] ?? "";
      const provider = new OpenAICompatibleProvider({
        providerLabel: config.providerLabel,
        apiKeyEnvName: config.apiKeyEnvName,
        apiKey,
        baseUrl: config.baseUrl,
        model: config.model,
        timeoutMs: config.timeoutMs,
        maxCalls: config.maxCalls,
        defaultMaxTokens: config.defaultMaxTokens,
        contextWindow: config.contextWindow,
        maxOutputTokens: config.maxOutputTokens
      });
      ctx.provide(ModelProviderKey, provider);
    }
  };
}
