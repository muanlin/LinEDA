/**
 * LinEDA - 官方厂商预设模型插件集合 (model-deepseek / model-glm / model-xfyun)
 *
 * 通过参数化工厂统一校验配置与读取环境变量，内置各平台官方端点与模型预设，
 * 用户仅需在配置中指定插件 id（及可选 model / thinking / temperature）即可接入。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import type { ModelProvider, ThinkingLevel } from "../contracts/model.ts";
import { ModelProviderKey } from "../contracts/services.ts";
import {
  DEEPSEEK_API_KEY_ENV,
  DEEPSEEK_BASE_URL,
  DeepSeekProvider
} from "../model/deepseek-provider.ts";
import {
  GLM_ALT_API_KEY_ENV,
  GLM_API_KEY_ENV,
  GLM_BASE_URL,
  GlmProvider
} from "../model/glm-provider.ts";
import {
  XFYUN_API_KEY_ENV,
  XFYUN_BASE_URL,
  XfyunProvider
} from "../model/xfyun-provider.ts";

export interface PresetModelPluginConfig {
  model: string;
  baseUrl: string;
  apiKeyEnvName: string;
  thinking?: ThinkingLevel | undefined;
  temperature?: number | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxCalls?: number | undefined;
}

interface PresetModelSpec {
  id: string;
  defaultModel: string;
  defaultBaseUrl: string;
  apiKeyEnvNames: readonly [string, ...string[]];
  createProvider: (apiKey: string, resolvedEnvName: string, config: PresetModelPluginConfig) => ModelProvider;
}

function resolveApiKey(
  configuredEnv: string,
  fallbackEnvs: readonly string[]
): { apiKey: string; envName: string } {
  const candidates = [configuredEnv, ...fallbackEnvs.filter((n) => n !== configuredEnv)];
  for (const name of candidates) {
    const val = process.env[name];
    if (typeof val === "string" && val.trim() !== "") {
      return { apiKey: val, envName: name };
    }
  }
  return { apiKey: "", envName: configuredEnv };
}

function createPresetModelPlugin(spec: PresetModelSpec): PluginDefinition<PresetModelPluginConfig> {
  return {
    id: spec.id,
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],

    validateConfig(raw: unknown): PresetModelPluginConfig {
      if (raw !== undefined && (typeof raw !== "object" || raw === null)) {
        throw new Error(`${spec.id} 配置必须是对象`);
      }
      const r = (raw ?? {}) as Record<string, unknown>;
      const model =
        typeof r["model"] === "string" && r["model"].trim() !== ""
          ? r["model"].trim()
          : spec.defaultModel;
      const baseUrl =
        typeof r["baseUrl"] === "string" && r["baseUrl"].trim() !== ""
          ? r["baseUrl"].trim()
          : spec.defaultBaseUrl;
      const apiKeyEnvName =
        typeof r["apiKeyEnvName"] === "string" && r["apiKeyEnvName"].trim() !== ""
          ? r["apiKeyEnvName"].trim()
          : spec.apiKeyEnvNames[0];
      const thinking =
        r["thinking"] === "enabled" ||
        r["thinking"] === "disabled" ||
        r["thinking"] === "low" ||
        r["thinking"] === "medium" ||
        r["thinking"] === "high"
          ? r["thinking"]
          : undefined;

      return {
        model,
        baseUrl,
        apiKeyEnvName,
        thinking,
        temperature: typeof r["temperature"] === "number" ? r["temperature"] : undefined,
        timeoutMs: typeof r["timeoutMs"] === "number" ? r["timeoutMs"] : undefined,
        defaultMaxTokens:
          typeof r["defaultMaxTokens"] === "number" ? r["defaultMaxTokens"] : undefined,
        maxCalls: typeof r["maxCalls"] === "number" ? r["maxCalls"] : undefined
      };
    },

    activate(ctx, config) {
      const { apiKey, envName } = resolveApiKey(config.apiKeyEnvName, spec.apiKeyEnvNames);
      const provider = spec.createProvider(apiKey, envName, config);
      ctx.provide(ModelProviderKey, provider);
    }
  };
}

export function createDeepSeekModelPlugin(): PluginDefinition<PresetModelPluginConfig> {
  return createPresetModelPlugin({
    id: "model-deepseek",
    defaultModel: "deepseek-flash",
    defaultBaseUrl: DEEPSEEK_BASE_URL,
    apiKeyEnvNames: [DEEPSEEK_API_KEY_ENV],
    createProvider: (apiKey, envName, config) =>
      new DeepSeekProvider({
        apiKey,
        apiKeyEnvName: envName,
        baseUrl: config.baseUrl,
        model: config.model,
        thinking: config.thinking,
        temperature: config.temperature,
        timeoutMs: config.timeoutMs,
        defaultMaxTokens: config.defaultMaxTokens,
        maxCalls: config.maxCalls
      })
  });
}

export function createGlmModelPlugin(): PluginDefinition<PresetModelPluginConfig> {
  return createPresetModelPlugin({
    id: "model-glm",
    defaultModel: "glm-5.4",
    defaultBaseUrl: GLM_BASE_URL,
    apiKeyEnvNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV],
    createProvider: (apiKey, envName, config) =>
      new GlmProvider({
        apiKey,
        apiKeyEnvName: envName,
        baseUrl: config.baseUrl,
        model: config.model,
        thinking:
          config.thinking === "enabled" || config.thinking === "disabled"
            ? config.thinking
            : undefined,
        temperature: config.temperature,
        timeoutMs: config.timeoutMs,
        defaultMaxTokens: config.defaultMaxTokens,
        maxCalls: config.maxCalls
      })
  });
}

export function createXfyunModelPlugin(): PluginDefinition<PresetModelPluginConfig> {
  return createPresetModelPlugin({
    id: "model-xfyun",
    defaultModel: "spark-x2.6-4b",
    defaultBaseUrl: XFYUN_BASE_URL,
    apiKeyEnvNames: [XFYUN_API_KEY_ENV],
    createProvider: (apiKey, envName, config) =>
      new XfyunProvider({
        apiKey,
        apiKeyEnvName: envName,
        baseUrl: config.baseUrl,
        model: config.model,
        thinking:
          config.thinking === "enabled" || config.thinking === "disabled"
            ? config.thinking
            : undefined,
        temperature: config.temperature,
        timeoutMs: config.timeoutMs,
        defaultMaxTokens: config.defaultMaxTokens,
        maxCalls: config.maxCalls
      })
  });
}
