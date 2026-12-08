/**
 * LinEDA - 讯飞星辰 MaaS 官方 HTTP 模型适配器
 *
 * 依据讯飞星辰 MaaS 官方接入文档 (`https://maas.xfyun.cn`)：
 * - Base URL: `https://maas-api.cn-huabei-1.xf-yun.com/v2`
 * - 默认模型: `spark-x2.6-4b`（支持 `spark-x2.6`、`spark-x2.5`、`xsparkx2flash` 及平台集成模型）
 * - 默认鉴权环境变量: `XFYUN_API_KEY`
 */

import { buildReasoningExtraBody } from "./http-transport.ts";
import { OpenAICompatibleProvider } from "./openai-compatible-provider.ts";

export const XFYUN_BASE_URL = "https://maas-api.cn-huabei-1.xf-yun.com/v2";
export const XFYUN_API_KEY_ENV = "XFYUN_API_KEY";
export const XFYUN_MODELS = [
  "spark-x2.6-4b",
  "spark-x2.6",
  "spark-x2.6-1.7b",
  "xopdeepseekv4pro",
  "xopqwen36v35b",
  "xopglm5"
] as const;

export type XfyunModelId = (typeof XFYUN_MODELS)[number] | (string & {});

export interface XfyunOptions {
  apiKey: string;
  apiKeyEnvName?: string | undefined;
  baseUrl?: string | undefined;
  model?: XfyunModelId | undefined;
  thinking?: "enabled" | "disabled" | undefined;
  temperature?: number | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxCalls?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export class XfyunProvider extends OpenAICompatibleProvider {
  constructor(options: XfyunOptions) {
    super({
      providerLabel: "XfyunSpark",
      apiKeyEnvName: options.apiKeyEnvName ?? XFYUN_API_KEY_ENV,
      apiKey: options.apiKey,
      baseUrl: options.baseUrl ?? XFYUN_BASE_URL,
      model: options.model ?? "spark-x2.6-4b",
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
