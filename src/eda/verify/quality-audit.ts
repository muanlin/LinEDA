/**
 * LinEDA - 工程品质自检与走线质量体检引擎 (quality-audit)
 *
 * 在 `eda_verify_all` 通过 0 error 之后，将「原理图排版瑕疵」与「PCB 走线美学/过孔冗余」
 * 量化为结构化评分与 Top-N 可执行精修目标，供模型在交付前执行有预算的 Critic-Fix 自检精修。
 */

import type {
  EdaVerifyReport,
  Eprj3GeometryReport,
  Eprj3PcbGeometry,
  Eprj3PcbTrackGeometry
} from "../contracts/eda.ts";
import { roundCoord } from "../eprj3/units.ts";

export interface NetRoutingAudit {
  readonly net: string;
  readonly isGround: boolean;
  readonly padCount: number;
  readonly trackCount: number;
  readonly viaCount: number;
  readonly actualLengthMil: number;
  readonly manhattanLowerBoundMil: number;
  readonly detourRatio: number;
  readonly microStubCount: number;
  readonly ninetyDegCorners: number;
  readonly collinearMergeablePairs: number;
  readonly excessVia: boolean;
}

export interface QualityAuditTarget {
  readonly kind: "sch_polish" | "pcb_polish_tracks" | "pcb_reroute_nets";
  readonly targets: readonly string[];
  readonly reason: string;
  readonly suggestedTool: string;
}

export interface EdaQualityAuditReport {
  readonly projectName: string;
  readonly projectDir: string;
  readonly score: number;
  readonly summary: {
    readonly errorCount: number;
    readonly warningCount: number;
    readonly l007Count: number;
    readonly totalTracks: number;
    readonly totalVias: number;
    readonly totalTrackLengthMil: number;
    readonly detourNetCount: number;
    readonly excessViaNetCount: number;
    readonly microStubCount: number;
    readonly ninetyDegCornerCount: number;
    readonly collinearMergeablePairs: number;
  };
  readonly schematicL007: readonly {
    readonly file?: string | undefined;
    readonly message: string;
    readonly objects: readonly string[];
  }[];
  readonly worstRoutedNets: readonly NetRoutingAudit[];
  readonly topTargets: readonly QualityAuditTarget[];
}

const GROUND_NET_RE = /^(?:A|D|P|E)?GND$|^VSS$|(^|_)GND(_|$)/i;

function isGroundNet(net: string): boolean {
  return GROUND_NET_RE.test(net.trim());
}

/** 计算一组二维焊盘点的曼哈顿最小生成树（MST）总长作为走线长度理论下界。 */
function manhattanMstLength(points: readonly { readonly x: number; readonly y: number }[]): number {
  const n = points.length;
  if (n <= 1) return 0;
  const inTree = new Uint8Array(n);
  const best = new Float64Array(n).fill(Number.POSITIVE_INFINITY);
  best[0] = 0;
  let total = 0;
  for (let step = 0; step < n; step += 1) {
    let u = -1;
    let minD = Number.POSITIVE_INFINITY;
    for (let i = 0; i < n; i += 1) {
      if (!inTree[i] && best[i]! < minD) {
        minD = best[i]!;
        u = i;
      }
    }
    if (u < 0) break;
    inTree[u] = 1;
    total += minD;
    const pu = points[u]!;
    for (let v = 0; v < n; v += 1) {
      if (inTree[v]) continue;
      const pv = points[v]!;
      const d = Math.abs(pu.x - pv.x) + Math.abs(pu.y - pv.y);
      if (d < best[v]!) best[v] = d;
    }
  }
  return total;
}

function trackLength(t: Eprj3PcbTrackGeometry): number {
  return Math.hypot(t.end.x - t.start.x, t.end.y - t.start.y);
}

function pointKey(x: number, y: number): string {
  return `${Math.round(x * 10)},${Math.round(y * 10)}`;
}

function analyzePcbNets(pcb: Eprj3PcbGeometry): readonly NetRoutingAudit[] {
  const padsByNet = new Map<string, Array<{ readonly x: number; readonly y: number }>>();
  const padKeySetByNet = new Map<string, Set<string>>();
  for (const comp of pcb.components) {
    for (const pad of comp.pads) {
      const net = pad.netName?.trim();
      if (!net) continue;
      const list = padsByNet.get(net) ?? [];
      list.push({ x: pad.pcbAt.x, y: pad.pcbAt.y });
      padsByNet.set(net, list);
      const ks = padKeySetByNet.get(net) ?? new Set<string>();
      ks.add(pointKey(pad.pcbAt.x, pad.pcbAt.y));
      padKeySetByNet.set(net, ks);
    }
  }

  const tracksByNet = new Map<string, Eprj3PcbTrackGeometry[]>();
  for (const t of pcb.tracks) {
    const net = t.netName?.trim();
    if (!net) continue;
    const list = tracksByNet.get(net) ?? [];
    list.push(t);
    tracksByNet.set(net, list);
  }

  const viasByNet = new Map<string, number>();
  for (const v of pcb.vias) {
    const net = v.netName?.trim();
    if (!net) continue;
    viasByNet.set(net, (viasByNet.get(net) ?? 0) + 1);
  }

  const audits: NetRoutingAudit[] = [];
  for (const [net, tracks] of tracksByNet) {
    const pads = padsByNet.get(net) ?? [];
    const padKeys = padKeySetByNet.get(net) ?? new Set<string>();
    const viaCount = viasByNet.get(net) ?? 0;
    const actualLength = tracks.reduce((acc, t) => acc + trackLength(t), 0);
    const mst = manhattanMstLength(pads);
    const detourRatio = mst >= 60 ? roundCoord(actualLength / mst, 2) : 1;

    let microStubCount = 0;
    const endpointMap = new Map<string, Eprj3PcbTrackGeometry[]>();
    for (const t of tracks) {
      const len = trackLength(t);
      const sk = pointKey(t.start.x, t.start.y);
      const ek = pointKey(t.end.x, t.end.y);
      if (len < 12 && !padKeys.has(sk) && !padKeys.has(ek)) {
        microStubCount += 1;
      }
      const sList = endpointMap.get(`${t.layerId}|${sk}`) ?? [];
      sList.push(t);
      endpointMap.set(`${t.layerId}|${sk}`, sList);
      const eList = endpointMap.get(`${t.layerId}|${ek}`) ?? [];
      eList.push(t);
      endpointMap.set(`${t.layerId}|${ek}`, eList);
    }

    const viaKeySetByNet = new Map<string, Set<string>>();
    for (const v of pcb.vias) {
      const net = v.netName?.trim();
      if (!net) continue;
      const ks = viaKeySetByNet.get(net) ?? new Set<string>();
      ks.add(pointKey(v.center.x, v.center.y));
      viaKeySetByNet.set(net, ks);
    }

    let ninetyDegCorners = 0;
    let collinearMergeablePairs = 0;
    const viaKeys = viaKeySetByNet.get(net) ?? new Set<string>();
    for (const [key, segs] of endpointMap) {
      if (segs.length !== 2) continue;
      const [a, b] = [segs[0]!, segs[1]!];
      const [layerStr, ptStr] = key.split("|");
      void layerStr;
      // 与 pcb-optimize.ts 保持口径一致：焊盘中心与过孔中心作为锚点不计入可合并共线碎段
      const isAnchor = ptStr !== undefined && (padKeys.has(ptStr) || viaKeys.has(ptStr));
      const skA = pointKey(a.start.x, a.start.y);
      const vxA = skA === ptStr ? a.end.x - a.start.x : a.start.x - a.end.x;
      const vyA = skA === ptStr ? a.end.y - a.start.y : a.start.y - a.end.y;
      const skB = pointKey(b.start.x, b.start.y);
      const vxB = skB === ptStr ? b.end.x - b.start.x : b.start.x - b.end.x;
      const vyB = skB === ptStr ? b.end.y - b.start.y : b.start.y - b.end.y;
      const la = Math.hypot(vxA, vyA);
      const lb = Math.hypot(vxB, vyB);
      if (la < 1e-3 || lb < 1e-3) continue;
      const cos = (vxA * vxB + vyA * vyB) / (la * lb);
      // 两段相反方向共线（cos ≈ -1）且同线宽且非焊盘/过孔锚点 -> 可直接合并为单段走线
      if (!isAnchor && cos < -0.998 && Math.abs(a.width - b.width) <= 0.1) {
        collinearMergeablePairs += 1;
      } else if (Math.abs(cos) < 0.08 && Math.min(la, lb) >= 15) {
        ninetyDegCorners += 1;
      }
    }

    const ground = isGroundNet(net);
    const excessVia = !ground && ((pads.length <= 2 && viaCount >= 2) || viaCount >= Math.max(4, pads.length + 1));

    audits.push({
      net,
      isGround: ground,
      padCount: pads.length,
      trackCount: tracks.length,
      viaCount,
      actualLengthMil: roundCoord(actualLength, 1),
      manhattanLowerBoundMil: roundCoord(mst, 1),
      detourRatio,
      microStubCount,
      ninetyDegCorners,
      collinearMergeablePairs,
      excessVia
    });
  }

  return audits.sort((a, b) => {
    const scoreA = (a.isGround ? 0 : 10) + (a.excessVia ? 8 : 0) + (a.detourRatio > 1.8 ? (a.detourRatio - 1) * 5 : 0) + a.viaCount * 0.5;
    const scoreB = (b.isGround ? 0 : 10) + (b.excessVia ? 8 : 0) + (b.detourRatio > 1.8 ? (b.detourRatio - 1) * 5 : 0) + b.viaCount * 0.5;
    return scoreB - scoreA || b.actualLengthMil - a.actualLengthMil;
  });
}

export function runQualityAudit(
  geometry: Eprj3GeometryReport,
  verifyReport: EdaVerifyReport
): EdaQualityAuditReport {
  const l007Findings = verifyReport.findings.filter((f) => f.code === "L007");
  const pcb = geometry.pcbs[0];
  const netAudits = pcb ? analyzePcbNets(pcb) : [];

  const totalTracks = pcb?.tracks.length ?? 0;
  const totalVias = pcb?.vias.length ?? 0;
  const totalTrackLengthMil = roundCoord(
    (pcb?.tracks ?? []).reduce((acc, t) => acc + trackLength(t), 0),
    1
  );
  const detourNets = netAudits.filter((n) => !n.isGround && n.detourRatio >= 1.85 && n.actualLengthMil >= 200);
  const excessViaNets = netAudits.filter((n) => n.excessVia);
  const microStubCount = netAudits.reduce((acc, n) => acc + n.microStubCount, 0);
  const ninetyDegCornerCount = netAudits.reduce((acc, n) => acc + n.ninetyDegCorners, 0);
  const collinearMergeablePairs = netAudits.reduce((acc, n) => acc + n.collinearMergeablePairs, 0);

  let score = 100;
  score -= verifyReport.errorCount * 20;
  score -= l007Findings.length * 4;
  score -= detourNets.length * 5;
  score -= excessViaNets.length * 4;
  score -= Math.min(12, Math.floor(microStubCount / 3) * 2);
  score -= Math.min(10, Math.floor(ninetyDegCornerCount / 4) * 2);
  score = Math.max(0, Math.min(100, Math.round(score)));

  const topTargets: QualityAuditTarget[] = [];
  if (l007Findings.length > 0) {
    const refs = [...new Set(l007Findings.flatMap((f) => f.objects ?? []))].slice(0, 8);
    topTargets.push({
      kind: "sch_polish",
      targets: refs,
      reason: `原理图存在 ${l007Findings.length} 处 L007 文字压线/压件警告（${refs.join("、")}），可原地无损平移文字消除，不影响已布线 PCB`,
      suggestedTool: "eda_sch_polish"
    });
  }
  if (collinearMergeablePairs >= 2 || microStubCount >= 2) {
    topTargets.push({
      kind: "pcb_polish_tracks",
      targets: ["ALL"],
      reason: `PCB 存在 ${collinearMergeablePairs} 处共线碎段与 ${microStubCount} 处微短段，可执行无损几何平滑与多余过孔消除`,
      suggestedTool: "eda_pcb_optimize(action='polish_tracks')"
    });
  }
  const rerouteCandidates = [
    ...new Set([...detourNets.map((n) => n.net), ...excessViaNets.map((n) => n.net)])
  ].slice(0, 3);
  if (rerouteCandidates.length > 0) {
    topTargets.push({
      kind: "pcb_reroute_nets",
      targets: rerouteCandidates,
      reason: `网络 ${rerouteCandidates.join("、")} 存在绕行比偏高或过孔偏多，可局部拆线重布优化（自动守卫 0 DRC 与无回归回滚）`,
      suggestedTool: `eda_pcb_optimize(action='reroute_nets', nets=${JSON.stringify(rerouteCandidates)})`
    });
  }

  return {
    projectName: geometry.projectName,
    projectDir: geometry.projectDir,
    score,
    summary: {
      errorCount: verifyReport.errorCount,
      warningCount: verifyReport.warningCount,
      l007Count: l007Findings.length,
      totalTracks,
      totalVias,
      totalTrackLengthMil,
      detourNetCount: detourNets.length,
      excessViaNetCount: excessViaNets.length,
      microStubCount,
      ninetyDegCornerCount,
      collinearMergeablePairs
    },
    schematicL007: l007Findings.slice(0, 10).map((f) => ({
      ...(f.location?.file ? { file: f.location.file } : {}),
      message: f.message,
      objects: f.objects ?? []
    })),
    worstRoutedNets: netAudits.slice(0, 8),
    topTargets
  };
}
