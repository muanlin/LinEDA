import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  CommandManagerKey,
  CommandRegistryKey,
  type SessionService,
  type SlashCommandIo,
  type ToolRegistry
} from "../../src/contracts/services.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import {
  handleSlashCommandAsync,
  listAllSlashCommands,
  registerBuiltinSlashCommands
} from "../../src/plugins/cli-tui/commands.ts";
import { TuiRenderer } from "../../src/plugins/cli-tui/renderer.ts";

function createTestIo(): { io: SlashCommandIo; logs: string[] } {
  const logs: string[] = [];
  return {
    logs,
    io: {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
      error: (m) => logs.push(`ERROR:${m}`),
      raw: (m) => logs.push(m)
    }
  };
}

describe("命令管理器 (commands / CommandManager)", () => {
  it("支持别名检索排序、动作返回 (clear/exit/none) 与动态插件命令生命周期清理", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([{ plugin: createCommandsPlugin() }]);

    assert.equal(CommandManagerKey, CommandRegistryKey);
    const mgr = runtime.getService(CommandManagerKey);

    mgr.register({
      name: "/trajectory",
      aliases: ["/trace"],
      description: "查看执行轨迹",
      execute: ({ io }) => {
        io.info("trace-ok");
      }
    });
    mgr.register({
      name: "/clear",
      description: "清空会话",
      execute: () => "clear"
    });
    mgr.register({
      name: "/exit",
      aliases: ["/quit"],
      description: "退出程序",
      execute: () => "exit"
    });

    // 别名与描述检索
    const byAlias = mgr.search("/tr");
    assert.equal(byAlias[0]?.name, "/trajectory");

    const byDesc = mgr.search("轨迹");
    assert.equal(byDesc[0]?.name, "/trajectory");

    const { io, logs } = createTestIo();
    const traceRes = await mgr.executeWithResult("/trace", process.cwd(), io);
    assert.deepEqual(traceRes, { handled: true, action: "none" });
    assert.deepEqual(logs, ["trace-ok"]);

    const clearRes = await mgr.executeWithResult("/clear", process.cwd(), io);
    assert.deepEqual(clearRes, { handled: true, action: "clear" });

    const exitRes = await mgr.executeWithResult("/quit", process.cwd(), io);
    assert.deepEqual(exitRes, { handled: true, action: "exit" });

    const unknownRes = await mgr.executeWithResult("/missing", process.cwd(), io);
    assert.deepEqual(unknownRes, { handled: false, action: "none" });

    // 动态挂载/卸载插件注册的命令
    const dynPlugin: PluginDefinition = {
      id: "dyn-cmd",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [CommandManagerKey],
      activate(ctx) {
        const cm = ctx.get(CommandManagerKey);
        ctx.onDispose(
          cm.register({
            name: "/hello",
            aliases: ["/hi"],
            description: "动态命令",
            execute: ({ io: cmdIo }) => {
              cmdIo.info("hello-dyn");
            }
          })
        );
      }
    };

    await runtime.mount(dynPlugin);
    assert.equal(mgr.search("/hi")[0]?.name, "/hello");
    assert.equal(await mgr.execute("/hi", process.cwd(), io), true);

    await runtime.unmount("dyn-cmd");
    assert.equal(mgr.get("/hello"), undefined);
    assert.equal(mgr.search("/hi").length, 0);

    await runtime.shutdown();
  });

  it("registerBuiltinSlashCommands 将内置命令统一纳入 CommandRegistry 并解耦 UI clear/exit 动作", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([{ plugin: createCommandsPlugin() }]);

    const mgr = runtime.getService(CommandManagerKey);
    const writes: string[] = [];
    const renderer = new TuiRenderer(
      { isTTY: false, columns: 80, rows: 24, write: (t) => writes.push(t) },
      false
    );

    let clearedSession = false;
    let clearedHook = false;
    const fakeSession: SessionService = {
      getHistory: () => [],
      append: () => {},
      clear: () => {
        clearedSession = true;
      }
    };
    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [],
      listSpecs: () => [],
      get: () => undefined
    };

    const cmdCtx = {
      renderer,
      model: { name: "mock-v1", async complete() { return { content: "", finishReason: "stop" as const }; } },
      tools: fakeTools,
      session: fakeSession,
      commands: mgr,
      cwd: process.cwd()
    };

    const disposers = registerBuiltinSlashCommands(mgr, () => cmdCtx);
    assert.ok(mgr.get("/help"));
    assert.ok(mgr.get("/tools"));
    assert.ok(mgr.get("/keys"));
    assert.ok(mgr.get("/shortcuts"));
    assert.ok(mgr.get("/diff"));
    assert.ok(mgr.get("/clear"));
    assert.ok(mgr.get("/exit"));
    assert.ok(mgr.get("/quit"));

    // 弹窗搜索支持匹配内置命令别名 /shortcuts
    const shortcutSearch = listAllSlashCommands(mgr, "/short");
    assert.equal(shortcutSearch[0]?.name, "/keys");

    const clearOutcome = await handleSlashCommandAsync("/clear", cmdCtx, {
      onClear: () => {
        clearedHook = true;
      }
    });
    assert.equal(clearOutcome, "handled");
    assert.equal(clearedSession, true);
    assert.equal(clearedHook, true);

    const exitOutcome = await handleSlashCommandAsync("/quit", cmdCtx);
    assert.equal(exitOutcome, "exit");

    for (const d of disposers) {
      await d();
    }
    assert.equal(mgr.get("/help"), undefined);

    await runtime.shutdown();
  });
});
