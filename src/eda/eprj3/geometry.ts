/**
 * LinEDA - `.eprj3` 几何坐标与轮廓提取引擎 (geometry)
 *
 * 从已加载的 `.eprj3` 工程精确计算：
 * - 原理图符号引脚的绝对坐标 `sheetAt`（10 mil, Y-up, CCW + 镜像）与导线线段
 * - PCB 封装焊盘的绝对坐标 `pcbAt`（mil, CCW）、板框轮廓、走线与过孔
 * - 显式标记底层贴装器件的近似镜像警告，防止离线检查误判
 */

import type {
  BoundingBox2D,
  Eprj3GeometryReport,
  Eprj3PadGeometry,
  Eprj3PcbBoardOutline,
  Eprj3PcbComponentGeometry,
  Eprj3PcbGeometry,
  Eprj3PcbSlotGeometry,
  Eprj3PcbTrackGeometry,
  Eprj3PcbViaGeometry,
  Eprj3PinGeometry,
  Eprj3SchComponentGeometry,
  Eprj3SheetGeometry,
  Eprj3WireGeometry,
  PcbPoint,
  SheetPoint
} from "../contracts/eda.ts";
import {
  asPcbMil,
  computeBBox,
  footprintPadToPcb,
  padBounds,
  pcbPoint,
  roundCoord,
  sheetPoint,
  symbolPinToSheet
} from "./units.ts";
import type { V3DocumentBlock } from "./log-codec.ts";
import {
  buildAttrIndex,
  classifySchComponent,
  componentDisplayName,
  deviceAttributes,
  getAttrString,
  resolveComponentFootprintUuid,
  resolveComponentSymbolUuid,
  type LoadedEprj3Project,
  type LoadedPcbFile,
  type LoadedSheetFile
} from "./project-loader.ts";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function parseDeviceNameFromAttrs(attrs: unknown): string {
  if (!isPlainRecord(attrs)) return "";
  const raw = attrs["DeviceName"];
  if (typeof raw !== "string" || raw.trim() === "") return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isPlainRecord(parsed) && typeof parsed["name"] === "string") {
      return parsed["name"];
    }
  } catch {
    return raw;
  }
  return "";
}

function extractSymbolPins(
  symbolDoc: V3DocumentBlock | undefined,
  origin: SheetPoint,
  rotation: number,
  isMirror: boolean,
  compPartId?: string
): readonly Eprj3PinGeometry[] {
  if (!symbolDoc) return [];
  const symAttrs = buildAttrIndex(symbolDoc);
  const pins: Eprj3PinGeometry[] = [];

  for (const rec of symbolDoc.activeList) {
    if (rec.type !== "PIN") continue;
    const pinPartId = typeof rec.body["partId"] === "string" ? rec.body["partId"] : undefined;
    if (compPartId && pinPartId && compPartId !== pinPartId) {
      // 若符号内存在与组件匹配的多部件 partId，仅提取当前部件引脚
      const hasMatchingPart = symbolDoc.activeList.some(
        (r) => r.type === "PIN" && r.body["partId"] === compPartId
      );
      if (hasMatchingPart) continue;
    }
    const rawX = rec.body["dotX"] !== undefined ? rec.body["dotX"] : rec.body["x"];
    const rawY = rec.body["dotY"] !== undefined ? rec.body["dotY"] : rec.body["y"];
    const local = sheetPoint(asFiniteNumber(rawX), asFiniteNumber(rawY));
    const pinNum = getAttrString(symAttrs, rec.id, "Pin Number") ?? String(pins.length + 1);
    const pinName = getAttrString(symAttrs, rec.id, "Pin Name") ?? pinNum;
    const pinRot = asFiniteNumber(rec.body["rotation"]);
    const pinLen = asFiniteNumber(rec.body["length"]);

    pins.push({
      pinId: rec.id,
      number: pinNum,
      name: pinName,
      local,
      sheetAt: symbolPinToSheet(origin, local, rotation, isMirror),
      rotation: pinRot,
      length: pinLen
    });
  }
  return pins;
}

function extractWireSegmentsFromSheet(sheet: LoadedSheetFile): readonly Eprj3WireGeometry[] {
  const attrIndex = buildAttrIndex(sheet.mainDoc);
  const segmentsByWireId = new Map<string, { start: SheetPoint; end: SheetPoint }[]>();
  const wireIdsInOrder: string[] = [];

  for (const rec of sheet.mainDoc.activeList) {
    if (rec.type === "WIRE") {
      wireIdsInOrder.push(rec.id);
      const segs = segmentsByWireId.get(rec.id) ?? [];
      // 兼容标准 WIRE.line: [[x1, y1, x2, y2], ...]
      const lineProp = rec.body["line"];
      if (Array.isArray(lineProp)) {
        for (const item of lineProp) {
          if (
            Array.isArray(item) &&
            item.length >= 4 &&
            typeof item[0] === "number" &&
            typeof item[1] === "number" &&
            typeof item[2] === "number" &&
            typeof item[3] === "number"
          ) {
            for (let idx = 0; idx + 3 < item.length; idx += 2) {
              const x1 = item[idx];
              const y1 = item[idx + 1];
              const x2 = item[idx + 2];
              const y2 = item[idx + 3];
              if (
                typeof x1 === "number" &&
                typeof y1 === "number" &&
                typeof x2 === "number" &&
                typeof y2 === "number"
              ) {
                segs.push({ start: sheetPoint(x1, y1), end: sheetPoint(x2, y2) });
              }
            }
          }
        }
      }
      segmentsByWireId.set(rec.id, segs);
    } else if (rec.type === "LINE") {
      const lineGroup = rec.body["lineGroup"];
      if (typeof lineGroup === "string" && lineGroup !== "") {
        const startX = rec.body["startX"];
        const startY = rec.body["startY"];
        const endX = rec.body["endX"];
        const endY = rec.body["endY"];
        if (
          typeof startX === "number" &&
          typeof startY === "number" &&
          typeof endX === "number" &&
          typeof endY === "number"
        ) {
          let segs = segmentsByWireId.get(lineGroup);
          if (!segs) {
            segs = [];
            segmentsByWireId.set(lineGroup, segs);
            wireIdsInOrder.push(lineGroup);
          }
          segs.push({ start: sheetPoint(startX, startY), end: sheetPoint(endX, endY) });
        }
      }
    }
  }

  const netLabels: { readonly id: string; readonly net: string; readonly x: number; readonly y: number }[] = [];
  for (const rec of sheet.mainDoc.activeList) {
    if (rec.type !== "ATTR") continue;
    if (rec.body["key"] !== "_NETLABEL_") continue;
    const val = typeof rec.body["value"] === "string" ? rec.body["value"].trim() : "";
    const lx = rec.body["x"];
    const ly = rec.body["y"];
    if (val && typeof lx === "number" && typeof ly === "number" && Number.isFinite(lx) && Number.isFinite(ly)) {
      netLabels.push({ id: rec.id, net: val, x: lx, y: ly });
    }
  }

  const pointOnSeg = (
    px: number,
    py: number,
    s: { readonly start: { readonly x: number; readonly y: number }; readonly end: { readonly x: number; readonly y: number } }
  ): boolean => {
    const minX = Math.min(s.start.x, s.end.x) - 0.5;
    const maxX = Math.max(s.start.x, s.end.x) + 0.5;
    const minY = Math.min(s.start.y, s.end.y) - 0.5;
    const maxY = Math.max(s.start.y, s.end.y) + 0.5;
    if (px < minX || px > maxX || py < minY || py > maxY) return false;
    const dx = s.end.x - s.start.x;
    const dy = s.end.y - s.start.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return Math.hypot(px - s.start.x, py - s.start.y) <= 0.5;
    return Math.abs((px - s.start.x) * dy - (py - s.start.y) * dx) / len <= 0.5;
  };

  const wires: Eprj3WireGeometry[] = [];
  const seen = new Set<string>();
  for (const wireId of wireIdsInOrder) {
    if (seen.has(wireId)) continue;
    seen.add(wireId);
    const segments = segmentsByWireId.get(wireId) ?? [];
    let netName =
      getAttrString(attrIndex, wireId, "NET") ?? getAttrString(attrIndex, wireId, "Net");
    if (!netName && netLabels.length > 0) {
      const hitLabel = netLabels.find((lb) => segments.some((seg) => pointOnSeg(lb.x, lb.y, seg)));
      if (hitLabel) netName = hitLabel.net;
    }
    wires.push({
      recordId: wireId,
      ...(netName !== undefined ? { netName } : {}),
      segments
    });
  }
  return wires;
}

function extractSheetGeometry(sheet: LoadedSheetFile): Eprj3SheetGeometry {
  const attrIndex = buildAttrIndex(sheet.mainDoc);
  const components: Eprj3SchComponentGeometry[] = [];

  for (const rec of sheet.mainDoc.activeList) {
    if (rec.type !== "COMPONENT") continue;
    const origin = sheetPoint(asFiniteNumber(rec.body["x"]), asFiniteNumber(rec.body["y"]));
    const rotation = asFiniteNumber(rec.body["rotation"]);
    const isMirror = rec.body["isMirror"] === true;
    const symbolUuid = resolveComponentSymbolUuid(rec, attrIndex, sheet.embeddedDocsByUuid);
    const kind = classifySchComponent(rec, attrIndex, sheet.embeddedDocsByUuid);
    const designator = getAttrString(attrIndex, rec.id, "Designator") ?? "";
    const deviceName = parseDeviceNameFromAttrs(rec.body["attrs"]);
    const nonEmpty = (s: string | undefined): string | undefined =>
      s !== undefined && s.trim() !== "" ? s.trim() : undefined;
    const value =
      componentDisplayName(getAttrString(attrIndex, rec.id, "Name"), getAttrString(attrIndex, rec.id, "Value"),
        kind === "component" ? deviceAttributes(rec, attrIndex, sheet.embeddedDocsByUuid) : undefined) ??
      nonEmpty(getAttrString(attrIndex, rec.id, "Value")) ??
      nonEmpty(deviceName) ??
      "";
    const globalNet =
      nonEmpty(getAttrString(attrIndex, rec.id, "Global Net Name")) ??
      (kind === "port" || kind === "power"
        ? nonEmpty(getAttrString(attrIndex, rec.id, "Name")) ??
          nonEmpty(getAttrString(attrIndex, rec.id, "Net"))
        : undefined);
    const compPartId = typeof rec.body["partId"] === "string" ? rec.body["partId"] : undefined;
    const symbolDoc = symbolUuid !== "" ? sheet.embeddedDocsByUuid.get(symbolUuid) : undefined;
    const pins = extractSymbolPins(symbolDoc, origin, rotation, isMirror, compPartId);
    const bbox = computeBBox(
      pins.map((p) => p.sheetAt),
      origin
    );

    components.push({
      recordId: rec.id,
      designator,
      value,
      deviceName,
      symbolUuid,
      kind,
      ...(globalNet !== undefined ? { globalNet } : {}),
      origin,
      rotation,
      isMirror,
      pins,
      bbox
    });
  }

  // 将客户端原生 addNetLabel 写出的 `_NETLABEL_` 属性原子映射为轻量 `port` 网络锚点，
  // 使离线 ERC(E004) 与网表连通性核验无缝识别简洁网络标签（零红菱形、零误报）
  for (const rec of sheet.mainDoc.activeList) {
    if (rec.type !== "ATTR" || rec.body["key"] !== "_NETLABEL_") continue;
    const netVal = typeof rec.body["value"] === "string" ? rec.body["value"].trim() : "";
    const lx = rec.body["x"];
    const ly = rec.body["y"];
    if (!netVal || typeof lx !== "number" || typeof ly !== "number" || !Number.isFinite(lx) || !Number.isFinite(ly)) {
      continue;
    }
    const origin = sheetPoint(lx, ly);
    components.push({
      recordId: rec.id,
      designator: "",
      value: netVal,
      deviceName: "_NETLABEL_",
      symbolUuid: "",
      kind: "port",
      globalNet: netVal,
      origin,
      rotation: asFiniteNumber(rec.body["rotation"]),
      isMirror: rec.body["isMirror"] === true,
      pins: [],
      bbox: { minX: origin.x, minY: origin.y, maxX: origin.x, maxY: origin.y }
    });
  }

  return {
    schematicName: sheet.schematicName,
    sheetName: sheet.sheetName,
    relPath: sheet.relPath,
    components,
    wires: extractWireSegmentsFromSheet(sheet)
  };
}

export function parseBoardOutline(pcb: LoadedPcbFile): Eprj3PcbBoardOutline | undefined {
  for (const rec of pcb.mainDoc.activeList) {
    if (rec.type !== "POLY") continue;
    if (rec.body["polyType"] !== "BOARD_OUTLINE" && rec.body["layerId"] !== 11) continue;
    const path = rec.body["path"];
    if (!Array.isArray(path) || path.length < 5) continue;

    // 矩形格式: ["R", minX, maxY, width, height, rotation, isCCW, round?]
    if (path[0] === "R") {
      const minX = asFiniteNumber(path[1]);
      const maxY = asFiniteNumber(path[2]);
      const width = Math.abs(asFiniteNumber(path[3]));
      const height = Math.abs(asFiniteNumber(path[4]));
      const radius = Math.max(0, Math.min(asFiniteNumber(path[7]), width / 2, height / 2));
      const minY = roundCoord(maxY - height);
      const maxX = roundCoord(minX + width);
      const polygon: readonly PcbPoint[] = [
        pcbPoint(minX, minY),
        pcbPoint(maxX, minY),
        pcbPoint(maxX, maxY),
        pcbPoint(minX, maxY)
      ];
      return {
        recordId: rec.id,
        bbox: { minX, minY, maxX, maxY },
        ...(radius ? { cornerRadiusMil: radius } : {}),
        widthMil: asPcbMil(width),
        heightMil: asPcbMil(height),
        polygon
      };
    }

    // 折线多边形格式: [x0, y0, "L", x1, y1, ...]
    const polygon: PcbPoint[] = [];
    for (let i = 0; i < path.length; i += 1) {
      const token = path[i];
      if (token === "ARC") { i += 1; continue; } // 跳过圆心角，下一对数字为终点。
      if (typeof token === "string") continue;
      const next = path[i + 1];
      if (typeof token === "number" && typeof next === "number") {
        polygon.push(pcbPoint(token, next));
        i += 1;
      }
    }
    if (polygon.length >= 3) {
      const bbox = computeBBox(polygon);
      const rounded = path.length === 30 && [5, 12, 19, 26].every((i) =>
        path[i - 3] === "L" && path[i] === "ARC" && path[i + 1] === 90);
      const radius = rounded ? polygon[0]!.x - bbox.minX : 0;
      return {
        recordId: rec.id,
        bbox,
        ...(radius > 0 ? { cornerRadiusMil: radius } : {}),
        widthMil: asPcbMil(bbox.maxX - bbox.minX),
        heightMil: asPcbMil(bbox.maxY - bbox.minY),
        polygon
      };
    }
  }
  return undefined;
}

function buildPadNetIndex(pcb: LoadedPcbFile): ReadonlyMap<string, string> {
  const padNetMap = new Map<string, string>();
  const conflictingNumbers = new Set<string>();
  for (const rec of pcb.mainDoc.activeList) {
    if (rec.type !== "PAD_NET") continue;
    const net = rec.body["padNet"];
    if (typeof net !== "string") continue;
    // id 格式: '["PAD_NET","<compId>","<padNum>","<padId>"]'
    try {
      const parsed: unknown = JSON.parse(rec.id);
      if (Array.isArray(parsed) && parsed.length >= 3 && typeof parsed[1] === "string" && typeof parsed[2] === "string") {
        const pinKey = JSON.stringify([parsed[1], parsed[2]]);
        if (typeof parsed[3] === "string") {
          padNetMap.set(JSON.stringify([parsed[1], parsed[2], parsed[3]]), net);
        }
        const previous = padNetMap.get(pinKey);
        if (previous !== undefined && previous !== net) conflictingNumbers.add(pinKey);
        padNetMap.set(pinKey, net);
      }
    } catch {
      // 忽略非标准 PAD_NET id
    }
  }
  for (const key of conflictingNumbers) padNetMap.delete(key);
  return padNetMap;
}

function extractFootprintPads(
  footprintDoc: V3DocumentBlock | undefined,
  compId: string,
  origin: PcbPoint,
  angle: number,
  layerId: number,
  padNetIndex: ReadonlyMap<string, string>
): { readonly pads: readonly Eprj3PadGeometry[]; readonly bbox: BoundingBox2D } {
  if (!footprintDoc) {
    return { pads: [], bbox: computeBBox([], origin) };
  }
  const pads: Eprj3PadGeometry[] = [];
  const cornerPoints: { x: number; y: number }[] = [];

  for (const rec of footprintDoc.activeList) {
    if (rec.type !== "PAD") continue;
    const local = pcbPoint(asFiniteNumber(rec.body["centerX"]), asFiniteNumber(rec.body["centerY"]));
    const padNum =
      typeof rec.body["num"] === "string" || typeof rec.body["num"] === "number"
        ? String(rec.body["num"])
        : String(pads.length + 1);
    const defaultPad = isPlainRecord(rec.body["defaultPad"]) ? rec.body["defaultPad"] : undefined;
    // 线段多边形的 path 是封装本地绝对坐标，常不带 width/height。保留连接中心，向两侧对称包住偏移。
    const path = defaultPad?.["path"];
    let extentX = 0, extentY = 0;
    if (defaultPad?.["padType"] === "POLYGON" && Array.isArray(path) &&
        path.every((v) => v === "L" || (typeof v === "number" && Number.isFinite(v)))) {
      const coords = path.filter((v): v is number => typeof v === "number");
      for (let i = 0; i + 1 < coords.length; i += 2) {
        extentX = Math.max(extentX, Math.abs(coords[i]! - local.x));
        extentY = Math.max(extentY, Math.abs(coords[i + 1]! - local.y));
      }
    }
    const width = asPcbMil(extentX ? 2 * extentX : asFiniteNumber(defaultPad?.["width"], 20));
    const height = asPcbMil(extentY ? 2 * extentY : asFiniteNumber(defaultPad?.["height"], 20));
    const rawPadAngle =
      typeof rec.body["padAngle"] === "number" && Number.isFinite(rec.body["padAngle"])
        ? rec.body["padAngle"]
        : typeof rec.body["relativeAngle"] === "number" && Number.isFinite(rec.body["relativeAngle"])
          ? rec.body["relativeAngle"]
          : 0;
    const padAngleDeg = ((rawPadAngle % 360) + 360) % 360;
    const holeObj = isPlainRecord(rec.body["hole"]) ? rec.body["hole"] : undefined;
    const holeDiaRaw =
      holeObj !== undefined
        ? asFiniteNumber(holeObj["diameter"], asFiniteNumber(holeObj["width"], 0))
        : 0;
    const padLayer = asFiniteNumber(rec.body["layerId"], layerId);
    const pcbAt = footprintPadToPcb(origin, local, angle, layerId);
    const netName = padNetIndex.get(JSON.stringify([compId, padNum, rec.id])) ??
      padNetIndex.get(JSON.stringify([compId, padNum]));

    const box = padBounds(pcbAt, width, height, angle + padAngleDeg);
    cornerPoints.push({ x: box.minX, y: box.minY }, { x: box.maxX, y: box.maxY });

    pads.push({
      padId: rec.id,
      number: padNum,
      layerId: padLayer,
      local,
      pcbAt,
      width,
      height,
      ...(padAngleDeg !== 0 ? { padAngleDeg } : {}),
      ...(holeDiaRaw > 0 ? { holeDiameter: asPcbMil(holeDiaRaw) } : {}),
      ...(netName !== undefined && netName !== "" ? { netName } : {})
    });
  }

  // 合并封装 Courtyard（layerId === 48）外框点，使大螺钉端子/功率电感的真实塑料壳体被 D013/D014 准确感知
  for (const rec of footprintDoc.activeList) {
    if (rec.type !== "POLY") continue;
    if (rec.body["layerId"] !== 48) continue;
    const path = rec.body["path"];
    if (!Array.isArray(path)) continue;
    if (path[0] === "R" && path.length >= 5) {
      const rx = asFiniteNumber(path[1]);
      const ryTop = asFiniteNumber(path[2]);
      const rw = Math.abs(asFiniteNumber(path[3]));
      const rh = Math.abs(asFiniteNumber(path[4]));
      for (const [lx, ly] of [
        [rx, ryTop - rh],
        [rx + rw, ryTop - rh],
        [rx + rw, ryTop],
        [rx, ryTop]
      ] as const) {
        cornerPoints.push(footprintPadToPcb(origin, pcbPoint(lx, ly), angle, layerId));
      }
      continue;
    }
    for (let i = 0; i < path.length; i += 1) {
      const cur = path[i];
      if (typeof cur === "string") continue;
      const next = path[i + 1];
      if (typeof cur === "number" && typeof next === "number") {
        cornerPoints.push(footprintPadToPcb(origin, pcbPoint(cur, next), angle, layerId));
        i += 1;
      }
    }
  }

  return { pads, bbox: computeBBox(cornerPoints, origin) };
}

function extractSlots(
  doc: V3DocumentBlock,
  projectPoint: (x: number, y: number) => PcbPoint,
  componentId = ""
): NonNullable<Eprj3PcbGeometry["slots"]> {
  const slots: Eprj3PcbSlotGeometry[] = [];
  for (const rec of doc.activeList) {
    if (rec.body["layerId"] !== 12 || (rec.type !== "FILL" && rec.type !== "POLY")) continue;
    const rawPath = rec.body["path"];
    if (!Array.isArray(rawPath)) continue;
    const paths = Array.isArray(rawPath[0]) ? rawPath : [rawPath];
    for (const [index, path] of paths.entries()) {
      if (!Array.isArray(path)) continue;
      const [kind, x, y, width, height] = path;
      const id = `${componentId ? componentId + ":" : ""}${rec.id}:${index}`;
      if (typeof kind === "number" && path.every((value) => typeof value === "number" || value === "L")) {
        const coords = path.filter((value): value is number => typeof value === "number");
        const points: PcbPoint[] = [];
        for (let i = 0; i + 1 < coords.length; i += 2) points.push(projectPoint(coords[i]!, coords[i + 1]!));
        if (points.length >= 3) slots.push({ id, bbox: computeBBox(points) });
        continue;
      }
      if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || width <= 0) continue;
      if (kind === "CIRCLE") {
        const center = projectPoint(x, y);
        slots.push({ id, circle: { center, radiusMil: width }, bbox: computeBBox([
          { x: center.x - width, y: center.y - width },
          { x: center.x + width, y: center.y + width }
        ]) });
      } else if (kind === "R" && typeof height === "number" && height > 0) {
        slots.push({ id, bbox: computeBBox([
          projectPoint(x, y), projectPoint(x + width, y),
          projectPoint(x, y - height), projectPoint(x + width, y - height)
        ]) });
      }
    }
  }
  return slots;
}

export function extractTopSilk(pcb: LoadedPcbFile) {
  const labels = [];
  for (const rec of pcb.mainDoc.activeList) {
    if (rec.body["layerId"] !== 3) continue;
    const label = rec.type === "STRING" ? rec.body["text"] :
      rec.type === "ATTR" && rec.body["key"] === "Designator" && rec.body["valueVisible"] === true ? rec.body["value"] : undefined;
    const val = typeof label === "string" ? label.trim() : "";
    const ax = typeof rec.body["x"] === "number" ? rec.body["x"] : undefined;
    const ay = typeof rec.body["y"] === "number" ? rec.body["y"] : undefined;
    if (!val || ax === undefined || ay === undefined) continue;
    const fontSize = typeof rec.body["fontSize"] === "number" && rec.body["fontSize"] > 0 ? rec.body["fontSize"] : 32;
    const angle = typeof rec.body["angle"] === "number" ? ((Math.round(rec.body["angle"]) % 360) + 360) % 360 : 0;
    const isVertical = angle === 90 || angle === 270;
    const textLen = Math.max(fontSize, val.length * fontSize * 0.75);
    const w = isVertical ? fontSize : textLen;
    const h = isVertical ? textLen : fontSize;
    const origin = typeof rec.body["origin"] === "string" ? rec.body["origin"].toUpperCase() : "CENTER";
    // LEFT_BOTTOM 锚点随文字旋转，90° 时字高占据锚点左侧。
    const x = angle === 90 || angle === 180 ? ax - w : ax;
    const y = angle === 180 || angle === 270 ? ay - h : ay;
    const silkBox: BoundingBox2D = origin.startsWith("LEFT_BOTTOM")
      ? { minX: x, minY: y, maxX: x + w, maxY: y + h }
      : { minX: ax - w / 2, minY: ay - h / 2, maxX: ax + w / 2, maxY: ay + h / 2 };
    labels.push({ text: val, anchor: pcbPoint(ax, ay), box: silkBox });
  }
  return labels;
}

function extractPcbGeometry(pcb: LoadedPcbFile): Eprj3PcbGeometry {
  const attrIndex = buildAttrIndex(pcb.mainDoc);
  const padNetIndex = buildPadNetIndex(pcb);
  const components: Eprj3PcbComponentGeometry[] = [];
  const tracks: Eprj3PcbTrackGeometry[] = [];
  const vias: Eprj3PcbViaGeometry[] = [];
  const warnings: string[] = [];
  const slots = [...extractSlots(pcb.mainDoc, pcbPoint)];
  let hasBottomLayerComponents = false;

  for (const rec of pcb.mainDoc.activeList) {
    if (rec.type === "COMPONENT") {
      const layerId = asFiniteNumber(rec.body["layerId"], 1);
      const isBottomLayer = layerId === 2;
      if (isBottomLayer) {
        hasBottomLayerComponents = true;
      }
      const origin = pcbPoint(asFiniteNumber(rec.body["x"]), asFiniteNumber(rec.body["y"]));
      const angle = asFiniteNumber(rec.body["angle"]);
      const locked = rec.body["locked"] === true;
      const designator = getAttrString(attrIndex, rec.id, "Designator") ?? "";
      const value =
        getAttrString(attrIndex, rec.id, "Name") ??
        getAttrString(attrIndex, rec.id, "Value") ??
        parseDeviceNameFromAttrs(rec.body["attrs"]);
      const footprintUuid = resolveComponentFootprintUuid(rec, attrIndex, pcb.embeddedDocsByUuid);
      const fpDoc = footprintUuid !== "" ? pcb.embeddedDocsByUuid.get(footprintUuid) : undefined;
      if (fpDoc) slots.push(...extractSlots(fpDoc,
        (x, y) => footprintPadToPcb(origin, pcbPoint(x, y), angle, layerId), rec.id));
      const fpMeta = fpDoc?.activeRecords.get("META")?.body;
      const footprintName =
        typeof fpMeta?.["title"] === "string"
          ? fpMeta["title"]
          : parseDeviceNameFromAttrs(rec.body["attrs"]);
      const { pads, bbox } = extractFootprintPads(
        fpDoc,
        rec.id,
        origin,
        angle,
        layerId,
        padNetIndex
      );

      components.push({
        recordId: rec.id,
        designator,
        value,
        footprintName,
        footprintUuid,
        layerId,
        isBottomLayer,
        locked,
        origin,
        angle,
        pads,
        bbox
      });
    } else if (rec.type === "LINE") {
      const layerId = asFiniteNumber(rec.body["layerId"]);
      if (layerId !== 1 && layerId !== 2 && (layerId < 15 || layerId > 46)) continue;
      tracks.push({
        recordId: rec.id,
        netName: typeof rec.body["netName"] === "string" ? rec.body["netName"] : "",
        layerId,
        width: asPcbMil(asFiniteNumber(rec.body["width"], 10)),
        start: pcbPoint(asFiniteNumber(rec.body["startX"]), asFiniteNumber(rec.body["startY"])),
        end: pcbPoint(asFiniteNumber(rec.body["endX"]), asFiniteNumber(rec.body["endY"])),
        locked: rec.body["locked"] === true
      });
    } else if (rec.type === "VIA") {
      vias.push({
        recordId: rec.id,
        netName: typeof rec.body["netName"] === "string" ? rec.body["netName"] : "",
        center: pcbPoint(asFiniteNumber(rec.body["centerX"]), asFiniteNumber(rec.body["centerY"])),
        holeDiameter: asPcbMil(asFiniteNumber(rec.body["holeDiameter"], 12)),
        viaDiameter: asPcbMil(asFiniteNumber(rec.body["viaDiameter"], 24)),
        locked: rec.body["locked"] === true
      });
    }
  }

  if (hasBottomLayerComponents) {
    warnings.push(
      `PCB '${pcb.pcbName}' 存在底层贴装器件，离线焊盘镜像坐标为近似换算，请以嘉立创EDA客户端真实 DRC 为准`
    );
  }

  const outline = parseBoardOutline(pcb);
  const pours = pcb.mainDoc.activeList.filter(r => r.type === "POUR").map(({ id, body }) => {
    const fill = pcb.mainDoc.activeRecords.get(JSON.stringify(["POURED", id]))?.body["pourFill"];
    return {
      netName: typeof body["netName"] === "string" ? body["netName"] : "",
      layerId: asFiniteNumber(body["layerId"]), path: body["path"], pourType: body["pourType"],
      width: body["width"], order: body["order"], keepIsland: body["keepIsland"],
      filled: Array.isArray(fill) && fill.length > 0
    };
  });
  return {
    pcbName: pcb.pcbName,
    relPath: pcb.relPath,
    ...(outline !== undefined ? { outline } : {}),
    components,
    tracks,
    vias,
    topSilk: extractTopSilk(pcb),
    ...(slots.length ? { slots } : {}),
    ...(pours.length ? { hasPours: true, pours } : {}),
    hasBottomLayerComponents,
    warnings
  };
}

/** 从已加载的 `.eprj3` 工程提取全量原理图与 PCB 几何坐标报告 */
export function extractProjectGeometry(project: LoadedEprj3Project): Eprj3GeometryReport {
  return {
    projectName: project.projectName,
    projectDir: project.projectDir,
    sheets: project.sheets.map(extractSheetGeometry),
    pcbs: project.pcbs.map(extractPcbGeometry)
  };
}
