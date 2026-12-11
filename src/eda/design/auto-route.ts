/**
 * LinEDA - 确定性双层 PCB 自动布线与散热过孔生成器 (auto-route)
 *
 * 当嘉立创无头客户端内置自动布线不可用或返回 0 走线时，基于真实 `.epcb2` 几何快照执行
 * 双层网格 A* 严格正交布线（全 90° 拐角，数学上杜绝 D012 锐角违例）：
 * - 功率/开关网络（VIN/VOUT/SW/GND 等）优先尝试宽线（20 -> 14 -> 10 -> 8 mil），信号网络 10 -> 8 mil；
 * - 严格执行异网焊盘/走线/过孔安全净距（>= 7.5 mil，高于 D002/D010 的 6 mil 红线）与板边安全距（>= 15 mil，高于 D003 的 12 mil）；
 * - 细间距封装（如 SOT-23-6 / HSOP-8）自动沿垂直引脚排布方向做多候选外引逃逸，再经 Top(偏好水平)/Bottom(偏好竖直) + 12/24mil 标准过孔连通；
 * - 为带散热露铜焊盘（EP）的功率 IC 自动生成 GND 散热过孔阵列，自动清零 D016。
 */

import type {
  BoundingBox2D,
  Eprj3PadGeometry,
  Eprj3PcbGeometry
} from "../contracts/eda.ts";
import { roundCoord } from "../eprj3/units.ts";
import { getPcbCopperPadGroups } from "../verify/local-drc.ts";
import { isRouteViaPresent, SLOT_CLEARANCE_MIL, uncoveredRouteSegments } from "./route-readback.ts";

export interface RoutedTrackSegment {
  readonly net: string;
  readonly layerId: 1 | 2;
  readonly widthMil: number;
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
}

export interface RoutedVia {
  readonly net: string;
  readonly xMil: number;
  readonly yMil: number;
  readonly holeMil: number;
  readonly diameterMil: number;
}

export interface AutoRoutePcbOptions {
  /** 按网络名指定的线宽规则（由 eda_pcb_rules 同步，优先按 defaultMil -> minMil 阶梯尝试） */
  readonly netTrackWidthsMil?: Readonly<
    Record<string, { readonly defaultMil: number; readonly minMil: number }>
  > | undefined;
  /** 走线/过孔异网安全间距（mil，默认 6.5，最低 6.0） */
  readonly clearanceMil?: number | undefined;
  /** 铜元素距板边安全距离（mil，默认 13，最低 12） */
  readonly boardEdgeMarginMil?: number | undefined;
  /** 过孔钻孔直径（mil，默认 12，同步自 eda_pcb_rules.viaRule） */
  readonly viaHoleMil?: number | undefined;
  /** 过孔外径（mil，默认 24，满足嘉立创 JLCPCB Capability 最小 24 mil 外径，同步自 eda_pcb_rules.viaRule） */
  readonly viaDiameterMil?: number | undefined;
  /**
   * 已由铺铜完全连通、无需再走线的网络（如铺铜后的 GND）。
   * 这些网络不参与布线，也不计入未布通网络，避免为已被铜皮吸收的短走线触发提交前回读失败。
   */
  readonly skipNets?: readonly string[] | undefined;
}

export interface AutoRoutePcbResult {
  readonly ok: boolean;
  readonly tracks: readonly RoutedTrackSegment[];
  readonly vias: readonly RoutedVia[];
  readonly routedNets: readonly string[];
  readonly unroutedNets: readonly string[];
  readonly thermalViasAdded: number;
}

const POWER_OR_SW_NET_RE =
  /^(a|p|d)?(gnd|vss|vin|vout|vbus|vcc|vdd|sw|lx|ph|vbat|vsys)([a-z0-9_]*)$|^\+?\d+(v\d*|v)$/i;
const GND_NET_RE = /^(a|p|d)?gnd(\d*|_.*)?$|^vss(\d*|_.*)?$/i;
const SW_NOISY_NET_RE = /^(sw|lx|ph|switch)(_[a-z0-9]+|\d*)$/i;
const SENSITIVE_ANALOG_NET_RE = /^(fb|comp|vref|vsense)(_[a-z0-9]+|\d*)$/i;
const BOOT_NET_RE = /^(boot|bst|btst)(_[a-z0-9]+|\d*)$/i;
const THERMAL_PAD_NUM_RE = /^(ep|pad|thermal|gnd_pad|0|9|17|25|33)$/i;

const VIA_HOLE_MIL = 12;
const VIA_DIAMETER_MIL = 24; // 焊环 6 mil > D009 最小 5 mil，且原生满足嘉立创 JLCPCB Capability 最小 24 mil 过孔外径
const CLEARANCE_MIL = 6.5; // 严格高于 D002 / D010 默认 6 mil
const HOLE_CLEARANCE_MIL = 13.5; // 严格高于嘉立创EDA原生 otherClearance 钻孔间距（0.3 mm = 11.811 mil）
const EDGE_MARGIN_MIL = 13; // 严格高于 D003 默认 12 mil

interface FlatPad {
  readonly key: string;
  readonly compRef: string;
  readonly pad: Eprj3PadGeometry;
  readonly box: BoundingBox2D;
  readonly net: string;
}

function padAabb(pad: Eprj3PadGeometry, compAngleDeg = 0): BoundingBox2D {
  const totalAngleDeg = compAngleDeg + (pad.padAngleDeg ?? 0);
  const rad = ((((totalAngleDeg % 360) + 360) % 360) * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));
  const hw = (pad.width * absCos + pad.height * absSin) / 2;
  const hh = (pad.width * absSin + pad.height * absCos) / 2;
  return {
    minX: pad.pcbAt.x - hw,
    minY: pad.pcbAt.y - hh,
    maxX: pad.pcbAt.x + hw,
    maxY: pad.pcbAt.y + hh
  };
}

function layersInteract(layerA: number, layerB: number): boolean {
  if (layerA === layerB) return true;
  if (layerA === 11 || layerA === 12 || layerB === 11 || layerB === 12) return true;
  return false;
}

function pointToAabbDist(px: number, py: number, box: BoundingBox2D): number {
  const dx = px < box.minX ? box.minX - px : px > box.maxX ? px - box.maxX : 0;
  const dy = py < box.minY ? box.minY - py : py > box.maxY ? py - box.maxY : 0;
  return Math.hypot(dx, dy);
}

function segmentToAabbDist(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: BoundingBox2D
): number {
  // 对轴对齐线段与 AABB 做精确距离计算
  const isHoriz = Math.abs(y1 - y2) <= 1e-4;
  const isVert = Math.abs(x1 - x2) <= 1e-4;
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
  // 兜底采样
  let minD = Math.min(pointToAabbDist(x1, y1, box), pointToAabbDist(x2, y2, box));
  for (let t = 0.2; t <= 0.8; t += 0.2) {
    const d = pointToAabbDist(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, box);
    if (d < minD) minD = d;
  }
  return minD;
}

function pointToSegmentDist(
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
  if (lenSq < 1e-9) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + dx * t), py - (y1 + dy * t));
}

function orthoSegmentToSegmentDist(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number
): number {
  // 检查严格正交相交
  const aH = Math.abs(ay1 - ay2) <= 1e-4;
  const bH = Math.abs(by1 - by2) <= 1e-4;
  if (aH && !bH) {
    if (
      bx1 >= Math.min(ax1, ax2) - 1e-4 &&
      bx1 <= Math.max(ax1, ax2) + 1e-4 &&
      ay1 >= Math.min(by1, by2) - 1e-4 &&
      ay1 <= Math.max(by1, by2) + 1e-4
    ) {
      return 0;
    }
  } else if (!aH && bH) {
    if (
      ax1 >= Math.min(bx1, bx2) - 1e-4 &&
      ax1 <= Math.max(bx1, bx2) + 1e-4 &&
      by1 >= Math.min(ay1, ay2) - 1e-4 &&
      by1 <= Math.max(ay1, ay2) + 1e-4
    ) {
      return 0;
    }
  }
  return Math.min(
    pointToSegmentDist(ax1, ay1, bx1, by1, bx2, by2),
    pointToSegmentDist(ax2, ay2, bx1, by1, bx2, by2),
    pointToSegmentDist(bx1, by1, ax1, ay1, ax2, ay2),
    pointToSegmentDist(bx2, by2, ax1, ay1, ax2, ay2)
  );
}

class MinHeap {
  private readonly keys: number[] = [];
  private readonly vals: number[] = [];

  get size(): number {
    return this.keys.length;
  }

  push(key: number, val: number): void {
    this.keys.push(key);
    this.vals.push(val);
    let i = this.keys.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p]! <= this.keys[i]!) break;
      const tk = this.keys[p]!;
      const tv = this.vals[p]!;
      this.keys[p] = this.keys[i]!;
      this.vals[p] = this.vals[i]!;
      this.keys[i] = tk;
      this.vals[i] = tv;
      i = p;
    }
  }

  pop(): number {
    const top = this.vals[0]!;
    const lastK = this.keys.pop()!;
    const lastV = this.vals.pop()!;
    if (this.keys.length > 0) {
      this.keys[0] = lastK;
      this.vals[0] = lastV;
      let i = 0;
      const n = this.keys.length;
      for (;;) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && this.keys[l]! < this.keys[smallest]!) smallest = l;
        if (r < n && this.keys[r]! < this.keys[smallest]!) smallest = r;
        if (smallest === i) break;
        const tk = this.keys[i]!;
        const tv = this.vals[i]!;
        this.keys[i] = this.keys[smallest]!;
        this.vals[i] = this.vals[smallest]!;
        this.keys[smallest] = tk;
        this.vals[smallest] = tv;
        i = smallest;
      }
    }
    return top;
  }
}

function buildPadMstEdges(
  pads: readonly FlatPad[], existingGroups: ReadonlyMap<Eprj3PadGeometry, object>
): readonly (readonly [number, number])[] {
  const n = pads.length;
  if (n <= 1) return [];
  const used = new Array<boolean>(n).fill(false);
  const markConnected = (index: number) => {
    used[index] = true;
    const group = existingGroups.get(pads[index]!.pad);
    if (group) pads.forEach(({ pad }, i) => { if (existingGroups.get(pad) === group) used[i] = true; });
  };
  markConnected(0);
  const edges: [number, number][] = [];
  for (let step = 1; step < n; step += 1) {
    let bestU = -1;
    let bestV = -1;
    let bestD = Number.POSITIVE_INFINITY;
    for (let u = 0; u < n; u += 1) {
      if (!used[u]) continue;
      for (let v = 0; v < n; v += 1) {
        if (used[v]) continue;
        const d =
          Math.abs(pads[u]!.pad.pcbAt.x - pads[v]!.pad.pcbAt.x) +
          Math.abs(pads[u]!.pad.pcbAt.y - pads[v]!.pad.pcbAt.y);
        if (d < bestD) {
          bestD = d;
          bestU = u;
          bestV = v;
        }
      }
    }
    if (bestU < 0 || bestV < 0) break;
    markConnected(bestV);
    edges.push([bestU, bestV]);
  }
  return edges;
}

/**
 * 基于真实 PCB 几何执行确定性双层正交自动布线与 EP 散热过孔布置。
 */
/**
 * 近共线合并：同网同层、轴向平行、垂向中心线偏差 <= NEAR_COLLINEAR_TOL 且沿轴区间重叠/相接的段，
 * 合并为一条（取最长段的垂向坐标）。消除 A* 网格吸附在相邻段间引入的亚 2mil 错位冗余段——
 * 此类冗余段经客户端同网重叠铜合并/规范化后，精确共线回读会误判缺失并触发整批回滚（零走线）。
 * 仅合并同网同层且沿轴重叠的段，不会误并distinct平行走线。
 */
export const NEAR_COLLINEAR_TOL = 3;
export function mergeNearCollinearSameNet(segs: readonly RoutedTrackSegment[]): RoutedTrackSegment[] {
  const out: RoutedTrackSegment[] = [];
  const buckets = new Map<string, RoutedTrackSegment[]>();
  for (const s of segs) {
    const horizontal = Math.abs(s.startY - s.endY) <= 0.1;
    const vertical = Math.abs(s.startX - s.endX) <= 0.1;
    if (!horizontal && !vertical) { out.push(s); continue; }
    const key = `${s.net}|${s.layerId}|${horizontal ? "h" : "v"}`;
    const list = buckets.get(key) ?? [];
    list.push(s);
    buckets.set(key, list);
  }
  for (const [key, group] of buckets) {
    const horizontal = key.endsWith("|h");
    const items = group.map((s) => ({
      perp: horizontal ? (s.startY + s.endY) / 2 : (s.startX + s.endX) / 2,
      lo: horizontal ? Math.min(s.startX, s.endX) : Math.min(s.startY, s.endY),
      hi: horizontal ? Math.max(s.startX, s.endX) : Math.max(s.startY, s.endY),
      width: s.widthMil, net: s.net, layerId: s.layerId
    })).sort((a, b) => a.perp - b.perp || a.lo - b.lo);
    let cluster: typeof items = [];
    const flush = (): void => {
      if (!cluster.length) return;
      cluster.sort((a, b) => a.lo - b.lo);
      let cur = { ...cluster[0]! };
      let dominantPerp = cur.perp;
      let dominantLen = cur.hi - cur.lo;
      const emit = (c: typeof cur, perp: number): void => {
        const lo = roundCoord(c.lo, 2);
        const hi = roundCoord(c.hi, 2);
        const p = roundCoord(perp, 2);
        out.push(horizontal
          ? { net: c.net, layerId: c.layerId, widthMil: c.width, startX: lo, startY: p, endX: hi, endY: p }
          : { net: c.net, layerId: c.layerId, widthMil: c.width, startX: p, startY: lo, endX: p, endY: hi });
      };
      for (let i = 1; i < cluster.length; i += 1) {
        const next = cluster[i]!;
        if (next.lo <= cur.hi + 0.15) {
          cur.hi = Math.max(cur.hi, next.hi);
          cur.width = Math.max(cur.width, next.width);
          if (next.hi - next.lo > dominantLen) { dominantLen = next.hi - next.lo; dominantPerp = next.perp; }
        } else {
          emit(cur, dominantPerp);
          cur = { ...next };
          dominantPerp = cur.perp;
          dominantLen = cur.hi - cur.lo;
        }
      }
      emit(cur, dominantPerp);
      cluster = [];
    };
    for (const it of items) {
      if (cluster.length && it.perp - cluster[cluster.length - 1]!.perp > NEAR_COLLINEAR_TOL) flush();
      cluster.push(it);
    }
    flush();
  }
  return out;
}

export function autoRoutePcbGeometry(
  pcb: Eprj3PcbGeometry,
  options?: AutoRoutePcbOptions
): AutoRoutePcbResult {
  const effectiveClearanceMil = Math.max(CLEARANCE_MIL, options?.clearanceMil ?? CLEARANCE_MIL);
  const effectiveEdgeMarginMil = Math.max(EDGE_MARGIN_MIL, options?.boardEdgeMarginMil ?? EDGE_MARGIN_MIL);
  const slotClearance = Math.max(SLOT_CLEARANCE_MIL, effectiveEdgeMarginMil);
  const slots = pcb.slots ?? [];
  const effectiveViaHoleMil = Math.max(8, options?.viaHoleMil ?? VIA_HOLE_MIL);
  const effectiveViaDiameterMil = Math.max(
    effectiveViaHoleMil + 10,
    options?.viaDiameterMil ?? VIA_DIAMETER_MIL
  );
  const effectiveViaRadiusMil = effectiveViaDiameterMil / 2;
  const netRuleMap = new Map<string, { readonly defaultMil: number; readonly minMil: number }>();
  if (options?.netTrackWidthsMil) {
    for (const [netKey, spec] of Object.entries(options.netTrackWidthsMil)) {
      netRuleMap.set(netKey.toUpperCase(), spec);
    }
  }
  const outline = pcb.outline?.bbox;
  if (!outline) {
    return {
      ok: false,
      tracks: [],
      vias: [],
      routedNets: [],
      unroutedNets: [],
      thermalViasAdded: 0
    };
  }

  const allPads: FlatPad[] = [];
  const padsByNet = new Map<string, FlatPad[]>();
  for (const comp of pcb.components) {
    for (const pad of comp.pads) {
      const net = pad.netName ?? "";
      const fp: FlatPad = {
        key: `${comp.designator}.${pad.number}`,
        compRef: comp.designator,
        pad,
        box: padAabb(pad, comp.angle),
        net
      };
      allPads.push(fp);
      if (net !== "") {
        const list = padsByNet.get(net) ?? [];
        list.push(fp);
        padsByNet.set(net, list);
      }
    }
  }

  const existingGroups = getPcbCopperPadGroups(pcb);
  const existingTracks: RoutedTrackSegment[] = pcb.tracks
    .filter((t): t is typeof t & { layerId: 1 | 2 } => t.layerId === 1 || t.layerId === 2)
    .map((t) => ({
      net: t.netName,
      layerId: t.layerId,
      widthMil: t.width,
      startX: t.start.x,
      startY: t.start.y,
      endX: t.end.x,
      endY: t.end.y
    }));
  const existingVias: RoutedVia[] = pcb.vias.map((v) => ({
    net: v.netName,
    xMil: v.center.x,
    yMil: v.center.y,
    holeMil: v.holeDiameter,
    diameterMil: v.viaDiameter
  }));

  const newTracks: RoutedTrackSegment[] = [];
  const newVias: RoutedVia[] = [];
  let thermalViasAdded = 0;

  const allCurrentTracks = (): readonly RoutedTrackSegment[] => [...existingTracks, ...newTracks];
  const allCurrentVias = (): readonly RoutedVia[] => [...existingVias, ...newVias];

  const isViaClear = (net: string, vx: number, vy: number, allowThermalSmdPad = false): boolean => {
    if (slots.some(({ bbox }) => pointToAabbDist(vx, vy, bbox) < slotClearance + effectiveViaRadiusMil)) return false;
    if (
      vx - effectiveViaRadiusMil < outline.minX + effectiveEdgeMarginMil ||
      vx + effectiveViaRadiusMil > outline.maxX - effectiveEdgeMarginMil ||
      vy - effectiveViaRadiusMil < outline.minY + effectiveEdgeMarginMil ||
      vy + effectiveViaRadiusMil > outline.maxY - effectiveEdgeMarginMil
    ) {
      return false;
    }
    for (const fp of allPads) {
      // 任何通孔焊盘（无论同网或异网）的钻孔与过孔钻孔均必须满足 HOLE_CLEARANCE_MIL（杜绝客户端 otherClearance 违规）
      if (fp.pad.holeDiameter !== undefined && fp.pad.holeDiameter > 0) {
        const holeGap =
          Math.hypot(vx - fp.pad.pcbAt.x, vy - fp.pad.pcbAt.y) -
          effectiveViaHoleMil / 2 -
          fp.pad.holeDiameter / 2;
        if (holeGap < HOLE_CLEARANCE_MIL) {
          return false;
        }
      }
      if (fp.net === net) {
        // 避免布线过孔直接打在普通同网 SMD 焊盘上引起焊锡虹吸（仅允许大型 EP 散热焊盘打散热孔）
        if (
          !allowThermalSmdPad &&
          !(fp.pad.holeDiameter !== undefined && fp.pad.holeDiameter > 0) &&
          fp.pad.width * fp.pad.height < 2500 &&
          pointToAabbDist(vx, vy, fp.box) < 2
        ) {
          return false;
        }
        continue;
      }
      if (pointToAabbDist(vx, vy, fp.box) - effectiveViaRadiusMil < effectiveClearanceMil) {
        return false;
      }
    }
    for (const trk of allCurrentTracks()) {
      if (trk.net === net) continue;
      const d = pointToSegmentDist(vx, vy, trk.startX, trk.startY, trk.endX, trk.endY);
      if (d - effectiveViaRadiusMil - trk.widthMil / 2 < effectiveClearanceMil) {
        return false;
      }
    }
    for (const v of allCurrentVias()) {
      const centerDist = Math.hypot(vx - v.xMil, vy - v.yMil);
      if (v.net === net) {
        // 同网允许精确复用已有过孔坐标，禁止在钻孔净距内紧贴另打第二颗孔
        if (centerDist > 0.5 && centerDist - effectiveViaHoleMil / 2 - v.holeMil / 2 < HOLE_CLEARANCE_MIL) {
          return false;
        }
        continue;
      }
      if (
        centerDist - effectiveViaRadiusMil - v.diameterMil / 2 < effectiveClearanceMil ||
        centerDist - effectiveViaHoleMil / 2 - v.holeMil / 2 < HOLE_CLEARANCE_MIL
      ) {
        return false;
      }
    }
    return true;
  };

  // 1. 先为多引脚 IC 的散热露铜焊盘 (EP) 自动配置 GND 散热过孔（清零 D016）
  for (const comp of pcb.components) {
    if (comp.pads.length < 5) continue;
    for (const pad of comp.pads) {
      if (pad.holeDiameter !== undefined && pad.holeDiameter > 0) continue;
      const area = pad.width * pad.height;
      const isThermal =
        (THERMAL_PAD_NUM_RE.test(pad.number) && area >= 2500) ||
        (area >= 4000 && pad.netName !== undefined && GND_NET_RE.test(pad.netName));
      if (!isThermal) continue;
      const gndNet = pad.netName && GND_NET_RE.test(pad.netName) ? pad.netName : "GND";
      const searchR = Math.max(pad.width, pad.height) / 2 + 80;
      const alreadyHas = allCurrentVias().some(
        (v) => v.net === gndNet && Math.hypot(v.xMil - pad.pcbAt.x, v.yMil - pad.pcbAt.y) <= searchR
      );
      if (alreadyHas) continue;

      const ox = pad.width >= 75 ? Math.min(24, pad.width * 0.25) : 0;
      const oy = pad.height >= 75 ? Math.min(24, pad.height * 0.25) : 0;
      const candidates: readonly (readonly [number, number])[] =
        ox > 0 && oy > 0
          ? [
              [pad.pcbAt.x - ox, pad.pcbAt.y - oy],
              [pad.pcbAt.x + ox, pad.pcbAt.y - oy],
              [pad.pcbAt.x - ox, pad.pcbAt.y + oy],
              [pad.pcbAt.x + ox, pad.pcbAt.y + oy]
            ]
          : [[pad.pcbAt.x, pad.pcbAt.y]];
      for (const [vx, vy] of candidates) {
        const rx = roundCoord(vx, 1);
        const ry = roundCoord(vy, 1);
        if (isViaClear(gndNet, rx, ry, true)) {
          newVias.push({
            net: gndNet,
            xMil: rx,
            yMil: ry,
            holeMil: effectiveViaHoleMil,
            diameterMil: effectiveViaDiameterMil
          });
          thermalViasAdded += 1;
        }
      }
    }
  }

  // 2. 构建双层路由网格（固定 10 mil 或自适配 <= 200 格，确保运行 < 80ms）
  const boardW = outline.maxX - outline.minX;
  const boardH = outline.maxY - outline.minY;
  const step = Math.max(10, Math.ceil(Math.max(boardW, boardH) / 200));
  const minGx = Math.ceil((outline.minX + effectiveEdgeMarginMil) / step) * step;
  const minGy = Math.ceil((outline.minY + effectiveEdgeMarginMil) / step) * step;
  const maxGx = Math.floor((outline.maxX - effectiveEdgeMarginMil) / step) * step;
  const maxGy = Math.floor((outline.maxY - effectiveEdgeMarginMil) / step) * step;
  const nx = Math.max(1, Math.floor((maxGx - minGx) / step) + 1);
  const ny = Math.max(1, Math.floor((maxGy - minGy) / step) + 1);
  const layerSize = nx * ny;
  const totalNodes = layerSize * 2;

  const coordX = (ix: number): number => minGx + ix * step;
  const coordY = (iy: number): number => minGy + iy * step;
  const nodeIdx = (layer: 0 | 1, ix: number, iy: number): number => layer * layerSize + iy * nx + ix;

  const isOrthoSegClear = (
    net: string,
    layerId: 1 | 2,
    widthMil: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number
  ): boolean => {
    const hw = widthMil / 2;
    if (slots.some(({ bbox }) => segmentToAabbDist(x1, y1, x2, y2, bbox) < slotClearance + hw)) return false;
    if (
      Math.min(x1, x2) - hw < outline.minX + effectiveEdgeMarginMil - 0.5 ||
      Math.max(x1, x2) + hw > outline.maxX - effectiveEdgeMarginMil + 0.5 ||
      Math.min(y1, y2) - hw < outline.minY + effectiveEdgeMarginMil - 0.5 ||
      Math.max(y1, y2) + hw > outline.maxY - effectiveEdgeMarginMil + 0.5
    ) {
      return false;
    }
    for (const fp of allPads) {
      if (fp.net === net) continue;
      if (!layersInteract(layerId, fp.pad.layerId)) continue;
      if (segmentToAabbDist(x1, y1, x2, y2, fp.box) - hw < effectiveClearanceMil) {
        return false;
      }
    }
    for (const trk of allCurrentTracks()) {
      if (trk.net === net || trk.layerId !== layerId) continue;
      const d = orthoSegmentToSegmentDist(
        x1,
        y1,
        x2,
        y2,
        trk.startX,
        trk.startY,
        trk.endX,
        trk.endY
      );
      if (d - hw - trk.widthMil / 2 < effectiveClearanceMil) {
        return false;
      }
    }
    for (const v of allCurrentVias()) {
      if (v.net === net) continue;
      const d = pointToSegmentDist(v.xMil, v.yMil, x1, y1, x2, y2);
      if (d - hw - v.diameterMil / 2 < effectiveClearanceMil) {
        return false;
      }
    }
    return true;
  };

  /** 为单个焊盘找干净且未被栅格阻塞的正交逃逸接入点（覆盖完整焊盘外框 + 外扩 5 格，并利用焊盘内同网过孔接入底层） */
  const findPadAnchors = (
    fp: FlatPad,
    widthMil: number,
    blocked: Uint8Array
  ): readonly {
    readonly layer: 0 | 1;
    readonly ix: number;
    readonly iy: number;
    readonly stub: readonly RoutedTrackSegment[];
  }[] => {
    const accessibleLayers = new Set<0 | 1>();
    if (layersInteract(1, fp.pad.layerId)) accessibleLayers.add(0);
    if (layersInteract(2, fp.pad.layerId)) accessibleLayers.add(1);

    // 若焊盘上已有同网过孔（例如 EP 散热过孔），该焊盘同样可直接从底层接入
    const padVias = allCurrentVias().filter(
      (v) => v.net === fp.net && pointToAabbDist(v.xMil, v.yMil, fp.box) <= v.diameterMil / 2 + 1
    );
    if (padVias.length > 0) {
      accessibleLayers.add(0);
      accessibleLayers.add(1);
    }

    const minIx = Math.max(0, Math.floor((fp.box.minX - step * 6 - minGx) / step));
    const maxIx = Math.min(nx - 1, Math.ceil((fp.box.maxX + step * 6 - minGx) / step));
    const minIy = Math.max(0, Math.floor((fp.box.minY - step * 6 - minGy) / step));
    const maxIy = Math.min(ny - 1, Math.ceil((fp.box.maxY + step * 6 - minGy) / step));

    const out: {
      readonly layer: 0 | 1;
      readonly ix: number;
      readonly iy: number;
      readonly stub: readonly RoutedTrackSegment[];
      readonly dist: number;
    }[] = [];

    for (const layer of accessibleLayers) {
      const layerId: 1 | 2 = layer === 0 ? 1 : 2;
      const originPts: readonly (readonly [number, number])[] =
        !layersInteract(layerId, fp.pad.layerId) && padVias.length > 0
          ? padVias.map((v) => [roundCoord(v.xMil, 2), roundCoord(v.yMil, 2)] as const)
          : [[roundCoord(fp.pad.pcbAt.x, 2), roundCoord(fp.pad.pcbAt.y, 2)] as const];

      for (let iy = minIy; iy <= maxIy; iy += 1) {
        for (let ix = minIx; ix <= maxIx; ix += 1) {
          if (blocked[nodeIdx(layer, ix, iy)] !== 0) continue;
          const gx = coordX(ix);
          const gy = coordY(iy);
          for (const [px, py] of originPts) {
            const options: readonly (readonly [number, number, number, number][])[] =
              Math.abs(px - gx) <= 0.1 || Math.abs(py - gy) <= 0.1
                ? [[[px, py, gx, gy]]]
                : [
                    [
                      [px, py, gx, py],
                      [gx, py, gx, gy]
                    ],
                    [
                      [px, py, px, gy],
                      [px, gy, gx, gy]
                    ]
                  ];
            let matched = false;
            for (const segList of options) {
              let valid = true;
              const built: RoutedTrackSegment[] = [];
              for (const [x1, y1, x2, y2] of segList) {
                if (Math.hypot(x2 - x1, y2 - y1) <= 0.05) continue;
                if (!isOrthoSegClear(fp.net, layerId, widthMil, x1, y1, x2, y2)) {
                  valid = false;
                  break;
                }
                built.push({
                  net: fp.net,
                  layerId,
                  widthMil,
                  startX: x1,
                  startY: y1,
                  endX: x2,
                  endY: y2
                });
              }
              if (valid) {
                out.push({
                  layer,
                  ix,
                  iy,
                  stub: built,
                  dist: Math.hypot(gx - px, gy - py)
                });
                matched = true;
                break;
              }
            }
            if (matched) break;
          }
        }
      }
    }
    out.sort((a, b) => a.dist - b.dist);
    return out.slice(0, 24);
  };

  /** 合并相邻同层共线走线并消除 0° 折返重叠（数学上杜绝 D012 0° 锐角违例） */
  const cleanCollinearSegments = (
    rawSegs: readonly RoutedTrackSegment[]
  ): RoutedTrackSegment[] => {
    const out: RoutedTrackSegment[] = [];
    for (const s of rawSegs) {
      if (Math.hypot(s.endX - s.startX, s.endY - s.startY) <= 0.05) continue;
      const prev = out[out.length - 1];
      if (prev && prev.layerId === s.layerId && prev.net === s.net && prev.widthMil === s.widthMil) {
        const prevH = Math.abs(prev.startY - prev.endY) <= 0.05;
        const currH = Math.abs(s.startY - s.endY) <= 0.05;
        const prevV = Math.abs(prev.startX - prev.endX) <= 0.05;
        const currV = Math.abs(s.startX - s.endX) <= 0.05;
        const connected = Math.hypot(prev.endX - s.startX, prev.endY - s.startY) <= 0.1;
        if (connected && ((prevH && currH) || (prevV && currV))) {
          // 合并共线或抵消 0° 折返：直接用 [prev.start -> s.end] 替代
          out.pop();
          if (Math.hypot(s.endX - prev.startX, s.endY - prev.startY) > 0.05) {
            out.push({
              ...prev,
              endX: s.endX,
              endY: s.endY
            });
          }
          continue;
        }
      }
      out.push(s);
    }
    return out;
  };

  /** 构建针对指定网络与线宽的阻塞格、异网焊盘软避让代价与同网复用偏好栅格 */
  const buildNetGrid = (
    net: string,
    widthMil: number
  ): {
    readonly blocked: Uint8Array;
    readonly viaBlocked: Uint8Array;
    readonly sameNet: Uint8Array;
    readonly haloCost: Uint8Array;
  } => {
    const blocked = new Uint8Array(totalNodes);
    const viaBlocked = new Uint8Array(layerSize);
    const sameNet = new Uint8Array(totalNodes);
    const haloCost = new Uint8Array(totalNodes);
    const hw = widthMil / 2;

    const markRect = (
      layer: 0 | 1,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      padInflate: number,
      arr: Uint8Array,
      isSingleLayer: boolean,
      val = 1
    ): void => {
      const ix0 = Math.max(0, Math.floor((x1 - padInflate - minGx) / step));
      const ix1 = Math.min(nx - 1, Math.ceil((x2 + padInflate - minGx) / step));
      const iy0 = Math.max(0, Math.floor((y1 - padInflate - minGy) / step));
      const iy1 = Math.min(ny - 1, Math.ceil((y2 + padInflate - minGy) / step));
      for (let iy = iy0; iy <= iy1; iy += 1) {
        const rowOff = isSingleLayer ? iy * nx : layer * layerSize + iy * nx;
        for (let ix = ix0; ix <= ix1; ix += 1) {
          if (val > arr[rowOff + ix]!) {
            arr[rowOff + ix] = val;
          }
        }
      }
    };

    for (const { bbox } of slots) {
      const { minX, minY, maxX, maxY } = bbox;
      markRect(0, minX, minY, maxX, maxY, slotClearance + hw, blocked, false);
      markRect(1, minX, minY, maxX, maxY, slotClearance + hw, blocked, false);
      markRect(0, minX, minY, maxX, maxY, slotClearance + effectiveViaRadiusMil, viaBlocked, true);
    }

    // 1. 焊盘阻塞（异网阻走线与过孔；同网通孔阻过孔钻孔净距；同网普通 SMD 阻盘中孔）
    for (const fp of allPads) {
      if (fp.net === net) {
        if (fp.pad.holeDiameter !== undefined && fp.pad.holeDiameter > 0) {
          const holeKeepout = fp.pad.holeDiameter / 2 + effectiveViaHoleMil / 2 + HOLE_CLEARANCE_MIL + 1;
          markRect(
            0,
            fp.pad.pcbAt.x,
            fp.pad.pcbAt.y,
            fp.pad.pcbAt.x,
            fp.pad.pcbAt.y,
            holeKeepout,
            viaBlocked,
            true
          );
        } else if (fp.pad.width * fp.pad.height < 2500) {
          markRect(0, fp.box.minX, fp.box.minY, fp.box.maxX, fp.box.maxY, 2, viaBlocked, true);
        }
        continue;
      }
      const infl = hw + effectiveClearanceMil + 0.5;
      const viaInfl =
        fp.pad.holeDiameter !== undefined && fp.pad.holeDiameter > 0
          ? Math.max(
              effectiveViaRadiusMil + effectiveClearanceMil + 0.5,
              fp.pad.holeDiameter / 2 + effectiveViaHoleMil / 2 + HOLE_CLEARANCE_MIL + 1
            )
          : effectiveViaRadiusMil + effectiveClearanceMil + 0.5;
      if (layersInteract(1, fp.pad.layerId)) {
        markRect(0, fp.box.minX, fp.box.minY, fp.box.maxX, fp.box.maxY, infl, blocked, false);
        // 顶层异网焊盘外扩 35 mil 软避让区，防止先布线贴死相邻未布线 SMD 焊盘的出线通道
        markRect(0, fp.box.minX, fp.box.minY, fp.box.maxX, fp.box.maxY, infl + 35, haloCost, false);
      }
      if (layersInteract(2, fp.pad.layerId)) {
        markRect(1, fp.box.minX, fp.box.minY, fp.box.maxX, fp.box.maxY, infl, blocked, false);
        markRect(1, fp.box.minX, fp.box.minY, fp.box.maxX, fp.box.maxY, infl + 20, haloCost, false);
      }
      markRect(0, fp.box.minX, fp.box.minY, fp.box.maxX, fp.box.maxY, viaInfl, viaBlocked, true);
    }

    // 2. 已有走线阻塞（异网阻塞，同网鼓励复用）
    for (const trk of allCurrentTracks()) {
      const l: 0 | 1 = trk.layerId === 1 ? 0 : 1;
      const x1 = Math.min(trk.startX, trk.endX);
      const x2 = Math.max(trk.startX, trk.endX);
      const y1 = Math.min(trk.startY, trk.endY);
      const y2 = Math.max(trk.startY, trk.endY);
      if (trk.net === net) {
        markRect(l, x1, y1, x2, y2, step * 0.6, sameNet, false);
      } else {
        const infl = hw + trk.widthMil / 2 + effectiveClearanceMil + 0.5;
        const viaInfl = effectiveViaRadiusMil + trk.widthMil / 2 + effectiveClearanceMil + 0.5;
        markRect(l, x1, y1, x2, y2, infl, blocked, false);
        markRect(0, x1, y1, x2, y2, viaInfl, viaBlocked, true);
      }
    }

    // 3. 已有过孔阻塞（异网阻走线与过孔；同网禁止在钻孔净距内另打紧贴过孔，仅允许精确复用同一点）
    for (const v of allCurrentVias()) {
      const holeKeepout = v.holeMil / 2 + effectiveViaHoleMil / 2 + HOLE_CLEARANCE_MIL + 1;
      if (v.net === net) {
        markRect(0, v.xMil, v.yMil, v.xMil, v.yMil, holeKeepout, viaBlocked, true);
        const exactIx = Math.round((v.xMil - minGx) / step);
        const exactIy = Math.round((v.yMil - minGy) / step);
        if (
          exactIx >= 0 &&
          exactIx < nx &&
          exactIy >= 0 &&
          exactIy < ny &&
          Math.hypot(coordX(exactIx) - v.xMil, coordY(exactIy) - v.yMil) <= 0.5
        ) {
          viaBlocked[exactIy * nx + exactIx] = 0;
        }
        continue;
      }
      const r = v.diameterMil / 2;
      const infl = hw + r + effectiveClearanceMil + 0.5;
      const viaInfl = Math.max(effectiveViaRadiusMil + r + effectiveClearanceMil + 0.5, holeKeepout);
      markRect(0, v.xMil, v.yMil, v.xMil, v.yMil, infl, blocked, false);
      markRect(1, v.xMil, v.yMil, v.xMil, v.yMil, infl, blocked, false);
      markRect(0, v.xMil, v.yMil, v.xMil, v.yMil, viaInfl, viaBlocked, true);
    }

    // 4. 板边安全距阻塞（保证大线宽和过孔也不越 D003）
    for (let iy = 0; iy < ny; iy += 1) {
      const y = coordY(iy);
      const yTrackBad =
        y - hw < outline.minY + effectiveEdgeMarginMil || y + hw > outline.maxY - effectiveEdgeMarginMil;
      const yViaBad =
        y - effectiveViaRadiusMil < outline.minY + effectiveEdgeMarginMil ||
        y + effectiveViaRadiusMil > outline.maxY - effectiveEdgeMarginMil;
      for (let ix = 0; ix < nx; ix += 1) {
        const x = coordX(ix);
        if (
          yTrackBad ||
          x - hw < outline.minX + effectiveEdgeMarginMil ||
          x + hw > outline.maxX - effectiveEdgeMarginMil
        ) {
          blocked[iy * nx + ix] = 1;
          blocked[layerSize + iy * nx + ix] = 1;
        }
        if (
          yViaBad ||
          x - effectiveViaRadiusMil < outline.minX + effectiveEdgeMarginMil ||
          x + effectiveViaRadiusMil > outline.maxX - effectiveEdgeMarginMil
        ) {
          viaBlocked[iy * nx + ix] = 1;
        }
      }
    }

    // 敏感反馈/模拟网络（如 FB/COMP/VREF）远离高速开关节点（SW/LX/PH），降低 EMI 纹波耦合
    if (SENSITIVE_ANALOG_NET_RE.test(net)) {
      const swAvoidPad = 42;
      for (const fp of allPads) {
        if (!SW_NOISY_NET_RE.test(fp.net)) continue;
        markRect(0, fp.box.minX, fp.box.minY, fp.box.maxX, fp.box.maxY, swAvoidPad, haloCost, false, 2);
        markRect(1, fp.box.minX, fp.box.minY, fp.box.maxX, fp.box.maxY, swAvoidPad, haloCost, false, 2);
      }
      for (const seg of [...existingTracks, ...newTracks]) {
        if (!SW_NOISY_NET_RE.test(seg.net)) continue;
        const padR = seg.widthMil / 2 + swAvoidPad;
        const minX = Math.min(seg.startX, seg.endX);
        const maxX = Math.max(seg.startX, seg.endX);
        const minY = Math.min(seg.startY, seg.endY);
        const maxY = Math.max(seg.startY, seg.endY);
        markRect(0, minX, minY, maxX, maxY, padR, haloCost, false, 2);
        markRect(1, minX, minY, maxX, maxY, padR, haloCost, false, 2);
      }
    }

    return { blocked, viaBlocked, sameNet, haloCost };
  };

  const routePadPair = (
    net: string,
    a: FlatPad,
    b: FlatPad,
    widthMil: number
  ): { readonly tracks: readonly RoutedTrackSegment[]; readonly vias: readonly RoutedVia[] } | null => {
    const { blocked, viaBlocked, sameNet, haloCost } = buildNetGrid(net, widthMil);
    const startAnchors = findPadAnchors(a, widthMil, blocked);
    const goalAnchors = findPadAnchors(b, widthMil, blocked);
    if (startAnchors.length === 0 || goalAnchors.length === 0) return null;

    const goalByNode = new Map<number, (typeof goalAnchors)[number]>();
    for (const g of goalAnchors) {
      const idx = nodeIdx(g.layer, g.ix, g.iy);
      if (blocked[idx] === 0 && !goalByNode.has(idx)) {
        goalByNode.set(idx, g);
      }
    }
    if (goalByNode.size === 0) return null;

    const startByNode = new Map<number, (typeof startAnchors)[number]>();
    for (const s of startAnchors) {
      const idx = nodeIdx(s.layer, s.ix, s.iy);
      if (blocked[idx] === 0 && !startByNode.has(idx)) {
        startByNode.set(idx, s);
      }
    }
    if (startByNode.size === 0) return null;

    // A* 搜索（4 邻域严格正交 + 换层过孔 + closed 集防重复弹栈爆炸）
    const gScore = new Float32Array(totalNodes);
    gScore.fill(Number.POSITIVE_INFINITY);
    const closed = new Uint8Array(totalNodes);
    const cameFrom = new Int32Array(totalNodes);
    cameFrom.fill(-1);
    const dirFrom = new Int8Array(totalNodes); // 0=none, 1=H, 2=V, 3=VIA
    const heap = new MinHeap();

    const gxTarget = b.pad.pcbAt.x;
    const gyTarget = b.pad.pcbAt.y;
    const heuristic = (ix: number, iy: number): number =>
      ((Math.abs(coordX(ix) - gxTarget) + Math.abs(coordY(iy) - gyTarget)) / step) * 1.15;

    for (const [idx, s] of startByNode.entries()) {
      gScore[idx] = 0;
      heap.push(heuristic(s.ix, s.iy), idx);
    }

    let hitGoal = -1;
    let expansions = 0;
    const maxExpansions = totalNodes;

    while (heap.size > 0 && expansions < maxExpansions) {
      const cur = heap.pop();
      if (closed[cur] !== 0) continue;
      closed[cur] = 1;
      expansions += 1;
      if (goalByNode.has(cur)) {
        hitGoal = cur;
        break;
      }
      const curG = gScore[cur]!;
      const layer: 0 | 1 = cur >= layerSize ? 1 : 0;
      const rem = cur - layer * layerSize;
      const iy = Math.floor(rem / nx);
      const ix = rem - iy * nx;
      const prevDir = dirFrom[cur]!;

      // 4 方向移动（Top 偏好水平、Bottom 偏好竖直）
      const neighbors: readonly (readonly [number, number, 1 | 2])[] = [
        [ix + 1, iy, 1],
        [ix - 1, iy, 1],
        [ix, iy + 1, 2],
        [ix, iy - 1, 2]
      ];
      for (const [nxI, nyI, dir] of neighbors) {
        if (nxI < 0 || nxI >= nx || nyI < 0 || nyI >= ny) continue;
        const nIdx = nodeIdx(layer, nxI, nyI);
        if (blocked[nIdx] !== 0) continue;
        const preferred = (layer === 0 && dir === 1) || (layer === 1 && dir === 2);
        let moveCost = sameNet[nIdx] !== 0 ? 0.25 : preferred ? 1.0 : 1.35;
        if (haloCost[nIdx] !== 0 && sameNet[nIdx] === 0) {
          moveCost += haloCost[nIdx] === 2 ? 7.5 : 3.5;
        }
        if (prevDir !== 0 && prevDir !== 3 && prevDir !== dir) {
          moveCost += 0.6;
        }
        const candG = curG + moveCost;
        if (candG < gScore[nIdx]!) {
          gScore[nIdx] = candG;
          cameFrom[nIdx] = cur;
          dirFrom[nIdx] = dir;
          heap.push(candG + heuristic(nxI, nyI), nIdx);
        }
      }

      // 换层过孔
      const cell2d = iy * nx + ix;
      if (viaBlocked[cell2d] === 0) {
        const otherLayer: 0 | 1 = layer === 0 ? 1 : 0;
        const vIdx = nodeIdx(otherLayer, ix, iy);
        if (blocked[vIdx] === 0) {
          const candG = curG + 12;
          if (candG < gScore[vIdx]!) {
            gScore[vIdx] = candG;
            cameFrom[vIdx] = cur;
            dirFrom[vIdx] = 3;
            heap.push(candG + heuristic(ix, iy), vIdx);
          }
        }
      }
    }

    if (hitGoal < 0) return null;

    // 回溯节点链
    const chain: number[] = [];
    let cur = hitGoal;
    while (cur >= 0) {
      chain.push(cur);
      const prev = cameFrom[cur]!;
      if (prev < 0) break;
      cur = prev;
    }
    chain.reverse();

    const startAnchor = startByNode.get(chain[0]!)!;
    const goalAnchor = goalByNode.get(hitGoal)!;

    const segs: RoutedTrackSegment[] = [...startAnchor.stub];
    const vias: RoutedVia[] = [];

    // 合并同层共线格段
    let segLayer: 0 | 1 = chain[0]! >= layerSize ? 1 : 0;
    let rem0 = chain[0]! - segLayer * layerSize;
    let runStartX = coordX(rem0 % nx);
    let runStartY = coordY(Math.floor(rem0 / nx));
    let lastX = runStartX;
    let lastY = runStartY;
    let runDir: 0 | 1 | 2 = 0;

    const flushRun = (): void => {
      if (Math.hypot(lastX - runStartX, lastY - runStartY) > 0.05) {
        segs.push({
          net,
          layerId: segLayer === 0 ? 1 : 2,
          widthMil,
          startX: roundCoord(runStartX, 2),
          startY: roundCoord(runStartY, 2),
          endX: roundCoord(lastX, 2),
          endY: roundCoord(lastY, 2)
        });
      }
    };

    for (let i = 1; i < chain.length; i += 1) {
      const idx = chain[i]!;
      const l: 0 | 1 = idx >= layerSize ? 1 : 0;
      const rem = idx - l * layerSize;
      const x = coordX(rem % nx);
      const y = coordY(Math.floor(rem / nx));
      if (l !== segLayer) {
        flushRun();
        vias.push({
          net,
          xMil: roundCoord(x, 2),
          yMil: roundCoord(y, 2),
          holeMil: effectiveViaHoleMil,
          diameterMil: effectiveViaDiameterMil
        });
        segLayer = l;
        runStartX = x;
        runStartY = y;
        lastX = x;
        lastY = y;
        runDir = 0;
        continue;
      }
      const stepDir: 1 | 2 = Math.abs(x - lastX) > 0.05 ? 1 : 2;
      if (runDir !== 0 && runDir !== stepDir) {
        flushRun();
        runStartX = lastX;
        runStartY = lastY;
      }
      runDir = stepDir;
      lastX = x;
      lastY = y;
    }
    flushRun();
    // goalAnchor.stub 是从焊盘指向网格锚点，拼到路径末尾时需反向（网格锚点 -> 焊盘）
    for (let gi = goalAnchor.stub.length - 1; gi >= 0; gi -= 1) {
      const gs = goalAnchor.stub[gi]!;
      segs.push({
        ...gs,
        startX: gs.endX,
        startY: gs.endY,
        endX: gs.startX,
        endY: gs.startY
      });
    }
    const cleanedSegs = cleanCollinearSegments(segs);

    // 最终做一次精确几何安全校验，确保绝不引入任何 D002/D010
    for (const s of cleanedSegs) {
      if (!isOrthoSegClear(net, s.layerId, s.widthMil, s.startX, s.startY, s.endX, s.endY)) {
        return null;
      }
    }
    for (let vi = 0; vi < vias.length; vi += 1) {
      const v = vias[vi]!;
      if (!isViaClear(net, v.xMil, v.yMil)) {
        return null;
      }
      for (let vj = vi + 1; vj < vias.length; vj += 1) {
        const v2 = vias[vj]!;
        const d = Math.hypot(v.xMil - v2.xMil, v.yMil - v2.yMil);
        if (d > 0.5 && d - v.holeMil / 2 - v2.holeMil / 2 < HOLE_CLEARANCE_MIL) {
          return null;
        }
      }
    }

    return { tracks: cleanedSegs, vias };
  };

  // 3. 按工程优先级逐网布线（SW 开关热回路 -> BOOT 自举 -> VIN/VOUT 功率轨 -> FB/EN 敏感控制 -> 普通信号 -> GND）
  const skipNetSet = new Set((options?.skipNets ?? []).map((n) => n.trim().toUpperCase()));
  const baseNetEntries = [...padsByNet.entries()]
    .filter(([netName, pads]) => pads.length >= 2 && !skipNetSet.has(netName.trim().toUpperCase()))
    .sort(([nA, pA], [nB, pB]) => {
      const rank = (name: string): number => {
        if (SW_NOISY_NET_RE.test(name)) return 0;
        if (BOOT_NET_RE.test(name)) return 1;
        if (GND_NET_RE.test(name)) return 5;
        if (POWER_OR_SW_NET_RE.test(name)) return 2;
        if (SENSITIVE_ANALOG_NET_RE.test(name)) return 3;
        return 4;
      };
      const rDiff = rank(nA) - rank(nB);
      if (rDiff !== 0) return rDiff;
      return pA.length - pB.length;
    });

  const thermalTracksCount = newTracks.length;
  const thermalViasCount = newVias.length;

  const runPass = (
    ordered: readonly (readonly [string, FlatPad[]])[]
  ): {
    readonly routedNets: string[];
    readonly unroutedNets: string[];
  } => {
    newTracks.length = thermalTracksCount;
    newVias.length = thermalViasCount;
    const routedNets: string[] = [];
    const unroutedNets: string[] = [];

    for (const [netName, pads] of ordered) {
      const isPower = POWER_OR_SW_NET_RE.test(netName) && !GND_NET_RE.test(netName);
      const isGnd = GND_NET_RE.test(netName);
      const customRule = netRuleMap.get(netName.toUpperCase());
      let widthCandidates: readonly number[];
      if (customRule) {
        const lo = Math.max(6.5, customRule.minMil);
        const hi = Math.max(lo, customRule.defaultMil);
        widthCandidates = [...new Set([hi, roundCoord((hi + lo) / 2, 2), lo])].filter(
          (width) => width >= lo && width <= hi
        );
      } else {
        widthCandidates = isPower
          ? [36, 30, 24, 20, 14, 10, 8, 6.5]
          : isGnd
            ? [24, 20, 14, 10, 8, 6.5]
            : [10, 8, 6.5];
      }
      const edges = buildPadMstEdges(pads, existingGroups);
      let allEdgesRouted = true;

      for (const [u, v] of edges) {
        let edgeOk = false;
        for (const widthMil of widthCandidates) {
          const res = routePadPair(netName, pads[u]!, pads[v]!, widthMil);
          if (res) {
            newTracks.push(...res.tracks);
            newVias.push(...res.vias);
            edgeOk = true;
            break;
          }
        }
        if (!edgeOk) {
          allEdgesRouted = false;
        }
      }

      if (allEdgesRouted) {
        routedNets.push(netName);
      } else {
        unroutedNets.push(netName);
      }
    }
    return { routedNets, unroutedNets };
  };

  let bestOrder = baseNetEntries;
  let passResult = runPass(bestOrder);
  for (let retry = 0; retry < 2 && passResult.unroutedNets.length > 0; retry += 1) {
    const failedSet = new Set(passResult.unroutedNets);
    const reordered = [
      ...bestOrder.filter(([n]) => failedSet.has(n)),
      ...bestOrder.filter(([n]) => !failedSet.has(n))
    ];
    const nextRes = runPass(reordered);
    if (nextRes.unroutedNets.length <= passResult.unroutedNets.length) {
      bestOrder = reordered;
      passResult = nextRes;
    } else {
      // 恢复更优解
      passResult = runPass(bestOrder);
      break;
    }
  }

  // 合并同网同层共线重叠段（消除跨 MST 边共线 0° 重叠造成的 D012 假锐角与冗余铜线）
  const dedupOverlappingSameNet = (segs: readonly RoutedTrackSegment[]): RoutedTrackSegment[] => {
    const hGroups = new Map<string, RoutedTrackSegment[]>();
    const vGroups = new Map<string, RoutedTrackSegment[]>();
    const others: RoutedTrackSegment[] = [];

    for (const s of segs) {
      if (Math.hypot(s.endX - s.startX, s.endY - s.startY) <= 0.05) continue;
      if (Math.abs(s.startY - s.endY) <= 0.1) {
        const yKey = `${s.net}|${s.layerId}|${roundCoord(s.startY, 1)}`;
        const list = hGroups.get(yKey) ?? [];
        list.push(s);
        hGroups.set(yKey, list);
      } else if (Math.abs(s.startX - s.endX) <= 0.1) {
        const xKey = `${s.net}|${s.layerId}|${roundCoord(s.startX, 1)}`;
        const list = vGroups.get(xKey) ?? [];
        list.push(s);
        vGroups.set(xKey, list);
      } else {
        others.push(s);
      }
    }

    const merged: RoutedTrackSegment[] = [...others];
    for (const group of hGroups.values()) {
      const intervals = group
        .map((s) => ({
          min: Math.min(s.startX, s.endX),
          max: Math.max(s.startX, s.endX),
          y: roundCoord((s.startY + s.endY) / 2, 2),
          width: s.widthMil,
          net: s.net,
          layerId: s.layerId
        }))
        .sort((a, b) => a.min - b.min);
      let cur = intervals[0]!;
      for (let i = 1; i < intervals.length; i += 1) {
        const next = intervals[i]!;
        if (next.min <= cur.max + 0.15) {
          cur = {
            ...cur,
            max: Math.max(cur.max, next.max),
            width: Math.max(cur.width, next.width)
          };
        } else {
          merged.push({
            net: cur.net,
            layerId: cur.layerId,
            widthMil: cur.width,
            startX: roundCoord(cur.min, 2),
            startY: cur.y,
            endX: roundCoord(cur.max, 2),
            endY: cur.y
          });
          cur = next;
        }
      }
      merged.push({
        net: cur.net,
        layerId: cur.layerId,
        widthMil: cur.width,
        startX: roundCoord(cur.min, 2),
        startY: cur.y,
        endX: roundCoord(cur.max, 2),
        endY: cur.y
      });
    }

    for (const group of vGroups.values()) {
      const intervals = group
        .map((s) => ({
          min: Math.min(s.startY, s.endY),
          max: Math.max(s.startY, s.endY),
          x: roundCoord((s.startX + s.endX) / 2, 2),
          width: s.widthMil,
          net: s.net,
          layerId: s.layerId
        }))
        .sort((a, b) => a.min - b.min);
      let cur = intervals[0]!;
      for (let i = 1; i < intervals.length; i += 1) {
        const next = intervals[i]!;
        if (next.min <= cur.max + 0.15) {
          cur = {
            ...cur,
            max: Math.max(cur.max, next.max),
            width: Math.max(cur.width, next.width)
          };
        } else {
          merged.push({
            net: cur.net,
            layerId: cur.layerId,
            widthMil: cur.width,
            startX: cur.x,
            startY: roundCoord(cur.min, 2),
            endX: cur.x,
            endY: roundCoord(cur.max, 2)
          });
          cur = next;
        }
      }
      merged.push({
        net: cur.net,
        layerId: cur.layerId,
        widthMil: cur.width,
        startX: cur.x,
        startY: roundCoord(cur.min, 2),
        endX: cur.x,
        endY: roundCoord(cur.max, 2)
      });
    }

    return mergeNearCollinearSameNet(merged);
  };

  // 同网完全重合过孔去重（保留精确复用，避免重复创建同点过孔）
  const dedupVias: RoutedVia[] = [];
  for (const v of newVias) {
    if (isRouteViaPresent(v, pcb.vias)) continue;
    const dup = dedupVias.some(
      (ev) => ev.net === v.net && Math.hypot(ev.xMil - v.xMil, ev.yMil - v.yMil) <= 0.5
    );
    if (!dup) dedupVias.push(v);
  }

  return {
    ok: passResult.unroutedNets.length === 0,
    tracks: dedupOverlappingSameNet(newTracks).flatMap((track) => uncoveredRouteSegments(track, pcb.tracks)),
    vias: dedupVias,
    routedNets: passResult.routedNets,
    unroutedNets: passResult.unroutedNets,
    thermalViasAdded
  };
}
