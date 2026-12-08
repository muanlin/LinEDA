/**
 * LinEDA - 工具参数摘要计算辅助
 *
 * 为策略与审批插件提供确定性的参数 SHA-256 绑定摘要，避免插件间相互导入实现。
 */

import { createHash } from "node:crypto";

export function computeArgsHash(toolName: string, args: Record<string, unknown>): string {
  const canonical = JSON.stringify({ toolName, args });
  return createHash("sha256").update(canonical).digest("hex");
}
