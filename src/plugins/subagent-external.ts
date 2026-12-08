/**
 * LinEDA - P15-2 外部编码 Agent 子代理插件 (subagent-external)
 *
 * 读取配置中的外部 CLI Agent 列表，注册为 SubagentServiceKey 后端，
 * 并在停机或卸载时自动注销。
 */

import { resolve } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { SandboxServiceKey, SubagentServiceKey } from "../contracts/services.ts";
import {
  createExternalSubagentBackend,
  type ExternalAgentDriver,
  type ExternalAgentProfileConfig
} from "../subagent/external-adapters.ts";

export interface ExternalSubagentPluginConfig {
  rootDir: string;
  agents: ExternalAgentProfileConfig[];
}

const VALID_DRIVERS = new Set<ExternalAgentDriver>(["claude-code", "codex", "generic-cli"]);

function parseProfile(raw: unknown, idx: number): ExternalAgentProfileConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`subagent-external agents[${idx}] 必须是对象`);
  }
  const r = raw as Record<string, unknown>;
  const id = typeof r["id"] === "string" ? r["id"].trim() : "";
  if (!id || id === "builtin") {
    throw new Error(`subagent-external agents[${idx}].id 非法或不能为 'builtin'`);
  }
  const driver = r["driver"];
  if (typeof driver !== "string" || !VALID_DRIVERS.has(driver as ExternalAgentDriver)) {
    throw new Error(`subagent-external agents[${idx}].driver 必须是 claude-code | codex | generic-cli`);
  }
  const command = typeof r["command"] === "string" ? r["command"].trim() : "";
  if (!command) {
    throw new Error(`subagent-external agents[${idx}].command 必须是非空字符串`);
  }

  const args = Array.isArray(r["args"])
    ? r["args"].filter((a): a is string => typeof a === "string")
    : undefined;
  const extraEnvKeys = Array.isArray(r["extraEnvKeys"])
    ? r["extraEnvKeys"].filter((k): k is string => typeof k === "string")
    : undefined;

  return {
    id,
    displayName: typeof r["displayName"] === "string" ? r["displayName"] : undefined,
    driver: driver as ExternalAgentDriver,
    command,
    args,
    extraEnvKeys,
    readOnly: r["readOnly"] === true,
    timeoutMs:
      typeof r["timeoutMs"] === "number" && r["timeoutMs"] > 0 ? r["timeoutMs"] : undefined,
    maxOutputBytes:
      typeof r["maxOutputBytes"] === "number" && r["maxOutputBytes"] > 0
        ? r["maxOutputBytes"]
        : undefined,
    enabled: r["enabled"] !== false
  };
}

export function createExternalSubagentPlugin(): PluginDefinition<ExternalSubagentPluginConfig> {
  return {
    id: "subagent-external",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [SubagentServiceKey],
    optionalRequires: [SandboxServiceKey],

    validateConfig(raw: unknown): ExternalSubagentPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? resolve(r["rootDir"])
          : process.cwd();
      const rawAgents = Array.isArray(r["agents"]) ? r["agents"] : [];
      const agents = rawAgents.map((item, idx) => parseProfile(item, idx));
      const seen = new Set<string>();
      for (const a of agents) {
        if (seen.has(a.id)) {
          throw new Error(`subagent-external 存在重复的 agent id: '${a.id}'`);
        }
        seen.add(a.id);
      }
      return { rootDir, agents };
    },

    activate(ctx, config) {
      const subagentService = ctx.get(SubagentServiceKey);
      for (const profile of config.agents) {
        if (profile.enabled === false) {
          continue;
        }
        const backend = createExternalSubagentBackend(profile, config.rootDir);
        ctx.onDispose(subagentService.registerBackend(backend));
      }
    }
  };
}
