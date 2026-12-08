/**
 * LinEDA - 只读权限策略插件 (policy-readonly)
 *
 * 默认拒绝未知或未授权工具；仅放行明确允许的只读/计算工具。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { PolicyServiceKey, type PolicyDecision } from "../contracts/services.ts";

export interface ReadOnlyPolicyConfig {
  allowedTools: string[];
}

const DEFAULT_ALLOWED = ["calculator", "list_files", "read_file", "read_document", "question"];

export function createReadOnlyPolicyPlugin(): PluginDefinition<ReadOnlyPolicyConfig> {
  return {
    id: "policy-readonly",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [PolicyServiceKey],

    validateConfig(raw: unknown): ReadOnlyPolicyConfig {
      if (typeof raw === "object" && raw !== null && "allowedTools" in raw) {
        const list = (raw as { allowedTools: unknown }).allowedTools;
        if (Array.isArray(list) && list.every((x) => typeof x === "string")) {
          return { allowedTools: list };
        }
      }
      return { allowedTools: [...DEFAULT_ALLOWED] };
    },

    activate(ctx, config) {
      const allowSet = new Set(config.allowedTools);
      ctx.provide(PolicyServiceKey, {
        async evaluate(toolName: string): Promise<PolicyDecision> {
          if (allowSet.has(toolName)) {
            return { decision: "allow" };
          }
          return {
            decision: "deny",
            reason: `策略拒绝: 只读策略不允许执行工具 '${toolName}'`
          };
        }
      });
    }
  };
}
