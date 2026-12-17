#!/usr/bin/env node
/**
 * LinEDA - Node.js 24 Native SEA 单文件可执行程序入口
 *
 * 将全部 LinEDA 内置插件（EDA 域插件 + TUI Logo + 更新器）静态注册到
 * `extraBuiltinPlugins`，由 `bin/lineda.ts` 委托 `lincode/host` 装配，
 * 使单文件 `lineda.exe` 无需依赖外部 `node_modules` 或散落 JS 文件即可完整运行。
 */

import type { PluginDefinition } from "lincode/sdk";
import { createEdaCliPlugin } from "../src/eda/plugins/cli.ts";
import { createEdaEprj3Plugin } from "../src/eda/plugins/eprj3.ts";
import { createEdaJlcSkillPlugin } from "../src/eda/plugins/jlc-skill.ts";
import { createEdaLibraryPlugin } from "../src/eda/plugins/library.ts";
import { createEdaManufacturePlugin } from "../src/eda/plugins/manufacture.ts";
import { createEdaToolSearchPlugin } from "../src/eda/plugins/tool-search.ts";
import { createEdaVerifyPlugin } from "../src/eda/plugins/verify.ts";
import { createEdaWebPanelPlugin } from "../src/eda/plugins/web-panel.ts";
import { createEdaWorkflowPlugin } from "../src/eda/plugins/workflow.ts";
import linedaLogoPlugin from "../src/tui/plugins/logo.ts";
import linedaUpdaterPlugin from "../src/update/tui-plugin.ts";
import { runLinEdaMain } from "./lineda.ts";

const extraBuiltinPlugins = new Map<string, () => PluginDefinition<unknown>>([
  ["eda-eprj3", () => createEdaEprj3Plugin() as PluginDefinition<unknown>],
  ["eda-verify", () => createEdaVerifyPlugin() as PluginDefinition<unknown>],
  ["eda-cli", () => createEdaCliPlugin() as PluginDefinition<unknown>],
  ["eda-library", () => createEdaLibraryPlugin() as PluginDefinition<unknown>],
  ["eda-manufacture", () => createEdaManufacturePlugin() as PluginDefinition<unknown>],
  ["eda-tool-search", () => createEdaToolSearchPlugin() as PluginDefinition<unknown>],
  ["eda-workflow", () => createEdaWorkflowPlugin() as PluginDefinition<unknown>],
  ["eda-jlc-skill", () => createEdaJlcSkillPlugin() as PluginDefinition<unknown>],
  ["eda-web-panel", () => createEdaWebPanelPlugin() as PluginDefinition<unknown>],
  ["lineda-tui-logo", () => linedaLogoPlugin as PluginDefinition<unknown>],
  ["lineda-updater", () => linedaUpdaterPlugin as PluginDefinition<unknown>]
]);

runLinEdaMain({ extraBuiltinPlugins }).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[启动失败] ${msg}`);
  process.exitCode = 1;
});
