/**
 * LinEDA - session-manager 辅助格式化与校验函数
 */

import { randomBytes } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import type { ChatMessage } from "../../contracts/model.ts";
import { assertValidSessionId, SESSION_ID_PATTERN } from "../../storage/fork-helper.ts";

export { SESSION_ID_PATTERN };
export const validateSessionId = assertValidSessionId;

export function createUniqueSessionId(existingIds: ReadonlySet<string>): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  for (let i = 0; i < 8; i += 1) {
    const candidate = `ses_${stamp}_${randomBytes(3).toString("hex")}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `ses_${stamp}_${Date.now().toString(36)}`;
}

export function resolveSafeExportPath(rawPath: string, baseDir: string): string {
  const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath);
  const rel = relative(baseDir, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`导出路径越界: '${rawPath}' 必须位于 '${baseDir}' 内`);
  }
  return resolved;
}

export function buildPreview(messages: readonly ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user" && m.content.trim() !== "");
  const target = firstUser ?? messages.find((m) => m.role !== "system" && m.content.trim() !== "");
  if (!target) {
    return "(空会话)";
  }
  const singleLine = target.content.replace(/\r?\n/g, " ").trim();
  return singleLine.length > 48 ? `${singleLine.slice(0, 45)}...` : singleLine;
}

export function formatAsMarkdown(sessionId: string, messages: readonly ChatMessage[]): string {
  const lines: string[] = [
    `# LinEDA 会话导出: ${sessionId}`,
    "",
    `- 导出时间: ${new Date().toISOString()}`,
    `- 消息数: ${messages.length}`,
    ""
  ];

  for (const msg of messages) {
    lines.push(`## [${msg.role}]`);
    lines.push("");
    if (msg.content.trim() !== "") {
      lines.push(msg.content);
      lines.push("");
    }
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      lines.push("```json");
      lines.push(JSON.stringify(msg.toolCalls, null, 2));
      lines.push("```");
      lines.push("");
    }
  }
  return lines.join("\n");
}

export function formatAsJsonl(sessionId: string, messages: readonly ChatMessage[]): string {
  const now = new Date().toISOString();
  return (
    messages
      .map((message, idx) =>
        JSON.stringify({
          formatVersion: 1,
          sessionId,
          seq: idx + 1,
          timestamp: now,
          type: "message",
          message
        })
      )
      .join("\n") + (messages.length > 0 ? "\n" : "")
  );
}

export function makeSnippet(text: string, queryLower: string): string {
  const clean = text.replace(/\r?\n/g, " ").trim();
  const idx = clean.toLowerCase().indexOf(queryLower);
  if (idx === -1) {
    return clean.length > 64 ? `${clean.slice(0, 61)}...` : clean;
  }
  const start = Math.max(0, idx - 20);
  const end = Math.min(clean.length, idx + queryLower.length + 36);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < clean.length ? "..." : "";
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}
