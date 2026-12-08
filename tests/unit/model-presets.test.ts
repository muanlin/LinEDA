import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import type { ModelStreamEvent } from "../../src/contracts/model.ts";
import type { PluginDefinition } from "../../src/contracts/plugin.ts";
import { ModelProviderKey } from "../../src/contracts/services.ts";
import { DeepSeekProvider } from "../../src/model/deepseek-provider.ts";
import { GlmProvider } from "../../src/model/glm-provider.ts";
import { XfyunProvider } from "../../src/model/xfyun-provider.ts";
import {
  createDeepSeekModelPlugin,
  createGlmModelPlugin,
  createXfyunModelPlugin
} from "../../src/plugins/model-presets.ts";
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

describe("DeepSeek / GLM / 讯飞星辰官方模型适配器与预设插件", () => {
  it("DeepSeekProvider 支持 deepseek-reasoner 推理内容解析且不透传 temperature", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const reasoner = new DeepSeekProvider({
      apiKey: "sk-ds-test",
      model: "deepseek-reasoner",
      temperature: 0.7,
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  reasoning_content: "先推导一步",
                  content: "最终答案"
                },
                finish_reason: "stop"
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const res = await reasoner.complete({ messages: [{ role: "user", content: "1+1?" }] });
    assert.equal(capturedUrl, "https://api.deepseek.com/chat/completions");
    assert.equal("temperature" in capturedBody, false);
    assert.equal(res.reasoningContent, "先推导一步");
    assert.equal(res.content, "最终答案");

    // 流式模式下同步累积 delta.reasoning_content 与 delta.content
    const sse = [
      'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n"
    ];
    const streamProvider = new DeepSeekProvider({
      apiKey: "sk-ds-test",
      model: "deepseek-reasoner",
      fetchImpl: async () =>
        new Response(makeSseStream(sse), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        })
    });
    let finalEvent: ModelStreamEvent | undefined;
    for await (const ev of streamProvider.completeStream({
      messages: [{ role: "user", content: "test" }]
    })) {
      finalEvent = ev;
    }
    assert.equal(finalEvent?.type, "done");
    if (finalEvent?.type === "done") {
      assert.equal(finalEvent.response.reasoningContent, "思考中");
      assert.equal(finalEvent.response.content, "答案");
    }
  });

  it("GlmProvider 默认对接智谱 v4 接口并正确注入 thinking 与 temperature", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const glm = new GlmProvider({
      apiKey: "zhipu-test-key",
      model: "glm-4.5",
      thinking: "enabled",
      temperature: 0.6,
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  reasoning_content: "GLM思考链",
                  content: "GLM回答"
                },
                finish_reason: "stop"
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const res = await glm.complete({ messages: [{ role: "user", content: "hello" }] });
    assert.equal(capturedUrl, "https://open.bigmodel.cn/api/paas/v4/chat/completions");
    assert.equal(capturedBody["model"], "glm-4.5");
    assert.deepEqual(capturedBody["thinking"], { type: "enabled" });
    assert.equal(capturedBody["temperature"], 0.6);
    assert.equal(res.reasoningContent, "GLM思考链");
    assert.equal(res.content, "GLM回答");
  });

  it("XfyunProvider 默认对接讯飞星辰 v2 接口与 spark-x2.6-4b", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const xfyun = new XfyunProvider({
      apiKey: "xfyun-test-key",
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "讯飞星辰回答" }, finish_reason: "stop" }]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const res = await xfyun.complete({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(capturedUrl, "https://maas-api.cn-huabei-1.xf-yun.com/v2/chat/completions");
    assert.equal(capturedBody["model"], "spark-x2.6-4b");
    assert.equal(res.content, "讯飞星辰回答");
  });

  it("model-deepseek / model-glm / model-xfyun 插件及配置装配正常工作", async () => {
    const saved = {
      DEEPSEEK_API_KEY: process.env["DEEPSEEK_API_KEY"],
      ZHIPU_API_KEY: process.env["ZHIPU_API_KEY"],
      GLM_API_KEY: process.env["GLM_API_KEY"],
      XFYUN_API_KEY: process.env["XFYUN_API_KEY"]
    };

    delete process.env["ZHIPU_API_KEY"];
    process.env["DEEPSEEK_API_KEY"] = "ds-mock-key";
    process.env["GLM_API_KEY"] = "glm-fallback-key";
    process.env["XFYUN_API_KEY"] = "xf-mock-key";

    try {
      const cases = [
        { plugin: createDeepSeekModelPlugin(), config: { model: "deepseek-reasoner" }, expected: "DeepSeek:deepseek-reasoner" },
        { plugin: createGlmModelPlugin(), config: { model: "glm-4.6", thinking: "enabled" }, expected: "GLM:glm-4.6" },
        { plugin: createXfyunModelPlugin(), config: undefined, expected: "XfyunSpark:spark-x2.6-4b" }
      ];

      for (const item of cases) {
        const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
        try {
          await runtime.startAll([
            { plugin: item.plugin as PluginDefinition<unknown>, config: item.config }
          ]);
          assert.equal(runtime.getService(ModelProviderKey).name, item.expected);
        } finally {
          await runtime.shutdown();
        }
      }

      for (const [cfgPath, expectedName] of [
        ["configs/deepseek-tui.json", "DeepSeek:deepseek-flash"],
        ["configs/glm-tui.json", "GLM:glm-5.4"]
      ] as const) {
        const raw = await readFile(resolve(process.cwd(), cfgPath), "utf-8");
        const cfg = validateAppConfig(JSON.parse(raw));
        const rt = await startFromAppConfig(cfg, { includeCli: false, silentLogger: true });
        try {
          assert.equal(rt.getService(ModelProviderKey).name, expectedName);
        } finally {
          await rt.shutdown();
        }
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it("DeepSeek V4.1 Flash (deepseek-flash) 对齐官方 API：支持 thinking/reasoning_effort 与工具调用 reasoning_content 回传", async () => {
    let capturedBody: Record<string, unknown> = {};
    const flash = new DeepSeekProvider({
      apiKey: "ds-flash-key",
      model: "deepseek-flash",
      thinking: "low",
      temperature: 0.7,
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  reasoning_content: "先检查引脚",
                  content: "已完成"
                },
                finish_reason: "stop"
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const res = await flash.complete({
      messages: [
        { role: "user", content: "检查芯片" },
        {
          role: "assistant",
          content: "",
          reasoningContent: "思考如何查询器件",
          toolCalls: [{ id: "tc-1", name: "eda_lib_resolve", rawArguments: '{"lcsc":"C6186"}' }]
        },
        { role: "tool", toolCallId: "tc-1", content: '{"ok":true}' }
      ]
    });

    assert.equal(res.content, "已完成");
    assert.equal(res.reasoningContent, "先检查引脚");
    assert.equal(capturedBody["model"], "deepseek-flash");
    assert.equal(capturedBody["temperature"], undefined, "思考模式下不应透传 temperature");
    assert.deepEqual(capturedBody["thinking"], { type: "enabled" });
    assert.equal(capturedBody["reasoning_effort"], "low");
    assert.equal(capturedBody["max_tokens"], 32768);
    const wireMessages = capturedBody["messages"] as Array<Record<string, unknown>>;
    assert.equal(
      wireMessages[1]?.["reasoning_content"],
      "思考如何查询器件",
      "带 tool_calls 的 assistant 消息必须回传 reasoning_content"
    );
  });
});
