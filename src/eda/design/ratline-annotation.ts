/**
 * LinEDA - 飞线端点标注
 *
 * 飞线仅描述连接需求，不能将端点连线直接当作无障碍铜线。
 */

import type { Eprj3PcbGeometry } from "../contracts/eda.ts";

/** 端点与焊盘中心、过孔中心或走线端点的最大匹配距离（mil）。 */
const ENDPOINT_MATCH_MIL = 1.5;

export interface RatlineEndpointAnnotation {
  readonly kind: "pad" | "via" | "track" | "unknown";
  /** 如 R1.1、过孔(1230,1130)、走线端点 L2。 */
  readonly label: string;
  /** 该端点可连接的铜层。 */
  readonly layerIds: readonly number[];
}

export interface AnnotatedRatline {
  readonly net: string;
  readonly start: { readonly x: number; readonly y: number };
  readonly end: { readonly x: number; readonly y: number };
  readonly from: RatlineEndpointAnnotation;
  readonly to: RatlineEndpointAnnotation;
  readonly action: "route" | "check_layers" | "inspect";
  /** 需要调用方注意的情况。 */
  readonly note?: string | undefined;
}

type Point = { readonly x: number; readonly y: number };

function near(a: Point, b: Point): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) <= ENDPOINT_MATCH_MIL;
}

function annotateEndpoint(
  point: Point,
  net: string,
  board: Eprj3PcbGeometry,
  requireNet: boolean
): RatlineEndpointAnnotation {
  for (const component of board.components) {
    for (const pad of component.pads) {
      if ((requireNet || pad.netName !== undefined) && pad.netName !== net) continue;
      if (!near(point, pad.pcbAt)) continue;
      const throughHole = Boolean(pad.holeDiameter) || pad.layerId === 11 || pad.layerId === 12;
      return {
        kind: "pad",
        label: `${component.designator}.${pad.number}`,
        layerIds: throughHole ? [1, 2] : [pad.layerId]
      };
    }
  }
  const via = board.vias.find(
    (candidate) => candidate.netName === net && near(point, candidate.center)
  );
  if (via) {
    return { kind: "via", label: `过孔(${via.center.x},${via.center.y})`, layerIds: [1, 2] };
  }
  const track = board.tracks.find(
    (candidate) =>
      candidate.netName === net && (near(point, candidate.start) || near(point, candidate.end))
  );
  if (track) {
    return { kind: "track", label: `走线端点 L${track.layerId}`, layerIds: [track.layerId] };
  }
  return { kind: "unknown", label: `未匹配(${point.x},${point.y})`, layerIds: [] };
}

export function annotateRatlines(
  items: readonly Readonly<Record<string, unknown>>[],
  board: Eprj3PcbGeometry | undefined,
  requireNet = false
): readonly AnnotatedRatline[] {
  if (!board) return [];
  const out: AnnotatedRatline[] = [];
  for (const item of items) {
    const net = item["net"] ?? item["netName"];
    const rawStart = item["start"];
    const rawEnd = item["end"];
    if (
      typeof net !== "string" || !net ||
      typeof rawStart !== "object" || rawStart === null ||
      typeof rawEnd !== "object" || rawEnd === null
    ) {
      continue;
    }
    const start = rawStart as { readonly x?: unknown; readonly y?: unknown };
    const end = rawEnd as { readonly x?: unknown; readonly y?: unknown };
    if (
      typeof start.x !== "number" || typeof start.y !== "number" ||
      typeof end.x !== "number" || typeof end.y !== "number"
    ) {
      continue;
    }
    const from = annotateEndpoint(start as Point, net, board, requireNet);
    const to = annotateEndpoint(end as Point, net, board, requireNet);
    const startEnd = { x: start.x, y: start.y };
    const endEnd = { x: end.x, y: end.y };
    const shared = from.layerIds.filter((layer) => to.layerIds.includes(layer));
    const unknown = !from.layerIds.length || !to.layerIds.length;
    out.push({
      net, start: startEnd, end: endEnd, from, to,
      action: unknown ? "inspect" : shared.length ? "route" : "check_layers",
      ...(unknown ? { note: "未能匹配端点，先核对工程版本和网络几何，不要猜测过孔位置。" }
        : !shared.length ? { note: "两端没有共同铜层，需检查换层路径和过孔间距。" } : {})
    });
  }
  return out;
}
