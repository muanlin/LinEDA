/**
 * LinEDA - P6-1 & P6-2 JSONL 会话事件存储与崩溃恢复
 *
 * 规则：
 * 1. 每条事件携带 formatVersion、sessionId、单调递增 seq、timestamp、type；
 * 2. 单写者串行追加写入；
 * 3. 恢复时：
 *    - 尾部半行（最后一行 JSON 不完整）忽略并保留此前有效历史；
 *    - 中间行损坏、seq 乱序或未知更高 formatVersion 直接拒绝；
 *    - 存在未完成的工具调用时注入“效果未知（未自动重放）”的合成结果，绝不重放副作用工具。
 */

import { appendFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ChatMessage } from "../contracts/model.ts";

export const SESSION_FORMAT_VERSION = 1;

export interface SessionEvent {
  formatVersion: number;
  sessionId: string;
  seq: number;
  timestamp: string;
  type: "message";
  message: ChatMessage;
}

export interface RecoveryReport {
  messages: ChatMessage[];
  lastSeq: number;
  truncatedTail: boolean;
  unfinishedToolCallsRecovered: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function validateEvent(raw: unknown, expectedSessionId: string, expectedSeq: number): SessionEvent {
  if (!isRecord(raw)) {
    throw new Error("事件格式非法: 不是对象");
  }

  const formatVersion = raw["formatVersion"];
  if (typeof formatVersion !== "number" || formatVersion !== SESSION_FORMAT_VERSION) {
    throw new Error(
      `不支持或未知的事件格式版本: ${String(formatVersion)}（当前支持 v${SESSION_FORMAT_VERSION}）`
    );
  }

  const sessionId = raw["sessionId"];
  if (sessionId !== expectedSessionId) {
    throw new Error(`会话 ID 不匹配: 期望 '${expectedSessionId}'，实际 '${String(sessionId)}'`);
  }

  const seq = raw["seq"];
  if (typeof seq !== "number" || seq !== expectedSeq) {
    throw new Error(`事件序号不连续: 期望 seq=${expectedSeq}，实际 seq=${String(seq)}`);
  }

  const timestamp = raw["timestamp"];
  if (typeof timestamp !== "string") {
    throw new Error("事件缺少 timestamp 字符串");
  }

  const type = raw["type"];
  if (type !== "message" || !isRecord(raw["message"])) {
    throw new Error(`事件类型或负载异常: type=${String(type)}`);
  }

  const msg = raw["message"];
  if (typeof msg["role"] !== "string" || typeof msg["content"] !== "string") {
    throw new Error("事件 message 缺少合法的 role 或 content");
  }
  if (msg["parts"] !== undefined) {
    if (
      !Array.isArray(msg["parts"]) ||
      !msg["parts"].every(
        (p) =>
          isRecord(p) &&
          (p["type"] === "text" || p["type"] === "image" || p["type"] === "file")
      )
    ) {
      throw new Error("事件 message.parts 格式非法");
    }
  }

  return raw as unknown as SessionEvent;
}

/**
 * 若恢复的历史结尾存在未配对的 assistant toolCalls，补齐合成错误结果，绝不自动重放。
 *
 * 崩溃可能发生在同一批工具调用执行到一半时，此时历史以部分 tool 结果结尾。
 * 因此需要找到最后一条带 toolCalls 的 assistant，并以其后已有的 toolCallId 为基准补齐缺失项。
 * 若该 assistant 之后已经出现非 tool 消息，说明历史已经继续推进，不再回填，避免破坏正常顺序。
 */
function repairUnfinishedToolCalls(messages: ChatMessage[]): number {
  let assistantIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (candidate && candidate.role === "assistant" && candidate.toolCalls && candidate.toolCalls.length > 0) {
      assistantIndex = i;
      break;
    }
  }
  if (assistantIndex === -1) {
    return 0;
  }

  const tail = messages.slice(assistantIndex + 1);
  if (tail.some((message) => message.role !== "tool")) {
    return 0;
  }

  const answered = new Set<string>();
  for (const message of tail) {
    if (message.toolCallId) {
      answered.add(message.toolCallId);
    }
  }

  let repaired = 0;
  for (const tc of messages[assistantIndex]!.toolCalls ?? []) {
    if (answered.has(tc.id)) {
      continue;
    }
    messages.push({
      role: "tool",
      toolCallId: tc.id,
      content: "[恢复提示] 上次运行在工具调用完成前中断，执行效果未知（未自动重放）。"
    });
    answered.add(tc.id);
    repaired += 1;
  }
  return repaired;
}

export class JsonlSessionStore {
  readonly sessionId: string;
  readonly filePath: string;
  private lastSeq = 0;
  private writeChain: Promise<void> = Promise.resolve();
  /** recover() 发现尾部半行时，在下一次写入前先把文件截断到最后一个完整事件。 */
  private pendingTruncateContent: string | undefined;

  constructor(dir: string, sessionId: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
      throw new Error(`非法的 sessionId '${sessionId}'，仅允许字母、数字、下划线与连字符`);
    }
    this.sessionId = sessionId;
    this.filePath = resolve(dir, `${sessionId}.jsonl`);
  }

  async recover(): Promise<RecoveryReport> {
    let rawContent: string;
    try {
      rawContent = await readFile(this.filePath, "utf-8");
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === "ENOENT") {
        this.lastSeq = 0;
        return {
          messages: [],
          lastSeq: 0,
          truncatedTail: false,
          unfinishedToolCallsRecovered: 0
        };
      }
      throw err;
    }

    const lines = rawContent.split(/\r?\n/);
    // 移除末尾因正常换行产生的空字符串
    while (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    const messages: ChatMessage[] = [];
    const validLines: string[] = [];
    let seq = 0;
    let truncatedTail = false;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const isLastLine = i === lines.length - 1;

      if (line.trim() === "") {
        if (isLastLine) {
          continue;
        }
        throw new Error(`第 ${i + 1} 行为空行，JSONL 中间损坏`);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (isLastLine) {
          truncatedTail = true;
          break;
        }
        throw new Error(`第 ${i + 1} 行 JSON 损坏，拒绝继续加载`);
      }

      const event = validateEvent(parsed, this.sessionId, seq + 1);
      seq = event.seq;
      messages.push(event.message);
      validLines.push(line);
    }

    this.lastSeq = seq;
    this.pendingTruncateContent = truncatedTail
      ? validLines.length > 0
        ? `${validLines.join("\n")}\n`
        : ""
      : undefined;
    const unfinishedToolCallsRecovered = repairUnfinishedToolCalls(messages);

    return {
      messages,
      lastSeq: this.lastSeq,
      truncatedTail,
      unfinishedToolCallsRecovered
    };
  }

  appendMessage(message: ChatMessage): Promise<void> {
    // 序号与事件在写入队列内分配，确保失败时不会留下空洞。
    const write = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      if (this.pendingTruncateContent !== undefined) {
        await writeFile(this.filePath, this.pendingTruncateContent, "utf-8");
        this.pendingTruncateContent = undefined;
      }
      const nextSeq = this.lastSeq + 1;
      const event: SessionEvent = {
        formatVersion: SESSION_FORMAT_VERSION,
        sessionId: this.sessionId,
        seq: nextSeq,
        timestamp: new Date().toISOString(),
        type: "message",
        message
      };
      await appendFile(this.filePath, `${JSON.stringify(event)}\n`, "utf-8");
      this.lastSeq = nextSeq;
    });

    // 单个写入失败不能让后续写入永久卡死；调用方仍会从 write 收到原始错误。
    this.writeChain = write.then(
      () => undefined,
      () => undefined
    );
    return write;
  }

  async clear(): Promise<void> {
    const write = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(this.filePath, "", "utf-8");
      this.pendingTruncateContent = undefined;
      this.lastSeq = 0;
    });
    this.writeChain = write.then(
      () => undefined,
      () => undefined
    );
    await write;
  }

  async flush(): Promise<void> {
    // 只等待队列排空；历史写入错误已由 appendMessage/clear 的调用方处理。
    await this.writeChain;
  }
}

const VALID_JSONL_SESSION_ID = /^[a-zA-Z0-9_-]+$/;

/** 从 JSONL 会话目录选取最近修改的有效非空会话 ID（供 `--continue` / `-c` 使用） */
export async function findLatestSessionId(dir: string): Promise<string | undefined> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  let latest: { id: string; mtimeMs: number } | undefined;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
      continue;
    }
    const id = entry.name.slice(0, -".jsonl".length);
    if (!VALID_JSONL_SESSION_ID.test(id)) {
      continue;
    }
    try {
      const info = await stat(join(dir, entry.name));
      if (info.size <= 0) {
        continue;
      }
      if (
        !latest ||
        info.mtimeMs > latest.mtimeMs ||
        (info.mtimeMs === latest.mtimeMs && id.localeCompare(latest.id) > 0)
      ) {
        latest = { id, mtimeMs: info.mtimeMs };
      }
    } catch {
      continue;
    }
  }
  return latest?.id;
}
