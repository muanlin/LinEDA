/**
 * LinEDA - L1 本地隔离沙箱插件 (sandbox-local)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { SandboxServiceKey } from "../contracts/services.ts";
import { createLocalSandboxService } from "../tools/sandbox-local.ts";

export interface LocalSandboxPluginConfig {
  rootDir: string;
  extraEnvKeys?: readonly string[] | undefined;
  networkEnabled?: boolean | undefined;
}

export function createLocalSandboxPlugin(): PluginDefinition<LocalSandboxPluginConfig> {
  return {
    id: "sandbox-local",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [SandboxServiceKey],

    validateConfig(raw: unknown): LocalSandboxPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"]
          : process.cwd();
      return {
        rootDir,
        extraEnvKeys: Array.isArray(r["extraEnvKeys"])
          ? r["extraEnvKeys"].filter((item): item is string => typeof item === "string")
          : undefined,
        networkEnabled: typeof r["networkEnabled"] === "boolean" ? r["networkEnabled"] : undefined
      };
    },

    activate(ctx, config) {
      ctx.provide(
        SandboxServiceKey,
        createLocalSandboxService({
          rootDir: config.rootDir,
          extraEnvKeys: config.extraEnvKeys,
          networkEnabled: config.networkEnabled
        })
      );
    }
  };
}
