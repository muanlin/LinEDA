import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModelStreamEvent } from "../../src/contracts/model.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { OpenAICompatibleProvider } from "../../src/model/openai-compatible-provider.ts";

function makeSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
}

describe("Streaming ModelProvider", () => {
  it("MockModelProvider.completeStream 逐块输出 text_delta 并以 done 结束", async () => {
    const provider = new MockModelProvider(["你好，流式输出测试！"]);
    const events: ModelStreamEvent[] = [];

    for await (const ev of provider.completeStream({
      messages: [{ role: "user", content: "hi" }]
    })) {
      events.push(ev);
    }

    const deltas = events
      .filter((e): e is Extract<ModelStreamEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.delta);
    assert.ok(deltas.length >= 2);
    assert.equal(deltas.join(""), "你好，流式输出测试！");

    const last = events.at(-1);
    assert.equal(last?.type, "done");
    if (last?.type === "done") {
      assert.equal(last.response.content, "你好，流式输出测试！");
      assert.equal(last.response.finishReason, "stop");
    }
  });

  it("OpenAICompatibleProvider.completeStream 解析 SSE 增量文本与 usage", async () => {
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":"，世界"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      "data: [DONE]\n\n"
    ];

    const provider = new OpenAICompatibleProvider({
      providerLabel: "TestOpenAI",
      apiKey: "sk-test-key",
      baseUrl: "https://api.example.com/v1",
      model: "test-model",
      fetchImpl: async () =>
        new Response(makeSseStream(sseChunks), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        })
    });

    const deltas: string[] = [];
    let finalEvent: ModelStreamEvent | undefined;
    for await (const ev of provider.completeStream({
      messages: [{ role: "user", content: "hello" }]
    })) {
      if (ev.type === "text_delta") {
        deltas.push(ev.delta);
      } else {
        finalEvent = ev;
      }
    }

    assert.deepEqual(deltas, ["你好", "，世界"]);
    assert.equal(finalEvent?.type, "done");
    if (finalEvent?.type === "done") {
      assert.equal(finalEvent.response.content, "你好，世界");
      assert.equal(finalEvent.response.finishReason, "stop");
      assert.deepEqual(finalEvent.response.usage, {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15
      });
    }
  });

  it("OpenAICompatibleProvider.completeStream 支持分片到达的 tool_calls 聚合", async () => {
    const sseChunks = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"calc","arguments":"{\\"expr"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ulator","arguments":"\\":\\"1+1\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n"
    ];

    const provider = new OpenAICompatibleProvider({
      providerLabel: "TestOpenAI",
      apiKey: "sk-test-key",
      baseUrl: "https://api.example.com/v1",
      model: "test-model",
      fetchImpl: async () =>
        new Response(makeSseStream(sseChunks), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        })
    });

    let doneResponse: Extract<ModelStreamEvent, { type: "done" }>["response"] | undefined;
    for await (const ev of provider.completeStream({
      messages: [{ role: "user", content: "1+1?" }]
    })) {
      if (ev.type === "done") {
        doneResponse = ev.response;
      }
    }

    assert.equal(doneResponse?.finishReason, "tool_calls");
    assert.deepEqual(doneResponse?.toolCalls, [
      {
        id: "call_1",
        name: "calculator",
        rawArguments: '{"expr":"1+1"}'
      }
    ]);
  });
});
