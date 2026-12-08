/**
 * LinEDA - 执行轨迹记录器与历史回放重建 (TrajectoryRecorder)
 *
 * 与具体交互界面解耦，按会话记录 Turn -> Step 的提示词、模型输出、
 * 工具调用与审批决策轨迹。
 */

import type { ChatMessage, ModelUsage } from "../contracts/model.ts";
import type {
  TrajectoryPolicyDecisionView,
  TrajectoryStepView,
  TrajectoryToolEntryView,
  TrajectoryTurnView
} from "../contracts/services.ts";

export type TrajectoryPolicyDecision = TrajectoryPolicyDecisionView;
export type TrajectoryToolEntry = TrajectoryToolEntryView;
export type TrajectoryStep = Omit<TrajectoryStepView, "tools"> & { tools: TrajectoryToolEntry[] };
export type TrajectoryTurn = Omit<TrajectoryTurnView, "steps"> & { steps: TrajectoryStep[] };

export function truncateTrajectoryLine(text: string, max = 72): string {
  const single = text.replace(/\r?\n/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 3)}...` : single;
}

export class TrajectoryRecorder {
  private readonly sessions = new Map<string, TrajectoryTurn[]>();

  private ensureList(sessionId: string): TrajectoryTurn[] {
    let list = this.sessions.get(sessionId);
    if (!list) {
      list = [];
      this.sessions.set(sessionId, list);
    }
    return list;
  }

  private getCurrentTurn(sessionId: string): TrajectoryTurn | undefined {
    const list = this.sessions.get(sessionId);
    return list && list.length > 0 ? list[list.length - 1] : undefined;
  }

  private getCurrentStep(sessionId: string): TrajectoryStep | undefined {
    const turn = this.getCurrentTurn(sessionId);
    if (!turn || turn.steps.length === 0) {
      return undefined;
    }
    return turn.steps[turn.steps.length - 1];
  }

  onTurnStart(sessionId: string, userInput: string): void {
    const list = this.ensureList(sessionId);
    list.push({
      turnIndex: list.length + 1,
      userInput,
      startedAt: new Date().toISOString(),
      status: "running",
      steps: [],
      source: "live"
    });
  }

  onStepStart(sessionId: string, step: number): void {
    const turn = this.getCurrentTurn(sessionId);
    if (!turn) {
      return;
    }
    turn.steps.push({ step, tools: [] });
  }

  onPromptBuilt(
    sessionId: string,
    payload: {
      step: number;
      messageCount: number;
      systemPrompts: readonly string[];
      toolNames: readonly string[];
    }
  ): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    step.promptInfo = {
      messageCount: payload.messageCount,
      systemPrompts: [...payload.systemPrompts],
      toolNames: [...payload.toolNames]
    };
  }

  onStepEnd(
    sessionId: string,
    payload: { step: number; replyPreview: string; usage?: ModelUsage | undefined }
  ): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    step.replyPreview = payload.replyPreview;
    if (payload.usage) {
      step.usage = { ...payload.usage };
    }
  }

  onToolStart(
    sessionId: string,
    payload: { callId: string; name: string; rawArguments: string }
  ): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    step.tools.push({
      callId: payload.callId,
      name: payload.name,
      rawArguments: payload.rawArguments
    });
  }

  onPolicyDecision(sessionId: string, payload: TrajectoryPolicyDecision & { toolName: string }): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    for (let i = step.tools.length - 1; i >= 0; i -= 1) {
      const tool = step.tools[i]!;
      if (tool.name === payload.toolName && !tool.policy) {
        tool.policy = {
          mode: payload.mode,
          permissionMode: payload.permissionMode,
          decision: payload.decision,
          reason: payload.reason
        };
        return;
      }
    }
  }

  onToolEnd(
    sessionId: string,
    payload: { callId: string; ok: boolean; outputPreview: string }
  ): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    const target = [...step.tools].reverse().find((t) => t.callId === payload.callId);
    if (target) {
      target.ok = payload.ok;
      target.outputPreview = payload.outputPreview;
    }
  }

  onTurnEnd(
    sessionId: string,
    status: "completed" | "cancelled" | "budget_exhausted" | "error"
  ): void {
    const turn = this.getCurrentTurn(sessionId);
    if (turn) {
      turn.status = status;
    }
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  forkSession(sourceSessionId: string, targetSessionId: string): void {
    const source = this.sessions.get(sourceSessionId);
    if (!source || source.length === 0) {
      return;
    }
    this.sessions.set(targetSessionId, structuredClone(source));
  }

  getTurns(sessionId: string, fallbackHistory?: readonly ChatMessage[]): readonly TrajectoryTurn[] {
    const live = this.sessions.get(sessionId);
    if (live && live.length > 0) {
      return live;
    }
    if (fallbackHistory && fallbackHistory.length > 0) {
      return buildTrajectoryFromHistory(fallbackHistory);
    }
    return [];
  }
}

export function buildTrajectoryFromHistory(messages: readonly ChatMessage[]): TrajectoryTurn[] {
  const systemPrompts = messages
    .filter((m) => m.role === "system" && m.content.trim() !== "")
    .map((m) => m.content);

  const turns: TrajectoryTurn[] = [];
  let currentTurn: TrajectoryTurn | undefined;
  let stepNo = 0;

  for (const msg of messages) {
    if (msg.role === "system") {
      continue;
    }
    if (msg.role === "user") {
      stepNo = 0;
      currentTurn = {
        turnIndex: turns.length + 1,
        userInput: msg.content,
        startedAt: "-",
        status: "completed",
        steps: [],
        source: "history"
      };
      turns.push(currentTurn);
      continue;
    }
    if (!currentTurn) {
      continue;
    }
    if (msg.role === "assistant") {
      stepNo += 1;
      currentTurn.steps.push({
        step: stepNo,
        promptInfo:
          systemPrompts.length > 0
            ? { messageCount: messages.length, systemPrompts, toolNames: [] }
            : undefined,
        replyPreview: msg.content.slice(0, 160),
        ...(msg.usage ? { usage: msg.usage } : {}),
        tools: (msg.toolCalls ?? []).map((tc) => ({
          callId: tc.id,
          name: tc.name,
          rawArguments: tc.rawArguments
        }))
      });
      continue;
    }
    if (msg.role === "tool" && msg.toolCallId) {
      const lastStep = currentTurn.steps[currentTurn.steps.length - 1];
      const target = lastStep?.tools.find((t) => t.callId === msg.toolCallId);
      if (target) {
        target.ok = !msg.content.startsWith("错误:") && !msg.content.startsWith("策略拒绝");
        target.outputPreview = msg.content.slice(0, 120);
      }
    }
  }

  return turns;
}
