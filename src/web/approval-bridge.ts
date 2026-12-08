/**
 * LinEDA - P16 Web 审批桥接 (approval-bridge)
 *
 * 关键契约：approval-tui 在 `ctx.emit("ui:approval:request")` 的 Promise resolve 后，
 * 若发现尚未 respond() 会立即默认拒绝。因此 handleApprovalEvent 必须返回一个
 * 挂起的 Promise<void>，直到用户提交决策 / 超时 / AbortSignal 中止 / 插件卸载时，
 * 先调用 ev.respond(approved) 再 resolve，保证审批闭环不被提前拒绝。
 */

import { randomUUID } from "node:crypto";
import type { ApprovalKind, ApprovalUiEvent } from "../contracts/services.ts";

export type ApprovalResolveReason = "user" | "session_memory" | "timeout" | "aborted" | "disposed";

export type ApprovalScope = "once" | "session";

/** 广播给 Web 前端的挂起审批视图（approval:pending 事件载荷） */
export interface PendingApprovalView {
  approvalId: string;
  toolName: string;
  targetScope: string;
  summary: string;
  argsHash: string;
  diffLines: readonly string[];
  kind: ApprovalKind;
  requireExplicitConfirm: boolean;
  timeoutMs: number;
}

/** approval:resolved 事件载荷 */
export interface ApprovalResolvedEvent {
  approvalId: string;
  approved: boolean;
  reason: ApprovalResolveReason;
}

export interface WebApprovalBridgeOptions {
  timeoutMs: number;
  onPending: (item: PendingApprovalView) => void;
  onResolved: (ev: ApprovalResolvedEvent) => void;
}

interface PendingEntry {
  view: PendingApprovalView;
  settle: (approved: boolean, reason: ApprovalResolveReason) => void;
}

export class WebApprovalBridge {
  private readonly timeoutMs: number;
  private readonly onPending: (item: PendingApprovalView) => void;
  private readonly onResolved: (ev: ApprovalResolvedEvent) => void;
  private readonly pendingMap = new Map<string, PendingEntry>();
  private readonly sessionAlwaysAllowed = new Set<string>();
  private disposed = false;

  constructor(options: WebApprovalBridgeOptions) {
    this.timeoutMs = options.timeoutMs;
    this.onPending = options.onPending;
    this.onResolved = options.onResolved;
  }

  /** 切换或清空会话时清除本会话内“始终允许”记忆 */
  clearSessionMemory(): void {
    this.sessionAlwaysAllowed.clear();
  }

  /**
   * 处理 ui:approval:request 事件：登记挂起审批并返回直到结案才 resolve 的 Promise。
   * 已卸载或信号已中止时立即拒绝，不产生挂起项。
   */
  handleApprovalEvent(ev: ApprovalUiEvent): Promise<void> {
    if (this.disposed || ev.signal?.aborted) {
      ev.respond(false);
      return Promise.resolve();
    }

    if (!ev.request.requireExplicitConfirm && this.sessionAlwaysAllowed.has(ev.request.toolName)) {
      ev.respond(true);
      try {
        this.onResolved({
          approvalId: `session-${randomUUID()}`,
          approved: true,
          reason: "session_memory"
        });
      } catch {
        // 观察者异常不影响放行
      }
      return Promise.resolve();
    }

    const approvalId = randomUUID();
    const view: PendingApprovalView = {
      approvalId,
      toolName: ev.request.toolName,
      targetScope: ev.request.targetScope,
      summary: ev.request.summary,
      argsHash: ev.request.argsHash,
      diffLines: ev.request.diffLines ?? [],
      kind: ev.request.kind ?? "standard",
      requireExplicitConfirm: ev.request.requireExplicitConfirm === true,
      timeoutMs: this.timeoutMs
    };

    return new Promise<void>((resolve) => {
      let settled = false;

      const onAbort = (): void => {
        settle(false, "aborted");
      };

      const timer = setTimeout(() => {
        settle(false, "timeout");
      }, this.timeoutMs);
      // 定时器保持引用：停机时由 dispose() 统一清理，不会造成句柄泄漏

      const settle = (approved: boolean, reason: ApprovalResolveReason): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        ev.signal?.removeEventListener("abort", onAbort);
        this.pendingMap.delete(approvalId);
        // 必须先 respond 再 resolve：否则 approval-tui 会因未决策而默认拒绝
        ev.respond(approved);
        try {
          this.onResolved({ approvalId, approved, reason });
        } catch {
          // 观察者异常不阻断审批结案
        }
        resolve();
      };

      ev.signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingMap.set(approvalId, { view, settle });

      // 登记后复查：避免登记与 dispose/abort 之间的竞态导致永久挂起
      if (this.disposed) {
        settle(false, "disposed");
        return;
      }
      if (ev.signal?.aborted) {
        settle(false, "aborted");
        return;
      }

      try {
        this.onPending(view);
      } catch {
        // 广播失败不影响审批等待本身
      }
    });
  }

  /** Web 端提交决策：ID 不存在或已结案返回 false */
  resolve(approvalId: string, approved: boolean, scope: ApprovalScope = "once"): boolean {
    const entry = this.pendingMap.get(approvalId);
    if (!entry) {
      return false;
    }
    if (approved && scope === "session" && !entry.view.requireExplicitConfirm) {
      this.sessionAlwaysAllowed.add(entry.view.toolName);
    }
    entry.settle(approved, "user");
    return true;
  }

  listPending(): PendingApprovalView[] {
    return [...this.pendingMap.values()].map((entry) => entry.view);
  }

  /** 幂等卸载清理：所有挂起审批以拒绝结案，绝不留下悬空 Promise */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.sessionAlwaysAllowed.clear();
    for (const entry of [...this.pendingMap.values()]) {
      entry.settle(false, "disposed");
    }
    this.pendingMap.clear();
  }
}