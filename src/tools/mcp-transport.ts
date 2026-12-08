/**
 * LinEDA - P20-1 MCP 传输层实现 (Stdio & Streamable HTTP / SSE)
 *
 * 将 stdio 与 Streamable HTTP/SSE 传输统一抽象为 McpTransport，
 * 支持 Mcp-Session-Id 会话追踪、text/event-stream 响应解析与指数退避自动重连。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

export interface McpTransportStatus {
  transport: "stdio" | "http";
  connected: boolean;
  reconnectCount: number;
  sessionId?: string | undefined;
  lastError?: string | undefined;
}

export interface McpTransport {
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params: unknown): void;
  getStatus(): McpTransportStatus;
  close(): void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** 本地 stdio 子进程传输（JSON-RPC 2.0 per-line） */
export class StdioMcpConnection implements McpTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly rl: Interface;
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private closed = false;
  private killTimer: NodeJS.Timeout | undefined;
  private readonly timeoutMs: number;
  private lastError: string | undefined;

  constructor(
    command: string,
    args: string[],
    timeoutMs: number,
    onStderr?: (line: string) => void
  ) {
    this.timeoutMs = timeoutMs;
    this.child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });

    // 持续消费 stderr，避免子进程输出超过 OS 管道缓冲 (64KB) 时阻塞死锁
    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text && onStderr) {
        onStderr(text.length > 500 ? `${text.slice(0, 500)}...` : text);
      }
    });

    this.rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof msg !== "object" || msg === null) return;
      const r = msg as Record<string, unknown>;
      if (typeof r["id"] !== "number") return;

      const entry = this.pending.get(r["id"]);
      if (!entry) return;
      this.pending.delete(r["id"]);
      clearTimeout(entry.timer);

      if (r["error"] !== undefined) {
        const errObj = r["error"] as { message?: unknown };
        entry.reject(new Error(`MCP 错误: ${String(errObj.message ?? "未知错误")}`));
      } else {
        entry.resolve(r["result"]);
      }
    });

    this.child.on("exit", (code) => {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = undefined;
      }
      this.failAllPending(new Error(`MCP 服务进程已退出 (code=${String(code)})`), true);
    });
    this.child.on("error", (err) => {
      this.failAllPending(new Error(`MCP 进程启动失败: ${err.message}`), true);
    });
  }

  private failAllPending(err: Error, recordError: boolean): void {
    if (this.closed) return;
    this.closed = true;
    if (recordError) {
      this.lastError = err.message;
    }
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  getStatus(): McpTransportStatus {
    return {
      transport: "stdio",
      connected: !this.closed,
      reconnectCount: 0,
      lastError: this.lastError
    };
  }

  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("MCP 连接已关闭"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("MCP 请求已取消"));
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求 '${method}' 超时 (${this.timeoutMs}ms)`));
      }, this.timeoutMs);

      const onAbort = (): void => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`MCP 请求 '${method}' 已取消`));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
        timer
      });

      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    }
  }

  close(): void {
    this.failAllPending(new Error("MCP 连接已主动关闭"), false);
    this.rl.close();
    if (!this.child.stdin.destroyed) {
      this.child.stdin.end();
    }
    if (!this.child.killed && this.child.exitCode === null) {
      this.child.kill("SIGTERM");
      this.killTimer = setTimeout(() => {
        if (this.child.exitCode === null && !this.child.killed) {
          this.child.kill("SIGKILL");
        }
      }, 500);
      this.killTimer.unref();
    }
  }
}

export interface HttpMcpTransportOptions {
  url: string;
  timeoutMs: number;
  headers?: Record<string, string> | undefined;
  maxReconnects?: number | undefined;
  reconnectBaseMs?: number | undefined;
  onLog?: ((message: string) => void) | undefined;
}

class TransientTransportError extends Error {
  readonly sessionExpired: boolean;

  constructor(message: string, sessionExpired = false) {
    super(message);
    this.name = "TransientTransportError";
    this.sessionExpired = sessionExpired;
  }
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || err.name === "TimeoutError";
}

function extractRpcResult(payload: unknown, requestId: number): unknown {
  const candidates = Array.isArray(payload) ? payload : [payload];
  let matched: Record<string, unknown> | undefined;
  for (const item of candidates) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    if (obj["id"] === requestId) {
      matched = obj;
      break;
    }
    if (matched === undefined && obj["id"] === undefined && (obj["result"] !== undefined || obj["error"] !== undefined)) {
      matched = obj;
    }
  }
  if (!matched) {
    throw new TransientTransportError(`MCP HTTP 响应缺少匹配的 JSON-RPC id=${requestId}`);
  }
  if (matched["error"] !== undefined) {
    const errObj = matched["error"] as { message?: unknown };
    throw new Error(`MCP 错误: ${String(errObj.message ?? "未知错误")}`);
  }
  return matched["result"];
}

function parseSseJsonRpcResponse(rawSse: string, requestId: number): unknown {
  const blocks = rawSse.split(/\r?\n\r?\n/);
  const parsedFrames: unknown[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const dataText = dataLines.join("\n").trim();
    if (!dataText || dataText === "[DONE]") continue;
    try {
      parsedFrames.push(JSON.parse(dataText));
    } catch {
      // 忽略非 JSON 事件载荷
    }
  }

  return extractRpcResult(parsedFrames, requestId);
}

async function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal.aborted) {
    throw new Error("MCP 重连已取消");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("MCP 重连已取消"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** 远程 Streamable HTTP / SSE MCP 传输，支持会话恢复与指数退避重连 */
export class StreamableHttpMcpConnection implements McpTransport {
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly customHeaders: Record<string, string>;
  private readonly maxReconnects: number;
  private readonly reconnectBaseMs: number;
  private readonly onLog?: ((message: string) => void) | undefined;

  private readonly closeController = new AbortController();
  private readonly inFlightControllers = new Set<AbortController>();
  private nextId = 1;
  private closed = false;
  private connected = false;
  private sessionId: string | undefined;
  private reconnectCount = 0;
  private lastError: string | undefined;
  private initializeParams: unknown;

  constructor(options: HttpMcpTransportOptions) {
    this.url = options.url;
    this.timeoutMs = options.timeoutMs;
    this.customHeaders = { ...(options.headers ?? {}) };
    this.maxReconnects = Math.max(0, Math.floor(options.maxReconnects ?? 3));
    this.reconnectBaseMs = Math.max(10, Math.floor(options.reconnectBaseMs ?? 150));
    this.onLog = options.onLog;
  }

  getStatus(): McpTransportStatus {
    return {
      transport: "http",
      connected: this.connected && !this.closed,
      reconnectCount: this.reconnectCount,
      sessionId: this.sessionId,
      lastError: this.lastError
    };
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.customHeaders,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream"
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }
    return headers;
  }

  private async sendRpcOnce(
    method: string,
    params: unknown,
    requestId: number | undefined,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (this.closed) {
      throw new Error("MCP 连接已关闭");
    }
    if (signal?.aborted) {
      throw new Error(`MCP 请求 '${method}' 已取消`);
    }

    const reqController = new AbortController();
    this.inFlightControllers.add(reqController);
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signals: AbortSignal[] = [this.closeController.signal, reqController.signal, timeoutSignal];
    if (signal) {
      signals.push(signal);
    }
    const combinedSignal = AbortSignal.any(signals);

    const bodyObj =
      requestId !== undefined
        ? { jsonrpc: "2.0", id: requestId, method, params }
        : { jsonrpc: "2.0", method, params };

    try {
      let response: Response;
      try {
        response = await fetch(this.url, {
          method: "POST",
          headers: this.buildHeaders(),
          body: JSON.stringify(bodyObj),
          signal: combinedSignal
        });
      } catch (err: unknown) {
        if (this.closeController.signal.aborted) {
          throw new Error("MCP 连接已关闭");
        }
        if (signal?.aborted) {
          throw new Error(`MCP 请求 '${method}' 已取消`);
        }
        const msg = isAbortError(err)
          ? `MCP 请求 '${method}' 超时 (${this.timeoutMs}ms)`
          : err instanceof Error
            ? err.message
            : String(err);
        throw new TransientTransportError(msg, false);
      }

      const incomingSessionId = response.headers.get("mcp-session-id");
      if (incomingSessionId && incomingSessionId.trim() !== "") {
        this.sessionId = incomingSessionId.trim();
      }

      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel();
        throw new TransientTransportError(
          `MCP HTTP 会话已失效 (status=${response.status})`,
          true
        );
      }

      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        const text = await response.text().catch(() => "");
        throw new TransientTransportError(
          `MCP HTTP 暂时不可用 (status=${response.status}${text ? `: ${text.slice(0, 120)}` : ""})`,
          false
        );
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(
          `MCP HTTP 错误 (status=${response.status}${text ? `: ${text.slice(0, 200)}` : ""})`
        );
      }

      if (requestId === undefined) {
        await response.body?.cancel();
        this.connected = true;
        this.lastError = undefined;
        return undefined;
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      let rawBody: string;
      try {
        rawBody = await response.text();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new TransientTransportError(`MCP HTTP 响应读取中断: ${msg}`, false);
      }

      const result = contentType.includes("text/event-stream")
        ? parseSseJsonRpcResponse(rawBody, requestId)
        : extractRpcResult(JSON.parse(rawBody), requestId);

      this.connected = true;
      this.lastError = undefined;
      return result;
    } finally {
      this.inFlightControllers.delete(reqController);
    }
  }

  private async reinitialize(signal?: AbortSignal): Promise<void> {
    if (this.initializeParams === undefined) {
      return;
    }
    this.sessionId = undefined;
    const initId = this.nextId;
    this.nextId += 1;
    await this.sendRpcOnce("initialize", this.initializeParams, initId, signal);
    await this.sendRpcOnce("notifications/initialized", {}, undefined, signal);
  }

  async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) {
      throw new Error("MCP 连接已关闭");
    }
    if (method === "initialize") {
      this.initializeParams = params;
    }

    let needReinit = false;
    for (let attempt = 0; attempt <= this.maxReconnects; attempt += 1) {
      if (attempt > 0) {
        const delayMs = Math.min(5_000, this.reconnectBaseMs * Math.pow(2, attempt - 1));
        this.onLog?.(
          `传输异常 (${this.lastError ?? "unknown"})，${delayMs}ms 后执行第 ${attempt}/${this.maxReconnects} 次重连`
        );
        const waitSignals = signal
          ? AbortSignal.any([this.closeController.signal, signal])
          : this.closeController.signal;
        await sleepWithAbort(delayMs, waitSignals);
      }

      const requestId = this.nextId;
      this.nextId += 1;

      try {
        if (needReinit) {
          await this.reinitialize(signal);
          needReinit = false;
        }
        const result = await this.sendRpcOnce(method, params, requestId, signal);
        if (attempt > 0) {
          this.reconnectCount += 1;
        }
        return result;
      } catch (err: unknown) {
        if (!(err instanceof TransientTransportError)) {
          throw err;
        }
        this.connected = false;
        this.lastError = err.message;
        if (method !== "initialize" && (err.sessionExpired || this.initializeParams !== undefined)) {
          needReinit = true;
        }

        if (this.closed || signal?.aborted || attempt >= this.maxReconnects) {
          throw err;
        }
      }
    }

    throw new Error(`MCP 请求 '${method}' 重连耗尽`);
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    void this.sendRpcOnce(method, params, undefined).catch(() => {
      // notify 属于单向通知，静默忽略关闭或网络瞬断错误
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    this.closeController.abort();
    for (const ctrl of this.inFlightControllers) {
      ctrl.abort();
    }
    this.inFlightControllers.clear();
  }
}
