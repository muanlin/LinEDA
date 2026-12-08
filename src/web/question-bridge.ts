/**
 * LinEDA - P18 Web 交互提问桥接 (question-bridge)
 *
 * 与 WebApprovalBridge 对称：tool-question 通过事件总线发出 `ui:question:request` 后，
 * handleQuestionEvent 必须返回挂起的 Promise<void>，直到 Web 端提交答案 / 取消 /
 * 超时 / AbortSignal 中止 / 插件卸载时，先调用 ev.respond(answers) 再 resolve，
 * 避免 tool-question 误判无 UI 监听而提前返回 null。
 */

import { randomUUID } from "node:crypto";
import type { QuestionPromptItem, QuestionUiEvent } from "../contracts/services.ts";

export type QuestionResolveReason = "user" | "timeout" | "aborted" | "disposed";

/** 广播给 Web 前端的挂起提问视图（question:pending 事件载荷） */
export interface PendingQuestionView {
  questionId: string;
  questions: readonly QuestionPromptItem[];
  timeoutMs: number;
}

/** question:resolved 事件载荷 */
export interface QuestionResolvedEvent {
  questionId: string;
  answered: boolean;
  reason: QuestionResolveReason;
}

export interface WebQuestionBridgeOptions {
  timeoutMs: number;
  onPending: (item: PendingQuestionView) => void;
  onResolved: (ev: QuestionResolvedEvent) => void;
}

interface PendingQuestionEntry {
  view: PendingQuestionView;
  settle: (answers: string[][] | null, reason: QuestionResolveReason) => void;
}

export class WebQuestionBridge {
  private readonly timeoutMs: number;
  private readonly onPending: (item: PendingQuestionView) => void;
  private readonly onResolved: (ev: QuestionResolvedEvent) => void;
  private readonly pendingMap = new Map<string, PendingQuestionEntry>();
  private disposed = false;

  constructor(options: WebQuestionBridgeOptions) {
    this.timeoutMs = options.timeoutMs;
    this.onPending = options.onPending;
    this.onResolved = options.onResolved;
  }

  /**
   * 处理 ui:question:request 事件：登记挂起提问并返回直到结案才 resolve 的 Promise。
   * 已卸载、信号已中止或问题列表为空时立即 respond(null)。
   */
  handleQuestionEvent(ev: QuestionUiEvent): Promise<void> {
    if (this.disposed || ev.signal?.aborted || ev.request.questions.length === 0) {
      ev.respond(null);
      return Promise.resolve();
    }

    const questionId = randomUUID();
    const view: PendingQuestionView = {
      questionId,
      questions: ev.request.questions,
      timeoutMs: this.timeoutMs
    };

    return new Promise<void>((resolve) => {
      let settled = false;

      const onAbort = (): void => {
        settle(null, "aborted");
      };

      const timer = setTimeout(() => {
        settle(null, "timeout");
      }, this.timeoutMs);

      const settle = (answers: string[][] | null, reason: QuestionResolveReason): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        ev.signal?.removeEventListener("abort", onAbort);
        this.pendingMap.delete(questionId);
        // 必须先 respond 再 resolve：确保 tool-question 立即拿到最终结果
        ev.respond(answers);
        try {
          this.onResolved({
            questionId,
            answered: answers !== null,
            reason
          });
        } catch {
          // 观察者异常不阻断结案流程
        }
        resolve();
      };

      ev.signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingMap.set(questionId, { view, settle });

      if (this.disposed) {
        settle(null, "disposed");
        return;
      }
      if (ev.signal?.aborted) {
        settle(null, "aborted");
        return;
      }

      try {
        this.onPending(view);
      } catch {
        // 广播失败不影响提问等待本身
      }
    });
  }

  /** Web 端提交答案或取消（answers 为 null 表示用户取消/跳过） */
  resolve(questionId: string, answers: string[][] | null): boolean {
    const entry = this.pendingMap.get(questionId);
    if (!entry) {
      return false;
    }
    entry.settle(answers, "user");
    return true;
  }

  listPending(): PendingQuestionView[] {
    return [...this.pendingMap.values()].map((entry) => entry.view);
  }

  /** 幂等卸载清理：所有挂起提问以 null 结案，绝不留下悬空 Promise */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const entry of [...this.pendingMap.values()]) {
      entry.settle(null, "disposed");
    }
    this.pendingMap.clear();
  }
}
