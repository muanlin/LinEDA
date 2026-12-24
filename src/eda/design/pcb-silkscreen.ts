import type { BoundingBox2D, DesignSpec } from "../contracts/eda.ts";
import { extractProjectGeometry } from "../eprj3/geometry.ts";
import type { LoadedEprj3Project } from "../eprj3/project-loader.ts";
import { padBounds, roundCoord } from "../eprj3/units.ts";
import { boardEdgeGap, plannedGroundNet } from "../shared/pcb-geometry.ts";
import { computeLocalFootprintBox, isConnectorComponent } from "./auto-place.ts";
import { autoRoutePcbGeometry } from "./auto-route.ts";

/** 仅在新建工程的顶层重排可见位号。位置使用板坐标，不能跟随封装一起倒转。 */
export function planPcbDesignators(project: LoadedEprj3Project, spec: DesignSpec) {
  const pcb = project.pcbs[0];
  const board = extractProjectGeometry(project).pcbs[0];
  const edge = board?.outline?.bbox;
  if (!pcb || !board || !edge) return [];
  // 缺失整个 Designator 属性时，只按唯一的同面落点恢复，避免猜错器件身份。
  const components = board.components.map((c) => {
    if (c.designator || c.isBottomLayer) return c;
    const matches = spec.pcb?.place.filter((p) => p.layer !== "bottom" &&
      Math.hypot(p.xMil - c.origin.x, p.yMil - c.origin.y) < 0.05);
    const ref = matches?.length === 1 ? matches[0]!.ref : undefined;
    if (!ref || board.components.some((other) => other.designator === ref) ||
        !spec.components.some((part) => part.ref === ref && isConnectorComponent(part))) return c;
    return { ...c, designator: ref };
  });
  const bodies = new Map<string, BoundingBox2D>();
  for (const c of components) {
    if (c.isBottomLayer) continue;
    const part = spec.components.find((p) => p.ref === c.designator);
    if (part?.footprintBBox || part?.customPads?.length) {
      const box = computeLocalFootprintBox(part, part.customPads ?? [], c.angle, c.layerId, false);
      const padBox: BoundingBox2D = {
        minX: c.origin.x + box.minX,
        maxX: c.origin.x + box.maxX,
        minY: c.origin.y + box.minY,
        maxY: c.origin.y + box.maxY
      };
      bodies.set(
        c.recordId,
        c.bbox
          ? {
              minX: Math.min(padBox.minX, c.bbox.minX),
              minY: Math.min(padBox.minY, c.bbox.minY),
              maxX: Math.max(padBox.maxX, c.bbox.maxX),
              maxY: Math.max(padBox.maxY, c.bbox.maxY)
            }
          : padBox
      );
    } else if (c.bbox) bodies.set(c.recordId, c.bbox);
  }
  const occupied: BoundingBox2D[] = [...bodies.values(), ...(board.slots ?? []).map((s) => s.bbox)];
  const padViaOccupied: BoundingBox2D[] = [];
  // 把全部顶层焊盘与过孔扩张框纳入避让区，杜绝丝印压焊盘/压过孔
  for (const c of board.components) {
    for (const pad of c.pads) {
      if (pad.layerId !== 1 && pad.layerId !== 11 && pad.layerId !== 12) continue;
      const bounds = padBounds(pad.pcbAt, pad.width, pad.height, c.angle + (pad.padAngleDeg ?? 0));
      const box = { minX: bounds.minX - 6, minY: bounds.minY - 6, maxX: bounds.maxX + 6, maxY: bounds.maxY + 6 };
      occupied.push(box);
      padViaOccupied.push(box);
    }
  }
  // 新建板的位号先于走线落盘。按导入后的实际封装试布，提前为过孔留白。
  const rules = spec.pcb?.autoPlace;
  const planned = typeof rules === "object" && rules.trialRoute && !board.tracks.length && !board.vias.length
    ? autoRoutePcbGeometry(board, {
        clearanceMil: rules.routeClearanceMil,
        netTrackWidthsMil: Object.fromEntries((rules.trackRules ?? []).flatMap((rule) =>
          rule.nets.map((net) => [net, { minMil: rule.minMil, defaultMil: rule.defaultMil }]))),
        gndPlanePourPlanned: !!plannedGroundNet(board)
      }).vias : [];
  for (const v of [...board.vias, ...planned]) {
    // 过孔外径 + 7 mil 丝印安全边距（高于 D018 判据，防止布线后位号丝印压在过孔上残缺）
    const r = ("viaDiameter" in v ? v.viaDiameter : v.diameterMil) / 2 + 7;
    const center = "center" in v ? v.center : { x: v.xMil, y: v.yMil };
    const box = {
      minX: center.x - r,
      minY: center.y - r,
      maxX: center.x + r,
      maxY: center.y + r
    };
    occupied.push(box);
    padViaOccupied.push(box);
  }
  const boxOverlapArea = (a: BoundingBox2D, b: BoundingBox2D): number => {
    const ox = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
    const oy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
    return ox > 0 && oy > 0 ? ox * oy : 0;
  };
  const edits = [];
  const attrs = pcb.mainDoc.activeList.filter((r) => r.type === "ATTR" && r.body["key"] === "Designator" &&
    r.body["layerId"] === 3 && r.body["valueVisible"] === true).map(({ id, body }) => ({ id, body }));
  const connectors = components.filter((c) => !c.isBottomLayer && spec.components.some((part) =>
    part.ref === c.designator && isConnectorComponent(part)));
  for (const c of connectors) {
    if (attrs.some((a) => a.body["parentId"] === c.recordId)) continue;
    const old = pcb.mainDoc.activeList.find((r) => r.type === "ATTR" && r.body["key"] === "Designator" &&
      r.body["parentId"] === c.recordId);
    if (old?.body["locked"]) continue;
    attrs.push({ id: old?.id ?? c.recordId + "_des", body: { ...old?.body, parentId: c.recordId,
      key: "Designator", value: c.designator, layerId: 3, valueVisible: true, mirror: false } });
  }
  // 长位号先占位。宽度按字符数保守估算；贴边器件优先放板内侧，支持 32/26/22 mil 字号阶梯避免保留掉出板边的默认位号。
  attrs.sort((a, b) => String(b.body["value"]).length - String(a.body["value"]).length);
  const edgeMargin = 15;
  const inside = (box: BoundingBox2D) => boardEdgeGap(box, edge, board.outline?.cornerRadiusMil) >= edgeMargin;
  for (const { id, body } of attrs) {
    const box = bodies.get(String(body["parentId"]));
    if (!box || body["locked"] || body["mirror"]) continue;
    const cx = (box.minX + box.maxX) / 2, cy = (box.minY + box.maxY) / 2;
    const nearLeft = box.minX - edge.minX < 90;
    const nearRight = edge.maxX - box.maxX < 90;
    let placed = false;
    search: for (const h of [32, 26, 22]) {
      for (const angle of [0, 90] as const) {
        const textLen = Math.ceil(String(body["value"]).length * h * 0.85);
        const w = angle === 0 ? textLen : h;
        const bh = angle === 0 ? h : textLen;
        for (const offset of [0, -20, 20, -40, 40, -65, 65, -85, 85]) {
          const candidates: readonly (readonly [number, number])[] = nearLeft
            ? [
                [box.maxX + 10, cy - bh / 2 + offset],
                [cx - w / 2 + offset, box.maxY + 10],
                [cx - w / 2 + offset, box.minY - bh - 10],
                [box.minX - w - 10, cy - bh / 2 + offset]
              ]
            : nearRight
              ? [
                  [box.minX - w - 10, cy - bh / 2 + offset],
                  [cx - w / 2 + offset, box.maxY + 10],
                  [cx - w / 2 + offset, box.minY - bh - 10],
                  [box.maxX + 10, cy - bh / 2 + offset]
                ]
              : [
                  [cx - w / 2 + offset, box.maxY + 9],
                  [cx - w / 2 + offset, box.minY - bh - 9],
                  [box.maxX + 9, cy - bh / 2 + offset],
                  [box.minX - w - 9, cy - bh / 2 + offset]
                ];
          for (const [x, y] of candidates) {
            if (!inside({ minX: x, minY: y, maxX: x + w, maxY: y + bh }) ||
                occupied.some((o) => x < o.maxX + 6 && x + w > o.minX - 6 && y < o.maxY + 6 && y + bh > o.minY - 6)) continue;
            occupied.push({ minX: x, minY: y, maxX: x + w, maxY: y + bh });
            edits.push({ type: "ATTR", id, body: { ...body, x: roundCoord(angle === 90 ? x + h : x, 2), y: roundCoord(y, 2),
              origin: "LEFT_BOTTOM", angle, fontSize: h } });
            placed = true;
            break search;
          }
        }
      }
    }
    // 局部拥挤时允许与本体框部分重叠，仍须避开焊盘和过孔。
    if (!placed) {
      const h = 22;
      let best: { x: number; y: number; angle: 0 | 90; w: number; bh: number; cost: number } | undefined;
      for (const angle of [0, 90] as const) {
        const textLen = Math.ceil(String(body["value"]).length * h * 0.85);
        const w = angle === 0 ? textLen : h;
        const bh = angle === 0 ? h : textLen;
        for (const offset of [0, -25, 25, -55, 55, -90, 90]) {
          const pts: readonly (readonly [number, number])[] = [
            [cx - w / 2 + offset, box.maxY + 8],
            [cx - w / 2 + offset, box.minY - bh - 8],
            [box.maxX + 8, cy - bh / 2 + offset],
            [box.minX - w - 8, cy - bh / 2 + offset]
          ];
          for (const [rawX, rawY] of pts) {
            const x = Math.max(edge.minX + edgeMargin, Math.min(edge.maxX - edgeMargin - w, rawX));
            const y = Math.max(edge.minY + edgeMargin, Math.min(edge.maxY - edgeMargin - bh, rawY));
            const cand: BoundingBox2D = { minX: x, minY: y, maxX: x + w, maxY: y + bh };
            if (!inside(cand) || padViaOccupied.some((pv) => boxOverlapArea(cand, pv) > 0)) continue;
            let cost = Math.hypot(x + w / 2 - cx, y + bh / 2 - cy) * 0.2;
            for (const o of occupied) cost += boxOverlapArea(cand, o) * 5;
            if (!best || cost < best.cost) {
              best = { x, y, angle, w, bh, cost };
            }
          }
        }
      }
      if (best) {
        occupied.push({ minX: best.x, minY: best.y, maxX: best.x + best.w, maxY: best.y + best.bh });
        edits.push({
          type: "ATTR",
          id,
          body: {
            ...body,
            x: roundCoord(best.angle === 90 ? best.x + h : best.x, 2),
            y: roundCoord(best.y, 2),
            origin: "LEFT_BOTTOM",
            angle: best.angle,
            fontSize: h
          }
        });
      }
    }
  }
  // 位号先占位。功能文字仅取设计提供的值，空间不足时省略。
  const addText = (id: string, text: string, anchor?: BoundingBox2D) => {
    const h = anchor ? 26 : 38;
    const w = Math.ceil([...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 127 ? 1.1 : 0.9), 0) * h);
    if (!text || w > edge.maxX - edge.minX - 2 * edgeMargin) return;
    const cx = anchor ? (anchor.minX + anchor.maxX) / 2 : edge.minX;
    const cy = anchor ? (anchor.minY + anchor.maxY) / 2 : edge.minY;
    const range = anchor ? 240 : Infinity;
    let best: { box: BoundingBox2D; distance: number } | undefined;
    for (let y = Math.max(edge.minY + edgeMargin, cy - range); y + h <= Math.min(edge.maxY - edgeMargin, cy + range); y += 16) {
      for (let x = Math.max(edge.minX + edgeMargin, cx - range - w / 2); x + w <= Math.min(edge.maxX - edgeMargin, cx + range + w / 2); x += 16) {
        const box = { minX: x, minY: y, maxX: x + w, maxY: y + h };
        const distance = Math.hypot(x + w / 2 - cx, y + h / 2 - cy);
        if ((best && distance >= best.distance) || !inside(box) ||
          occupied.some((o) => x < o.maxX + 6 && x + w > o.minX - 6 && y < o.maxY + 6 && y + h > o.minY - 6)) continue;
        best = { box, distance };
      }
      if (best && !anchor) break;
    }
    if (!best) return;
    occupied.push(best.box);
    edits.push({ type: "STRING", id, body: { partitionId: "", groupId: 0, layerId: 3, text,
      x: roundCoord(best.box.minX), y: roundCoord(best.box.minY), origin: "LEFT_BOTTOM", angle: 0,
      fontFamily: "default", fontSize: h, strokeWidth: 5, bold: 0, italic: 0, mirror: false,
      reverse: false, expansion: 0, locked: false, zIndex: -1 } });
  };
  for (const c of connectors) {
    const value = spec.components.find((part) => part.ref === c.designator)?.value.trim();
    const anchor = bodies.get(c.recordId);
    if (anchor && value && value !== c.designator && /usb|bat|lipo|power|电池|电源|输入|输出/i.test(value)) {
      addText(c.recordId + "_function", value, anchor);
    }
  }
  if (spec.pcbTitle?.trim()) addText("lineda_board_title", spec.pcbTitle.trim());
  return edits;
}
