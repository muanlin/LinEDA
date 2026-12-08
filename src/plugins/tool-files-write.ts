/**
 * LinEDA - 受控文件写入工具插件 (tool-files-write)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { TaskPlanServiceKey, ToolRegistryKey } from "../contracts/services.ts";
import { createWriteFileTool } from "../tools/files-write.ts";

export interface FilesWritePluginConfig {
  rootDir: string;
}

export function createFilesWriteToolPlugin(): PluginDefinition<FilesWritePluginConfig> {
  return {
    id: "tool-files-write",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [TaskPlanServiceKey],

    validateConfig(raw: unknown): FilesWritePluginConfig {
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
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);
      ctx.onDispose(
        registry.register(
          createWriteFileTool({
            rootDir: config.rootDir,
            onFileWritten: taskPlan ? (change) => taskPlan.recordFileChange(change) : undefined
          })
        )
      );
    }
  };
}
