import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import {
  adaptDshPlugin,
  adaptPluginModule,
  defineTool,
  resolveDshServiceKey
} from "../../src/runtime/dsh-compat.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { CONTRACT_SUMMARY } from "../../src/plugins/plugin-builder-templates.ts";
import {
  CommandRegistryKey,
  CompactionServiceKey,
  HookServiceKey,
  ToolRegistryKey,
  WebServerServiceKey
} from "../../src/contracts/services.ts";
import { startFromAppConfig } from "../../src/bootstrap.ts";

describe("DSH (deepseek-harness / Cordis 风格) 插件兼容层", () => {
  it("支持 inject + apply(ctx) + ctx.tools + ctx.commands + ctx.effect", async () => {
    const runtime = new PluginRuntime();
    let cleanedUp = false;

    const dshPlugin = adaptDshPlugin({
      name: "dsh-sample",
      inject: ["tools", "commands"],
      apply(ctx) {
        assert.equal(ctx.name, "dsh-sample");

        const unregisterTool = ctx.tools.register(
          defineTool({
            name: "dsh_ping",
            description: "DSH 风格测试工具",
            parameters: { type: "object", properties: {} },
            async execute() {
              return "pong";
            }
          })
        );
        ctx.effect(() => unregisterTool);

        const unregisterCmd = ctx.commands.register({
          name: "/ping",
          description: "DSH 测试命令",
          execute: ({ io }) => {
            io.info("pong-cmd");
          }
        });
        ctx.effect(() => {
          return () => {
            unregisterCmd();
            cleanedUp = true;
          };
        });
      }
    });

    await runtime.startAll([
      { plugin: dshPlugin },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createCommandsPlugin() }
    ]);

    const tools = runtime.getService(ToolRegistryKey);
    const commands = runtime.getService(CommandRegistryKey);
    assert.ok(tools.get("dsh_ping"));
    assert.ok(commands.get("/ping"));

    const logs: string[] = [];
    const executed = await commands.execute("/ping", process.cwd(), {
      info: (m) => logs.push(m),
      warn: () => {},
      error: () => {},
      raw: () => {}
    });
    assert.equal(executed, true);
    assert.deepEqual(logs, ["pong-cmd"]);

    await runtime.shutdown();
    assert.equal(cleanedUp, true);
    assert.equal(tools.get("dsh_ping"), undefined);
  });

  it("支持 optional inject 与未声明服务访问拦截", async () => {
    const runtime = new PluginRuntime();
    let hasCommandsInApply = true;

    const plugin = adaptDshPlugin({
      name: "dsh-optional-test",
      inject: {
        required: ["tools"],
        optional: ["commands"]
      },
      apply(ctx) {
        hasCommandsInApply = ctx.commands !== undefined;
        assert.throws(() => ctx.session, /未在 requires 中声明的服务/);
      }
    });

    await runtime.startAll([
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin }
    ]);
    assert.equal(hasCommandsInApply, false);
    await runtime.shutdown();
  });

  it("支持通过 modulePath 加载外部 DSH 命名导出模块", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-dsh-mod-"));
    const modPath = join(dir, "dsh-ext.mjs");
    await writeFile(
      modPath,
      [
        `export const name = "ext-dsh-hello";`,
        `export const inject = ["commands"];`,
        `export function apply(ctx) {`,
        `  ctx.effect(() => ctx.commands.register({`,
        `    name: "/hello-dsh",`,
        `    description: "外部 DSH 命令",`,
        `    execute: ({ io }) => io.info("hello from dsh")`,
        `  }));`,
        `}`
      ].join("\n"),
      "utf-8"
    );

    try {
      const runtime = await startFromAppConfig(
        {
          plugins: [
            { id: "commands" },
            { id: "ext-dsh-hello", modulePath: modPath }
          ]
        },
        { includeCli: false, silentLogger: true }
      );

      const commands = runtime.getService(CommandRegistryKey);
      const out: string[] = [];
      await commands.execute("/hello-dsh", process.cwd(), {
        info: (m) => out.push(m),
        warn: () => {},
        error: () => {},
        raw: () => {}
      });
      assert.deepEqual(out, ["hello from dsh"]);
      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("adaptPluginModule 支持 DSH 函数式默认导出", () => {
    const fn = Object.assign(
      function fnPlugin() {},
      { id: "fn-plugin", inject: ["tools"] }
    );
    const adapted = adaptPluginModule({ default: fn }, "fallback");
    assert.equal(adapted.id, "fn-plugin");
    assert.equal(adapted.requires?.length, 1);
    assert.equal(adapted.requires?.[0]?.id, "tool.registry");
  });

  it("DSH 插件支持动态挂载与 apply 返回清理函数在卸载时自动回收", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    let cleaned = false;

    const dshConsumer = adaptDshPlugin({
      name: "dsh-dynamic-tool",
      inject: ["tools"],
      apply(ctx) {
        const unregister = ctx.tools.register(
          defineTool({
            name: "dyn_echo",
            description: "动态 DSH 工具",
            parameters: { type: "object", properties: {} },
            async execute() {
              return "dyn";
            }
          })
        );
        return () => {
          unregister();
          cleaned = true;
        };
      }
    });

    await runtime.mount(dshConsumer);
    assert.equal(runtime.getState("dsh-dynamic-tool"), "dormant");

    await runtime.mount(createReadOnlyPolicyPlugin());
    await runtime.mount(createToolsPlugin());

    assert.equal(runtime.getState("dsh-dynamic-tool"), "active");
    assert.ok(runtime.getService(ToolRegistryKey).get("dyn_echo"));

    await runtime.unmount("tools");
    assert.equal(cleaned, true);
    assert.equal(runtime.getState("dsh-dynamic-tool"), "dormant");

    await runtime.shutdown();
  });

  it("DshContext 支持 injectEffect 局部协效应与 usePlugin 子插件", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    const events: string[] = [];

    const host = adaptDshPlugin({
      name: "dsh-host",
      apply(ctx) {
        ctx.usePlugin({
          name: "dsh-sub",
          apply() {
            events.push("sub:up");
            return () => {
              events.push("sub:down");
            };
          }
        });
        ctx.injectEffect(["tools"], (subCtx) => {
          events.push("inject:up");
          return subCtx.tools.register(
            defineTool({
              name: "dsh_scoped_tool",
              description: "局部协效应工具",
              parameters: { type: "object", properties: {} },
              async execute() {
                return "ok";
              }
            })
          );
        });
      }
    });

    await runtime.mount(host);
    assert.deepEqual(events, ["sub:up"]);

    await runtime.mount(createReadOnlyPolicyPlugin());
    await runtime.mount(createToolsPlugin());
    assert.deepEqual(events, ["sub:up", "inject:up"]);
    assert.ok(runtime.getService(ToolRegistryKey).get("dsh_scoped_tool"));

    await runtime.unmount("dsh-host");
    assert.equal(runtime.getState("dsh-sub"), "disposed");
    assert.equal(runtime.getService(ToolRegistryKey).get("dsh_scoped_tool"), undefined);
    assert.ok(events.includes("sub:down"));

    await runtime.shutdown();
  });

  it("DSH_SERVICE_MAP 与 CONTRACT_SUMMARY 保持同步（覆盖 hooks / compaction / web 等全部 ServiceKey）", () => {
    assert.equal(resolveDshServiceKey("hooks"), HookServiceKey);
    assert.equal(resolveDshServiceKey("runtime.hooks"), HookServiceKey);
    assert.equal(resolveDshServiceKey("compaction"), CompactionServiceKey);
    assert.equal(resolveDshServiceKey("web"), WebServerServiceKey);

    for (const item of CONTRACT_SUMMARY.serviceKeys) {
      for (const alias of item.dshNames) {
        const resolved = resolveDshServiceKey(alias);
        assert.equal(
          resolved.id,
          item.id,
          `CONTRACT_SUMMARY 声明的 DSH 别名 '${alias}' 应映射到 '${item.id}'，实际为 '${resolved.id}'`
        );
      }
    }
  });
});
