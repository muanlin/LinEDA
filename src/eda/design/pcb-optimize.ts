/**
 * LinEDA - PCB 走线无损美化与局部拆线重布精修引擎 (pcb-optimize)
 *
 * - `planPolishTracks`：对现有走线执行共线碎段合并与冗余过孔桥消除（离线 DRC 守卫，零新增违规）。
 * - `planRerouteNets`：仅拆除指定 1–4 条高绕行/多过孔网络，保留其余全部铜线作为障碍，
 *   调用规则驱动 A* 局部重布；仅在 100% 布通、0 新增 DRC 错误且过孔数或总长严格改善时才输出提交事务。
 */

import type {
  EdaPcbTransactionOp,
  Eprj3PcbGeometry,
  Eprj3PcbTrackGeometry,
  Eprj3PcbViaGeometry
} from "../contracts/eda.ts";
import { pcbPoint, roundCoord } from "../eprj3/units.ts";
import { getPcbCopperPadGroups, runLocalDrcGate } from "../verify/local-drc.ts";
import { autoRoutePcbGeometry, type AutoRoutePcbOptions } from "./auto-route.ts";
import { projectCopper, prepareRouteTracks } from "./route-readback.ts";

export interface PcbOptimizeMetrics {
  readonly trackCount: number;
  readonly viaCount: number;
  readonly totalLengthMil: number;
  readonly drcErrors: number;
}

export interface PcbOptimizePlan {
  readonly action: "polish_tracks" | "reroute_nets";
  readonly improved: boolean;
  readonly targetNets?: readonly string[] | undefined;
  readonly before: PcbOptimizeMetrics;
  readonly after: PcbOptimizeMetrics;
  readonly operations: readonly EdaPcbTransactionOp[];
  readonly summary: string;
}

function segLen(t: Pick<Eprj3PcbTrackGeometry, "start" | "end">): number {
  return Math.hypot(t.end.x - t.start.x, t.end.y - t.start.y);
}

function ptKey(x: number, y: number): string {
  return `${Math.round(x * 10)},${Math.round(y * 10)}`;
}

function countDrcErrors(pcb: Eprj3PcbGeometry, clearanceMil?: number): number {
  const findings = runLocalDrcGate(
    { projectName: pcb.pcbName, projectDir: "", sheets: [], pcbs: [pcb] },
    {
      checkRouted: false,
      ...(clearanceMil !== undefined ? { minClearanceMil: clearanceMil } : {})
    }
  );
  return findings.filter((f) => f.severity === "error").length;
}

function canRewrite(pcb: Eprj3PcbGeometry, nets: ReadonlySet<string>): boolean {
  return !pcb.tracks.some((t) => t.netName && nets.has(t.netName) && (t.locked || (t.layerId !== 1 && t.layerId !== 2))) &&
    !pcb.vias.some((v) => v.netName && nets.has(v.netName) && v.locked);
}

/** 对实际将要提交的拆线、重建和交点分段结果复核，已有的任一焊盘连通组都不能被拆散。 */
function preservesConnections(board: Eprj3PcbGeometry, operations: readonly EdaPcbTransactionOp[], clearanceMil?: number): boolean {
  const projected = projectCopper(board, operations);
  const after = getPcbCopperPadGroups(projected);
  const mapped = new Map<object, object>();
  for (const [pad, group] of getPcbCopperPadGroups(board)) {
    const next = after.get(pad);
    if (!next || (mapped.has(group) && mapped.get(group) !== next)) return false;
    mapped.set(group, next);
  }
  return countDrcErrors(projected, clearanceMil) <= countDrcErrors(board, clearanceMil);
}

function toTransactionOps(
  tracks: readonly Eprj3PcbTrackGeometry[],
  vias: readonly Eprj3PcbViaGeometry[],
  board: Eprj3PcbGeometry,
  scopeSet: ReadonlySet<string>
): readonly EdaPcbTransactionOp[] {
  const scopedVias = vias.filter((v) => v.netName && scopeSet.has(v.netName));
  const scopedRawTracks = tracks
    .filter((t) => t.netName && scopeSet.has(t.netName))
    .map((t) => ({
      net: t.netName!,
      layerId: (t.layerId === 2 ? 2 : 1) as 1 | 2,
      startX: roundCoord(t.start.x, 2),
      startY: roundCoord(t.start.y, 2),
      endX: roundCoord(t.end.x, 2),
      endY: roundCoord(t.end.y, 2),
      widthMil: roundCoord(t.width, 2)
    }));
  const viaInputs = scopedVias.map((v) => ({
    net: v.netName!,
    xMil: roundCoord(v.center.x, 2),
    yMil: roundCoord(v.center.y, 2),
    holeMil: roundCoord(v.holeDiameter, 2),
    diameterMil: roundCoord(v.viaDiameter, 2)
  }));
  // 嘉立创EDA 连通性引擎要求：先放过孔、再写入按过孔与正交交点拆分后的走线，避免客户端报 No Connection / Track
  const ops: EdaPcbTransactionOp[] = [{ op: "delete_net_routing", nets: [...scopeSet] }];
  const splitTracks = prepareRouteTracks(projectCopper(board, ops), scopedRawTracks, viaInputs);
  for (const v of viaInputs) {
    ops.push({
      op: "add_via",
      net: v.net,
      xMil: v.xMil,
      yMil: v.yMil,
      holeMil: v.holeMil,
      diameterMil: v.diameterMil
    });
  }
  for (const t of splitTracks) {
    ops.push({
      op: "add_track",
      net: t.net,
      layerId: t.layerId,
      startX: t.startX,
      startY: t.startY,
      endX: t.endX,
      endY: t.endY,
      widthMil: t.widthMil
    });
  }
  return ops;
}

function mergeCollinearTracks(pcb: Eprj3PcbGeometry): Eprj3PcbTrackGeometry[] {
  // 焊盘中心与过孔中心作为锚点不跨过合并，避免破坏 T 型接点与焊盘中心锚定
  const anchorKeys = new Set<string>();
  for (const c of pcb.components) {
    for (const p of c.pads) anchorKeys.add(ptKey(p.pcbAt.x, p.pcbAt.y));
  }
  for (const v of pcb.vias) {
    anchorKeys.add(ptKey(v.center.x, v.center.y));
  }

  let current = [...pcb.tracks];
  let mergedAny = true;
  let guard = 0;
  while (mergedAny && guard < 12) {
    mergedAny = false;
    guard += 1;
    const byKey = new Map<string, number[]>();
    for (let i = 0; i < current.length; i += 1) {
      const t = current[i]!;
      const sk = `${t.netName ?? ""}|${t.layerId}|${ptKey(t.start.x, t.start.y)}`;
      const ek = `${t.netName ?? ""}|${t.layerId}|${ptKey(t.end.x, t.end.y)}`;
      const sList = byKey.get(sk) ?? [];
      sList.push(i);
      byKey.set(sk, sList);
      const eList = byKey.get(ek) ?? [];
      eList.push(i);
      byKey.set(ek, eList);
    }

    const removed = new Set<number>();
    const added: Eprj3PcbTrackGeometry[] = [];
    for (const [fullKey, idxs] of byKey) {
      if (idxs.length !== 2) continue;
      const [iA, iB] = [idxs[0]!, idxs[1]!];
      if (iA === iB || removed.has(iA) || removed.has(iB)) continue;
      const parts = fullKey.split("|");
      const jointKey = parts[2] ?? "";
      if (anchorKeys.has(jointKey)) continue;
      const a = current[iA]!;
      const b = current[iB]!;
      if (!a.netName || a.netName !== b.netName || a.locked || b.locked) continue;
      if (Math.abs(a.width - b.width) > 0.1) continue;
      const aStartsAtJoint = ptKey(a.start.x, a.start.y) === jointKey;
      const bStartsAtJoint = ptKey(b.start.x, b.start.y) === jointKey;
      const pA = aStartsAtJoint ? a.end : a.start;
      const pB = bStartsAtJoint ? b.end : b.start;
      const jPt = aStartsAtJoint ? a.start : a.end;
      const vxA = pA.x - jPt.x;
      const vyA = pA.y - jPt.y;
      const vxB = pB.x - jPt.x;
      const vyB = pB.y - jPt.y;
      const la = Math.hypot(vxA, vyA);
      const lb = Math.hypot(vxB, vyB);
      if (la < 1e-3 || lb < 1e-3) continue;
      const cos = (vxA * vxB + vyA * vyB) / (la * lb);
      if (cos < -0.998) {
        removed.add(iA);
        removed.add(iB);
        added.push({
          ...a,
          start: pcbPoint(pA.x, pA.y),
          end: pcbPoint(pB.x, pB.y)
        });
        mergedAny = true;
      }
    }
    if (mergedAny) {
      current = [...current.filter((_, idx) => !removed.has(idx)), ...added];
    }
  }
  return current;
}

/** 尝试消除无障碍的“穿层过孔桥”（v1 --[L2 单段桥]--> v2，若 L1 直连无新增 DRC 则删 2 过孔并拉直）。 */
function eliminateRedundantViaBridges(
  pcb: Eprj3PcbGeometry,
  tracks: Eprj3PcbTrackGeometry[],
  vias: Eprj3PcbViaGeometry[],
  baselineDrcErrors: number,
  clearanceMil?: number
): { readonly tracks: Eprj3PcbTrackGeometry[]; readonly vias: Eprj3PcbViaGeometry[]; readonly removedVias: number } {
  const padKeys = new Set<string>();
  for (const c of pcb.components) {
    for (const p of c.pads) padKeys.add(ptKey(p.pcbAt.x, p.pcbAt.y));
  }
  let curTracks = [...tracks];
  let curVias = [...vias];
  let removedVias = 0;

  for (let vi = 0; vi < curTracks.length; vi += 1) {
    const bridge = curTracks[vi]!;
    if (!bridge.netName || segLen(bridge) > 450) continue;
    const sk = ptKey(bridge.start.x, bridge.start.y);
    const ek = ptKey(bridge.end.x, bridge.end.y);
    if (padKeys.has(sk) || padKeys.has(ek)) continue;

    const v1Idx = curVias.findIndex((v) => v.netName === bridge.netName && ptKey(v.center.x, v.center.y) === sk);
    const v2Idx = curVias.findIndex((v) => v.netName === bridge.netName && ptKey(v.center.x, v.center.y) === ek);
    if (v1Idx < 0 || v2Idx < 0 || v1Idx === v2Idx) continue;

    // 两个过孔在桥所在层只能连接这一条桥线段
    const sameLayerTouch1 = curTracks.filter(
      (t) => t.layerId === bridge.layerId && (ptKey(t.start.x, t.start.y) === sk || ptKey(t.end.x, t.end.y) === sk)
    ).length;
    const sameLayerTouch2 = curTracks.filter(
      (t) => t.layerId === bridge.layerId && (ptKey(t.start.x, t.start.y) === ek || ptKey(t.end.x, t.end.y) === ek)
    ).length;
    if (sameLayerTouch1 !== 1 || sameLayerTouch2 !== 1) continue;

    const otherLayer = bridge.layerId === 1 ? 2 : 1;
    const otherTouch1 = curTracks.some(
      (t) => t.layerId === otherLayer && (ptKey(t.start.x, t.start.y) === sk || ptKey(t.end.x, t.end.y) === sk)
    );
    const otherTouch2 = curTracks.some(
      (t) => t.layerId === otherLayer && (ptKey(t.start.x, t.start.y) === ek || ptKey(t.end.x, t.end.y) === ek)
    );
    if (!otherTouch1 || !otherTouch2) continue;

    const candTracks = curTracks.map((t, idx) => (idx === vi ? { ...t, layerId: otherLayer } : t));
    const candVias = curVias.filter((_, idx) => idx !== v1Idx && idx !== v2Idx);
    const candPcb: Eprj3PcbGeometry = { ...pcb, tracks: candTracks, vias: candVias };
    if (countDrcErrors(candPcb, clearanceMil) <= baselineDrcErrors) {
      curTracks = candTracks;
      curVias = candVias;
      removedVias += 2;
    }
  }
  return { tracks: curTracks, vias: curVias, removedVias };
}

export function planPolishTracks(
  pcb: Eprj3PcbGeometry,
  options?: { readonly clearanceMil?: number | undefined }
): PcbOptimizePlan {
  const beforeDrc = countDrcErrors(pcb, options?.clearanceMil);
  const beforeLen = roundCoord(pcb.tracks.reduce((acc, t) => acc + segLen(t), 0), 1);
  const before: PcbOptimizeMetrics = {
    trackCount: pcb.tracks.length,
    viaCount: pcb.vias.length,
    totalLengthMil: beforeLen,
    drcErrors: beforeDrc
  };

  const mergedTracks = mergeCollinearTracks(pcb);
  const afterBridge = eliminateRedundantViaBridges(pcb, mergedTracks, [...pcb.vias], beforeDrc, options?.clearanceMil);
  const finalTracks = mergeCollinearTracks({ ...pcb, tracks: afterBridge.tracks, vias: afterBridge.vias });
  const finalVias = afterBridge.vias;
  const candPcb: Eprj3PcbGeometry = { ...pcb, tracks: finalTracks, vias: finalVias };
  const afterDrc = countDrcErrors(candPcb, options?.clearanceMil);
  const afterLen = roundCoord(finalTracks.reduce((acc, t) => acc + segLen(t), 0), 1);
  const after: PcbOptimizeMetrics = {
    trackCount: finalTracks.length,
    viaCount: finalVias.length,
    totalLengthMil: afterLen,
    drcErrors: afterDrc
  };

  const retained = new Set([...finalTracks, ...finalVias]);
  const changed = new Set([...pcb.tracks, ...pcb.vias].flatMap((item) =>
    item.netName && !retained.has(item) ? [item.netName] : []));
  const operations = changed.size && canRewrite(pcb, changed) ? toTransactionOps(finalTracks, finalVias, pcb, changed) : [];
  const improved = operations.length > 0 &&
    afterDrc <= beforeDrc &&
    (after.viaCount < before.viaCount || after.trackCount < before.trackCount || after.totalLengthMil < before.totalLengthMil - 5) &&
    preservesConnections(pcb, operations, options?.clearanceMil);

  return {
    action: "polish_tracks",
    improved,
    before,
    after,
    operations: improved ? operations : [],
    summary: improved
      ? `走线几何精修可消除 ${before.trackCount - after.trackCount} 段共线碎段与 ${before.viaCount - after.viaCount} 个冗余过孔（DRC 保持 ${afterDrc} 错误）。`
      : "没有可安全提交的改善方案，保持原状。"
  };
}

export function planRerouteNets(
  pcb: Eprj3PcbGeometry,
  targetNets: readonly string[],
  options?: AutoRoutePcbOptions
): PcbOptimizePlan {
  const targets = [...new Set(targetNets.map((n) => n.trim()).filter(Boolean))].slice(0, 4);
  const beforeDrc = countDrcErrors(pcb, options?.clearanceMil);
  const beforeLen = roundCoord(pcb.tracks.reduce((acc, t) => acc + segLen(t), 0), 1);
  const before: PcbOptimizeMetrics = {
    trackCount: pcb.tracks.length,
    viaCount: pcb.vias.length,
    totalLengthMil: beforeLen,
    drcErrors: beforeDrc
  };

  if (targets.length === 0) {
    return {
      action: "reroute_nets",
      improved: false,
      targetNets: [],
      before,
      after: before,
      operations: [],
      summary: "未指定目标网络，跳过局部重布。"
    };
  }

  const targetSet = new Set(targets);
  if (!canRewrite(pcb, targetSet)) {
    return { action: "reroute_nets", improved: false, targetNets: targets, before, after: before, operations: [],
      summary: "目标网络含锁定铜线、锁定过孔或内层走线，保留原状。" };
  }
  let workingPcb: Eprj3PcbGeometry = {
    ...pcb,
    tracks: pcb.tracks.filter((t) => !t.netName || !targetSet.has(t.netName)),
    vias: pcb.vias.filter((v) => !v.netName || !targetSet.has(v.netName))
  };

  const failedNets: string[] = [];
  for (const net of targets) {
    const routed = autoRoutePcbGeometry(workingPcb, { ...options, onlyNet: net });
    if (!routed.ok || routed.unroutedNets.includes(net) || !routed.tracks.length) {
      failedNets.push(net);
      break;
    }
    workingPcb = projectCopper(workingPcb, [
      ...routed.tracks.map((t) => ({ op: "add_track" as const, ...t })),
      ...routed.vias.map((v) => ({ op: "add_via" as const, ...v }))
    ]);
  }

  if (failedNets.length > 0) {
    return {
      action: "reroute_nets",
      improved: false,
      targetNets: targets,
      before,
      after: before,
      operations: [],
      summary: `局部重布网络 ${failedNets.join("、")} 未能 100% 布通，已触发无回归保护并保留原走线。`
    };
  }

  const polishedTracks = [
    ...workingPcb.tracks.filter((t) => !t.netName || !targetSet.has(t.netName)),
    ...mergeCollinearTracks({ ...workingPcb, tracks: workingPcb.tracks.filter((t) => t.netName && targetSet.has(t.netName)) })
  ];
  const finalPcb: Eprj3PcbGeometry = { ...workingPcb, tracks: polishedTracks };
  const afterDrc = countDrcErrors(finalPcb, options?.clearanceMil);
  const afterLen = roundCoord(finalPcb.tracks.reduce((acc, t) => acc + segLen(t), 0), 1);
  const after: PcbOptimizeMetrics = {
    trackCount: finalPcb.tracks.length,
    viaCount: finalPcb.vias.length,
    totalLengthMil: afterLen,
    drcErrors: afterDrc
  };

  // 使用综合布线代价（总长 + 180 mil/过孔），避免为拒绝微增过孔而放弃缩短数千 mil 跨板绕行的明显更优方案
  const routeCost = (m: PcbOptimizeMetrics): number => m.totalLengthMil + m.viaCount * 180;
  const operations = toTransactionOps(finalPcb.tracks, finalPcb.vias, pcb, targetSet);
  const improved =
    afterDrc <= beforeDrc &&
    (routeCost(after) < routeCost(before) * 0.96 ||
      (after.viaCount < before.viaCount && after.totalLengthMil <= before.totalLengthMil * 1.03)) &&
    preservesConnections(pcb, operations, options?.clearanceMil);

  return {
    action: "reroute_nets",
    improved,
    targetNets: targets,
    before,
    after,
    operations: improved ? operations : [],
    summary: improved
      ? `局部重布 ${targets.join("、")} 成功改善走线：过孔 ${before.viaCount} → ${after.viaCount}，总长 ${before.totalLengthMil} → ${after.totalLengthMil} mil（DRC ${afterDrc} 错误）。`
      : `局部重布 ${targets.join("、")} 未严格优于当前结果（过孔 ${before.viaCount}→${after.viaCount}，总长 ${before.totalLengthMil}→${after.totalLengthMil} mil，DRC ${afterDrc}），已保留原走线。`
  };
}
