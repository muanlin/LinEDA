/**
 * LinEDA - 默认拒绝审批端口插件 (approval-deny)
 *
 * 用于无交互环境或测试默认拒绝行为：所有需要人类确认的操作一律返回 false。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ApprovalPortKey } from "../contracts/services.ts";

export function createDenyApprovalPlugin(): PluginDefinition {
  return {
    id: "approval-deny",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ApprovalPortKey],

    activate(ctx) {
      ctx.provide(ApprovalPortKey, {
        async requestApproval(): Promise<boolean> {
          return false;
        }
      });
    }
  };
}
