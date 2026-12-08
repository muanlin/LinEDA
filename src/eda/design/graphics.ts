/**
 * LinEDA - 嘉立创EDA V4.1 标准模板与矢量符号/封装图形生成器 (graphics)
 *
 * 对齐嘉立创官方 `easyeda-eprj3-skill` 规范：
 * - 提供标准 `<schematic>.ecfg`、A4 原理图图框（`Drawing-Symbol_A4`, 1170×825）、
 *   以及完整 JLCPCB 2/4 层 PCB 层栈/设计规则/自动布线规则模板；
 * - 为离线回退模式的嵌入式 `SYMBOL` 与 `FOOTPRINT` 自动生成真实可读的矢量本体图形、
 *   电源上杆/地三横杠/端口旗标框、顶层丝印外框（`layerId: 3`）、1 脚圆点标识与 Courtyard（`layerId: 48`），
 *   彻底杜绝空壳符号与无丝印裸焊盘。
 */

import type { DesignPadSpec, DesignPinSpec } from "../../contracts/services/eda.ts";
import { serializeV3LogRecord } from "../eprj3/log-codec.ts";
import { roundCoord } from "../eprj3/units.ts";
import { buildOfficialA4FrameDocs, buildOfficialA4SheetRecords } from "./frame-a4.ts";
import { buildOfficialPcbPreambleLines } from "./pcb-preamble.ts";

export interface SymbolGraphicRecord {
  readonly type: "RECT" | "POLY" | "CIRCLE";
  readonly body: Record<string, unknown>;
}

/** 生成标准原理图配置文件 `<schematicName>.ecfg` */
export function buildSchematicEcfgContent(
  schematicUuid: string,
  schematicTitle: string,
  boardUuid: string,
  clientId: string
): string {
  const now = Date.now();
  const lines = [
    serializeV3LogRecord(
      { type: "DOCHEAD", ticket: 1 },
      {
        docType: "SCH",
        client: clientId,
        uuid: schematicUuid,
        updateTime: now,
        version: String(now),
        editVersion: "2.3.0",
        user: {}
      }
    ),
    serializeV3LogRecord(
      { type: "META", ticket: 1, id: "META" },
      { title: schematicTitle, source: "", board: boardUuid, zIndex: null }
    ),
    serializeV3LogRecord(
      { type: "RULE", ticket: 2, id: JSON.stringify(["RULE", "TRACK", "copperThickness1oz"]) },
      {
        ruleState: "DEFAULT",
        ruleContext: {
          unit: "mm",
          track: { isOpen: true, content: [{ layerId: 1, stroDef: 0.254, stroMax: 2.54, stroMin: 0.127 }] }
        }
      }
    ),
    serializeV3LogRecord(
      { type: "RULE", ticket: 3, id: JSON.stringify(["RULE", "TRACK", "copperThickness2oz"]) },
      {
        ruleState: "NORMAL",
        ruleContext: {
          unit: "mm",
          track: { isOpen: true, content: [{ layerId: 1, stroDef: 0.254, stroMax: 2.54, stroMin: 0.203 }] }
        }
      }
    )
  ];
  return `${lines.join("\n")}\n`;
}

/** 生成官方原生 Drawing-Symbol_A4 嵌入文档（SYMBOL + 标题栏 TABLE + DEVICE，须置于 SCH_PAGE 之前） */
export function buildA4FrameEmbeddedDocs(
  frameSymbolUuid: string,
  frameDeviceUuid: string,
  clientId: string,
  source = ""
): string[] {
  return buildOfficialA4FrameDocs({
    symbolUuid: frameSymbolUuid,
    deviceUuid: frameDeviceUuid,
    clientId,
    source
  });
}

/** 在 SCH_PAGE 主文档中放置官方原生 A4 图框组件及全套标题栏属性 */
export function buildA4FrameSheetRecords(
  frameCompId: string,
  frameSymbolUuid: string,
  frameDeviceUuid: string,
  projectName: string,
  sheetName: string,
  nextTicket: () => number,
  schematicName = "Schematic1",
  pageNo = 1,
  pageCount = 1
): string[] {
  return buildOfficialA4SheetRecords({
    frameCompId,
    frameSymbolUuid,
    frameDeviceUuid,
    projectName,
    schematicName,
    sheetName,
    pageNo,
    pageCount,
    nextTicket
  });
}

/** 为离线嵌入式 SYMBOL 文档生成标准本体矢量图形（彻底消除空壳符号） */
export function buildSymbolVectorGraphics(
  symbolTitle: string,
  pins: readonly DesignPinSpec[],
  partId: string,
  specialKind?: "power" | "ground" | "port"
): { readonly bbox: readonly [number, number, number, number]; readonly records: readonly SymbolGraphicRecord[] } {
  const baseStyle = {
    partId,
    groupId: "",
    locked: false,
    strokeColor: null,
    strokeStyle: "SOLID",
    fillColor: null,
    strokeWidth: 1,
    fillStyle: "NONE",
    yAxisDirection: "up"
  };

  if (specialKind === "ground") {
    // 经典三横杠接地符号（Y 向上：竖杆向下 0 -> -10，三横杠在 y=-10, -13, -16）
    return {
      bbox: [-10, 0, 10, -18],
      records: [
        {
          type: "POLY",
          body: { ...baseStyle, zIndex: 1, points: [{ x: 0, y: 0 }, { x: 0, y: -10 }], closed: false }
        },
        {
          type: "POLY",
          body: { ...baseStyle, zIndex: 2, points: [{ x: -10, y: -10 }, { x: 10, y: -10 }], closed: false }
        },
        {
          type: "POLY",
          body: { ...baseStyle, zIndex: 3, points: [{ x: -6, y: -13 }, { x: 6, y: -13 }], closed: false }
        },
        {
          type: "POLY",
          body: { ...baseStyle, zIndex: 4, points: [{ x: -2.5, y: -16 }, { x: 2.5, y: -16 }], closed: false }
        }
      ]
    };
  }

  if (specialKind === "power") {
    // 经典电源符号（Y 向上：竖杆向上 0 -> +10，横杠在 y=+10）
    return {
      bbox: [-7, 12, 7, 0],
      records: [
        {
          type: "POLY",
          body: { ...baseStyle, zIndex: 1, points: [{ x: 0, y: 0 }, { x: 0, y: 10 }], closed: false }
        },
        {
          type: "POLY",
          body: { ...baseStyle, zIndex: 2, points: [{ x: -7, y: 10 }, { x: 7, y: 10 }], closed: false }
        }
      ]
    };
  }

  if (specialKind === "port") {
    // 标准网络端口尖头旗标框 (0,0) -> (5,5) -> (26,5) -> (26,-5) -> (5,-5) -> (0,0)
    return {
      bbox: [0, 6, 26, -6],
      records: [
        {
          type: "POLY",
          body: {
            ...baseStyle,
            zIndex: 1,
            points: [
              { x: 0, y: 0 },
              { x: 5, y: 5 },
              { x: 26, y: 5 },
              { x: 26, y: -5 },
              { x: 5, y: -5 },
              { x: 0, y: 0 }
            ],
            closed: true
          }
        }
      ]
    };
  }

  const upper = symbolTitle.trim().toUpperCase();

  // 两脚基础元件专用矢量图形（自适应引脚主轴方向：竖直引脚画竖直本体，水平引脚画水平本体）
  if (pins.length === 2) {
    const p0 = pins[0]!;
    const p1 = pins[1]!;
    const isVertPins = Math.abs(p0.x - p1.x) <= 2 && Math.abs(p0.y - p1.y) > 4;
    if (upper === "RES" || /^R\d|^0[468]0[235]|^1206/.test(upper)) {
      return isVertPins
        ? {
            bbox: [-4, 10, 4, -10],
            records: [
              {
                type: "RECT",
                body: { ...baseStyle, zIndex: 1, dotX1: -4, dotY1: -10, dotX2: 4, dotY2: 10, radiusX: 0, radiusY: 0, rotation: 0 }
              }
            ]
          }
        : {
            bbox: [-10, 4, 10, -4],
            records: [
              {
                type: "RECT",
                body: { ...baseStyle, zIndex: 1, dotX1: -10, dotY1: -4, dotX2: 10, dotY2: 4, radiusX: 0, radiusY: 0, rotation: 0 }
              }
            ]
          };
    }
    if (upper === "CAP" || /^C\d|^CL\d|^CC\d/.test(upper)) {
      return isVertPins
        ? {
            bbox: [-8, 10, 8, -10],
            records: [
              { type: "POLY", body: { ...baseStyle, zIndex: 1, points: [{ x: 0, y: -10 }, { x: 0, y: -3 }], closed: false } },
              { type: "POLY", body: { ...baseStyle, zIndex: 2, points: [{ x: 0, y: 3 }, { x: 0, y: 10 }], closed: false } },
              { type: "POLY", body: { ...baseStyle, zIndex: 3, points: [{ x: -8, y: -3 }, { x: 8, y: -3 }], closed: false, strokeWidth: 2 } },
              { type: "POLY", body: { ...baseStyle, zIndex: 4, points: [{ x: -8, y: 3 }, { x: 8, y: 3 }], closed: false, strokeWidth: 2 } }
            ]
          }
        : {
            bbox: [-10, 8, 10, -8],
            records: [
              { type: "POLY", body: { ...baseStyle, zIndex: 1, points: [{ x: -10, y: 0 }, { x: -3, y: 0 }], closed: false } },
              { type: "POLY", body: { ...baseStyle, zIndex: 2, points: [{ x: 3, y: 0 }, { x: 10, y: 0 }], closed: false } },
              { type: "POLY", body: { ...baseStyle, zIndex: 3, points: [{ x: -3, y: -8 }, { x: -3, y: 8 }], closed: false, strokeWidth: 2 } },
              { type: "POLY", body: { ...baseStyle, zIndex: 4, points: [{ x: 3, y: -8 }, { x: 3, y: 8 }], closed: false, strokeWidth: 2 } }
            ]
          };
    }
    if (upper === "IND" || /^L\d|^SRN|^SWPA|^FXL/.test(upper)) {
      return {
        bbox: [-10, 6, 10, -4],
        records: [
          {
            type: "POLY",
            body: {
              ...baseStyle,
              zIndex: 1,
              points: [
                { x: -10, y: 0 },
                { x: -8, y: 5 },
                { x: -5, y: 0 },
                { x: -2.5, y: 5 },
                { x: 0, y: 0 },
                { x: 2.5, y: 5 },
                { x: 5, y: 0 },
                { x: 7.5, y: 5 },
                { x: 10, y: 0 }
              ],
              closed: false
            }
          }
        ]
      };
    }
    if (upper === "DIODE" || upper === "LED" || /^SS\d|^B\d|^1N/.test(upper)) {
      const kLeft = pins.some((p) => p.name.toUpperCase() === "K" && p.x < 0);
      const triPts = kLeft
        ? [{ x: 6, y: -6 }, { x: 6, y: 6 }, { x: -6, y: 0 }, { x: 6, y: -6 }]
        : [{ x: -6, y: -6 }, { x: -6, y: 6 }, { x: 6, y: 0 }, { x: -6, y: -6 }];
      const barX = kLeft ? -6 : 6;
      return {
        bbox: [-10, 7, 10, -7],
        records: [
          { type: "POLY", body: { ...baseStyle, zIndex: 1, points: triPts, closed: true } },
          { type: "POLY", body: { ...baseStyle, zIndex: 2, points: [{ x: barX, y: -6 }, { x: barX, y: 6 }], closed: false, strokeWidth: 2 } }
        ]
      };
    }
  }

  // 通用 IC / 连接器：依据引脚内端自动推导标准矩形框
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const p of pins) {
    const len = p.length ?? 10;
    const rot = ((p.rotation ?? 0) % 360 + 360) % 360;
    let ix = p.x;
    let iy = p.y;
    if (rot === 0) ix = p.x - len;
    else if (rot === 180) ix = p.x + len;
    else if (rot === 90) iy = p.y - len;
    else if (rot === 270) iy = p.y + len;
    if (ix < minX) minX = ix;
    if (ix > maxX) maxX = ix;
    if (iy < minY) minY = iy;
    if (iy > maxY) maxY = iy;
  }
  if (!Number.isFinite(minX)) {
    minX = -15;
    maxX = 15;
    minY = -10;
    maxY = 10;
  }
  if (maxX - minX < 16) {
    const cx = (minX + maxX) / 2;
    minX = cx - 10;
    maxX = cx + 10;
  }
  const padY = pins.length >= 3 ? 8 : 5;
  const x1 = roundCoord(minX, 2);
  const x2 = roundCoord(maxX, 2);
  const y1 = roundCoord(minY - padY, 2);
  const y2 = roundCoord(maxY + padY, 2);

  return {
    bbox: [x1, y2, x2, y1],
    records: [
      {
        type: "RECT",
        body: {
          ...baseStyle,
          zIndex: 1,
          dotX1: x1,
          dotY1: y1,
          dotX2: x2,
          dotY2: y2,
          radiusX: 0,
          radiusY: 0,
          rotation: 0,
          fillColor: "#FFFDF5",
          fillStyle: "SOLID"
        }
      }
    ]
  };
}

/** 为离线嵌入式 FOOTPRINT 文档生成标准顶层丝印框（layerId: 3）、1 脚圆点与 Courtyard（layerId: 48） */
export function buildFootprintSilkAndCourtyardRecords(
  pads: readonly DesignPadSpec[],
  nextTicket: () => number
): string[] {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let pin1: DesignPadSpec | undefined;

  for (const pad of pads) {
    if (!pin1 && (pad.number === "1" || pad.number === "A1B12")) {
      pin1 = pad;
    }
    const hw = pad.width / 2;
    const hh = pad.height / 2;
    if (pad.x - hw < minX) minX = pad.x - hw;
    if (pad.x + hw > maxX) maxX = pad.x + hw;
    if (pad.y - hh < minY) minY = pad.y - hh;
    if (pad.y + hh > maxY) maxY = pad.y + hh;
  }
  if (!Number.isFinite(minX)) {
    minX = -25;
    maxX = 25;
    minY = -15;
    maxY = 15;
  }
  const padMargin = 8;
  const sx1 = roundCoord(minX - padMargin, 2);
  const sx2 = roundCoord(maxX + padMargin, 2);
  const sy1 = roundCoord(minY - padMargin, 2);
  const sy2 = roundCoord(maxY + padMargin, 2);

  const lines: string[] = [];
  // 1. Courtyard / 器件本体外框（layerId: 48）
  lines.push(
    serializeV3LogRecord(
      { type: "POLY", ticket: nextTicket(), id: "fp_courtyard" },
      {
        groupId: 0,
        netName: "",
        layerId: 48,
        width: 2,
        path: [sx1, sy1, "L", sx2, sy1, sx2, sy2, sx1, sy2, sx1, sy1],
        locked: false,
        zIndex: 1,
        polyType: "NORMAL"
      }
    )
  );
  // 2. 顶层丝印外框（layerId: 3, 线宽 6 mil，外扩 8 mil 避让焊盘阻焊开窗）
  lines.push(
    serializeV3LogRecord(
      { type: "POLY", ticket: nextTicket(), id: "fp_silk_outline" },
      {
        groupId: 0,
        netName: "",
        layerId: 3,
        width: 6,
        path: [sx1, sy1, "L", sx2, sy1, sx2, sy2, sx1, sy2, sx1, sy1],
        locked: false,
        zIndex: 2,
        polyType: "NORMAL"
      }
    )
  );
  // 3. 1 脚圆点丝印标识（位于 1 脚外侧，防焊盘遮挡）
  const p1 = pin1 ?? pads[0];
  if (p1) {
    const dotX = roundCoord(p1.x <= 0 ? sx1 - 12 : sx2 + 12, 2);
    const dotY = roundCoord(p1.y, 2);
    lines.push(
      serializeV3LogRecord(
        { type: "POLY", ticket: nextTicket(), id: "fp_silk_pin1" },
        {
          groupId: 0,
          netName: "",
          layerId: 3,
          width: 6,
          path: ["CIRCLE", dotX, dotY, 5, 1],
          locked: false,
          zIndex: 3,
          polyType: "NORMAL"
        }
      )
    );
  }
  return lines;
}

/** 生成完全对齐嘉立创官方 `templates/pcb.epcb2` 的完整层栈、规则与自动布线参数头 */
export function buildOfficialPcbHeaderRecords(
  pcbUuid: string,
  pcbTitle: string,
  boardUuid: string,
  layersCount: 2 | 4,
  clientId: string,
  _nextTicket?: () => number
): string[] {
  return buildOfficialPcbPreambleLines({
    pcbUuid,
    pcbTitle,
    boardUuid,
    clientId,
    layersCount
  }).lines;
}
