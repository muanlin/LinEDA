/**
 * LinEDA - 工作区安全删除工具插件 (tool-files-delete)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { TaskPlanServiceKey, ToolRegistryKey } from "../contracts/services.ts";
import { createDeletePathTool } from "../tools/files-delete.ts";

export interface FilesDeletePluginConfig {
  rootDir: string;
}

export function createFilesDeleteToolPlugin(): PluginDefinition<FilesDeletePluginConfig> {
  return {
    id: "tool-files-delete",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [TaskPlanServiceKey],

    validateConfig(raw: unknown): FilesDeletePluginConfig {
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
          createDeletePathTool({
            rootDir: config.rootDir,
            onFileDeleted: taskPlan ? (change) => taskPlan.recordFileChange(change) : undefined
          })
        )
      );
    }
  };
}
