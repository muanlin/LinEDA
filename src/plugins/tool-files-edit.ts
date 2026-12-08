/**
 * LinEDA - 局部精确编辑工具插件 (tool-files-edit)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { TaskPlanServiceKey, ToolRegistryKey } from "../contracts/services.ts";
import { createEditFileTool } from "../tools/files-edit.ts";

export interface FilesEditPluginConfig {
  rootDir: string;
}

export function createFilesEditToolPlugin(): PluginDefinition<FilesEditPluginConfig> {
  return {
    id: "tool-files-edit",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [TaskPlanServiceKey],

    validateConfig(raw: unknown): FilesEditPluginConfig {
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
          createEditFileTool({
            rootDir: config.rootDir,
            onFileEdited: taskPlan ? (change) => taskPlan.recordFileChange(change) : undefined
          })
        )
      );
    }
  };
}
