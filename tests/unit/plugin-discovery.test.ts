import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startFromAppConfig, type AppConfig } from "../../src/bootstrap.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  PluginManagerKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type SlashCommandIo
} from "../../src/contracts/services.ts";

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

describe("P14-2 本地插件自动发现与开关管理", () => {
  it("自动发现 .lineda/plugins/*.ts 与子目录 index.ts，支持 DSH 与原生格式且忽略非插件文件", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-discover-"));
    const pluginsDir = join(dir, ".lineda", "plugins");
    const subDir = join(pluginsDir, "sub-greeter");
    await mkdir(subDir, { recursive: true });

    const sdkPath = pathToFileURL(resolve(process.cwd(), "src/sdk.ts")).href;

    await writeFile(
      join(pluginsDir, "dsh-ping.ts"),
      [
        `import { defineTool } from ${JSON.stringify(sdkPath)};`,
        `export const name = "dsh-ping";`,
        `export const inject = ["tools"];`,
        `export function apply(ctx) {`,
        `  ctx.effect(() => ctx.tools.register(defineTool({`,
        `    name: "ping_local",`,
        `    description: "本地自动发现工具",`,
        `    parameters: { type: "object", properties: {} },`,
        `    async execute() { return "pong-local"; }`,
        `  })));`,
        `}`
      ].join("\n"),
      "utf-8"
    );

    await writeFile(
      join(subDir, "index.ts"),
      [
        `import { PLUGIN_API_VERSION, CommandRegistryKey } from ${JSON.stringify(sdkPath)};`,
        `export default function createSub() {`,
        `  return {`,
        `    id: "sub-greeter",`,
        `    version: "1.0.0",`,
        `    apiVersion: PLUGIN_API_VERSION,`,
        `    requires: [CommandRegistryKey],`,
        `    activate(ctx) {`,
        `      const cmds = ctx.get(CommandRegistryKey);`,
        `      ctx.onDispose(cmds.register({`,
        `        name: "/subgreet",`,
        `        description: "子目录插件命令",`,
        `        execute: ({ io }) => io.info("hi from subdir")`,
        `      }));`,
        `    }`,
        `  };`,
        `}`
      ].join("\n"),
      "utf-8"
    );

    // 应被忽略的文件
    await writeFile(join(pluginsDir, "_helper.ts"), `export const x = 1;`, "utf-8");
    await writeFile(join(pluginsDir, "types.d.ts"), `export interface T {}`, "utf-8");
    await writeFile(join(pluginsDir, "ignored.test.ts"), `throw new Error("should not load");`, "utf-8");

    try {
      const config: AppConfig = {
        plugins: [
          { id: "commands" },
          { id: "policy-readonly", config: { allowedTools: ["ping_local"] } },
          { id: "tools" },
          { id: "plugin-manager" }
        ]
      };

      const runtime = await startFromAppConfig(config, {
        includeCli: false,
        silentLogger: true,
        rootDir: dir
      });

      const tools = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      const commands = runtime.getService(CommandRegistryKey);
      const manager = runtime.getService(PluginManagerKey);

      assert.ok(tools.get("ping_local"));
      const res = await executor.execute({
        id: "t1",
        name: "ping_local",
        rawArguments: "{}"
      });
      assert.equal(res.ok, true);
      assert.equal(res.output, "pong-local");

      const { io, logs } = createTestIo();
      assert.equal(await commands.execute("/subgreet", dir, io), true);
      assert.deepEqual(logs, ["hi from subdir"]);

      const discovered = manager.listPlugins().filter((p) => p.source === "discovered");
      assert.equal(discovered.length, 2);
      assert.ok(discovered.every((p) => p.state === "active" && p.enabled));

      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("支持显式禁用覆盖、损坏插件容错记录、核心保护及开关状态持久化", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-toggle-"));
    const pluginsDir = join(dir, ".lineda", "plugins");
    await mkdir(pluginsDir, { recursive: true });
    const sdkPath = pathToFileURL(resolve(process.cwd(), "src/sdk.ts")).href;

    await writeFile(
      join(pluginsDir, "custom-tool.ts"),
      [
        `import { PLUGIN_API_VERSION, ToolRegistryKey } from ${JSON.stringify(sdkPath)};`,
        `export default {`,
        `  id: "custom-tool",`,
        `  version: "1.0.0",`,
        `  apiVersion: PLUGIN_API_VERSION,`,
        `  requires: [ToolRegistryKey],`,
        `  activate(ctx) {`,
        `    ctx.onDispose(ctx.get(ToolRegistryKey).register({`,
        `      name: "custom_fn",`,
        `      description: "v1",`,
        `      parameters: { type: "object", properties: {} },`,
        `      async execute() { return "v1"; }`,
        `    }));`,
        `  }`,
        `};`
      ].join("\n"),
      "utf-8"
    );

    await writeFile(
      join(pluginsDir, "skipped-by-cfg.ts"),
      `export const name = "skipped-by-cfg"; export function apply() {}`,
      "utf-8"
    );

    await writeFile(
      join(pluginsDir, "broken-mod.ts"),
      `export const notAPlugin = 123;`,
      "utf-8"
    );

    try {
      const config: AppConfig = {
        autoDiscover: {
          enabled: true,
          dirs: [".lineda/plugins"],
          disabled: ["skipped-by-cfg"]
        },
        plugins: [
          { id: "commands" },
          { id: "dialog-selector" },
          { id: "policy-readonly", config: { allowedTools: ["custom_fn"] } },
          { id: "tools" },
          { id: "plugin-manager" }
        ]
      };

      const rt1 = await startFromAppConfig(config, {
        includeCli: false,
        silentLogger: true,
        rootDir: dir
      });

      const mgr1 = rt1.getService(PluginManagerKey);
      const cmds1 = rt1.getService(CommandRegistryKey);
      const dialog1 = rt1.getService(DialogServiceKey);

      assert.equal(mgr1.getPlugin("custom-tool")?.state, "active");
      assert.equal(mgr1.getPlugin("skipped-by-cfg")?.state, "disabled");
      assert.equal(mgr1.getPlugin("broken-mod")?.state, "load_error");
      assert.ok(rt1.getService(ToolRegistryKey).get("custom_fn"));

      // 核心插件受保护，不可直接禁用
      await assert.rejects(() => mgr1.disablePlugin("commands"), /受保护/);

      // 通过 /plugins disable 禁用 custom-tool，工具立即卸载
      const { io } = createTestIo();
      assert.equal(await cmds1.execute("/plugins disable custom-tool", dir, io), true);
      assert.equal(mgr1.getPlugin("custom-tool")?.enabled, false);
      assert.equal(mgr1.getPlugin("custom-tool")?.state, "disabled");
      assert.equal(rt1.getService(ToolRegistryKey).get("custom_fn"), undefined);

      // 打开 /plugins 弹窗并按 s 重扫 + Enter 切换
      assert.equal(await cmds1.execute("/plugins", dir, io), true);
      assert.equal(dialog1.isModalOpen(), true);
      dialog1.closeModal();

      await rt1.shutdown();

      // 重启后应记住 custom-tool 已被持久化禁用
      const rt2 = await startFromAppConfig(config, {
        includeCli: false,
        silentLogger: true,
        rootDir: dir
      });
      const mgr2 = rt2.getService(PluginManagerKey);
      assert.equal(mgr2.getPlugin("custom-tool")?.enabled, false);
      assert.equal(mgr2.getPlugin("custom-tool")?.state, "disabled");
      assert.equal(rt2.getService(ToolRegistryKey).get("custom_fn"), undefined);

      // 磁盘更新后重新启用 + 热重载生效
      await writeFile(
        join(pluginsDir, "custom-tool.ts"),
        [
          `import { PLUGIN_API_VERSION, ToolRegistryKey } from ${JSON.stringify(sdkPath)};`,
          `export default {`,
          `  id: "custom-tool",`,
          `  version: "1.1.0",`,
          `  apiVersion: PLUGIN_API_VERSION,`,
          `  requires: [ToolRegistryKey],`,
          `  activate(ctx) {`,
          `    ctx.onDispose(ctx.get(ToolRegistryKey).register({`,
          `      name: "custom_fn",`,
          `      description: "v2",`,
          `      parameters: { type: "object", properties: {} },`,
          `      async execute() { return "v2"; }`,
          `    }));`,
          `  }`,
          `};`
        ].join("\n"),
        "utf-8"
      );

      await mgr2.enablePlugin("custom-tool");
      assert.equal(mgr2.getPlugin("custom-tool")?.version, "1.1.0");
      const exec2 = await rt2.getService(ToolExecutorKey).execute({
        id: "t2",
        name: "custom_fn",
        rawArguments: "{}"
      });
      assert.equal(exec2.output, "v2");

      // 新增插件后可通过 mountExternalPlugin / rescanLocalPlugins 热挂载
      await writeFile(
        join(pluginsDir, "new-later.ts"),
        [
          `import { PLUGIN_API_VERSION, ToolRegistryKey } from ${JSON.stringify(sdkPath)};`,
          `export default {`,
          `  id: "new-later",`,
          `  version: "1.0.0",`,
          `  apiVersion: PLUGIN_API_VERSION,`,
          `  requires: [ToolRegistryKey],`,
          `  activate(ctx) {`,
          `    ctx.onDispose(ctx.get(ToolRegistryKey).register({`,
          `      name: "later_fn",`,
          `      description: "later",`,
          `      parameters: { type: "object", properties: {} },`,
          `      async execute() { return "later"; }`,
          `    }));`,
          `  }`,
          `};`
        ].join("\n"),
        "utf-8"
      );

      const scan = await mgr2.rescanLocalPlugins();
      assert.ok(scan.discoveredIds.includes("new-later"));
      assert.ok(rt2.getService(ToolRegistryKey).get("later_fn"));

      await rt2.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("允许工作区内 ..plugins 目录并跳过指向工作区外的符号链接插件", async () => {
    const { scanLocalPluginFiles } = await import("../../src/runtime/plugin-discovery.ts");
    const dir = await mkdtemp(join(tmpdir(), "lineda-disc-sec-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "lineda-disc-out-"));
    try {
      const doubleDotDir = join(dir, "..plugins");
      await mkdir(doubleDotDir, { recursive: true });
      await writeFile(join(doubleDotDir, "valid.ts"), "export default {};", "utf-8");
      await writeFile(join(outsideDir, "evil.ts"), "export default {};", "utf-8");

      let symlinkCreated = false;
      try {
        await symlink(join(outsideDir, "evil.ts"), join(doubleDotDir, "evil-link.ts"));
        symlinkCreated = true;
      } catch {
        // Windows 非管理员/未开启开发者模式时可能返回 EPERM，跳过符号链接子断言
      }

      const result = await scanLocalPluginFiles({ rootDir: dir, dirs: ["..plugins"] });
      assert.ok(result.candidates.some((c) => c.fallbackId === "valid"));
      if (symlinkCreated) {
        assert.equal(
          result.candidates.some((c) => c.fallbackId === "evil-link"),
          false
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});
