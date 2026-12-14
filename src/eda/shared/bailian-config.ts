export const BAILIAN_SHARED_DEFAULTS = {
  providerLabel: "阿里云百炼",
  baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  apiKeyEnvName: "BAILIAN_API_KEY",
  searchApiKeyEnvName: "DEEPSEEK_API_KEY",
  enableThinking: true,
  // DeepSeek V4 model specs: https://api-docs.deepseek.com/quick_start/pricing
  contextWindow: 1_000_000,
  maxOutputTokens: 384_000,
  // 空闲超时：响应连续 timeoutMs 未收到新数据即中断；模型持续输出思考时不触发
  timeoutMs: 120_000,
  // 单次请求总时长上限：思考再长也由本项兜底
  maxRequestMs: 600_000,
  // 服务端联网工具（可选）：off 关闭；bailian 发送百炼 enable_search；deepseek 声明 DeepSeek 官方
  // deepseek_web_search / deepseek_read_url。两种方式都取决于所用模型服务是否支持，默认关闭。
  webSearch: "off",
  reasoningEffort: undefined,
  maxCalls: 500,
  defaultMaxTokens: 32_768,
  models: [
    "deepseek-v4-pro",
    "deepseek-v4-pro-0813",
    "deepseek-v4.1-flash-1017"
  ] as const,
  profiles: {
    flash: "deepseek-v4.1-flash-1017",
    pro: "deepseek-v4-pro-0813"
  }
} as const;

export type BailianProfile = keyof typeof BAILIAN_SHARED_DEFAULTS.profiles;
export type LinEdaProfile = "mock" | "bailian-flash" | "bailian-pro";

export function resolveLinEdaProfile(
  configured: string | undefined,
  hasBailianCredential: boolean
): LinEdaProfile {
  const profile = configured?.trim();
  if (!profile) return hasBailianCredential ? "bailian-pro" : "mock";
  if (profile === "mock" || profile === "bailian-flash" || profile === "bailian-pro") return profile;
  throw new Error("LINEDA_DEFAULT_PROFILE 必须是 mock、bailian-flash 或 bailian-pro");
}
