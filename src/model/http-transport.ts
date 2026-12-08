/**
 * LinEDA - 模型 HTTP / SSE 共享传输与错误脱敏辅助
 *
 * 供 OpenAI 兼容、Anthropic Messages 等协议适配器共同复用，
 * 避免重复请求构造、取消/超时信号组合、HTTP 错误脱敏与 SSE 逐行读取逻辑。
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function buildReasoningExtraBody(options: {
  thinking?: "enabled" | "disabled" | undefined;
  temperature?: number | undefined;
}): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  if (options.thinking === "enabled" || options.thinking === "disabled") {
    extra["thinking"] = { type: options.thinking };
  }
  if (typeof options.temperature === "number" && Number.isFinite(options.temperature)) {
    extra["temperature"] = options.temperature;
  }
  return Object.keys(extra).length > 0 ? extra : undefined;
}

export function mapHttpError(status: number, providerLabel: string, apiKeyEnvName: string): string {
  if (status === 401 || status === 403) {
    return `认证失败 (HTTP ${status}): 请检查环境变量 ${apiKeyEnvName} 是否有效`;
  }
  if (status === 429) {
    return "请求频率超限或额度不足 (HTTP 429): 请稍后重试";
  }
  if (status >= 500 && status <= 599) {
    return `${providerLabel} 服务端异常 (HTTP ${status}): 请稍后重试`;
  }
  return `模型请求失败 (HTTP ${status})`;
}

export interface SendJsonPostOptions {
  url: string;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  providerLabel: string;
  apiKeyEnvName: string;
  fetchImpl: typeof fetch;
  /** 仅针对可重试错误（429 / 5xx / 瞬时网络异常）的额外重试次数，默认 2（最多 3 次尝试） */
  maxRetries?: number | undefined;
  /** 指数退避基础延迟毫秒数，默认 500 */
  baseRetryDelayMs?: number | undefined;
  /** 退避等待上限毫秒数，默认 8_000 */
  maxRetryDelayMs?: number | undefined;
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_RETRY_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_DELAY_MS = 8_000;

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function parseRetryAfterMs(headerValue: string | null, maxDelayMs: number): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxDelayMs, Math.round(seconds * 1_000));
    }
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - Date.now();
    return Math.min(maxDelayMs, Math.max(0, delta));
  }
  return undefined;
}

function computeRetryDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  retryAfterMs?: number
): number {
  if (retryAfterMs !== undefined) {
    return Math.min(maxDelayMs, Math.max(0, retryAfterMs));
  }
  const exp = baseDelayMs * 2 ** attempt;
  // 增加少量抖动以避免多请求同时重撞限流窗口
  const jitter = Math.round(exp * 0.2 * Math.random());
  return Math.min(maxDelayMs, exp + jitter);
}

async function waitForRetry(
  delayMs: number,
  options: {
    combinedSignal: AbortSignal;
    timeoutSignal: AbortSignal;
    userSignal?: AbortSignal | undefined;
    providerLabel: string;
    timeoutMs: number;
  }
): Promise<void> {
  if (delayMs <= 0) {
    return;
  }
  if (options.timeoutSignal.aborted) {
    throw new Error(`${options.providerLabel} 请求超时 (${options.timeoutMs}ms)`);
  }
  if (options.userSignal?.aborted) {
    throw new Error(`${options.providerLabel} 请求已被用户取消`);
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      options.combinedSignal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);

    const onAbort = (): void => {
      clearTimeout(timer);
      if (options.timeoutSignal.aborted) {
        reject(new Error(`${options.providerLabel} 请求超时 (${options.timeoutMs}ms)`));
      } else {
        reject(new Error(`${options.providerLabel} 请求已被用户取消`));
      }
    };

    options.combinedSignal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface SendJsonPostResult {
  response: Response;
  timeoutSignal: AbortSignal;
  /** 收到流式分片时重置空闲超时计时器 */
  touchTimeout: () => void;
  /** 响应读取结束或异常退出时释放超时计时器 */
  clearTimeout: () => void;
}

export async function sendJsonPost(options: SendJsonPostOptions): Promise<SendJsonPostResult> {
  const timeoutController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const touchTimeout = (): void => {
    if (timeoutController.signal.aborted) {
      return;
    }
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      timeoutController.abort();
    }, options.timeoutMs);
  };
  touchTimeout();

  const timeoutSignal = timeoutController.signal;
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const maxRetries =
    typeof options.maxRetries === "number" && options.maxRetries >= 0
      ? Math.floor(options.maxRetries)
      : DEFAULT_MAX_RETRIES;
  const baseDelayMs =
    typeof options.baseRetryDelayMs === "number" && options.baseRetryDelayMs >= 0
      ? options.baseRetryDelayMs
      : DEFAULT_BASE_RETRY_DELAY_MS;
  const maxDelayMs =
    typeof options.maxRetryDelayMs === "number" && options.maxRetryDelayMs >= 0
      ? options.maxRetryDelayMs
      : DEFAULT_MAX_RETRY_DELAY_MS;

  try {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let response: Response;
      try {
        response = await options.fetchImpl(options.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...options.headers
          },
          body: JSON.stringify(options.payload),
          signal: combinedSignal
        });
      } catch (err: unknown) {
        if (timeoutSignal.aborted) {
          throw new Error(`${options.providerLabel} 请求超时 (${options.timeoutMs}ms)`);
        }
        if (options.signal?.aborted) {
          throw new Error(`${options.providerLabel} 请求已被用户取消`);
        }
        if (attempt < maxRetries) {
          const delayMs = computeRetryDelayMs(attempt, baseDelayMs, maxDelayMs);
          await waitForRetry(delayMs, {
            combinedSignal,
            timeoutSignal,
            userSignal: options.signal,
            providerLabel: options.providerLabel,
            timeoutMs: options.timeoutMs
          });
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`网络请求失败: ${msg}`);
      }

      if (response.ok) {
        // 首包响应头已到达，刷新空闲超时供后续响应体/SSE 分片读取使用
        touchTimeout();
        return { response, timeoutSignal, touchTimeout, clearTimeout: clearTimer };
      }

      if (isRetryableStatus(response.status) && attempt < maxRetries) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), maxDelayMs);
        const delayMs = computeRetryDelayMs(attempt, baseDelayMs, maxDelayMs, retryAfterMs);
        // 尽量释放未消费的响应体，避免连接占用
        await response.body?.cancel().catch(() => {});
        await waitForRetry(delayMs, {
          combinedSignal,
          timeoutSignal,
          userSignal: options.signal,
          providerLabel: options.providerLabel,
          timeoutMs: options.timeoutMs
        });
        continue;
      }

      throw new Error(mapHttpError(response.status, options.providerLabel, options.apiKeyEnvName));
    }

    throw new Error(`${options.providerLabel} 请求失败: 已耗尽重试次数`);
  } catch (err: unknown) {
    clearTimer();
    throw err;
  }
}

export async function* readSseLines(
  body: ReadableStream<Uint8Array>,
  options: {
    timeoutSignal: AbortSignal;
    signal?: AbortSignal | undefined;
    providerLabel: string;
    timeoutMs: number;
    touchTimeout?: (() => void) | undefined;
    clearTimeout?: (() => void) | undefined;
  }
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      // 只要持续收到 SSE 数据分片，就重置空闲超时，避免长思考/大 JSON 输出被整请求硬超时误杀
      options.touchTimeout?.();
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        yield line;
        newlineIdx = buffer.indexOf("\n");
      }
    }

    if (buffer.trim().length > 0) {
      yield buffer;
    }
  } catch (err: unknown) {
    if (options.timeoutSignal.aborted) {
      throw new Error(`${options.providerLabel} 流式响应空闲超时 (${options.timeoutMs}ms)`);
    }
    if (options.signal?.aborted) {
      throw new Error(`${options.providerLabel} 请求已被用户取消`);
    }
    throw err;
  } finally {
    options.clearTimeout?.();
    reader.releaseLock();
  }
}
