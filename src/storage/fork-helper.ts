/**
 * LinEDA - 会话分叉共享切片构造器
 *
 * 保证 Append-only 分叉语义：深拷贝源会话前缀，不修改源历史，
 * 若分叉点恰好落在未配对的 assistant toolCalls 上则补齐合成 tool 结果。
 */

import type { ChatMessage } from "../contracts/model.ts";

export const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export function assertValidSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!SESSION_ID_PATTERN.test(trimmed)) {
    throw new Error(`非法的 sessionId '${sessionId}'，仅允许字母、数字、下划线与连字符`);
  }
  return trimmed;
}

export function buildForkSlice(
  sourceMessages: readonly ChatMessage[],
  upToIndex?: number
): { messages: ChatMessage[]; forkedUpToIndex: number } {
  if (sourceMessages.length === 0) {
    throw new Error("当前会话没有任何消息，无法分叉");
  }

  const targetIndex = upToIndex ?? sourceMessages.length - 1;
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= sourceMessages.length) {
    throw new Error(
      `分叉节点索引越界: ${String(upToIndex)}（有效范围 0..${sourceMessages.length - 1}）`
    );
  }

  const cloned = structuredClone(sourceMessages.slice(0, targetIndex + 1));
  const last = cloned[cloned.length - 1];
  if (last && last.role === "assistant" && last.toolCalls && last.toolCalls.length > 0) {
    for (const tc of last.toolCalls) {
      cloned.push({
        role: "tool",
        toolCallId: tc.id,
        content: "[分叉截断] 该工具调用未包含在分叉节点范围内。"
      });
    }
  }

  return {
    messages: cloned,
    forkedUpToIndex: targetIndex
  };
}
