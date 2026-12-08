import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import type { ModelStreamEvent } from "../../src/contracts/model.ts";
import type { PluginDefinition } from "../../src/contracts/plugin.ts";
import { ModelProviderKey } from "../../src/contracts/services.ts";
import {
  AnthropicMessagesProvider,
  serializeAnthropicRequestBody
} from "../../src/model/anthropic-provider.ts";
import { createAnthropicModelPlugin } from "../../src/plugins/model-anthropic.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { startFromAppConfig, validateAppConfig } from "../../src/bootstrap.ts";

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

describe("AnthropicMessagesProvider 协议适配器与插件", () => {
  it("缺少 API Key 时应拒绝初始化且不泄露环境细节", () => {
    assert.throws(
      () =>
        new AnthropicMessagesProvider({
          apiKey: "   ",
          model: "claude-sonnet-4-20250514",
          apiKeyEnvName: "ANTHROPIC_API_KEY"
        }),
      /ANTHROPIC_API_KEY/
    );
  });

  it("serializeAnthropicRequestBody 提取 system 并合并相邻 tool 结果", () => {
    const body = serializeAnthropicRequestBody([
      { role: "system", content: "系统指令 A" },
      { role: "system", content: "系统指令 B" },
      { role: "user", content: "读取两个文件" },
      {
        role: "assistant",
        content: "好的",
        toolCalls: [
          { id: "tu_1", name: "read_file", rawArguments: '{"path":"a.ts"}' },
          { id: "tu_2", name: "read_file", rawArguments: '{"path":"b.ts"}' }
        ]
      },
      { role: "tool", toolCallId: "tu_1", content: "content-a" },
      { role: "tool", toolCallId: "tu_2", content: "content-b" }
    ]);

    assert.equal(body.system, "系统指令 A\n\n系统指令 B");
    assert.equal(body.messages.length, 3);
    assert.equal(body.messages[0]?.role, "user");
    assert.equal(body.messages[1]?.role, "assistant");
    assert.ok(Array.isArray(body.messages[1]?.content));
    assert.equal(body.messages[2]?.role, "user");
    assert.ok(Array.isArray(body.messages[2]?.content));
    assert.equal(body.messages[2]?.content.length, 2);
  });

  it("complete() 正确发送请求头与解析 text + tool_use 响应", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const provider = new AnthropicMessagesProvider({
      apiKey: "sk-ant-secret-123",
      baseUrl: "https://gateway.example.com/v1",
      model: "claude-sonnet-4-20250514",
      anthropicVersion: "2023-06-01",
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              { type: "text", text: "我来查一下。" },
              {
                type: "tool_use",
                id: "toolu_01",
                name: "calculator",
                input: { expression: "2+3" }
              }
            ],
            usage: { input_tokens: 40, output_tokens: 18 }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const res = await provider.complete({
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "算 2+3" }
      ],
      tools: [
        {
          name: "calculator",
          description: "计算器",
          parameters: { type: "object", properties: { expression: { type: "string" } } }
        }
      ]
    });

    assert.equal(capturedUrl, "https://gateway.example.com/v1/messages");
    assert.equal(capturedHeaders["x-api-key"], "sk-ant-secret-123");
    assert.equal(capturedHeaders["anthropic-version"], "2023-06-01");
    assert.equal(capturedBody["system"], "你是助手");
    assert.equal(res.content, "我来查一下。");
    assert.equal(res.finishReason, "tool_calls");
    assert.equal(res.toolCalls?.length, 1);
    assert.equal(res.toolCalls?.[0]?.name, "calculator");
    assert.equal(res.toolCalls?.[0]?.rawArguments, '{"expression":"2+3"}');
    assert.deepEqual(res.usage, { promptTokens: 40, completionTokens: 18, totalTokens: 58 });
  });

  it("completeStream() 解析 SSE 文本增量、tool_use partial_json 与 usage", async () => {
    const sseChunks = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":22,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"正在"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"读取"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_99","name":"read_file","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"README.md\\"}"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":14}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    ];

    const provider = new AnthropicMessagesProvider({
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-20250514",
      fetchImpl: async () =>
        new Response(makeSseStream(sseChunks), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        })
    });

    const deltas: string[] = [];
    let finalEvent: ModelStreamEvent | undefined;
    for await (const ev of provider.completeStream({
      messages: [{ role: "user", content: "读 README" }]
    })) {
      if (ev.type === "text_delta") {
        deltas.push(ev.delta);
      } else {
        finalEvent = ev;
      }
    }

    assert.deepEqual(deltas, ["正在", "读取"]);
    assert.equal(finalEvent?.type, "done");
    if (finalEvent?.type === "done") {
      assert.equal(finalEvent.response.content, "正在读取");
      assert.equal(finalEvent.response.finishReason, "tool_calls");
      assert.equal(finalEvent.response.toolCalls?.[0]?.id, "toolu_99");
      assert.equal(finalEvent.response.toolCalls?.[0]?.rawArguments, '{"path":"README.md"}');
      assert.deepEqual(finalEvent.response.usage, {
        promptTokens: 22,
        completionTokens: 14,
        totalTokens: 36
      });
    }
  });

  it("HTTP 401/429 报错脱敏不泄露密钥，并执行 maxCalls 限制", async () => {
    const secret = "sk-ant-very-secret-token";
    const provider = new AnthropicMessagesProvider({
      apiKey: secret,
      apiKeyEnvName: "ANTHROPIC_API_KEY",
      model: "claude-sonnet-4-20250514",
      maxCalls: 1,
      fetchImpl: async () => new Response("invalid", { status: 401 })
    });

    await assert.rejects(
      () => provider.complete({ messages: [{ role: "user", content: "hi" }] }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /ANTHROPIC_API_KEY/);
        assert.equal(msg.includes(secret), false);
        return true;
      }
    );

    await assert.rejects(
      () => provider.complete({ messages: [{ role: "user", content: "hi again" }] }),
      /最大调用次数限制/
    );
  });

  it("model-anthropic 插件与 configs/anthropic-tui.json 可正常装配", async () => {
    const prevKey = process.env["ANTHROPIC_API_KEY"];
    process.env["ANTHROPIC_API_KEY"] = "sk-ant-mock-env-key";
    try {
      const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      try {
        await runtime.startAll([
          {
            plugin: createAnthropicModelPlugin() as PluginDefinition<unknown>,
            config: { model: "claude-sonnet-4-20250514" }
          }
        ]);
        const model = runtime.getService(ModelProviderKey);
        assert.equal(model.name, "Anthropic:claude-sonnet-4-20250514");
      } finally {
        await runtime.shutdown();
      }

      const raw = await readFile(resolve(process.cwd(), "configs/anthropic-tui.json"), "utf-8");
      const appConfig = validateAppConfig(JSON.parse(raw));
      const cfgRuntime = await startFromAppConfig(appConfig, {
        includeCli: false,
        silentLogger: true
      });
      try {
        const model = cfgRuntime.getService(ModelProviderKey);
        assert.equal(model.name, "Anthropic:claude-sonnet-5-5");
      } finally {
        await cfgRuntime.shutdown();
      }
    } finally {
      if (prevKey === undefined) {
        delete process.env["ANTHROPIC_API_KEY"];
      } else {
        process.env["ANTHROPIC_API_KEY"] = prevKey;
      }
    }
  });
});
