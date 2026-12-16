import { asPcbMil, pcbPoint } from "../eprj3/units.ts";
import type { EdaPcbTransactionOp, Eprj3PcbGeometry, Eprj3PcbViaGeometry } from "../contracts/eda.ts";
import type { AutoRoutePcbResult, RoutedTrackSegment, RoutedVia } from "./auto-route.ts";
import { layersInteract, segmentToSlotDist } from "../shared/pcb-geometry.ts";
import { checkPcbCopperConnectivity } from "../verify/local-drc.ts";

/** 只恢复已核对批次的缺口。客户端可能改写转角，重画同一焊盘的整条路径会产生锐角和重叠。 */
export function recoverRouteGaps(board: Eprj3PcbGeometry, plan: AutoRoutePcbResult): AutoRoutePcbResult {
  const vias = plan.vias.filter((via) => !isRouteViaPresent(via, board.vias));
  let tracks = plan.tracks.flatMap((track) => uncoveredRouteSegments(track, board.tracks));
  const withVias = projectCopper(board, vias.map((via) => ({ op: "add_via", ...via })));
  const disconnected = (segments: readonly RoutedTrackSegment[]) => checkPcbCopperConnectivity(
    projectCopper(withVias, segments.map((track) => ({ op: "add_track", ...track })))
  );
  const remaining = disconnected(tracks);
  if (remaining.length) return { ...plan, ok: false, tracks: [], vias: [],
    unroutedNets: remaining.map((finding) => finding.objects?.[0] ?? "") };
  // 仅裁剪本次尚未写入的短缺段，保留原有铜线及散热过孔。大批次不做二次方试删。
  const prune = () => {
    if (tracks.length > 64) return;
    const length = (t: RoutedTrackSegment) => Math.hypot(t.endX - t.startX, t.endY - t.startY);
    for (const segment of [...tracks].sort((a, b) => length(a) - length(b))) {
      const rest = tracks.filter((item) => item !== segment);
      if (!disconnected(rest).length) tracks = rest;
    }
  };
  prune();
  const count = tracks.length;
  tracks = prepareRouteTracks(board, tracks, vias);
  if (tracks.length > count) prune();
  return { ...plan, tracks, vias };
}

/** 首次写入与补线都显式分出同层同网交点（含正交线与斜线），避免客户端在命令组内再次拆分长线。 */
export function prepareRouteTracks(
  board: Eprj3PcbGeometry, tracks: readonly RoutedTrackSegment[], vias: readonly RoutedVia[]
): RoutedTrackSegment[] {
  const INTERSECT_EPS_MIL = 0.05;
  const round2 = (v: number): number => Math.round(v * 100) / 100;
  const existing = board.tracks.map((t) => ({
    net: t.netName, layerId: t.layerId, startX: t.start.x, startY: t.start.y, endX: t.end.x, endY: t.end.y
  }));
  // 吸附同层同网 0.01~0.05 mil 微错位端点（如近共线焊盘取均值产生的 0.01 mil 裂隙），
  // 防止嘉立创EDA客户端在 save() 序列化时吞掉微错位交点处的走线。
  const snapped: RoutedTrackSegment[] = tracks.map((t) => ({ ...t }));
  const snapAgainst = (
    t: { net: string; layerId: 1 | 2; startX: number; startY: number; endX: number; endY: number; widthMil: number },
    refs: readonly { readonly net: string; readonly layerId: number; readonly startX: number; readonly startY: number; readonly endX: number; readonly endY: number }[],
    alignParallel: boolean
  ) => {
    const tHoriz = t.startY === t.endY;
    const tVert = t.startX === t.endX;
    for (const s of refs) {
      if (s === t || s.net !== t.net || s.layerId !== t.layerId) continue;
      const sHoriz = s.startY === s.endY;
      const sVert = s.startX === s.endX;
      if (tVert && sHoriz) {
        const sMinX = Math.min(s.startX, s.endX) - INTERSECT_EPS_MIL;
        const sMaxX = Math.max(s.startX, s.endX) + INTERSECT_EPS_MIL;
        if (t.startX >= sMinX && t.startX <= sMaxX) {
          if (Math.abs(t.startY - s.startY) > 0 && Math.abs(t.startY - s.startY) <= INTERSECT_EPS_MIL) {
            t.startY = s.startY;
          }
          if (Math.abs(t.endY - s.startY) > 0 && Math.abs(t.endY - s.startY) <= INTERSECT_EPS_MIL) {
            t.endY = s.startY;
          }
        }
      } else if (tHoriz && sVert) {
        const sMinY = Math.min(s.startY, s.endY) - INTERSECT_EPS_MIL;
        const sMaxY = Math.max(s.startY, s.endY) + INTERSECT_EPS_MIL;
        if (t.startY >= sMinY && t.startY <= sMaxY) {
          if (Math.abs(t.startX - s.startX) > 0 && Math.abs(t.startX - s.startX) <= INTERSECT_EPS_MIL) {
            t.startX = s.startX;
          }
          if (Math.abs(t.endX - s.startX) > 0 && Math.abs(t.endX - s.startX) <= INTERSECT_EPS_MIL) {
            t.endX = s.startX;
          }
        }
      } else if (alignParallel && tHoriz && sHoriz) {
        if (Math.abs(t.startY - s.startY) > 0 && Math.abs(t.startY - s.startY) <= INTERSECT_EPS_MIL &&
            (Math.abs(t.startX - s.startX) <= INTERSECT_EPS_MIL || Math.abs(t.startX - s.endX) <= INTERSECT_EPS_MIL ||
             Math.abs(t.endX - s.startX) <= INTERSECT_EPS_MIL || Math.abs(t.endX - s.endX) <= INTERSECT_EPS_MIL)) {
          t.startY = s.startY;
          t.endY = s.startY;
        }
      } else if (alignParallel && tVert && sVert) {
        if (Math.abs(t.startX - s.startX) > 0 && Math.abs(t.startX - s.startX) <= INTERSECT_EPS_MIL &&
            (Math.abs(t.startY - s.startY) <= INTERSECT_EPS_MIL || Math.abs(t.startY - s.endY) <= INTERSECT_EPS_MIL ||
             Math.abs(t.endY - s.startY) <= INTERSECT_EPS_MIL || Math.abs(t.endY - s.endY) <= INTERSECT_EPS_MIL)) {
          t.startX = s.startX;
          t.endX = s.startX;
        }
      } else if (!tHoriz && !tVert) {
        for (const [sx, sy] of [[s.startX, s.startY], [s.endX, s.endY]] as const) {
          if (Math.hypot(t.startX - sx, t.startY - sy) > 0 && Math.hypot(t.startX - sx, t.startY - sy) <= INTERSECT_EPS_MIL) {
            t.startX = sx;
            t.startY = sy;
          }
          if (Math.hypot(t.endX - sx, t.endY - sy) > 0 && Math.hypot(t.endX - sx, t.endY - sy) <= INTERSECT_EPS_MIL) {
            t.endX = sx;
            t.endY = sy;
          }
        }
      }
    }
  };
  const existingByNet = Map.groupBy(existing, (t) => t.net);
  const snappedByNet = Map.groupBy(snapped, (t) => t.net);
  for (const t of snapped) {
    // 优先吸附到已落盘走线，保证增量补线与磁盘端点 0.00 mil 精确重合
    snapAgainst(t, existingByNet.get(t.net) ?? [], true);
    snapAgainst(t, snappedByNet.get(t.net) ?? [], false);
  }
  const branches = Map.groupBy([...snapped, ...existing], (t) => t.net);
  const holes = Map.groupBy([...vias, ...board.vias.map((v) => ({
    net: v.netName, xMil: v.center.x, yMil: v.center.y
  }))], (v) => v.net);
  const padsByNet = Map.groupBy(
    board.components.flatMap((c) => c.pads.filter((p) => Boolean(p.netName))),
    (p) => p.netName!
  );
  const split = snapped.flatMap((t) => {
    const dx = t.endX - t.startX;
    const dy = t.endY - t.startY;
    const len = Math.hypot(dx, dy);
    if (len <= INTERSECT_EPS_MIL) return [];
    const horizontal = t.startY === t.endY;
    const vertical = t.startX === t.endX;
    const ux = dx / len;
    const uy = dy / len;
    const rawCuts: number[] = [];
    const addCut = (u: number) => {
      if (u * len > INTERSECT_EPS_MIL && (1 - u) * len > INTERSECT_EPS_MIL) rawCuts.push(u);
    };
    const cutByPoint = (px: number, py: number) => {
      const rx = px - t.startX;
      const ry = py - t.startY;
      const perp = Math.abs(rx * uy - ry * ux);
      if (perp <= INTERSECT_EPS_MIL) addCut((rx * ux + ry * uy) / len);
    };
    for (const s of branches.get(t.net) ?? []) {
      if (s === t || s.layerId !== t.layerId) continue;
      cutByPoint(s.startX, s.startY);
      cutByPoint(s.endX, s.endY);
      const sdx = s.endX - s.startX;
      const sdy = s.endY - s.startY;
      const sLen = Math.hypot(sdx, sdy);
      if (sLen <= INTERSECT_EPS_MIL) continue;
      const denom = dx * sdy - dy * sdx;
      if (Math.abs(denom) <= 1e-6) continue;
      const qx = s.startX - t.startX;
      const qy = s.startY - t.startY;
      const u = (qx * sdy - qy * sdx) / denom;
      const v = (qx * dy - qy * dx) / denom;
      const vEps = INTERSECT_EPS_MIL / sLen;
      if (v >= -vEps && v <= 1 + vEps) addCut(u);
    }
    for (const via of holes.get(t.net) ?? []) {
      cutByPoint(via.xMil, via.yMil);
    }
    for (const pad of padsByNet.get(t.net) ?? []) {
      if (!layersInteract(pad.layerId, t.layerId)) continue;
      cutByPoint(pad.pcbAt.x, pad.pcbAt.y);
    }
    if (!rawCuts.length) return [t];
    rawCuts.sort((a, b) => a - b);
    const params = [0];
    for (const u of rawCuts) {
      if ((u - params.at(-1)!) * len > INTERSECT_EPS_MIL) params.push(u);
    }
    if ((1 - params.at(-1)!) * len > INTERSECT_EPS_MIL) params.push(1);
    else params[params.length - 1] = 1;
    const pointAt = (u: number): readonly [number, number] => {
      if (u === 0) return [t.startX, t.startY];
      if (u === 1) return [t.endX, t.endY];
      return [
        vertical ? t.startX : round2(t.startX + dx * u),
        horizontal ? t.startY : round2(t.startY + dy * u)
      ];
    };
    const pieces: RoutedTrackSegment[] = [];
    for (let i = 1; i < params.length; i += 1) {
      const [sx, sy] = pointAt(params[i - 1]!);
      const [ex, ey] = pointAt(params[i]!);
      if (Math.hypot(ex - sx, ey - sy) > INTERSECT_EPS_MIL) {
        pieces.push({ ...t, startX: sx, startY: sy, endX: ex, endY: ey });
      }
    }
    return pieces;
  });
  // 从左下向右上扫描。在分叉点先接不同方向的支路，再续同向延伸线，避免客户端先拼回贯穿线。
  const ends = new Set<string>();
  const dirOf = (t: Omit<RouteSegment, "widthMil">): number => {
    if (t.startY === t.endY) return 0;
    if (t.startX === t.endX) return 90;
    const deg = Math.round((Math.atan2(t.endY - t.startY, t.endX - t.startX) * 180) / Math.PI);
    return ((deg % 180) + 180) % 180;
  };
  const key = (t: Omit<RouteSegment, "widthMil">, x: number, y: number) =>
    JSON.stringify([t.net, t.layerId, round2(x), round2(y), dirOf(t)]);
  for (const s of split) ends.add(key(s, Math.max(s.startX, s.endX), Math.max(s.startY, s.endY)));
  for (const s of existing) {
    ends.add(key(s, s.startX, s.startY));
    ends.add(key(s, s.endX, s.endY));
  }
  return split.map((t) => {
    const x = Math.min(t.startX, t.endX), y = Math.min(t.startY, t.endY);
    return { t, x, y, continuation: Number(ends.has(key(t, x, y))) };
  }).sort((a, b) => a.x - b.x || a.y - b.y || a.continuation - b.continuation).map(({ t }) => t);
}

/** 仅投影铜线和过孔操作，供试布与事务写入前检查共用。 */
export function projectCopper(board: Eprj3PcbGeometry, operations: readonly EdaPcbTransactionOp[]): Eprj3PcbGeometry {
  const tracks = [...board.tracks];
  const vias = [...board.vias];
  for (const [index, op] of operations.entries()) {
    const recordId = `operations[${index}]`;
    if (op.op === "clear_routing") {
      tracks.length = 0;
      vias.length = 0;
    } else if (op.op === "add_track") {
      tracks.push({ recordId, netName: op.net, layerId: op.layerId, width: asPcbMil(op.widthMil),
        start: pcbPoint(op.startX, op.startY), end: pcbPoint(op.endX, op.endY), locked: false });
    } else if (op.op === "add_via") {
      vias.push({ recordId, netName: op.net, center: pcbPoint(op.xMil, op.yMil),
        holeDiameter: asPcbMil(op.holeMil), viaDiameter: asPcbMil(op.diameterMil), locked: false });
    }
  }
  return { ...board, tracks, vias };
}

// 客户端和本地日志解析对坐标的舍入精度不同，允许亚 mil 误差。
export const POSITION_TOLERANCE_MIL = 0.1;
export const SLOT_CLEARANCE_MIL = 13;
type ReadbackTrack = {
  readonly netName: string;
  readonly layerId: number;
  readonly width: number;
  readonly start: { readonly x: number; readonly y: number };
  readonly end: { readonly x: number; readonly y: number };
};
type RouteSegment = Omit<RoutedTrackSegment, "layerId"> & { readonly layerId: number };

export function trackSlotConflict(
  track: Omit<RoutedTrackSegment, "layerId">,
  slots: Eprj3PcbGeometry["slots"],
  clearance = SLOT_CLEARANCE_MIL
) {
  return slots?.find((slot) =>
    segmentToSlotDist(track.startX, track.startY, track.endX, track.endY, slot) < clearance + track.widthMil / 2
  );
}

export function viaSlotConflict(via: RoutedVia, slots: Eprj3PcbGeometry["slots"], clearance = SLOT_CLEARANCE_MIL) {
  return slots?.find((slot) =>
    segmentToSlotDist(via.xMil, via.yMil, via.xMil, via.yMil, slot) < clearance + via.diameterMil / 2);
}

export function uncoveredRouteSegments<T extends RouteSegment>(
  request: T,
  tracks: readonly ReadbackTrack[]
): readonly T[] {
  const dx = request.endX - request.startX;
  const dy = request.endY - request.startY;
  const length = Math.hypot(dx, dy);
  if (length <= POSITION_TOLERANCE_MIL) return [];
  const ux = dx / length;
  const uy = dy / length;
  const intervals: [number, number][] = [];
  for (const track of tracks) {
    if (track.netName !== request.net || track.layerId !== request.layerId ||
        track.width + POSITION_TOLERANCE_MIL < request.widthMil) continue;
    const ax = track.start.x - request.startX;
    const ay = track.start.y - request.startY;
    const bx = track.end.x - request.startX;
    const by = track.end.y - request.startY;
    if (Math.max(Math.abs(ax * uy - ay * ux), Math.abs(bx * uy - by * ux)) > POSITION_TOLERANCE_MIL) continue;
    const a = ax * ux + ay * uy;
    const b = bx * ux + by * uy;
    const from = Math.max(0, Math.min(a, b));
    const to = Math.min(length, Math.max(a, b));
    if (from < to) intervals.push([from, to]);
  }
  intervals.sort(([left], [right]) => left - right);
  if (!intervals.length) return [request];
  const gaps: T[] = [];
  const addGap = (from: number, to: number) => gaps.push({
    ...request,
    startX: request.startX + ux * from,
    startY: request.startY + uy * from,
    endX: request.startX + ux * to,
    endY: request.startY + uy * to
  });
  let covered = 0;
  for (const [start, end] of intervals) {
    if (start > covered + POSITION_TOLERANCE_MIL) addGap(covered, start);
    covered = Math.max(covered, end);
  }
  if (covered < length - POSITION_TOLERANCE_MIL) addGap(covered, length);
  return gaps;
}

export function isRouteTrackCovered(request: RouteSegment, tracks: readonly ReadbackTrack[]): boolean {
  return uncoveredRouteSegments(request, tracks).length === 0;
}

export function isRouteViaPresent(via: RoutedVia, vias: readonly Eprj3PcbViaGeometry[]): boolean {
  return vias.some((candidate) =>
    candidate.netName === via.net &&
    Math.hypot(candidate.center.x - via.xMil, candidate.center.y - via.yMil) <= POSITION_TOLERANCE_MIL &&
    Math.abs(candidate.holeDiameter - via.holeMil) <= POSITION_TOLERANCE_MIL &&
    Math.abs(candidate.viaDiameter - via.diameterMil) <= POSITION_TOLERANCE_MIL
  );
}
