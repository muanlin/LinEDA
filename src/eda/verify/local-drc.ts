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
  resolveComponentFootprintUuid,
  type LoadedEprj3Project,
  type LoadedPcbFile
} from "../eprj3/project-loader.ts";
import { aabbGap, padBounds, roundCoord } from "../eprj3/units.ts";
import { extractTopSilk } from "../eprj3/geometry.ts";
import { boardEdgeGap, isGroundNet, classifyThermalPad, layersInteract, pointToAabbDist, pointToSegmentDist, segmentToAabbDist, segmentToSegmentDist } from "../shared/pcb-geometry.ts";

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
  readonly thermal: boolean;
  readonly componentId: string;
  readonly componentAngle: number;
  readonly compRef: string;
  readonly pad: Eprj3PadGeometry;
  readonly box: BoundingBox2D;
  readonly key: string;
  readonly copperId: string;
}

function flattenPads(pcb: Eprj3PcbGeometry): FlatPad[] {
  return pcb.components.flatMap((comp) => comp.pads.map((pad) => ({
    componentId: comp.recordId, componentAngle: comp.angle,
    thermal: comp.pads.length >= 5 && classifyThermalPad(pad, pad.width * pad.height),
    compRef: comp.designator,
    pad,
    box: padBounds(pad.pcbAt, pad.width, pad.height, comp.angle + (pad.padAngleDeg ?? 0)),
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
        // 焊盘包围盒可能包含圆角外的空白。不能把间隙或边缘擦碰当成可靠连接。
        if (d <= Math.max(0, trk.width / 2 - 1)) {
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
        if (d < via.viaDiameter / 2 + trk.width / 2) {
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
          if (d <= (a.width + b.width) / 2) {
            uf.union(`TRK:${a.recordId}`, `TRK:${b.recordId}`);
          }
        }
      }
    }
    // 过孔直接打在焊盘上
    for (const via of netVias) {
      for (const fp of pads) {
        if (pointToAabbDist(via.center.x, via.center.y, fp.box) < via.viaDiameter / 2) {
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
      const pouredGround = isGroundNet(netName) && pcb.pours?.some(p => p.netName === netName && p.filled);
      findings.push({
        gate: "drc",
        code: "D011",
        severity: pouredGround ? "warning" : "error",
        message: pouredGround
          ? `地网络 '${netName}' 未由铜线直连全部焊盘（${unroutedPads.map((p) => p.key).join(", ")}），当前板卡已存在铺铜；本地离线引擎不建模铜皮填充，请以客户端飞线为 0 与 DRC 为准`
          : `网络 '${netName}' 存在未布通飞线：${unroutedPads.map((p) => p.key).join(", ")} 未与 '${anchor.key}' 形成铜层连通`,
        location: {
          file: pcb.relPath,
          x: unroutedPads[0]!.pad.pcbAt.x,
          y: unroutedPads[0]!.pad.pcbAt.y,
          unit: "pcb_mil"
        },
        objects: [netName, anchor.key, ...unroutedPads.map((p) => p.key)],
        fixHint: pouredGround
          ? `地网络 '${netName}' 有同网填充记录，请在嘉立创EDA客户端确认 eda_pcb_ratlines 飞线为 0 且无孤岛`
          : `请为网络 '${netName}' 补全走线或过孔连接上述焊盘（若为地网络且计划铺铜，请在客户端铺铜并复核）`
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

/** 只判断文件中可证实的矩形越界和填充状态，不推断孤岛或实际导通。 */
export function checkPourEvidence(
  records: LoadedPcbFile["mainDoc"]["activeRecords"], box?: BoundingBox2D
): EdaVerifyFinding[] {
  const findings: EdaVerifyFinding[] = [];
  for (const { type, id, body } of records.values()) {
    if (type !== "POUR") continue;
    const label = `铺铜 ${String(body["name"] || id)} (L${String(body["layerId"])})`;
    const path = body["path"];
    const rect = Array.isArray(path) && path.length === 1 && Array.isArray(path[0]) ? path[0] : path;
    if (box && Array.isArray(rect) && rect[0] === "R" && rect.length >= 5 &&
        rect.slice(1, 5).every(Number.isFinite) && !rect[5] && !rect[6]) {
      const [, x, top, width, height] = rect;
      if (width <= 0 || height <= 0 || x < box.minX - 0.01 || x + width > box.maxX + 0.01 ||
          top > box.maxY + 0.01 || top - height < box.minY - 0.01) {
        findings.push({ gate: "drc", code: "D018", severity: "error", objects: [id],
          fixHint: "按板框左上角与内缩量重算矩形，检查宽高和坐标方向。",
          message: `${label} 矩形无效或越出板框，Y 范围 ${top - height}..${top} mil，R 使用左上角坐标` });
      }
    }
    const fill = records.get(JSON.stringify(["POURED", id]))?.body["pourFill"];
    if (!Array.isArray(fill) || !fill.length) {
      findings.push({ gate: "drc", code: "D019", severity: Array.isArray(fill) ? "error" : "warning",
        fixHint: "在客户端重建并回读填充，检查网络与孤岛。",
        objects: [id], message: `${label} ${Array.isArray(fill) ? "填充为空" : "缺少填充证据"}，需客户端重建铺铜并保存复核` });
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
  if (loadedPcb) findings.push(...checkPourEvidence(loadedPcb.mainDoc.activeRecords, outlineBox));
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
      if (boardEdgeGap(a.bbox, outlineBox, pcb.outline?.cornerRadiusMil) < -0.5) {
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
      const edgeGap = boardEdgeGap(a.box, outlineBox, pcb.outline?.cornerRadiusMil);
      if (edgeGap < rules.minBoardEdgeClearanceMil) {
        findings.push({
          gate: "drc",
          code: "D003",
          severity: edgeGap < -0.5 ? "error" : "warning",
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
      // 客户端 Safe Spacing 同样检查同封装的独立 SMD 焊盘，包括未分配网络的脚。
      const isSameComp = a.componentId === b.componentId;
      // 同一封装的铜距不随整件旋转改变。斜放时板坐标 AABB 会虚增焊盘尺寸。
      const gap = isSameComp && a.componentAngle % 90 !== 0
        ? aabbGap(padBounds(a.pad.local, a.pad.width, a.pad.height, a.pad.padAngleDeg ?? 0),
            padBounds(b.pad.local, b.pad.width, b.pad.height, b.pad.padAngleDeg ?? 0))
        : aabbGap(a.box, b.box);
      const smdPair = a.pad.layerId === b.pad.layerId && (a.pad.layerId === 1 || a.pad.layerId === 2);
      if ((isSameComp && gap <= 0.1) || ((!isSameComp || smdPair) && gap < rules.minClearanceMil)) {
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
            ? gap > 0.1 ? `同器件 '${a.compRef}' 的焊盘间距低于规则，平移或重布无效。核对封装与工艺能力，保留指定的最小间距。`
              : `同器件 '${a.compRef}' 内部焊盘几何重叠，请核查官方封装焊盘尺寸/旋转角或改用规范立创标准封装`
            : `请拉开器件 '${a.compRef}' 与 '${b.compRef}' 间距至少 ${roundCoord(rules.minClearanceMil - gap + 2, 1)} mil`
        });
      }
    }
  }

  // D020：同层支路经焊盘或共点再次汇合。刻意设计的环形母线也可能闭合，仅提示复核。
  const paths = new CopperUnionFind();
  const warnedLoops = new Set<string>();
  // D001 / D002 / D003 / D012: 走线检查
  for (let i = 0; i < pcb.tracks.length; i += 1) {
    const trk = pcb.tracks[i]!;
    const trkBox = trackBox(trk);
    if (trk.netName && !isGroundNet(trk.netName) && !warnedLoops.has(trk.netName)) {
      const prefix = JSON.stringify([trk.netName, trk.layerId]);
      const { start, end } = trk;
      const nodes = [prefix + JSON.stringify([start.x, start.y]), prefix + JSON.stringify([end.x, end.y])];
      const contacts = nearbyPads(trkBox, 1).filter(({ pad, box }) =>
        pad.netName === trk.netName && layersInteract(pad.layerId, trk.layerId) &&
        segmentToAabbDist(start.x, start.y, end.x, end.y, box) <= Math.max(0, trk.width / 2 - 1));
      const pads = contacts.map((fp) => prefix + fp.copperId);
      for (const [i, point] of [start, end].entries()) {
        const index = contacts.findIndex(({ box }) => pointToAabbDist(point.x, point.y, box) <= Math.max(0, trk.width / 2 - 1));
        if (index >= 0) nodes[i] = pads[index]!;
      }
      const vertices = [...new Set([nodes[0]!, ...pads, nodes[1]!])];
      for (const vertex of vertices.slice(1)) {
        if (paths.find(vertices[0]!) === paths.find(vertex)) {
          warnedLoops.add(trk.netName);
          findings.push({ gate: "drc", code: "D020", severity: "warning", objects: [trk.netName, trk.recordId],
            fixHint: "先核对设计意图，局部修线后复核逐脚连通性、飞线及 DRC。",
            message: `网络 ${trk.netName} 在 L${trk.layerId} 存在同层回路，请核对重复支路或有意保留的环形母线`,
            location: { file: pcb.relPath, x: start.x, y: start.y, unit: "pcb_mil" } });
          break;
        }
        paths.union(vertices[0]!, vertex);
      }
    }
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
      const edgeGap = Math.min(...[trk.start, trk.end].map(({ x, y }) =>
        boardEdgeGap({ minX: x, maxX: x, minY: y, maxY: y }, outlineBox, pcb.outline?.cornerRadiusMil))) - trk.width / 2;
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
    if (outlineBox) {
      const { x, y } = via.center;
      const gap = boardEdgeGap({ minX: x, minY: y, maxX: x, maxY: y }, outlineBox, pcb.outline?.cornerRadiusMil) - viaR;
      if (gap < rules.minBoardEdgeClearanceMil) findings.push({
        gate: "drc", code: "D003", severity: "error", objects: [via.recordId, via.netName],
        message: `过孔 '${via.recordId}' 距板边仅 ${roundCoord(gap, 2)} mil`,
        location: { file: pcb.relPath, x, y, unit: "pcb_mil" }, measured: gap,
        threshold: rules.minBoardEdgeClearanceMil, fixHint: "将过孔向板内移动，避开圆角和板边"
      });
    }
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
      if (via.netName && via.netName === fp.pad.netName) {
        const gap = pointToAabbDist(via.center.x, via.center.y, fp.box) - via.holeDiameter / 2;
        if (!fp.pad.holeDiameter && !fp.thermal && gap < 0) {
          findings.push({
            gate: "drc", code: "D021", severity: "warning", objects: [via.recordId, fp.key],
            message: `同网过孔钻孔与贴片焊盘 '${fp.key}' 包围盒重叠 ${roundCoord(-gap, 2)} mil，需复核实际开窗和盘中孔工艺`,
            location: { file: pcb.relPath, x: via.center.x, y: via.center.y, unit: "pcb_mil" },
            measured: roundCoord(gap, 2), threshold: 0, fixHint: "核对钻孔与焊盘形状，普通走线过孔移到焊盘外。"
          });
        }
        continue;
      }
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
        const isThermalPad = classifyThermalPad(pad, area);
        if (!isThermalPad) continue;
        const searchRadius = Math.max(pad.width, pad.height) / 2 + 80;
        const hasThermalVia = pcb.vias.some((v) => {
          const sameNet =
            (pad.netName && v.netName === pad.netName) || isGroundNet(v.netName);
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
      const fpUuid = resolveComponentFootprintUuid(rec, attrIndex, loadedPcb.embeddedDocsByUuid);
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

    // D018: 顶层可见位号丝印（Designator）压露铜焊盘或过孔检查
    for (const { text: val, anchor: { x: ax, y: ay }, box: silkBox } of pcb.topSilk ?? extractTopSilk(loadedPcb)) {

      const hitPad = flatPads.find((fp) => {
        if (fp.pad.layerId !== 1 && fp.pad.layerId !== 11 && fp.pad.layerId !== 12) return false;
        const ox = Math.min(silkBox.maxX, fp.box.maxX) - Math.max(silkBox.minX, fp.box.minX);
        const oy = Math.min(silkBox.maxY, fp.box.maxY) - Math.max(silkBox.minY, fp.box.minY);
        return ox > 4 && oy > 4;
      });
      if (hitPad) {
        findings.push({
          gate: "drc",
          code: "D018",
          severity: "warning",
          message: `PCB 位号丝印 '${val}' 压在露铜焊盘 '${hitPad.key}' 上，制板时丝印将被裁剪或污染焊盘`,
          location: { file: pcb.relPath, x: ax, y: ay, unit: "pcb_mil" },
          objects: [val, hitPad.key],
          fixHint: `请平移或旋转位号丝印 '${val}' 至无焊盘/无过孔的阻焊空白区`
        });
        continue;
      }
      const hitVia = pcb.vias.find((v) => {
        const r = v.viaDiameter / 2;
        const ox = Math.min(silkBox.maxX, v.center.x + r) - Math.max(silkBox.minX, v.center.x - r);
        const oy = Math.min(silkBox.maxY, v.center.y + r) - Math.max(silkBox.minY, v.center.y - r);
        return ox > 4 && oy > 4;
      });
      if (hitVia) {
        findings.push({
          gate: "drc",
          code: "D018",
          severity: "warning",
          message: `PCB 位号丝印 '${val}' 压在过孔 '${hitVia.recordId}'(${hitVia.netName}) 上，丝印易残缺不可读`,
          location: { file: pcb.relPath, x: ax, y: ay, unit: "pcb_mil" },
          objects: [val, hitVia.recordId],
          fixHint: `请平移或旋转位号丝印 '${val}' 避开过孔位置`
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
