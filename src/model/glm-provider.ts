/**
 * LinEDA - 智谱 GLM 官方 HTTP 模型适配器
 *
 * 依据智谱 AI 开放文档 (`https://docs.bigmodel.cn/cn/api/introduction`)：
 * - Base URL: `https://open.bigmodel.cn/api/paas/v4`
 * - 默认模型: `glm-4.5`，支持 `glm-4.5-air` / `glm-4.5-flash` / `glm-4.6` / `glm-4-plus`
 * - 支持混合推理开关 `thinking: { type: "enabled" | "disabled" }` 与采样温度 `temperature`
 * - 默认鉴权环境变量: `ZHIPU_API_KEY`（兼容 `GLM_API_KEY`）
 */

import { buildReasoningExtraBody } from "./http-transport.ts";
import { OpenAICompatibleProvider } from "./openai-compatible-provider.ts";

export const GLM_BASE_URL = "https://open.bigmodel.cn/api/paas/v4";
export const GLM_API_KEY_ENV = "ZHIPU_API_KEY";
export const GLM_ALT_API_KEY_ENV = "GLM_API_KEY";
export const GLM_MODELS = [
  "glm-5.4",
  "glm-5.3-flash",
  "glm-4.7",
  "glm-4.7-flash",
  "glm-4.6"
] as const;

export type GlmModelId = (typeof GLM_MODELS)[number] | (string & {});

export interface GlmOptions {
  apiKey: string;
  apiKeyEnvName?: string | undefined;
  baseUrl?: string | undefined;
  model?: GlmModelId | undefined;
  thinking?: "enabled" | "disabled" | undefined;
  temperature?: number | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxCalls?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export class GlmProvider extends OpenAICompatibleProvider {
  constructor(options: GlmOptions) {
    super({
      providerLabel: "GLM",
      apiKeyEnvName: options.apiKeyEnvName ?? GLM_API_KEY_ENV,
      apiKey: options.apiKey,
      baseUrl: options.baseUrl ?? GLM_BASE_URL,
      model: options.model ?? "glm-5.4",
      timeoutMs: options.timeoutMs,
      defaultMaxTokens: options.defaultMaxTokens,
      maxCalls: options.maxCalls,
      thinkingLevel: options.thinking,
      extraBody: buildReasoningExtraBody({
        thinking: options.thinking,
        temperature: options.temperature
      }),
      fetchImpl: options.fetchImpl
    });
  }
}
