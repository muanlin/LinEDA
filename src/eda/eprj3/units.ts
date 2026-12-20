/**
 * LinEDA - 双尺度坐标单位与精确二维仿射变换 (units)
 *
 * 严格隔离两套 EDA 坐标系：
 * - 原理图（SCH_PAGE / SYMBOL）：SheetUnit（1 unit = 10 mil = 0.01 inch，Y 轴向上，旋转逆时针为正）
 * - PCB（PCB / FOOTPRINT）：PcbMil（1 unit = 1 mil = 0.0254 mm，旋转逆时针为正）
 */

import type {
  BoundingBox2D,
  PcbMil,
  PcbPoint,
  SheetPoint,
  SheetUnit
} from "../contracts/eda.ts";

const MIL_PER_MM = 1000 / 25.4;
const MIL_PER_SHEET_UNIT = 10;

/** 消除浮点尾差（默认保留 4 位小数） */
export function roundCoord(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function asSheetUnit(value: number): SheetUnit {
  if (!Number.isFinite(value)) {
    throw new RangeError(`非法原理图坐标数值: ${String(value)}`);
  }
  return roundCoord(value) as SheetUnit;
}

export function asPcbMil(value: number): PcbMil {
  if (!Number.isFinite(value)) {
    throw new RangeError(`非法 PCB mil 坐标数值: ${String(value)}`);
  }
  return roundCoord(value) as PcbMil;
}

export function sheetPoint(x: number, y: number): SheetPoint {
  return { x: asSheetUnit(x), y: asSheetUnit(y) };
}

export function pcbPoint(x: number, y: number): PcbPoint {
  return { x: asPcbMil(x), y: asPcbMil(y) };
}

export function mmToMil(mm: number): PcbMil {
  return asPcbMil(mm * MIL_PER_MM);
}

export function milToMm(mil: PcbMil | number): number {
  return roundCoord(mil / MIL_PER_MM, 4);
}

export function sheetUnitToMil(unit: SheetUnit): PcbMil {
  return asPcbMil(unit * MIL_PER_SHEET_UNIT);
}

export function milToSheetUnit(mil: PcbMil): SheetUnit {
  return asSheetUnit(mil / MIL_PER_SHEET_UNIT);
}

/** 将角度归一化到 [0, 360) */
export function normalizeAngleDeg(angleDeg: number): number {
  if (!Number.isFinite(angleDeg)) {
    return 0;
  }
  const mod = angleDeg % 360;
  const normalized = mod < 0 ? mod + 360 : mod;
  return Object.is(normalized, -0) ? 0 : normalized;
}

/** 逆时针（CCW）二维旋转，对 90° 整数倍使用精确整数三角值避免浮点误差 */
export function rotateCcw2D(
  x: number,
  y: number,
  angleDeg: number
): { readonly x: number; readonly y: number } {
  const norm = normalizeAngleDeg(angleDeg);
  if (norm === 0) return { x: roundCoord(x), y: roundCoord(y) };
  if (norm === 90) return { x: roundCoord(-y), y: roundCoord(x) };
  if (norm === 180) return { x: roundCoord(-x), y: roundCoord(-y) };
  if (norm === 270) return { x: roundCoord(y), y: roundCoord(-x) };

  const rad = (norm * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: roundCoord(x * cos - y * sin),
    y: roundCoord(x * sin + y * cos)
  };
}

/**
 * 将符号局部引脚坐标变换到原理图页绝对坐标（SheetUnit, Y-up, CCW）。
 * 镜像约定：先沿局部 Y 轴水平镜像（x -> -x），再逆时针旋转并平移至器件原点。
 */
export function symbolPinToSheet(
  origin: SheetPoint,
  local: SheetPoint,
  rotationDeg: number,
  isMirror = false
): SheetPoint {
  const mx = isMirror ? -local.x : local.x;
  const rotated = rotateCcw2D(mx, local.y, rotationDeg);
  return sheetPoint(origin.x + rotated.x, origin.y + rotated.y);
}

/**
 * 将封装局部焊盘坐标变换到 PCB 绝对坐标（PcbMil, CCW）。
 * 底层贴装器件（layerId === 2）按水平镜像近似换算，并由调用方显式标记需客户端 DRC 复核。
 */
export function footprintPadToPcb(
  origin: PcbPoint,
  local: PcbPoint,
  angleDeg: number,
  layerId = 1
): PcbPoint {
  const mx = layerId === 2 ? -local.x : local.x;
  const rotated = rotateCcw2D(mx, local.y, angleDeg);
  return pcbPoint(origin.x + rotated.x, origin.y + rotated.y);
}

/** 旋转焊盘轴对齐外框，单位 mil。叠加封装角与焊盘局部角。 */
export function padBounds(
  center: PcbPoint, width: number, height: number, angleDeg: number
): BoundingBox2D {
  const rad = normalizeAngleDeg(angleDeg) * Math.PI / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const dx = (width * cos + height * sin) / 2;
  const dy = (height * cos + width * sin) / 2;
  return { minX: center.x - dx, minY: center.y - dy, maxX: center.x + dx, maxY: center.y + dy };
}

export function aabbGap(a: BoundingBox2D, b: BoundingBox2D): number {
  const dx = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const dy = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
  return Math.hypot(dx, dy);
}

/** 把库符号外框变换到图页，保留偏心原点、旋转和镜像。 */
export function symbolBoxOnSheet(
  box: BoundingBox2D,
  place: { x: number; y: number; rotation?: number | undefined; isMirror?: boolean | undefined }
): BoundingBox2D {
  const origin = sheetPoint(place.x, place.y);
  return computeBBox([box.minX, box.maxX].flatMap((x) => [box.minY, box.maxY].map((y) =>
    symbolPinToSheet(origin, sheetPoint(x, y), place.rotation ?? 0, place.isMirror))));
}

/** 计算二维点集的轴对齐包围盒（AABB） */
export function computeBBox(
  points: readonly { readonly x: number; readonly y: number }[],
  fallback?: { readonly x: number; readonly y: number }
): BoundingBox2D {
  if (points.length === 0) {
    const fx = fallback?.x ?? 0;
    const fy = fallback?.y ?? 0;
    return { minX: roundCoord(fx), minY: roundCoord(fy), maxX: roundCoord(fx), maxY: roundCoord(fy) };
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const pt of points) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  return {
    minX: roundCoord(minX),
    minY: roundCoord(minY),
    maxX: roundCoord(maxX),
    maxY: roundCoord(maxY)
  };
}
