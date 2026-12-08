/**
 * LinEDA - v1.4.0 多模态消息、用户文件附件、富产物协议与 Web UI 插件扩展点测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentRunnerKey,
  ModelProviderKey,
  PLUGIN_API_VERSION,
  PolicyServiceKey,
  SessionServiceKey,
  ToolRegistryKey,
  WebServerServiceKey,
  definePlugin,
  defineRichTool,
  type ContentPart,
  type PluginDefinition
} from "../../src/sdk.ts";
import {
  materializeAttachments,
  validateContentParts
} from "../../src/context/attachments.ts";
import { estimateMessageTokens } from "../../src/context/compaction.ts";
import { serializeAnthropicRequestBody } from "../../src/model/anthropic-provider.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { serializeOpenAIMessages } from "../../src/model/openai-compatible-provider.ts";
import { JsonlSessionStore } from "../../src/storage/jsonl-store.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createWebUiPlugin } from "../../src/plugins/web-ui.ts";

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("v1.4.0 多模态消息、文件附件、富产物与 Web UI 扩展点", async (t) => {
  await t.test("1. OpenAI 兼容与 Anthropic Provider 正确序列化图像、PDF、文本文件与工具视觉回填", () => {
    const parts: ContentPart[] = [
      { type: "text", text: "请检查这张原理图与网表" },
      {
        type: "image",
        source: { type: "base64", mediaType: "image/png", data: TINY_PNG_BASE64 },
        alt: "schematic.png",
        detail: "high"
      },
      {
        type: "file",
        filename: "board.eprj3",
        mimeType: "application/json",
        source: { type: "text", text: '{"nets":["VCC","GND"]}' }
      },
      {
        type: "file",
        filename: "datasheet.pdf",
        mimeType: "application/pdf",
        source: { type: "base64", data: "JVBERi0xLjQ=" }
      }
    ];

    const history = [
      { role: "user" as const, content: "请检查这张原理图与网表", parts },
      {
        role: "assistant" as const,
        content: "",
        toolCalls: [{ id: "tc-1", name: "render_sch", rawArguments: "{}" }]
      },
      {
        role: "tool" as const,
        toolCallId: "tc-1",
        content: "已导出原理图截图",
        parts: [
          {
            type: "image" as const,
            source: { type: "base64" as const, mediaType: "image/png" as const, data: TINY_PNG_BASE64 }
          }
        ]
      }
    ];

    // OpenAI 兼容序列化：user 含 text + image_url + file，tool 图片拆出紧随 user 视觉消息
    const openaiMsgs = serializeOpenAIMessages(history);
    assert.equal(openaiMsgs.length, 4);
    const uBlocks = openaiMsgs[0]!["content"] as Array<Record<string, unknown>>;
    assert.equal(uBlocks[0]!["type"], "text");
    assert.equal(uBlocks[1]!["type"], "image_url");
    assert.equal(uBlocks[2]!["type"], "text");
    assert.match(String(uBlocks[2]!["text"]), /board\.eprj3/);
    assert.equal(uBlocks[3]!["type"], "file");
    assert.equal(openaiMsgs[2]!["role"], "tool");
    assert.equal(openaiMsgs[3]!["role"], "user");
    const toolVisualBlocks = openaiMsgs[3]!["content"] as Array<Record<string, unknown>>;
    assert.ok(toolVisualBlocks.some((b) => b["type"] === "image_url"));

    // Anthropic 序列化：原生支持 image、PDF document 及 tool_result 内嵌 image block
    const anthropicBody = serializeAnthropicRequestBody(history);
    assert.equal(anthropicBody.messages.length, 3);
    const aUserBlocks = anthropicBody.messages[0]!.content as Array<Record<string, unknown>>;
    assert.ok(aUserBlocks.some((b) => b["type"] === "image"));
    assert.ok(aUserBlocks.some((b) => b["type"] === "document" && b["title"] === "datasheet.pdf"));
    const aToolMsgBlocks = anthropicBody.messages[2]!.content as Array<Record<string, unknown>>;
    const toolResultBlock = aToolMsgBlocks[0]!;
    assert.equal(toolResultBlock["type"], "tool_result");
    const nested = toolResultBlock["content"] as Array<Record<string, unknown>>;
    assert.ok(nested.some((b) => b["type"] === "image"));
  });

  await t.test("2. 附件安全校验、工作区路径物化、JSONL 持久化恢复与视觉 Token 估算", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-mm-attach-"));
    try {
      await writeFile(join(dir, "sch.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
      await writeFile(join(dir, "project.eprj3"), '{"title":"PowerBoard"}', "utf-8");
      await writeFile(join(dir, ".env"), "SECRET=1", "utf-8");

      // 合法工作区文件物化：.png -> image(base64)，.eprj3 -> file(text)
      const materialized = await materializeAttachments(dir, [
        { type: "file", filename: "sch.png", mimeType: "application/octet-stream", source: { type: "path", path: "sch.png" } },
        { type: "file", filename: "project.eprj3", mimeType: "application/octet-stream", source: { type: "path", path: "project.eprj3" } }
      ]);
      assert.equal(materialized[0]?.type, "image");
      assert.equal(materialized[1]?.type, "file");
      if (materialized[1]?.type === "file" && materialized[1].source.type === "text") {
        assert.match(materialized[1].source.text, /PowerBoard/);
      }

      // 路径越界与敏感文件拦截
      await assert.rejects(
        () =>
          materializeAttachments(dir, [
            { type: "file", filename: "env", mimeType: "text/plain", source: { type: "path", path: ".env" } }
          ]),
        /敏感路径/
      );
      await assert.rejects(
        () =>
          materializeAttachments(dir, [
            { type: "file", filename: "esc", mimeType: "text/plain", source: { type: "path", path: "../outside.txt" } }
          ]),
        /超出允许的工作目录/
      );

      // 非法 MIME 与数量超限校验
      assert.throws(
        () =>
          validateContentParts([
            { type: "image", source: { type: "base64", mediaType: "image/bmp", data: "AA==" } }
          ]),
        /mediaType 不受支持/
      );

      // Token 估算包含图像权重（>= 1000）
      const tokens = estimateMessageTokens({
        role: "user",
        content: "看图",
        parts: materialized
      });
      assert.ok(tokens >= 1000, `期望多模态图像消息估算 >= 1000 tokens，实际为 ${tokens}`);

      // JSONL 持久化与恢复保留 parts
      const store = new JsonlSessionStore(dir, "mm-sess");
      await store.appendMessage({ role: "user", content: "看图", parts: materialized });
      const recovered = await store.recover();
      assert.equal(recovered.messages.length, 1);
      assert.equal(recovered.messages[0]?.parts?.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("3. 富产物 ToolRichOutput 不被文本截断、触发 agent:artifact:created 并回填视觉多模态闭环", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-rich-art-"));
    try {
      await writeFile(join(dir, "spec.json"), '{"voltage":"3.3V"}', "utf-8");

      const hugeSvg = `<svg xmlns="http://www.w3.org/2000/svg">${"A".repeat(300)}</svg>`;
      const provider = new MockModelProvider([
        {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [{ id: "call-art-1", name: "export_schematic", rawArguments: "{}" }]
        },
        {
          content: "视觉自检完成，连线正确。",
          finishReason: "stop"
        }
      ]);

      const emittedArtifacts: Array<{ callId: string; toolName: string; count: number; svgLen: number }> = [];
      const runtime = new PluginRuntime(silentLogger);
      await runtime.startAll([
        {
          plugin: definePlugin({
            id: "test-model",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            provides: [ModelProviderKey],
            activate(ctx) {
              ctx.provide(ModelProviderKey, provider);
            }
          })
        },
        {
          plugin: definePlugin({
            id: "test-policy",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            provides: [PolicyServiceKey],
            activate(ctx) {
              ctx.provide(PolicyServiceKey, {
                async evaluate() {
                  return { decision: "allow" };
                }
              });
            }
          })
        },
        // 刻意将文本截断上限设为 80 字符，验证 artifacts 不受文本截断破坏
        { plugin: createToolsPlugin() as PluginDefinition<unknown>, config: { maxOutputChars: 80 } },
        {
          plugin: definePlugin({
            id: "test-rich-tool",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            requires: [ToolRegistryKey],
            activate(ctx) {
              ctx.on("agent:artifact:created", (ev) => {
                emittedArtifacts.push({
                  callId: ev.callId,
                  toolName: ev.toolName,
                  count: ev.artifacts.length,
                  svgLen: ev.artifacts[0]?.content?.length ?? 0
                });
              });
              ctx.onDispose(
                ctx.get(ToolRegistryKey).register(
                  defineRichTool({
                    name: "export_schematic",
                    description: "导出原理图 SVG 与自检 PNG",
                    parameters: { type: "object", properties: {} },
                    async execute() {
                      return {
                        output: "X".repeat(200),
                        artifacts: [
                          {
                            id: "sch-svg-1",
                            kind: "svg",
                            title: "电源原理图",
                            mimeType: "image/svg+xml",
                            content: hugeSvg
                          }
                        ],
                        contentParts: [
                          {
                            type: "image",
                            source: { type: "base64", mediaType: "image/png", data: TINY_PNG_BASE64 },
                            alt: "preview.png"
                          }
                        ]
                      };
                    }
                  })
                )
              );
            }
          })
        },
        { plugin: createMemorySessionPlugin() as PluginDefinition<unknown>, config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() as PluginDefinition<unknown>, config: {} },
        { plugin: createAgentLoopPlugin() as PluginDefinition<unknown>, config: { rootDir: dir } }
      ]);

      try {
        const runner = runtime.getService(AgentRunnerKey);
        const session = runtime.getService(SessionServiceKey);

        // 用户仅传工作区文件附件（允许空文本）
        const res = await runner.runTurn("", undefined, {
          attachments: [
            {
              type: "file",
              filename: "spec.json",
              mimeType: "application/json",
              source: { type: "path", path: "spec.json" }
            }
          ]
        });
        assert.equal(res.status, "completed");
        assert.equal(res.reply, "视觉自检完成，连线正确。");

        // 1. 验证 agent:artifact:created 收到完整未截断的 SVG（> 300 字符）
        assert.equal(emittedArtifacts.length, 1);
        assert.equal(emittedArtifacts[0]?.svgLen, hugeSvg.length);

        // 2. 验证第二次模型调用收到了用户文件附件和工具返回的图片 parts
        const secondMsgs = provider.recordedRequests[1]?.messages ?? [];
        const userMsg = secondMsgs.find((m) => m.role === "user");
        assert.equal(userMsg?.parts?.[0]?.type, "file");
        const toolMsg = session.getHistory().find((m) => m.role === "tool");
        assert.match(toolMsg?.content ?? "", /输出已截断/);
        assert.equal(toolMsg?.parts?.[0]?.type, "image");
      } finally {
        await runtime.shutdown();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("4. WebServerService 扩展点（registerRoute / registerPanel）鉴权与 POST /api/chat/turn 附件支持", async () => {
    const provider = new MockModelProvider(["已收到你的文件附件。"]);
    const runtime = new PluginRuntime(silentLogger);
    await runtime.startAll([
      {
        plugin: definePlugin({
          id: "test-model",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [ModelProviderKey],
          activate(ctx) {
            ctx.provide(ModelProviderKey, provider);
          }
        })
      },
      {
        plugin: definePlugin({
          id: "test-policy",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [PolicyServiceKey],
          activate(ctx) {
            ctx.provide(PolicyServiceKey, {
              async evaluate() {
                return { decision: "deny", reason: "no-tools" };
              }
            });
          }
        })
      },
      { plugin: createToolsPlugin() as PluginDefinition<unknown>, config: {} },
      { plugin: createMemorySessionPlugin() as PluginDefinition<unknown>, config: { systemPrompt: "" } },
      { plugin: createBasicContextPlugin() as PluginDefinition<unknown>, config: {} },
      { plugin: createAgentLoopPlugin() as PluginDefinition<unknown>, config: {} },
      { plugin: createWebUiPlugin() as PluginDefinition<unknown>, config: { port: 0 } }
    ]);

    try {
      const webSvc = runtime.getService(WebServerServiceKey);
      const { url } = webSvc.getInfo();
      const token = webSvc.getAuthToken();
      const base = url.replace(/\/$/, "");

      const disposeRoute = webSvc.registerRoute!({
        pluginId: "eda-demo",
        method: "GET",
        subpath: "bom",
        handler: () => ({ body: { items: [{ ref: "R1", value: "10k" }] } })
      });
      const disposePanel = webSvc.registerPanel!({
        id: "eda-bom-panel",
        pluginId: "eda-demo",
        title: "BOM 清单",
        artifactKinds: ["table", "svg"],
        apiPath: "/api/plugins/eda-demo/bom"
      });

      // 未携带令牌访问插件扩展路由必须 401
      const unauthRes = await fetch(`${base}/api/plugins/eda-demo/bom`);
      assert.equal(unauthRes.status, 401);

      // 携带 Bearer Token 访问扩展路由与面板列表成功
      const authHeaders = { Authorization: `Bearer ${token}` };
      const bomRes = await fetch(`${base}/api/plugins/eda-demo/bom`, { headers: authHeaders });
      assert.equal(bomRes.status, 200);
      const bomJson = (await bomRes.json()) as { items: Array<{ ref: string }> };
      assert.equal(bomJson.items[0]?.ref, "R1");

      const panelsRes = await fetch(`${base}/api/panels`, { headers: authHeaders });
      assert.equal(panelsRes.status, 200);
      const panelsJson = (await panelsRes.json()) as { panels: Array<{ id: string }> };
      assert.ok(panelsJson.panels.some((p) => p.id === "eda-bom-panel"));

      // POST /api/chat/turn 支持仅传附件（非法 MIME 返回 400，合法返回 202）
      const badAttachRes = await fetch(`${base}/api/chat/turn`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          input: "",
          attachments: [{ type: "image", source: { type: "base64", mediaType: "image/tiff", data: "AA==" } }]
        })
      });
      assert.equal(badAttachRes.status, 400);

      const goodAttachRes = await fetch(`${base}/api/chat/turn`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          input: "",
          attachments: [
            {
              type: "file",
              filename: "netlist.txt",
              mimeType: "text/plain",
              source: { type: "text", text: "NET VCC U1.1 R1.1" }
            }
          ]
        })
      });
      assert.equal(goodAttachRes.status, 202);

      // 释放 Disposer 后扩展路由与面板立即注销
      disposeRoute();
      disposePanel();
      const afterDispose = await fetch(`${base}/api/plugins/eda-demo/bom`, { headers: authHeaders });
      assert.equal(afterDispose.status, 404);
      assert.equal(webSvc.listPanels!().length, 0);
    } finally {
      await runtime.shutdown();
    }
  });
});
