/**
 * LinEDA - P6-4 基础上下文预算与投影插件 (context-basic)
 *
 * 职责：
 * 1. 不修改 SessionService 中保存的原始完整历史，仅生成发往模型的裁剪视图；
 * 2. 始终保留系统消息 (system)；
 * 3. 截断过长的历史工具输出；
 * 4. 裁剪旧消息时，以“完整交互组”为单位（不切断 assistant toolCalls 与对应的 tool 结果）。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CompactionServiceKey,
  ContextBuilderKey,
  ModelProviderKey,
  SessionServiceKey
} from "../contracts/services.ts";
import type { ChatMessage, ModelProvider } from "../contracts/model.ts";
import { computeDynamicContextBudget, resolveModelContextSpecs } from "../model/model-specs.ts";
import { formatCompactionSummaryMessage, groupAtomicMessages } from "../context/compaction.ts";

export interface BasicContextConfig {
  /** 显式覆盖最大保留消息数；省略时随当前模型官方上下文窗口动态伸缩 */
  maxMessages?: number | undefined;
  maxToolOutputChars: number;
  olderToolOutputChars: number;
  recentFullGroups: number;
  /** 显式覆盖最大保留字符数；省略时随当前模型官方上下文窗口动态伸缩 */
  maxTotalChars?: number | undefined;
}

const DEFAULT_MAX_MESSAGES = 80;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 8_000;
const DEFAULT_OLDER_TOOL_OUTPUT_CHARS = 2_400;
const DEFAULT_RECENT_FULL_GROUPS = 4;
const DEFAULT_MAX_TOTAL_CHARS = 200_000;

function estimateMessageChars(msg: ChatMessage): number {
  let chars = msg.content.length;
  if (msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      chars += tc.name.length + tc.rawArguments.length;
    }
  }
  return chars;
}

function projectMessage(
  msg: ChatMessage,
  maxToolOutputChars: number,
  pruneFn?: (content: string, maxChars: number) => string
): ChatMessage {
  if (msg.role === "tool" && msg.content.length > maxToolOutputChars) {
    if (pruneFn) {
      return {
        ...msg,
        content: pruneFn(msg.content, maxToolOutputChars)
      };
    }
    return {
      ...msg,
      content: `${msg.content.slice(0, maxToolOutputChars)}\n... [历史工具输出已截断，原文共 ${msg.content.length} 字符]`
    };
  }
  return { ...msg };
}

export function createBasicContextPlugin(): PluginDefinition<BasicContextConfig> {
  return {
    id: "context-basic",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    optionalRequires: [CompactionServiceKey, SessionServiceKey, ModelProviderKey],
    provides: [ContextBuilderKey],

    validateConfig(raw: unknown): BasicContextConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const maxMessages =
        typeof r["maxMessages"] === "number" && r["maxMessages"] > 0
          ? Math.floor(r["maxMessages"])
          : undefined;
      const maxToolOutputChars =
        typeof r["maxToolOutputChars"] === "number" && r["maxToolOutputChars"] > 0
          ? Math.floor(r["maxToolOutputChars"])
          : DEFAULT_MAX_TOOL_OUTPUT_CHARS;
      const olderToolOutputChars =
        typeof r["olderToolOutputChars"] === "number" && r["olderToolOutputChars"] > 0
          ? Math.floor(r["olderToolOutputChars"])
          : DEFAULT_OLDER_TOOL_OUTPUT_CHARS;
      const recentFullGroups =
        typeof r["recentFullGroups"] === "number" && r["recentFullGroups"] >= 1
          ? Math.floor(r["recentFullGroups"])
          : DEFAULT_RECENT_FULL_GROUPS;
      const maxTotalChars =
        typeof r["maxTotalChars"] === "number" && r["maxTotalChars"] > 0
          ? Math.floor(r["maxTotalChars"])
          : undefined;
      return {
        maxMessages,
        maxToolOutputChars,
        olderToolOutputChars,
        recentFullGroups,
        maxTotalChars
      };
    },

    activate(ctx, config) {
      const compaction = ctx.getOptional(CompactionServiceKey);
      const session = ctx.getOptional(SessionServiceKey);
      let activeModel: ModelProvider | undefined = ctx.getOptional(ModelProviderKey);

      ctx.on<{ provider?: ModelProvider }>("model:switched", (ev) => {
        if (ev.provider) {
          activeModel = ev.provider;
        }
      });

      const resolveDynamicLimits = (): { maxMessages: number; maxTotalChars: number } => {
        if (config.maxMessages !== undefined && config.maxTotalChars !== undefined) {
          return {
            maxMessages: config.maxMessages,
            maxTotalChars: config.maxTotalChars
          };
        }
        if (activeModel) {
          const spec = resolveModelContextSpecs(activeModel.name, {
            contextWindow: activeModel.contextWindow,
            maxOutputTokens: activeModel.maxOutputTokens
          });
          const dynamic = computeDynamicContextBudget(spec);
          return {
            maxMessages: config.maxMessages ?? dynamic.recommendedMaxMessages,
            maxTotalChars: config.maxTotalChars ?? dynamic.recommendedMaxTotalChars
          };
        }
        return {
          maxMessages: config.maxMessages ?? DEFAULT_MAX_MESSAGES,
          maxTotalChars: config.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS
        };
      };

      ctx.provide(ContextBuilderKey, {
        buildMessages(
          history: readonly ChatMessage[],
          options?: { sessionId?: string | undefined }
        ): ChatMessage[] {
          const systemMsgs: ChatMessage[] = [];
          const rawDialogMsgs: ChatMessage[] = [];

          for (const msg of history) {
            if (msg.role === "system") {
              systemMsgs.push({ ...msg });
            } else {
              rawDialogMsgs.push(msg);
            }
          }

          const sessionId = options?.sessionId ?? session?.getSessionId?.() ?? "default";
          const compactState = compaction?.getState(sessionId);
          let activeDialogRaw = rawDialogMsgs;

          if (
            compactState &&
            compactState.compactedUpToIndex > 0 &&
            compactState.compactedUpToIndex <= rawDialogMsgs.length
          ) {
            systemMsgs.push(
              formatCompactionSummaryMessage(
                compactState.summary,
                compactState.compactedMessageCount
              )
            );
            activeDialogRaw = rawDialogMsgs.slice(compactState.compactedUpToIndex);
          }

          // Tier 1 渐进式工具输出老化：最近 recentFullGroups 组保留完整工具上限，更早的历史工具输出收紧至 olderToolOutputChars，
          // 显著抑制多步长对话（如多次查器件库/引脚/封装）的上下文滚雪球膨胀。
          const pruneFn = compaction ? compaction.pruneToolContent.bind(compaction) : undefined;
          const rawGroups = groupAtomicMessages(activeDialogRaw);
          const olderLimit = Math.min(config.maxToolOutputChars, config.olderToolOutputChars);
          const recentCutoff = Math.max(0, rawGroups.length - config.recentFullGroups);
          const groups = rawGroups.map((group, groupIdx) => {
            const limit = groupIdx < recentCutoff ? olderLimit : config.maxToolOutputChars;
            return group.map((m) => projectMessage(m, limit, pruneFn));
          });

          const { maxMessages, maxTotalChars } = resolveDynamicLimits();
          const budget = Math.max(1, maxMessages - systemMsgs.length);
          const systemChars = systemMsgs.reduce((sum, m) => sum + estimateMessageChars(m), 0);
          const kept: ChatMessage[][] = [];
          let used = 0;
          let usedChars = systemChars;

          for (let i = groups.length - 1; i >= 0; i -= 1) {
            const group = groups[i]!;
            const groupChars = group.reduce((sum, m) => sum + estimateMessageChars(m), 0);
            if (
              kept.length > 0 &&
              (used + group.length > budget || usedChars + groupChars > maxTotalChars)
            ) {
              break;
            }
            kept.unshift(group);
            used += group.length;
            usedChars += groupChars;
          }

          return [...systemMsgs, ...kept.flat()];
        }
      });
    }
  };
}
