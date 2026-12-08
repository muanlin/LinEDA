/**
 * LinEDA - P16 SSE 事件广播中心 (sse-hub)
 *
 * 维护浏览器 SSE 长连接池：递增事件 ID、周期心跳与优雅关闭。
 * 单个客户端写入异常只移除自身，不连累其他客户端；
 * 心跳定时器 unref，避免阻止进程退出。
 */

import type { ServerResponse } from "node:http";

export interface SseHubOptions {
  heartbeatIntervalMs: number;
}

export class SseHub {
  private readonly clients = new Set<ServerResponse>();
  private readonly heartbeatIntervalMs: number;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private eventSeq = 0;
  private closed = false;

  constructor(options: SseHubOptions) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** 接入一个 SSE 客户端：写入事件流响应头并立即发送连通注释帧 */
  addClient(res: ServerResponse): void {
    if (this.closed) {
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff"
    });
    res.write(": connected\n\n");
    this.clients.add(res);

    const remove = (): void => {
      this.clients.delete(res);
      if (this.clients.size === 0) {
        this.stopHeartbeat();
      }
    };
    res.on("close", remove);
    res.on("error", remove);

    this.ensureHeartbeat();
  }

  /** 广播事件：序列化 JSON 并附带递增 id，写入失败的客户端自动移除 */
  broadcast(event: string, data: unknown): void {
    if (this.closed || this.clients.size === 0) {
      return;
    }
    this.eventSeq += 1;
    const frame = `id: ${this.eventSeq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...this.clients]) {
      try {
        if (res.writableEnded || res.destroyed) {
          this.clients.delete(res);
          continue;
        }
        res.write(frame);
      } catch {
        this.clients.delete(res);
        try {
          res.destroy();
        } catch {
          // 销毁失败不影响其他客户端
        }
      }
    }
    if (this.clients.size === 0) {
      this.stopHeartbeat();
    }
  }

  /** 优雅关闭：清除心跳并强制销毁全部长连接，确保 runtime.stop 不被 TCP 连接挂起 */
  closeAll(): void {
    this.closed = true;
    this.stopHeartbeat();
    for (const res of [...this.clients]) {
      try {
        res.end();
      } catch {
        // 忽略已结束的连接
      }
      try {
        res.socket?.destroy();
      } catch {
        // 忽略已销毁的 socket
      }
    }
    this.clients.clear();
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer !== undefined || this.closed) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      for (const res of [...this.clients]) {
        try {
          res.write(": ping\n\n");
        } catch {
          this.clients.delete(res);
        }
      }
    }, this.heartbeatIntervalMs);
    // unref：心跳不应成为进程存活的理由
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }
}