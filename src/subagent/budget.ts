/**
 * LinEDA - P15-1 子代理共享预算与并发控制
 *
 * 为主 Agent 及其派生的多级子代理提供统一的步数、工具调用预算账本与并发信号量。
 */

export interface SharedBudgetConfig {
  maxTotalSteps: number;
  maxTotalToolCalls: number;
  maxDepth: number;
  defaultTimeoutMs: number;
}

export class SharedBudgetTracker {
  private readonly maxTotalSteps: number;
  private readonly maxTotalToolCalls: number;
  readonly maxDepth: number;
  readonly defaultTimeoutMs: number;
  private usedSteps = 0;
  private usedToolCalls = 0;

  constructor(config: SharedBudgetConfig) {
    this.maxTotalSteps = config.maxTotalSteps;
    this.maxTotalToolCalls = config.maxTotalToolCalls;
    this.maxDepth = config.maxDepth;
    this.defaultTimeoutMs = config.defaultTimeoutMs;
  }

  tryConsumeStep(): boolean {
    if (this.usedSteps >= this.maxTotalSteps) {
      return false;
    }
    this.usedSteps += 1;
    return true;
  }

  tryConsumeToolCall(): boolean {
    if (this.usedToolCalls >= this.maxTotalToolCalls) {
      return false;
    }
    this.usedToolCalls += 1;
    return true;
  }

  assertDepthAllowed(depth: number): void {
    if (depth > this.maxDepth) {
      throw new Error(`子代理嵌套深度 (${depth}) 超出最大允许深度 (${this.maxDepth})`);
    }
  }

  getSnapshot(): {
    usedSteps: number;
    maxTotalSteps: number;
    usedToolCalls: number;
    maxTotalToolCalls: number;
  } {
    return {
      usedSteps: this.usedSteps,
      maxTotalSteps: this.maxTotalSteps,
      usedToolCalls: this.usedToolCalls,
      maxTotalToolCalls: this.maxTotalToolCalls
    };
  }
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

export class ConcurrencyLimiter {
  private readonly maxConcurrency: number;
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(maxConcurrency: number) {
    this.maxConcurrency = Math.max(1, Math.floor(maxConcurrency));
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.drainNext();
    };
  }

  private drainNext(): void {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift()!;
      next.cleanup();
      this.active += 1;
      next.resolve(this.createRelease());
    }
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new Error("子代理排队等待并发槽位时已取消"));
    }
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return Promise.resolve(this.createRelease());
    }

    return new Promise<() => void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) {
          this.queue.splice(idx, 1);
        }
        reject(new Error("子代理排队等待并发槽位时已取消"));
      };
      const waiter: Waiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }
}
