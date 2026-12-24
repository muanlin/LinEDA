import type { ToolDefinition } from "lincode/sdk";

// 只有工具提供者明确声明可委派的查询才能进入隔离角色。普通只读工具仍可能读取其他会话。
export const referenceQuery = { readOnly: true, roleScope: "reference" } as const;
export const projectQuery = { readOnly: true, roleScope: "project" } as const;

export function queryScope(tool: ToolDefinition) {
  const meta = tool.metadata;
  if (meta?.readOnly !== true || !("roleScope" in meta)) return;
  if (meta.roleScope === "reference" || meta.roleScope === "project") return meta.roleScope;
}
