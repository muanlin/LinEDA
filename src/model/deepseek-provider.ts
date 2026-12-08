/**
 * LinEDA - DeepSeek 官方 HTTP 模型适配器
 *
 * 依据 DeepSeek API 官方文档 (`https://api-docs.deepseek.com/zh-cn/`)：
 * - Base URL: `https://api.deepseek.com`
 * - 默认模型: `deepseek-flash`（对应 DeepSeek-V4.1-Flash-1017，支持 1M 上下文、原生多模态视觉、
 *   思考模式 `thinking` / `reasoning_effort` 与工具调用，最大输出 384K）；
 * - 旗舰推理模型: `deepseek-v4-pro` / `deepseek-reasoner`（输出 `reasoning_content` 且不透传采样温度）；
 * - 默认鉴权环境变量: `DEEPSEEK_API_KEY`
 */

import type { ThinkingLevel } from "../contracts/model.ts";
import { buildReasoningExtraBody } from "./http-transport.ts";
import { OpenAICompatibleProvider } from "./openai-compatible-provider.ts";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEEPSEEK_API_KEY_ENV = "DEEPSEEK_API_KEY";
export const DEEPSEEK_MODELS = ["deepseek-flash", "deepseek-v4-pro"] as const;

export type DeepSeekModelId = (typeof DEEPSEEK_MODELS)[number] | (string & {});

export interface DeepSeekOptions {
  apiKey: string;
  apiKeyEnvName?: string | undefined;
  baseUrl?: string | undefined;
  model?: DeepSeekModelId | undefined;
  thinking?: ThinkingLevel | undefined;
  temperature?: number | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxCalls?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

function buildDeepSeekExtraBody(
  model: string,
  thinking: ThinkingLevel | undefined,
  temperature: number | undefined
): Record<string, unknown> | undefined {
  const lower = model.toLowerCase();
  const isPureReasoner = lower === "deepseek-reasoner" || lower === "deepseek-v4-pro";
  const isV4Flash =
    lower === "deepseek-flash" ||
    lower === "deepseek-v4-flash" ||
    lower === "deepseek-v4.1-flash" ||
    lower === "deepseek-v4-flash-vision-exp";

  if (isPureReasoner) {
    return undefined;
  }

  if (isV4Flash) {
    if (thinking === "disabled") {
      return buildReasoningExtraBody({ thinking: "disabled", temperature });
    }
    if (thinking === "enabled") {
      return { thinking: { type: "enabled" } };
    }
    if (thinking === "low" || thinking === "medium" || thinking === "high") {
      return {
        thinking: { type: "enabled" },
        reasoning_effort: thinking === "medium" ? "high" : thinking
      };
    }
    // DeepSeek-V4.1-Flash 默认启用思考模式，官方规范要求思考模式下不透传 temperature
    return undefined;
  }

  return buildReasoningExtraBody({
    thinking: thinking === "enabled" || thinking === "disabled" ? thinking : undefined,
    temperature
  });
}

export class DeepSeekProvider extends OpenAICompatibleProvider {
  constructor(options: DeepSeekOptions) {
    const model = options.model ?? "deepseek-flash";
    const lower = model.toLowerCase();
    const isThinkingCapable =
      lower === "deepseek-flash" ||
      lower === "deepseek-v4-flash" ||
      lower === "deepseek-v4.1-flash" ||
      lower === "deepseek-v4-pro" ||
      lower === "deepseek-reasoner";
    const extraBody = buildDeepSeekExtraBody(model, options.thinking, options.temperature);

    super({
      providerLabel: "DeepSeek",
      apiKeyEnvName: options.apiKeyEnvName ?? DEEPSEEK_API_KEY_ENV,
      apiKey: options.apiKey,
      baseUrl: options.baseUrl ?? DEEPSEEK_BASE_URL,
      model,
      timeoutMs: options.timeoutMs ?? 120_000,
      defaultMaxTokens: options.defaultMaxTokens ?? (isThinkingCapable ? 32_768 : 8_192),
      maxCalls: options.maxCalls,
      thinkingLevel: options.thinking,
      extraBody,
      fetchImpl: options.fetchImpl
    });
  }
}
