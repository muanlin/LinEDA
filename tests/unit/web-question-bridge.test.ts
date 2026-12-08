import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  WebQuestionBridge,
  type PendingQuestionView,
  type QuestionResolvedEvent
} from "../../src/web/question-bridge.ts";
import type { QuestionUiEvent } from "../../src/contracts/services.ts";

function makeQuestionEvent(signal?: AbortSignal): {
  ev: QuestionUiEvent;
  responses: Array<string[][] | null>;
} {
  const responses: Array<string[][] | null> = [];
  return {
    ev: {
      request: {
        questions: [
          {
            header: "数据库选型",
            question: "请选择本地存储方案",
            options: [
              { label: "SQLite", description: "单文件零配置" },
              { label: "JSONL", description: "仅追加日志" }
            ],
            multiple: false,
            allowCustom: true
          }
        ]
      },
      signal,
      respond: (answers: string[][] | null) => {
        responses.push(answers);
      }
    },
    responses
  };
}

function makeBridge(timeoutMs = 60_000): {
  bridge: WebQuestionBridge;
  pending: PendingQuestionView[];
  resolved: QuestionResolvedEvent[];
} {
  const pending: PendingQuestionView[] = [];
  const resolved: QuestionResolvedEvent[] = [];
  const bridge = new WebQuestionBridge({
    timeoutMs,
    onPending: (item) => pending.push(item),
    onResolved: (ev) => resolved.push(ev)
  });
  return { bridge, pending, resolved };
}

async function isPending(promise: Promise<void>): Promise<boolean> {
  const marker = Symbol("pending");
  const result = await Promise.race([
    promise.then(() => "settled" as const),
    new Promise<typeof marker>((r) => setTimeout(() => r(marker), 20))
  ]);
  return result === marker;
}

describe("P18 web-question-bridge: 挂起、提交与取消", () => {
  it("提交答案前 Promise 保持挂起，resolve 后先 respond 再结案", async () => {
    const { bridge, pending, resolved } = makeBridge();
    const { ev, responses } = makeQuestionEvent();
    const promise = bridge.handleQuestionEvent(ev);

    assert.equal(await isPending(promise), true);
    assert.equal(responses.length, 0);
    assert.equal(pending.length, 1);
    const questionId = pending[0]!.questionId;

    assert.equal(bridge.resolve(questionId, [["SQLite"]]), true);
    await promise;
    assert.deepEqual(responses, [[["SQLite"]]]);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]!.answered, true);
    assert.equal(resolved[0]!.reason, "user");
    assert.equal(bridge.listPending().length, 0);
    assert.equal(bridge.resolve(questionId, null), false);
    bridge.dispose();
  });

  it("用户取消（answers=null）正常闭环", async () => {
    const { bridge, pending, resolved } = makeBridge();
    const { ev, responses } = makeQuestionEvent();
    const promise = bridge.handleQuestionEvent(ev);
    assert.equal(bridge.resolve(pending[0]!.questionId, null), true);
    await promise;
    assert.deepEqual(responses, [null]);
    assert.equal(resolved[0]!.answered, false);
    assert.equal(resolved[0]!.reason, "user");
    bridge.dispose();
  });

  it("超时、AbortSignal 与 dispose 均幂等结案为 null", async () => {
    const timed = makeBridge(25);
    const q1 = makeQuestionEvent();
    await timed.bridge.handleQuestionEvent(q1.ev);
    assert.deepEqual(q1.responses, [null]);
    assert.equal(timed.resolved[0]!.reason, "timeout");
    timed.bridge.dispose();

    const aborted = makeBridge();
    const controller = new AbortController();
    const q2 = makeQuestionEvent(controller.signal);
    const p2 = aborted.bridge.handleQuestionEvent(q2.ev);
    assert.equal(await isPending(p2), true);
    controller.abort();
    await p2;
    assert.deepEqual(q2.responses, [null]);
    assert.equal(aborted.resolved[0]!.reason, "aborted");

    const q3 = makeQuestionEvent();
    const p3 = aborted.bridge.handleQuestionEvent(q3.ev);
    aborted.bridge.dispose();
    await p3;
    assert.deepEqual(q3.responses, [null]);
    assert.equal(aborted.resolved[1]!.reason, "disposed");
  });
});
