/**
 * LinEDA - 只读文件工具插件 (tool-files-read)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ToolRegistryKey } from "../contracts/services.ts";
import { createListFilesTool, createReadFileTool } from "../tools/files-read.ts";

export interface FilesReadPluginConfig {
  rootDir: string;
}

export function createFilesReadToolPlugin(): PluginDefinition<FilesReadPluginConfig> {
  return {
    id: "tool-files-read",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    validateConfig(raw: unknown): FilesReadPluginConfig {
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
      ctx.onDispose(registry.register(createListFilesTool({ rootDir: config.rootDir })));
      ctx.onDispose(registry.register(createReadFileTool({ rootDir: config.rootDir })));
    }
  };
}
