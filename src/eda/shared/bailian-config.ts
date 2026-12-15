import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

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
    "deepseek-v4.1-flash-1017",
    "deepseek-v4.1-flash-1214"
  ] as const,
  profiles: {
    flash: "deepseek-v4.1-flash-1214",
    pro: "deepseek-v4-pro-0813"
  }
} as const;

export type BailianProfile = keyof typeof BAILIAN_SHARED_DEFAULTS.profiles;
export type LinEdaProfile = "mock" | "bailian-flash" | "bailian-pro";

export function inferBailianProfile(model: string): BailianProfile {
  return /pro/i.test(model) ? "pro" : "flash";
}

export function resolveBailianModelPrefPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = env["LINEDA_MODEL_PREF_PATH"];
  if (configured !== undefined) {
    const trimmed = configured.trim();
    if (!trimmed || /^(?:off|none|false|0)$/i.test(trimmed)) return undefined;
    return resolve(trimmed);
  }
  return resolve(homedir(), ".lineda", "model-preference.json");
}

export function readPersistedBailianModel(prefPath = resolveBailianModelPrefPath()): string | undefined {
  if (!prefPath) return undefined;
  try {
    const raw: unknown = JSON.parse(readFileSync(prefPath, "utf-8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const model = (raw as Record<string, unknown>)["model"];
    if (typeof model !== "string") return undefined;
    const trimmed = model.trim();
    return (BAILIAN_SHARED_DEFAULTS.models as readonly string[]).includes(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export function writePersistedBailianModel(model: string, prefPath = resolveBailianModelPrefPath()): boolean {
  if (!prefPath) return false;
  const trimmed = model.trim();
  if (!trimmed) return false;
  try {
    mkdirSync(dirname(prefPath), { recursive: true });
    const payload = {
      model: trimmed,
      profile: inferBailianProfile(trimmed),
      updatedAt: new Date().toISOString()
    };
    writeFileSync(prefPath, JSON.stringify(payload, null, 2) + "\n", "utf-8");
    return true;
  } catch {
    return false;
  }
}

export function clearPersistedBailianModel(prefPath = resolveBailianModelPrefPath()): void {
  if (!prefPath) return;
  try {
    rmSync(prefPath, { force: true });
  } catch {
    // 忽略清理异常
  }
}

export function resolveLinEdaProfile(
  configured: string | undefined,
  hasBailianCredential: boolean,
  persistedModel?: string
): LinEdaProfile {
  const profile = configured?.trim();
  if (!profile) {
    if (!hasBailianCredential) return "mock";
    if (persistedModel?.trim()) {
      return inferBailianProfile(persistedModel.trim()) === "pro" ? "bailian-pro" : "bailian-flash";
    }
    return "bailian-flash";
  }
  if (profile === "mock" || profile === "bailian-flash" || profile === "bailian-pro") return profile;
  throw new Error("LINEDA_DEFAULT_PROFILE 必须是 mock、bailian-flash 或 bailian-pro");
}
