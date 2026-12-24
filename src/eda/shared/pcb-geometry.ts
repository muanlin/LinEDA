/** PCB 布线、回读与离线 DRC 共用的铜层和距离计算（mil）。 */
import { mmToMil } from "../eprj3/units.ts";
import type { DesignSpec, BoundingBox2D, Eprj3PadGeometry, Eprj3PcbGeometry, Eprj3PcbSlotGeometry } from "../contracts/eda.ts";

export function boardCornerRadiusMil(spec: DesignSpec): number {
  const radius = spec.board.cornerRadiusMm ?? 2;
  return mmToMil(Math.min(radius, spec.board.widthMm / 2, spec.board.heightMm / 2));
}

/** 圆角矩形内的有符号净距。最靠近板角的包围盒顶点决定最小余量。 */
export function boardEdgeGap(box: BoundingBox2D, edge: BoundingBox2D, radius = 0): number {
  const x = Math.min(box.minX - edge.minX, edge.maxX - box.maxX);
  const y = Math.min(box.minY - edge.minY, edge.maxY - box.maxY);
  return radius > 0 && x < radius && y < radius ? radius - Math.hypot(radius - x, radius - y) : Math.min(x, y);
}

const THERMAL_PAD_NUM_RE = /^(ep|pad|thermal|gnd_pad|0|9|17|25|33)$/i;
const GND_NET_RE = /^(a|p|d)?gnd(\d*|_.*)?$|^vss(\d*|_.*)?$/i;

export function isGroundNet(net: string): boolean {
  return GND_NET_RE.test(net);
}

/** 只有唯一地网、无既有铺铜且没有底面贴装时才规划双面地平面。 */
export function plannedGroundNet(board: Eprj3PcbGeometry): string | undefined {
  if (board.hasBottomLayerComponents || board.hasPours) return;
  const nets = new Set(board.components.flatMap(c => c.pads.flatMap(p =>
    p.netName && isGroundNet(p.netName) ? [p.netName] : [])));
  return nets.size === 1 ? [...nets][0] : undefined;
}

export function classifyThermalPad(pad: Eprj3PadGeometry, area: number): boolean {
  return (THERMAL_PAD_NUM_RE.test(pad.number) && area >= 2500) ||
    (area >= 4000 && pad.netName !== undefined && isGroundNet(pad.netName));
}

export function layersInteract(layerA: number, layerB: number): boolean {
  // 嘉立创官方通孔多层焊盘为 layerId 12 (MULTI)，兼容旧预设 11，均与顶/底层发生铜层交互
  return layerA === layerB || layerA === 11 || layerB === 11 || layerA === 12 || layerB === 12;
}

export function pointToAabbDist(px: number, py: number, box: BoundingBox2D): number {
  const dx = Math.max(0, Math.max(box.minX - px, px - box.maxX));
  const dy = Math.max(0, Math.max(box.minY - py, py - box.maxY));
  return Math.hypot(dx, dy);
}

export function pointToSegmentDist(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) {
    return Math.hypot(px - x1, py - y1);
  }
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function segmentsIntersect(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number
): boolean {
  const ccw = (p1x: number, p1y: number, p2x: number, p2y: number, p3x: number, p3y: number): number =>
    (p2x - p1x) * (p3y - p1y) - (p2y - p1y) * (p3x - p1x);
  const d1 = ccw(ax1, ay1, ax2, ay2, bx1, by1);
  const d2 = ccw(ax1, ay1, ax2, ay2, bx2, by2);
  const d3 = ccw(bx1, by1, bx2, by2, ax1, ay1);
  const d4 = ccw(bx1, by1, bx2, by2, ax2, ay2);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  return false;
}

export function segmentToSegmentDist(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number
): number {
  if (segmentsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2)) {
    return 0;
  }
  return Math.min(
    pointToSegmentDist(ax1, ay1, bx1, by1, bx2, by2),
    pointToSegmentDist(ax2, ay2, bx1, by1, bx2, by2),
    pointToSegmentDist(bx1, by1, ax1, ay1, ax2, ay2),
    pointToSegmentDist(bx2, by2, ax1, ay1, ax2, ay2)
  );
}

/** 精确计算线段到轴对齐矩形 AABB 的最短距离 */
export function segmentToAabbDist(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: BoundingBox2D
): number {
  if (
    (x1 >= box.minX && x1 <= box.maxX && y1 >= box.minY && y1 <= box.maxY) ||
    (x2 >= box.minX && x2 <= box.maxX && y2 >= box.minY && y2 <= box.maxY)
  ) {
    return 0;
  }
  const edges: readonly (readonly [number, number, number, number])[] = [
    [box.minX, box.minY, box.maxX, box.minY],
    [box.maxX, box.minY, box.maxX, box.maxY],
    [box.maxX, box.maxY, box.minX, box.maxY],
    [box.minX, box.maxY, box.minX, box.minY]
  ];
  let best = Number.POSITIVE_INFINITY;
  for (const [ex1, ey1, ex2, ey2] of edges) {
    const d = segmentToSegmentDist(x1, y1, x2, y2, ex1, ey1, ex2, ey2);
    if (d < best) best = d;
  }
  return best;
}

/** 轴对齐走线直接计算区间距离，斜线按矩形四条边精确检查。 */
export function routeSegmentToAabbDist(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: BoundingBox2D
): number {
  // 对轴对齐线段与 AABB 做精确距离计算
  const isHoriz = y1 === y2;
  const isVert = x1 === x2;
  if (isHoriz) {
    const sMinX = Math.min(x1, x2);
    const sMaxX = Math.max(x1, x2);
    const dx = sMaxX < box.minX ? box.minX - sMaxX : sMinX > box.maxX ? sMinX - box.maxX : 0;
    const dy = y1 < box.minY ? box.minY - y1 : y1 > box.maxY ? y1 - box.maxY : 0;
    return Math.hypot(dx, dy);
  }
  if (isVert) {
    const sMinY = Math.min(y1, y2);
    const sMaxY = Math.max(y1, y2);
    const dx = x1 < box.minX ? box.minX - x1 : x1 > box.maxX ? x1 - box.maxX : 0;
    const dy = sMaxY < box.minY ? box.minY - sMaxY : sMinY > box.maxY ? sMinY - box.maxY : 0;
    return Math.hypot(dx, dy);
  }
  return segmentToAabbDist(x1, y1, x2, y2, box);
}

export function segmentToSlotDist(
  x1: number, y1: number, x2: number, y2: number, { circle, bbox }: Eprj3PcbSlotGeometry
): number {
  if (!circle) return routeSegmentToAabbDist(x1, y1, x2, y2, bbox);
  return Math.max(0, pointToSegmentDist(circle.center.x, circle.center.y, x1, y1, x2, y2) - circle.radiusMil);
}

/** 计算走线线段欧几里得长度（mil）。 */
export function trackSegmentLength(
  t: { readonly start: { readonly x: number; readonly y: number }; readonly end: { readonly x: number; readonly y: number } }
): number {
  return Math.hypot(t.end.x - t.start.x, t.end.y - t.start.y);
}

/** 0.1 mil 精度坐标量化键，用于共线/节点索引对齐。 */
export function quantizedPointKey(x: number, y: number, scale = 10): string {
  return `${Math.round(x * scale)},${Math.round(y * scale)}`;
}
