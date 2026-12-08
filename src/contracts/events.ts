/**
 * LinEDA - 强类型事件总线契约 (LinEdaEventMap)
 *
 * 定义微内核与核心业务插件之间的标准事件负载结构。
 * 第三方插件可通过 TypeScript 模块扩充（`declare module "lineda/sdk"`）追加自定义事件类型。
 */

import type { ModelProvider, ModelUsage } from "./model.ts";
import type { ToolArtifact } from "./tool.ts";
import type {
  ApprovalUiEvent,
  PermissionPolicyMode,
  QuestionUiEvent,
  RuntimeMode
} from "./services.ts";

export interface LinEdaEventMap {
  // 微内核保留命名空间（仅由 PluginRuntime 派发，禁止插件伪造）
  "runtime:plugin:activated": { pluginId: string };
  "runtime:plugin:dormant": { pluginId: string; missingRequires: readonly string[] };
  "runtime:plugin:unmounted": { pluginId: string };
  "runtime:plugin:failed": { pluginId: string; error: string };
  "runtime:service:ready": { serviceId: string; ownerId: string };
  "runtime:service:disposing": { serviceId: string; ownerId: string };
  "runtime:service:disposed": { serviceId: string; ownerId: string };

  // Agent 循环与上下文事件
  "agent:turn:start": { sessionId?: string | undefined; userInput: string };
  "agent:turn:end": {
    sessionId?: string | undefined;
    status: string;
    reply?: string | undefined;
    steps: number;
    toolCallsExecuted: number;
    usage?: ModelUsage | undefined;
    endReason?: string | undefined;
    error?: string | undefined;
  };
  "agent:step:start": { step: number; sessionId?: string | undefined };
  "agent:step:end": { step: number; sessionId?: string | undefined; usage?: ModelUsage | undefined };
  "agent:prompt:built": {
    step: number;
    messageCount: number;
    systemPrompts: readonly string[];
    toolNames: readonly string[];
  };
  "agent:text:delta": { delta: string };
  "agent:stream:progress": {
    step: number;
    phase: "reasoning" | "tool_call";
    chars: number;
  };
  "agent:artifact:created": {
    callId: string;
    toolName: string;
    sessionId?: string | undefined;
    artifacts: readonly ToolArtifact[];
  };

  // 会话与压缩事件
  "session:cleared": { sessionId?: string | undefined };
  "session:switched": { sessionId: string; previousSessionId?: string | undefined };
  "session:active-deleted": { oldSessionId: string; newSessionId: string };
  "context:compacted": {
    sessionId: string;
    beforeTokens: number;
    afterTokens: number;
    compactedMessages: number;
  };

  // 策略、权限、模型与交互桥接事件
  "policy:decision": {
    toolName: string;
    decision: "allow" | "deny";
    reason?: string | undefined;
    mode?: string | undefined;
    permissionMode?: string | undefined;
  };
  "mode:changed": { mode: RuntimeMode };
  "permission:changed": { permissionMode: PermissionPolicyMode };
  "model:switched": { provider: ModelProvider; presetId?: string | undefined };
  "ui:approval:request": ApprovalUiEvent;
  "ui:question:request": QuestionUiEvent;
  "plugins:changed": { action: string; pluginId?: string | undefined; discoveredIds?: readonly string[] | undefined };
  "subagent:progress": {
    runId: string;
    role: string;
    status: string;
    message?: string | undefined;
  };

  // 自动更新状态事件
  "updater:available": {
    currentVersion: string;
    latestVersion: string;
    targetTag?: string | undefined;
    installMode: string;
    releaseUrl?: string | undefined;
  };
  "updater:updated": {
    fromVersion: string;
    toVersion: string;
    installMode: string;
    restartRequired: boolean;
  };

  // EDA 工程与验证事件
  "eda:project:loaded": {
    projectDir: string;
    projectName: string;
    sheetCount: number;
    pcbCount: number;
  };
  "eda:project:changed": {
    projectDir: string;
    projectName: string;
    action: "build" | "patch";
    modifiedFiles: readonly string[];
  };
  "eda:cli:session:opened": {
    sessionId: string;
    projectDir?: string | undefined;
    headless: boolean;
  };
  "eda:cli:session:closed": {
    sessionId: string;
    reason: "normal" | "dispose" | "error";
  };
  "eda:verify:completed": {
    projectDir: string;
    projectName: string;
    ok: boolean;
    errorCount: number;
    warningCount: number;
    gatesExecuted: readonly string[];
  };
  "eda:render:captured": {
    projectDir: string;
    outDir: string;
    imagePaths: readonly string[];
  };
}

export type LinEdaEventName = keyof LinEdaEventMap & string;
