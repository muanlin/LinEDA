import assert from "node:assert/strict";
import test from "node:test";
import type { ModelRequest } from "lincode/sdk";
import { BailianModelProvider } from "../../src/plugins/model-bailian.ts";
import {
  resolveBailianApiKey,
  resolveLinEdaProfile
} from "../../src/eda/shared/bailian-config.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const commonOptions = {
  providerLabel: "阿里云百炼",
  baseUrl: "https://bailian.example/v1",
  model: "deepseek-v4-pro-0813",
  apiKeyEnvName: "BAILIAN_API_KEY",
  apiKey: "test-key",
  enableThinking: true,
  timeoutMs: 1000,
  maxCalls: 5,
  defaultMaxTokens: 128
} as const;

test("百炼共享配置迁移保留既有密钥并自动选择默认全局配置", () => {
  assert.equal(resolveBailianApiKey(undefined, " legacy-key "), "legacy-key");
  assert.equal(resolveBailianApiKey(" current-key ", "legacy-key"), "current-key");
  assert.equal(resolveBailianApiKey(undefined, "  "), undefined);
  assert.equal(resolveLinEdaProfile(undefined, true), "bailian-pro");
  assert.equal(resolveLinEdaProfile(undefined, false), "mock");
  assert.equal(resolveLinEdaProfile("bailian-flash", false), "bailian-flash");
  assert.throws(() => resolveLinEdaProfile("unknown", false), /LINEDA_DEFAULT_PROFILE/);
});

test("百炼请求启用思考并序列化图片与内置工具调用", async () => {
  let sentPayload: Record<string, unknown> | undefined;
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      assert.equal(init?.method, "POST");
      assert.equal(init?.headers && new Headers(init.headers).get("authorization"), "Bearer test-key");
      const body = init?.body;
      if (typeof body !== "string") {
        throw new Error("Expected request body string");
      }
      sentPayload = JSON.parse(body) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{
            finish_reason: "tool_calls",
            message: {
              content: "",
              reasoning_content: "reasoning",
              tool_calls: [{
                id: "call_1",
                function: { name: "report_color", arguments: "{\"color\":\"red\"}" }
              }]
            }
          }],
          usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
  });
  const request: ModelRequest = {
    messages: [{
      role: "user",
      content: "识别图片颜色并调用工具",
      parts: [{
        type: "image",
        source: { type: "base64", mediaType: "image/png", data: "aW1hZ2U=" }
      }]
    }],
    tools: [{
      name: "report_color",
      description: "Report the detected color",
      parameters: { type: "object", properties: { color: { type: "string" } } }
    }]
  };

  const response = await provider.complete(request);
  assert.equal(provider.name, "阿里云百炼:deepseek-v4-pro-0813");
  assert.equal(provider.thinkingLevel, "enabled");
  assert.equal(response.reasoningContent, "reasoning");
  assert.deepEqual(response.toolCalls, [{
    id: "call_1",
    name: "report_color",
    rawArguments: "{\"color\":\"red\"}"
  }]);

  assert.ok(sentPayload);
  assert.equal(sentPayload["enable_thinking"], true);
  assert.equal(sentPayload["model"], "deepseek-v4-pro-0813");
  const messages = sentPayload["messages"];
  assert.ok(Array.isArray(messages));
  const userMessage = messages[0];
  assert.ok(isRecord(userMessage));
  const content = userMessage["content"];
  assert.ok(Array.isArray(content));
  const imageBlock = content.find((block) => isRecord(block) && "image_url" in block);
  assert.ok(isRecord(imageBlock));
  const imageUrl = imageBlock["image_url"];
  assert.ok(isRecord(imageUrl));
  assert.equal(imageUrl["url"], "data:image/png;base64,aW1hZ2U=");
  assert.deepEqual(sentPayload["tools"], [{
    type: "function",
    function: {
      name: "report_color",
      description: "Report the detected color",
      parameters: { type: "object", properties: { color: { type: "string" } } }
    }
  }]);
});

test("百炼流式响应保留思考、文本和分片工具调用", async () => {
  const encoder = new TextEncoder();
  const frames = [
    { choices: [{ delta: { reasoning_content: "thinking ", tool_calls: [{
      index: 0,
      id: "call_2",
      function: { name: "report_color", arguments: "{\"color\":" }
    }] } }] },
    { choices: [{ delta: { content: "red", tool_calls: [{
      index: 0,
      function: { arguments: "\"red\"}" }
    }] }, finish_reason: "tool_calls" }] },
    "[DONE]"
  ];
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      const body = init?.body;
      if (typeof body !== "string") {
        throw new Error("Expected request body string");
      }
      const payload = JSON.parse(body) as Record<string, unknown>;
      assert.equal(payload["stream"], true);
      assert.equal(payload["enable_thinking"], true);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const frame of frames) {
              const data = frame === "[DONE]" ? frame : JSON.stringify(frame);
              controller.enqueue(encoder.encode(`data: ${data}\n\n`));
            }
            controller.close();
          }
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    }
  });

  const events = [];
  for await (const event of provider.completeStream({ messages: [{ role: "user", content: "test" }] })) {
    events.push(event);
  }
  assert.deepEqual(events.slice(0, 2), [
    { type: "reasoning_delta", delta: "thinking " },
    { type: "text_delta", delta: "red" }
  ]);
  const done = events.at(-1);
  assert.ok(done?.type === "done");
  assert.equal(done.response.reasoningContent, "thinking ");
  assert.deepEqual(done.response.toolCalls, [{
    id: "call_2",
    name: "report_color",
    rawArguments: "{\"color\":\"red\"}"
  }]);
});
