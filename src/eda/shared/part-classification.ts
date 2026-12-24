/**
 * LinEDA - 器件分类、立创编号与生命周期统一识别器 (part-classification)
 *
 * 消除 `cli/library.ts`、`design/part-identity-gate.ts`、`design/edge-access.ts` 与
 * `verify/intent-netlist.ts` 之间重复维护的器件分类正则漂移。
 */

export const SIDE_ENTRY_CONN_RE =
  /(?:卧贴|侧插|弯插|水平贴|right[\s_-]?angle|side[\s_-]?entry|[-_](?:wt|wb)\b|type[\s_-]?c|usb[\s_-]?c|micro[\s_-]?usb)/i;

export const VERTICAL_CONN_RE =
  /(?:立贴|立插|直插|顶插|vertical|[-_](?:lt|vt|s)\b)/i;

const LCSC_ID_RE = /^C\d{3,}$/i;
/** 嘉立创官方文档明确提示：模糊搜索会返回社区伪编号（如 C99xxxxxxx），非立创商城真实可购件 */
export const PSEUDO_LCSC_RE = /^C99\d{5,}$/i;

const LIFECYCLE_FLAG_RE = /停产|已下架|不推荐.*新设计|\b(?:EOL|NRND|obsolete|discontinued)\b/i;

export function isOfficialLcscId(id: string | undefined): boolean {
  if (!id) return false;
  const trimmed = id.trim();
  return LCSC_ID_RE.test(trimmed) && !PSEUDO_LCSC_RE.test(trimmed);
}

/** 基于官方库商品名称/描述识别停产或不推荐新设计风险，绝不臆测现货状态 */
export function classifyPartLifecycle(text: string | undefined): "flagged" | "unreported" | "unknown" {
  const clean = text?.trim() ?? "";
  if (!clean) return "unknown";
  return LIFECYCLE_FLAG_RE.test(clean) ? "flagged" : "unreported";
}

export function isSideEntryConnectorText(text: string): boolean {
  return SIDE_ENTRY_CONN_RE.test(text) && !VERTICAL_CONN_RE.test(text);
}

export function isPassiveRef(ref: string): boolean {
  return /^[RCL](?:\d|_)/i.test(ref.trim());
}
