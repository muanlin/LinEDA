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
  contextWindow: 1_000_000,
  maxOutputTokens: 384_000,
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
  assert.equal(provider.contextWindow, 1_000_000);
  assert.equal(provider.maxOutputTokens, 384_000);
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

test("百炼非流式续轮只回传带工具调用的 assistant reasoning_content", async () => {
  let sentPayload: Record<string, unknown> | undefined;
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      const body = init?.body;
      if (typeof body !== "string") {
        throw new Error("Expected request body string");
      }
      sentPayload = JSON.parse(body) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{
            finish_reason: "stop",
            message: { content: "done" }
          }]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
  });

  await provider.complete({
    messages: [
      {
        role: "assistant",
        content: "",
        reasoningContent: "R1",
        toolCalls: [{ id: "call_history", name: "report_color", rawArguments: "{}" }]
      },
      { role: "tool", content: "ok", toolCallId: "call_history", toolName: "report_color" },
      { role: "assistant", content: "普通回复", reasoningContent: "不应回传" }
    ]
  });

  assert.ok(sentPayload);
  const messages = sentPayload["messages"];
  assert.ok(Array.isArray(messages));
  const toolAssistant = messages[0];
  assert.ok(isRecord(toolAssistant));
  assert.equal(toolAssistant["reasoning_content"], "R1");
  const plainAssistant = messages[2];
  assert.ok(isRecord(plainAssistant));
  assert.equal("reasoning_content" in plainAssistant, false);
});

test("百炼流式响应保留思考、文本和分片工具调用", async () => {
  const encoder = new TextEncoder();
  const frames = [
    { choices: [{ delta: { reasoning_content: "thinking ", tool_calls: [{
      index: 0,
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
      const messages = payload["messages"];
      assert.ok(Array.isArray(messages));
      assert.equal((messages[0] as Record<string, unknown>)["reasoning_content"], "R1");
      assert.equal("reasoning_content" in (messages[2] as Record<string, unknown>), false);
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
  for await (const event of provider.completeStream({
    messages: [
      {
        role: "assistant",
        content: "",
        reasoningContent: "R1",
        toolCalls: [{ id: "call_history", name: "report_color", rawArguments: "{}" }]
      },
      { role: "tool", content: "ok", toolCallId: "call_history", toolName: "report_color" },
      { role: "assistant", content: "普通回复", reasoningContent: "不应回传" }
    ]
  })) {
    events.push(event);
  }
  assert.deepEqual(events.slice(0, 2), [
    { type: "reasoning_delta", delta: "thinking " },
    { type: "text_delta", delta: "red" }
  ]);
  const done = events.at(-1);
  assert.ok(done?.type === "done");
  assert.equal(done.response.reasoningContent, "thinking ");
  assert.equal(done.response.toolCalls?.[0]?.name, "report_color");
  assert.equal(done.response.toolCalls?.[0]?.rawArguments, "{\"color\":\"red\"}");
  assert.match(done.response.toolCalls?.[0]?.id ?? "", /^bailian_/);
});

test("百炼为缺失或重复响应 ID 补齐唯一 ID，并安全修复完整旧历史", async () => {
  let sentMessages: unknown;
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      const body = init?.body;
      if (typeof body !== "string") throw new Error("Expected request body string");
      sentMessages = (JSON.parse(body) as Record<string, unknown>)["messages"];
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            content: "",
            tool_calls: [
              { function: { name: "first", arguments: "{}" } },
              { id: "dup", function: { name: "second", arguments: "{}" } },
              { id: "dup", function: { name: "third", arguments: "{}" } }
            ]
          }
        }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
  });
  const response = await provider.complete({
    messages: [
      { role: "assistant", content: "", toolCalls: [
        { id: "", name: "first", rawArguments: "{}" },
        { id: "", name: "second", rawArguments: "{}" }
      ] },
      { role: "tool", content: "ok", toolCallId: "", toolName: "first" },
      { role: "tool", content: "ok", toolCallId: "", toolName: "second" }
    ]
  });
  const history = sentMessages as Array<Record<string, unknown>>;
  const assistant = history[0]!;
  const priorCalls = assistant["tool_calls"] as Array<Record<string, unknown>>;
  const firstId = priorCalls[0]!["id"];
  const secondId = priorCalls[1]!["id"];
  assert.equal(typeof firstId, "string");
  assert.equal(typeof secondId, "string");
  assert.notEqual(firstId, secondId);
  assert.equal((history[1] as Record<string, unknown>)["tool_call_id"], firstId);
  assert.equal((history[2] as Record<string, unknown>)["tool_call_id"], secondId);

  await provider.complete({
    messages: [
      { role: "assistant", content: "", toolCalls: [
        { id: "", name: "first", rawArguments: "{}" },
        { id: "", name: "second", rawArguments: "{}" }
      ] },
      { role: "tool", content: "ok", toolCallId: "", toolName: "first" },
      { role: "tool", content: "ok", toolCallId: "", toolName: "second" }
    ]
  });
  const retriedHistory = sentMessages as Array<Record<string, unknown>>;
  const retriedCalls = retriedHistory[0]!["tool_calls"] as Array<Record<string, unknown>>;
  assert.deepEqual(retriedCalls.map((call) => call["id"]), [firstId, secondId]);

  const calls = response.toolCalls;
  assert.ok(calls);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.id.length > 0));
  assert.equal(new Set(calls.map((call) => call.id)).size, 3);
  assert.equal(calls[1]!.id, "dup", "保留首个可用 ID");
});

test("百炼拒绝无法按顺序证明对应关系的旧工具调用历史", async () => {
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async () => new Response("{}", { status: 200 })
  });
  await assert.rejects(provider.complete({
    messages: [
      { role: "assistant", content: "", toolCalls: [
        { id: "", name: "expected", rawArguments: "{}" }
      ] },
      { role: "tool", content: "wrong", toolCallId: "", toolName: "other" }
    ]
  }), /工具结果名称与对应 tool_call 不一致/);
});
