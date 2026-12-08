/**
 * LinEDA - 运行时事件总线 (RuntimeEventBus)
 *
 * 提供基于快照的异步隔离事件派发、幂等注销句柄、监听器超时保护与错误可观测上报。
 */

import { LinEdaError } from "../contracts/errors.ts";
import type { Disposer } from "../contracts/plugin.ts";

export type EventListener = (payload: unknown) => void | Promise<void>;

interface SubscriptionRecord {
  listener: EventListener;
  ownerId?: string | undefined;
}

export interface RuntimeEventBusOptions {
  /** 监听器同步抛错、异步 reject 或超时时触发的统一诊断回调 */
  onListenerError?: ((event: string, error: Error, ownerId?: string) => void) | undefined;
  /** 单个监听器派发超时阈值（ms）；<= 0 或省略则不限制 */
  listenerTimeoutMs?: number | undefined;
}

async function invokeListenerWithTimeout(
  fn: EventListener,
  payload: unknown,
  event: string,
  timeoutMs: number
): Promise<void> {
  const exec = Promise.resolve().then(() => fn(payload));
  if (timeoutMs <= 0) {
    await exec;
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      exec,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new LinEdaError("TIMEOUT", `事件 '${event}' 监听器执行超时 (${timeoutMs}ms)`));
        }, timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class RuntimeEventBus {
  private readonly buckets = new Map<string, Set<SubscriptionRecord>>();
  private readonly onListenerError: ((event: string, error: Error, ownerId?: string) => void) | undefined;
  private readonly listenerTimeoutMs: number;

  constructor(options: RuntimeEventBusOptions = {}) {
    this.onListenerError = options.onListenerError;
    this.listenerTimeoutMs = options.listenerTimeoutMs ?? 0;
  }

  subscribe<TPayload>(
    event: string,
    listener: (payload: TPayload) => void | Promise<void>,
    ownerId?: string
  ): Disposer {
    let bucket = this.buckets.get(event);
    if (!bucket) {
      bucket = new Set();
      this.buckets.set(event, bucket);
    }
    const targetBucket = bucket;
    const record: SubscriptionRecord = {
      listener: listener as EventListener,
      ownerId
    };
    targetBucket.add(record);

    let disposed = false;
    return () => {
      if (disposed) {
        return;
      }
      disposed = true;
      targetBucket.delete(record);
      if (targetBucket.size === 0) {
        this.buckets.delete(event);
      }
    };
  }

  async emit<TPayload>(event: string, payload: TPayload): Promise<void> {
    const bucket = this.buckets.get(event);
    if (!bucket || bucket.size === 0) {
      return;
    }
    const snapshot = Array.from(bucket);
    const results = await Promise.allSettled(
      snapshot.map((rec) =>
        invokeListenerWithTimeout(rec.listener, payload, event, this.listenerTimeoutMs)
      )
    );

    for (let i = 0; i < results.length; i += 1) {
      const settled = results[i]!;
      if (settled.status === "rejected") {
        const reason = settled.reason;
        const err = reason instanceof Error ? reason : new Error(String(reason));
        this.onListenerError?.(event, err, snapshot[i]?.ownerId);
      }
    }
  }

  listenerCount(event: string): number {
    return this.buckets.get(event)?.size ?? 0;
  }
}
