/**
 * LinEDA - P2-2~P2-4 单元测试：DeepSeekProvider HTTP 映射、错误处理与预算控制
 * 通过注入 fetchImpl 实现 100% 离线确定性测试，不消耗真实 API 额度。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { DeepSeekProvider } from "../../src/model/deepseek-provider.ts";
import { sendJsonPost } from "../../src/model/http-transport.ts";

const FAKE_SECRET = "sk-test-secret-do-not-leak";

test("DeepSeekProvider 适配器与异常边界测试", async (t) => {
  await t.test("缺少 API Key 时应拒绝初始化", () => {
    assert.throws(() => new DeepSeekProvider({ apiKey: "   " }), /DEEPSEEK_API_KEY/);
  });

  await t.test("正常 200 响应：正确解析内容、finishReason 与 usage", async () => {
    let capturedAuthHeader = "";
    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      capturedAuthHeader = headers?.["Authorization"] ?? "";
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "你好，这是测试响应" },
              finish_reason: "stop"
            }
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 8,
            total_tokens: 18
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const provider = new DeepSeekProvider({ apiKey: FAKE_SECRET, fetchImpl: mockFetch });
    const res = await provider.complete({
      messages: [{ role: "user", content: "hi" }]
    });

    assert.equal(capturedAuthHeader, `Bearer ${FAKE_SECRET}`);
    assert.equal(res.content, "你好，这是测试响应");
    assert.equal(res.finishReason, "stop");
    assert.deepEqual(res.usage, { promptTokens: 10, completionTokens: 8, totalTokens: 18 });
  });

  await t.test("HTTP 401/429/5xx 报错且绝不泄露密钥", async () => {
    for (const [status, expectedPattern] of [
      [401, /认证失败.*401/],
      [429, /频率超限.*429/],
      [503, /服务端异常.*503/]
    ] as const) {
      const provider = new DeepSeekProvider({
        apiKey: FAKE_SECRET,
        fetchImpl: async () => new Response("unauthorized", { status })
      });

      await assert.rejects(
        () => provider.complete({ messages: [{ role: "user", content: "hi" }] }),
        (err: Error) => {
          assert.match(err.message, expectedPattern);
          assert.equal(err.message.includes(FAKE_SECRET), false);
          return true;
        }
      );
    }
  });

  await t.test("网络异常、超时与调用次数预算限制", async () => {
    // 1. 网络中断
    const netFailProvider = new DeepSeekProvider({
      apiKey: FAKE_SECRET,
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      }
    });
    await assert.rejects(
      () => netFailProvider.complete({ messages: [{ role: "user", content: "hi" }] }),
      /网络请求失败/
    );

    // 2. 超时保护
    const timeoutProvider = new DeepSeekProvider({
      apiKey: FAKE_SECRET,
      timeoutMs: 20,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        })
    });
    await assert.rejects(
      () => timeoutProvider.complete({ messages: [{ role: "user", content: "hi" }] }),
      /超时/
    );

    // 3. 调用次数限制
    const budgetProvider = new DeepSeekProvider({
      apiKey: FAKE_SECRET,
      maxCalls: 1,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
          { status: 200 }
        )
    });
    await budgetProvider.complete({ messages: [{ role: "user", content: "1" }] });
    await assert.rejects(
      () => budgetProvider.complete({ messages: [{ role: "user", content: "2" }] }),
      /最大调用次数限制/
    );
  });

  await t.test("响应结构损坏时抛出受控错误", async () => {
    const badJsonProvider = new DeepSeekProvider({
      apiKey: FAKE_SECRET,
      fetchImpl: async () => new Response("not-json", { status: 200 })
    });
    await assert.rejects(
      () => badJsonProvider.complete({ messages: [{ role: "user", content: "hi" }] }),
      /不是合法的 JSON/
    );
  });

  await t.test("sendJsonPost 支持 429/503 有限重试与 Retry-After，且 401 绝不重试", async () => {
    // 1. 429 + 503 后第 3 次成功
    let retryCalls = 0;
    const { response } = await sendJsonPost({
      url: "https://example.test/v1/chat/completions",
      headers: {},
      payload: {},
      timeoutMs: 5_000,
      providerLabel: "MockProvider",
      apiKeyEnvName: "MOCK_API_KEY",
      maxRetries: 2,
      baseRetryDelayMs: 5,
      maxRetryDelayMs: 20,
      fetchImpl: async () => {
        retryCalls += 1;
        if (retryCalls === 1) {
          return new Response("rate limit", { status: 429, headers: { "retry-after": "0" } });
        }
        if (retryCalls === 2) {
          return new Response("unavailable", { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    });
    assert.equal(retryCalls, 3);
    assert.equal(response.status, 200);

    // 2. 401 绝不重试
    let authCalls = 0;
    await assert.rejects(
      () =>
        sendJsonPost({
          url: "https://example.test/v1/chat/completions",
          headers: {},
          payload: {},
          timeoutMs: 5_000,
          providerLabel: "MockProvider",
          apiKeyEnvName: "MOCK_API_KEY",
          maxRetries: 3,
          baseRetryDelayMs: 5,
          fetchImpl: async () => {
            authCalls += 1;
            return new Response("unauthorized", { status: 401 });
          }
        }),
      /认证失败 \(HTTP 401\)/
    );
    assert.equal(authCalls, 1);

    // 3. 退避等待期间收到取消信号立即中止
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () =>
        sendJsonPost({
          url: "https://example.test/v1/chat/completions",
          headers: {},
          payload: {},
          timeoutMs: 5_000,
          signal: ac.signal,
          providerLabel: "MockProvider",
          apiKeyEnvName: "MOCK_API_KEY",
          maxRetries: 2,
          baseRetryDelayMs: 2_000,
          fetchImpl: async () => new Response("rate limit", { status: 429 })
        }),
      /已被用户取消/
    );
  });
});
