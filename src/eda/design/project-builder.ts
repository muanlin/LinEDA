/**
 * LinEDA - .eprj3 确定性离线工程构建器 (project-builder)
 *
 * 将通过运行时校验的 `DesignSpec` 转换为符合嘉立创EDA专业版规范的 `.eprj3` 文件夹工程：
 * - 支持 `planDesignSpec()` 零落盘预检（解析全部引脚/焊盘绝对坐标 + 运行 `PRE001–PRE006` 连通性门禁）
 * - 写入前强制过连通性预检，未通过时绝不写出残缺工程
 * - 严格按真实 `.eprj3` 目录树与 V3 双段日志格式输出 `.eprj3` / `.esch2` / `.epcb2`
 * - 写盘后自动回读校验并输出 `Eprj3ProjectSummary`
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  BoundingBox2D,
  DesignComponentSpec,
  DesignPadSpec,
  DesignPinSpec,
  DesignSpec,
  Eprj3BuildOptions,
  Eprj3BuildResult,
  Eprj3PlanReport
} from "../contracts/eda.ts";
import { resolveSafeWritePath } from "lincode/workspace";
import { boardCornerRadiusMil } from "../shared/pcb-geometry.ts";
import { planPcbDesignators } from "./pcb-silkscreen.ts";
import { appendRecordsToDocument, serializeV3LogRecord } from "../eprj3/log-codec.ts";
import { loadEprj3Project, summarizeLoadedProject } from "../eprj3/project-loader.ts";
import { publishEprj3Build } from "../eprj3/project-write.ts";
import { estimateLabelBox, groupLabelObstacles } from "../shared/sch-labels.ts";
import { symbolBoxOnSheet, sheetPoint, symbolPinToSheet, footprintPadToPcb, pcbPoint, mmToMil, roundCoord } from "../eprj3/units.ts";
import { newProjectOutputDir } from "../shared/project-output.ts";
import { VIA_DIAMETER_MIL } from "./auto-route.ts";
import { autoPlacePcb } from "./auto-place.ts";
import { autoPlaceSchematic, autoWireSchematic } from "./auto-wire.ts";
import { checkEdgeAccess, runPrewriteConnectivityGate } from "./connectivity-gate.ts";
import {
  buildA4FrameEmbeddedDocs,
  buildA4FrameSheetRecords,
  buildFootprintSilkAndCourtyardRecords,
  buildSchematicEcfgContent,
  buildSymbolVectorGraphics
} from "./graphics.ts";
import { buildOfficialPcbPreambleLines } from "./pcb-preamble.ts";
import { resolveFootprintPads, resolveSymbolPins } from "./presets.ts";
import { validateDesignSpec } from "./spec-validator.ts";

/** 基于稳定种子生成确定性 16 位十六进制 UUID（保证相同 DesignSpec 构建出确定性 Diff） */
function deterministicUuid(seed: string, length = 16): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, length);
}

/** 嘉立创官方约定：clientId = md5(owner_uuid).slice(0, 16) */
function deriveClientId(ownerUuid: string): string {
  return createHash("md5").update(ownerUuid).digest("hex").slice(0, 16);
}

function resolvePcbLayerId(layer: "top" | "bottom" | number): number {
  if (layer === "top") return 1;
  if (layer === "bottom") return 2;
  return layer;
}

function buildEmbeddedSymbolDoc(
  symbolUuid: string,
  title: string,
  pins: readonly DesignPinSpec[],
  specialKind?: "power" | "ground" | "port"
): string[] {
  const specialDocType: 18 | 19 | undefined =
    specialKind === "port" ? 19 : specialKind === "power" || specialKind === "ground" ? 18 : undefined;
  const lines: string[] = [];
  let ticket = 1;
  lines.push(
    serializeV3LogRecord(
      { type: "DOCHEAD", ticket: ticket++ },
      { docType: "SYMBOL", uuid: symbolUuid, version: "4.1", editVersion: "4.1.126" }
    )
  );
  lines.push(
    serializeV3LogRecord(
      { type: "META", ticket: ticket++, id: "META" },
      {
        title,
        ...(specialDocType !== undefined ? { docType: specialDocType } : { docType: 2 }),
        ...(specialDocType !== undefined ? { tags: ["特殊器件", "网络标识"] } : {})
      }
    )
  );
  lines.push(
    serializeV3LogRecord(
      { type: "CANVAS", ticket: ticket++, id: "CANVAS" },
      { originX: 0, originY: 0 }
    )
  );

  const graphics = buildSymbolVectorGraphics(title, pins, "part_1", specialKind);
  // JLCEDA Pro 4.1 要求每个 SYMBOL 子文档显式声明与 PIN.partId / COMPONENT.partId 匹配的 PART 记录
  lines.push(
    serializeV3LogRecord(
      { type: "PART", ticket: ticket++, id: "part_1" },
      { title: `${title}.1`, BBOX: [...graphics.bbox], Footprints: [] }
    )
  );

  for (let gi = 0; gi < graphics.records.length; gi += 1) {
    const rec = graphics.records[gi]!;
    lines.push(
      serializeV3LogRecord(
        { type: rec.type, ticket: ticket++, id: `gfx_${gi + 1}` },
        rec.body
      )
    );
  }

  for (let i = 0; i < pins.length; i += 1) {
    const pin = pins[i]!;
    const pinId = `pin_${i + 1}`;
    const showPinMeta = specialDocType === undefined;
    lines.push(
      serializeV3LogRecord(
        { type: "PIN", ticket: ticket++, id: pinId },
        {
          partId: "part_1",
          x: roundCoord(pin.x),
          y: roundCoord(pin.y),
          length: roundCoord(pin.length ?? 10),
          rotation: roundCoord(pin.rotation ?? 0),
          locked: false,
          zIndex: graphics.records.length + i + 1,
          yAxisDirection: "up"
        }
      )
    );
    lines.push(
      serializeV3LogRecord(
        { type: "ATTR", ticket: ticket++, id: `attr_pnum_${i + 1}` },
        { parentId: pinId, key: "Pin Number", value: pin.number, valueVisible: showPinMeta, yAxisDirection: "up" }
      )
    );
    lines.push(
      serializeV3LogRecord(
        { type: "ATTR", ticket: ticket++, id: `attr_pname_${i + 1}` },
        { parentId: pinId, key: "Pin Name", value: pin.name, valueVisible: showPinMeta, yAxisDirection: "up" }
      )
    );
  }
  return lines;
}

function buildEmbeddedFootprintDoc(
  footprintUuid: string,
  title: string,
  pads: readonly DesignPadSpec[]
): string[] {
  const lines: string[] = [];
  let ticket = 1;
  const nextTicket = (): number => ticket++;
  lines.push(
    serializeV3LogRecord(
      { type: "DOCHEAD", ticket: nextTicket() },
      { docType: "FOOTPRINT", uuid: footprintUuid, version: "4.1", editVersion: "4.1.126" }
    )
  );
  lines.push(
    serializeV3LogRecord(
      { type: "META", ticket: nextTicket(), id: "META" },
      { title, docType: 4 }
    )
  );
  lines.push(
    serializeV3LogRecord(
      { type: "CANVAS", ticket: nextTicket(), id: "CANVAS" },
      { originX: 0, originY: 0, unit: "mil" }
    )
  );

  // 顶层丝印框（layerId: 3）、1 脚圆点标识与 Courtyard（layerId: 48）
  lines.push(...buildFootprintSilkAndCourtyardRecords(pads, nextTicket));

  for (let i = 0; i < pads.length; i += 1) {
    const pad = pads[i]!;
    const padId = `pad_${i + 1}`;
    const isThruHole = pad.holeDiameter !== undefined && pad.holeDiameter > 0;
    lines.push(
      serializeV3LogRecord(
        { type: "PAD", ticket: nextTicket(), id: padId },
        {
          groupId: 0,
          netName: "",
          layerId: pad.layerId ?? (isThruHole ? 12 : 1),
          num: pad.number,
          centerX: roundCoord(pad.x),
          centerY: roundCoord(pad.y),
          padAngle: roundCoord(pad.padAngleDeg ?? 0),
          hole:
            isThruHole
              ? { holeType: "ROUND", diameter: roundCoord(pad.holeDiameter!) }
              : null,
          defaultPad: {
            padType: pad.shape ?? "RECT",
            width: roundCoord(pad.width),
            height: roundCoord(pad.height),
            radius: 0
          },
          plated: true,
          padType: "NORMAL",
          locked: false,
          zIndex: i + 10
        }
      )
    );
  }
  return lines;
}

/**
 * 将器件标称值/系统库原始名称规范化为原理图简洁可读的工程显示名（<= 22 字符）。
 *
 * 彻底消除立创系统库超长中文物料描述（如 "功率电感(贴片),CKST0502-10uH/M,10uH,±20%,3A,封装5.7mm*5.1mm*2.0mm,岑科,RoHS" -> "10uH/3A"）
 * 以及超长料号在原理图上横向贯穿压字的问题。
 */
export function formatCleanDisplayName(
  value: string,
  deviceName?: string | undefined,
  ref?: string | undefined
): string {
  const raw = (value || deviceName || ref || "").trim();
  if (!raw) return "";

  // 若包含逗号分隔的系统库物料描述（常见于立创电感/连接器/二极管），优先提取标称值 + 关键额定参数
  if (raw.includes(",") || raw.includes("，") || raw.length > 24) {
    const tokens = raw
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const electricVal = tokens.find((t) =>
      /^\d+(?:\.\d+)?(?:pF|nF|uF|μF|mF|nH|uH|μH|mH|Ω|R|kΩ|k|MΩ|M|V|mV|A|mA|W|Hz|kHz|MHz)$/i.test(t)
    );
    const ratingVal = tokens.find(
      (t) =>
        t !== electricVal &&
        /^\d+(?:\.\d+)?(?:V|A|mA|W)$/i.test(t)
    );
    if (electricVal) {
      return ratingVal ? `${electricVal}/${ratingVal}` : electricVal;
    }
    // 对 IC / 连接器等非无源件，提取第一个纯 ASCII 型号字段
    const partToken = tokens.find((t) => /^[A-Za-z0-9][A-Za-z0-9_.+/-]{2,20}$/.test(t));
    if (partToken) {
      return partToken.length > 22 ? partToken.slice(0, 22) : partToken;
    }
    const stripped = raw.replace(/\([^)]*\)|（[^）]*）/g, "").trim();
    return stripped.length > 22 ? stripped.slice(0, 22) : stripped;
  }

  return raw;
}

export interface SchAttrPlacement {
  readonly designator: { readonly x: number; readonly y: number; readonly align: string };
  readonly name: { readonly x: number; readonly y: number; readonly align: string };
}

/** 计算离线/客户端统一使用的原理图组件 Designator / Name 放置坐标（基于真实本体框避让引脚与导线） */
export function computeSchAttrPositions(
  x: number,
  y: number,
  pins: readonly DesignPinSpec[],
  rotation = 0,
  symbolBBox?: BoundingBox2D | undefined,
  isMirror = false
): SchAttrPlacement {
  const origin = sheetPoint(x, y);
  const rotatePt = (lx: number, ly: number) => symbolPinToSheet(origin, sheetPoint(lx, ly), rotation, isMirror);

  // 1. 优先依据引脚内端（扣除引脚长度）或官方 symbolBBox 推导本体框
  let bodyMinX = Number.POSITIVE_INFINITY;
  let bodyMaxX = Number.NEGATIVE_INFINITY;
  let bodyMinY = Number.POSITIVE_INFINITY;
  let bodyMaxY = Number.NEGATIVE_INFINITY;

  let pinMinX = Number.POSITIVE_INFINITY;
  let pinMaxX = Number.NEGATIVE_INFINITY;
  let pinMinY = Number.POSITIVE_INFINITY;
  let pinMaxY = Number.NEGATIVE_INFINITY;

  for (const p of pins) {
    const tip = rotatePt(p.x, p.y);
    if (tip.x < pinMinX) pinMinX = tip.x;
    if (tip.x > pinMaxX) pinMaxX = tip.x;
    if (tip.y < pinMinY) pinMinY = tip.y;
    if (tip.y > pinMaxY) pinMaxY = tip.y;

    const len = p.length ?? 10;
    const pRot = ((p.rotation ?? 0) % 360 + 360) % 360;
    let ix = p.x;
    let iy = p.y;
    if (pRot === 0) ix = p.x - len;
    else if (pRot === 180) ix = p.x + len;
    else if (pRot === 90) iy = p.y - len;
    else if (pRot === 270) iy = p.y + len;
    const inner = rotatePt(ix, iy);
    if (inner.x < bodyMinX) bodyMinX = inner.x;
    if (inner.x > bodyMaxX) bodyMaxX = inner.x;
    if (inner.y < bodyMinY) bodyMinY = inner.y;
    if (inner.y > bodyMaxY) bodyMaxY = inner.y;
  }

  if (symbolBBox) {
    const body = symbolBoxOnSheet(symbolBBox, { x, y, rotation, isMirror });
    bodyMinX = Math.min(bodyMinX, body.minX);
    bodyMaxX = Math.max(bodyMaxX, body.maxX);
    bodyMinY = Math.min(bodyMinY, body.minY);
    bodyMaxY = Math.max(bodyMaxY, body.maxY);
  }

  if (!Number.isFinite(bodyMinX)) {
    bodyMinX = x - 10;
    bodyMaxX = x + 10;
    bodyMinY = y - 10;
    bodyMaxY = y + 10;
  }
  if (!Number.isFinite(pinMinX)) {
    pinMinX = bodyMinX;
    pinMaxX = bodyMaxX;
    pinMinY = bodyMinY;
    pinMaxY = bodyMaxY;
  }

  // 2. 两脚元件区分竖直与水平摆放（参考 easyeda-eprj3-skill attrRows 规范）：
  //    - 竖直两脚件（两脚沿 Y 轴排列，导线从上下接入）：Designator 与 Name 统一放本体右侧，避免压导线
  //    - 水平两脚件（两脚沿 X 轴排列，导线从左右接入）：Designator 放正上方、Name 放正下方
  if (pins.length === 2) {
    const spanX = pinMaxX - pinMinX;
    const spanY = pinMaxY - pinMinY;
    const isVertical = spanY > spanX + 2;
    if (isVertical) {
      const cy = (bodyMinY + bodyMaxY) / 2;
      const rightEdge = Math.max(bodyMaxX, x + 8);
      return {
        designator: { x: roundCoord(rightEdge + 8, 2), y: roundCoord(cy + 7, 2), align: "LEFT_MIDDLE" },
        name: { x: roundCoord(rightEdge + 8, 2), y: roundCoord(cy - 7, 2), align: "LEFT_MIDDLE" }
      };
    }
    const topEdge = Math.max(bodyMaxY, y + 7);
    const botEdge = Math.min(bodyMinY, y - 7);
    return {
      designator: { x: roundCoord(x, 2), y: roundCoord(topEdge + 11, 2), align: "CENTER_MIDDLE" },
      name: { x: roundCoord(x, 2), y: roundCoord(botEdge - 13, 2), align: "CENTER_MIDDLE" }
    };
  }

  // 3. 多引脚 IC / 连接器：留出充足上下安全距，杜绝型号文字压芯片底边线或端子本体
  const topY = roundCoord(Math.max(bodyMaxY, pinMaxY, y + 10) + 16, 2);
  const botY = roundCoord(Math.min(bodyMinY, pinMinY, y - 10) - 18, 2);
  return {
    designator: { x: roundCoord(x, 2), y: topY, align: "CENTER_MIDDLE" },
    name: { x: roundCoord(x, 2), y: botY, align: "CENTER_MIDDLE" }
  };
}

export interface SchAttrItemForAvoidance {
  readonly pageName: string;
  readonly designator: string;
  readonly key: "Designator" | "Name";
  readonly value: string;
  readonly x: number;
  readonly y: number;
  readonly align: string;
  readonly rotation?: number | undefined;
  /** 可选：该元件所属功能模块框范围，防止避让时把文字推跨到相邻模块框或图框外 */
  readonly ownerGroupBox?: BoundingBox2D | undefined;
}

/**
 * 原理图文字标签轻量碰撞避让器（参考 tscircuit TraceLabelOverlapAvoidanceSolver 思路）：
 * 检测同一图页内文字彼此重叠以及压在元件本体/旗标/导线上，在 A4 图框与所属模块框边界内尝试小步偏移至无碰撞空位。
 */
export function resolveNonOverlappingSchAttrs(
  items: readonly SchAttrItemForAvoidance[],
  obstaclesByPage: ReadonlyMap<string, readonly BoundingBox2D[]>
): readonly SchAttrItemForAvoidance[] {
  const overlaps = (a: BoundingBox2D, b: BoundingBox2D): boolean =>
    a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;

  const placedByPage = new Map<string, BoundingBox2D[]>();
  const out: SchAttrItemForAvoidance[] = [];
  const offsets: readonly (readonly [number, number])[] = [
    [0, 0],
    [0, 10],
    [0, -10],
    [14, 0],
    [-14, 0],
    [0, 16],
    [0, -16],
    [22, 0],
    [-22, 0],
    [16, 12],
    [-16, 12],
    [16, -12],
    [-16, -12],
    [0, 24],
    [0, -24],
    [30, 0],
    [-30, 0],
    [26, 14],
    [-26, 14],
    [26, -14],
    [-26, -14],
    [38, 0],
    [-38, 0],
    [38, 14],
    [-38, 14],
    [38, -14],
    [-38, -14],
    [0, 32],
    [0, -32],
    [18, 26],
    [-18, 26],
    [18, -26],
    [-18, -26],
    [0, 42],
    [0, -42],
    [0, 52],
    [0, -52],
    [48, 0],
    [-48, 0],
    [-64, 0],
    [-80, 0],
    [48, 16],
    [-48, 16],
    [48, -16],
    [-48, -16]
  ];

  // A4 标准图框内部安全区及右下标题栏禁区（仅在坐标位于标准 A4 范围内启用）
  const outOfA4SafePenalty = (box: BoundingBox2D, origX: number, origY: number): number => {
    if (origX < 0 || origX > 1200 || origY < 0 || origY > 900) return 0;
    let penalty = 0;
    if (box.minX < 40 || box.maxX > 1126 || box.minY < 40 || box.maxY > 786) penalty += 500;
    if (box.maxX > 445 && box.minY < 205) penalty += 500;
    return penalty;
  };
  const outOfGroupPenalty = (box: BoundingBox2D, group: BoundingBox2D | undefined): number => {
    if (!group) return 0;
    const pad = 2;
    if (
      box.minX < group.minX + pad ||
      box.maxX > group.maxX - pad ||
      box.minY < group.minY + pad ||
      box.maxY > group.maxY - pad
    ) {
      return 200;
    }
    return 0;
  };

  for (const item of items) {
    const placed = placedByPage.get(item.pageName) ?? [];
    const obs = obstaclesByPage.get(item.pageName) ?? [];
    let bestX = item.x;
    let bestY = item.y;
    let bestBox = estimateLabelBox(item.x, item.y, item.value, item.align, item.rotation);
    let bestScore = Number.POSITIVE_INFINITY;

    for (const [dx, dy] of offsets) {
      const cx = roundCoord(item.x + dx, 2);
      const cy = roundCoord(item.y + dy, 2);
      const box = estimateLabelBox(cx, cy, item.value, item.align, item.rotation);
      let score =
        outOfA4SafePenalty(box, item.x, item.y) +
        outOfGroupPenalty(box, item.ownerGroupBox) +
        Math.hypot(dx, dy) * 0.01;
      for (const p of placed) {
        if (overlaps(box, p)) score += 100;
      }
      for (const o of obs) {
        if (overlaps(box, o)) score += 25;
      }
      if (score < bestScore) {
        bestScore = score;
        bestX = cx;
        bestY = cy;
        bestBox = box;
        if (score === 0) break;
      }
    }

    placed.push(bestBox);
    placedByPage.set(item.pageName, placed);
    out.push({ ...item, x: bestX, y: bestY });
  }

  return out;
}

function buildSheetContent(
  spec: DesignSpec,
  schematicTitle: string,
  schematicUuid: string,
  sheetName: string,
  sheetUuid: string,
  clientId: string,
  ownerUuid: string,
  pageNo: number,
  pageCount: number,
  compByRef: ReadonlyMap<string, DesignComponentSpec>,
  skeletonOnly = false
): string {
  const defaultSheet = spec.sheets?.[0] ?? "P1";
  const frameSymbolUuid = deterministicUuid(`frame_sym:A4:${spec.projectName}:${sheetUuid}`);
  const frameDeviceUuid = deterministicUuid(`frame_dev:A4:${spec.projectName}:${sheetUuid}`);
  const frameSource = `${deterministicUuid(`frame_src:${spec.projectName}:${sheetUuid}`, 32)}|${ownerUuid}`;
  const frameCompId = deterministicUuid(`frame_comp:${sheetName}:${sheetUuid}`);
  const mainLines: string[] = [];
  let ticket = 1;
  const nextTicket = (): number => ticket++;

  const now = Date.now();
  mainLines.push(
    serializeV3LogRecord(
      { type: "DOCHEAD", ticket: nextTicket() },
      {
        docType: "SCH_PAGE",
        client: clientId,
        uuid: sheetUuid,
        updateTime: now,
        version: String(now),
        editVersion: "2.3.0",
        user: {}
      }
    )
  );
  mainLines.push(
    serializeV3LogRecord(
      { type: "META", ticket: nextTicket(), id: "META" },
      { title: sheetName, schematic: schematicUuid, source: "", zIndex: pageNo }
    )
  );
  mainLines.push(
    serializeV3LogRecord(
      { type: "CANVAS", ticket: nextTicket(), id: "CANVAS" },
      { originX: 0, originY: 0, gridXSize: 10, gridYSize: 10, snapXSize: 5, snapYSize: 5 }
    )
  );

  // 0. 官方原生 A4 原理图图框（Drawing-Symbol_A4, 1170×825）
  mainLines.push(
    ...buildA4FrameSheetRecords(
      frameCompId,
      frameSymbolUuid,
      frameDeviceUuid,
      spec.projectName,
      sheetName,
      nextTicket,
      schematicTitle,
      pageNo,
      pageCount
    )
  );

  // 收集本页引用的嵌入式符号文档（官方格式要求嵌入式文档全部位于主文档 SCH_PAGE 之前）
  const embeddedSymbols = new Map<
    string,
    {
      readonly title: string;
      readonly pins: readonly DesignPinSpec[];
      readonly specialKind?: "power" | "ground" | "port";
    }
  >();

  // 1. 常规器件（skeletonOnly 模式下由嘉立创客户端 Session 1 通过官方系统库 API 实例化）
  if (!skeletonOnly) {
    const sheetPlaces = spec.sch.place.filter((p) => (p.sheet ?? defaultSheet) === sheetName);
    const rawAttrItems: SchAttrItemForAvoidance[] = [];
    const sheetObstacles = (spec.sch.groups ?? [])
      .filter((g) => (g.sheet ?? defaultSheet) === sheetName).flatMap(groupLabelObstacles);
    for (const place of sheetPlaces) {
      const comp = compByRef.get(place.ref);
      if (!comp) continue;
      const pins = resolveSymbolPins(comp.symbol, comp.customPins);
      const origin = sheetPoint(place.x, place.y);
      const tips = pins.map((p) => symbolPinToSheet(origin, sheetPoint(p.x, p.y), place.rotation ?? 0, place.isMirror));
      const body = comp.symbolBBox && symbolBoxOnSheet(comp.symbolBBox, place);
      sheetObstacles.push({
        minX: Math.min(body?.minX ?? place.x - 10, ...tips.map((p) => p.x)),
        minY: Math.min(body?.minY ?? place.y - 10, ...tips.map((p) => p.y)),
        maxX: Math.max(body?.maxX ?? place.x + 10, ...tips.map((p) => p.x)),
        maxY: Math.max(body?.maxY ?? place.y + 10, ...tips.map((p) => p.y))
      });
      const attrPos = computeSchAttrPositions(place.x, place.y, pins, place.rotation ?? 0, comp.symbolBBox, place.isMirror);
      const cleanName = formatCleanDisplayName(comp.value, comp.device, comp.ref);
      const sheetGroupRects = (spec.sch.groups ?? [])
        .filter((g) => (g.sheet ?? defaultSheet) === sheetName)
        .map((g) => ({ minX: g.x, minY: g.y, maxX: g.x + g.width, maxY: g.y + g.height }));
      const ownerGroupBox = sheetGroupRects.find(
        (gb) => place.x >= gb.minX && place.x <= gb.maxX && place.y >= gb.minY && place.y <= gb.maxY
      );
      rawAttrItems.push({
        pageName: sheetName,
        designator: comp.ref,
        key: "Designator",
        value: comp.ref,
        x: attrPos.designator.x,
        y: attrPos.designator.y,
        align: attrPos.designator.align,
        ...(ownerGroupBox ? { ownerGroupBox } : {})
      });
      rawAttrItems.push({
        pageName: sheetName,
        designator: comp.ref,
        key: "Name",
        value: cleanName,
        x: attrPos.name.x,
        y: attrPos.name.y,
        align: attrPos.name.align,
        ...(ownerGroupBox ? { ownerGroupBox } : {})
      });
    }
    for (const f of spec.sch.flags ?? []) {
      if ((f.sheet ?? defaultSheet) !== sheetName) continue;
      sheetObstacles.push({ minX: f.x - 12, minY: f.y - 12, maxX: f.x + 12, maxY: f.y + 12 });
    }
    for (const w of spec.sch.wires) {
      if ((w.sheet ?? defaultSheet) !== sheetName || w.points.length < 2) continue;
      for (let wi = 0; wi + 1 < w.points.length; wi += 1) {
        const [wx1, wy1] = w.points[wi]!;
        const [wx2, wy2] = w.points[wi + 1]!;
        sheetObstacles.push({
          minX: Math.min(wx1, wx2) - 4,
          minY: Math.min(wy1, wy2) - 4,
          maxX: Math.max(wx1, wx2) + 4,
          maxY: Math.max(wy1, wy2) + 4
        });
      }
    }
    const resolvedOfflineAttrs = resolveNonOverlappingSchAttrs(
      rawAttrItems,
      new Map([[sheetName, sheetObstacles]])
    );
    const resolvedAttrByRef = new Map<
      string,
      { des?: SchAttrItemForAvoidance; name?: SchAttrItemForAvoidance }
    >();
    for (const item of resolvedOfflineAttrs) {
      const entry = resolvedAttrByRef.get(item.designator) ?? {};
      if (item.key === "Designator") entry.des = item;
      else entry.name = item;
      resolvedAttrByRef.set(item.designator, entry);
    }

    for (const place of sheetPlaces) {
      const comp = compByRef.get(place.ref);
      if (!comp) continue;
      const pins = resolveSymbolPins(comp.symbol, comp.customPins);
      const symKey = `${comp.symbol}:${comp.customPins ? comp.ref : "preset"}`;
      const symbolUuid = deterministicUuid(`sym:${symKey}`);
      const deviceUuid = deterministicUuid(`dev:${comp.device ?? comp.symbol}:${comp.footprint}`);
      if (!embeddedSymbols.has(symbolUuid)) {
        embeddedSymbols.set(symbolUuid, { title: comp.symbol, pins });
      }

      const compId = deterministicUuid(`sch_comp:${sheetName}:${comp.ref}`);
      const fallbackPos = computeSchAttrPositions(place.x, place.y, pins, place.rotation ?? 0);
      const resolvedPair = resolvedAttrByRef.get(comp.ref);
      const desPos = resolvedPair?.des ?? {
        x: fallbackPos.designator.x,
        y: fallbackPos.designator.y,
        align: fallbackPos.designator.align
      };
      const namePos = resolvedPair?.name ?? {
        x: fallbackPos.name.x,
        y: fallbackPos.name.y,
        align: fallbackPos.name.align
      };
      const cleanName = formatCleanDisplayName(comp.value, comp.device, comp.ref);
      mainLines.push(
        serializeV3LogRecord(
          { type: "COMPONENT", ticket: nextTicket(), id: compId },
          {
            partId: "part_1",
            x: roundCoord(place.x),
            y: roundCoord(place.y),
            rotation: roundCoord(place.rotation ?? 0),
            isMirror: place.isMirror === true,
            attrs: {
              Footprints: "[]",
              Devices: "[]",
              DeviceName: JSON.stringify({
                uuid: deviceUuid,
                name: comp.device ?? comp.symbol,
                source: ""
              }),
              FootprintName: comp.footprint,
              pinClass: {},
              differentialPairClass: {},
              Symbols: "[]"
            },
            zIndex: ticket,
            yAxisDirection: "up"
          }
        )
      );
      mainLines.push(
        serializeV3LogRecord(
          { type: "ATTR", ticket: nextTicket(), id: `${compId}_sym` },
          { parentId: compId, key: "Symbol", value: symbolUuid, valueVisible: false, yAxisDirection: "up" }
        )
      );
      mainLines.push(
        serializeV3LogRecord(
          { type: "ATTR", ticket: nextTicket(), id: `${compId}_dev` },
          { parentId: compId, key: "Device", value: deviceUuid, valueVisible: false, yAxisDirection: "up" }
        )
      );
      mainLines.push(
        serializeV3LogRecord(
          { type: "ATTR", ticket: nextTicket(), id: `${compId}_des` },
          {
            parentId: compId,
            key: "Designator",
            value: comp.ref,
            x: desPos.x,
            y: desPos.y,
            rotation: 0,
            align: desPos.align,
            valueVisible: true,
            yAxisDirection: "up"
          }
        )
      );
      mainLines.push(
        serializeV3LogRecord(
          { type: "ATTR", ticket: nextTicket(), id: `${compId}_name` },
          {
            parentId: compId,
            key: "Name",
            value: cleanName,
            x: namePos.x,
            y: namePos.y,
            rotation: 0,
            align: namePos.align,
            valueVisible: true,
            yAxisDirection: "up"
          }
        )
      );
      mainLines.push(
        serializeV3LogRecord(
          { type: "ATTR", ticket: nextTicket(), id: `${compId}_val` },
          { parentId: compId, key: "Value", value: cleanName, valueVisible: false, yAxisDirection: "up" }
        )
      );
      mainLines.push(
        serializeV3LogRecord(
          { type: "ATTR", ticket: nextTicket(), id: `${compId}_fp` },
          { parentId: compId, key: "Footprint", value: comp.footprint, valueVisible: false, yAxisDirection: "up" }
        )
      );
      if (comp.lcsc) {
        mainLines.push(
          serializeV3LogRecord(
            { type: "ATTR", ticket: nextTicket(), id: `${compId}_lcsc` },
            { parentId: compId, key: "Supplier Part", value: comp.lcsc, valueVisible: false, yAxisDirection: "up" }
          )
        );
      }
    }
  }

  // 2. 电源/地（docType: 18）与网络端口（docType: 19）特殊器件
  //    skeletonOnly 模式下全部交由 Session 1 客户端官方 API（addNetFlag / createNetPort）原生实例化，
  //    绝不离线伪造合成 Device UUID，避免客户端打开报「以下元件的 器件 属性有误」导致保存失败与 PCB 阻断。
  const sheetFlags = skeletonOnly
    ? []
    : (spec.sch.flags ?? []).filter((f) => (f.sheet ?? defaultSheet) === sheetName);
  for (let i = 0; i < sheetFlags.length; i += 1) {
    const flag = sheetFlags[i]!;
    const specialDocType: 18 | 19 = flag.kind === "port" ? 19 : 18;
    const title =
      flag.kind === "port"
        ? `Port-${flag.net}`
        : flag.kind === "ground"
          ? `Ground-${flag.net}`
          : `Power-${flag.net}`;
    const symbolUuid = deterministicUuid(`special_sym:${specialDocType}:${title}`);
    const deviceUuid = deterministicUuid(`special_dev:${specialDocType}:${title}`);
    if (!embeddedSymbols.has(symbolUuid)) {
      embeddedSymbols.set(symbolUuid, {
        title,
        pins: [{ number: "1", name: flag.net, x: 0, y: 0, rotation: 0, length: 0 }],
        specialKind: flag.kind
      });
    }

    const flagId = deterministicUuid(`sch_flag:${sheetName}:${i}:${flag.net}:${flag.x}:${flag.y}`);
    const flagRot = ((flag.rotation ?? 0) % 360 + 360) % 360;
    const labelOffset =
      flag.kind === "power"
        ? { x: roundCoord(flag.x), y: roundCoord(flag.y + 15), align: "CENTER_BOTTOM" }
        : flag.kind === "ground"
          ? { x: roundCoord(flag.x), y: roundCoord(flag.y - 22), align: "CENTER_TOP" }
          : flagRot === 180
            ? { x: roundCoord(flag.x - 32), y: roundCoord(flag.y), align: "RIGHT_MIDDLE" }
            : flagRot === 90
              ? { x: roundCoord(flag.x + 12), y: roundCoord(flag.y + 16), align: "LEFT_MIDDLE" }
              : flagRot === 270
                ? { x: roundCoord(flag.x + 12), y: roundCoord(flag.y - 16), align: "LEFT_MIDDLE" }
                : { x: roundCoord(flag.x + 32), y: roundCoord(flag.y), align: "LEFT_MIDDLE" };

    mainLines.push(
      serializeV3LogRecord(
        { type: "COMPONENT", ticket: nextTicket(), id: flagId },
        {
          partId: "part_1",
          x: roundCoord(flag.x),
          y: roundCoord(flag.y),
          rotation: roundCoord(flag.rotation ?? 0),
          isMirror: false,
          attrs: {
            Footprints: "[]",
            Devices: "[]",
            DeviceName: null,
            FootprintName: null
          },
          zIndex: ticket,
          yAxisDirection: "up"
        }
      )
    );
    mainLines.push(
      serializeV3LogRecord(
        { type: "ATTR", ticket: nextTicket(), id: `${flagId}_sym` },
        { parentId: flagId, key: "Symbol", value: symbolUuid, valueVisible: false, yAxisDirection: "up" }
      )
    );
    mainLines.push(
      serializeV3LogRecord(
        { type: "ATTR", ticket: nextTicket(), id: `${flagId}_dev` },
        { parentId: flagId, key: "Device", value: deviceUuid, valueVisible: false, yAxisDirection: "up" }
      )
    );
    mainLines.push(
      serializeV3LogRecord(
        { type: "ATTR", ticket: nextTicket(), id: `${flagId}_name` },
        {
          parentId: flagId,
          key: "Name",
          value: flag.net,
          x: labelOffset.x,
          y: labelOffset.y,
          rotation: 0,
          align: labelOffset.align,
          valueVisible: flag.kind !== "ground",
          yAxisDirection: "up"
        }
      )
    );
    mainLines.push(
      serializeV3LogRecord(
        { type: "ATTR", ticket: nextTicket(), id: `${flagId}_gnet` },
        { parentId: flagId, key: "Global Net Name", value: flag.net, valueVisible: false, yAxisDirection: "up" }
      )
    );
  }

  // 3. 导线（skeletonOnly 模式下由 Session 1 的 sch_SourcePrimitiveWire.add 放置）
  if (!skeletonOnly) {
    const sheetWires = spec.sch.wires.filter((w) => (w.sheet ?? defaultSheet) === sheetName);
    for (let wi = 0; wi < sheetWires.length; wi += 1) {
      const wire = sheetWires[wi]!;
      const wireId = deterministicUuid(`sch_wire:${sheetName}:${wi}`);
      mainLines.push(
        serializeV3LogRecord(
          { type: "WIRE", ticket: nextTicket(), id: wireId },
          { zIndex: ticket }
        )
      );
      let midX = 0;
      let midY = 0;
      for (let pi = 0; pi + 1 < wire.points.length; pi += 1) {
        const [x1, y1] = wire.points[pi]!;
        const [x2, y2] = wire.points[pi + 1]!;
        if (pi === 0) {
          midX = roundCoord((x1 + x2) / 2);
          midY = roundCoord((y1 + y2) / 2);
        }
        mainLines.push(
          serializeV3LogRecord(
            { type: "LINE", ticket: nextTicket(), id: deterministicUuid(`sch_line:${sheetName}:${wi}:${pi}`) },
            {
              fillColor: null,
              fillStyle: null,
              strokeColor: null,
              strokeStyle: null,
              strokeWidth: null,
              startX: roundCoord(x1),
              startY: roundCoord(y1),
              endX: roundCoord(x2),
              endY: roundCoord(y2),
              lineGroup: wireId,
              yAxisDirection: "up"
            }
          )
        );
      }
      if (wire.net) {
        mainLines.push(
          serializeV3LogRecord(
            { type: "ATTR", ticket: nextTicket(), id: `${wireId}_net` },
            {
              parentId: wireId,
              key: "NET",
              value: wire.net,
              x: midX,
              y: midY,
              keyVisible: false,
              valueVisible: false,
              yAxisDirection: "up"
            }
          )
        );
      }
    }
  }

  // 4. 严格按嘉立创官方容器块序拼装：先全部嵌入式库文档（Drawing-Symbol_A4 + SYMBOL），最后主文档 SCH_PAGE
  const prefixLines: string[] = [
    ...buildA4FrameEmbeddedDocs(frameSymbolUuid, frameDeviceUuid, clientId, frameSource)
  ];
  for (const [symbolUuid, sym] of embeddedSymbols.entries()) {
    prefixLines.push(...buildEmbeddedSymbolDoc(symbolUuid, sym.title, sym.pins, sym.specialKind));
  }

  return `${[...prefixLines, ...mainLines].join("\n")}\n`;
}

function buildPcbContent(
  spec: DesignSpec,
  pcbTitle: string,
  pcbUuid: string,
  boardUuid: string,
  clientId: string,
  compByRef: ReadonlyMap<string, DesignComponentSpec>,
  skeletonOnly = false
): string {
  const preamble = buildOfficialPcbPreambleLines({
    pcbUuid,
    pcbTitle,
    boardUuid,
    clientId,
    layersCount: spec.board.layers ?? 2
  });
  const mainLines: string[] = [...preamble.lines];
  let ticket = preamble.maxTicket + 1;
  const nextTicket = (): number => ticket++;

  // 非空网络表声明（官方 preamble 已含必填空网络 ""）
  for (const net of Object.keys(spec.nets)) {
    if (!net) continue;
    mainLines.push(
      serializeV3LogRecord(
        { type: "NET", ticket: nextTicket(), id: JSON.stringify(["NET", net]) },
        {
          netType: null,
          specialColor: null,
          retLine: true,
          differentialName: null,
          isPositiveNet: false,
          equalLengthGroupName: null
        }
      )
    );
  }

  // 反查每个 REF.PIN 所属网络
  const netByRefPin = new Map<string, string>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    for (const member of members) {
      netByRefPin.set(member, netName);
    }
  }

  // 客户端会保留但忽略 R 末尾的半径参数，圆角改用四段原生逆时针圆弧。
  const originX = roundCoord(spec.board.originXMil ?? 0);
  const originY = roundCoord(spec.board.originYMil ?? 0);
  const radius = boardCornerRadiusMil(spec);
  const widthMil = mmToMil(spec.board.widthMm);
  const heightMil = mmToMil(spec.board.heightMm);
  const maxY = roundCoord(originY + heightMil);
  const maxX = roundCoord(originX + widthMil);
  const left = roundCoord(originX + radius), right = roundCoord(maxX - radius);
  const bottom = roundCoord(originY + radius), top = roundCoord(maxY - radius);
  const outlinePath = radius ? [
    left, originY, "L", right, originY, "ARC", 90, maxX, bottom,
    "L", maxX, top, "ARC", 90, right, maxY,
    "L", left, maxY, "ARC", 90, originX, top,
    "L", originX, bottom, "ARC", 90, left, originY
  ] : ["R", originX, maxY, widthMil, heightMil, 0, 0];

  mainLines.push(
    serializeV3LogRecord(
      { type: "POLY", ticket: nextTicket(), id: deterministicUuid(`pcb_outline:${pcbTitle}`) },
      {
        partitionId: "",
        groupId: 0,
        netName: "",
        layerId: 11,
        width: 10,
        path: outlinePath,
        locked: false,
        zIndex: -1,
        polyType: "BOARD_OUTLINE"
      }
    )
  );

  if (skeletonOnly) {
    return `${mainLines.join("\n")}\n`;
  }

  // 收集嵌入式 FOOTPRINT 子文档（官方格式要求置于主文档 PCB 之前）
  const embeddedFootprints = new Map<
    string,
    { readonly title: string; readonly pads: readonly DesignPadSpec[] }
  >();

  for (const place of spec.pcb?.place ?? []) {
    const comp = compByRef.get(place.ref);
    if (!comp) continue;
    const pads = resolveFootprintPads(comp.footprint, comp.customPads);
    const fpKey = `${comp.footprint}:${comp.customPads ? comp.ref : "preset"}`;
    const footprintUuid = deterministicUuid(`fp:${fpKey}`);
    if (!embeddedFootprints.has(footprintUuid)) {
      embeddedFootprints.set(footprintUuid, { title: comp.footprint, pads });
    }

    const compId = deterministicUuid(`pcb_comp:${pcbTitle}:${comp.ref}`);
    const layerId = place.layer === "bottom" ? 2 : 1;
    const silkLayerId = place.layer === "bottom" ? 4 : 3;
    let maxPadY = 20;
    for (const p of pads) {
      const topEdge = Math.abs(p.y) + p.height / 2;
      if (topEdge > maxPadY) maxPadY = topEdge;
    }

    mainLines.push(
      serializeV3LogRecord(
        { type: "COMPONENT", ticket: nextTicket(), id: compId },
        {
          partitionId: "",
          groupId: 0,
          layerId,
          x: roundCoord(place.xMil),
          y: roundCoord(place.yMil),
          angle: roundCoord(place.angle ?? 0),
          attrs: {
            FootprintName: JSON.stringify({
              uuid: footprintUuid,
              name: comp.footprint,
              source: ""
            })
          },
          locked: place.locked === true,
          zIndex: -1,
          pinSwap: false,
          footprintPrimitives: true
        }
      )
    );
    mainLines.push(
      serializeV3LogRecord(
        { type: "ATTR", ticket: nextTicket(), id: `${compId}_fp` },
        { parentId: compId, key: "Footprint", value: footprintUuid, valueVisible: false }
      )
    );
    mainLines.push(
      serializeV3LogRecord(
        { type: "ATTR", ticket: nextTicket(), id: `${compId}_des` },
        {
          parentId: compId,
          key: "Designator",
          value: comp.ref,
          layerId: silkLayerId,
          x: roundCoord(place.xMil),
          y: roundCoord(place.yMil + maxPadY + 26),
          fontSize: 32,
          lineWidth: 5,
          valueVisible: true
        }
      )
    );
    mainLines.push(
      serializeV3LogRecord(
        { type: "ATTR", ticket: nextTicket(), id: `${compId}_val` },
        { parentId: compId, key: "Value", value: comp.value, valueVisible: false }
      )
    );

    // PAD_NET 绑定每个焊盘的网络名
    for (let i = 0; i < pads.length; i += 1) {
      const pad = pads[i]!;
      const padNet = netByRefPin.get(`${comp.ref}.${pad.number}`);
      if (!padNet) continue;
      const padNetId = JSON.stringify(["PAD_NET", compId, pad.number, `pad_${i + 1}`]);
      mainLines.push(
        serializeV3LogRecord(
          { type: "PAD_NET", ticket: nextTicket(), id: padNetId },
          { padNet }
        )
      );
    }
  }

  // 走线（LINE）
  for (let ti = 0; ti < (spec.pcb?.tracks ?? []).length; ti += 1) {
    const trk = spec.pcb!.tracks![ti]!;
    const layerId = resolvePcbLayerId(trk.layer);
    for (let pi = 0; pi + 1 < trk.points.length; pi += 1) {
      const [x1, y1] = trk.points[pi]!;
      const [x2, y2] = trk.points[pi + 1]!;
      mainLines.push(
        serializeV3LogRecord(
          { type: "LINE", ticket: nextTicket(), id: deterministicUuid(`pcb_trk:${ti}:${pi}`) },
          {
            partitionId: "",
            groupId: 0,
            netName: trk.net,
            layerId,
            startX: roundCoord(x1),
            startY: roundCoord(y1),
            endX: roundCoord(x2),
            endY: roundCoord(y2),
            width: roundCoord(trk.widthMil),
            locked: trk.locked === true,
            zIndex: -1
          }
        )
      );
    }
  }

  // 过孔（VIA）
  for (let vi = 0; vi < (spec.pcb?.vias ?? []).length; vi += 1) {
    const via = spec.pcb!.vias![vi]!;
    mainLines.push(
      serializeV3LogRecord(
        { type: "VIA", ticket: nextTicket(), id: deterministicUuid(`pcb_via:${vi}`) },
        {
          partitionId: "",
          groupId: 0,
          netName: via.net,
          ruleName: "viaSize",
          centerX: roundCoord(via.xMil),
          centerY: roundCoord(via.yMil),
          holeDiameter: roundCoord(via.holeMil),
          viaDiameter: roundCoord(via.diameterMil),
          viaType: "NORMAL",
          topSolderExpansion: null,
          bottomSolderExpansion: null,
          unusedInnerLayers: [],
          locked: via.locked === true,
          zIndex: -1
        }
      )
    );
  }

  // 严格按官方容器块序：嵌入式 FOOTPRINT 子文档在前，PCB 主文档在最后
  const prefixLines: string[] = [];
  for (const [fpUuid, fp] of embeddedFootprints.entries()) {
    prefixLines.push(...buildEmbeddedFootprintDoc(fpUuid, fp.title, fp.pads));
  }

  return `${[...prefixLines, ...mainLines].join("\n")}\n`;
}

export interface WrittenSkeletonInfo {
  readonly projectDir: string;
  readonly manifestPath: string;
  readonly schematicTitle: string;
  readonly schematicUuid: string;
  readonly pcbTitle: string;
  readonly pcbUuid: string;
  readonly sheetNames: readonly string[];
}

/** 校验并物化 DesignSpec（执行 autoWire + autoPlace，返回确定性规范） */
export function materializeDesignSpec(
  rawSpec: unknown, trials?: NonNullable<Eprj3PlanReport["placementTrials"]>[number][]
): DesignSpec {
  return materializeValidated(validateDesignSpec(rawSpec), trials);
}

function materializeValidated(
  validated: DesignSpec, trials?: NonNullable<Eprj3PlanReport["placementTrials"]>[number][]
): DesignSpec {
  return autoPlacePcb(autoWireSchematic(autoPlaceSchematic(validated)), trials);
}

/** 仅运行 DesignSpec 校验、自动连线/布局物化、双尺度几何解析与写盘前连通性预检，绝不触碰磁盘 */
export function planDesignSpec(rawSpec: unknown): Eprj3PlanReport {
  const validated = validateDesignSpec(rawSpec);
  const pcb = validated.pcb;
  // 部分锁定的双层试布先检查固定接口。反向插拔通道会挤开其他器件，产生无效的邻近约束和布线诊断。
  if (pcb?.autoPlace && pcb.edgeAccess?.length && pcb.place.length < validated.components.length) {
    const errors = checkEdgeAccess(validated, true);
    if (errors.length) return { ok: false, projectName: validated.projectName, errors, warnings: [], resolvedPins: {}, resolvedPads: {} };
  }
  const trials: NonNullable<Eprj3PlanReport["placementTrials"]>[number][] = [];
  const spec = materializeValidated(validated, trials);
  return checkMaterializedDesign(rawSpec, spec, trials);
}

export function checkMaterializedDesign(
  rawSpec: unknown, spec: DesignSpec, trials: NonNullable<Eprj3PlanReport["placementTrials"]>, requirePinDeclarations = true
): Eprj3PlanReport {
  const checked = runPrewriteConnectivityGate(spec, requirePinDeclarations);
  const selected = trials.find((trial) => trial.selected);
  if (!selected || (!selected.unroutedNets.length && !selected.drcErrors.length)) {
    return trials.length ? { ...checked, placementTrials: trials } : checked;
  }
  const failed = selected.unroutedNets;
  const highMinFailed = failed.filter((net) => {
    const rules = typeof spec.pcb?.autoPlace === "object" ? spec.pcb.autoPlace.trackRules ?? [] : [];
    return rules.some((r) => r.nets.includes(net) && r.minMil >= 16);
  });
  const report: Eprj3PlanReport = { ...checked, ok: false, placementTrials: trials, errors: [...checked.errors, {
    code: "PRE020", severity: "error", fieldPath: "pcb",
    message: `选中布局试布未通过：${[failed.join("、"), selected.drcErrors[0]].filter(Boolean).join("；")}。已拦截构建。`,
    fixHint: selected.drcErrors.some((error) => error.startsWith("D004"))
      ? "核对 D004 焊盘间距和工艺要求。同封装内部冲突无法通过平移解决，应复核封装或换型，不得擅自降低指定间距（若用户未指定更高值且封装固有净距满足 >= 6.5 mil 工艺下限，可核对 routeClearanceMil）。"
      : highMinFailed.length > 0
        ? `未布通网络 ${highMinFailed.join("、")} 的 trackRules.minMil >= 16 mil。优先检查细间距焊盘出线方向，调整附近未锁定器件或增加布线空间。不得为通过试布下调用户、工艺或电气下限；自主设定的线宽需依据电流、铜厚及压降复核后再调整。`
        : "检查板边出线空间和布局，保持电气下限，用 draftId + patch 修订后重试布。"
  }] };
  // 对锁定板边件只做一次对照试算，不改变原计划或锁定坐标。
  if (failed.length && spec.pcb?.edgeAccess?.length) {
    const access = spec.pcb.edgeAccess.find((edge) => failed.some((net) =>
      spec.nets[net]?.some((pin) => pin.startsWith(edge.ref + "."))));
    const source = validateDesignSpec(rawSpec);
    const part = source.pcb?.place.find((p) => p.ref === access?.ref);
    if (access && part?.locked && source.pcb) {
      const mouth = footprintPadToPcb(pcbPoint(part.xMil, part.yMil), pcbPoint(access.mouthXMil, access.mouthYMil),
        part.angle ?? 0, part.layer === "bottom" ? 2 : 1);
      const x = mouth.x - (spec.board.originXMil ?? 0), y = mouth.y - (spec.board.originYMil ?? 0);
      const inset = { left: x, right: mmToMil(spec.board.widthMm) - x, bottom: y, top: mmToMil(spec.board.heightMm) - y }[access.edge];
      const step = Math.min(Math.floor(access.maxInsetMil - inset), Math.ceil(VIA_DIAMETER_MIL / 5) * 5);
      if (step <= 0) return report;
      const xMil = part.xMil + ({ left: step, right: -step, top: 0, bottom: 0 })[access.edge];
      const yMil = part.yMil + ({ left: 0, right: 0, top: -step, bottom: step })[access.edge];
      const place = source.pcb.place.map((p) => p === part ? { ...p, xMil, yMil } : p);
      const alternatives: (typeof trials)[number][] = [];
      const alt = materializeDesignSpec({ ...source, pcb: { ...source.pcb, place } }, alternatives);
      const best = alternatives.find((trial) => trial.selected);
      if (best && !best.unroutedNets.length && !best.drcErrors.length &&
          runPrewriteConnectivityGate(alt, requirePinDeclarations).ok) {
        return { ...report, errors: [...checked.errors, {
          code: "PRE020", severity: "error", ref: part.ref, fieldPath: "pcb.place",
          message: `原布局未布通 ${failed.join("、")}。锁定板边件 ${part.ref} 向板内平移 ${step} mil 的对照试布无断网，未修改原落点。`,
          fixHint: `先核对机械要求和锁定来源。用户指定位置不可擅改；若为自主布局且满足插拔要求，可将该件改为 (${xMil}, ${yMil}) mil，保留其余 place 条目并重新预检。电路变更后须重试布。`
        }] };
      }
    }
  }
  return report;
}

/** 原理图标题在目录和配置文件名中重复出现，给暂存、发布副本及客户端后缀留空间。 */
export function sanitizeProjectSegment(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .replace(/[/\\:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[.\s_]+/, "")
    .slice(0, 64)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/[.\s_]+$/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned;
}

async function writeProjectFiles(
  workspaceRoot: string,
  spec: DesignSpec,
  projectDirInput: string,
  skeletonOnly: boolean
): Promise<WrittenSkeletonInfo> {
  const projectDir = await resolveSafeWritePath(workspaceRoot, projectDirInput);
  const manifestRel = `${spec.projectName}.eprj3`;
  const manifestAbs = await resolveSafeWritePath(workspaceRoot, join(projectDir, manifestRel));

  const schematicTitle = sanitizeProjectSegment(spec.schematicTitle, "Schematic1");
  const pcbTitle = sanitizeProjectSegment(spec.pcbTitle, "PCB1");
  const rawSheets = spec.sheets && spec.sheets.length > 0 ? spec.sheets : ["P1"];
  // 图页名也是器件、导线和跨页端口的关联键，不能静默截断后再按原名查找。
  const sheetNames = rawSheets.map((s, idx) => {
    if (s !== sanitizeProjectSegment(s, `P${idx + 1}`)) {
      throw new Error(`图页名不适合作为文件名，请同步修改 sheets[${idx}] 及其引用（最长 64 个字符）`);
    }
    return s;
  });
  if (new Set(sheetNames.map(s => s.toLowerCase())).size !== sheetNames.length) {
    throw new Error("图页名称重复（不区分大小写），禁止覆盖图页");
  }

  const salt = skeletonOnly ? randomBytes(8).toString("hex") : "";
  const ownerUuid = deterministicUuid(`owner:lineda:${salt}`, 32);
  const clientId = deriveClientId(ownerUuid);
  const boardUuid = deterministicUuid(`board:${spec.projectName}:${salt}`);
  const schematicUuid = deterministicUuid(`schematic:${spec.projectName}:${schematicTitle}:${salt}`);
  const pcbUuid = deterministicUuid(`pcb:${spec.projectName}:${pcbTitle}:${salt}`);
  const now = Date.now();
  const isoNow = new Date(now).toISOString().replace("T", " ").slice(0, 19);
  const compByRef = new Map(spec.components.map((c) => [c.ref, c]));

  const sheetsProfile: Record<
    string,
    {
      readonly uuid: string;
      readonly title: string;
      readonly schematic_uuid: string;
      readonly zIndex: number;
      readonly source: string;
      readonly version: string;
      readonly updateTime: number;
    }
  > = {};
  const sheetFilesToWrite: { readonly relPath: string; readonly content: string }[] = [];

  for (let si = 0; si < sheetNames.length; si += 1) {
    const sheetName = sheetNames[si]!;
    const sheetUuid = deterministicUuid(`sheet:${spec.projectName}:${schematicTitle}:${sheetName}:${salt}`);
    sheetsProfile[sheetUuid] = {
      uuid: sheetUuid,
      title: sheetName,
      schematic_uuid: schematicUuid,
      zIndex: si + 1,
      source: "",
      version: String(now),
      updateTime: now
    };
    const content = buildSheetContent(
      spec,
      schematicTitle,
      schematicUuid,
      sheetName,
      sheetUuid,
      clientId,
      ownerUuid,
      si + 1,
      sheetNames.length,
      compByRef,
      skeletonOnly
    );
    sheetFilesToWrite.push({
      relPath: `sch/${schematicTitle}/${sheetName}.esch2`,
      content
    });
  }

  const ecfgContent = buildSchematicEcfgContent(schematicUuid, schematicTitle, boardUuid, clientId);
  const pcbContent = buildPcbContent(spec, pcbTitle, pcbUuid, boardUuid, clientId, compByRef, skeletonOnly);

  // 严格对齐嘉立创官方 templates/project-index.eprj3 清单结构（零冗余字段、panels 默认为空对象）
  const manifestObj = {
    name: spec.projectName,
    owner_uuid: ownerUuid,
    creator_uuid: ownerUuid,
    created_at: isoNow,
    updated_at: isoNow,
    modifier_uuid: ownerUuid,
    content: "",
    archive: false,
    cbb_project: 0,
    thumb: "",
    ticket: 1,
    g_ticket: 1,
    boards: [],
    block_symbol_attrs_groups: {},
    default_sheet: "",
    branch_uuid: "",
    pcb_count: 1,
    format: "folder",
    profile: {
      boards: {
        [boardUuid]: {
          uuid: boardUuid,
          title: "Board1",
          zIndex: 1
        }
      },
      schematics: {
        [schematicUuid]: {
          uuid: schematicUuid,
          name: schematicTitle,
          board: boardUuid,
          source: "",
          version: String(now),
          updateTime: now
        }
      },
      sheets: sheetsProfile,
      pcbs: {
        [pcbUuid]: {
          uuid: pcbUuid,
          title: pcbTitle,
          board: boardUuid,
          parent_uuid: "",
          source: "",
          version: String(now),
          updateTime: now
        }
      },
      panels: {},
      blockSymbols: {},
      owner: { uuid: ownerUuid },
      simSchematics: {},
      simulations: {}
    },
    config: {
      defaultSheet: "",
      settings: {}
    }
  };

  // 安全落盘全部文件
  await mkdir(projectDir, { recursive: true });
  await writeFile(manifestAbs, `${JSON.stringify(manifestObj, null, 2)}\n`, { encoding: "utf-8", flag: "wx" });

  const ecfgAbs = await resolveSafeWritePath(projectDir, `sch/${schematicTitle}/${schematicTitle}.ecfg`);
  await mkdir(dirname(ecfgAbs), { recursive: true });
  await writeFile(ecfgAbs, ecfgContent, "utf-8");

  const evarAbs = await resolveSafeWritePath(projectDir, `sch/${schematicTitle}/${schematicTitle}.evar`);
  await writeFile(evarAbs, "", "utf-8");

  for (const sf of sheetFilesToWrite) {
    const abs = await resolveSafeWritePath(projectDir, sf.relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, sf.content, "utf-8");
  }

  const pcbAbs = await resolveSafeWritePath(projectDir, `pcb/${pcbTitle}.epcb2`);
  await mkdir(dirname(pcbAbs), { recursive: true });
  await writeFile(pcbAbs, pcbContent, "utf-8");
  if (!skeletonOnly) {
    const project = await loadEprj3Project(workspaceRoot, projectDir);
    const board = project.pcbs[0];
    const labels = planPcbDesignators(project, spec);
    if (board && labels.length) {
      const index = board.logFile.documents.indexOf(board.mainDoc);
      await writeFile(pcbAbs, appendRecordsToDocument(board.logFile, index, labels), "utf-8");
    }
  }

  return {
    projectDir,
    manifestPath: manifestAbs,
    schematicTitle,
    schematicUuid,
    pcbTitle,
    pcbUuid,
    sheetNames
  };
}

/** 写入官方两阶段客户端实例化用的标准骨架工程（含 A4 图框、port、完整 PCB 层栈/规则与板框，无占位空壳封装） */
export async function buildClientSkeletonProject(
  workspaceRoot: string,
  spec: DesignSpec,
  options: Eprj3BuildOptions & { readonly projectDir: string }
): Promise<WrittenSkeletonInfo> {
  return writeProjectFiles(workspaceRoot, spec, options.projectDir, true);
}

/** 将 DesignSpec 确定性构建为 `.eprj3` 文件夹工程（离线矢量模式），并在落盘后回读摘要校验 */
export async function buildEprj3Project(
  workspaceRoot: string,
  rawSpec: unknown,
  options: Eprj3BuildOptions
): Promise<Eprj3BuildResult> {
  const trials: NonNullable<Eprj3PlanReport["placementTrials"]>[number][] = [];
  const spec = materializeDesignSpec(rawSpec, trials);
  const plan = checkMaterializedDesign(rawSpec, spec, trials, false);
  const projectDir = options.projectDir === undefined
    ? await newProjectOutputDir(workspaceRoot, spec.projectName)
    : await resolveSafeWritePath(workspaceRoot, options.projectDir);

  if (options.planOnly === true || !plan.ok) {
    return {
      ok: plan.ok,
      written: false,
      projectDir,
      plan
    };
  }

  const { loaded } = await publishEprj3Build(workspaceRoot, projectDir,
    options.projectDir !== undefined && options.overwrite === true,
    (stagedProject) => writeProjectFiles(workspaceRoot, spec, stagedProject, false));
  const summary = summarizeLoadedProject(loaded);

  return {
    ok: true,
    written: true,
    projectDir: loaded.projectDir,
    manifestPath: loaded.manifestPath,
    plan,
    summary,
    instantiationMode: "offline"
  };
}
