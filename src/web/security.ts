/**
 * LinEDA - P16 Web 控制面安全基础设施 (security)
 *
 * 纯 Node 内置模块实现：Bearer Token 恒定时间比对、Origin/Host 防护
 * （防 CSRF 与 DNS Rebinding）、一次性 SSE 票据与限流 JSON Body 读取。
 * 本模块不依赖 PluginRuntime，便于独立单元测试。
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/** 带 HTTP 状态码的业务错误，由 api-router 统一转为 JSON 错误响应 */
export class HttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
  }
}

/** 生成 64 位十六进制随机认证令牌（256 bit 熵） */
export function generateAuthToken(): string {
  return randomBytes(32).toString("hex");
}

/**
 * 校验 Authorization: Bearer <token>。
 * 先比对 Buffer 长度避免 timingSafeEqual 抛异常，再用恒定时间比对防时序侧信道。
 */
export function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string
): boolean {
  if (typeof authHeader !== "string") {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) {
    return false;
  }
  const provided = Buffer.from(match[1]!, "utf-8");
  const expected = Buffer.from(expectedToken, "utf-8");
  if (provided.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(provided, expected);
}

const LOOPBACK_HOST_PATTERN = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export interface OriginHostCheckOptions {
  host: string;
  port: number;
  allowRemote: boolean;
}

/**
 * Origin / Host 防护：
 * - allowRemote === false 时 Host 头必须是回环地址（防 DNS Rebinding）。
 * - 携带 Origin 头时必须精确匹配允许来源（防跨站 CSRF）；
 *   allowRemote === true 时允许与 Host 头同源的 Origin。
 */
export function validateOriginAndHost(
  req: IncomingMessage,
  opts: OriginHostCheckOptions
): { ok: boolean; reason?: string } {
  const hostHeader = req.headers.host;
  if (!opts.allowRemote) {
    if (typeof hostHeader !== "string" || !LOOPBACK_HOST_PATTERN.test(hostHeader)) {
      return { ok: false, reason: "Host 头不是允许的本机回环地址" };
    }
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (typeof origin !== "string") {
      return { ok: false, reason: "非法 Origin 头" };
    }
    const allowedOrigins = opts.allowRemote
      ? [`http://${hostHeader ?? ""}`, `https://${hostHeader ?? ""}`]
      : [
          `http://127.0.0.1:${opts.port}`,
          `http://localhost:${opts.port}`,
          `http://[::1]:${opts.port}`
        ];
    if (!allowedOrigins.includes(origin)) {
      return { ok: false, reason: "Origin 不在允许来源列表中" };
    }
  }
  return { ok: true };
}

/**
 * 一次性 SSE 票据仓库：浏览器 EventSource 无法携带 Authorization 头，
 * 先用 Bearer Token 换取短时效、单次消费的随机票据，避免长效令牌出现在 URL/日志。
 */
export class SseTicketStore {
  private readonly tickets = new Map<string, number>();

  /** 签发票据，返回票据字符串；ttlMs 后自动失效 */
  issue(ttlMs = 30_000): string {
    this.cleanupExpired();
    const ticket = randomBytes(24).toString("hex");
    this.tickets.set(ticket, Date.now() + ttlMs);
    return ticket;
  }

  /** 消费票据：存在且未过期时返回 true 并立即作废（一次性） */
  consume(ticket: string): boolean {
    const expiresAt = this.tickets.get(ticket);
    if (expiresAt === undefined) {
      return false;
    }
    this.tickets.delete(ticket);
    return Date.now() <= expiresAt;
  }

  cleanupExpired(): void {
    const now = Date.now();
    for (const [ticket, expiresAt] of this.tickets) {
      if (now > expiresAt) {
        this.tickets.delete(ticket);
      }
    }
  }

  clear(): void {
    this.tickets.clear();
  }
}

/**
 * 限流读取 JSON 请求体：
 * - 超过 maxBytes 立即中止读取并抛出 413；
 * - 非法 JSON 抛出 400；空 Body 视为 `{}`（便于无参 POST）。
 * 边界输入以 unknown 返回，由调用方运行时收窄。
 */
export function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: HttpError): void => {
      if (settled) {
        return;
      }
      settled = true;
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      req.removeAllListeners("error");
      // 超限后立即销毁底层连接，避免继续接收攻击载荷
      req.destroy();
      reject(err);
    };

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new HttpError(413, `请求体超过最大限制 ${maxBytes} 字节`));
        return;
      }
      chunks.push(chunk);
    });

    req.on("error", () => {
      fail(new HttpError(400, "请求体读取失败"));
    });

    req.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      const text = Buffer.concat(chunks).toString("utf-8").trim();
      if (text === "") {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text) as unknown);
      } catch {
        reject(new HttpError(400, "请求体不是合法的 JSON"));
      }
    });
  });
}