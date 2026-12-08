/**
 * LinEDA - P17 上下文自动压缩与预算治理插件 (compaction-basic)
 *
 * 参考 DeepSeek Harness (dsh-compaction / dsh-command-compact) 设计：
 * 1. 仅提供 CompactionServiceKey，由 context-basic 与 agent-loop 可选消费，支持动态热插拔；
 * 2. 绝不改写 SessionService 原始历史（内存与 .jsonl），仅维护按 sessionId 隔离的压缩水位线与摘要；
 * 3. 支持 <storageDir>/<sessionId>.compact.json 旁路持久化，兼容 v1 .jsonl 格式；
 * 4. 注册 /compact [补充指令] 斜杠命令，支持手动触发与自动阈值触发。
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  CompactionServiceKey,
  ModelProviderKey,
  SessionServiceKey,
  type CompactionOptions,
  type CompactionResult,
  type CompactionService,
  type CompactionState,
  type ContextPressure
} from "../contracts/services.ts";
import type { ChatMessage, ModelProvider, ModelUsage } from "../contracts/model.ts";
import { computeDynamicContextBudget, resolveModelContextSpecs } from "../model/model-specs.ts";
import { assertValidSessionId } from "../storage/fork-helper.ts";
import {
  buildCompactionSummaryPrompt,
  buildDeterministicFallbackSummary,
  estimateHistoryTokens,
  formatCompactionSummaryMessage,
  planCompactionSplit,
  pruneToolResultHeadTail
} from "../context/compaction.ts";

export interface CompactionBasicConfig {
  /** 显式固定上下文上限（省略时随当前模型官方上下文窗口动态变化） */
  maxContextTokens?: number | undefined;
  /** 显式覆盖自动压缩触发比例（省略时按模型窗口档位动态选择 0.75–0.80） */
  thresholdRatio?: number | undefined;
  preserveRecentGroups: number;
  prunedToolOutputChars: number;
  /** 可选未压缩消息数上限（0 表示仅按 Token 占用比例动态触发，避免长上下文模型过早压缩） */
  maxUncompactedMessages: number;
  enableLlmSummary: boolean;
}

const DEFAULT_THRESHOLD_RATIO = 0.8;
const DEFAULT_PRESERVE_RECENT_GROUPS = 6;
const DEFAULT_PRUNED_TOOL_OUTPUT_CHARS = 3_000;
const DEFAULT_MAX_UNCOMPACTED_MESSAGES = 0;

interface RecordedUsage {
  promptTokens: number;
  observedDialogLength: number;
}

function isValidCompactionState(raw: unknown): raw is CompactionState {
  if (typeof raw !== "object" || raw === null) {
    return false;
  }
  const r = raw as Record<string, unknown>;
  return (
    typeof r["sessionId"] === "string" &&
    typeof r["compactedUpToIndex"] === "number" &&
    Number.isInteger(r["compactedUpToIndex"]) &&
    r["compactedUpToIndex"] >= 0 &&
    typeof r["summary"] === "string" &&
    typeof r["updatedAt"] === "string" &&
    typeof r["compactedMessageCount"] === "number" &&
    Number.isInteger(r["compactedMessageCount"]) &&
    r["compactedMessageCount"] >= 0
  );
}

export function createCompactionBasicPlugin(): PluginDefinition<CompactionBasicConfig> {
  return {
    id: "compaction-basic",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ModelProviderKey, SessionServiceKey],
    optionalRequires: [CommandRegistryKey],
    provides: [CompactionServiceKey],

    validateConfig(raw: unknown): CompactionBasicConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const maxContextTokens =
        typeof r["maxContextTokens"] === "number" && r["maxContextTokens"] >= 256
          ? Math.floor(r["maxContextTokens"])
          : undefined;
      const thresholdRatio =
        typeof r["thresholdRatio"] === "number" && r["thresholdRatio"] > 0 && r["thresholdRatio"] <= 1
          ? r["thresholdRatio"]
          : undefined;
      const preserveRecentGroups =
        typeof r["preserveRecentGroups"] === "number" && r["preserveRecentGroups"] >= 1
          ? Math.floor(r["preserveRecentGroups"])
          : DEFAULT_PRESERVE_RECENT_GROUPS;
      const prunedToolOutputChars =
        typeof r["prunedToolOutputChars"] === "number" && r["prunedToolOutputChars"] >= 100
          ? Math.floor(r["prunedToolOutputChars"])
          : DEFAULT_PRUNED_TOOL_OUTPUT_CHARS;
      const maxUncompactedMessages =
        typeof r["maxUncompactedMessages"] === "number" && r["maxUncompactedMessages"] >= 0
          ? r["maxUncompactedMessages"] === 0
            ? 0
            : Math.max(8, Math.floor(r["maxUncompactedMessages"]))
          : DEFAULT_MAX_UNCOMPACTED_MESSAGES;
      const enableLlmSummary =
        typeof r["enableLlmSummary"] === "boolean" ? r["enableLlmSummary"] : true;
      return {
        maxContextTokens,
        thresholdRatio,
        preserveRecentGroups,
        prunedToolOutputChars,
        maxUncompactedMessages,
        enableLlmSummary
      };
    },

    activate(ctx, config) {
      let model: ModelProvider = ctx.get(ModelProviderKey);
      const session = ctx.get(SessionServiceKey);
      const commands = ctx.getOptional(CommandRegistryKey);

      const states = new Map<string, CompactionState>();
      const usages = new Map<string, RecordedUsage>();
      const restored = ctx.getRestoredState?.<{
        states?: Array<[string, CompactionState]>;
        usages?: Array<[string, RecordedUsage]>;
      }>();
      for (const [k, v] of restored?.states ?? []) {
        states.set(k, { ...v });
      }
      for (const [k, v] of restored?.usages ?? []) {
        usages.set(k, { ...v });
      }
      ctx.onSaveState?.(() => ({
        states: [...states.entries()].map(([k, v]) => [k, { ...v }]),
        usages: [...usages.entries()].map(([k, v]) => [k, { ...v }])
      }));

      ctx.on<{ provider?: ModelProvider }>("model:switched", (ev) => {
        if (ev.provider) {
          model = ev.provider;
        }
      });

      const resolveSidecarPath = (sessionId: string): string | undefined => {
        const storageDir = session.getStorageDir?.();
        if (!storageDir) {
          return undefined;
        }
        const safeId = assertValidSessionId(sessionId);
        return join(storageDir, `${safeId}.compact.json`);
      };

      const loadStateFromDisk = (sessionId: string): CompactionState | undefined => {
        try {
          const path = resolveSidecarPath(sessionId);
          if (!path || !existsSync(path)) {
            return undefined;
          }
          const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
          if (isValidCompactionState(parsed) && parsed.sessionId === sessionId) {
            states.set(sessionId, parsed);
            return parsed;
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.logger.warn(`读取会话 '${sessionId}' 压缩侧车文件失败，已跳过恢复: ${msg}`);
        }
        return undefined;
      };

      const persistStateToDisk = (state: CompactionState): void => {
        try {
          const path = resolveSidecarPath(state.sessionId);
          const storageDir = session.getStorageDir?.();
          if (!path || !storageDir) {
            return;
          }
          mkdirSync(storageDir, { recursive: true });
          writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.logger.warn(`写入会话 '${state.sessionId}' 压缩侧车文件失败: ${msg}`);
        }
      };

      const removeStateFromDisk = (sessionId: string): void => {
        try {
          const path = resolveSidecarPath(sessionId);
          if (path && existsSync(path)) {
            unlinkSync(path);
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.logger.warn(`删除会话 '${sessionId}' 压缩侧车文件失败: ${msg}`);
        }
      };

      const getOrLoadState = (sessionId: string): CompactionState | undefined => {
        const cached = states.get(sessionId);
        if (cached) {
          return cached;
        }
        return loadStateFromDisk(sessionId);
      };

      const buildProjectedSlice = (
        history: readonly ChatMessage[],
        state: CompactionState | undefined
      ): { systemMsgs: ChatMessage[]; dialogMsgs: ChatMessage[]; projected: ChatMessage[] } => {
        const systemMsgs: ChatMessage[] = [];
        const dialogMsgs: ChatMessage[] = [];
        for (const msg of history) {
          if (msg.role === "system") {
            systemMsgs.push(msg);
          } else {
            dialogMsgs.push(msg);
          }
        }

        if (!state || state.compactedUpToIndex <= 0 || state.compactedUpToIndex > dialogMsgs.length) {
          return { systemMsgs, dialogMsgs, projected: [...systemMsgs, ...dialogMsgs] };
        }

        const summaryMsg = formatCompactionSummaryMessage(
          state.summary,
          state.compactedMessageCount
        );
        const tail = dialogMsgs.slice(state.compactedUpToIndex);
        return {
          systemMsgs,
          dialogMsgs,
          projected: [...systemMsgs, summaryMsg, ...tail]
        };
      };

      const getActiveSessionId = (overrideId?: string): string => {
        return overrideId ?? session.getSessionId?.() ?? "default";
      };

      const clearSessionState = (sessionId: string): void => {
        states.delete(sessionId);
        usages.delete(sessionId);
        removeStateFromDisk(sessionId);
      };

      ctx.on("session:cleared", () => {
        clearSessionState(getActiveSessionId());
      });
      ctx.on<{ oldSessionId?: string; sessionId?: string }>("session:active-deleted", (ev) => {
        // session-manager 派发的是 oldSessionId；保留 sessionId 兼容回退，避免误清新建会话状态
        clearSessionState(ev.oldSessionId ?? ev.sessionId ?? getActiveSessionId());
      });

      const resolveActiveBudget = (): { maxContextTokens: number; thresholdRatio: number } => {
        if (config.maxContextTokens !== undefined) {
          return {
            maxContextTokens: config.maxContextTokens,
            thresholdRatio: config.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO
          };
        }
        const spec = resolveModelContextSpecs(model.name, {
          contextWindow: model.contextWindow,
          maxOutputTokens: model.maxOutputTokens
        });
        const dynamic = computeDynamicContextBudget(spec, config.thresholdRatio);
        return {
          maxContextTokens: dynamic.usableContextTokens,
          thresholdRatio: dynamic.thresholdRatio
        };
      };

      const service: CompactionService = {
        evaluatePressure(history: readonly ChatMessage[], sessionId?: string): ContextPressure {
          const id = getActiveSessionId(sessionId);
          const state = getOrLoadState(id);
          const { dialogMsgs, projected } = buildProjectedSlice(history, state);
          let estimatedTokens = estimateHistoryTokens(projected);

          const usage = usages.get(id);
          let lastReportedPromptTokens: number | undefined;
          if (usage && usage.observedDialogLength <= dialogMsgs.length) {
            lastReportedPromptTokens = usage.promptTokens;
            // 若自上次模型返回后又新增了消息，在真实 promptTokens 基础上叠加增量估算
            const deltaMsgs = dialogMsgs.slice(usage.observedDialogLength);
            const calibrated = usage.promptTokens + estimateHistoryTokens(deltaMsgs);
            if (calibrated > estimatedTokens) {
              estimatedTokens = calibrated;
            }
          }

          const { maxContextTokens, thresholdRatio } = resolveActiveBudget();
          const ratio = maxContextTokens > 0 ? estimatedTokens / maxContextTokens : 0;
          const watermark =
            state && state.compactedUpToIndex <= dialogMsgs.length ? state.compactedUpToIndex : 0;
          const activeUncompactedCount = dialogMsgs.length - watermark;
          // 当 maxUncompactedMessages > 0 时，在未压缩对话条数接近上下文消息上限前主动触发摘要；
          // 设为 0 表示仅按真实 Token 占用比例 (maxContextTokens * thresholdRatio) 触发（推荐用于 1M 长上下文模型）。
          const needsByMessageCount =
            config.maxUncompactedMessages > 0 &&
            activeUncompactedCount >= config.maxUncompactedMessages &&
            planCompactionSplit(dialogMsgs, watermark, config.preserveRecentGroups)
              .newGroupsToCompact.length > 0;
          return {
            estimatedTokens,
            maxContextTokens,
            ratio,
            lastReportedPromptTokens,
            needsCompaction: ratio >= thresholdRatio || needsByMessageCount
          };
        },

        recordUsage(sessionId: string, usage: ModelUsage): void {
          const id = getActiveSessionId(sessionId);
          const history = session.getHistory();
          const dialogCount = history.filter((m) => m.role !== "system").length;
          usages.set(id, {
            promptTokens: usage.promptTokens,
            observedDialogLength: dialogCount
          });
        },

        getState(sessionId: string): CompactionState | undefined {
          const state = getOrLoadState(sessionId);
          return state ? { ...state } : undefined;
        },

        pruneToolContent(content: string, maxChars: number): string {
          return pruneToolResultHeadTail(content, maxChars);
        },

        clearState(sessionId: string): void {
          clearSessionState(sessionId);
        },

        async compact(options?: CompactionOptions): Promise<CompactionResult> {
          const id = getActiveSessionId(options?.sessionId);
          const activeId = session.getSessionId?.() ?? "default";
          const history =
            id === activeId
              ? session.getHistory()
              : ((await session.getSessionMessages?.(id)) ?? session.getHistory());

          const pressure = service.evaluatePressure(history, id);
          if (!options?.force && !pressure.needsCompaction) {
            return {
              compacted: false,
              reason: "below_threshold",
              beforeTokens: pressure.estimatedTokens,
              afterTokens: pressure.estimatedTokens,
              compactedMessages: 0,
              usedFallbackSummary: false
            };
          }

          const existingState = getOrLoadState(id);
          const dialogMsgs = history.filter((m) => m.role !== "system");
          const currentWatermark =
            existingState && existingState.compactedUpToIndex <= dialogMsgs.length
              ? existingState.compactedUpToIndex
              : 0;

          const split = planCompactionSplit(
            dialogMsgs,
            currentWatermark,
            config.preserveRecentGroups
          );

          if (split.newGroupsToCompact.length === 0) {
            return {
              compacted: false,
              reason: "nothing_to_compact",
              beforeTokens: pressure.estimatedTokens,
              afterTokens: pressure.estimatedTokens,
              compactedMessages: 0,
              usedFallbackSummary: false
            };
          }

          let summaryText = "";
          let usedFallbackSummary = false;

          if (config.enableLlmSummary) {
            try {
              const promptMessages = buildCompactionSummaryPrompt(
                split.newGroupsToCompact,
                existingState?.summary,
                options?.instructions
              );
              const response = await model.complete({
                messages: promptMessages,
                maxTokens: 2048,
                signal: options?.signal
              });
              summaryText = response.content.trim();
            } catch (err: unknown) {
              if (options?.signal?.aborted) {
                throw err;
              }
              summaryText = "";
            }
          }

          if (summaryText === "") {
            usedFallbackSummary = true;
            summaryText = buildDeterministicFallbackSummary(
              split.newGroupsToCompact,
              existingState?.summary
            );
          }

          const newlyCompactedCount = split.newGroupsToCompact.reduce(
            (sum, g) => sum + g.messages.length,
            0
          );
          const nextState: CompactionState = {
            sessionId: id,
            compactedUpToIndex: split.nextCompactedUpToIndex,
            summary: summaryText,
            updatedAt: new Date().toISOString(),
            compactedMessageCount: (existingState?.compactedMessageCount ?? 0) + newlyCompactedCount
          };

          states.set(id, nextState);
          usages.delete(id);
          persistStateToDisk(nextState);

          const { projected: afterProjected } = buildProjectedSlice(history, nextState);
          const afterTokens = estimateHistoryTokens(afterProjected);

          const result: CompactionResult = {
            compacted: true,
            reason: options?.force ? "manual" : "threshold",
            beforeTokens: pressure.estimatedTokens,
            afterTokens,
            compactedMessages: newlyCompactedCount,
            usedFallbackSummary
          };

          await ctx.emit("context:compacted", {
            sessionId: id,
            ...result
          });

          return result;
        },

        async compactIfNeeded(sessionId?: string, signal?: AbortSignal): Promise<CompactionResult> {
          return service.compact({ sessionId, force: false, signal });
        }
      };

      ctx.provide(CompactionServiceKey, service);

      if (commands) {
        const disposeCmd = commands.register({
          name: "/compact",
          description: "压缩早期对话为摘要",
          usage: "/compact [指令]",
          category: "session",
          async execute(cmdCtx) {
            const instructions = cmdCtx.rawArgs.trim() || undefined;
            const res = await service.compact({ force: true, instructions });
            if (!res.compacted) {
              if (res.reason === "nothing_to_compact") {
                cmdCtx.io.info(
                  `当前会话历史较短（估算约 ${res.beforeTokens} tokens），暂无可压缩的早期交互。`
                );
              } else {
                cmdCtx.io.info(`无需压缩（当前约 ${res.beforeTokens} tokens）。`);
              }
              return;
            }
            const modeLabel = res.usedFallbackSummary ? "确定性抽取摘要" : "模型语义摘要";
            cmdCtx.io.info(
              `上下文已压缩（${modeLabel}）：归档 ${res.compactedMessages} 条早期消息，` +
                `估算 Token 从 ${res.beforeTokens} 降至 ${res.afterTokens}。`
            );
          }
        });
        ctx.onDispose(disposeCmd);
      }
    }
  };
}
