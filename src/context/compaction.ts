/**
 * LinEDA - P17 上下文压缩与 Token 预算治理核心算法
 *
 * 参考 DeepSeek Harness (dsh-compaction / dsh-compaction-tool-result-pruner) 设计：
 * 1. 严格保持原子交互组（assistant.toolCalls + 紧随的 tool 结果）不被拆散；
 * 2. Tier 1 确定性头尾剪裁：保留工具输出开头结构与末尾结果/报错，折叠中间冗余；
 * 3. Tier 2 结构化摘要提示词与确定性抽取兜底，确保离线或模型异常时不阻塞主循环。
 */

import type { ChatMessage } from "../contracts/model.ts";

export interface AtomicMessageGroup {
  startIndex: number;
  endIndex: number; // exclusive
  messages: ChatMessage[];
}

/**
 * 将非 system 消息划分为不可分割的原子组：
 * 带 toolCalls 的 assistant 消息与其紧随的 tool 结果消息必须同留同去。
 */
export function groupAtomicMessages(messages: readonly ChatMessage[]): ChatMessage[][] {
  return groupAtomicMessagesWithRanges(messages).map((g) => g.messages);
}

export function groupAtomicMessagesWithRanges(
  messages: readonly ChatMessage[]
): AtomicMessageGroup[] {
  const groups: AtomicMessageGroup[] = [];
  let i = 0;

  while (i < messages.length) {
    const startIndex = i;
    const current = messages[i]!;
    if (current.role === "assistant" && current.toolCalls && current.toolCalls.length > 0) {
      const group: ChatMessage[] = [current];
      i += 1;
      while (i < messages.length && messages[i]?.role === "tool") {
        group.push(messages[i]!);
        i += 1;
      }
      groups.push({ startIndex, endIndex: i, messages: group });
    } else {
      i += 1;
      groups.push({ startIndex, endIndex: i, messages: [current] });
    }
  }

  return groups;
}

/**
 * 轻量混合中英文 Token 估算：
 * ASCII 字符约 4 chars/token，非 ASCII（如中文）约 1.5 chars/token。
 */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) <= 0x7f) {
      ascii += 1;
    } else {
      nonAscii += 1;
    }
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

export function estimateMessageTokens(msg: ChatMessage): number {
  let tokens = 4 + estimateTextTokens(msg.content);
  if (msg.parts && msg.parts.length > 0) {
    for (const part of msg.parts) {
      if (part.type === "text") {
        tokens += estimateTextTokens(part.text);
      } else if (part.type === "image") {
        // 图像块按保守视觉 Token 权重计入，防止多图上下文超出模型窗口
        tokens += 1000;
      } else if (part.type === "file") {
        if (part.source.type === "text") {
          tokens += estimateTextTokens(part.source.text);
        } else if (part.source.type === "base64") {
          tokens += Math.min(4000, Math.max(500, Math.ceil(part.source.data.length / 1024) * 4));
        } else {
          tokens += 64;
        }
      }
    }
  }
  if (msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      tokens += 4 + estimateTextTokens(tc.name) + estimateTextTokens(tc.rawArguments);
    }
  }
  return tokens;
}

export function estimateHistoryTokens(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

/**
 * Tier 1: 确定性工具输出头尾剪裁。
 * 保留前 40% 与后 40%（尽量按换行对齐），避免传统尾部截断丢失末尾报错或测试总结。
 */
export function pruneToolResultHeadTail(content: string, maxChars: number): string {
  if (maxChars <= 0 || content.length <= maxChars) {
    return content;
  }

  const headBudget = Math.max(80, Math.floor(maxChars * 0.4));
  const tailBudget = Math.max(80, Math.floor(maxChars * 0.4));
  if (headBudget + tailBudget >= content.length) {
    return content;
  }

  let headEnd = headBudget;
  const headNewline = content.lastIndexOf("\n", headBudget);
  if (headNewline > Math.floor(headBudget * 0.5)) {
    headEnd = headNewline;
  }

  let tailStart = content.length - tailBudget;
  const tailNewline = content.indexOf("\n", tailStart);
  if (tailNewline !== -1 && tailNewline < content.length - Math.floor(tailBudget * 0.5)) {
    tailStart = tailNewline + 1;
  }

  if (tailStart <= headEnd) {
    return content.slice(0, maxChars);
  }

  const omitted = content.slice(headEnd, tailStart);
  const omittedLines = omitted.split("\n").length;
  const marker = `\n... [已折叠中间 ${omitted.length} 字符 / ${omittedLines} 行] ...\n`;
  return `${content.slice(0, headEnd)}${marker}${content.slice(tailStart)}`;
}

export interface CompactionSplitPlan {
  newGroupsToCompact: AtomicMessageGroup[];
  nextCompactedUpToIndex: number;
  preservedGroups: AtomicMessageGroup[];
}

/**
 * 计算本次可安全压缩的原子组范围，确保：
 * 1. 至少保留 preserveRecentGroups 组最近交互；
 * 2. nextCompactedUpToIndex 始终落在原子组边界上。
 */
export function planCompactionSplit(
  dialogMessages: readonly ChatMessage[],
  compactedUpToIndex: number,
  preserveRecentGroups: number
): CompactionSplitPlan {
  const groups = groupAtomicMessagesWithRanges(dialogMessages);
  const keepCount = Math.max(1, preserveRecentGroups);

  if (groups.length <= keepCount) {
    return {
      newGroupsToCompact: [],
      nextCompactedUpToIndex: compactedUpToIndex,
      preservedGroups: groups
    };
  }

  const splitGroupIdx = groups.length - keepCount;
  const nextCompactedUpToIndex = groups[splitGroupIdx]!.startIndex;

  if (nextCompactedUpToIndex <= compactedUpToIndex) {
    return {
      newGroupsToCompact: [],
      nextCompactedUpToIndex: compactedUpToIndex,
      preservedGroups: groups.slice(splitGroupIdx)
    };
  }

  const newGroupsToCompact = groups
    .slice(0, splitGroupIdx)
    .filter((g) => g.startIndex >= compactedUpToIndex);

  return {
    newGroupsToCompact,
    nextCompactedUpToIndex,
    preservedGroups: groups.slice(splitGroupIdx)
  };
}

function renderGroupTranscript(groups: readonly AtomicMessageGroup[], maxToolChars = 600): string {
  const lines: string[] = [];
  for (const group of groups) {
    for (const msg of group.messages) {
      if (msg.role === "user") {
        lines.push(`[User] ${msg.content}`);
      } else if (msg.role === "assistant") {
        const calls = msg.toolCalls?.map((c) => `${c.name}(${c.rawArguments.slice(0, 120)})`).join(", ");
        const body = msg.content.trim();
        if (body && calls) {
          lines.push(`[Assistant] ${body}\n  -> Calls: ${calls}`);
        } else if (calls) {
          lines.push(`[Assistant Calls] ${calls}`);
        } else if (body) {
          lines.push(`[Assistant] ${body}`);
        }
      } else if (msg.role === "tool") {
        const clipped = pruneToolResultHeadTail(msg.content, maxToolChars);
        lines.push(`[Tool:${msg.toolCallId ?? "unknown"}] ${clipped}`);
      }
    }
  }
  return lines.join("\n");
}

export function buildCompactionSummaryPrompt(
  groups: readonly AtomicMessageGroup[],
  existingSummary?: string,
  instructions?: string
): ChatMessage[] {
  const systemMsg: ChatMessage = {
    role: "system",
    content:
      "你是会话上下文压缩器。请将早期对话历史与既有摘要合并为简洁、高信息密度的结构化备忘录，供后续轮次无损衔接。" +
      "必须保留：1) 核心用户目标、硬约束与关键参数（软件路径/符号名，或 EDA 工程目录、电压/电流/尺寸规格）；" +
      "2) 已确认的器件选型、LCSC 编号、真实引脚/封装映射或代码/架构事实；" +
      "3) 已完成的构建、修改与 ERC/DRC/测试验证结果；4) 尚未解决的问题与明确的下一步计划。" +
      "禁止编造未出现的器件编号、引脚、文件或结论。"
  };

  const parts: string[] = [];
  if (existingSummary && existingSummary.trim() !== "") {
    parts.push(`## 既有历史摘要\n${existingSummary.trim()}`);
  }
  parts.push(`## 新增待压缩对话片段\n${renderGroupTranscript(groups, 900)}`);
  if (instructions && instructions.trim() !== "") {
    parts.push(`## 用户附加保留要求\n${instructions.trim()}`);
  }
  parts.push("请输出合并后的结构化摘要（使用清晰的要点列表，控制在 1400 字以内）：");

  return [
    systemMsg,
    {
      role: "user",
      content: parts.join("\n\n")
    }
  ];
}

/**
 * 当模型不可用或摘要请求失败时的确定性抽取式兜底摘要。
 */
export function buildDeterministicFallbackSummary(
  groups: readonly AtomicMessageGroup[],
  existingSummary?: string
): string {
  const userGoals: string[] = [];
  const touchedTools: string[] = [];
  const toolFailures: string[] = [];
  const assistantNotes: string[] = [];

  for (const group of groups) {
    for (const msg of group.messages) {
      if (msg.role === "user") {
        const snippet = msg.content.replace(/\s+/g, " ").trim().slice(0, 140);
        if (snippet) {
          userGoals.push(snippet);
        }
      } else if (msg.role === "assistant") {
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            touchedTools.push(`${tc.name}(${tc.rawArguments.slice(0, 80)})`);
          }
        }
        const snippet = msg.content.replace(/\s+/g, " ").trim().slice(0, 140);
        if (snippet) {
          assistantNotes.push(snippet);
        }
      } else if (msg.role === "tool" && msg.content.startsWith("错误:")) {
        toolFailures.push(msg.content.replace(/\s+/g, " ").trim().slice(0, 120));
      }
    }
  }

  const sections: string[] = [];
  if (existingSummary && existingSummary.trim() !== "") {
    sections.push(`既有摘要:\n${existingSummary.trim().slice(0, 800)}`);
  }
  if (userGoals.length > 0) {
    sections.push(`用户目标记录:\n- ${userGoals.slice(-5).join("\n- ")}`);
  }
  if (touchedTools.length > 0) {
    sections.push(`已执行工具调用:\n- ${touchedTools.slice(-8).join("\n- ")}`);
  }
  if (toolFailures.length > 0) {
    sections.push(`失败与异常记录:\n- ${toolFailures.slice(-4).join("\n- ")}`);
  }
  if (assistantNotes.length > 0) {
    sections.push(`阶段结论摘录:\n- ${assistantNotes.slice(-3).join("\n- ")}`);
  }

  return sections.length > 0
    ? sections.join("\n\n")
    : "（早期对话已压缩，无额外结构化摘要）";
}

export function formatCompactionSummaryMessage(
  summary: string,
  compactedMessageCount: number
): ChatMessage {
  return {
    role: "system",
    content: `[历史上下文摘要 · 已压缩 ${compactedMessageCount} 条早期消息]\n${summary.trim()}`
  };
}
