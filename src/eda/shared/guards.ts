/**
 * LinEDA - 全仓共享运行时类型守卫与几何小工具 (guards)
 *
 * 集中收敛各模块重复定义的 `isRecord` / `readStr` / `readNum` / `errorCodeOf` 与线段点判定，
 * 严格遵循零 `any` 与边界 `unknown` 运行时校验约束。
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function readStr(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === "string" && val.trim() !== "" ? val.trim() : undefined;
}

export function readNum(obj: Record<string, unknown>, key: string, fallback = 0): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

export function pointOnSegment2D(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  eps: number
): boolean {
  if (
    px < Math.min(x1, x2) - eps ||
    px > Math.max(x1, x2) + eps ||
    py < Math.min(y1, y2) - eps ||
    py > Math.max(y1, y2) + eps
  ) {
    return false;
  }
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    return Math.hypot(px - x1, py - y1) <= eps;
  }
  const cross = Math.abs((px - x1) * dy - (py - y1) * dx) / len;
  return cross <= eps;
}
