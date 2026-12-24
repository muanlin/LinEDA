/**
 * LinEDA - 确定性双层 PCB 自动布线与散热过孔生成器 (auto-route)
 *
 * 基于真实 `.epcb2` 几何或库试布快照执行双层正交网格 A*。
 * 圆孔旁允许局部 45° 扇出，长直角在净距允许时改为 45° 倒角。按网络类尝试线宽，保留异网铜边、板边和孔槽净距。
 * 过孔换层和 EP 散热过孔另行检查钻孔间距。
 */

import type {
  BoundingBox2D,
  EdaPcbTransactionOp,
  Eprj3PadGeometry,
  Eprj3PcbGeometry
} from "../contracts/eda.ts";
import { asPcbMil, padBounds, pcbPoint, roundCoord } from "../eprj3/units.ts";
import { boardEdgeGap, isGroundNet, plannedGroundNet, classifyThermalPad, layersInteract, pointToAabbDist, pointToSegmentDist, routeSegmentToAabbDist, segmentToSegmentDist, segmentToSlotDist } from "../shared/pcb-geometry.ts";
import { checkPcbCopperConnectivity, checkTrackViaClearance, getPcbCopperPadGroups } from "../verify/local-drc.ts";
import type { AnnotatedRatline } from "./ratline-annotation.ts";
import { isRouteViaPresent, prepareRouteTracks, projectCopper, SLOT_CLEARANCE_MIL, uncoveredRouteSegments } from "./route-readback.ts";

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
  /** 局部补线只处理指定网络，保持其他网络铜线及散热过孔不变。 */
  readonly onlyNet?: string | undefined;
  /**
   * 双层板 GND 平面感知模式：计划后续执行双面 GND 铺铜时，跳过跨板点对点 GND 宽线路由
   * （避免粗地线树切碎顶/底层信号通道导致大量过孔），改为在 SMD 地焊盘附近自动打就近缝合地过孔。
   */
  readonly gndPlanePourPlanned?: boolean | undefined;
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
const SW_NOISY_NET_RE = /^(sw|lx|ph|switch)(_[a-z0-9]+|\d*)$/i;
const SENSITIVE_ANALOG_NET_RE = /^(fb|comp|vref|vsense)(_[a-z0-9]+|\d*)$/i;
const BOOT_NET_RE = /^(boot|bst|btst)(_[a-z0-9]+|\d*)$/i;

const VIA_HOLE_MIL = 12;
export const VIA_DIAMETER_MIL = 24; // 焊环 6 mil > D009 最小 5 mil，且原生满足嘉立创 JLCPCB Capability 最小 24 mil 过孔外径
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
 * 近共线合并：同网同层、轴向平行、垂向中心线偏差 <= NEAR_COLLINEAR_TOL 且沿轴区间重叠/相接的段，
 * 合并为一条（取最长段的垂向坐标）。消除 A* 网格吸附在相邻段间引入的亚 2mil 错位冗余段——
 * 此类冗余段经客户端同网重叠铜合并/规范化后，精确共线回读会误判缺失并触发整批回滚（零走线）。
 * 仅合并同网同层且沿轴重叠的段，不会误并distinct平行走线。
 */
/**
 * 去除同层同网中完全重合、被更长同向线段完全覆盖，或紧贴平行重叠的冗余重复铜线段（保留最宽/最长段）。
 */
export function deduplicateRedundantSameNetTracks(segs: readonly RoutedTrackSegment[]): RoutedTrackSegment[] {
  const valid = segs.filter((s) => Math.hypot(s.endX - s.startX, s.endY - s.startY) >= 0.1);
  const ordered = [...valid].sort((a, b) => {
    const la = Math.hypot(a.endX - a.startX, a.endY - a.startY);
    const lb = Math.hypot(b.endX - b.startX, b.endY - b.startY);
    if (b.widthMil !== a.widthMil) return b.widthMil - a.widthMil;
    return lb - la;
  });
  const kept: RoutedTrackSegment[] = [];
  for (const s of ordered) {
    const sx = s.endX - s.startX;
    const sy = s.endY - s.startY;
    const sLen = Math.hypot(sx, sy);
    const sUx = sx / sLen;
    const sUy = sy / sLen;
    let redundant = false;
    for (const k of kept) {
      if (k.net !== s.net || k.layerId !== s.layerId || k.widthMil + 1e-6 < s.widthMil) continue;
      const kx = k.endX - k.startX;
      const ky = k.endY - k.startY;
      const kLen = Math.hypot(kx, ky);
      const kUx = kx / kLen;
      const kUy = ky / kLen;
      const parallel = Math.abs(sUx * kUy - sUy * kUx) <= 0.04;
      if (!parallel) continue;
      const dStart = pointToSegmentDist(s.startX, s.startY, k.startX, k.startY, k.endX, k.endY);
      const dEnd = pointToSegmentDist(s.endX, s.endY, k.startX, k.startY, k.endX, k.endY);
      const coverTol = Math.max(0.6, Math.min(k.widthMil * 0.4, 5));
      if (dStart <= coverTol && dEnd <= coverTol) {
        redundant = true;
        break;
      }
    }
    if (!redundant) kept.push(s);
  }
  return kept;
}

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
  const initial = routeOnGrid(pcb, options, false);
  if (initial.ok || options?.onlyNet || !pcb.slots?.length) return initial;
  // 孔槽附近粗网格可能封死窄通道。仅在整板失败时重新规划，避免先布的铜线占用逃逸路径。
  const refined = routeOnGrid(pcb, options, true);
  return refined.ok ? refined : initial;
}

function netWidthRules(options?: AutoRoutePcbOptions) {
  return new Map(Object.entries(options?.netTrackWidthsMil ?? {}).map(([net, rule]) => [net.toUpperCase(), rule]));
}

/** 失败回执只使用本次试布的线宽配置和板上实测值，不能从旧版布局推断失败原因。 */
export function routeFailureFacts(pcb: Eprj3PcbGeometry, nets: readonly string[], options?: AutoRoutePcbOptions): string {
  const widths = netWidthRules(options);
  const facts = nets.slice(0, 4).flatMap((net) => {
    const rule = widths.get(net.toUpperCase());
    if (!rule) return [];
    const min = Math.max(6.5, rule.minMil);
    return [`${net} 最小线宽 ${min} mil，默认 ${Math.max(min, rule.defaultMil)} mil`];
  });
  facts.push(`走线净距 ${Math.max(CLEARANCE_MIL, options?.clearanceMil ?? CLEARANCE_MIL)} mil`);
  const outline = pcb.outline;
  if (outline) {
    const affected = pcb.components.filter((part) => pcb.slots?.some((s) => s.id.startsWith(part.recordId + ":")) &&
      part.pads.some((pad) => pad.netName && nets.includes(pad.netName)));
    for (const part of affected.slice(0, 3)) {
      const gap = Math.min(...part.pads.map((pad) => boardEdgeGap(
        padBounds(pad.pcbAt, pad.width, pad.height, part.angle + (pad.padAngleDeg ?? 0)), outline.bbox, outline.cornerRadiusMil)));
      facts.push(`${part.designator} 旋转 ${part.angle}°，最近焊盘距板边 ${roundCoord(gap, 2)} mil`);
    }
  }
  return "本轮 " + facts.join("，") + "。";
}

/** 客户端已计入铜皮。只连接报告的端点对，其他焊盘仍参与避障，不把整网重新生成一棵线树。 */
export function planRatlineRepair(
  board: Eprj3PcbGeometry, lines: readonly AnnotatedRatline[], rules?: AutoRoutePcbOptions
): EdaPcbTransactionOp[] {
  const net = lines[0]?.net;
  const part = board.components[0];
  if (!net || !part || lines.some(line => line.net !== net || line.action === "inspect" ||
      [...line.from.layerIds, ...line.to.layerIds].some(layer => layer !== 1 && layer !== 2))) return [];
  const operations: EdaPcbTransactionOp[] = [];
  let current = board;
  for (const line of lines) {
    // 临时探针让走线端点和过孔也能经过同一套寻路、分层与连通性检查，不写入器件。
    const probes = [line.start, line.end].map((point, index): Eprj3PadGeometry => {
      const { layerIds } = index === 0 ? line.from : line.to;
      return { padId: String(index), number: String(index), netName: net,
        layerId: layerIds.length === 2 ? 12 : layerIds[0]!, local: pcbPoint(0, 0),
        pcbAt: pcbPoint(point.x, point.y), width: asPcbMil(1), height: asPcbMil(1) };
    });
    if (line.from.kind === "pad" && line.to.kind !== "pad") probes.reverse();
    const components = [...board.components, { ...part, recordId: "ratline-probes", designator: "ratline-probes", angle: 0, pads: probes }];
    const plan = routeOnGrid({ ...current, components }, { ...rules, onlyNet: net }, false, probes);
    if (!plan.ok || !plan.routedNets.includes(net)) return [];
    for (const via of plan.vias) operations.push({ op: "add_via", ...via });
    for (const track of prepareRouteTracks(current, plan.tracks, plan.vias)) operations.push({ op: "add_track", ...track });
    current = projectCopper(board, operations);
    const groups = getPcbCopperPadGroups({ ...current, components });
    if (!groups.has(probes[0]!) || groups.get(probes[0]!) !== groups.get(probes[1]!)) return [];
  }
  if (checkTrackViaClearance(current, rules?.clearanceMil).some(f => f.objects?.some(id => id.startsWith("operations["))) ||
      checkPcbCopperConnectivity(current).some(f => f.objects?.[0] === net && f.severity === "error")) return [];
  return operations;
}

function routeOnGrid(
  pcb: Eprj3PcbGeometry,
  options: AutoRoutePcbOptions | undefined,
  refineSlots: boolean,
  terminals?: readonly Eprj3PadGeometry[]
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
  const smdHoleKeepout = effectiveViaHoleMil / 2 + 2;
  const netRuleMap = netWidthRules(options);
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
        box: padBounds(pad.pcbAt, pad.width, pad.height, comp.angle + (pad.padAngleDeg ?? 0)),
        net
      };
      allPads.push(fp);
      if (net !== "" && (!terminals || terminals.includes(pad))) {
        const list = padsByNet.get(net) ?? [];
        list.push(fp);
        padsByNet.set(net, list);
      }
    }
  }

  const skipNetSet = new Set((options?.skipNets ?? []).map((n) => n.trim().toUpperCase()));
  const skipped = (net: string) => skipNetSet.has(net.trim().toUpperCase());
  const existingGroups = new Map(getPcbCopperPadGroups(pcb));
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

  const radius = pcb.outline?.cornerRadiusMil ?? 0;
  const nearCorner = (x: number, y: number, copperRadius: number) => radius > 0 &&
    boardEdgeGap({ minX: x, maxX: x, minY: y, maxY: y }, outline, radius) < effectiveEdgeMarginMil + copperRadius;
  const isViaClear = (net: string, vx: number, vy: number, thermalPad?: Eprj3PadGeometry): boolean => {
    if (slots.some((slot) => segmentToSlotDist(vx, vy, vx, vy, slot) < slotClearance + effectiveViaRadiusMil)) return false;
    if (
      nearCorner(vx, vy, effectiveViaRadiusMil) ||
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
          fp.pad !== thermalPad && !fp.pad.holeDiameter &&
          pointToAabbDist(vx, vy, fp.box) < smdHoleKeepout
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
    if (options?.onlyNet || comp.pads.length < 5) continue;
    for (const pad of comp.pads) {
      if (pad.holeDiameter !== undefined && pad.holeDiameter > 0) continue;
      const area = pad.width * pad.height;
      const isThermal = classifyThermalPad(pad, area);
      if (!isThermal || !pad.netName || !isGroundNet(pad.netName) || skipped(pad.netName)) continue;
      const gndNet = pad.netName;
      const searchR = Math.max(pad.width, pad.height) / 2 + 80;
      const alreadyHas = allCurrentVias().some(
        (v) => v.net === gndNet && Math.hypot(v.xMil - pad.pcbAt.x, v.yMil - pad.pcbAt.y) <= searchR
      );
      if (alreadyHas) continue;

      const minPitch = effectiveViaHoleMil + HOLE_CLEARANCE_MIL + 4;
      const minOffset = Math.ceil(minPitch / 2);
      const minSpanForTwo = minPitch + effectiveViaDiameterMil;
      const minSpanForThree = 2 * minPitch + effectiveViaDiameterMil;
      const axisOffsets = (span: number): readonly number[] => {
        if (span >= minSpanForThree) {
          const step = Math.max(minPitch, Math.min(36, span * 0.3));
          return [-step, 0, step];
        }
        if (span >= minSpanForTwo) {
          const offset = Math.max(minOffset, Math.min(24, span * 0.25));
          return [-offset, offset];
        }
        return [0];
      };
      const xOffsets = axisOffsets(pad.width);
      const yOffsets = axisOffsets(pad.height);
      const candidates: Array<readonly [number, number]> = [];
      for (const ox of xOffsets) {
        for (const oy of yOffsets) {
          candidates.push([pad.pcbAt.x + ox, pad.pcbAt.y + oy]);
        }
      }
      let addedForPad = 0;
      for (const [vx, vy] of candidates) {
        const rx = roundCoord(vx, 1);
        const ry = roundCoord(vy, 1);
        if (isViaClear(gndNet, rx, ry, pad)) {
          newVias.push({
            net: gndNet,
            xMil: rx,
            yMil: ry,
            holeMil: effectiveViaHoleMil,
            diameterMil: effectiveViaDiameterMil
          });
          thermalViasAdded += 1;
          addedForPad += 1;
        }
      }
      if (addedForPad === 0 && (xOffsets.length > 1 || yOffsets.length > 1)) {
        // 阵列候选全被周围紧贴引脚净距挡住时，退回中心单孔兜底，避免 EP 漏打散热过孔
        const rx = roundCoord(pad.pcbAt.x, 1);
        const ry = roundCoord(pad.pcbAt.y, 1);
        if (isViaClear(gndNet, rx, ry, pad)) {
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

  // 2. 构建双层路由网格，单网局部补线采用更细网格。
  const boardW = outline.maxX - outline.minX;
  const boardH = outline.maxY - outline.minY;
  const span = Math.max(boardW, boardH);
  const fine = options?.onlyNet || refineSlots;
  const pitch = refineSlots ? Math.min(10, Math.ceil(effectiveClearanceMil)) : 5;
  // 单条飞线以目标焊盘为栅格原点，保留小数坐标，避免栅格错开焊盘边缘的窄通道。
  const step = terminals ? Math.max(2, Math.ceil(span / 800))
    : fine ? Math.max(pitch, Math.ceil(span / 400)) : Math.max(10, Math.ceil(span / 200));
  const origin = terminals?.[1]?.pcbAt ?? { x: 0, y: 0 };
  const minGx = origin.x + Math.ceil((outline.minX + effectiveEdgeMarginMil - origin.x) / step) * step;
  const minGy = origin.y + Math.ceil((outline.minY + effectiveEdgeMarginMil - origin.y) / step) * step;
  const maxGx = outline.maxX - effectiveEdgeMarginMil;
  const maxGy = outline.maxY - effectiveEdgeMarginMil;
  const nx = Math.max(1, Math.floor((maxGx - minGx) / step) + 1);
  const ny = Math.max(1, Math.floor((maxGy - minGy) / step) + 1);
  const layerSize = nx * ny;
  // 位号可平移，作为换层代价而非硬障碍，避免丝印阻断唯一可用通道。
  const silkCost = new Uint8Array(layerSize);
  for (const { box } of pcb.topSilk ?? []) {
    const left = Math.max(0, Math.ceil((box.minX - effectiveViaRadiusMil - minGx) / step));
    const right = Math.min(nx - 1, Math.floor((box.maxX + effectiveViaRadiusMil - minGx) / step));
    if (left > right) continue;
    const first = Math.max(0, Math.ceil((box.minY - effectiveViaRadiusMil - minGy) / step));
    const last = Math.min(ny - 1, Math.floor((box.maxY + effectiveViaRadiusMil - minGy) / step));
    for (let iy = first; iy <= last; iy++) silkCost.fill(1, iy * nx + left, iy * nx + right + 1);
  }
  const totalNodes = layerSize * 2;

  const coordX = (ix: number): number => minGx + ix * step;
  const coordY = (iy: number): number => minGy + iy * step;
  const nodeIdx = (layer: 0 | 1, ix: number, iy: number): number => layer * layerSize + iy * nx + ix;

  const isSegmentClear = (
    net: string,
    layerId: 1 | 2,
    widthMil: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number
  ): boolean => {
    const hw = widthMil / 2;
    if (slots.some((slot) => segmentToSlotDist(x1, y1, x2, y2, slot) < slotClearance + hw)) return false;
    if (
      nearCorner(x1, y1, hw) || nearCorner(x2, y2, hw) ||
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
      if (routeSegmentToAabbDist(x1, y1, x2, y2, fp.box) - hw < effectiveClearanceMil) {
        return false;
      }
    }
    for (const trk of allCurrentTracks()) {
      if (trk.net === net || trk.layerId !== layerId) continue;
      const d = segmentToSegmentDist(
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

  /** 从焊盘中心引出，在圆孔净距边界外沿 45° 切线接回正交网格。 */
  const circleEscape = (fp: FlatPad, layer: 0 | 1, widthMil: number, blocked: Uint8Array) => {
    const layerId = layer === 0 ? 1 : 2;
    // 仅为贴片焊盘在自身铜层引出，通孔焊盘仍用双层网格接入。
    if (fp.pad.layerId !== layerId) return [];
    const px = roundCoord(fp.pad.pcbAt.x, 2), py = roundCoord(fp.pad.pcbAt.y, 2);
    return slots.flatMap(({ circle }) => {
      if (!circle) return [];
      const { x, y } = circle.center;
      // 孔边多留 0.5 mil，邻线多留 0.25 mil，避免坐标取整后跌破净距。
      const r = circle.radiusMil + slotClearance + widthMil / 2 + 0.5;
      // 以孔心为原点，v 指向焊盘长距离方向，u 指向出线侧。切线方程 u + v = √2 r。
      const vertical = Math.abs(px - x) < Math.abs(py - y);
      const [cu, cv, pu, pv] = vertical ? [x, y, px, py] : [y, x, py, px];
      const su = Math.sign(pu - cu), sv = Math.sign(pv - cv);
      const u = Math.abs(pu - cu), v = Math.abs(pv - cv);
      if (!su || v > r + step * 6) return [];
      let tangent = Math.SQRT2 * r;
      let reach = r;
      // 邻脚可能被先布的切线挡住，沿同向斜线的外侧平行引出。
      if (u >= tangent / 2) {
        for (const t of allCurrentTracks()) {
          if (t.layerId !== layerId || t.net === fp.net || t.startX === t.endX || t.startY === t.endY) continue;
          const [x1, y1, x2, y2] = vertical ? [t.startX, t.startY, t.endX, t.endY] : [t.startY, t.startX, t.endY, t.endX];
          const a = su * (x1 - cu), b = su * (x2 - cu);
          const offset = a + sv * (y1 - cv);
          if (Math.abs(offset - b - sv * (y2 - cv)) > 0.01 || Math.min(a, b) < 0 ||
              offset < circle.radiusMil || offset > u + v || Math.max(a, b) > u) continue;
          const gap = (t.widthMil + widthMil) / 2 + effectiveClearanceMil + 0.25;
          tangent = Math.max(tangent, offset + Math.SQRT2 * gap);
          reach = Math.max(reach, Math.max(a, b) + gap);
        }
      }
      if (reach <= u || v < tangent - u) return [];
      const exitU = Math.ceil((su * cu + reach) / step) * step - su * cu;
      const exitV = Math.floor((sv * cv + tangent - exitU) / step) * step - sv * cv;
      const point = (du: number, dv: number) => {
        const a = roundCoord(cu + su * du, 2), b = roundCoord(cv + sv * dv, 2);
        return vertical ? { x: a, y: b } : { x: b, y: a };
      };
      const end = point(exitU, exitV);
      const ix = (end.x - minGx) / step, iy = (end.y - minGy) / step;
      if (ix < 0 || iy < 0 || ix >= nx || iy >= ny || blocked[nodeIdx(layer, ix, iy)] !== 0) return [];
      const path = [{ x: px, y: py }, point(u, tangent - u), point(exitU, tangent - exitU), end];
      const stub: RoutedTrackSegment[] = [];
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1]!, b = path[i]!;
        if (a.x === b.x && a.y === b.y) continue;
        if (!isSegmentClear(fp.net, layerId, widthMil, a.x, a.y, b.x, b.y)) return [];
        stub.push({ net: fp.net, layerId, widthMil, startX: a.x, startY: a.y, endX: b.x, endY: b.y });
      }
      return [{ layer, ix, iy, stub }];
    });
  };

  /** 为单个焊盘找未被栅格阻塞的接入点，允许利用焊盘内同网过孔接入底层。 */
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
                if (!isSegmentClear(fp.net, layerId, widthMil, x1, y1, x2, y2)) {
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
    const nearest = out.slice(0, 24);
    if (!fine || !slots.length) return nearest;
    // 孔另一侧的接入点通常比焊盘内部格点远，不能被最近 24 个候选挤掉。
    return [...nearest, ...[...accessibleLayers].flatMap((layer) => circleEscape(fp, layer, widthMil, blocked))];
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
      // 单网精修只标记实际落在膨胀障碍中的格点，避免双向外取整吞掉窄通道。线段和过孔仍逐个精确校验。
      const low = fine ? Math.ceil : Math.floor;
      const high = fine ? Math.floor : Math.ceil;
      const ix0 = Math.max(0, low((x1 - padInflate - minGx) / step));
      const ix1 = Math.min(nx - 1, high((x2 + padInflate - minGx) / step));
      const iy0 = Math.max(0, low((y1 - padInflate - minGy) / step));
      const iy1 = Math.min(ny - 1, high((y2 + padInflate - minGy) / step));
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
        } else {
          markRect(0, fp.box.minX, fp.box.minY, fp.box.maxX, fp.box.maxY, smdHoleKeepout, viaBlocked, true);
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
      if (x2 - x1 > 0.01 && y2 - y1 > 0.01) {
        // 斜线只阻塞真实铜线周围的带状区域，不能用整条斜边的外接矩形封死环内空间。
        const same = trk.net === net;
        const clearance = trk.widthMil / 2 + effectiveClearanceMil + 0.5;
        const trackGap = same ? step * 0.6 : hw + clearance;
        const viaGap = same ? 0 : effectiveViaRadiusMil + clearance;
        const reach = Math.max(trackGap, viaGap);
        const slope = (trk.endX - trk.startX) / (trk.endY - trk.startY);
        const span = reach * Math.hypot(1, slope);
        const first = Math.max(0, Math.ceil((y1 - reach - minGy) / step));
        const last = Math.min(ny - 1, Math.floor((y2 + reach - minGy) / step));
        for (let iy = first; iy <= last; iy++) {
          const y = coordY(iy), x = trk.startX + (y - trk.startY) * slope;
          const left = Math.max(0, Math.ceil((Math.max(x - span, x1 - reach) - minGx) / step));
          const right = Math.min(nx - 1, Math.floor((Math.min(x + span, x2 + reach) - minGx) / step));
          for (let ix = left; ix <= right; ix++) {
            const d = pointToSegmentDist(coordX(ix), y, trk.startX, trk.startY, trk.endX, trk.endY);
            if (d <= trackGap) (same ? sameNet : blocked)[nodeIdx(l, ix, iy)] = 1;
            if (!same && d <= viaGap) viaBlocked[iy * nx + ix] = 1;
          }
        }
      } else if (trk.net === net) {
        markRect(l, x1, y1, x2, y2, step * 0.6, sameNet, false);
      } else {
        const infl = hw + trk.widthMil / 2 + effectiveClearanceMil + 0.5;
        const viaInfl = effectiveViaRadiusMil + trk.widthMil / 2 + effectiveClearanceMil + (terminals ? 0 : 0.5);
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
          nearCorner(x, y, hw) || x + hw > outline.maxX - effectiveEdgeMarginMil
        ) {
          blocked[iy * nx + ix] = 1;
          blocked[layerSize + iy * nx + ix] = 1;
        }
        if (
          yViaBad ||
          x - effectiveViaRadiusMil < outline.minX + effectiveEdgeMarginMil ||
          nearCorner(x, y, effectiveViaRadiusMil) || x + effectiveViaRadiusMil > outline.maxX - effectiveEdgeMarginMil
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

  // 双层板 GND 平面感知标志：提前计算供 A* 层代价与过孔代价共享，尽量将信号留在顶层、保持底层地平面完整
  const gndPlaneActive = options?.gndPlanePourPlanned === true && !options?.onlyNet && !!plannedGroundNet(pcb);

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
        let moveCost: number;
        if (sameNet[nIdx] !== 0) {
          moveCost = 0.25;
        } else if (gndPlaneActive) {
          // 双层板底层为完整 GND 平面：顶层全向 1.0 自由走线，底层显著加权（2.6）仅作极短过桥，避免切碎地平面
          moveCost = layer === 0 ? 1.0 : 2.6;
        } else {
          const preferred = (layer === 0 && dir === 1) || (layer === 1 && dir === 2);
          moveCost = preferred ? 1.0 : 1.35;
        }
        if (haloCost[nIdx] !== 0 && sameNet[nIdx] === 0) {
          moveCost += haloCost[nIdx] === 2 ? 7.5 : 3.5;
        }
        if (prevDir !== 0 && prevDir !== 3 && prevDir !== dir) {
          moveCost += fine ? 0.6 : 3.5;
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
          // 双层板 GND 平面模式下抬高过孔代价，减少无谓穿孔与底层割裂；细网格补线保留逃逸能力。
          const viaPenalty = gndPlaneActive ? (fine ? 22 : 52) : (fine ? 12 : 32);
          const candG = curG + viaPenalty + (silkCost[cell2d] ? viaPenalty / 2 : 0);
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
    let cleanedSegs = cleanCollinearSegments(segs);
    // 确定性同层正交路径拉直：把无意义的 U 形回折与 Z 字碎台阶化简为 1 段直线或 2 段简洁 L 形（100% 经过异网与孔槽净距复核）
    if (!fine && cleanedSegs.length >= 3) {
      const viaSet = [...allCurrentVias(), ...vias].filter((v) => v.net === net);
      const existingSameNetTracks = allCurrentTracks().filter((t) => t.net === net);
      const isOrtho = (s: RoutedTrackSegment): boolean => s.startX === s.endX || s.startY === s.endY;
      const hasViaAt = (vx: number, vy: number): boolean =>
        viaSet.some((v) => Math.hypot(v.xMil - vx, v.yMil - vy) <= 0.5);
      const grazesSameNetVia = (s: RoutedTrackSegment): boolean =>
        viaSet.some((v) => {
          if (Math.hypot(v.xMil - s.startX, v.yMil - s.startY) <= 0.5 ||
              Math.hypot(v.xMil - s.endX, v.yMil - s.endY) <= 0.5) return false;
          const d = pointToSegmentDist(v.xMil, v.yMil, s.startX, s.startY, s.endX, s.endY);
          return d > 0.5 && d < v.diameterMil / 2;
        });
      const crowdsParallelSameNet = (s: RoutedTrackSegment): boolean =>
        existingSameNetTracks.some((t) => {
          if (t.layerId !== s.layerId) return false;
          const bothH = s.startY === s.endY && t.startY === t.endY;
          const bothV = s.startX === s.endX && t.startX === t.endX;
          if (!bothH && !bothV) return false;
          const perp = bothH ? Math.abs(s.startY - t.startY) : Math.abs(s.startX - t.startX);
          if (perp <= 0.5 || perp >= Math.max(s.widthMil, t.widthMil) * 0.75) return false;
          const sLo = bothH ? Math.min(s.startX, s.endX) : Math.min(s.startY, s.endY);
          const sHi = bothH ? Math.max(s.startX, s.endX) : Math.max(s.startY, s.endY);
          const tLo = bothH ? Math.min(t.startX, t.endX) : Math.min(t.startY, t.endY);
          const tHi = bothH ? Math.max(t.startX, t.endX) : Math.max(t.startY, t.endY);
          return Math.min(sHi, tHi) - Math.max(sLo, tLo) > 1;
        });
      for (let pass = 0; pass < 3; pass += 1) {
        let improved = false;
        for (let i = 0; i + 2 < cleanedSegs.length; i += 1) {
          const a = cleanedSegs[i]!, b = cleanedSegs[i + 1]!, c = cleanedSegs[i + 2]!;
          if (a.layerId !== b.layerId || b.layerId !== c.layerId) continue;
          if (!isOrtho(a) || !isOrtho(b) || !isOrtho(c)) continue;
          if (a.endX !== b.startX || a.endY !== b.startY || b.endX !== c.startX || b.endY !== c.startY) continue;
          if (hasViaAt(b.startX, b.startY) || hasViaAt(b.endX, b.endY)) continue;
          const x0 = a.startX, y0 = a.startY, x3 = c.endX, y3 = c.endY;
          const candPlans: RoutedTrackSegment[][] = [];
          if (x0 === x3 || y0 === y3) {
            candPlans.push([{ net, layerId: a.layerId, widthMil, startX: x0, startY: y0, endX: x3, endY: y3 }]);
          } else {
            candPlans.push(
              [
                { net, layerId: a.layerId, widthMil, startX: x0, startY: y0, endX: x3, endY: y0 },
                { net, layerId: a.layerId, widthMil, startX: x3, startY: y0, endX: x3, endY: y3 }
              ],
              [
                { net, layerId: a.layerId, widthMil, startX: x0, startY: y0, endX: x0, endY: y3 },
                { net, layerId: a.layerId, widthMil, startX: x0, startY: y3, endX: x3, endY: y3 }
              ]
            );
          }
          const origLen =
            Math.hypot(a.endX - a.startX, a.endY - a.startY) +
            Math.hypot(b.endX - b.startX, b.endY - b.startY) +
            Math.hypot(c.endX - c.startX, c.endY - c.startY);
          for (const plan of candPlans) {
            const nonZero = plan.filter((s) => Math.hypot(s.endX - s.startX, s.endY - s.startY) > 0.05);
            const planLen = nonZero.reduce((sum, s) => sum + Math.hypot(s.endX - s.startX, s.endY - s.startY), 0);
            if (planLen > origLen + 0.5) continue;
            if (!nonZero.every((s) => isSegmentClear(net, s.layerId, s.widthMil, s.startX, s.startY, s.endX, s.endY))) continue;
            if (nonZero.some((s) => grazesSameNetVia(s) || crowdsParallelSameNet(s))) continue;
            // 确保不与本路径非相邻段自交
            const selfHit = nonZero.some((s) =>
              cleanedSegs.some((other, k) => {
                if (k >= i - 1 && k <= i + 3) return false;
                if (other.layerId !== s.layerId) return false;
                return segmentToSegmentDist(s.startX, s.startY, s.endX, s.endY, other.startX, other.startY, other.endX, other.endY) <= 0.5;
              })
            );
            if (selfHit) continue;
            cleanedSegs.splice(i, 3, ...nonZero);
            cleanedSegs = cleanCollinearSegments(cleanedSegs);
            improved = true;
            break;
          }
          if (improved) break;
        }
        if (!improved) break;
      }
    }
    // 在分支接入前对常规与细网格路径的内部直角均执行安全 45° 倒角，保留焊盘扇出和换层点；
    // 不切掉已有同网分支拐点，也不横穿同层同网走线/过孔，所有倒角均经精确 DRC 净距校验。
    {
      const sameNetTracks = allCurrentTracks().filter((t) => t.net === net);
      const sameNetVias = [...allCurrentVias(), ...vias].filter((v) => v.net === net);
      const minCut = Math.max(8, Math.round(widthMil * 0.6));
      for (let i = 1; i < cleanedSegs.length; i++) {
        const a = cleanedSegs[i - 1]!, b = cleanedSegs[i]!;
        const x = a.endX, y = a.endY;
        if (a.layerId !== b.layerId || x !== b.startX || y !== b.startY) continue;
        const ax = a.startX - x, ay = a.startY - y, bx = b.endX - x, by = b.endY - y;
        if (ax * ay || bx * by || ax * bx + ay * by !== 0) continue;
        const layerTracks = sameNetTracks.filter((t) => t.layerId === a.layerId);
        const cornerPinned =
          sameNetVias.some((v) => Math.hypot(v.xMil - x, v.yMil - y) <= 0.5) ||
          layerTracks.some((t) => pointToSegmentDist(x, y, t.startX, t.startY, t.endX, t.endY) <= 0.5);
        if (cornerPinned) continue;
        // 若同层同网已有 45° 斜线恰好切掉当前拐角 (x, y) 且两端分别落在段 a、b 上，
        // 即使短边小于 minCut 也必须直接复用该斜线，避免在既有倒角外侧叠加残余直角闭合三角环（会触发客户端 save() 去环丢段）。
        const ptOnInterior = (px: number, py: number, s: RoutedTrackSegment): boolean => {
          if (Math.hypot(px - s.startX, py - s.startY) <= 0.2 || Math.hypot(px - s.endX, py - s.endY) <= 0.2) {
            return true;
          }
          return pointToSegmentDist(px, py, s.startX, s.startY, s.endX, s.endY) <= 0.2;
        };
        let chosen: readonly [number, number, number, number] | undefined;
        for (const t of layerTracks) {
          if (t.startX === t.endX || t.startY === t.endY) continue;
          const sOnA = ptOnInterior(t.startX, t.startY, a) && Math.hypot(t.startX - x, t.startY - y) > 0.5;
          const eOnB = ptOnInterior(t.endX, t.endY, b) && Math.hypot(t.endX - x, t.endY - y) > 0.5;
          if (sOnA && eOnB) {
            chosen = [t.startX, t.startY, t.endX, t.endY];
            break;
          }
          const eOnA = ptOnInterior(t.endX, t.endY, a) && Math.hypot(t.endX - x, t.endY - y) > 0.5;
          const sOnB = ptOnInterior(t.startX, t.startY, b) && Math.hypot(t.startX - x, t.startY - y) > 0.5;
          if (eOnA && sOnB) {
            chosen = [t.endX, t.endY, t.startX, t.startY];
            break;
          }
        }
        if (!chosen) {
          const maxCut = Math.min(36, Math.floor(Math.min(Math.hypot(ax, ay), Math.hypot(bx, by)) * 0.45));
          if (maxCut < minCut) continue;
          const canChamfer = (x1: number, y1: number, x2: number, y2: number): boolean => {
            if (!isSegmentClear(net, a.layerId, widthMil, x1, y1, x2, y2)) return false;
            for (const t of layerTracks) {
              const dist = segmentToSegmentDist(x1, y1, x2, y2, t.startX, t.startY, t.endX, t.endY);
              if (dist <= 0.5) return false;
              // 禁止在同一拐角附近生成与既有同网斜线铜宽重叠的平行双倒角（易触发客户端命令组自动去环丢段）
              const isDiag = t.startX !== t.endX && t.startY !== t.endY;
              if (isDiag && dist < Math.max(widthMil, t.widthMil)) return false;
            }
            for (let k = 0; k < cleanedSegs.length; k += 1) {
              if (k === i - 1 || k === i) continue;
              const other = cleanedSegs[k]!;
              if (other.layerId !== a.layerId) continue;
              if (segmentToSegmentDist(x1, y1, x2, y2, other.startX, other.startY, other.endX, other.endY) <= 0.5) {
                return false;
              }
            }
            for (const v of sameNetVias) {
              if (Math.hypot(v.xMil - x1, v.yMil - y1) <= 0.5 || Math.hypot(v.xMil - x2, v.yMil - y2) <= 0.5) continue;
              if (pointToSegmentDist(v.xMil, v.yMil, x1, y1, x2, y2) < v.diameterMil / 2) return false;
            }
            return true;
          };
          for (const cut of [...new Set([maxCut, Math.floor(maxCut / 2), minCut])].filter((c) => c >= minCut)) {
            const x1 = roundCoord(x + Math.sign(ax) * cut, 2), y1 = roundCoord(y + Math.sign(ay) * cut, 2);
            const x2 = roundCoord(x + Math.sign(bx) * cut, 2), y2 = roundCoord(y + Math.sign(by) * cut, 2);
            if (canChamfer(x1, y1, x2, y2)) {
              chosen = [x1, y1, x2, y2];
              break;
            }
          }
        }
        if (!chosen) continue;
        const [x1, y1, x2, y2] = chosen;
        const replacements: RoutedTrackSegment[] = [];
        if (Math.hypot(x1 - a.startX, y1 - a.startY) > 0.05) replacements.push({ ...a, endX: x1, endY: y1 });
        replacements.push({ ...a, startX: x1, startY: y1, endX: x2, endY: y2 });
        if (Math.hypot(b.endX - x2, b.endY - y2) > 0.05) replacements.push({ ...b, startX: x2, startY: y2 });
        cleanedSegs.splice(i - 1, 2, ...replacements);
        i += replacements.length - 2;
      }
    }

    // 最终做一次精确几何安全校验，确保绝不引入任何 D002/D010
    for (const s of cleanedSegs) {
      if (!isSegmentClear(net, s.layerId, s.widthMil, s.startX, s.startY, s.endX, s.endY)) {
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
  const needsRoute = (net: string) => !skipped(net) && !(gndPlaneActive && isGroundNet(net));
  const isShortFacingPassiveNet = (pads: readonly FlatPad[]): boolean => {
    if (pads.length !== 2) return false;
    const [a, b] = pads;
    if (!a || !b || a.pad.layerId !== b.pad.layerId || ![1, 2].includes(a.pad.layerId)) return false;
    const dx = b.pad.pcbAt.x - a.pad.pcbAt.x, dy = b.pad.pcbAt.y - a.pad.pcbAt.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 0.01 || distance > 120) return false;
    return [a, b].some((p) => {
      if (!/^[RC](?:\d|_)/i.test(p.compRef)) return false;
      const component = pcb.components.find((c) => c.designator === p.compRef);
      const other = component?.pads.find((q) => q.number !== p.pad.number);
      if (component?.pads.length !== 2 || !other) return false;
      const ux = p.pad.pcbAt.x - other.pcbAt.x, uy = p.pad.pcbAt.y - other.pcbAt.y;
      const length = Math.hypot(ux, uy);
      const sign = p === a ? 1 : -1;
      return length > 0 && sign * (ux * dx + uy * dy) / (length * distance) >= 0.9;
    });
  };
  const priorityRank = (name: string, pads: readonly FlatPad[]): number => {
    if (SW_NOISY_NET_RE.test(name)) return 0;
    if (BOOT_NET_RE.test(name)) return 1;
    if (isGroundNet(name)) return 6;
    if (isShortFacingPassiveNet(pads)) return 2;
    if (POWER_OR_SW_NET_RE.test(name)) return 3;
    if (SENSITIVE_ANALOG_NET_RE.test(name)) return 4;
    return 5;
  };
  const preserveCriticalOrder = (entries: readonly [string, FlatPad[]][]) =>
    [...entries].sort(([a, pa], [b, pb]) => {
      const ra = priorityRank(a, pa), rb = priorityRank(b, pb);
      const critical = (r: number) => r <= 2 ? r : r === 6 ? 4 : 3;
      return critical(ra) - critical(rb);
    });
  const baseNetEntries = [...padsByNet.entries()]
    .filter(([netName, pads]) => (!options?.onlyNet || netName === options.onlyNet) && pads.length >= 2 && needsRoute(netName))
    .sort(([nA, pA], [nB, pB]) => {
      const rDiff = priorityRank(nA, pA) - priorityRank(nB, pB);
      if (rDiff !== 0) return rDiff;
      return pA.length - pB.length;
    });

  // 从实际焊盘与位置识别径向串联阵列，两个公共网沿相邻角度形成多边形。
  // 任一线段无法满足净距时撤销整组候选，交回通用布线。
  if (!options?.onlyNet) {
    const groups = new Map<string, { led: FlatPad; resistor: FlatPad; cx: number; cy: number }[]>();
    for (const comp of pcb.components) {
      if (comp.isBottomLayer || comp.pads.length !== 2 || !/^(?:LED|D)(?:\d|_)/i.test(comp.designator) ||
          !/LED|发光/i.test([comp.value, comp.footprintName, comp.designator].join(" "))) continue;
      const lp = allPads.filter((p) => p.compRef === comp.designator);
      if (lp.length !== 2) continue;
      for (const shared of lp) {
        const members = padsByNet.get(shared.net);
        if (!shared.net || !members || members.length !== 2 || isGroundNet(shared.net)) continue;
        const rp = members.find((p) => p !== shared && /^R(?:\d|_)/i.test(p.compRef));
        if (!rp) continue;
        const resistor = allPads.filter((p) => p.compRef === rp.compRef);
        const ledBus = lp.find((p) => p !== shared);
        const resistorBus = resistor.find((p) => p !== rp);
        if (resistor.length !== 2 || !ledBus?.net || !resistorBus?.net || ledBus.net === resistorBus.net ||
            ledBus.pad.layerId !== 1 || resistorBus.pad.layerId !== 1 ||
            !needsRoute(ledBus.net) || !needsRoute(resistorBus.net)) continue;
        const key = JSON.stringify([ledBus.net, resistorBus.net]);
        const entries = groups.get(key) ?? [];
        entries.push({ led: ledBus, resistor: resistorBus,
          cx: (lp[0]!.pad.pcbAt.x + lp[1]!.pad.pcbAt.x) / 2,
          cy: (lp[0]!.pad.pcbAt.y + lp[1]!.pad.pcbAt.y) / 2 });
        groups.set(key, entries);
      }
    }
    for (const entries of groups.values()) {
      if (entries.length < 4) continue;
      const cx = entries.reduce((sum, e) => sum + e.cx, 0) / entries.length;
      const cy = entries.reduce((sum, e) => sum + e.cy, 0) / entries.length;
      const ordered = entries.map((e) => ({ ...e, theta: Math.atan2(e.cy - cy, e.cx - cx),
        radius: Math.hypot(e.cx - cx, e.cy - cy) })).sort((a, b) => a.theta - b.theta);
      const radius = ordered.reduce((sum, e) => sum + e.radius, 0) / ordered.length;
      if (radius < 50 || ordered.some((e, i) => {
        const next = ordered[(i + 1) % ordered.length]!;
        const delta = (next.theta - e.theta + 2 * Math.PI) % (2 * Math.PI);
        return Math.abs(e.radius - radius) > Math.max(12, radius * 0.12) ||
          Math.abs(delta - 2 * Math.PI / ordered.length) > 0.2;
      })) continue;
      // 限流电阻也必须沿相同的径向排列，不能只凭 LED 等距就在任意分散的电阻间连线。
      if (ordered.some(({ theta, resistor }) => {
        const { x, y } = resistor.pad.pcbAt;
        const radial = (x - cx) * Math.cos(theta) + (y - cy) * Math.sin(theta);
        const lateral = (y - cy) * Math.cos(theta) - (x - cx) * Math.sin(theta);
        return radial <= 0 || Math.abs(lateral) > Math.max(12, radial * 0.05);
      })) continue;
      const buses = [ordered.map((e) => e.led), ordered.map((e) => e.resistor)];
      if (buses.some((bus) => existingTracks.some((t) => t.net === bus[0]!.net))) continue;
      const before = newTracks.length;
      let valid = true;
      for (const bus of buses) {
        const net = bus[0]!.net;
        const rule = netRuleMap.get(net.toUpperCase());
        const minWidth = Math.max(6.5, rule?.minMil ?? 6.5);
        const widths = [...new Set([Math.max(minWidth, rule?.defaultMil ?? 10), Math.max(minWidth, 8), minWidth])];
        for (let i = 0; i < bus.length; i += 1) {
          const a = bus[i]!.pad.pcbAt, b = bus[(i + 1) % bus.length]!.pad.pcbAt;
          const widthMil = widths.find((w) => isSegmentClear(net, 1, w, a.x, a.y, b.x, b.y));
          if (widthMil === undefined) { valid = false; break; }
          newTracks.push({ net, layerId: 1, widthMil, startX: a.x, startY: a.y, endX: b.x, endY: b.y });
        }
        if (!valid) break;
      }
      if (!valid) { newTracks.length = before; continue; }
      // 每条母线最多保留一处外部引入，其余端点由同网组 MST 接入。
      const segments = newTracks.slice(before);
      for (const bus of buses) {
        const group = {};
        for (const member of bus) existingGroups.set(member.pad, group);
        const net = bus[0]!.net;
        const entries = (padsByNet.get(net) ?? []).flatMap((endpoint) => {
          if (bus.includes(endpoint) || endpoint.pad.layerId !== 1) return [];
          const { x, y } = endpoint.pad.pcbAt;
          const nearest = segments.filter((s) => s.net === net).map((s) => {
            const dx = s.endX - s.startX, dy = s.endY - s.startY;
            const t = ((x - s.startX) * dx + (y - s.startY) * dy) / (dx * dx + dy * dy);
            const endX = s.startX + dx * t, endY = s.startY + dy * t;
            return { t, endX, endY, widthMil: s.widthMil, distance: Math.hypot(x - endX, y - endY) };
          }).filter(({ t }) => t > 0 && t < 1).sort((a, b) => a.distance - b.distance)[0];
          if (!nearest || nearest.distance > radius / 2) return [];
          const { endX, endY, widthMil } = nearest;
          if (!isSegmentClear(net, 1, widthMil, x, y, endX, endY)) return [];
          return [{ endpoint, x, y, endX, endY, widthMil, distance: nearest.distance,
            passive: /^(?:R|C|L|D|LED)(?:\d|_)/i.test(endpoint.compRef) }];
        }).sort((a, b) => Number(a.passive) - Number(b.passive) || a.distance - b.distance);
        const entry = entries[0];
        if (entry) {
          if (entry.distance > 0.01) newTracks.push({ net, layerId: 1, widthMil: entry.widthMil,
            startX: entry.x, startY: entry.y, endX: entry.endX, endY: entry.endY });
          existingGroups.set(entry.endpoint.pad, group);
        }
      }
    }
  }

  // 密排同排地脚之间放不下热焊盘辐条。先连成一组并引出过孔，避免信号布完后两层都无处落孔。
  if (gndPlaneActive) for (const [net, pads] of padsByNet) {
    if (!isGroundNet(net) || skipped(net)) continue;
    const widthMil = Math.max(10, netRuleMap.get(net.toUpperCase())?.minMil ?? 12);
    const linked = new Set<FlatPad>();
    for (const [i, a] of pads.entries()) for (const b of pads.slice(i + 1)) {
      if (a.compRef !== b.compRef || a.pad.layerId !== 1 || b.pad.layerId !== 1 ||
          a.pad.holeDiameter || b.pad.holeDiameter || (linked.has(a) && linked.has(b))) continue;
      const { x, y } = a.pad.pcbAt, { x: bx, y: by } = b.pad.pcbAt;
      const horizontal = y === by;
      if ((!horizontal && x !== bx) || (x === bx && y === by)) continue;
      const gap = horizontal ? Math.max(a.box.minX, b.box.minX) - Math.min(a.box.maxX, b.box.maxX)
        : Math.max(a.box.minY, b.box.minY) - Math.min(a.box.maxY, b.box.maxY);
      if (gap <= 0 || gap >= widthMil || !isSegmentClear(net, 1, widthMil, x, y, bx, by)) continue;
      if (!linked.has(a) && !linked.has(b)) {
        let placed = false;
        for (const fp of [a, b]) {
          const { x: px, y: py } = fp.pad.pcbAt;
          const reach = (horizontal ? fp.box.maxY - py : fp.box.maxX - px) + effectiveViaRadiusMil + effectiveClearanceMil;
          for (const sign of [-1, 1]) {
            const vx = roundCoord(px + (horizontal ? 0 : sign * reach), 2);
            const vy = roundCoord(py + (horizontal ? sign * reach : 0), 2);
            if (!isViaClear(net, vx, vy) || !isSegmentClear(net, 1, widthMil, px, py, vx, vy)) continue;
            newVias.push({ net, xMil: vx, yMil: vy, holeMil: effectiveViaHoleMil, diameterMil: effectiveViaDiameterMil });
            newTracks.push({ net, layerId: 1, widthMil, startX: px, startY: py, endX: vx, endY: vy });
            placed = true;
            break;
          }
          if (placed) break;
        }
        if (!placed) continue;
      }
      newTracks.push({ net, layerId: 1, widthMil, startX: x, startY: y, endX: bx, endY: by });
      linked.add(a);
      linked.add(b);
    }
  }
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
      const isPower = POWER_OR_SW_NET_RE.test(netName) && !isGroundNet(netName);
      const isGnd = isGroundNet(netName);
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
    const reordered = preserveCriticalOrder([
      ...bestOrder.filter(([n]) => failedSet.has(n)),
      ...bestOrder.filter(([n]) => !failedSet.has(n))
    ]);
    // 每轮都从相同的铜线基线开始，网络顺序不变时无需重复搜索。
    if (reordered.every((entry, index) => entry === bestOrder[index])) break;
    const previousTracks = newTracks.slice();
    const previousVias = newVias.slice();
    const nextRes = runPass(reordered);
    if (nextRes.unroutedNets.length <= passResult.unroutedNets.length) {
      bestOrder = reordered;
      passResult = nextRes;
    } else {
      // 恢复原候选，避免重新搜索同一顺序。
      newTracks.length = newVias.length = 0;
      for (const segment of previousTracks) newTracks.push(segment);
      for (const via of previousVias) newVias.push(via);
      break;
    }
  }

  // 协商拥塞拆线重布：若首轮全部布通但仍有高绕行网络（>= 1.38× 曼哈顿下界）或短网多过孔，将最差网络前置重排最多 2 轮择优
  if (!options?.onlyNet && passResult.unroutedNets.length === 0 && bestOrder.length >= 3) {
    const mstLen = (pads: readonly FlatPad[]): number => {
      const edges = buildPadMstEdges(pads, existingGroups);
      return edges.reduce((acc, [u, v]) =>
        acc + Math.abs(pads[u]!.pad.pcbAt.x - pads[v]!.pad.pcbAt.x) + Math.abs(pads[u]!.pad.pcbAt.y - pads[v]!.pad.pcbAt.y), 0);
    };
    const costOf = (tList: readonly RoutedTrackSegment[], vList: readonly RoutedVia[]): number =>
      tList.reduce((acc, s) => acc + Math.hypot(s.endX - s.startX, s.endY - s.startY) * (gndPlaneActive && s.layerId === 2 ? 2.2 : 1), 0) +
      vList.length * (gndPlaneActive ? 260 : 180);

    for (let ripIter = 0; ripIter < 2; ripIter += 1) {
      const netLenMap = new Map<string, number>();
      for (const seg of newTracks) {
        netLenMap.set(seg.net, (netLenMap.get(seg.net) ?? 0) + Math.hypot(seg.endX - seg.startX, seg.endY - seg.startY));
      }
      const netViaMap = new Map<string, number>();
      for (const via of newVias) {
        netViaMap.set(via.net, (netViaMap.get(via.net) ?? 0) + 1);
      }
      const detourNets = bestOrder
        .map(([name, pads]) => {
          const lower = mstLen(pads);
          const actual = netLenMap.get(name) ?? 0;
          const vias = netViaMap.get(name) ?? 0;
          const ratio = lower >= 50 ? actual / lower : 1;
          const score = ratio + (pads.length <= 4 && vias >= 2 ? 0.45 * vias : 0);
          return { name, actual, ratio, vias, padsCount: pads.length, score };
        })
        .filter((item) => !isGroundNet(item.name) && (
          (item.actual >= 160 && item.ratio >= 1.38) ||
          (item.padsCount <= 4 && item.vias >= 2)
        ))
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map((item) => item.name);
      if (detourNets.length === 0) break;
      const detourSet = new Set(detourNets);
      const reordered = preserveCriticalOrder([
        ...bestOrder.filter(([n]) => detourSet.has(n)),
        ...bestOrder.filter(([n]) => !detourSet.has(n))
      ]);
      if (reordered.every((entry, idx) => entry === bestOrder[idx])) break;
      const prevTracks = newTracks.slice();
      const prevVias = newVias.slice();
      const prevCost = costOf(prevTracks, prevVias);
      const candRes = runPass(reordered);
      if (candRes.unroutedNets.length === 0 && costOf(newTracks, newVias) < prevCost * 0.985) {
        bestOrder = reordered;
        passResult = candRes;
      } else {
        newTracks.length = 0;
        newVias.length = 0;
        for (const s of prevTracks) newTracks.push(s);
        for (const v of prevVias) newVias.push(v);
        break;
      }
    }
  }

  const runGndStitchingPass = (): void => {
    if (!gndPlaneActive || passResult.unroutedNets.length !== 0) return;
    for (const [netName, pads] of padsByNet.entries()) {
      if (!isGroundNet(netName) || skipped(netName)) continue;
      // 同一芯片的地脚与散热焊盘之间可能铺不进花焊盘辐条，优先在空闲直线上接铜。
      for (const ep of pads) {
        if (ep.pad.layerId !== 1 || ep.pad.holeDiameter || !classifyThermalPad(ep.pad, ep.pad.width * ep.pad.height) ||
            !pcb.components.some((c) => c.designator === ep.compRef && c.pads.length >= 5)) continue;
        const rule = netRuleMap.get(netName.toUpperCase());
        const widthMil = Math.max(rule?.minMil ?? 0, rule?.defaultMil ?? 12);
        for (const pin of pads) {
          if (pin === ep || pin.compRef !== ep.compRef || pin.pad.layerId !== 1 || pin.pad.holeDiameter) continue;
          const { x, y } = pin.pad.pcbAt;
          const ex = ep.pad.pcbAt.x, ey = ep.pad.pcbAt.y;
          const endX = x > ep.box.minX + widthMil / 2 && x < ep.box.maxX - widthMil / 2 ? x : ex;
          const endY = y > ep.box.minY + widthMil / 2 && y < ep.box.maxY - widthMil / 2 ? y : ey;
          if ((x !== endX && y !== endY) || (x === endX && y === endY) ||
              !isSegmentClear(netName, 1, widthMil, x, y, endX, endY)) continue;
          newTracks.push({ net: netName, layerId: 1, widthMil, startX: x, startY: y, endX, endY });
        }
      }
      const gndRule = netRuleMap.get(netName.toUpperCase());
      const gndFanoutWidthMil = Math.max(10, gndRule?.minMil ?? 12);
      for (const fp of pads) {
        if (fp.pad.holeDiameter !== undefined && fp.pad.holeDiameter > 0) continue;
        // 仅当存在同网 GND 过孔在 120 mil 内且顶层连线不被异网走线/焊盘阻隔时，才视为已就近连通到底层地平面；
        // 避免顶层信号走线把 SMD 地焊盘围成红铜孤岛导致 GND 飞线。
        const alreadyAnchored = allCurrentVias().some(
          (v) =>
            v.net === netName &&
            Math.hypot(v.xMil - fp.pad.pcbAt.x, v.yMil - fp.pad.pcbAt.y) <= 120 &&
            isSegmentClear(netName, 1, gndFanoutWidthMil, fp.pad.pcbAt.x, fp.pad.pcbAt.y, v.xMil, v.yMil)
        );
        if (alreadyAnchored) continue;
        const offsets: readonly (readonly [number, number])[] = [
          [0, -40], [0, 40], [40, 0], [-40, 0],
          [35, -35], [-35, -35], [35, 35], [-35, 35],
          [0, -55], [0, 55], [55, 0], [-55, 0],
          [48, -48], [-48, -48], [48, 48], [-48, 48],
          [0, -72], [0, 72], [72, 0], [-72, 0]
        ];
        let placed = false;
        for (const [dx, dy] of offsets) {
          const vx = roundCoord(fp.pad.pcbAt.x + dx, 1);
          const vy = roundCoord(fp.pad.pcbAt.y + dy, 1);
          if (
            isViaClear(netName, vx, vy) &&
            isSegmentClear(netName, 1, gndFanoutWidthMil, fp.pad.pcbAt.x, fp.pad.pcbAt.y, vx, vy)
          ) {
            newVias.push({
              net: netName,
              xMil: vx,
              yMil: vy,
              holeMil: effectiveViaHoleMil,
              diameterMil: effectiveViaDiameterMil
            });
            newTracks.push({
              net: netName,
              layerId: 1,
              widthMil: gndFanoutWidthMil,
              startX: roundCoord(fp.pad.pcbAt.x, 2),
              startY: roundCoord(fp.pad.pcbAt.y, 2),
              endX: vx,
              endY: vy
            });
            placed = true;
            break;
          }
        }
        if (!placed) {
          for (const [dx, dy] of offsets) {
            const vx = roundCoord(fp.pad.pcbAt.x + dx, 1);
            const vy = roundCoord(fp.pad.pcbAt.y + dy, 1);
            if (isViaClear(netName, vx, vy)) {
              newVias.push({
                net: netName,
                xMil: vx,
                yMil: vy,
                holeMil: effectiveViaHoleMil,
                diameterMil: effectiveViaDiameterMil
              });
              break;
            }
          }
        }
      }
    }
  };
  runGndStitchingPass();

  // 合并同网同层共线重叠段（消除跨 MST 边共线 0° 重叠造成的 D012 假锐角与冗余铜线）
  const dedupOverlappingSameNet = (segs: readonly RoutedTrackSegment[]): RoutedTrackSegment[] => {
    const hGroups = new Map<string, RoutedTrackSegment[]>();
    const vGroups = new Map<string, RoutedTrackSegment[]>();
    const diagonals = new Map<string, RoutedTrackSegment>();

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
        // 同一焊盘可能参与多条 MST 边，正反向共用同一段扇出。
        const ends = s.startX < s.endX ? [s.startX, s.startY, s.endX, s.endY] : [s.endX, s.endY, s.startX, s.startY];
        const key = JSON.stringify([s.net, s.layerId, ...ends]);
        if ((diagonals.get(key)?.widthMil ?? 0) < s.widthMil) diagonals.set(key, s);
      }
    }

    const merged: RoutedTrackSegment[] = [...diagonals.values()];
    // 同网共线合并保留线宽过渡（如窄间距焊盘 15 mil 颈缩段接 20 mil 主干），不将窄段盲目扩宽导致异网间距违例；
    // 仅同宽相邻段直接合并；异宽重叠段保留重叠区较宽线宽，非重叠区保留原线宽。
    const mergeAxisIntervals = (
      raw: readonly { min: number; max: number; fixed: number; width: number; net: string; layerId: 1 | 2 }[],
      horizontal: boolean
    ): void => {
      const sorted = [...raw].sort((a, b) => a.min - b.min || b.width - a.width);
      const out: { min: number; max: number; fixed: number; width: number; net: string; layerId: 1 | 2 }[] = [];
      for (const seg of sorted) {
        let cur = { ...seg };
        while (out.length) {
          const prev = out[out.length - 1]!;
          if (cur.min > prev.max + 0.15) break;
          if (cur.width === prev.width) {
            prev.max = Math.max(prev.max, cur.max);
            cur = { ...cur, min: prev.max, max: prev.max };
            break;
          }
          if (cur.min >= prev.max - 0.15) {
            // 异宽端接：精确齐平过渡点，不合并线宽
            cur.min = prev.max;
            break;
          }
          // 异宽真重叠：宽段覆盖重叠区间，窄段仅保留不重叠部分
          if (prev.width > cur.width) {
            if (cur.max <= prev.max + 0.05) {
              cur = { ...cur, min: prev.max, max: prev.max };
            } else {
              cur.min = prev.max;
            }
            break;
          } else {
            // cur 更宽：截短 prev；若 prev 在 cur.max 之后仍有残段则留待压入
            const prevTail = prev.max > cur.max + 0.05 ? { ...prev, min: cur.max } : undefined;
            if (cur.min <= prev.min + 0.05) {
              out.pop();
              if (prevTail) {
                out.push(cur);
                cur = prevTail;
                break;
              }
              continue;
            } else {
              prev.max = cur.min;
              if (prevTail) {
                out.push(cur);
                cur = prevTail;
              }
              break;
            }
          }
        }
        if (cur.max - cur.min > 0.05) out.push(cur);
      }
      for (const cur of out) {
        merged.push(horizontal
          ? { net: cur.net, layerId: cur.layerId, widthMil: cur.width,
              startX: roundCoord(cur.min, 2), startY: cur.fixed, endX: roundCoord(cur.max, 2), endY: cur.fixed }
          : { net: cur.net, layerId: cur.layerId, widthMil: cur.width,
              startX: cur.fixed, startY: roundCoord(cur.min, 2), endX: cur.fixed, endY: roundCoord(cur.max, 2) });
      }
    };

    for (const group of hGroups.values()) {
      mergeAxisIntervals(group.map((s) => ({
        min: Math.min(s.startX, s.endX), max: Math.max(s.startX, s.endX),
        fixed: roundCoord((s.startY + s.endY) / 2, 2), width: s.widthMil, net: s.net, layerId: s.layerId
      })), true);
    }
    for (const group of vGroups.values()) {
      mergeAxisIntervals(group.map((s) => ({
        min: Math.min(s.startY, s.endY), max: Math.max(s.startY, s.endY),
        fixed: roundCoord((s.startX + s.endX) / 2, 2), width: s.widthMil, net: s.net, layerId: s.layerId
      })), false);
    }

    const candidateClear = (list: readonly RoutedTrackSegment[]): boolean => {
      for (let i = 0; i < list.length; i += 1) {
        const a = list[i]!;
        if (!isSegmentClear(a.net, a.layerId, a.widthMil, a.startX, a.startY, a.endX, a.endY)) return false;
        for (let j = i + 1; j < list.length; j += 1) {
          const b = list[j]!;
          if (a.net === b.net || a.layerId !== b.layerId) continue;
          const d = segmentToSegmentDist(a.startX, a.startY, a.endX, a.endY, b.startX, b.startY, b.endX, b.endY);
          if (d - a.widthMil / 2 - b.widthMil / 2 < effectiveClearanceMil) return false;
        }
      }
      return true;
    };

    // 近共线合并会平移中心线或扩宽局部铜线，须同时复核对已有障碍及合并后异网段之间的净距。
    const deduped = deduplicateRedundantSameNetTracks(merged);
    const compact = deduplicateRedundantSameNetTracks(mergeNearCollinearSameNet(deduped));
    if (candidateClear(compact)) return compact;
    return candidateClear(deduped) ? deduped : [...segs];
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

  const tracks = dedupOverlappingSameNet(newTracks).flatMap((track) => uncoveredRouteSegments(track, pcb.tracks));
  // 只对少数残余断网做一次细网格寻路。既有候选铜线是障碍，不修改线宽和间距下限。
  if (!options?.onlyNet && passResult.unroutedNets.length > 0 && passResult.unroutedNets.length <= 3) {
    for (const onlyNet of [...passResult.unroutedNets]) {
      const projected = projectCopper(pcb, [
        ...tracks.map((t) => ({ op: "add_track" as const, ...t })),
        ...dedupVias.map((v) => ({ op: "add_via" as const, ...v }))
      ]);
      const repair = autoRoutePcbGeometry(projected, { ...options, onlyNet });
      if (!repair.ok) continue;
      // 精修可能以更宽的同层线覆盖整段初始候选。仅去掉完全被覆盖的共线段，保留已有工程铜线。
      for (let i = tracks.length - 1; i >= 0; i--) {
        const t = tracks[i]!;
        if (t.net !== onlyNet) continue;
        if (repair.tracks.some((s) => s.net === t.net && s.layerId === t.layerId && s.widthMil >= t.widthMil &&
          ((s.startX === s.endX && t.startX === s.startX && t.endX === s.startX) ||
           (s.startY === s.endY && t.startY === s.startY && t.endY === s.startY)) &&
          Math.min(s.startX, s.endX) <= Math.min(t.startX, t.endX) && Math.max(s.startX, s.endX) >= Math.max(t.startX, t.endX) &&
          Math.min(s.startY, s.endY) <= Math.min(t.startY, t.endY) && Math.max(s.startY, s.endY) >= Math.max(t.startY, t.endY))) {
          tracks.splice(i, 1);
        }
      }
      tracks.push(...repair.tracks);
      dedupVias.push(...repair.vias);
      passResult.routedNets.push(onlyNet);
      passResult.unroutedNets.splice(passResult.unroutedNets.indexOf(onlyNet), 1);
    }
    // 细网格补齐全部残网后，同步最终铜线与过孔基线并补跑双层板 GND 缝合地过孔，防止跳过缝合导致顶层 SMD 地焊盘孤岛
    if (gndPlaneActive && passResult.unroutedNets.length === 0) {
      newTracks.length = 0;
      for (const t of tracks) newTracks.push(t);
      newVias.length = 0;
      for (const v of dedupVias) newVias.push(v);
      const prevTrackCount = newTracks.length;
      const prevViaCount = newVias.length;
      runGndStitchingPass();
      if (newTracks.length > prevTrackCount) {
        tracks.push(...newTracks.slice(prevTrackCount));
      }
      for (const v of newVias.slice(prevViaCount)) {
        if (!dedupVias.some((ev) => ev.net === v.net && Math.hypot(ev.xMil - v.xMil, ev.yMil - v.yMil) <= 0.5)) {
          dedupVias.push(v);
        }
      }
    }
  }
  const dedupTracks = deduplicateRedundantSameNetTracks(tracks);
  const prunedTracks = pruneRedundantSameLayerLoops(pcb, dedupTracks, dedupVias);
  return {
    ok: passResult.unroutedNets.length === 0,
    tracks: prunedTracks,
    vias: dedupVias,
    routedNets: passResult.routedNets,
    unroutedNets: passResult.unroutedNets,
    thermalViasAdded
  };
}

/**
 * 裁剪新建铜线中的同层闭合冗余回路（消除非 GND 网络的意外 D020 环路警告），
 * 每次仅在 `getPcbCopperPadGroups` 严格证明整网焊盘仍 100% 单分量连通时才删除成环线段。
 */
export function pruneRedundantSameLayerLoops(
  board: Eprj3PcbGeometry,
  tracks: readonly RoutedTrackSegment[],
  vias: readonly RoutedVia[]
): RoutedTrackSegment[] {
  if (tracks.length < 3) return [...tracks];
  const removed = new Set<RoutedTrackSegment>();
  const tracksByNet = Map.groupBy(tracks, (t) => t.net);

  for (const [net, netTracks] of tracksByNet) {
    if (!net || isGroundNet(net) || netTracks.length < 3) continue;
    // 若磁盘原板已存在该网络走线，则保留用户/已有布线不自动剪裁
    if (board.tracks.some((t) => t.netName === net)) continue;
    const components = board.components
      .filter((c) => c.pads.some((p) => p.netName === net))
      .map((c) => ({ ...c, pads: c.pads.filter((p) => p.netName === net) }));
    // 保留有意生成的环形 LED 阵列多边形母线（>=4 颗 LED 或含 >=4 段长斜边）
    if (components.filter((c) => /^LED|^D\d/i.test(c.designator)).length >= 4) continue;
    const slantedCount = netTracks.filter(
      (t) => Math.abs(t.endX - t.startX) > 10 && Math.abs(t.endY - t.startY) > 10 &&
        Math.hypot(t.endX - t.startX, t.endY - t.startY) > 50
    ).length;
    if (slantedCount >= 4) continue;
    const pads = components.flatMap((c) => c.pads);
    if (pads.length < 2) continue;

    const padEntries = components.flatMap((c, ci) =>
      c.pads.map((pad, pi) => ({
        copperId: `p:${ci}:${pi}`,
        pad,
        box: padBounds(pad.pcbAt, pad.width, pad.height, c.angle + (pad.padAngleDeg ?? 0))
      }))
    );

    const findCycleSegments = (active: readonly RoutedTrackSegment[]): RoutedTrackSegment[] => {
      const uf = new Map<string, string>();
      const find = (k: string): string => {
        let cur = uf.get(k);
        if (cur === undefined) { uf.set(k, k); return k; }
        while (cur !== uf.get(cur)) { cur = uf.get(cur)!; }
        uf.set(k, cur);
        return cur;
      };
      const union = (a: string, b: string): void => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) uf.set(ra, rb);
      };
      const cycleClosing: RoutedTrackSegment[] = [];
      for (const trk of active) {
        const prefix = `${trk.layerId}|`;
        const sx = roundCoord(trk.startX, 2);
        const sy = roundCoord(trk.startY, 2);
        const ex = roundCoord(trk.endX, 2);
        const ey = roundCoord(trk.endY, 2);
        const nodes = [`${prefix}${sx},${sy}`, `${prefix}${ex},${ey}`];
        const tol = Math.max(0, trk.widthMil / 2 - 1);
        const contacts = padEntries.filter(({ pad, box }) =>
          layersInteract(pad.layerId, trk.layerId) &&
          routeSegmentToAabbDist(sx, sy, ex, ey, box) <= tol
        );
        const padKeys = contacts.map((c) => `${prefix}${c.copperId}`);
        for (let idx = 0; idx < 2; idx += 1) {
          const px = idx === 0 ? sx : ex;
          const py = idx === 0 ? sy : ey;
          const hit = contacts.findIndex(({ box }) => pointToAabbDist(px, py, box) <= tol);
          if (hit >= 0) nodes[idx] = padKeys[hit]!;
        }
        const vertices = [...new Set([nodes[0]!, ...padKeys, nodes[1]!])];
        let closed = false;
        for (const v of vertices.slice(1)) {
          if (find(vertices[0]!) === find(v)) {
            closed = true;
            break;
          }
          union(vertices[0]!, v);
        }
        if (closed) cycleClosing.push(trk);
      }
      return cycleClosing;
    };

    const netVias = vias.filter((v) => v.net === net);
    const isFullyConnected = (candidate: readonly RoutedTrackSegment[]): boolean => {
      const projected = projectCopper({ ...board, components, tracks: [], vias: [] }, [
        ...candidate.map((t) => ({ op: "add_track" as const, ...t })),
        ...netVias.map((v) => ({ op: "add_via" as const, ...v }))
      ]);
      const groups = getPcbCopperPadGroups(projected);
      const root = groups.get(pads[0]!);
      return Boolean(root && pads.every((p) => groups.get(p) === root));
    };

    for (let guard = 0; guard < 12; guard += 1) {
      const active = netTracks.filter((t) => !removed.has(t));
      const cycleSegs = findCycleSegments(active);
      if (cycleSegs.length === 0) break;
      // 优先裁剪较长的冗余成环线段，保留最短主干
      const ordered = [...cycleSegs].sort(
        (a, b) => Math.hypot(b.endX - b.startX, b.endY - b.startY) - Math.hypot(a.endX - a.startX, a.endY - a.startY)
      );
      let prunedOne = false;
      for (const seg of ordered) {
        const nextActive = active.filter((t) => t !== seg);
        if (isFullyConnected(nextActive)) {
          removed.add(seg);
          prunedOne = true;
          break;
        }
      }
      if (!prunedOne) break;
    }
  }

  return removed.size === 0 ? [...tracks] : tracks.filter((t) => !removed.has(t));
}

/** 客户端拆分交点后，只裁剪新建信号网中从分叉点到焊盘的冗余支路。 */
export function pruneSignalBranches(board: Eprj3PcbGeometry, tracks: readonly RoutedTrackSegment[], vias: readonly RoutedVia[]) {
  const removed = new Set<RoutedTrackSegment>();
  const replacements = new Map<RoutedTrackSegment, RoutedTrackSegment>();
  for (const [net, segments] of Map.groupBy(tracks, (t) => t.net)) {
    if (isGroundNet(net) || POWER_OR_SW_NET_RE.test(net) || board.tracks.some((t) => t.netName === net) ||
        board.vias.some((v) => v.netName === net)) continue;
    const components = board.components.filter((c) => c.pads.some((p) => p.netName === net))
      .map((c) => ({ ...c, pads: c.pads.filter((p) => p.netName === net) }));
    const pads = components.flatMap((c) => c.pads);
    if (pads.length < 3 || components.filter((c) => /^LED|^D\d/i.test(c.designator)).length >= 4) continue;
    const ends = (t: RoutedTrackSegment) => [t.startX + "," + t.startY, t.endX + "," + t.endY];
    const anchors = new Set(vias.filter((v) => v.net === net).map((v) => v.xMil + "," + v.yMil));
    for (const [layer, lines] of Map.groupBy(segments, (t) => t.layerId)) {
      const joints = new Map<string, RoutedTrackSegment[]>();
      for (const t of lines) for (const point of ends(t)) {
        const list = joints.get(point) ?? [];
        list.push(t);
        joints.set(point, list);
      }
      const targets = new Set(pads.filter((p) => layersInteract(layer, p.layerId))
        .map((p) => roundCoord(p.pcbAt.x, 2) + "," + roundCoord(p.pcbAt.y, 2)));
      for (const [junction, arms] of joints) {
        if (arms.length < 3 || targets.has(junction)) continue;
        for (const arm of arms) {
          const path = new Set<RoutedTrackSegment>();
          let point = junction;
          let line: RoutedTrackSegment | undefined = arm;
          while (line && !path.has(line) && !removed.has(line)) {
            path.add(line);
            point = ends(line).find((p) => p !== point) ?? point;
            if (anchors.has(point) || targets.has(point)) break;
            const next = joints.get(point)!;
            line = next.length === 2 ? next.find((t) => !path.has(t)) : undefined;
          }
          if (!targets.has(point) || anchors.has(point) || path.size < 2) continue;
          const projected = projectCopper({ ...board, components, tracks: [], vias: [] }, [
            ...segments.filter((t) => !removed.has(t) && !path.has(t)).map((t) => ({ op: "add_track" as const, ...t })),
            ...vias.filter((v) => v.net === net).map((v) => ({ op: "add_via" as const, ...v }))
          ]);
          const groups = getPcbCopperPadGroups(projected);
          const root = groups.get(pads[0]!);
          if (root && pads.every((p) => groups.get(p) === root)) for (const t of path) removed.add(t);
        }
      }
      // 裁掉支路后，原 T 点不再需要拆线。仅还原等宽、严格共线的贯通段，保留焊盘、过孔和真实分叉。
      for (const [point, arms] of joints) {
        if (arms.length < 3 || anchors.has(point) || targets.has(point)) continue;
        const [first, second, extra] = arms.filter(t => !removed.has(t));
        if (!first || !second || extra) continue;
        const a = replacements.get(first) ?? first;
        const b = replacements.get(second) ?? second;
        if (a.widthMil !== b.widthMil) continue;
        const [x, y, startX, startY] = ends(a)[0] === point
          ? [a.startX, a.startY, a.endX, a.endY] as const : [a.endX, a.endY, a.startX, a.startY] as const;
        const [endX, endY] = ends(b)[0] === point ? [b.endX, b.endY] as const : [b.startX, b.startY] as const;
        if ((startX - x) * (endY - y) !== (startY - y) * (endX - x) ||
            (startX - x) * (endX - x) + (startY - y) * (endY - y) >= 0) continue;
        replacements.set(first, { ...a, startX, startY, endX, endY });
        removed.add(second);
        // 相邻两个分叉可能同时消失，后续节点要看到合并后的端点。
        const far = joints.get(endX + "," + endY)!;
        far[far.indexOf(second)] = first;
      }
    }
  }
  return tracks.filter(t => !removed.has(t)).map(t => replacements.get(t) ?? t);
}
