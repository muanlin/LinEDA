/**
 * LinEDA - 模型上下文窗口与输出上限官方规格表 (Model Specs)
 *
 * 依据各厂商官方文档统一维护内置模型的上下文窗口（contextWindow）、
 * 官方最大输出上限（maxOutputTokens）与推荐单次请求 max_tokens（defaultMaxTokens），
 * 并提供针对任意自定义模型名称的启发式回退推断与动态压缩预算计算。
 */

export interface ModelContextSpec {
  /** 模型官方支持的最大上下文窗口（Input + Output Token 数） */
  readonly contextWindow: number;
  /** 模型官方支持的最大单次输出 Token 数 */
  readonly maxOutputTokens: number;
  /** 推荐默认单次请求 max_tokens（避免过小截断大文件写入或工具调用 JSON） */
  readonly defaultMaxTokens: number;
}

export interface DynamicContextBudget {
  readonly contextWindow: number;
  readonly outputReserveTokens: number;
  readonly usableContextTokens: number;
  readonly thresholdRatio: number;
  readonly compactTriggerTokens: number;
  readonly recommendedMaxTotalChars: number;
  readonly recommendedMaxMessages: number;
}

/**
 * 内置模型官方规格表（键为小写裸模型名，不含 `Provider:` 前缀）。
 */
export const KNOWN_MODEL_SPECS: Readonly<Record<string, ModelContextSpec>> = {
  // 讯飞星辰 MaaS（Spark X2.6 系列支持 1M 上下文；托管第三方模型按平台对应规格）
  "spark-x2.6-4b": { contextWindow: 1_000_000, maxOutputTokens: 32_768, defaultMaxTokens: 16_384 },
  "spark-x2.6": { contextWindow: 1_000_000, maxOutputTokens: 65_536, defaultMaxTokens: 16_384 },
  "spark-x2.6-1.7b": { contextWindow: 1_000_000, maxOutputTokens: 16_384, defaultMaxTokens: 8_192 },
  "xopdeepseekv4pro": { contextWindow: 1_000_000, maxOutputTokens: 128_000, defaultMaxTokens: 32_768 },
  "xopqwen36v35b": { contextWindow: 262_144, maxOutputTokens: 65_536, defaultMaxTokens: 16_384 },
  "xopglm5": { contextWindow: 200_000, maxOutputTokens: 128_000, defaultMaxTokens: 16_384 },

  // DeepSeek 官方（DeepSeek-V4 / V4.1-Flash 官方 1M 上下文，最高 384K 输出）
  "deepseek-flash": { contextWindow: 1_000_000, maxOutputTokens: 384_000, defaultMaxTokens: 32_768 },
  "deepseek-v4-pro": { contextWindow: 1_000_000, maxOutputTokens: 384_000, defaultMaxTokens: 32_768 },
  "deepseek-chat": { contextWindow: 128_000, maxOutputTokens: 8_192, defaultMaxTokens: 8_192 },
  "deepseek-reasoner": { contextWindow: 128_000, maxOutputTokens: 65_536, defaultMaxTokens: 16_384 },

  // 智谱 GLM 官方（GLM-5.4/5.3-Flash 1M；GLM-4.7/4.6 200K；GLM-4.7-Flash 128K 安全下限）
  "glm-5.4": { contextWindow: 1_000_000, maxOutputTokens: 128_000, defaultMaxTokens: 16_384 },
  "glm-5.3-flash": { contextWindow: 1_000_000, maxOutputTokens: 128_000, defaultMaxTokens: 16_384 },
  "glm-4.7": { contextWindow: 200_000, maxOutputTokens: 128_000, defaultMaxTokens: 16_384 },
  "glm-4.7-flash": { contextWindow: 131_072, maxOutputTokens: 65_536, defaultMaxTokens: 16_384 },
  "glm-4.6": { contextWindow: 200_000, maxOutputTokens: 128_000, defaultMaxTokens: 16_384 },

  // Anthropic Claude 官方（Claude 5.5 与 Sonnet 4.6 支持 1M 上下文、128K 输出）
  "claude-sonnet-5-5": { contextWindow: 1_000_000, maxOutputTokens: 128_000, defaultMaxTokens: 16_384 },
  "claude-opus-5-5": { contextWindow: 1_000_000, maxOutputTokens: 128_000, defaultMaxTokens: 32_768 },
  "claude-haiku-5-5": { contextWindow: 1_000_000, maxOutputTokens: 128_000, defaultMaxTokens: 16_384 },
  "claude-sonnet-4-6": { contextWindow: 1_000_000, maxOutputTokens: 128_000, defaultMaxTokens: 16_384 }
};

export const FALLBACK_MODEL_SPEC: ModelContextSpec = {
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  defaultMaxTokens: 16_384
};

/** 剥离可选 `ProviderLabel:` 或 `provider/` 前缀，提取归一化小写模型名 */
function extractBareModelKey(rawModelName: string): string {
  let clean = rawModelName.trim().toLowerCase();
  const colonIdx = clean.lastIndexOf(":");
  if (colonIdx !== -1) {
    clean = clean.slice(colonIdx + 1).trim();
  }
  const slashIdx = clean.lastIndexOf("/");
  if (slashIdx !== -1) {
    clean = clean.slice(slashIdx + 1).trim();
  }
  return clean;
}

/**
 * 根据模型名或自定义 provider 名称解析官方/启发式上下文规格。
 * 优先级：精确表匹配 -> 常见主流模型家族启发式匹配 -> 128K 安全默认值。
 */
export function resolveModelContextSpecs(
  modelName: string,
  overrides?: {
    readonly contextWindow?: number | undefined;
    readonly maxOutputTokens?: number | undefined;
    readonly defaultMaxTokens?: number | undefined;
  }
): ModelContextSpec {
  const bare = extractBareModelKey(modelName);
  let base: ModelContextSpec | undefined = KNOWN_MODEL_SPECS[bare];

  if (!base) {
    // 启发式匹配主流外部/自定义模型家族，确保自定义接入同样获得合理的动态阈值；
    // 端侧/本地小参数模型优先归类为保守 32K 窗口（1M 端侧特例已在 KNOWN_MODEL_SPECS 精确列出）
    if (/(?:^|[-_])(0\.5b|1\.5b|1\.7b|2b|3b|4b|7b|8b)(?:$|[-_])/.test(bare)) {
      base = { contextWindow: 32_768, maxOutputTokens: 8_192, defaultMaxTokens: 4_096 };
    } else if (/^(gemini-2\.5|gemini-3|gpt-4\.1|claude-.*-5-|claude-sonnet-4-6|deepseek-v4|glm-5\.[34]|spark-x2\.6)/.test(bare)) {
      base = { contextWindow: 1_000_000, maxOutputTokens: 65_536, defaultMaxTokens: 16_384 };
    } else if (/^(gpt-5|qwen3\.6|qwen3-coder)/.test(bare)) {
      base = { contextWindow: 262_144, maxOutputTokens: 65_536, defaultMaxTokens: 16_384 };
    } else if (/^(claude-3-5|claude-3-7|claude-sonnet-4|claude-opus-4|glm-4\.[67]|glm-5)/.test(bare)) {
      base = { contextWindow: 200_000, maxOutputTokens: 65_536, defaultMaxTokens: 16_384 };
    } else if (/^(gpt-4o|o1|o3|o4|qwen2\.5|qwen3)/.test(bare)) {
      base = { contextWindow: 128_000, maxOutputTokens: 16_384, defaultMaxTokens: 16_384 };
    } else if (bare === "mock" || bare.startsWith("mock")) {
      base = { contextWindow: 128_000, maxOutputTokens: 16_384, defaultMaxTokens: 8_192 };
    } else {
      base = FALLBACK_MODEL_SPEC;
    }
  }

  const contextWindow =
    overrides?.contextWindow && overrides.contextWindow >= 1024
      ? Math.floor(overrides.contextWindow)
      : base.contextWindow;
  const maxOutputTokens =
    overrides?.maxOutputTokens && overrides.maxOutputTokens >= 256
      ? Math.floor(overrides.maxOutputTokens)
      : base.maxOutputTokens;
  const defaultMaxTokens =
    overrides?.defaultMaxTokens && overrides.defaultMaxTokens >= 256
      ? Math.min(Math.floor(overrides.defaultMaxTokens), maxOutputTokens)
      : Math.min(base.defaultMaxTokens, maxOutputTokens);

  return {
    contextWindow,
    maxOutputTokens,
    defaultMaxTokens
  };
}

/**
 * 根据模型实际上下文窗口动态计算安全可用输入预算与自动压缩触发阈值：
 * - 为单次输出预留足够 headroom（不超过窗口的 15%）；
 * - 1M 超大窗口使用 0.78 阈值，128K–256K 使用 0.80，小模型（<= 64K）提早至 0.75 防止溢出。
 */
export function computeDynamicContextBudget(
  spec: Pick<ModelContextSpec, "contextWindow" | "defaultMaxTokens">,
  overrideThresholdRatio?: number
): DynamicContextBudget {
  const contextWindow = Math.max(2_048, Math.floor(spec.contextWindow));
  const outputReserveTokens = Math.min(
    spec.defaultMaxTokens,
    Math.max(1_024, Math.floor(contextWindow * 0.15))
  );
  const usableContextTokens = Math.max(1_024, contextWindow - outputReserveTokens);

  const defaultRatio =
    contextWindow >= 500_000
      ? 0.78
      : contextWindow <= 65_536
        ? 0.75
        : 0.8;
  const thresholdRatio =
    typeof overrideThresholdRatio === "number" &&
    overrideThresholdRatio > 0 &&
    overrideThresholdRatio <= 1
      ? overrideThresholdRatio
      : defaultRatio;

  const compactTriggerTokens = Math.floor(usableContextTokens * thresholdRatio);
  // 与上下文窗口联动的推荐字符与消息上限（约 2.4 chars/token 混合中英口径）
  const recommendedMaxTotalChars = Math.max(
    64_000,
    Math.min(2_400_000, Math.floor(usableContextTokens * 2.4))
  );
  const recommendedMaxMessages = Math.max(
    48,
    Math.min(400, Math.floor(usableContextTokens / 1_000))
  );

  return {
    contextWindow,
    outputReserveTokens,
    usableContextTokens,
    thresholdRatio,
    compactTriggerTokens,
    recommendedMaxTotalChars,
    recommendedMaxMessages
  };
}
