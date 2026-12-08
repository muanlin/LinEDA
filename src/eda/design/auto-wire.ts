/**
 * LinEDA - 确定性原理图正交布线与网络旗标引擎 (auto-wire)
 *
 * 当 `DesignSpec.sch.autoWire === true` 时运行：
 * - 信号网络（2–6 引脚同页，如 SW / FB / BOOT / EN / RT / SS）：采用 Prim 最小生成树 + 避障正交折线路由器
 *   （支持引脚外引逃逸、直连、L 形、Z 形通道偏移与绕框 C 形路径），彻底消除“全是 10mil 断头短线”的现象；
 * - 电源轨（VIN / VOUT5V / 5V / 3V3 等）与地轨（GND / PGND / AGND）：
 *   优先用局部共线/邻近总线串联并联电容与邻近同类引脚，再统一以标准向上 `power`（rotation: 0）
 *   与向下 `ground`（rotation: 0）旗标接入，布局清晰、文字零遮挡；
 * - 仅在跨页或极端拥挤被完全阻挡时才回退为方向外指的 `port` 旗标，确保 100% 无断路、无异网短路、无跨元件本体。
 */

import type {
  BoundingBox2D,
  DesignComponentSpec,
  DesignPinSpec,
  DesignSchFlagSpec,
  DesignSchPlaceSpec,
  DesignSchWireSpec,
  DesignSpec
} from "../../contracts/services/eda.ts";
import { computeBBox, roundCoord, sheetPoint, symbolPinToSheet } from "../eprj3/units.ts";
import { resolveSymbolPins } from "./presets.ts";

const GROUND_NET_RE = /^(a|p|d)?gnd(\d*|_.*)?$|^vss(\d*|_.*)?$/i;
const POWER_NET_RE =
  /^(a|p|d)?v(cc|dd|bus|in|out|bat|sys)([a-z0-9_]*)$|^\+?\d+(v\d*|v)$/i;
const CONTROL_PULL_NET_RE = /^(fb|en|rt|ss|comp|pg|p_?good|rst|reset|cc1|cc2|sda|scl)$/i;
const SNAP_EPS = 0.5;
const MAX_SIGNAL_DIRECT_SPAN = 560;
const MAX_POWER_LOCAL_BUS_SPAN = 120;
const MAX_POWER_LOCAL_BUS_Y_DIFF = 15;

interface PinRecord {
  readonly key: string;
  readonly ref: string;
  readonly pin: string;
  readonly sheet: string;
  readonly x: number;
  readonly y: number;
  readonly outwardX: number;
  readonly outwardY: number;
  readonly declaredNet?: string | undefined;
}

interface OccupiedSeg {
  readonly sheet: string;
  readonly net: string | undefined;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

interface OccupiedFlag {
  readonly sheet: string;
  readonly net: string;
  readonly x: number;
  readonly y: number;
}

interface SheetBodyBox {
  readonly sheet: string;
  readonly ref: string;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

function classifyFlagKind(netName: string): "ground" | "power" | "port" {
  if (GROUND_NET_RE.test(netName)) return "ground";
  if (POWER_NET_RE.test(netName)) return "power";
  return "port";
}

function pointOnSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): boolean {
  if (
    px < Math.min(x1, x2) - SNAP_EPS ||
    px > Math.max(x1, x2) + SNAP_EPS ||
    py < Math.min(y1, y2) - SNAP_EPS ||
    py > Math.max(y1, y2) + SNAP_EPS
  ) {
    return false;
  }
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    return Math.hypot(px - x1, py - y1) <= SNAP_EPS;
  }
  return Math.abs((px - x1) * dy - (py - y1) * dx) / len <= SNAP_EPS;
}

function orthoBoxesOverlap(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number,
  eps: number
): boolean {
  const aMinX = Math.min(ax1, ax2);
  const aMaxX = Math.max(ax1, ax2);
  const aMinY = Math.min(ay1, ay2);
  const aMaxY = Math.max(ay1, ay2);
  const bMinX = Math.min(bx1, bx2);
  const bMaxX = Math.max(bx1, bx2);
  const bMinY = Math.min(by1, by2);
  const bMaxY = Math.max(by1, by2);
  return (
    Math.max(aMinX, bMinX) <= Math.min(aMaxX, bMaxX) + eps &&
    Math.max(aMinY, bMinY) <= Math.min(aMaxY, bMaxY) + eps
  );
}

function segmentCrossesBody(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: SheetBodyBox
): boolean {
  if (box.minX >= box.maxX || box.minY >= box.maxY) {
    return false;
  }
  const isHoriz = Math.abs(y1 - y2) <= SNAP_EPS;
  const isVert = Math.abs(x1 - x2) <= SNAP_EPS;
  if (isHoriz) {
    return (
      y1 > box.minY &&
      y1 < box.maxY &&
      Math.min(x1, x2) < box.maxX &&
      Math.max(x1, x2) > box.minX
    );
  }
  if (isVert) {
    return (
      x1 > box.minX &&
      x1 < box.maxX &&
      Math.min(y1, y2) < box.maxY &&
      Math.max(y1, y2) > box.minY
    );
  }
  return orthoBoxesOverlap(x1, y1, x2, y2, box.minX, box.minY, box.maxX, box.maxY, 0);
}

function pointInsideBody(x: number, y: number, box: SheetBodyBox): boolean {
  if (box.minX >= box.maxX || box.minY >= box.maxY) {
    return false;
  }
  return x > box.minX && x < box.maxX && y > box.minY && y < box.maxY;
}

/** 简化正交折线：去除零长度点与共线中间点 */
function simplifyOrthogonalPath(
  raw: readonly (readonly [number, number])[]
): readonly (readonly [number, number])[] {
  const dedup: [number, number][] = [];
  for (const [rx, ry] of raw) {
    const x = roundCoord(rx, 2);
    const y = roundCoord(ry, 2);
    const prev = dedup[dedup.length - 1];
    if (prev && Math.abs(prev[0] - x) <= 1e-4 && Math.abs(prev[1] - y) <= 1e-4) {
      continue;
    }
    dedup.push([x, y]);
  }
  if (dedup.length <= 2) return dedup;

  const out: [number, number][] = [dedup[0]!];
  for (let i = 1; i < dedup.length - 1; i += 1) {
    const a = out[out.length - 1]!;
    const b = dedup[i]!;
    const c = dedup[i + 1]!;
    const sameX = Math.abs(a[0] - b[0]) <= 1e-4 && Math.abs(b[0] - c[0]) <= 1e-4;
    const sameY = Math.abs(a[1] - b[1]) <= 1e-4 && Math.abs(b[1] - c[1]) <= 1e-4;
    if (sameX || sameY) continue;
    out.push(b);
  }
  out.push(dedup[dedup.length - 1]!);
  return out;
}

function isStrictlyOrthogonal(path: readonly (readonly [number, number])[]): boolean {
  if (path.length < 2) return false;
  for (let i = 0; i + 1 < path.length; i += 1) {
    const [x1, y1] = path[i]!;
    const [x2, y2] = path[i + 1]!;
    if (Math.abs(x1 - x2) > 1e-3 && Math.abs(y1 - y2) > 1e-3) {
      return false;
    }
  }
  return true;
}

function pathLength(path: readonly (readonly [number, number])[]): number {
  let len = 0;
  for (let i = 0; i + 1 < path.length; i += 1) {
    len += Math.abs(path[i + 1]![0] - path[i]![0]) + Math.abs(path[i + 1]![1] - path[i]![1]);
  }
  return len;
}

function pathScore(path: readonly (readonly [number, number])[]): number {
  const len = pathLength(path);
  const bends = Math.max(0, path.length - 2);
  return len + bends * 18;
}

function isSymmetricPassiveTwoPin(
  comp: DesignComponentSpec,
  pins: readonly DesignPinSpec[]
): boolean {
  if (pins.length !== 2) return false;
  const symUpper = comp.symbol.trim().toUpperCase();
  const refUpper = comp.ref.trim().toUpperCase();
  if (/DIODE|LED|POL|ELEC|ZENER|SCHOTTKY|TVS/.test(symUpper)) return false;
  if (!/^[RCL]\d/i.test(refUpper) && symUpper !== "RES" && symUpper !== "CAP" && symUpper !== "IND") {
    return false;
  }
  const p0 = pins[0]!;
  const p1 = pins[1]!;
  const names = `${p0.name}|${p1.name}`.toUpperCase();
  if (/(^|\|)[AK+\-](\||$)/.test(names)) return false;
  // 仅自动旋转关于原点对称的两脚件，防止改变器件视觉中心
  return Math.abs(p0.x + p1.x) <= 2 && Math.abs(p0.y + p1.y) <= 2;
}

/**
 * 纯 autoWire 模式下自动规范对称无极性两脚件（R/C/L）的旋转朝向：
 * - 去耦电容、下拉/上拉电阻、反馈分压电阻 -> 竖直摆放，高电位（电源/信号）朝上、地/低电位朝下；
 * - 功率电感与水平串联无源件 -> 水平摆放，且按对端网络平均 X 坐标对齐左进右出，杜绝“口字形大环”与交叉绕线。
 */
function autoOrientPassivePlaces(
  spec: DesignSpec,
  compByRef: ReadonlyMap<string, DesignComponentSpec>,
  declaredNetByRefPin: ReadonlyMap<string, string>
): readonly DesignSchPlaceSpec[] {
  if (spec.sch.wires.length > 0 || (spec.sch.flags?.length ?? 0) > 0) {
    return spec.sch.place;
  }

  const placeByRef = new Map(spec.sch.place.map((p) => [p.ref, p]));
  // 统计每个网络除某个器件外的平均 X 坐标（用于决定水平件左进右出）
  const avgNetX = (netName: string | undefined, excludeRef: string): number | undefined => {
    if (!netName) return undefined;
    const members = spec.nets[netName] ?? [];
    let sum = 0;
    let count = 0;
    for (const ep of members) {
      const ref = ep.split(".")[0];
      if (!ref || ref === excludeRef) continue;
      const pl = placeByRef.get(ref);
      if (pl) {
        sum += pl.x;
        count += 1;
      }
    }
    return count > 0 ? sum / count : undefined;
  };

  return spec.sch.place.map((place) => {
    const comp = compByRef.get(place.ref);
    if (!comp) return place;
    const pins = resolveSymbolPins(comp.symbol, comp.customPins);
    if (!isSymmetricPassiveTwoPin(comp, pins)) return place;

    const p0 = pins[0]!;
    const p1 = pins[1]!;
    const net0 = declaredNetByRefPin.get(`${comp.ref}.${p0.number}`);
    const net1 = declaredNetByRefPin.get(`${comp.ref}.${p1.number}`);
    if (!net0 && !net1) return place;

    const isGnd0 = Boolean(net0 && GROUND_NET_RE.test(net0));
    const isGnd1 = Boolean(net1 && GROUND_NET_RE.test(net1));
    const isPwr0 = Boolean(net0 && POWER_NET_RE.test(net0));
    const isPwr1 = Boolean(net1 && POWER_NET_RE.test(net1));
    const isCtrl0 = Boolean(net0 && CONTROL_PULL_NET_RE.test(net0));
    const isCtrl1 = Boolean(net1 && CONTROL_PULL_NET_RE.test(net1));
    const isInd = /^L\d/i.test(comp.ref) || comp.symbol.trim().toUpperCase() === "IND";
    const isRes = /^R\d/i.test(comp.ref) || comp.symbol.trim().toUpperCase() === "RES";

    const origin = sheetPoint(place.x, place.y);
    const mirror = place.isMirror === true;
    const pickRotation = (
      wantVertical: boolean,
      highOrLeftIndex: 0 | 1
    ): number => {
      for (const rot of [0, 90, 180, 270]) {
        const a0 = symbolPinToSheet(origin, sheetPoint(p0.x, p0.y), rot, mirror);
        const a1 = symbolPinToSheet(origin, sheetPoint(p1.x, p1.y), rot, mirror);
        const hi = highOrLeftIndex === 0 ? a0 : a1;
        const lo = highOrLeftIndex === 0 ? a1 : a0;
        if (wantVertical) {
          if (Math.abs(hi.x - lo.x) <= 2 && hi.y > lo.y + 2) return rot;
        } else {
          if (Math.abs(hi.y - lo.y) <= 2 && hi.x < lo.x - 2) return rot;
        }
      }
      return place.rotation ?? 0;
    };

    // 规则 A：任意一脚接地（去耦电容、下拉电阻、下分压电阻）-> 竖直，非地脚朝上、地脚朝下
    if (!isInd && (isGnd0 !== isGnd1)) {
      const topIdx: 0 | 1 = isGnd0 ? 1 : 0;
      return { ...place, rotation: pickRotation(true, topIdx) };
    }

    // 规则 B：上拉电阻 / 上分压电阻（电源轨 <-> FB/EN/RT/CC 等控制信号）-> 竖直，电源脚朝上
    if (isRes && ((isPwr0 && isCtrl1) || (isPwr1 && isCtrl0))) {
      const topIdx: 0 | 1 = isPwr0 ? 0 : 1;
      return { ...place, rotation: pickRotation(true, topIdx) };
    }

    // 规则 C：功率电感 L* 或水平串接信号电容/电阻（如 BOOT-SW 自举电容、SW-VOUT 电感、限流电阻）-> 水平左进右出
    if (isInd || (!isGnd0 && !isGnd1)) {
      const x0 = avgNetX(net0, comp.ref);
      const x1 = avgNetX(net1, comp.ref);
      let leftIdx: 0 | 1 = 0;
      if (x0 !== undefined && x1 !== undefined) {
        leftIdx = x0 <= x1 ? 0 : 1;
      } else if (isPwr1 && !isPwr0) {
        // 如 L1: SW -> VOUT，让 SW 在左、VOUT 在右
        leftIdx = 0;
      } else if (isPwr0 && !isPwr1) {
        leftIdx = 1;
      }
      return { ...place, rotation: pickRotation(false, leftIdx) };
    }

    return place;
  });
}

/** 构造点到点的多通道正交候选路径（直连 / L 形 / 外引 Z 形 / 绕框 C 形） */
function buildOrthogonalCandidates(
  a: PinRecord,
  b: PinRecord
): (readonly (readonly [number, number])[])[] {
  const candidates: (readonly (readonly [number, number])[])[] = [];
  const push = (pts: readonly (readonly [number, number])[]): void => {
    const simp = simplifyOrthogonalPath(pts);
    if (simp.length >= 2 && isStrictlyOrthogonal(simp)) {
      candidates.push(simp);
    }
  };

  // 1. 直线或经典 L 形
  if (Math.abs(a.x - b.x) <= SNAP_EPS || Math.abs(a.y - b.y) <= SNAP_EPS) {
    push([
      [a.x, a.y],
      [b.x, b.y]
    ]);
  } else {
    push([
      [a.x, a.y],
      [b.x, a.y],
      [b.x, b.y]
    ]);
    push([
      [a.x, a.y],
      [a.x, b.y],
      [b.x, b.y]
    ]);
  }

  // 2. 引脚外引逃逸 + 中间/偏移通道 Z 形与绕框 C 形
  const leadLengths = [15, 25, 10];
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  const midX = roundCoord((a.x + b.x) / 2, 0);
  const midY = roundCoord((a.y + b.y) / 2, 0);

  const channelXs = [
    midX,
    midX - 20,
    midX + 20,
    midX - 45,
    midX + 45,
    minX - 25,
    maxX + 25,
    minX - 55,
    maxX + 55
  ];
  const channelYs = [
    midY,
    midY - 20,
    midY + 20,
    midY - 45,
    midY + 45,
    maxY + 25,
    minY - 25,
    maxY + 55,
    minY - 55
  ];

  for (const lead of leadLengths) {
    const ax = roundCoord(a.x + a.outwardX * lead, 2);
    const ay = roundCoord(a.y + a.outwardY * lead, 2);
    const bx = roundCoord(b.x + b.outwardX * lead, 2);
    const by = roundCoord(b.y + b.outwardY * lead, 2);

    // 直接 L 连接外引点
    push([
      [a.x, a.y],
      [ax, ay],
      [bx, ay],
      [bx, by],
      [b.x, b.y]
    ]);
    push([
      [a.x, a.y],
      [ax, ay],
      [ax, by],
      [bx, by],
      [b.x, b.y]
    ]);

    // 竖直通道 Z/C 路径（适合水平外引引脚）
    for (const cx of channelXs) {
      push([
        [a.x, a.y],
        [ax, ay],
        [cx, ay],
        [cx, by],
        [bx, by],
        [b.x, b.y]
      ]);
    }
    // 水平通道 Z/C 路径（适合垂直或绕上下边框）
    for (const cy of channelYs) {
      push([
        [a.x, a.y],
        [ax, ay],
        [ax, cy],
        [bx, cy],
        [bx, by],
        [b.x, b.y]
      ]);
    }
  }

  return candidates;
}

/** 根据外引方向确定网络端口旗标朝向（尖端接导线，文字体背离导线向外展开） */
function portRotationForDirection(dx: number, dy: number): number {
  if (dx < 0) return 180;
  if (dy > 0) return 90;
  if (dy < 0) return 270;
  return 0;
}

/** 计算同页引脚集的 Prim 最小生成树边列表 */
function buildMstEdges(pins: readonly PinRecord[]): readonly (readonly [number, number, number])[] {
  const n = pins.length;
  if (n <= 1) return [];
  const inTree = new Array<boolean>(n).fill(false);
  inTree[0] = true;
  const edges: [number, number, number][] = [];

  for (let step = 1; step < n; step += 1) {
    let bestU = -1;
    let bestV = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let u = 0; u < n; u += 1) {
      if (!inTree[u]) continue;
      for (let v = 0; v < n; v += 1) {
        if (inTree[v]) continue;
        const dist = Math.abs(pins[u]!.x - pins[v]!.x) + Math.abs(pins[u]!.y - pins[v]!.y);
        if (dist < bestDist) {
          bestDist = dist;
          bestU = u;
          bestV = v;
        }
      }
    }
    if (bestU < 0 || bestV < 0) break;
    inTree[bestV] = true;
    edges.push([bestU, bestV, bestDist]);
  }
  return edges;
}

class LocalUf {
  private readonly parent: number[];
  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }
  find(i: number): number {
    let cur = i;
    while (this.parent[cur] !== cur) {
      cur = this.parent[cur]!;
    }
    this.parent[i] = cur;
    return cur;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[ra] = rb;
  }
}

/**
 * 若 `spec.sch.autoWire === true`，返回自动补齐无碰撞原理图正交连线与网络旗标的新 `DesignSpec`；
 * 否则原样返回。
 */
export function autoWireSchematic(spec: DesignSpec): DesignSpec {
  if (spec.sch.autoWire !== true) {
    return spec;
  }

  const defaultSheet = spec.sheets?.[0] ?? "P1";
  const compByRef = new Map(spec.components.map((c) => [c.ref, c]));

  // 反查每个 REF.PIN 的声明网络名
  const declaredNetByRefPin = new Map<string, string>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    for (const ep of members) {
      if (!declaredNetByRefPin.has(ep)) {
        declaredNetByRefPin.set(ep, netName);
      }
    }
  }

  // 纯 autoWire 模式下自动规范对称两脚无源器件（R/C/L）旋转朝向（电容/分压电阻竖直、电感水平）
  const orientedPlaces = autoOrientPassivePlaces(spec, compByRef, declaredNetByRefPin);

  // 解析全部已放置元件的引脚坐标、外引方向与内缩包围盒
  const pinByKey = new Map<string, PinRecord>();
  const pinsBySheet = new Map<string, PinRecord[]>();
  const bodiesBySheet = new Map<string, SheetBodyBox[]>();

  for (const place of orientedPlaces) {
    const comp = compByRef.get(place.ref);
    if (!comp) continue;
    const sheet = place.sheet ?? defaultSheet;
    const symPins = resolveSymbolPins(comp.symbol, comp.customPins);
    const origin = sheetPoint(place.x, place.y);
    const rot = place.rotation ?? 0;
    const mirror = place.isMirror === true;

    const absPins = symPins.map((p) => ({
      spec: p,
      abs: symbolPinToSheet(origin, sheetPoint(p.x, p.y), rot, mirror)
    }));
    const bbox: BoundingBox2D = computeBBox(
      absPins.map((a) => a.abs),
      origin
    );
    const midX = (bbox.minX + bbox.maxX) / 2;
    const midY = (bbox.minY + bbox.maxY) / 2;

    const sheetBodies = bodiesBySheet.get(sheet) ?? [];
    if (bbox.maxX - bbox.minX > 10 && bbox.maxY - bbox.minY > 10) {
      sheetBodies.push({
        sheet,
        ref: comp.ref,
        minX: roundCoord(bbox.minX + 4),
        minY: roundCoord(bbox.minY + 4),
        maxX: roundCoord(bbox.maxX - 4),
        maxY: roundCoord(bbox.maxY - 4)
      });
    }
    bodiesBySheet.set(sheet, sheetBodies);

    const sheetPins = pinsBySheet.get(sheet) ?? [];
    for (const { spec: pSpec, abs } of absPins) {
      const dx = abs.x - midX;
      const dy = abs.y - midY;
      let outwardX = 0;
      let outwardY = 0;
      if (Math.abs(dx) >= Math.abs(dy)) {
        outwardX = dx >= 0 ? 1 : -1;
      } else {
        outwardY = dy >= 0 ? 1 : -1;
      }
      const key = `${comp.ref}.${pSpec.number}`;
      const rec: PinRecord = {
        key,
        ref: comp.ref,
        pin: pSpec.number,
        sheet,
        x: abs.x,
        y: abs.y,
        outwardX,
        outwardY,
        declaredNet: declaredNetByRefPin.get(key)
      };
      pinByKey.set(key, rec);
      sheetPins.push(rec);
    }
    pinsBySheet.set(sheet, sheetPins);
  }

  const wires: DesignSchWireSpec[] = [...spec.sch.wires];
  const flags: DesignSchFlagSpec[] = [...(spec.sch.flags ?? [])];
  const occupiedSegs: OccupiedSeg[] = [];
  const occupiedFlags: OccupiedFlag[] = [];

  for (const w of wires) {
    const sheet = w.sheet ?? defaultSheet;
    for (let i = 0; i + 1 < w.points.length; i += 1) {
      const [x1, y1] = w.points[i]!;
      const [x2, y2] = w.points[i + 1]!;
      occupiedSegs.push({ sheet, net: w.net, x1, y1, x2, y2 });
    }
  }
  for (const f of flags) {
    occupiedFlags.push({ sheet: f.sheet ?? defaultSheet, net: f.net, x: f.x, y: f.y });
  }

  const isPinAlreadyAttached = (pin: PinRecord, netName: string): boolean => {
    for (const f of occupiedFlags) {
      if (f.sheet === pin.sheet && f.net === netName && Math.hypot(f.x - pin.x, f.y - pin.y) <= SNAP_EPS) {
        return true;
      }
    }
    for (const s of occupiedSegs) {
      if (s.sheet === pin.sheet && pointOnSegment(pin.x, pin.y, s.x1, s.y1, s.x2, s.y2)) {
        return true;
      }
    }
    return false;
  };

  const canPlaceSegment = (
    sheet: string,
    netName: string,
    x1: number,
    y1: number,
    x2: number,
    y2: number
  ): boolean => {
    for (const box of bodiesBySheet.get(sheet) ?? []) {
      if (segmentCrossesBody(x1, y1, x2, y2, box)) {
        return false;
      }
    }
    for (const p of pinsBySheet.get(sheet) ?? []) {
      if (p.declaredNet === netName) continue;
      if (pointOnSegment(p.x, p.y, x1, y1, x2, y2)) {
        return false;
      }
      // 保护多脚 IC 水平引脚前端 12 单位（120 mil）出线走廊，防止相邻电源/地竖线贴着异网引脚端头穿过
      if (
        Math.abs(x1 - x2) <= SNAP_EPS &&
        p.outwardX !== 0 &&
        p.outwardY === 0 &&
        p.y >= Math.min(y1, y2) - 2 &&
        p.y <= Math.max(y1, y2) + 2
      ) {
        const ahead = (x1 - p.x) * p.outwardX;
        if (ahead >= -1 && ahead <= 12) {
          return false;
        }
      }
    }
    for (const s of occupiedSegs) {
      if (s.sheet !== sheet || s.net === netName) continue;
      if (orthoBoxesOverlap(x1, y1, x2, y2, s.x1, s.y1, s.x2, s.y2, SNAP_EPS)) {
        return false;
      }
    }
    for (const f of occupiedFlags) {
      if (f.sheet !== sheet || f.net === netName) continue;
      if (pointOnSegment(f.x, f.y, x1, y1, x2, y2)) {
        return false;
      }
    }
    return true;
  };

  const canPlacePath = (
    sheet: string,
    netName: string,
    path: readonly (readonly [number, number])[]
  ): boolean => {
    for (let i = 0; i + 1 < path.length; i += 1) {
      const [x1, y1] = path[i]!;
      const [x2, y2] = path[i + 1]!;
      if (!canPlaceSegment(sheet, netName, x1, y1, x2, y2)) {
        return false;
      }
    }
    return true;
  };

  const flagTextBox = (
    kind: "ground" | "power" | "port",
    fx: number,
    fy: number,
    rot: number,
    netName: string
  ): SheetBodyBox => {
    const textW = Math.max(24, Math.min(80, netName.length * 6));
    if (kind === "power") {
      return { sheet: "", ref: netName, minX: fx - textW / 2, minY: fy + 2, maxX: fx + textW / 2, maxY: fy + 24 };
    }
    if (kind === "ground") {
      return { sheet: "", ref: netName, minX: fx - 12, minY: fy - 24, maxX: fx + 12, maxY: fy - 2 };
    }
    const r = ((rot % 360) + 360) % 360;
    if (r === 180) {
      return { sheet: "", ref: netName, minX: fx - 30 - textW, minY: fy - 7, maxX: fx - 2, maxY: fy + 7 };
    }
    if (r === 90) {
      return { sheet: "", ref: netName, minX: fx - 7, minY: fy + 2, maxX: fx + 16 + textW, maxY: fy + 28 };
    }
    if (r === 270) {
      return { sheet: "", ref: netName, minX: fx - 7, minY: fy - 28, maxX: fx + 16 + textW, maxY: fy - 2 };
    }
    return { sheet: "", ref: netName, minX: fx + 2, minY: fy - 7, maxX: fx + 30 + textW, maxY: fy + 7 };
  };

  const occupiedFlagBoxes: { readonly sheet: string; readonly box: SheetBodyBox }[] = [];

  const boxesOverlapStrict = (a: SheetBodyBox, b: SheetBodyBox): boolean =>
    a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;

  const canPlaceFlag = (
    sheet: string,
    netName: string,
    fx: number,
    fy: number,
    minSpacingFromAnyFlag: number,
    kind?: "ground" | "power" | "port",
    rot = 0
  ): boolean => {
    for (const box of bodiesBySheet.get(sheet) ?? []) {
      if (pointInsideBody(fx, fy, box)) {
        return false;
      }
    }
    for (const p of pinsBySheet.get(sheet) ?? []) {
      if (p.declaredNet === netName) continue;
      if (Math.hypot(p.x - fx, p.y - fy) <= SNAP_EPS) {
        return false;
      }
    }
    for (const s of occupiedSegs) {
      if (s.sheet !== sheet || s.net === netName) continue;
      if (pointOnSegment(fx, fy, s.x1, s.y1, s.x2, s.y2)) {
        return false;
      }
    }
    for (const f of occupiedFlags) {
      if (f.sheet !== sheet) continue;
      const dist = Math.hypot(f.x - fx, f.y - fy);
      if (f.net !== netName && dist <= SNAP_EPS) {
        return false;
      }
      if (dist < minSpacingFromAnyFlag) {
        return false;
      }
    }
    if (kind && minSpacingFromAnyFlag >= 5) {
      const fBox = flagTextBox(kind, fx, fy, rot, netName);
      for (const ob of occupiedFlagBoxes) {
        if (ob.sheet === sheet && boxesOverlapStrict(fBox, ob.box)) {
          return false;
        }
      }
      for (const body of bodiesBySheet.get(sheet) ?? []) {
        if (boxesOverlapStrict(fBox, body)) {
          return false;
        }
      }
      for (const s of occupiedSegs) {
        if (s.sheet !== sheet || s.net === netName) continue;
        if (segmentCrossesBody(s.x1, s.y1, s.x2, s.y2, fBox)) {
          return false;
        }
      }
    }
    return true;
  };

  const addWire = (sheet: string, netName: string, points: readonly (readonly [number, number])[]): void => {
    const simplified = simplifyOrthogonalPath(points);
    if (simplified.length < 2) return;
    wires.push({ sheet, net: netName, points: simplified });
    for (let i = 0; i + 1 < simplified.length; i += 1) {
      const [x1, y1] = simplified[i]!;
      const [x2, y2] = simplified[i + 1]!;
      occupiedSegs.push({ sheet, net: netName, x1, y1, x2, y2 });
    }
  };

  const addFlag = (
    sheet: string,
    kind: "ground" | "power" | "port",
    netName: string,
    x: number,
    y: number,
    rotation = 0
  ): void => {
    const rx = roundCoord(x, 2);
    const ry = roundCoord(y, 2);
    flags.push({ sheet, kind, net: netName, x: rx, y: ry, rotation });
    occupiedFlags.push({ sheet, net: netName, x: rx, y: ry });
    occupiedFlagBoxes.push({ sheet, box: flagTextBox(kind, rx, ry, rotation, netName) });
  };

  /** 在两点之间寻找最短无碰撞正交折线（拒绝过度绕远与绕大圈路径） */
  const routeOrthogonalPair = (
    sheet: string,
    netName: string,
    a: PinRecord,
    b: PinRecord,
    options?: { readonly maxLengthRatio?: number; readonly maxBends?: number }
  ): readonly (readonly [number, number])[] | null => {
    const candidates = buildOrthogonalCandidates(a, b);
    const manhattan = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
    const maxRatio = options?.maxLengthRatio ?? 2.2;
    const maxBends = options?.maxBends ?? 5;
    let best: readonly (readonly [number, number])[] | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const cand of candidates) {
      const bends = Math.max(0, cand.length - 2);
      if (bends > maxBends) continue;
      const len = pathLength(cand);
      if (manhattan >= 30 && len > Math.max(manhattan * maxRatio, manhattan + 120)) continue;
      const sc = pathScore(cand);
      if (sc >= bestScore) continue;
      if (canPlacePath(sheet, netName, cand)) {
        best = cand;
        bestScore = sc;
      }
    }
    return best;
  };

  /** 为单个引脚（或组代表引脚）附着标准电源向上 / 地向下 / 端口外指旗标（强制留足引出线并错开相邻引脚） */
  const attachStandardFlag = (
    p: PinRecord,
    kind: "ground" | "power" | "port",
    netName: string
  ): void => {
    // Power 优先引出后向上（+Y），Ground 优先引出后向下（-Y），Port 优先沿外引方向水平错开展开
    if (kind === "power" || kind === "ground") {
      const prefY = kind === "power" ? 1 : -1;
      for (const spacing of [16, 10, 5, 2]) {
        // 策略 A：仅当引脚本身严格垂直引出且方向一致时，直接垂直延伸 >= 15 单位，形成清晰电源/地引线
        // （水平引脚 outwardY === 0 绝不走策略 A，避免在多脚 IC 侧边贴着其他引脚竖直穿越）
        if (p.outwardY === prefY) {
          for (const vLen of [15, 20, 25, 30, 10]) {
            const fx = p.x;
            const fy = roundCoord(p.y + prefY * vLen, 2);
            const path: readonly (readonly [number, number])[] = [
              [p.x, p.y],
              [fx, fy]
            ];
            if (
              canPlacePath(p.sheet, netName, path) &&
              canPlaceFlag(p.sheet, netName, fx, fy, spacing, kind, 0)
            ) {
              addWire(p.sheet, netName, path);
              addFlag(p.sheet, kind, netName, fx, fy, 0);
              return;
            }
          }
        }
        // 策略 B：水平引出引脚先沿水平外引 20/30/40/50/15，再垂直向上(Power)/向下(Ground) 15/25/35/10，形成专业阶梯 L 形电源/地引线
        if (p.outwardX !== 0) {
          for (const hLen of [20, 30, 40, 50, 15, 10]) {
            for (const vLen of [15, 25, 35, 10]) {
              const mx = roundCoord(p.x + p.outwardX * hLen, 2);
              const fy = roundCoord(p.y + prefY * vLen, 2);
              const path: readonly (readonly [number, number])[] = [
                [p.x, p.y],
                [mx, p.y],
                [mx, fy]
              ];
              if (
                canPlacePath(p.sheet, netName, path) &&
                canPlaceFlag(p.sheet, netName, mx, fy, spacing, kind, 0)
              ) {
                addWire(p.sheet, netName, path);
                addFlag(p.sheet, kind, netName, mx, fy, 0);
                return;
              }
            }
          }
        }
      }
    }

    // 通用多方向无冲突外引回退（保持 port 尖头朝内、文字体朝外，支持阶梯错开相邻引脚防堆叠）
    const perp1: readonly [number, number] = p.outwardX !== 0 ? [0, 1] : [1, 0];
    const perp2: readonly [number, number] = p.outwardX !== 0 ? [0, -1] : [-1, 0];
    const dirs: readonly (readonly [number, number, readonly number[]])[] = [
      [p.outwardX, p.outwardY, [25, 35, 45, 20, 55, 15]],
      [perp1[0], perp1[1], [25, 35, 20, 15]],
      [perp2[0], perp2[1], [25, 35, 20, 15]],
      [-p.outwardX, -p.outwardY, [25, 20, 15]]
    ];
    for (const spacing of [16, 10, 5, 1]) {
      for (const [dx, dy, lengths] of dirs) {
        const rot = kind === "port" ? portRotationForDirection(dx, dy) : 0;
        for (const len of lengths) {
          const sx = roundCoord(p.x + dx * len, 2);
          const sy = roundCoord(p.y + dy * len, 2);
          if (
            canPlaceSegment(p.sheet, netName, p.x, p.y, sx, sy) &&
            canPlaceFlag(p.sheet, netName, sx, sy, spacing, kind, rot)
          ) {
            addWire(p.sheet, netName, [
              [p.x, p.y],
              [sx, sy]
            ]);
            addFlag(p.sheet, kind, netName, sx, sy, rot);
            return;
          }
        }
      }
    }

    // 极限兜底：直接贴附于引脚（零断路、零跨线）
    addFlag(p.sheet, kind, netName, p.x, p.y, 0);
  };

  // 按网络规模排序：先布小规模信号网（2–6 引脚），优先占用干净直连通道；再布电源/地轨
  const sortedNets = Object.entries(spec.nets).sort(([nameA, memA], [nameB, memB]) => {
    const kA = classifyFlagKind(nameA) === "port" ? 0 : 1;
    const kB = classifyFlagKind(nameB) === "port" ? 0 : 1;
    if (kA !== kB) return kA - kB;
    return memA.length - memB.length;
  });

  for (const [netName, memberStrs] of sortedNets) {
    const members: PinRecord[] = [];
    for (const m of memberStrs) {
      const rec = pinByKey.get(m);
      if (rec) members.push(rec);
    }
    if (members.length === 0) continue;

    const kind = classifyFlagKind(netName);

    // 按图页分组
    const bySheet = new Map<string, PinRecord[]>();
    for (const p of members) {
      const list = bySheet.get(p.sheet) ?? [];
      list.push(p);
      bySheet.set(p.sheet, list);
    }
    const isCrossSheet = bySheet.size > 1;

    for (const [sheet, sheetPins] of bySheet.entries()) {
      const unattached = sheetPins.filter((p) => !isPinAlreadyAttached(p, netName));
      if (unattached.length === 0) continue;

      if (kind === "port" && unattached.length >= 2 && unattached.length <= 6) {
        // 信号网络：用 Prim MST 逐边执行避障正交布线
        const uf = new LocalUf(unattached.length);
        const edges = buildMstEdges(unattached);
        for (const [u, v, dist] of edges) {
          if (dist > MAX_SIGNAL_DIRECT_SPAN) continue;
          const path = routeOrthogonalPair(sheet, netName, unattached[u]!, unattached[v]!);
          if (path) {
            addWire(sheet, netName, path);
            uf.union(u, v);
          }
        }

        // 按连通分量统计：若全部连成 1 个同页连通块且非跨页，则无需冗余 Port 旗标（导线自带 NET 名）
        const groups = new Map<number, PinRecord[]>();
        for (let i = 0; i < unattached.length; i += 1) {
          const root = uf.find(i);
          const list = groups.get(root) ?? [];
          list.push(unattached[i]!);
          groups.set(root, list);
        }
        if (groups.size > 1 || isCrossSheet) {
          const sheetPinsAll = pinsBySheet.get(sheet) ?? [];
          for (const groupPins of groups.values()) {
            // 优先选周围最开阔（离异网引脚最远）的引脚放置 Port 旗标，避免在密集 IC 旁堆叠
            const anchor = [...groupPins].sort((a, b) => {
              const minOtherDist = (p: PinRecord): number => {
                let best = Number.POSITIVE_INFINITY;
                for (const other of sheetPinsAll) {
                  if (other.declaredNet === netName) continue;
                  const d = Math.hypot(other.x - p.x, other.y - p.y);
                  if (d < best) best = d;
                }
                return best;
              };
              return minOtherDist(b) - minOtherDist(a);
            })[0]!;
            attachStandardFlag(anchor, "port", netName);
          }
        }
        continue;
      }

      if ((kind === "power" || kind === "ground") && unattached.length >= 2) {
        // 电源/地轨：仅对同侧高度对齐且近邻的同类引脚（如并排竖直去耦电容顶部 VIN / 底部 GND）用干净直/短 L 总线合并，
        // 严格禁止绕元件形成“口字形大环”；其余引脚各自引出标准向上 Power / 向下 Ground 旗标。
        const uf = new LocalUf(unattached.length);
        const edges = buildMstEdges(unattached);
        for (const [u, v, dist] of edges) {
          if (dist > MAX_POWER_LOCAL_BUS_SPAN) continue;
          const pu = unattached[u]!;
          const pv = unattached[v]!;
          const sameSideAligned =
            Math.abs(pu.y - pv.y) <= MAX_POWER_LOCAL_BUS_Y_DIFF &&
            ((kind === "power" && pu.outwardY >= 0 && pv.outwardY >= 0) ||
              (kind === "ground" && pu.outwardY <= 0 && pv.outwardY <= 0));
          if (!sameSideAligned) continue;
          const path = routeOrthogonalPair(sheet, netName, pu, pv, {
            maxLengthRatio: 1.3,
            maxBends: 2
          });
          if (path) {
            addWire(sheet, netName, path);
            uf.union(u, v);
          }
        }
        const groups = new Map<number, PinRecord[]>();
        for (let i = 0; i < unattached.length; i += 1) {
          const root = uf.find(i);
          const list = groups.get(root) ?? [];
          list.push(unattached[i]!);
          groups.set(root, list);
        }
        for (const groupPins of groups.values()) {
          // Power 选组内最上方引脚（y 最大）引出向上旗标；Ground 选组内最下方引脚（y 最小）引出向下旗标
          const anchor = [...groupPins].sort((a, b) =>
            kind === "power" ? b.y - a.y : a.y - b.y
          )[0]!;
          attachStandardFlag(anchor, kind, netName);
        }
        continue;
      }

      // 其余情况（单脚网络或 >6 引脚超大信号总线）：逐引脚配标准旗标
      for (const p of unattached) {
        attachStandardFlag(p, kind, netName);
      }
    }
  }

  return {
    ...spec,
    sch: {
      ...spec.sch,
      place: orientedPlaces,
      wires,
      flags
    }
  };
}
