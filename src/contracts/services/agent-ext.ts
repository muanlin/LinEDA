/**
 * LinEDA - Agent 能力扩展服务契约：模型切换、上下文压缩、任务计划、轨迹、子代理与 RAG
 */

import { defineServiceKey, type Disposer } from "../plugin.ts";
import type {
  ChatMessage,
  ModelCatalogEntry,
  ModelProvider,
  ModelUsage,
  ThinkingLevel
} from "../model.ts";

export interface ModelSwitcherService {
  getCurrentModel(): ModelProvider;
  listEntries(): readonly ModelCatalogEntry[];
  switchModel(
    target: string,
    thinkingLevel?: ThinkingLevel | null
  ): { provider: ModelProvider; entry: ModelCatalogEntry };
  getSupportedThinkingLevels?(presetId?: string): readonly ThinkingLevel[];
  setThinkingLevel?(level?: ThinkingLevel): { provider: ModelProvider; entry: ModelCatalogEntry };
  setApiKey?(
    envName: string,
    apiKey: string
  ): { updatedEnvName: string; reloadedActive: boolean };
  getMaskedApiKey?(envName: string): string | undefined;
  onChange(listener: (provider: ModelProvider) => void): Disposer;
}

export type TaskStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface TaskStepItem {
  id: string;
  title: string;
  status: TaskStepStatus;
  preview?: string | undefined;
}

export interface TaskPlanSnapshot {
  goal?: string | undefined;
  steps: readonly TaskStepItem[];
  updatedAt: string;
}

export interface FileChangeDiffRecord {
  path: string;
  kind: "create" | "edit" | "write" | "delete";
  addedLines: number;
  removedLines: number;
  diffLines: readonly string[];
  updatedAt: string;
}

export interface TaskPlanService {
  getPlan(): TaskPlanSnapshot;
  setPlan(goal: string | undefined, steps: readonly TaskStepItem[]): TaskPlanSnapshot;
  clearPlan(): void;
  onPlanChange(listener: (plan: TaskPlanSnapshot) => void): Disposer;
  getFileChanges(): readonly FileChangeDiffRecord[];
  recordFileChange(record: Omit<FileChangeDiffRecord, "updatedAt">): FileChangeDiffRecord;
  clearFileChanges(): void;
  onFileChanges(listener: (changes: readonly FileChangeDiffRecord[]) => void): Disposer;
  getCreatedPaths?(): readonly string[];
  recordCreatedPath?(path: string): void;
  removeCreatedPath?(path: string): void;
}

export interface TrajectoryPolicyDecisionView {
  mode: string;
  permissionMode: string;
  decision: "allow" | "deny";
  reason?: string | undefined;
}

export interface TrajectoryToolEntryView {
  callId: string;
  name: string;
  rawArguments: string;
  policy?: TrajectoryPolicyDecisionView | undefined;
  ok?: boolean | undefined;
  outputPreview?: string | undefined;
}

export interface TrajectoryStepView {
  step: number;
  promptInfo?:
    | {
        messageCount: number;
        systemPrompts: readonly string[];
        toolNames: readonly string[];
      }
    | undefined;
  replyPreview?: string | undefined;
  usage?: ModelUsage | undefined;
  tools: readonly TrajectoryToolEntryView[];
}

export interface TrajectoryTurnView {
  turnIndex: number;
  userInput: string;
  startedAt: string;
  status: "running" | "completed" | "cancelled" | "budget_exhausted" | "error";
  steps: readonly TrajectoryStepView[];
  source: "live" | "history";
}

export interface TrajectoryService {
  getTurns(sessionId?: string): readonly TrajectoryTurnView[];
  clearSession(sessionId?: string): void;
}

export type SubagentStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "budget_exhausted";

export type SubagentContextMode = "isolated" | "fork";

export interface SubagentBudgetSpec {
  maxSteps?: number | undefined;
  maxToolCalls?: number | undefined;
  timeoutMs?: number | undefined;
}

export interface SubagentSpawnRequest {
  /** 子代理要执行的明确任务指令 */
  task: string;
  /** 可选角色标识，用于日志、TUI 与结果追踪，例如 "code-reviewer" */
  role?: string | undefined;
  /** 上下文模式：isolated（全新上下文）或 fork（从父会话快照分叉），默认 isolated */
  mode?: SubagentContextMode | undefined;
  /** mode === "fork" 时指定分叉节点索引（0-based，含该节点）；省略时取父会话末尾 */
  forkUpToIndex?: number | undefined;
  /** 可选后端 ID：默认 "builtin"；可指定 "claude-code" / "codex" 等外部后端 */
  backend?: string | undefined;
  /** 可选系统提示词 */
  systemPrompt?: string | undefined;
  /** 可选允许的工具白名单（省略则继承父级安全工具集，且默认排除子代理递归工具） */
  allowedTools?: readonly string[] | undefined;
  /** 可选禁止的工具黑名单 */
  deniedTools?: readonly string[] | undefined;
  /** 是否允许该子代理继续派生下一级子代理（仍受 maxDepth 限制），默认 false */
  allowNestedSpawn?: boolean | undefined;
  /** 局部预算上限（与共享预算取较小值） */
  budget?: SubagentBudgetSpec | undefined;
  /** 可选父运行 ID（用于深度计算与树状取消传播） */
  parentRunId?: string | undefined;
  /** 可选指定子会话 ID（仅在持久化分叉时使用，需符合 SESSION_ID_PATTERN） */
  sessionId?: string | undefined;
  /** 可选工作目录（相对于 rootDir，默认工作区根目录） */
  cwd?: string | undefined;
}

export interface SubagentRunRecord {
  runId: string;
  parentRunId?: string | undefined;
  backend: string;
  role: string;
  mode: SubagentContextMode;
  depth: number;
  sessionId: string;
  task: string;
  status: SubagentStatus;
  startedAt: string;
  finishedAt?: string | undefined;
  steps: number;
  toolCallsExecuted: number;
  lastProgress?: string | undefined;
  usage?: ModelUsage | undefined;
  reply?: string | undefined;
  error?: string | undefined;
}

export interface SubagentBudgetSnapshot {
  usedSteps: number;
  maxTotalSteps: number;
  usedToolCalls: number;
  maxTotalToolCalls: number;
  maxDepth: number;
  activeRuns: number;
  queuedRuns: number;
  totalRuns: number;
}

export interface SubagentBackendInfo {
  id: string;
  displayName: string;
  kind: "builtin" | "external";
  readOnly: boolean;
  description: string;
}

export interface SubagentBackend {
  readonly info: SubagentBackendInfo;
  execute(
    request: SubagentSpawnRequest,
    context: {
      runId: string;
      sessionId: string;
      depth: number;
      signal: AbortSignal;
      onProgress?:
        | ((
            message: string,
            metrics?: { steps?: number | undefined; toolCallsExecuted?: number | undefined }
          ) => void)
        | undefined;
    }
  ): Promise<{
    status: Exclude<SubagentStatus, "queued" | "running">;
    reply: string;
    steps: number;
    toolCallsExecuted: number;
    usage?: ModelUsage | undefined;
    error?: string | undefined;
  }>;
}

export interface SubagentService {
  spawn(request: SubagentSpawnRequest, signal?: AbortSignal): Promise<SubagentRunRecord>;
  spawnParallel(
    requests: readonly SubagentSpawnRequest[],
    signal?: AbortSignal
  ): Promise<SubagentRunRecord[]>;
  listRuns(): readonly SubagentRunRecord[];
  getRun(runId: string): SubagentRunRecord | undefined;
  cancelRun(runId: string): boolean;
  cancelAll(): number;
  getBudgetSnapshot?(): SubagentBudgetSnapshot;
  registerBackend(backend: SubagentBackend): Disposer;
  listBackends(): readonly SubagentBackendInfo[];
}

export interface RagSearchHit {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
  matchedTerms: readonly string[];
}

export type RagSearchMode = "hybrid" | "bm25" | "vector";

export interface RagSearchOptions {
  topK?: number | undefined;
  pathPrefix?: string | undefined;
  maxSnippetChars?: number | undefined;
  mode?: RagSearchMode | undefined;
}

export interface RagIndexStats {
  rootDir: string;
  fileCount: number;
  chunkCount: number;
  indexedAt: string;
}

export interface RagService {
  search(query: string, options?: RagSearchOptions): Promise<RagSearchHit[]>;
  reindex(): Promise<RagIndexStats>;
  getStats(): RagIndexStats;
}

/** 上下文窗口压力评估结果 */
export interface ContextPressure {
  estimatedTokens: number;
  maxContextTokens: number;
  ratio: number;
  lastReportedPromptTokens?: number | undefined;
  needsCompaction: boolean;
}

/** 单会话非破坏性压缩状态（不改写 SessionService 原始历史） */
export interface CompactionState {
  sessionId: string;
  /** 已压缩到的非 system 消息索引上限（exclusive） */
  compactedUpToIndex: number;
  summary: string;
  updatedAt: string;
  compactedMessageCount: number;
}

export interface CompactionOptions {
  sessionId?: string | undefined;
  force?: boolean | undefined;
  instructions?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface CompactionResult {
  compacted: boolean;
  reason: "threshold" | "manual" | "below_threshold" | "nothing_to_compact";
  beforeTokens: number;
  afterTokens: number;
  compactedMessages: number;
  usedFallbackSummary: boolean;
}

/** 长上下文自动压缩与预算治理服务契约 */
export interface CompactionService {
  evaluatePressure(history: readonly ChatMessage[], sessionId?: string): ContextPressure;
  recordUsage(sessionId: string, usage: ModelUsage): void;
  getState(sessionId: string): CompactionState | undefined;
  compact(options?: CompactionOptions): Promise<CompactionResult>;
  compactIfNeeded(sessionId?: string, signal?: AbortSignal): Promise<CompactionResult>;
  pruneToolContent(content: string, maxChars: number): string;
  clearState(sessionId: string): Promise<void> | void;
}

export const ModelSwitcherKey = defineServiceKey<ModelSwitcherService>("model.switcher");
export const TaskPlanServiceKey = defineServiceKey<TaskPlanService>("task.plan");
export const TrajectoryServiceKey = defineServiceKey<TrajectoryService>("agent.trajectory");
export const SubagentServiceKey = defineServiceKey<SubagentService>("agent.subagent");
export const RagServiceKey = defineServiceKey<RagService>("rag.service");
export const CompactionServiceKey = defineServiceKey<CompactionService>("context.compaction");
