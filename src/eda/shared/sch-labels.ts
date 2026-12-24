import type { BoundingBox2D, DesignSchGroupBoxSpec } from "../contracts/eda.ts";
import { symbolBoxOnSheet } from "../eprj3/units.ts";

type SheetPoint = readonly [number, number];
interface NamedSheetWire {
  readonly sheet: string;
  readonly net?: string | undefined;
  readonly points: readonly SheetPoint[];
}

/** 合并同页同网的连续线段，保留引脚、旗标及分叉处的连接点。 */
export function simplifySheetWires(
  wires: readonly NamedSheetWire[],
  terminals: ReadonlyMap<string, readonly SheetPoint[]>
): NamedSheetWire[] {
  const result: NamedSheetWire[] = [];
  const groups = new Map<string, NamedSheetWire[]>();
  for (const wire of wires) {
    if (!wire.net) { result.push(wire); continue; }
    const key = JSON.stringify([wire.sheet, wire.net]);
    const group = groups.get(key) ?? [];
    group.push(wire);
    groups.set(key, group);
  }
  const keyOf = ([x, y]: SheetPoint): string => `${x},${y}`;
  for (const group of groups.values()) {
    const first = group[0]!;
    const protectedPoints = terminals.get(first.sheet) ?? [];
    const points = [...group.flatMap((w) => w.points), ...protectedPoints];
    const protectedKeys = new Set(protectedPoints.map(keyOf));
    const edges = new Map<string, readonly [SheetPoint, SheetPoint]>();
    for (const wire of group) {
      for (let i = 0; i + 1 < wire.points.length; i++) {
        const a = wire.points[i]!;
        const b = wire.points[i + 1]!;
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const length2 = dx * dx + dy * dy;
        if (length2 < 0.01) continue;
        const cuts = new Map<string, { point: SheetPoint; t: number }>();
        for (const p of points) {
          const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / length2;
          const distance = Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / Math.sqrt(length2);
          if (t >= 0 && t <= 1 && distance < 0.01) cuts.set(keyOf(p), { point: p, t });
        }
        const ordered = [...cuts.values()].sort((u, v) => u.t - v.t).map((c) => c.point);
        for (let j = 0; j + 1 < ordered.length; j++) {
          const p = ordered[j]!;
          const q = ordered[j + 1]!;
          const key = [keyOf(p), keyOf(q)].sort().join("|");
          edges.set(key, [p, q]);
        }
      }
    }
    const adjacency = new Map<string, string[]>();
    for (const [key, [a, b]] of edges) {
      for (const p of [a, b]) {
        const list = adjacency.get(keyOf(p)) ?? [];
        list.push(key);
        adjacency.set(keyOf(p), list);
      }
    }
    const used = new Set<string>();
    const walk = (start: SheetPoint, edge: string): SheetPoint[] => {
      const path: SheetPoint[] = [start];
      let current = start;
      let nextEdge: string | undefined = edge;
      while (nextEdge && !used.has(nextEdge)) {
        used.add(nextEdge);
        const [a, b] = edges.get(nextEdge)!;
        current = keyOf(a) === keyOf(current) ? b : a;
        if (path.length >= 2) {
          const prev = path[path.length - 2]!;
          const mid = path[path.length - 1]!;
          const ux = mid[0] - prev[0], uy = mid[1] - prev[1];
          const vx = current[0] - mid[0], vy = current[1] - mid[1];
          if (Math.abs(ux * vy - uy * vx) < 0.0001 && ux * vx + uy * vy > 0) path.pop();
        }
        path.push(current);
        const incident = adjacency.get(keyOf(current)) ?? [];
        if (incident.length !== 2 || protectedKeys.has(keyOf(current))) break;
        nextEdge = incident.find((k) => !used.has(k));
      }
      return path;
    };
    for (const [key, [a, b]] of edges) {
      if (used.has(key)) continue;
      const terminal = [a, b].find((p) => (adjacency.get(keyOf(p))?.length ?? 0) !== 2 || protectedKeys.has(keyOf(p)));
      if (!terminal) continue;
      const path = walk(terminal, key);
      result.push({ sheet: first.sheet, net: first.net, points: path });
    }
    for (const [key, [a]] of edges) {
      if (!used.has(key)) result.push({ sheet: first.sheet, net: first.net, points: walk(a, key) });
    }
  }
  return result;
}

/** 原理图 10 mil 单位。生成、精修和 L007 使用相同的文字占位估计。 */
export function estimateLabelBox(
  x: number, y: number, text: string, align: string, rotation = 0
): BoundingBox2D {
  let width = 0;
  for (const char of text) width += /[\u2e80-\u9fff\uff01-\uff60]/u.test(char) ? 10 : 5.2;
  width = Math.max(12, width);
  const a = align.toUpperCase();
  const minX = a.startsWith("LEFT") ? 0 : a.startsWith("RIGHT") ? -width : -width / 2;
  const minY = a.endsWith("TOP") ? -10 : a.endsWith("BOTTOM") ? 0 : -5;
  const box = { minX, minY, maxX: minX + width, maxY: minY + 10 };
  if (rotation) return symbolBoxOnSheet(box, { x, y, rotation });
  return { minX: x + minX, maxX: x + box.maxX, minY: y + minY, maxY: y + box.maxY };
}

export function groupLabelObstacles(group: DesignSchGroupBoxSpec): BoundingBox2D[] {
  const { x, y, width, height, title } = group;
  const maxX = x + width;
  const maxY = y + height;
  return [
    { minX: x - 2, maxX: x + 2, minY: y, maxY },
    { minX: maxX - 2, maxX: maxX + 2, minY: y, maxY },
    { minX: x, maxX, minY: y - 2, maxY: y + 2 },
    { minX: x, maxX, minY: maxY - 2, maxY: maxY + 2 },
    ...(title ? [estimateLabelBox(x + 10, maxY - 15, title, "LEFT_BOTTOM")] : [])
  ];
}

/** 翻转显示对齐方向避让元件本体与相邻标签，支持 LEFT/RIGHT/CENTER 对齐且优先零碰撞、次选最小碰撞数。 */
export function chooseNetLabelAlign(
  x: number, y: number, value: string, align: string, obstacles: readonly BoundingBox2D[]
): string {
  const upper = align.toUpperCase();
  const [side, vertical] = upper.split("_");
  const candidates: string[] = [upper];
  if ((side === "LEFT" || side === "RIGHT") && (vertical === "TOP" || vertical === "BOTTOM")) {
    const opposite = side === "LEFT" ? "RIGHT" : "LEFT";
    const flip = vertical === "TOP" ? "BOTTOM" : "TOP";
    candidates.push(`${side}_${flip}`, `${opposite}_${vertical}`, `${opposite}_${flip}`, `CENTER_${vertical}`, `CENTER_${flip}`);
  } else if (side === "CENTER") {
    candidates.push("CENTER_BOTTOM", "CENTER_TOP", "LEFT_BOTTOM", "RIGHT_BOTTOM", "LEFT_TOP", "RIGHT_TOP");
  } else {
    return align;
  }
  const unique = [...new Set(candidates)];
  let bestAlign = align;
  let bestHits = Number.POSITIVE_INFINITY;
  for (const option of unique) {
    const box = estimateLabelBox(x, y, value, option);
    let hits = 0;
    for (const o of obstacles) {
      if (box.minX < o.maxX && o.minX < box.maxX && box.minY < o.maxY && o.minY < box.maxY) {
        hits += 1;
      }
    }
    if (hits === 0) return option;
    if (hits < bestHits) {
      bestHits = hits;
      bestAlign = option;
    }
  }
  return bestAlign;
}
