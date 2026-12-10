import type { Eprj3PcbGeometry, Eprj3PcbViaGeometry } from "../contracts/eda.ts";
import type { RoutedTrackSegment, RoutedVia } from "./auto-route.ts";
import { pointToAabbDist, segmentToAabbDist } from "../verify/local-drc.ts";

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
  return slots?.find(({ bbox }) =>
    segmentToAabbDist(track.startX, track.startY, track.endX, track.endY, bbox) < clearance + track.widthMil / 2
  );
}

export function viaSlotConflict(via: RoutedVia, slots: Eprj3PcbGeometry["slots"], clearance = SLOT_CLEARANCE_MIL) {
  return slots?.find(({ bbox }) => pointToAabbDist(via.xMil, via.yMil, bbox) < clearance + via.diameterMil / 2);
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
