/**
 * LinEDA - 只读代码检索工具插件 (tool-code-search: glob / grep)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ToolRegistryKey } from "../contracts/services.ts";
import { createGlobTool, createGrepTool } from "../tools/code-search.ts";

export interface CodeSearchPluginConfig {
  rootDir: string;
}

export function createCodeSearchToolPlugin(): PluginDefinition<CodeSearchPluginConfig> {
  return {
    id: "tool-code-search",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    validateConfig(raw: unknown): CodeSearchPluginConfig {
      if (typeof raw === "object" && raw !== null && "rootDir" in raw) {
        const rootDir = (raw as { rootDir: unknown }).rootDir;
        if (typeof rootDir === "string" && rootDir.trim() !== "") {
          return { rootDir };
        }
      }
      return { rootDir: process.cwd() };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      ctx.onDispose(registry.register(createGlobTool({ rootDir: config.rootDir })));
      ctx.onDispose(registry.register(createGrepTool({ rootDir: config.rootDir })));
    }
  };
}
