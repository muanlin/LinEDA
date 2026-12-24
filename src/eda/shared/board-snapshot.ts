import { isDeepStrictEqual } from "node:util";
import type { Eprj3PcbGeometry } from "../contracts/eda.ts";
import { normalizeAngleDeg } from "../eprj3/units.ts";

// 客户端另存时可能重排记录。保留重复项和路径内部顺序，不对坐标取整。
function ordered<T>(items: T[]): T[] {
  return items.sort((a, b) => {
    const x = JSON.stringify(a), y = JSON.stringify(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

export function layoutSnapshot(board: Eprj3PcbGeometry) {
  const outline = board.outline;
  return {
    outline: outline && { bbox: outline.bbox, cornerRadiusMil: outline.cornerRadiusMil,
      widthMil: outline.widthMil, heightMil: outline.heightMil, polygon: outline.polygon },
    slots: ordered((board.slots ?? []).map(({ bbox, circle }) => ({ bbox, circle }))),
    hasPours: board.hasPours === true,
    pours: ordered([...(board.pours ?? [])]),
    components: ordered(board.components.map(({ designator, origin, angle, layerId, pads, locked, footprintName, bbox }) => ({
      ref: designator, origin, angle: normalizeAngleDeg(angle), layerId, locked, footprintName, bbox,
      pads: ordered(pads.map(p => [p.number, p.netName, p.pcbAt.x, p.pcbAt.y, p.layerId,
        p.width, p.height, normalizeAngleDeg(p.padAngleDeg ?? 0), p.holeDiameter]))
    })))
  };
}

export function boardSnapshot(board: Eprj3PcbGeometry) {
  return {
    ...layoutSnapshot(board),
    tracks: ordered(board.tracks.map(t => {
      const reverse = t.start.x > t.end.x || (t.start.x === t.end.x && t.start.y > t.end.y);
      const a = reverse ? t.end : t.start, b = reverse ? t.start : t.end;
      return [t.netName, t.layerId, t.width, a.x, a.y, b.x, b.y, t.locked];
    })),
    vias: ordered(board.vias.map(v => [v.netName, v.center.x, v.center.y, v.holeDiameter, v.viaDiameter, v.locked]))
  };
}

export function boardRepairCatalog(board: Eprj3PcbGeometry) {
  return {
    tracks: board.tracks.map(t => ({
      id: t.recordId,
      net: t.netName,
      layerId: t.layerId,
      width: t.width,
      start: t.start,
      end: t.end,
      ...(t.locked ? { locked: true } : {})
    })),
    vias: board.vias.map(v => ({
      id: v.recordId,
      net: v.netName,
      center: v.center,
      hole: v.holeDiameter,
      diameter: v.viaDiameter,
      ...(v.locked ? { locked: true } : {})
    })),
    ...(board.topSilk?.length
      ? { topSilk: board.topSilk.map(s => ({ text: s.text, anchor: s.anchor, box: s.box })) }
      : {})
  };
}

export function changedBoardFields(before: Record<string, unknown>, after: Record<string, unknown>) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(key => key !== "repairCatalog" && !isDeepStrictEqual(before[key], after[key]));
}
