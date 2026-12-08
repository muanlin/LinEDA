/**
 * LinEDA - 核心业务服务契约：Agent 循环、模型、工具、策略、审批、会话与上下文
 */

import { defineServiceKey, type Disposer } from "../plugin.ts";
import type { ChatMessage, ContentPart, ModelProvider, ModelToolSpec, ModelUsage } from "../model.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "../tool.ts";

export interface AgentTurnResult {
  status: "completed" | "budget_exhausted" | "cancelled";
  reply: string;
  steps: number;
  toolCallsExecuted: number;
  usage?: ModelUsage | undefined;
}

export interface PolicyDecision {
  decision: "allow" | "deny";
  reason?: string | undefined;
}

export interface PolicyService {
  evaluate(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<PolicyDecision>;
}

export type ApprovalKind = "standard" | "delete" | "escalation";

export interface ApprovalRequest {
  toolName: string;
  targetScope: string;
  summary: string;
  argsHash: string;
  diffLines?: readonly string[] | undefined;
  kind?: ApprovalKind | undefined;
  requireExplicitConfirm?: boolean | undefined;
}

export interface ApprovalPort {
  requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<boolean>;
}

export interface ApprovalUiEvent {
  request: ApprovalRequest;
  signal?: AbortSignal | undefined;
  respond(approved: boolean): void;
}

export interface QuestionOptionItem {
  label: string;
  description?: string | undefined;
}

export interface QuestionPromptItem {
  question: string;
  header?: string | undefined;
  options: readonly QuestionOptionItem[];
  multiple?: boolean | undefined;
  allowCustom?: boolean | undefined;
}

export interface QuestionRequest {
  questions: readonly QuestionPromptItem[];
}

export interface QuestionUiEvent {
  request: QuestionRequest;
  signal?: AbortSignal | undefined;
  respond(answers: string[][] | null): void;
}

export interface ToolRegistry {
  register(tool: ToolDefinition): Disposer;
  list(): ToolDefinition[];
  listSpecs(): ModelToolSpec[];
  get(name: string): ToolDefinition | undefined;
}

export interface ToolExecutor {
  execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult>;
}

export interface SessionSwitchResult {
  sessionId: string;
  messages: ChatMessage[];
  created: boolean;
}

export interface SessionForkOptions {
  /** 从哪条消息索引（0-based，含该节点）分叉；省略时从当前会话末尾分叉 */
  upToIndex?: number | undefined;
  /** 可选指定新会话 ID；省略时自动生成唯一 ID */
  newSessionId?: string | undefined;
}

export interface SessionForkResult {
  sourceSessionId: string;
  sessionId: string;
  forkedUpToIndex: number;
  messages: ChatMessage[];
}

export interface SessionService {
  getHistory(): ChatMessage[];
  append(message: ChatMessage): void;
  clear(): void;
  getSessionId?(): string;
  getStorageDir?(): string | undefined;
  switchSession?(sessionId: string): Promise<SessionSwitchResult>;
  forkSession?(newSessionId: string, upToIndex?: number): Promise<SessionForkResult>;
  listSessionIds?(): Promise<string[]> | string[];
  getSessionMessages?(sessionId: string): Promise<ChatMessage[] | undefined> | ChatMessage[] | undefined;
  deleteSession?(sessionId: string): Promise<boolean> | boolean;
}

export interface SessionSummary {
  sessionId: string;
  messageCount: number;
  updatedAt: string;
  preview: string;
  active: boolean;
}

export interface SessionSearchMatch {
  sessionId: string;
  active: boolean;
  matchCount: number;
  snippets: string[];
}

export type SessionExportFormat = "md" | "json" | "jsonl";

export interface SessionExportResult {
  sessionId: string;
  format: SessionExportFormat;
  content: string;
  outputPath?: string | undefined;
}

export interface SessionManager {
  getCurrentSessionId(): string;
  getSessionDir?(): string;
  createSession?(sessionId?: string): Promise<SessionSwitchResult>;
  forkSession?(options?: SessionForkOptions): Promise<SessionForkResult>;
  listSessions(): Promise<SessionSummary[]>;
  findSessions(query: string): Promise<SessionSearchMatch[]>;
  switchSession(sessionId: string): Promise<SessionSwitchResult>;
  exportSession(options: {
    sessionId?: string | undefined;
    format?: SessionExportFormat | undefined;
    outputPath?: string | undefined;
  }): Promise<SessionExportResult>;
  deleteSession(sessionId: string): Promise<void>;
  /**
   * 删除当前活跃会话：先新建空白会话，再删除旧会话文件与内存数据，
   * 触发 session:active-deleted 事件。调用前应先中断正在进行的模型输出。
   */
  deleteActiveSession?(): Promise<SessionSwitchResult>;
}

export interface ContextBuilder {
  buildMessages(history: readonly ChatMessage[], options?: { sessionId?: string | undefined }): ChatMessage[];
}

export interface AgentTurnOptions {
  /** 随本轮用户消息附带的多模态图像或文件附件 */
  attachments?: readonly ContentPart[] | undefined;
}

export interface AgentRunner {
  runTurn(userInput: string, signal?: AbortSignal, options?: AgentTurnOptions): Promise<AgentTurnResult>;
}

export const ModelProviderKey = defineServiceKey<ModelProvider>("model.provider");
export const ApprovalPortKey = defineServiceKey<ApprovalPort>("approval.port");
export const PolicyServiceKey = defineServiceKey<PolicyService>("policy.service");
export const ToolRegistryKey = defineServiceKey<ToolRegistry>("tool.registry");
export const ToolExecutorKey = defineServiceKey<ToolExecutor>("tool.executor");
export const SessionServiceKey = defineServiceKey<SessionService>("session.service");
export const SessionManagerKey = defineServiceKey<SessionManager>("session.manager");
export const ContextBuilderKey = defineServiceKey<ContextBuilder>("context.builder");
export const AgentRunnerKey = defineServiceKey<AgentRunner>("agent.runner");
