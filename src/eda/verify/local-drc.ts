/**
 * LinEDA - Gate 5: 本地离线 AABB DRC 规则引擎 (D001–D014) (local-drc)
 *
 * 采用纯 TypeScript 确定性几何算法提供毫秒级离线 DRC 反馈与精确修复线索：
 * - `D001`：走线线宽低于最小线宽 (`minTrackWidthMil`, 默认 6 mil)
 * - `D002`：同层异网走线↔走线、走线↔焊盘间距不足 (`minClearanceMil`, 默认 6 mil)
 * - `D003`：铜元素（走线/焊盘）距板边安全距离不足 (`minBoardEdgeClearanceMil`, 默认 12 mil)
 * - `D004`：异网焊盘↔焊盘间距不足或重叠短路
 * - `D008`：过孔钻孔直径低于下限 (`minViaHoleMil`, 默认 11.8 mil)
 * - `D009`：过孔焊环宽度 `(viaDiameter - holeDiameter) / 2` 低于下限 (`minViaAnnularRingMil`, 默认 5 mil)
 * - `D010`：过孔外径与异网焊盘/走线/过孔间距不足
 * - `D011`：未布通飞线检测（`checkRouted: true` 时执行铜层+过孔连通图审计）
 * - `D012`：同网同层走线锐角拐弯（`< 45°`）
 * - `D013`：同面两个 PCB 器件包围盒重叠（AABB 近似）
 * - `D014`：PCB 器件焊盘或外框越出板框范围（AABB 近似）
 *
 * 注：本地 DRC 属于几何近似验证，不能替代嘉立创EDA客户端真实 DRC、铺铜孤岛与制造公差复核。
 */

import type {
  BoundingBox2D,
  EdaDrcRules,
  EdaVerifyFinding,
  Eprj3GeometryReport,
  Eprj3PadGeometry,
  Eprj3PcbGeometry,
  Eprj3PcbTrackGeometry
} from "../contracts/eda.ts";
import {
  buildAttrIndex,
  getAttrString,
  type LoadedEprj3Project,
  type LoadedPcbFile
} from "../eprj3/project-loader.ts";
import { roundCoord } from "../eprj3/units.ts";

const FOOTPRINT_SILK_TYPES = new Set([
  "POLY",
  "LINE",
  "ARC",
  "FILL",
  "STRING",
  "ATTR",
  "CIRCLE",
  "RECT",
  "TEXT",
  "PATH"
]);
const THERMAL_PAD_NUM_RE = /^(ep|pad|thermal|gnd_pad|0|9|17|25|33)$/i;
const GND_NET_RE = /^(a|p|d)?gnd(\d*|_.*)?$|^vss(\d*|_.*)?$/i;

interface ResolvedDrcRules {
  readonly minTrackWidthMil: number;
  readonly minClearanceMil: number;
  readonly minBoardEdgeClearanceMil: number;
  readonly minViaHoleMil: number;
  readonly minViaAnnularRingMil: number;
  readonly minTrackAngleDeg: number;
  readonly checkRouted: boolean;
}

function resolveRules(rules?: EdaDrcRules): ResolvedDrcRules {
  return {
    minTrackWidthMil: rules?.minTrackWidthMil ?? 6,
    minClearanceMil: rules?.minClearanceMil ?? 6,
    minBoardEdgeClearanceMil: rules?.minBoardEdgeClearanceMil ?? 12,
    minViaHoleMil: rules?.minViaHoleMil ?? 11.8,
    minViaAnnularRingMil: rules?.minViaAnnularRingMil ?? 5,
    minTrackAngleDeg: rules?.minTrackAngleDeg ?? 45,
    checkRouted: rules?.checkRouted ?? false
  };
}

function layersInteract(layerA: number, layerB: number): boolean {
  // 嘉立创官方通孔多层焊盘为 layerId 12 (MULTI)，兼容旧预设 11，均与顶/底层发生铜层交互
  return layerA === layerB || layerA === 11 || layerB === 11 || layerA === 12 || layerB === 12;
}

function padBBox(pad: Eprj3PadGeometry, compAngleDeg: number): BoundingBox2D {
  // 焊盘自身局部旋转角 padAngleDeg（如官方 QFN/SOP 侧边焊盘为 90/270）必须与器件旋转角叠加后再折算 AABB
  const totalAngleDeg = compAngleDeg + (pad.padAngleDeg ?? 0);
  const rad = ((((totalAngleDeg % 360) + 360) % 360) * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));
  const effW = pad.width * absCos + pad.height * absSin;
  const effH = pad.width * absSin + pad.height * absCos;
  const hw = effW / 2;
  const hh = effH / 2;
  return {
    minX: pad.pcbAt.x - hw,
    minY: pad.pcbAt.y - hh,
    maxX: pad.pcbAt.x + hw,
    maxY: pad.pcbAt.y + hh
  };
}

function aabbGap(a: BoundingBox2D, b: BoundingBox2D): number {
  const dx = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const dy = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
  return Math.hypot(dx, dy);
}

function trackBox(track: Eprj3PcbTrackGeometry): BoundingBox2D {
  const radius = Math.max(0, track.width / 2);
  return {
    minX: Math.min(track.start.x, track.end.x) - radius,
    minY: Math.min(track.start.y, track.end.y) - radius,
    maxX: Math.max(track.start.x, track.end.x) + radius,
    maxY: Math.max(track.start.y, track.end.y) + radius
  };
}

/** Narrow candidates by bounding boxes and preserve original finding order. */
function indexBoxes<T>(items: readonly T[], getBox: (item: T) => BoundingBox2D) {
  const entries = items.map((item, order) => ({ item, order, box: getBox(item) }));
  entries.sort((a, b) => a.box.minX - b.box.minX);
  let maxX = -Infinity;
  const rightEdges = entries.map(({ box }) => (maxX = Math.max(maxX, box.maxX)));
  return (box: BoundingBox2D, gap: number, after = -1): T[] => {
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (rightEdges[mid]! < box.minX - gap) lo = mid + 1;
      else hi = mid;
    }
    const candidates: typeof entries = [];
    for (let i = lo; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const other = entry.box;
      if (other.minX > box.maxX + gap) break;
      if (entry.order > after && other.maxX >= box.minX - gap &&
          other.minY <= box.maxY + gap && other.maxY >= box.minY - gap) {
        candidates.push(entry);
      }
    }
    return candidates.sort((a, b) => a.order - b.order).map(({ item }) => item);
  };
}

export function pointToAabbDist(px: number, py: number, box: BoundingBox2D): number {
  const dx = Math.max(0, Math.max(box.minX - px, px - box.maxX));
  const dy = Math.max(0, Math.max(box.minY - py, py - box.maxY));
  return Math.hypot(dx, dy);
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

function segmentToSegmentDist(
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

function boardEdgeClearanceOfBox(box: BoundingBox2D, outline: BoundingBox2D): number {
  return Math.min(
    box.minX - outline.minX,
    outline.maxX - box.maxX,
    box.minY - outline.minY,
    outline.maxY - box.maxY
  );
}

class CopperUnionFind {
  private readonly parent = new Map<string, string>();

  find(x: string): string {
    const p = this.parent.get(x);
    if (p === undefined || p === x) {
      this.parent.set(x, x);
      return x;
    }
    const r = this.find(p);
    this.parent.set(x, r);
    return r;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

interface FlatPad {
  readonly compRef: string;
  readonly pad: Eprj3PadGeometry;
  readonly box: BoundingBox2D;
  readonly key: string;
  readonly copperId: string;
}

function flattenPads(pcb: Eprj3PcbGeometry): FlatPad[] {
  return pcb.components.flatMap((comp) => comp.pads.map((pad) => ({
    compRef: comp.designator,
    pad,
    box: padBBox(pad, comp.angle),
    key: `${comp.designator}.${pad.number}`,
    copperId: JSON.stringify([comp.recordId, pad.padId])
  })));
}

function groupCopperPads(pcb: Eprj3PcbGeometry, flatPads: readonly FlatPad[]): Map<string, FlatPad[][]> {
  const groupsByNet = new Map<string, FlatPad[][]>();
  const uf = new CopperUnionFind();
  const padsByNet = new Map<string, FlatPad[]>();
  for (const fp of flatPads) {
    if (!fp.pad.netName) continue;
    const list = padsByNet.get(fp.pad.netName) ?? [];
    list.push(fp);
    padsByNet.set(fp.pad.netName, list);
  }

  const tracksByNet = Map.groupBy(pcb.tracks, (track) => track.netName);
  const viasByNet = Map.groupBy(pcb.vias, (via) => via.netName);

  // 绑定同网铜元素（焊盘 ↔ 走线 ↔ 过孔 ↔ 走线）
  for (const [netName, pads] of padsByNet.entries()) {
    if (pads.length < 2) continue;
    const netTracks = tracksByNet.get(netName) ?? [];
    const netVias = viasByNet.get(netName) ?? [];
    const nearbyPads = indexBoxes(pads, (pad) => pad.box);

    for (const [i, pad] of pads.entries()) {
      for (const other of nearbyPads(pad.box, 0, i)) {
        if (layersInteract(pad.pad.layerId, other.pad.layerId)) {
          uf.union(`PAD:${pad.copperId}`, `PAD:${other.copperId}`);
        }
      }
    }

    // 走线 ↔ 焊盘
    for (const trk of netTracks) {
      const tk = `TRK:${trk.recordId}`;
      for (const fp of nearbyPads(trackBox(trk), 1)) {
        if (!layersInteract(trk.layerId, fp.pad.layerId)) continue;
        const d = segmentToAabbDist(trk.start.x, trk.start.y, trk.end.x, trk.end.y, fp.box);
        if (d <= trk.width / 2 + 1) {
          uf.union(tk, `PAD:${fp.copperId}`);
        }
      }
      // 走线 ↔ 过孔（跨层桥接）
      for (const via of netVias) {
        const d = pointToSegmentDist(
          via.center.x,
          via.center.y,
          trk.start.x,
          trk.start.y,
          trk.end.x,
          trk.end.y
        );
        if (d <= via.viaDiameter / 2 + trk.width / 2 + 1) {
          uf.union(tk, `VIA:${via.recordId}`);
        }
      }
    }
    // 走线 ↔ 走线（同层相交/接触）
    for (const tracks of Map.groupBy(netTracks, (track) => track.layerId).values()) {
      const nearbyTracks = indexBoxes(tracks, trackBox);
      for (const [i, a] of tracks.entries()) {
        for (const b of nearbyTracks(trackBox(a), 1, i)) {
          const d = segmentToSegmentDist(
            a.start.x,
            a.start.y,
            a.end.x,
            a.end.y,
            b.start.x,
            b.start.y,
            b.end.x,
            b.end.y
          );
          if (d <= (a.width + b.width) / 2 + 1) {
            uf.union(`TRK:${a.recordId}`, `TRK:${b.recordId}`);
          }
        }
      }
    }
    // 过孔直接打在焊盘上
    for (const via of netVias) {
      for (const fp of pads) {
        if (pointToAabbDist(via.center.x, via.center.y, fp.box) <= via.viaDiameter / 2 + 1) {
          uf.union(`VIA:${via.recordId}`, `PAD:${fp.copperId}`);
        }
      }
    }

    groupsByNet.set(netName, [...Map.groupBy(pads, (pad) => uf.find(`PAD:${pad.copperId}`)).values()]);
  }
  return groupsByNet;
}

/** 同网铜线与过孔已经连接的焊盘分组。铜皮填充仍由客户端复核。 */
export function getPcbCopperPadGroups(pcb: Eprj3PcbGeometry): ReadonlyMap<Eprj3PadGeometry, object> {
  const groupByPad = new Map<Eprj3PadGeometry, object>();
  for (const groups of groupCopperPads(pcb, flattenPads(pcb)).values()) {
    for (const group of groups) for (const pad of group) groupByPad.set(pad.pad, group);
  }
  return groupByPad;
}

export function checkPcbCopperConnectivity(pcb: Eprj3PcbGeometry, flatPads = flattenPads(pcb)): readonly EdaVerifyFinding[] {
  const findings: EdaVerifyFinding[] = [];
  for (const [netName, [connected, ...otherGroups]] of groupCopperPads(pcb, flatPads)) {
    const anchor = connected?.[0];
    if (!anchor) continue;
    const unroutedPads = otherGroups.flat();
    if (unroutedPads.length > 0) {
      findings.push({
        gate: "drc",
        code: "D011",
        severity: "error",
        message: `网络 '${netName}' 存在未布通飞线：${unroutedPads.map((p) => p.key).join(", ")} 未与 '${anchor.key}' 形成铜层连通`,
        location: {
          file: pcb.relPath,
          x: unroutedPads[0]!.pad.pcbAt.x,
          y: unroutedPads[0]!.pad.pcbAt.y,
          unit: "pcb_mil"
        },
        objects: [netName, anchor.key, ...unroutedPads.map((p) => p.key)],
        fixHint: `请为网络 '${netName}' 补全走线或过孔连接上述焊盘（若为地网络且计划铺铜，请在客户端铺铜并复核）`
      });
    }
  }
  return findings;
}

export function checkTrackViaClearance(
  pcb: Eprj3PcbGeometry,
  minClearanceMil = 6,
  minHoleClearanceMil = minClearanceMil
): readonly EdaVerifyFinding[] {
  const findings: EdaVerifyFinding[] = [];
  if (!pcb.vias.length) return findings;
  const adjacent = indexBoxes(pcb.tracks, trackBox);
  for (const via of pcb.vias) {
    const { x, y } = via.center;
    const viaBox = {
      minX: x - via.viaDiameter / 2, maxX: x + via.viaDiameter / 2,
      minY: y - via.viaDiameter / 2, maxY: y + via.viaDiameter / 2
    };
    for (const track of adjacent(viaBox, Math.max(minClearanceMil, minHoleClearanceMil))) {
      if (track.netName && track.netName === via.netName) continue;
      const centerDistance = pointToSegmentDist(x, y, track.start.x, track.start.y, track.end.x, track.end.y);
      const copperGap = centerDistance - (track.width + via.viaDiameter) / 2;
      const holeGap = centerDistance - (track.width + via.holeDiameter) / 2;
      if (copperGap >= minClearanceMil && holeGap >= minHoleClearanceMil) continue;
      const copper = copperGap < minClearanceMil;
      const measured = roundCoord(copper ? copperGap : holeGap, 2);
      const threshold = copper ? minClearanceMil : minHoleClearanceMil;
      findings.push({
        gate: "drc", code: "D017", severity: "error",
        message: `走线 '${track.recordId}'(${track.netName}) 与异网过孔 '${via.recordId}'(${via.netName}) 的${copper ? "铜间距" : "孔边间距"} ${measured} mil < ${threshold} mil`,
        location: { file: pcb.relPath, x, y, unit: "pcb_mil" },
        objects: [track.recordId, via.recordId], measured, threshold,
        fixHint: "移动该过孔或改走线，使异网铜与钻孔都满足间距"
      });
    }
  }
  return findings;
}

function checkPcbDrc(
  pcb: Eprj3PcbGeometry,
  rules: ResolvedDrcRules,
  loadedPcb?: LoadedPcbFile
): readonly EdaVerifyFinding[] {
  const findings: EdaVerifyFinding[] = [];
  const outlineBox = pcb.outline?.bbox;
  findings.push(...checkTrackViaClearance(pcb, rules.minClearanceMil));

  const flatPads = flattenPads(pcb);
  const nearbyPads = indexBoxes(flatPads, (pad) => pad.box);
  const tracksByLayer = Map.groupBy(pcb.tracks.map((track, index) => ({ track, index })), ({ track }) => track.layerId);
  const nearbyTracksByLayer = new Map([...tracksByLayer].map(([layer, tracks]) =>
    [layer, indexBoxes(tracks, ({ track }) => trackBox(track))] as const));

  // D013 & D014: 器件重叠与出板框（AABB 近似）
  for (let i = 0; i < pcb.components.length; i += 1) {
    const a = pcb.components[i]!;
    if (outlineBox) {
      if (
        a.bbox.minX < outlineBox.minX - 0.5 ||
        a.bbox.maxX > outlineBox.maxX + 0.5 ||
        a.bbox.minY < outlineBox.minY - 0.5 ||
        a.bbox.maxY > outlineBox.maxY + 0.5
      ) {
        findings.push({
          gate: "drc",
          code: "D014",
          severity: "error",
          message: `器件 '${a.designator}' 外框 [${a.bbox.minX}..${a.bbox.maxX}, ${a.bbox.minY}..${a.bbox.maxY}] 越出板框 [${outlineBox.minX}..${outlineBox.maxX}, ${outlineBox.minY}..${outlineBox.maxY}] mil`,
          location: { file: pcb.relPath, x: a.origin.x, y: a.origin.y, unit: "pcb_mil" },
          objects: [a.designator],
          fixHint: `请将器件 '${a.designator}' 向板框内部平移，或扩大 board 尺寸`
        });
      }
    }
    for (let j = i + 1; j < pcb.components.length; j += 1) {
      const b = pcb.components[j]!;
      if (a.layerId !== b.layerId) continue;
      const overlapX = Math.min(a.bbox.maxX, b.bbox.maxX) - Math.max(a.bbox.minX, b.bbox.minX);
      const overlapY = Math.min(a.bbox.maxY, b.bbox.maxY) - Math.max(a.bbox.minY, b.bbox.minY);
      if (overlapX > 0.5 && overlapY > 0.5) {
        findings.push({
          gate: "drc",
          code: "D013",
          severity: "error",
          message: `同面器件 '${a.designator}' 与 '${b.designator}' AABB 包围盒重叠（${roundCoord(overlapX, 1)} × ${roundCoord(overlapY, 1)} mil）`,
          location: { file: pcb.relPath, x: b.origin.x, y: b.origin.y, unit: "pcb_mil" },
          objects: [a.designator, b.designator],
          fixHint: `请至少平移 '${b.designator}' dx=${roundCoord(overlapX + 20, 1)} mil 或 dy=${roundCoord(overlapY + 20, 1)} mil 消除重叠`
        });
      }
    }
  }

  // D003 (焊盘板边) & D004 (异网焊盘间距)
  for (let i = 0; i < flatPads.length; i += 1) {
    const a = flatPads[i]!;
    if (outlineBox) {
      const edgeGap = boardEdgeClearanceOfBox(a.box, outlineBox);
      if (edgeGap >= -0.5 && edgeGap < rules.minBoardEdgeClearanceMil) {
        findings.push({
          gate: "drc",
          code: "D003",
          severity: "warning",
          message: `焊盘 '${a.key}' 距板边仅 ${roundCoord(edgeGap, 2)} mil（要求 >= ${rules.minBoardEdgeClearanceMil} mil）`,
          location: { file: pcb.relPath, x: a.pad.pcbAt.x, y: a.pad.pcbAt.y, unit: "pcb_mil" },
          objects: [a.key],
          measured: roundCoord(edgeGap, 2),
          threshold: rules.minBoardEdgeClearanceMil,
          fixHint: `请将器件 '${a.compRef}' 向板内移动至少 ${roundCoord(rules.minBoardEdgeClearanceMil - edgeGap, 1)} mil`
        });
      }
    }
    for (const b of nearbyPads(a.box, Math.max(0.1, rules.minClearanceMil), i)) {
      if (!layersInteract(a.pad.layerId, b.pad.layerId)) continue;
      if (a.pad.netName && b.pad.netName && a.pad.netName === b.pad.netName) continue;
      // 同封装的细间距 IC/USB-C 焊盘若不重叠则不按常规 6mil 误报；只有重叠（gap <= 0）或跨器件间距不足才报 D004
      const gap = aabbGap(a.box, b.box);
      const isSameComp = a.compRef === b.compRef;
      if ((isSameComp && gap <= 0.1) || (!isSameComp && gap < rules.minClearanceMil)) {
        findings.push({
          gate: "drc",
          code: "D004",
          severity: "error",
          message: `异网焊盘间距违例：'${a.key}'(${a.pad.netName ?? "无网"}) 与 '${b.key}'(${b.pad.netName ?? "无网"}) 间距 ${roundCoord(gap, 2)} mil < ${rules.minClearanceMil} mil`,
          location: { file: pcb.relPath, x: a.pad.pcbAt.x, y: a.pad.pcbAt.y, unit: "pcb_mil" },
          objects: [a.key, b.key],
          measured: roundCoord(gap, 2),
          threshold: rules.minClearanceMil,
          fixHint: isSameComp
            ? `同器件 '${a.compRef}' 内部焊盘几何重叠，请核查官方封装焊盘尺寸/旋转角或改用规范立创标准封装`
            : `请拉开器件 '${a.compRef}' 与 '${b.compRef}' 间距至少 ${roundCoord(rules.minClearanceMil - gap + 2, 1)} mil`
        });
      }
    }
  }

  // D001 / D002 / D003 / D012: 走线检查
  for (let i = 0; i < pcb.tracks.length; i += 1) {
    const trk = pcb.tracks[i]!;
    const trkBox = trackBox(trk);
    if (trk.width < rules.minTrackWidthMil) {
      findings.push({
        gate: "drc",
        code: "D001",
        severity: "error",
        message: `走线 '${trk.recordId}' (${trk.netName || "无网"}) 线宽 ${trk.width} mil 小于最小允许线宽 ${rules.minTrackWidthMil} mil`,
        location: { file: pcb.relPath, x: trk.start.x, y: trk.start.y, unit: "pcb_mil" },
        objects: [trk.recordId, trk.netName],
        measured: trk.width,
        threshold: rules.minTrackWidthMil,
        fixHint: `请将走线 '${trk.recordId}' 宽度提升至 >= ${rules.minTrackWidthMil} mil`
      });
    }

    if (outlineBox) {
      const edgeGap = boardEdgeClearanceOfBox(trkBox, outlineBox);
      if (edgeGap < rules.minBoardEdgeClearanceMil) {
        findings.push({
          gate: "drc",
          code: "D003",
          severity: "error",
          message: `走线 '${trk.recordId}' (${trk.netName}) 距板边仅 ${roundCoord(edgeGap, 2)} mil（要求 >= ${rules.minBoardEdgeClearanceMil} mil）`,
          location: { file: pcb.relPath, x: trk.start.x, y: trk.start.y, unit: "pcb_mil" },
          objects: [trk.recordId, trk.netName],
          measured: roundCoord(edgeGap, 2),
          threshold: rules.minBoardEdgeClearanceMil,
          fixHint: `请将走线向板框内部回缩至少 ${roundCoord(rules.minBoardEdgeClearanceMil - edgeGap + 2, 1)} mil`
        });
      }
    }

    // D002: 走线↔异网焊盘
    for (const fp of nearbyPads(trkBox, Math.max(0, rules.minClearanceMil))) {
      if (!layersInteract(trk.layerId, fp.pad.layerId)) continue;
      if (trk.netName && fp.pad.netName && trk.netName === fp.pad.netName) continue;
      const centerDist = segmentToAabbDist(trk.start.x, trk.start.y, trk.end.x, trk.end.y, fp.box);
      const clear = centerDist - trk.width / 2;
      if (clear < rules.minClearanceMil) {
        findings.push({
          gate: "drc",
          code: "D002",
          severity: "error",
          message: `走线 '${trk.recordId}'(${trk.netName}) 与异网焊盘 '${fp.key}'(${fp.pad.netName ?? "无网"}) 间距 ${roundCoord(clear, 2)} mil < ${rules.minClearanceMil} mil`,
          location: { file: pcb.relPath, x: fp.pad.pcbAt.x, y: fp.pad.pcbAt.y, unit: "pcb_mil" },
          objects: [trk.recordId, fp.key],
          measured: roundCoord(clear, 2),
          threshold: rules.minClearanceMil,
          fixHint: `请绕开焊盘 '${fp.key}' 至少 ${roundCoord(rules.minClearanceMil - clear + 2, 1)} mil`
        });
      }
    }

    // D002 (走线↔异网走线) & D012 (同网同层锐角 < 45°)
    for (const { track: other, index } of nearbyTracksByLayer.get(trk.layerId)?.(trkBox, Math.max(0.5, rules.minClearanceMil)) ?? []) {
      if (index <= i) continue;

      if (!trk.netName || !other.netName || trk.netName !== other.netName) {
        const d = segmentToSegmentDist(
          trk.start.x,
          trk.start.y,
          trk.end.x,
          trk.end.y,
          other.start.x,
          other.start.y,
          other.end.x,
          other.end.y
        );
        const clear = d - (trk.width + other.width) / 2;
        if (clear < rules.minClearanceMil) {
          findings.push({
            gate: "drc",
            code: "D002",
            severity: "error",
            message: `同层异网走线间距违例：'${trk.recordId}'(${trk.netName}) 与 '${other.recordId}'(${other.netName}) 间距 ${roundCoord(clear, 2)} mil < ${rules.minClearanceMil} mil`,
            location: { file: pcb.relPath, x: trk.start.x, y: trk.start.y, unit: "pcb_mil" },
            objects: [trk.recordId, other.recordId],
            measured: roundCoord(clear, 2),
            threshold: rules.minClearanceMil,
            fixHint: `请平移其中一条走线增大间距至少 ${roundCoord(rules.minClearanceMil - clear + 2, 1)} mil 或换层走线`
          });
        }
      } else {
        // 同网同层共享端点时检查拐角是否 < minTrackAngleDeg（锐角）
        const sharedAngle = computeSharedEndpointInteriorAngle(trk, other);
        if (sharedAngle !== undefined && sharedAngle < rules.minTrackAngleDeg - 0.1) {
          findings.push({
            gate: "drc",
            code: "D012",
            severity: "error",
            message: `锐角走线违例：网络 '${trk.netName}' 走线 '${trk.recordId}' 与 '${other.recordId}' 夹角 ${roundCoord(sharedAngle, 1)}° < ${rules.minTrackAngleDeg}°`,
            location: { file: pcb.relPath, x: trk.end.x, y: trk.end.y, unit: "pcb_mil" },
            objects: [trk.recordId, other.recordId, trk.netName],
            measured: roundCoord(sharedAngle, 1),
            threshold: rules.minTrackAngleDeg,
            fixHint: "请改为 45° 钝角折线或 90° 拐角，避免酸蚀陷阱与高频反射"
          });
        }
      }
    }
  }

  // D008 / D009 / D010: 过孔检查
  for (let i = 0; i < pcb.vias.length; i += 1) {
    const via = pcb.vias[i]!;
    if (via.holeDiameter < rules.minViaHoleMil) {
      findings.push({
        gate: "drc",
        code: "D008",
        severity: "error",
        message: `过孔 '${via.recordId}' 钻孔直径 ${via.holeDiameter} mil < 最小钻孔 ${rules.minViaHoleMil} mil`,
        location: { file: pcb.relPath, x: via.center.x, y: via.center.y, unit: "pcb_mil" },
        objects: [via.recordId, via.netName],
        measured: via.holeDiameter,
        threshold: rules.minViaHoleMil,
        fixHint: `请将过孔钻孔提升至 >= ${rules.minViaHoleMil} mil（嘉立创常规推荐 12 mil / 0.3 mm）`
      });
    }
    const annular = roundCoord((via.viaDiameter - via.holeDiameter) / 2, 2);
    if (annular < rules.minViaAnnularRingMil) {
      findings.push({
        gate: "drc",
        code: "D009",
        severity: "error",
        message: `过孔 '${via.recordId}' 焊环宽 ${annular} mil < 最小焊环 ${rules.minViaAnnularRingMil} mil`,
        location: { file: pcb.relPath, x: via.center.x, y: via.center.y, unit: "pcb_mil" },
        objects: [via.recordId, via.netName],
        measured: annular,
        threshold: rules.minViaAnnularRingMil,
        fixHint: `请增大 viaDiameter 至 >= ${roundCoord(via.holeDiameter + rules.minViaAnnularRingMil * 2, 1)} mil`
      });
    }

    const viaR = via.viaDiameter / 2;
    const minHoleClearMil = 11.811; // 嘉立创EDA原生 otherClearance 默认钻孔间距 0.3 mm = 11.811 mil
    for (const fp of flatPads) {
      if (fp.pad.holeDiameter !== undefined && fp.pad.holeDiameter > 0) {
        const holeGap =
          Math.hypot(via.center.x - fp.pad.pcbAt.x, via.center.y - fp.pad.pcbAt.y) -
          via.holeDiameter / 2 -
          fp.pad.holeDiameter / 2;
        if (holeGap < minHoleClearMil) {
          findings.push({
            gate: "drc",
            code: "D010",
            severity: "error",
            message: `过孔 '${via.recordId}'(${via.netName}) 与通孔焊盘 '${fp.key}' 钻孔边到边净距 ${roundCoord(holeGap, 2)} mil < ${roundCoord(minHoleClearMil, 2)} mil (0.3mm)`,
            location: { file: pcb.relPath, x: via.center.x, y: via.center.y, unit: "pcb_mil" },
            objects: [via.recordId, fp.key],
            measured: roundCoord(holeGap, 2),
            threshold: minHoleClearMil,
            fixHint: `请移动过孔 '${via.recordId}' 远离通孔焊盘 '${fp.key}' 至少 ${roundCoord(minHoleClearMil - holeGap + 2, 1)} mil`
          });
        }
      }
      if (via.netName && fp.pad.netName && via.netName === fp.pad.netName) continue;
      const clear = pointToAabbDist(via.center.x, via.center.y, fp.box) - viaR;
      if (clear < rules.minClearanceMil) {
        findings.push({
          gate: "drc",
          code: "D010",
          severity: "error",
          message: `过孔 '${via.recordId}'(${via.netName}) 与异网焊盘 '${fp.key}' 间距 ${roundCoord(clear, 2)} mil < ${rules.minClearanceMil} mil`,
          location: { file: pcb.relPath, x: via.center.x, y: via.center.y, unit: "pcb_mil" },
          objects: [via.recordId, fp.key],
          measured: roundCoord(clear, 2),
          threshold: rules.minClearanceMil,
          fixHint: `请移动过孔 '${via.recordId}' 远离焊盘 '${fp.key}' 至少 ${roundCoord(rules.minClearanceMil - clear + 2, 1)} mil`
        });
      }
    }
    for (let j = i + 1; j < pcb.vias.length; j += 1) {
      const other = pcb.vias[j]!;
      const holeGap =
        Math.hypot(via.center.x - other.center.x, via.center.y - other.center.y) -
        via.holeDiameter / 2 -
        other.holeDiameter / 2;
      if (holeGap < minHoleClearMil) {
        findings.push({
          gate: "drc",
          code: "D010",
          severity: "error",
          message: `过孔 '${via.recordId}'(${via.netName}) 与过孔 '${other.recordId}'(${other.netName}) 钻孔净距 ${roundCoord(holeGap, 2)} mil < ${roundCoord(minHoleClearMil, 2)} mil (0.3mm)`,
          location: { file: pcb.relPath, x: via.center.x, y: via.center.y, unit: "pcb_mil" },
          objects: [via.recordId, other.recordId],
          measured: roundCoord(holeGap, 2),
          threshold: minHoleClearMil,
          fixHint: `请拉开过孔 '${via.recordId}' 与 '${other.recordId}' 中心距至 >= ${roundCoord(via.holeDiameter / 2 + other.holeDiameter / 2 + minHoleClearMil + 2, 1)} mil`
        });
      }
    }
  }

  if (rules.checkRouted) findings.push(...checkPcbCopperConnectivity(pcb, flatPads));

  // D016: 多引脚 IC 的散热露铜焊盘 (EP) 必须配置 GND 散热过孔（双层及以上板）
  const pcbLayers =
    loadedPcb && typeof loadedPcb.mainDoc.activeRecords.get("META")?.body["layers"] === "number"
      ? Number(loadedPcb.mainDoc.activeRecords.get("META")?.body["layers"])
      : 2;
  if (pcbLayers >= 2) {
    for (const comp of pcb.components) {
      if (comp.pads.length < 5) continue;
      for (const pad of comp.pads) {
        if (pad.holeDiameter !== undefined && pad.holeDiameter > 0) continue;
        const area = pad.width * pad.height;
        const isThermalPad =
          (THERMAL_PAD_NUM_RE.test(pad.number) && area >= 2500) ||
          (area >= 4000 && pad.netName !== undefined && GND_NET_RE.test(pad.netName));
        if (!isThermalPad) continue;
        const searchRadius = Math.max(pad.width, pad.height) / 2 + 80;
        const hasThermalVia = pcb.vias.some((v) => {
          const sameNet =
            (pad.netName && v.netName === pad.netName) || GND_NET_RE.test(v.netName);
          if (!sameNet) return false;
          return Math.hypot(v.center.x - pad.pcbAt.x, v.center.y - pad.pcbAt.y) <= searchRadius;
        });
        if (!hasThermalVia) {
          findings.push({
            gate: "drc",
            code: "D016",
            severity: "warning",
            message: `功率/IC 器件 '${comp.designator}' 散热焊盘 '${pad.number}' (${roundCoord(pad.width, 0)}×${roundCoord(pad.height, 0)} mil) 附近缺少 GND 散热过孔`,
            location: { file: pcb.relPath, x: pad.pcbAt.x, y: pad.pcbAt.y, unit: "pcb_mil" },
            objects: [comp.designator, `${comp.designator}.${pad.number}`],
            fixHint: `请在 '${comp.designator}' 散热焊盘中心及周边（如 2×2 阵列）添加 GND 散热过孔（holeMil=12, diameterMil=24）连接底层大面积铺铜`
          });
        }
      }
    }
  }

  // D015: 检查所有已放置 PCB 封装是否包含丝印图元（拦截无丝印裸焊盘封装）
  if (loadedPcb) {
    const attrIndex = buildAttrIndex(loadedPcb.mainDoc);
    for (const rec of loadedPcb.mainDoc.activeList) {
      if (rec.type !== "COMPONENT") continue;
      let fpUuid = getAttrString(attrIndex, rec.id, "Footprint");
      if (!fpUuid) {
        const attrs = rec.body["attrs"];
        if (typeof attrs === "object" && attrs !== null && !Array.isArray(attrs)) {
          const fpRaw = (attrs as Record<string, unknown>)["FootprintName"];
          if (typeof fpRaw === "string" && fpRaw.trim().startsWith("{")) {
            try {
              const parsed = JSON.parse(fpRaw) as { uuid?: unknown };
              if (typeof parsed.uuid === "string") fpUuid = parsed.uuid;
            } catch {
              // ignore
            }
          }
        }
      }
      if (!fpUuid) continue;
      const fpDoc = loadedPcb.embeddedDocsByUuid.get(fpUuid);
      if (!fpDoc) continue;
      const hasSilk = fpDoc.activeList.some((r) => {
        if (!FOOTPRINT_SILK_TYPES.has(r.type)) return false;
        const lid = r.body["layerId"];
        return lid === 3 || lid === 4;
      });
      if (!hasSilk) {
        const ref = getAttrString(attrIndex, rec.id, "Designator") ?? rec.id;
        const x = typeof rec.body["x"] === "number" ? rec.body["x"] : 0;
        const y = typeof rec.body["y"] === "number" ? rec.body["y"] : 0;
        findings.push({
          gate: "drc",
          code: "D015",
          severity: "error",
          message: `PCB 器件 '${ref}' 的嵌入式封装缺少丝印外框/极性标识图元（仅含裸焊盘）`,
          location: { file: pcb.relPath, x, y, unit: "pcb_mil" },
          objects: [ref, fpUuid],
          fixHint: `请使用嘉立创客户端官方实例化模式（importChanges）或标准矢量构建器重新生成 '${ref}' 完整丝印与 3D 封装`
        });
      }
    }
  }

  return findings;
}

function computeSharedEndpointInteriorAngle(
  a: Eprj3PcbTrackGeometry,
  b: Eprj3PcbTrackGeometry
): number | undefined {
  const lenA = Math.hypot(a.end.x - a.start.x, a.end.y - a.start.y);
  const lenB = Math.hypot(b.end.x - b.start.x, b.end.y - b.start.y);
  if (lenA < 0.5 || lenB < 0.5) return undefined;
  const eps = Math.min(0.5, lenA * 0.4, lenB * 0.4);
  const pairs: readonly (readonly [
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number }
  ])[] = [
    [a.start, a.end, b.start, b.end],
    [a.start, a.end, b.end, b.start],
    [a.end, a.start, b.start, b.end],
    [a.end, a.start, b.end, b.start]
  ];
  let bestPair: (typeof pairs)[number] | undefined;
  let bestDist = eps;
  for (const pair of pairs) {
    const d = Math.hypot(pair[0].x - pair[2].x, pair[0].y - pair[2].y);
    if (d <= bestDist) {
      bestDist = d;
      bestPair = pair;
    }
  }
  if (!bestPair) return undefined;
  const [aShared, aOther, bShared, bOther] = bestPair;
  const v1x = aOther.x - aShared.x;
  const v1y = aOther.y - aShared.y;
  const v2x = bOther.x - bShared.x;
  const v2y = bOther.y - bShared.y;
  const l1 = Math.hypot(v1x, v1y);
  const l2 = Math.hypot(v2x, v2y);
  if (l1 < 1e-6 || l2 < 1e-6) return undefined;
  const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
  return (Math.acos(cos) * 180) / Math.PI;
}

export function runLocalDrcGate(
  geometry: Eprj3GeometryReport,
  rules?: EdaDrcRules,
  loaded?: LoadedEprj3Project
): readonly EdaVerifyFinding[] {
  const resolved = resolveRules(rules);
  const loadedByRelPath = new Map((loaded?.pcbs ?? []).map((p) => [p.relPath, p]));
  const findings: EdaVerifyFinding[] = [];
  for (const pcb of geometry.pcbs) {
    findings.push(...checkPcbDrc(pcb, resolved, loadedByRelPath.get(pcb.relPath)));
  }
  return findings;
}
