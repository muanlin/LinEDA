/**
 * LinEDA - P6-4 单元测试：上下文预算裁剪、工具输出截断与调用/结果组原子保留
 */

import test from "node:test";
import assert from "node:assert/strict";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { ContextBuilderKey } from "../../src/contracts/services.ts";
import type { ChatMessage } from "../../src/contracts/model.ts";

test("P6-4 上下文裁剪与工具输出截断测试", async (t) => {
  await t.test("截断超长工具输出时不修改原始历史，且不切断工具调用/结果对", async () => {
    const runtime = await startFromAppConfig(
      {
        plugins: [
          {
            id: "context-basic",
            config: { maxMessages: 4, maxToolOutputChars: 10 }
          }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    const builder = runtime.getService(ContextBuilderKey);

    const rawHistory: ChatMessage[] = [
      { role: "system", content: "系统约束" },
      { role: "user", content: "第一轮旧提问" },
      { role: "assistant", content: "第一轮旧回答" },
      { role: "user", content: "第二轮提问" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-1", name: "calculator", rawArguments: "{}" }]
      },
      { role: "tool", toolCallId: "tc-1", content: "0123456789_EXTRA_LONG" },
      { role: "assistant", content: "最终回答" }
    ];

    const view = builder.buildMessages(rawHistory);

    // 1. 系统消息始终保留
    assert.equal(view[0]?.role, "system");
    assert.equal(view[0]?.content, "系统约束");

    // 2. 因为 maxMessages=4，system(1) + 预算3，最后两组为 [assistant(tc-1), tool(tc-1)] + [assistant(最终回答)] = 3 条，
    //    不会在 assistant(tc-1) 和 tool(tc-1) 之间切断！
    assert.equal(view.length, 4);
    assert.equal(view[1]?.role, "assistant");
    assert.equal(view[1]?.toolCalls?.[0]?.id, "tc-1");
    assert.equal(view[2]?.role, "tool");
    assert.match(view[2]?.content ?? "", /已截断/);
    assert.equal(view[3]?.content, "最终回答");

    // 3. 原始历史中的 tool 内容未被破坏
    assert.equal(rawHistory[5]?.content, "0123456789_EXTRA_LONG");

    await runtime.shutdown();
  });

  await t.test("maxTotalChars 预算生效且至少保留最新一组对话", async () => {
    const rt = await startFromAppConfig(
      {
        plugins: [
          {
            id: "context-basic",
            config: { maxMessages: 20, maxToolOutputChars: 1000, maxTotalChars: 50 }
          }
        ]
      },
      { includeCli: false, silentLogger: true }
    );
    const builder = rt.getService(ContextBuilderKey);
    const view = builder.buildMessages([
      { role: "system", content: "sys" },
      { role: "user", content: "旧问题".padEnd(30, "a") },
      { role: "assistant", content: "旧回答".padEnd(30, "b") },
      { role: "user", content: "最新问题".padEnd(30, "c") }
    ]);

    assert.equal(view.length, 2);
    assert.equal(view[0]?.role, "system");
    assert.match(view[1]?.content ?? "", /^最新问题/);

    await rt.shutdown();
  });
});
