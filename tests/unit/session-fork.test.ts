import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createJsonlSessionPlugin } from "../../src/plugins/storage-jsonl.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createSessionManagerPlugin } from "../../src/plugins/session-manager.ts";
import {
  CommandRegistryKey,
  ModeServiceKey,
  SessionManagerKey,
  SessionServiceKey,
  ToolExecutorKey
} from "../../src/contracts/services.ts";

describe("Append-only 会话分叉 (/fork)", () => {
  it("storage-jsonl 支持从指定节点分叉且不修改源会话文件", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-fork-jsonl-"));
    const sessionDir = join(dir, "sessions");
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));

    try {
      await runtime.startAll([
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: sessionDir, sessionId: "main-ses", systemPrompt: "sys" }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      session.append({ role: "user", content: "第一问" });
      session.append({ role: "assistant", content: "第一答" });
      session.append({ role: "user", content: "第二问" });
      session.append({ role: "assistant", content: "第二答" });

      // 等待异步写入落盘后读取源文件内容作为基线
      const forked = await session.forkSession!("branch-1", 2);
      const sourceRawBefore = await readFile(join(sessionDir, "main-ses.jsonl"), "utf-8");

      assert.equal(forked.sourceSessionId, "main-ses");
      assert.equal(forked.sessionId, "branch-1");
      assert.equal(forked.forkedUpToIndex, 2);
      assert.equal(forked.messages.length, 3);
      assert.equal(forked.messages[2]?.content, "第一答");

      // 在分叉会话继续追加消息，不应污染源会话
      session.append({ role: "user", content: "分叉后的新问题" });
      assert.equal(session.getSessionId?.(), "branch-1");
      assert.equal(session.getHistory().length, 4);

      const sourceMessages = await session.getSessionMessages!("main-ses");
      assert.equal(sourceMessages?.length, 5);
      assert.equal(sourceMessages?.[4]?.content, "第二答");

      const sourceRawAfter = await readFile(join(sessionDir, "main-ses.jsonl"), "utf-8");
      assert.equal(sourceRawAfter, sourceRawBefore);

      // 拒绝覆盖已存在会话
      await assert.rejects(() => session.forkSession!("main-ses"), /已存在/);
      // 拒绝越界节点索引
      await assert.rejects(() => session.forkSession!("branch-err", 99), /越界/);
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("截断在未配对的 assistant toolCalls 节点时自动补齐合成 tool 结果", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([{ plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } }]);
      const session = runtime.getService(SessionServiceKey);

      session.append({ role: "user", content: "读文件" });
      session.append({
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc_1", name: "read_file", rawArguments: '{"path":"a.ts"}' }]
      });
      session.append({ role: "tool", toolCallId: "tc_1", content: "ok" });

      const res = await session.forkSession!("fork-tc", 1);
      assert.equal(res.messages.length, 3);
      assert.equal(res.messages[2]?.role, "tool");
      assert.equal(res.messages[2]?.toolCallId, "tc_1");
      assert.match(res.messages[2]?.content ?? "", /分叉截断/);
    } finally {
      await runtime.shutdown();
    }
  });

  it("session-manager 支持 /fork 命令与 session_fork 工具", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-fork-sm-"));
    const sessionDir = join(dir, "sessions");
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));

    try {
      await runtime.startAll([
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: sessionDir, sessionId: "origin", systemPrompt: "sys" }
        },
        { plugin: createCommandsPlugin() },
        { plugin: createReadOnlyPolicyPlugin(), config: { allowedTools: ["session_fork"] } },
        { plugin: createToolsPlugin() },
        {
          plugin: createSessionManagerPlugin(),
          config: { dir: sessionDir, exportDir: join(dir, "exports") }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      const manager = runtime.getService(SessionManagerKey);
      const commands = runtime.getService(CommandRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);

      session.append({ role: "user", content: "step-1" });
      session.append({ role: "assistant", content: "reply-1" });
      session.append({ role: "user", content: "step-2" });

      const logs: string[] = [];
      const io = {
        info: (m: string) => logs.push(m),
        warn: (m: string) => logs.push(m),
        error: (m: string) => logs.push(m),
        raw: (m: string) => logs.push(m)
      };

      const handled = await commands.execute("/fork 2 custom_fork_1", process.cwd(), io);
      assert.equal(handled, true);
      assert.equal(manager.getCurrentSessionId(), "custom_fork_1");
      assert.ok(logs.some((l) => l.includes("custom_fork_1")));

      const toolRes = await executor.execute({
        id: "call_fork_1",
        name: "session_fork",
        rawArguments: JSON.stringify({ upToIndex: 1, newSessionId: "custom_fork_2" })
      });
      assert.equal(toolRes.ok, true);
      assert.equal(manager.getCurrentSessionId(), "custom_fork_2");
      assert.equal(session.getHistory().length, 2);
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("policy-mode 在 Plan 与 Build 模式下均允许调用 session_fork", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-fork-mode-"));
    const sessionDir = join(dir, "sessions");
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));

    try {
      await runtime.startAll([
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: sessionDir, sessionId: "origin", systemPrompt: "sys" }
        },
        { plugin: createModeManagerPlugin(), config: { defaultMode: "plan" } },
        { plugin: createModePolicyPlugin(), config: { rootDir: dir } },
        { plugin: createToolsPlugin() },
        {
          plugin: createSessionManagerPlugin(),
          config: { dir: sessionDir, exportDir: join(dir, "exports") }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      const mode = runtime.getService(ModeServiceKey);
      const executor = runtime.getService(ToolExecutorKey);

      session.append({ role: "user", content: "step-1" });
      session.append({ role: "assistant", content: "reply-1" });

      // Plan 模式下允许 session_fork
      assert.equal(mode.getMode(), "plan");
      const planRes = await executor.execute({
        id: "call_fork_plan",
        name: "session_fork",
        rawArguments: JSON.stringify({ upToIndex: 1, newSessionId: "fork_plan" })
      });
      assert.equal(planRes.ok, true, planRes.output);

      // Build 模式下同样允许 session_fork
      mode.setMode("build");
      const buildRes = await executor.execute({
        id: "call_fork_build",
        name: "session_fork",
        rawArguments: JSON.stringify({ upToIndex: 1, newSessionId: "fork_build" })
      });
      assert.equal(buildRes.ok, true, buildRes.output);
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
