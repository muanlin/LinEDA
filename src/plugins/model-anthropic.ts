/**
 * LinEDA - Anthropic Messages 模型插件 (model-anthropic)
 * 支持接入 Anthropic 官方 `/v1/messages` 或任意兼容代理网关。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ModelProviderKey } from "../contracts/services.ts";
import { AnthropicMessagesProvider } from "../model/anthropic-provider.ts";

export interface AnthropicModelPluginConfig {
  providerLabel: string;
  baseUrl: string;
  model: string;
  apiKeyEnvName: string;
  anthropicVersion?: string | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  maxCalls?: number | undefined;
}

export function createAnthropicModelPlugin(): PluginDefinition<AnthropicModelPluginConfig> {
  return {
    id: "model-anthropic",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],

    validateConfig(raw: unknown): AnthropicModelPluginConfig {
      if (typeof raw !== "object" || raw === null) {
        throw new Error("model-anthropic 配置必须是对象");
      }
      const r = raw as Record<string, unknown>;
      const model = r["model"];
      if (typeof model !== "string" || model.trim() === "") {
        throw new Error("model-anthropic 配置必须包含非空字符串字段: model");
      }

      const providerLabel =
        typeof r["providerLabel"] === "string" && r["providerLabel"].trim() !== ""
          ? r["providerLabel"]
          : "Anthropic";
      const baseUrl =
        typeof r["baseUrl"] === "string" && r["baseUrl"].trim() !== ""
          ? r["baseUrl"]
          : "https://api.anthropic.com";
      const apiKeyEnvName =
        typeof r["apiKeyEnvName"] === "string" && r["apiKeyEnvName"].trim() !== ""
          ? r["apiKeyEnvName"]
          : "ANTHROPIC_API_KEY";

      return {
        providerLabel,
        baseUrl,
        model: model.trim(),
        apiKeyEnvName,
        anthropicVersion:
          typeof r["anthropicVersion"] === "string" && r["anthropicVersion"].trim() !== ""
            ? r["anthropicVersion"]
            : undefined,
        timeoutMs: typeof r["timeoutMs"] === "number" ? r["timeoutMs"] : undefined,
        defaultMaxTokens:
          typeof r["defaultMaxTokens"] === "number" ? r["defaultMaxTokens"] : undefined,
        contextWindow:
          typeof r["contextWindow"] === "number" && r["contextWindow"] >= 1024
            ? Math.floor(r["contextWindow"])
            : undefined,
        maxOutputTokens:
          typeof r["maxOutputTokens"] === "number" && r["maxOutputTokens"] >= 256
            ? Math.floor(r["maxOutputTokens"])
            : undefined,
        maxCalls: typeof r["maxCalls"] === "number" ? r["maxCalls"] : undefined
      };
    },

    activate(ctx, config) {
      const apiKey = process.env[config.apiKeyEnvName] ?? "";
      const provider = new AnthropicMessagesProvider({
        providerLabel: config.providerLabel,
        apiKeyEnvName: config.apiKeyEnvName,
        apiKey,
        baseUrl: config.baseUrl,
        model: config.model,
        anthropicVersion: config.anthropicVersion,
        timeoutMs: config.timeoutMs,
        defaultMaxTokens: config.defaultMaxTokens,
        contextWindow: config.contextWindow,
        maxOutputTokens: config.maxOutputTokens,
        maxCalls: config.maxCalls
      });
      ctx.provide(ModelProviderKey, provider);
    }
  };
}
