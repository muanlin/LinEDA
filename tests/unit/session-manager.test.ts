import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createJsonlSessionPlugin } from "../../src/plugins/storage-jsonl.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createSessionManagerPlugin } from "../../src/plugins/session-manager.ts";
import { createTaskPlanPlugin } from "../../src/plugins/task-plan.ts";
import {
  CommandRegistryKey,
  SessionManagerKey,
  SessionServiceKey,
  TaskPlanServiceKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { handleSlashCommandAsync } from "../../src/plugins/cli-tui/commands.ts";
import { TuiRenderer } from "../../src/plugins/cli-tui/renderer.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { ModelProviderKey } from "../../src/contracts/services.ts";

describe("官方会话管理插件 (session-manager)", () => {
  it("支持会话切换、列表、关键词查找、导出(md/json/jsonl)与删除", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-sm-"));
    const sessionDir = join(dir, "sessions");
    const exportDir = join(dir, "exports");

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: sessionDir, sessionId: "alpha", systemPrompt: "sys" }
        },
        { plugin: createCommandsPlugin() },
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        {
          plugin: createSessionManagerPlugin(),
          config: { dir: sessionDir, exportDir }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      const manager = runtime.getService(SessionManagerKey);
      const tools = runtime.getService(ToolRegistryKey);

      assert.equal(manager.getCurrentSessionId(), "alpha");
      assert.ok(tools.get("session_list"));
      assert.ok(tools.get("session_search"));
      assert.ok(tools.get("session_export"));
      assert.ok(tools.get("session_switch"));
      assert.ok(tools.get("session_delete"));

      session.append({ role: "user", content: "请帮我检查 TypeScript 插件系统" });
      session.append({ role: "assistant", content: "好的，我们正在查看 PluginRuntime。" });

      // 切换到新会话 beta
      const switched = await manager.switchSession("beta");
      assert.equal(switched.sessionId, "beta");
      assert.equal(switched.created, true);
      assert.equal(manager.getCurrentSessionId(), "beta");

      session.append({ role: "user", content: "这是另一个关于 Rust 异步的对话" });

      // 列出会话
      const list = await manager.listSessions();
      assert.equal(list.length, 2);
      assert.equal(list[0]?.sessionId, "beta");
      assert.equal(list[0]?.active, true);
      assert.ok(list.some((s) => s.sessionId === "alpha" && !s.active));

      // 查找会话
      const found = await manager.findSessions("TypeScript");
      assert.equal(found.length, 1);
      assert.equal(found[0]?.sessionId, "alpha");
      assert.ok(found[0]?.snippets.some((s) => s.includes("TypeScript")));

      // 导出 alpha 会话为 Markdown
      const mdPath = join(process.cwd(), ".lineda", "test-export-alpha.md");
      try {
        const exported = await manager.exportSession({
          sessionId: "alpha",
          format: "md",
          outputPath: mdPath
        });
        assert.equal(exported.sessionId, "alpha");
        assert.equal(exported.format, "md");
        const diskMd = await readFile(mdPath, "utf-8");
        assert.match(diskMd, /# LinEDA 会话导出: alpha/);
        assert.match(diskMd, /TypeScript 插件系统/);
      } finally {
        await rm(mdPath, { force: true });
      }

      // 导出 beta 会话为 JSON（不落盘仅返回内容）
      const jsonExport = await manager.exportSession({ sessionId: "beta", format: "json" });
      const parsed = JSON.parse(jsonExport.content) as { sessionId: string; messages: unknown[] };
      assert.equal(parsed.sessionId, "beta");
      assert.ok(parsed.messages.length >= 2);

      // 拒绝删除当前活跃会话
      await assert.rejects(() => manager.deleteSession("beta"), /不能删除当前活跃会话/);

      // 删除非活跃会话 alpha
      await manager.deleteSession("alpha");
      await assert.rejects(() => stat(join(sessionDir, "alpha.jsonl")));

      const listAfterDelete = await manager.listSessions();
      assert.equal(listAfterDelete.length, 1);
      assert.equal(listAfterDelete[0]?.sessionId, "beta");
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("通过 CommandRegistry 与 cli-tui 执行 /sessions 与 /session find/switch/delete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-sm-cmd-"));
    const sessionDir = join(dir, "sessions");
    const exportDir = join(dir, "exports");

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createMockModelPlugin(),
          config: { replies: [] }
        },
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: sessionDir, sessionId: "s1", systemPrompt: "" }
        },
        { plugin: createCommandsPlugin() },
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        {
          plugin: createSessionManagerPlugin(),
          config: { dir: sessionDir, exportDir }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      const commands = runtime.getService(CommandRegistryKey);
      const model = runtime.getService(ModelProviderKey);
      const tools = runtime.getService(ToolRegistryKey);

      session.append({ role: "user", content: "查找关键词 DeepSeekHarness" });

      const output: string[] = [];
      const renderer = new TuiRenderer(
        {
          isTTY: false,
          columns: 80,
          rows: 24,
          write: (t) => output.push(t)
        },
        false
      );

      const cmdCtx = {
        renderer,
        model,
        tools,
        session,
        commands,
        cwd: process.cwd()
      };

      await handleSlashCommandAsync("/help", cmdCtx);
      await handleSlashCommandAsync("/sessions", cmdCtx);
      await handleSlashCommandAsync("/session find DeepSeekHarness", cmdCtx);
      await handleSlashCommandAsync("/session switch s2", cmdCtx);
      await handleSlashCommandAsync("/session delete s1", cmdCtx);

      const joined = output.join("");
      assert.match(joined, /\/sessions/);
      assert.match(joined, /查找 'DeepSeekHarness' 命中 1 个会话/);
      assert.match(joined, /已新建并切换到会话 's2'/);
      assert.match(joined, /已删除会话 's1'/);
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("配合 session-memory 内存会话时，切换/新建/列举/查找/导出/删除多会话均不丢失历史", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-sm-mem-"));
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "sys" } },
        { plugin: createCommandsPlugin() },
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        {
          plugin: createSessionManagerPlugin(),
          config: { dir: join(dir, "sessions"), exportDir: join(dir, "exports") }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      const manager = runtime.getService(SessionManagerKey);
      const commands = runtime.getService(CommandRegistryKey);

      session.append({ role: "user", content: "第一段内存会话记忆" });
      await manager.switchSession("demo-session");
      session.append({ role: "user", content: "第二段演示会话" });

      // 显式 ID 已存在于内存但尚未落盘时，也必须拒绝“新建”并提示切换。
      await assert.rejects(
        () => manager.createSession!("demo-session"),
        /已存在.*\/session switch/
      );

      const list = await manager.listSessions();
      assert.equal(list.length, 2);
      assert.ok(list.some((s) => s.sessionId === "demo-session" && s.active));
      assert.ok(list.some((s) => s.sessionId === "default" && !s.active && s.preview.includes("第一段内存会话记忆")));

      const found = await manager.findSessions("第一段内存");
      assert.equal(found.length, 1);
      assert.equal(found[0]?.sessionId, "default");

      const exported = await manager.exportSession({ sessionId: "default", format: "md" });
      assert.match(exported.content, /第一段内存会话记忆/);

      const logs: string[] = [];
      await commands.execute("/new fresh-one", process.cwd(), {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      });
      assert.equal(manager.getCurrentSessionId(), "fresh-one");
      assert.ok(logs.some((l) => l.includes("fresh-one")));

      await manager.deleteSession("default");
      const listAfter = await manager.listSessions();
      assert.ok(!listAfter.some((s) => s.sessionId === "default"));
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("每次新建会话都在 sessions 目录创建唯一 ID jsonl 文件，切换后只修改对应文件并从目录发现加载", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-sm-disk-"));
    const sessionDir = join(dir, "sessions");
    const exportDir = join(dir, "exports");

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: sessionDir, systemPrompt: "sys" }
        },
        { plugin: createCommandsPlugin() },
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        {
          plugin: createSessionManagerPlugin(),
          config: { dir: sessionDir, exportDir }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      const manager = runtime.getService(SessionManagerKey);
      const tools = runtime.getService(ToolRegistryKey);

      const firstId = manager.getCurrentSessionId();
      assert.ok(firstId.startsWith("session-"));
      // 尚未发送首条消息前不应在磁盘创建会话文件
      await assert.rejects(() => stat(join(sessionDir, `${firstId}.jsonl`)));

      // 在第一个会话写入内容后才落盘创建文件
      session.append({ role: "user", content: "第一会话专属内容" });
      await new Promise((r) => setTimeout(r, 30));
      await stat(join(sessionDir, `${firstId}.jsonl`));

      // 通过 session_create 工具新建第二个唯一 ID 会话
      const createTool = tools.get("session_create");
      assert.ok(createTool);
      const createdJson = JSON.parse(await createTool.execute({})) as {
        sessionId: string;
        filePath: string;
        created: boolean;
      };
      const secondId = createdJson.sessionId;
      assert.ok(secondId.startsWith("ses_"));
      assert.notEqual(secondId, firstId);
      assert.equal(createdJson.created, true);
      // 尚未写入首条消息前不应创建文件
      await assert.rejects(() => stat(join(sessionDir, `${secondId}.jsonl`)));

      // 在第二个会话写入内容后，不应污染第一个会话文件
      session.append({ role: "user", content: "第二会话专属内容" });
      await new Promise((r) => setTimeout(r, 30));
      await stat(join(sessionDir, `${secondId}.jsonl`));

      const firstRawBefore = await readFile(join(sessionDir, `${firstId}.jsonl`), "utf-8");
      const secondRaw = await readFile(join(sessionDir, `${secondId}.jsonl`), "utf-8");
      assert.match(firstRawBefore, /第一会话专属内容/);
      assert.ok(!firstRawBefore.includes("第二会话专属内容"));
      assert.match(secondRaw, /第二会话专属内容/);
      assert.ok(!secondRaw.includes("第一会话专属内容"));

      // 切回第一个会话并追加消息：只修改 firstId.jsonl
      const switchedBack = await manager.switchSession(firstId);
      assert.equal(switchedBack.created, false);
      assert.ok(switchedBack.messages.some((m) => m.content === "第一会话专属内容"));
      session.append({ role: "assistant", content: "切回后追加" });
      await new Promise((r) => setTimeout(r, 30));

      const firstRawAfter = await readFile(join(sessionDir, `${firstId}.jsonl`), "utf-8");
      const secondRawAfter = await readFile(join(sessionDir, `${secondId}.jsonl`), "utf-8");
      assert.match(firstRawAfter, /切回后追加/);
      assert.equal(secondRawAfter, secondRaw);

      // listSessions 与 findSessions 均从 sessions 目录发现与加载
      const list = await manager.listSessions();
      assert.ok(list.some((s) => s.sessionId === firstId && s.active));
      assert.ok(list.some((s) => s.sessionId === secondId && !s.active));
      const found = await manager.findSessions("第二会话专属");
      assert.equal(found.length, 1);
      assert.equal(found[0]?.sessionId, secondId);
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("支持删除当前活跃会话并自动重建空白会话、清理任务与文件台账、删除旧 jsonl 文件", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-sm-active-del-"));
    const sessionDir = join(dir, "sessions");
    const exportDir = join(dir, "exports");

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: sessionDir, systemPrompt: "sys" }
        },
        { plugin: createCommandsPlugin() },
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createTaskPlanPlugin() },
        {
          plugin: createSessionManagerPlugin(),
          config: { dir: sessionDir, exportDir }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      const manager = runtime.getService(SessionManagerKey);
      const taskPlan = runtime.getService(TaskPlanServiceKey);

      const oldId = manager.getCurrentSessionId();
      session.append({ role: "user", content: "待删除活跃会话内容" });
      taskPlan.setPlan("临时任务", [{ id: "s1", title: "步骤1", status: "in_progress" }]);
      taskPlan.recordFileChange({
        path: "temp.txt",
        kind: "create",
        addedLines: 1,
        removedLines: 0,
        diffLines: ["+hello"]
      });
      assert.equal(taskPlan.getPlan().steps.length, 1);
      assert.equal(taskPlan.getFileChanges().length, 1);
      assert.deepEqual(taskPlan.getCreatedPaths?.(), ["temp.txt"]);

      // deleteSession 直接删除活跃会话仍应被拦截
      await assert.rejects(() => manager.deleteSession(oldId), /deleteActiveSession/);

      // deleteActiveSession 应先切换新空白会话、再删旧文件与清理状态
      const next = await manager.deleteActiveSession!();
      assert.notEqual(next.sessionId, oldId);
      assert.equal(next.created, true);
      assert.equal(manager.getCurrentSessionId(), next.sessionId);

      // 旧文件已删除，新空白会话在首句发出前不落盘、也不出现在会话列表中
      await assert.rejects(() => stat(join(sessionDir, `${oldId}.jsonl`)));
      await assert.rejects(() => stat(join(sessionDir, `${next.sessionId}.jsonl`)));
      assert.equal((await manager.listSessions()).length, 0);

      // 任务规划、文件台账与新建路径已全部清空
      assert.equal(taskPlan.getPlan().steps.length, 0);
      assert.equal(taskPlan.getFileChanges().length, 0);
      assert.deepEqual(taskPlan.getCreatedPaths?.(), []);
      assert.ok(!session.getHistory().some((m) => m.content === "待删除活跃会话内容"));

      // 用户发出第一句话后才创建会话文件并出现在列表中
      session.append({ role: "user", content: "第一句新对话" });
      await new Promise((r) => setTimeout(r, 30));
      await stat(join(sessionDir, `${next.sessionId}.jsonl`));
      const listAfterFirstMsg = await manager.listSessions();
      assert.equal(listAfterFirstMsg.length, 1);
      assert.equal(listAfterFirstMsg[0]?.sessionId, next.sessionId);
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
