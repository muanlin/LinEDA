/**
 * LinEDA - 模型目录与运行时热切换管理器 (ModelCatalog)
 *
 * 参考 OpenCode `/models` 设计：按提供商分组汇聚内置模型预设与当前启动模型，
 * 支持实时检测环境变量密钥状态并在运行时无重启切换底层 ModelProvider。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ModelCatalogEntry,
  ModelCatalogPreset,
  ModelProvider,
  ModelProviderKind,
  ThinkingLevel
} from "../contracts/model.ts";
import { AnthropicMessagesProvider } from "./anthropic-provider.ts";
import { DEEPSEEK_API_KEY_ENV, DeepSeekProvider } from "./deepseek-provider.ts";
import { GLM_ALT_API_KEY_ENV, GLM_API_KEY_ENV, GlmProvider } from "./glm-provider.ts";
import { resolveModelContextSpecs } from "./model-specs.ts";
import { XFYUN_API_KEY_ENV, XfyunProvider } from "./xfyun-provider.ts";

export type { ModelCatalogEntry, ModelCatalogPreset, ModelProviderKind };

export const BUILTIN_MODEL_PRESETS: readonly ModelCatalogPreset[] = [
  // 讯飞星辰 MaaS
  {
    id: "xfyun/spark-x2.6-4b",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "spark-x2.6-4b",
    description: "端侧轻量 · 1M 上下文",
    envNames: [XFYUN_API_KEY_ENV],
    ...resolveModelContextSpecs("spark-x2.6-4b")
  },
  {
    id: "xfyun/spark-x2.6",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "spark-x2.6",
    description: "旗舰 MoE · 代码与智能体",
    envNames: [XFYUN_API_KEY_ENV],
    thinkingLevels: ["enabled", "disabled"],
    ...resolveModelContextSpecs("spark-x2.6")
  },
  {
    id: "xfyun/spark-x2.6-1.7b",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "spark-x2.6-1.7b",
    description: "超轻量端侧模型",
    envNames: [XFYUN_API_KEY_ENV],
    ...resolveModelContextSpecs("spark-x2.6-1.7b")
  },
  {
    id: "xfyun/xopdeepseekv4pro",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "xopdeepseekv4pro",
    description: "DeepSeek-V4-Pro 托管",
    envNames: [XFYUN_API_KEY_ENV],
    thinkingLevels: ["enabled", "disabled"],
    ...resolveModelContextSpecs("xopdeepseekv4pro")
  },
  {
    id: "xfyun/xopqwen36v35b",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "xopqwen36v35b",
    description: "Qwen3.6-35B 托管",
    envNames: [XFYUN_API_KEY_ENV],
    ...resolveModelContextSpecs("xopqwen36v35b")
  },
  {
    id: "xfyun/xopglm5",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "xopglm5",
    description: "GLM-5 托管",
    envNames: [XFYUN_API_KEY_ENV],
    thinkingLevels: ["enabled", "disabled"],
    ...resolveModelContextSpecs("xopglm5")
  },

  // DeepSeek 官方
  {
    id: "deepseek/deepseek-flash",
    providerKind: "deepseek",
    providerLabel: "DeepSeek",
    model: "deepseek-flash",
    description: "V4.1 Flash · 1M 上下文 · 原生视觉与思考",
    envNames: [DEEPSEEK_API_KEY_ENV],
    thinkingLevels: ["enabled", "disabled", "low", "high"],
    ...resolveModelContextSpecs("deepseek-flash")
  },
  {
    id: "deepseek/deepseek-v4-pro",
    providerKind: "deepseek",
    providerLabel: "DeepSeek",
    model: "deepseek-v4-pro",
    description: "旗舰深度推理思考模型 · 1M 上下文",
    envNames: [DEEPSEEK_API_KEY_ENV],
    ...resolveModelContextSpecs("deepseek-v4-pro")
  },

  // 智谱 GLM 官方
  {
    id: "glm/glm-5.4",
    providerKind: "glm",
    providerLabel: "GLM",
    model: "glm-5.4",
    description: "新一代旗舰 · 1M 上下文",
    envNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV],
    thinking: "enabled",
    thinkingLevels: ["enabled", "disabled"],
    ...resolveModelContextSpecs("glm-5.4")
  },
  {
    id: "glm/glm-5.3-flash",
    providerKind: "glm",
    providerLabel: "GLM",
    model: "glm-5.3-flash",
    description: "原生多模态极速版",
    envNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV],
    ...resolveModelContextSpecs("glm-5.3-flash")
  },
  {
    id: "glm/glm-4.7",
    providerKind: "glm",
    providerLabel: "GLM",
    model: "glm-4.7",
    description: "智能体编程主力模型",
    envNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV],
    thinking: "enabled",
    thinkingLevels: ["enabled", "disabled"],
    ...resolveModelContextSpecs("glm-4.7")
  },
  {
    id: "glm/glm-4.7-flash",
    providerKind: "glm",
    providerLabel: "GLM",
    model: "glm-4.7-flash",
    description: "轻量高性价比 Flash",
    envNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV],
    ...resolveModelContextSpecs("glm-4.7-flash")
  },
  {
    id: "glm/glm-4.6",
    providerKind: "glm",
    providerLabel: "GLM",
    model: "glm-4.6",
    description: "200K 上下文编程模型",
    envNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV],
    thinking: "enabled",
    thinkingLevels: ["enabled", "disabled"],
    ...resolveModelContextSpecs("glm-4.6")
  },

  // Anthropic 官方
  {
    id: "anthropic/claude-sonnet-5-5",
    providerKind: "anthropic",
    providerLabel: "Anthropic",
    model: "claude-sonnet-5-5",
    description: "旗舰平衡 · 1M 上下文",
    envNames: ["ANTHROPIC_API_KEY"],
    ...resolveModelContextSpecs("claude-sonnet-5-5")
  },
  {
    id: "anthropic/claude-opus-5-5",
    providerKind: "anthropic",
    providerLabel: "Anthropic",
    model: "claude-opus-5-5",
    description: "深度推理与复杂 Agent · 1M 上下文",
    envNames: ["ANTHROPIC_API_KEY"],
    ...resolveModelContextSpecs("claude-opus-5-5")
  },
  {
    id: "anthropic/claude-haiku-5-5",
    providerKind: "anthropic",
    providerLabel: "Anthropic",
    model: "claude-haiku-5-5",
    description: "极速轻量高性价比",
    envNames: ["ANTHROPIC_API_KEY"],
    ...resolveModelContextSpecs("claude-haiku-5-5")
  },
  {
    id: "anthropic/claude-sonnet-4-6",
    providerKind: "anthropic",
    providerLabel: "Anthropic",
    model: "claude-sonnet-4-6",
    description: "Sonnet 4.6 稳定版 · 1M 上下文",
    envNames: ["ANTHROPIC_API_KEY"],
    ...resolveModelContextSpecs("claude-sonnet-4-6")
  }
];

function resolveEnvKey(
  envNames: readonly string[],
  env: Readonly<Record<string, string | undefined>>
): { apiKey: string; envName: string } | undefined {
  for (const name of envNames) {
    const val = env[name];
    if (typeof val === "string" && val.trim() !== "") {
      return { apiKey: val.trim(), envName: name };
    }
  }
  return undefined;
}

export class ModelCatalog {
  private readonly initialProvider: ModelProvider;
  private readonly initialPresetId: string | undefined;
  private currentProvider: ModelProvider;
  private currentPresetId: string;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly credentialsPath: string | undefined;

  constructor(
    initialProvider: ModelProvider,
    options?: {
      env?: Readonly<Record<string, string | undefined>> | undefined;
      fetchImpl?: typeof fetch | undefined;
      credentialsPath?: string | false | undefined;
    }
  ) {
    this.initialProvider = initialProvider;
    this.currentProvider = initialProvider;
    this.env = options?.env ? { ...options.env } : process.env;
    this.fetchImpl = options?.fetchImpl;
    this.credentialsPath =
      options?.credentialsPath === false
        ? undefined
        : typeof options?.credentialsPath === "string"
          ? options.credentialsPath
          : options?.env || process.env["NODE_TEST_CONTEXT"] !== undefined
            ? undefined
            : process.env["LINEDA_CREDENTIALS_PATH"] ||
              join(homedir(), ".lineda", "credentials.json");

    this.loadSavedCredentials();

    const matched = BUILTIN_MODEL_PRESETS.find(
      (p) => `${p.providerLabel}:${p.model}` === initialProvider.name
    );
    this.initialPresetId = matched?.id;
    this.currentPresetId = matched?.id ?? "initial";
  }

  private loadSavedCredentials(): void {
    if (!this.credentialsPath || !existsSync(this.credentialsPath)) {
      return;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.credentialsPath, "utf8"));
      if (typeof parsed !== "object" || parsed === null) {
        return;
      }
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim() !== "" && !this.env[k]?.trim()) {
          this.env[k] = v.trim();
        }
      }
    } catch {
      // 忽略损坏的本地凭证文件
    }
  }

  private saveCredential(envName: string, apiKey: string): void {
    if (!this.credentialsPath) {
      return;
    }
    try {
      let existing: Record<string, string> = {};
      if (existsSync(this.credentialsPath)) {
        try {
          const parsed: unknown = JSON.parse(readFileSync(this.credentialsPath, "utf8"));
          if (typeof parsed === "object" && parsed !== null) {
            for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
              if (typeof v === "string" && v.trim() !== "") {
                existing[k] = v.trim();
              }
            }
          }
        } catch {
          existing = {};
        }
      }
      existing[envName] = apiKey;
      mkdirSync(dirname(this.credentialsPath), { recursive: true });
      writeFileSync(this.credentialsPath, `${JSON.stringify(existing, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
    } catch {
      // 持久化失败不阻断内存密钥生效
    }
  }

  getMaskedApiKey(envName: string): string | undefined {
    const raw = this.env[envName]?.trim();
    if (!raw) {
      return undefined;
    }
    return raw.length > 8 ? `${raw.slice(0, 3)}...${raw.slice(-4)}` : "****";
  }

  setApiKey(
    envName: string,
    apiKey: string
  ): { updatedEnvName: string; reloadedActive: boolean } {
    const cleanEnv = envName.trim();
    const cleanKey = apiKey.trim();
    if (cleanEnv === "") {
      throw new Error("环境变量名不能为空");
    }
    if (cleanKey === "") {
      throw new Error("API Key 不能为空");
    }

    this.env[cleanEnv] = cleanKey;
    this.saveCredential(cleanEnv, cleanKey);

    let reloadedActive = false;
    const activePreset = BUILTIN_MODEL_PRESETS.find((p) => p.id === this.currentPresetId);
    if (activePreset && activePreset.envNames.includes(cleanEnv)) {
      this.switchModel(activePreset.id, this.currentProvider.thinkingLevel ?? null, true);
      reloadedActive = true;
    }

    return { updatedEnvName: cleanEnv, reloadedActive };
  }

  getCurrentProvider(): ModelProvider {
    return this.currentProvider;
  }

  getCurrentId(): string {
    return this.currentPresetId;
  }

  listEntries(): ModelCatalogEntry[] {
    const entries: ModelCatalogEntry[] = [];

    if (!this.initialPresetId) {
      entries.push({
        id: "initial",
        providerKind: "initial",
        providerLabel: "启动配置",
        model: this.initialProvider.name,
        displayName: this.initialProvider.name,
        description: "当前启动配置文件装配的初始模型",
        envNames: [],
        configured: true,
        active: this.currentPresetId === "initial"
      });
    }

    for (const preset of BUILTIN_MODEL_PRESETS) {
      const hasKey =
        preset.id === this.initialPresetId || resolveEnvKey(preset.envNames, this.env) !== undefined;
      entries.push({
        ...preset,
        displayName: `${preset.providerLabel}:${preset.model}`,
        configured: hasKey,
        active: this.currentPresetId === preset.id
      });
    }

    return entries;
  }

  getSupportedThinkingLevels(presetId?: string): readonly ThinkingLevel[] {
    const id = presetId ?? this.currentPresetId;
    const matched = BUILTIN_MODEL_PRESETS.find((p) => p.id === id);
    return matched?.thinkingLevels ?? [];
  }

  setThinkingLevel(level?: ThinkingLevel): { provider: ModelProvider; entry: ModelCatalogEntry } {
    const supported = this.getSupportedThinkingLevels();
    if (supported.length === 0) {
      throw new Error(`当前模型 '${this.currentProvider.name}' 不支持调整思考强度`);
    }
    return this.switchModel(this.currentPresetId, level ?? null, true);
  }

  switchModel(
    target: string,
    thinkingLevel?: ThinkingLevel | null,
    forceRebuild = false
  ): { provider: ModelProvider; entry: ModelCatalogEntry } {
    const query = target.trim();
    if (query === "") {
      throw new Error("请指定目标模型 ID（如 deepseek/deepseek-chat 或 glm/glm-4.5）");
    }

    if (!forceRebuild && thinkingLevel === undefined && (query === "initial" || query === this.initialPresetId)) {
      if (query === "initial" && this.initialPresetId === undefined) {
        this.currentProvider = this.initialProvider;
        this.currentPresetId = "initial";
        const entry = this.listEntries().find((e) => e.id === "initial")!;
        return { provider: this.currentProvider, entry };
      }
      if (query === this.initialPresetId) {
        this.currentProvider = this.initialProvider;
        this.currentPresetId = this.initialPresetId;
        const entry = this.listEntries().find((e) => e.id === this.initialPresetId)!;
        return { provider: this.currentProvider, entry };
      }
    }

    const lower = query.toLowerCase();
    const matched =
      BUILTIN_MODEL_PRESETS.find((p) => p.id.toLowerCase() === lower) ??
      BUILTIN_MODEL_PRESETS.find((p) => p.model.toLowerCase() === lower) ??
      BUILTIN_MODEL_PRESETS.find((p) => `${p.providerLabel}:${p.model}`.toLowerCase() === lower);

    if (!matched) {
      throw new Error(`未找到模型 '${query}'，输入 /models 查看全部可用提供商与模型`);
    }

    if (!forceRebuild && thinkingLevel === undefined && matched.id === this.initialPresetId) {
      this.currentProvider = this.initialProvider;
      this.currentPresetId = matched.id;
      const entry = this.listEntries().find((e) => e.id === matched.id)!;
      return { provider: this.currentProvider, entry };
    }

    const resolvedKey = resolveEnvKey(matched.envNames, this.env);
    if (!resolvedKey) {
      throw new Error(
        `切换 '${matched.id}' 失败：未检测到环境变量 ${matched.envNames.join(" 或 ")}，请先设置后再试`
      );
    }

    const effectiveDeepSeekThinking: ThinkingLevel | undefined =
      thinkingLevel === null
        ? undefined
        : thinkingLevel !== undefined
          ? thinkingLevel
          : matched.thinking;

    const effectiveThinking: "enabled" | "disabled" | undefined =
      thinkingLevel === null
        ? undefined
        : thinkingLevel === "enabled" || thinkingLevel === "disabled"
          ? thinkingLevel
          : matched.thinking;

    let nextProvider: ModelProvider;
    switch (matched.providerKind) {
      case "deepseek":
        nextProvider = new DeepSeekProvider({
          apiKey: resolvedKey.apiKey,
          apiKeyEnvName: resolvedKey.envName,
          model: matched.model,
          thinking: effectiveDeepSeekThinking,
          fetchImpl: this.fetchImpl
        });
        break;
      case "glm":
        nextProvider = new GlmProvider({
          apiKey: resolvedKey.apiKey,
          apiKeyEnvName: resolvedKey.envName,
          model: matched.model,
          thinking: effectiveThinking,
          fetchImpl: this.fetchImpl
        });
        break;
      case "xfyun":
        nextProvider = new XfyunProvider({
          apiKey: resolvedKey.apiKey,
          apiKeyEnvName: resolvedKey.envName,
          model: matched.model,
          thinking: effectiveThinking,
          fetchImpl: this.fetchImpl
        });
        break;
      case "anthropic":
        nextProvider = new AnthropicMessagesProvider({
          apiKey: resolvedKey.apiKey,
          apiKeyEnvName: resolvedKey.envName,
          model: matched.model,
          fetchImpl: this.fetchImpl
        });
        break;
      default:
        nextProvider = this.initialProvider;
        break;
    }

    this.currentProvider = nextProvider;
    this.currentPresetId = matched.id;
    const entry = this.listEntries().find((e) => e.id === matched.id)!;
    return { provider: nextProvider, entry };
  }
}
