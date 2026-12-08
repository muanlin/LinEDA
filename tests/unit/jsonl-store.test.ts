/**
 * LinEDA - P6-1 & P6-2 单元测试：JSONL 持久化、尾部半行、未知版本与未完成工具调用恢复
 */

import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JsonlSessionStore,
  SESSION_FORMAT_VERSION,
  findLatestSessionId
} from "../../src/storage/jsonl-store.ts";
import { startFromAppConfig, type AppConfig } from "../../src/bootstrap.ts";
import { AgentRunnerKey, SessionServiceKey } from "../../src/contracts/services.ts";

test("P6 JSONL 会话持久化与恢复测试", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lineda-p6-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  await t.test("1. 保存 -> 重启 -> 恢复后逻辑历史一致", async () => {
    const s1 = new JsonlSessionStore(dir, "s-normal");
    await s1.appendMessage({ role: "user", content: "你好" });
    await s1.appendMessage({ role: "assistant", content: "你好！有什么可以帮你？" });
    await s1.flush();

    const s2 = new JsonlSessionStore(dir, "s-normal");
    const report = await s2.recover();
    assert.equal(report.lastSeq, 2);
    assert.equal(report.truncatedTail, false);
    assert.equal(report.messages.length, 2);
    assert.equal(report.messages[0]?.content, "你好");
    assert.equal(report.messages[1]?.content, "你好！有什么可以帮你？");
  });

  await t.test("2. 尾部半行损坏：忽略半行并保留此前全部有效事件", async () => {
    const store = new JsonlSessionStore(dir, "s-tail");
    await store.appendMessage({ role: "user", content: "第一句" });
    await store.flush();

    // 模拟崩溃时写入了一半的 JSON 行
    await appendFile(store.filePath, '{"formatVersion":1,"seq":2,"broken', "utf-8");

    const recovered = await new JsonlSessionStore(dir, "s-tail").recover();
    assert.equal(recovered.truncatedTail, true);
    assert.equal(recovered.lastSeq, 1);
    assert.equal(recovered.messages.length, 1);
    assert.equal(recovered.messages[0]?.content, "第一句");
  });

  await t.test("3. 中间行损坏或未知 formatVersion：拒绝加载", async () => {
    const badMidPath = join(dir, "s-mid.jsonl");
    await writeFile(
      badMidPath,
      [
        "not-valid-json",
        JSON.stringify({
          formatVersion: SESSION_FORMAT_VERSION,
          sessionId: "s-mid",
          seq: 2,
          timestamp: new Date().toISOString(),
          type: "message",
          message: { role: "user", content: "ok" }
        })
      ].join("\n") + "\n",
      "utf-8"
    );
    await assert.rejects(() => new JsonlSessionStore(dir, "s-mid").recover(), /中间|损坏/);

    const futurePath = join(dir, "s-future.jsonl");
    await writeFile(
      futurePath,
      JSON.stringify({
        formatVersion: 99,
        sessionId: "s-future",
        seq: 1,
        timestamp: new Date().toISOString(),
        type: "message",
        message: { role: "user", content: "future" }
      }) + "\n",
      "utf-8"
    );
    await assert.rejects(() => new JsonlSessionStore(dir, "s-future").recover(), /版本/);
  });

  await t.test("4. 未完成工具调用恢复：补齐效果未知提示，绝不重放", async () => {
    const store = new JsonlSessionStore(dir, "s-unfinished");
    await store.appendMessage({ role: "user", content: "帮我算 1+1" });
    await store.appendMessage({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-crash", name: "calculator", rawArguments: '{"op":"add","a":1,"b":1}' }]
    });
    await store.flush();

    const report = await new JsonlSessionStore(dir, "s-unfinished").recover();
    assert.equal(report.unfinishedToolCallsRecovered, 1);
    assert.equal(report.messages.length, 3);
    assert.equal(report.messages[2]?.role, "tool");
    assert.equal(report.messages[2]?.toolCallId, "call-crash");
    assert.match(report.messages[2]?.content ?? "", /未自动重放/);
  });

  await t.test("4b. 同一批工具调用只完成一部分时，仅补齐缺失的 tool 结果", async () => {
    const store = new JsonlSessionStore(dir, "s-partial-tools");
    await store.appendMessage({ role: "user", content: "执行两个工具" });
    await store.appendMessage({
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "call-a", name: "calculator", rawArguments: "{}" },
        { id: "call-b", name: "read_file", rawArguments: "{}" }
      ]
    });
    await store.appendMessage({ role: "tool", toolCallId: "call-a", content: "第一个结果" });
    await store.flush();

    const report = await new JsonlSessionStore(dir, "s-partial-tools").recover();
    assert.equal(report.unfinishedToolCallsRecovered, 1);
    assert.equal(report.messages.length, 4);
    assert.equal(report.messages[2]?.toolCallId, "call-a");
    assert.equal(report.messages[2]?.content, "第一个结果");
    assert.equal(report.messages[3]?.toolCallId, "call-b");
    assert.match(report.messages[3]?.content ?? "", /未自动重放/);
  });

  await t.test("4c. 尾部半行恢复后继续写入：下一次追加前截断损坏尾部，避免永久损坏会话", async () => {
    const store = new JsonlSessionStore(dir, "s-truncate-append");
    await store.appendMessage({ role: "user", content: "第一句" });
    await store.flush();
    await appendFile(store.filePath, '{"formatVersion":1,"seq":2,"broken', "utf-8");

    const recoveredStore = new JsonlSessionStore(dir, "s-truncate-append");
    const report = await recoveredStore.recover();
    assert.equal(report.truncatedTail, true);

    await recoveredStore.appendMessage({ role: "assistant", content: "恢复后继续" });
    await recoveredStore.flush();

    const again = await new JsonlSessionStore(dir, "s-truncate-append").recover();
    assert.equal(again.truncatedTail, false);
    assert.equal(again.messages.length, 2);
    assert.equal(again.messages[1]?.content, "恢复后继续");
  });

  await t.test("4d. 单次写入失败不会永久毒化写链，后续追加仍可成功且序号不跳空", async () => {
    const store = new JsonlSessionStore(dir, "s-write-chain");
    // 用同名目录制造 appendFile 失败，验证失败后 writeChain 仍可继续。
    await mkdir(store.filePath, { recursive: true });
    await assert.rejects(() => store.appendMessage({ role: "user", content: "不会写入" }));
    await rm(store.filePath, { recursive: true, force: true });

    await store.appendMessage({ role: "user", content: "失败后写入" });
    await store.flush();

    const report = await new JsonlSessionStore(dir, "s-write-chain").recover();
    assert.equal(report.messages.length, 1);
    assert.equal(report.messages[0]?.content, "失败后写入");
    assert.equal(report.lastSeq, 1);
  });

  await t.test("4e. deleteSession 拒绝非法 sessionId，防止路径穿越删除文件", async () => {
    const safeDir = await mkdtemp(join(tmpdir(), "lineda-delete-guard-"));
    try {
      const { createJsonlSessionPlugin } = await import("../../src/plugins/storage-jsonl.ts");
      const { PluginRuntime } = await import("../../src/runtime/plugin-runtime.ts");
      const rt = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      await rt.startAll([
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: safeDir, sessionId: "safe-session", systemPrompt: "" }
        }
      ]);
      const session = rt.getService(SessionServiceKey);
      await assert.rejects(async () => {
        await session.deleteSession!("../escape");
      }, /非法/);
      await rt.shutdown();
    } finally {
      await rm(safeDir, { recursive: true, force: true });
    }
  });

  await t.test("5. 插件化替换：storage-jsonl 替换 session-memory，重启后延续历史", async () => {
    const makeConfig = (replies: string[]): AppConfig => ({
      plugins: [
        { id: "model-mock", config: { replies } },
        { id: "policy-readonly" },
        { id: "tools" },
        { id: "tool-calculator" },
        {
          id: "storage-jsonl",
          config: { dir, sessionId: "e2e-persist", systemPrompt: "系统提示" }
        },
        { id: "context-basic" },
        { id: "agent-loop" }
      ]
    });

    const rt1 = await startFromAppConfig(makeConfig(["第一轮已落盘"]), {
      includeCli: false,
      silentLogger: true
    });
    await rt1.getService(AgentRunnerKey).runTurn("记住我叫小明");
    await rt1.shutdown();

    // 模拟重启：重新装配运行时并加载同一个 sessionId
    const rt2 = await startFromAppConfig(makeConfig(["欢迎回来，小明"]), {
      includeCli: false,
      silentLogger: true
    });
    const session2 = rt2.getService(SessionServiceKey);
    const history = session2.getHistory();
    assert.equal(history.length, 3); // system + user + assistant
    assert.equal(history[1]?.content, "记住我叫小明");
    assert.equal(history[2]?.content, "第一轮已落盘");
    await rt2.shutdown();
  });

  await t.test("6. 懒落盘优化：空会话启动与空切换不生成冗余 .jsonl 文件，首次写入后再连同 systemPrompt 落盘", async () => {
    const lazyDir = await mkdtemp(join(tmpdir(), "lineda-lazy-jsonl-"));
    try {
      const { stat } = await import("node:fs/promises");
      const { createJsonlSessionPlugin } = await import("../../src/plugins/storage-jsonl.ts");
      const { PluginRuntime } = await import("../../src/runtime/plugin-runtime.ts");

      const rt = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      await rt.startAll([
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: lazyDir, sessionId: "empty-init", systemPrompt: "sys" }
        }
      ]);

      const session = rt.getService(SessionServiceKey);
      assert.equal(session.getHistory().length, 1);
      // 尚未发送任何消息，磁盘上不应产生空会话文件
      await assert.rejects(() => stat(join(lazyDir, "empty-init.jsonl")));

      await session.switchSession?.("empty-switch");
      await assert.rejects(() => stat(join(lazyDir, "empty-switch.jsonl")));

      session.append({ role: "user", content: "第一句提问" });
      await rt.shutdown();

      // 写入后应连同预置的 systemPrompt 一起持久化
      const report = await new JsonlSessionStore(lazyDir, "empty-switch").recover();
      assert.equal(report.messages.length, 2);
      assert.equal(report.messages[0]?.role, "system");
      assert.equal(report.messages[1]?.content, "第一句提问");
    } finally {
      await rm(lazyDir, { recursive: true, force: true });
    }
  });

  await t.test("7. 默认未指定 sessionId 时每次启动生成独立新会话，绝不静默混入旧会话历史", async () => {
    const freshDir = await mkdtemp(join(tmpdir(), "lineda-fresh-jsonl-"));
    try {
      const { createJsonlSessionPlugin } = await import("../../src/plugins/storage-jsonl.ts");
      const { PluginRuntime } = await import("../../src/runtime/plugin-runtime.ts");

      const rt1 = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      await rt1.startAll([{ plugin: createJsonlSessionPlugin(), config: { dir: freshDir } }]);
      const s1 = rt1.getService(SessionServiceKey);
      const id1 = s1.getSessionId?.();
      assert.ok(id1 && id1.startsWith("session-"));
      s1.append({ role: "user", content: "上次测试内容" });
      await rt1.shutdown();

      const rt2 = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      await rt2.startAll([{ plugin: createJsonlSessionPlugin(), config: { dir: freshDir } }]);
      const s2 = rt2.getService(SessionServiceKey);
      const id2 = s2.getSessionId?.();
      assert.ok(id2 && id2.startsWith("session-"));
      assert.notEqual(id2, id1);
      assert.equal(s2.getHistory().filter((m) => m.role !== "system").length, 0);
      await rt2.shutdown();
    } finally {
      await rm(freshDir, { recursive: true, force: true });
    }
  });

  await t.test("8. switchSession 切换到含未完成 toolCalls 的会话时将合成结果持久化", async () => {
    const switchDir = await mkdtemp(join(tmpdir(), "lineda-switch-recover-"));
    try {
      const { createJsonlSessionPlugin } = await import("../../src/plugins/storage-jsonl.ts");
      const { PluginRuntime } = await import("../../src/runtime/plugin-runtime.ts");

      // 先在目标会话写入一条未闭合的 assistant toolCalls 记录
      const targetStore = new JsonlSessionStore(switchDir, "broken-target");
      await targetStore.appendMessage({ role: "user", content: "检查文件" });
      await targetStore.appendMessage({
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc_lost", name: "read_file", rawArguments: "{}" }]
      });
      await targetStore.flush();

      const rt = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      await rt.startAll([
        { plugin: createJsonlSessionPlugin(), config: { dir: switchDir, sessionId: "main-s" } }
      ]);
      const session = rt.getService(SessionServiceKey);
      const switched = await session.switchSession!("broken-target");
      assert.equal(switched.created, false);
      assert.equal(switched.messages.length, 3);
      assert.equal(switched.messages[2]?.role, "tool");
      assert.equal(switched.messages[2]?.toolCallId, "tc_lost");
      await rt.shutdown();

      // 再次从磁盘恢复，合成 tool 结果应当已持久化，不再重复生成且保持闭合
      const report = await new JsonlSessionStore(switchDir, "broken-target").recover();
      assert.equal(report.unfinishedToolCallsRecovered, 0);
      assert.equal(report.messages.length, 3);
      assert.equal(report.messages[2]?.role, "tool");
      assert.equal(report.messages[2]?.toolCallId, "tc_lost");
    } finally {
      await rm(switchDir, { recursive: true, force: true });
    }
  });

  await t.test("9. P29 findLatestSessionId 按修改时间选取最近非空有效会话并忽略空/非法文件", async () => {
    const latestDir = await mkdtemp(join(tmpdir(), "lineda-latest-jsonl-"));
    try {
      assert.equal(await findLatestSessionId(join(latestDir, "missing")), undefined);

      const sOld = new JsonlSessionStore(latestDir, "session-old");
      await sOld.appendMessage({ role: "user", content: "old" });
      await sOld.flush();

      const sNew = new JsonlSessionStore(latestDir, "session-new");
      await sNew.appendMessage({ role: "user", content: "new" });
      await sNew.flush();

      await writeFile(join(latestDir, "empty-zero.jsonl"), "", "utf8");
      await writeFile(join(latestDir, "bad name.jsonl"), "ignored", "utf8");

      const past = new Date(Date.now() - 60_000);
      await utimes(join(latestDir, "session-old.jsonl"), past, past);

      assert.equal(await findLatestSessionId(latestDir), "session-new");
    } finally {
      await rm(latestDir, { recursive: true, force: true });
    }
  });
});
