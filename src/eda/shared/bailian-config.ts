export const BAILIAN_SHARED_DEFAULTS = {
  providerLabel: "阿里云百炼",
  baseUrl: "https://ws-dvf1btcdvmua6h7b.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  apiKeyEnvName: "BAILIAN_API_KEY",
  legacyApiKeyEnvName: "DEEPSEEK_API_KEY",
  enableThinking: true,
  // DeepSeek V4 model specs: https://api-docs.deepseek.com/quick_start/pricing
  contextWindow: 1_000_000,
  maxOutputTokens: 384_000,
  timeoutMs: 120_000,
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

export function resolveBailianApiKey(current: string | undefined, legacy: string | undefined): string | undefined {
  const currentKey = current?.trim();
  if (currentKey) return currentKey;
  const legacyKey = legacy?.trim();
  return legacyKey || undefined;
}

export function resolveLinEdaProfile(
  configured: string | undefined,
  hasBailianCredential: boolean
): LinEdaProfile {
  const profile = configured?.trim();
  if (!profile) return hasBailianCredential ? "bailian-pro" : "mock";
  if (profile === "mock" || profile === "bailian-flash" || profile === "bailian-pro") return profile;
  throw new Error("LINEDA_DEFAULT_PROFILE 必须是 mock、bailian-flash 或 bailian-pro");
}
