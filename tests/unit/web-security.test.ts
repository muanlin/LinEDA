import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import {
  generateAuthToken,
  HttpError,
  readJsonBody,
  SseTicketStore,
  validateOriginAndHost,
  verifyBearerToken
} from "../../src/web/security.ts";
import { createWebUiPlugin } from "../../src/plugins/web-ui.ts";

/** 构造仅含 headers 的最小 IncomingMessage 替身 */
function fakeReq(headers: Record<string, string | undefined>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

describe("P16 web-security: Bearer Token 恒定时间校验", () => {
  it("合法 Bearer Token 通过，非法/缺省/长度不等一律拒绝", () => {
    const token = generateAuthToken();
    assert.equal(token.length, 64);
    assert.equal(verifyBearerToken(`Bearer ${token}`, token), true);
    assert.equal(verifyBearerToken(`bearer ${token}`, token), true);
    assert.equal(verifyBearerToken(undefined, token), false);
    assert.equal(verifyBearerToken("", token), false);
    assert.equal(verifyBearerToken(token, token), false); // 缺少 Bearer 前缀
    assert.equal(verifyBearerToken("Bearer wrong", token), false); // 长度不等不抛异常
    assert.equal(verifyBearerToken(`Bearer ${token.slice(0, 63)}x`, token), false); // 等长但内容不同
    assert.equal(verifyBearerToken(`Bearer ${token}extra`, token), false);
  });
});

describe("P16 web-security: Origin/Host 防护", () => {
  const opts = { host: "127.0.0.1", port: 3847, allowRemote: false };

  it("合法回环 Host 与同源 Origin 放行", () => {
    assert.equal(validateOriginAndHost(fakeReq({ host: "127.0.0.1:3847" }), opts).ok, true);
    assert.equal(validateOriginAndHost(fakeReq({ host: "localhost:3847" }), opts).ok, true);
    assert.equal(validateOriginAndHost(fakeReq({ host: "[::1]:3847" }), opts).ok, true);
    assert.equal(
      validateOriginAndHost(
        fakeReq({ host: "127.0.0.1:3847", origin: "http://localhost:3847" }),
        opts
      ).ok,
      true
    );
  });

  it("跨站 Origin 拒绝（防 CSRF）", () => {
    const result = validateOriginAndHost(
      fakeReq({ host: "127.0.0.1:3847", origin: "http://evil.example.com" }),
      opts
    );
    assert.equal(result.ok, false);
    // 端口不匹配的本机来源同样拒绝
    assert.equal(
      validateOriginAndHost(
        fakeReq({ host: "127.0.0.1:3847", origin: "http://127.0.0.1:9999" }),
        opts
      ).ok,
      false
    );
  });

  it("非法 Host 头拒绝（防 DNS Rebinding）", () => {
    assert.equal(validateOriginAndHost(fakeReq({ host: "attacker.com:3847" }), opts).ok, false);
    assert.equal(validateOriginAndHost(fakeReq({}), opts).ok, false);
    assert.equal(validateOriginAndHost(fakeReq({ host: "127.0.0.1.evil.com" }), opts).ok, false);
  });

  it("allowRemote 时允许与 Host 同源的 Origin", () => {
    const remoteOpts = { host: "0.0.0.0", port: 3847, allowRemote: true };
    assert.equal(
      validateOriginAndHost(
        fakeReq({ host: "192.168.1.10:3847", origin: "http://192.168.1.10:3847" }),
        remoteOpts
      ).ok,
      true
    );
    assert.equal(
      validateOriginAndHost(
        fakeReq({ host: "192.168.1.10:3847", origin: "http://evil.example.com" }),
        remoteOpts
      ).ok,
      false
    );
  });
});

describe("P16 web-security: web-ui 配置校验", () => {
  it("allowRemote: false 时绑定 0.0.0.0 直接抛错", () => {
    const plugin = createWebUiPlugin();
    assert.throws(
      () => plugin.validateConfig!({ host: "0.0.0.0" }),
      /非回环|allowRemote/
    );
  });

  it("远程绑定必须提供长度 >= 32 的固定令牌", () => {
    const plugin = createWebUiPlugin();
    assert.throws(
      () => plugin.validateConfig!({ host: "0.0.0.0", allowRemote: true }),
      /authToken|32/
    );
    assert.throws(
      () => plugin.validateConfig!({ host: "0.0.0.0", allowRemote: true, authToken: "short" }),
      /32/
    );
    const ok = plugin.validateConfig!({
      host: "0.0.0.0",
      allowRemote: true,
      authToken: "a".repeat(32)
    });
    assert.equal(ok.allowRemote, true);
  });

  it("端口与数值范围校验", () => {
    const plugin = createWebUiPlugin();
    assert.equal(plugin.validateConfig!({ port: 0 }).port, 0);
    assert.equal(plugin.validateConfig!({}).port, 3847);
    assert.throws(() => plugin.validateConfig!({ port: 80 }), /port/);
    assert.throws(() => plugin.validateConfig!({ port: 70000 }), /port/);
    assert.throws(() => plugin.validateConfig!({ approvalTimeoutMs: 10 }), /approvalTimeoutMs/);
    assert.equal(plugin.validateConfig!({}).approvalTimeoutMs, 120000);
    assert.equal(plugin.validateConfig!({}).maxBodyBytes, 262144);
  });
});

describe("P16 web-security: 一次性 SSE 票据", () => {
  it("票据单次消费，二次使用失败", () => {
    const store = new SseTicketStore();
    const ticket = store.issue();
    assert.equal(store.consume(ticket), true);
    assert.equal(store.consume(ticket), false);
    assert.equal(store.consume("nonexistent"), false);
  });

  it("过期票据自动失效", async () => {
    const store = new SseTicketStore();
    const ticket = store.issue(1);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(store.consume(ticket), false);
    store.clear();
    const ticket2 = store.issue();
    store.clear();
    assert.equal(store.consume(ticket2), false);
  });
});

describe("P16 web-security: JSON Body 限流读取", () => {
  function streamOf(text: string): IncomingMessage {
    return Readable.from([Buffer.from(text, "utf-8")]) as unknown as IncomingMessage;
  }

  it("合法 JSON 与空 Body", async () => {
    assert.deepEqual(await readJsonBody(streamOf('{"a":1}'), 1024), { a: 1 });
    assert.deepEqual(await readJsonBody(streamOf(""), 1024), {});
  });

  it("超出 maxBytes 抛出 413", async () => {
    await assert.rejects(
      readJsonBody(streamOf("x".repeat(2048)), 1024),
      (err: unknown) => err instanceof HttpError && err.statusCode === 413
    );
  });

  it("非法 JSON 抛出 400", async () => {
    await assert.rejects(
      readJsonBody(streamOf("{not-json"), 1024),
      (err: unknown) => err instanceof HttpError && err.statusCode === 400
    );
  });
});