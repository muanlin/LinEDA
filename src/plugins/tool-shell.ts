/**
 * LinEDA - 受控终端命令工具插件 (tool-shell)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { SandboxServiceKey, ToolRegistryKey } from "../contracts/services.ts";
import { createShellExecTool } from "../tools/shell-exec.ts";

export interface ShellToolPluginConfig {
  rootDir: string;
  defaultTimeoutMs?: number | undefined;
  maxTimeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
}

export function createShellToolPlugin(): PluginDefinition<ShellToolPluginConfig> {
  return {
    id: "tool-shell",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [SandboxServiceKey],

    validateConfig(raw: unknown): ShellToolPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"]
          : process.cwd();
      const defaultTimeoutMs =
        typeof r["defaultTimeoutMs"] === "number" && r["defaultTimeoutMs"] > 0
          ? r["defaultTimeoutMs"]
          : undefined;
      const maxTimeoutMs =
        typeof r["maxTimeoutMs"] === "number" && r["maxTimeoutMs"] > 0
          ? r["maxTimeoutMs"]
          : undefined;
      const maxOutputBytes =
        typeof r["maxOutputBytes"] === "number" && r["maxOutputBytes"] > 0
          ? r["maxOutputBytes"]
          : undefined;
      return { rootDir, defaultTimeoutMs, maxTimeoutMs, maxOutputBytes };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const sandbox = ctx.getOptional(SandboxServiceKey);
      ctx.onDispose(
        registry.register(
          createShellExecTool({
            rootDir: config.rootDir,
            defaultTimeoutMs: config.defaultTimeoutMs,
            maxTimeoutMs: config.maxTimeoutMs,
            maxOutputBytes: config.maxOutputBytes,
            sandbox
          })
        )
      );
    }
  };
}
