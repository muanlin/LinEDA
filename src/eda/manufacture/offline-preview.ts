/**
 * LinEDA - 零依赖确定性离线原理图/PCB PNG 渲染器 (offline-preview)
 *
 * 当嘉立创EDA无头模式未产出有效画布截图时，基于 `.eprj3` 解析出的真实几何快照
 * 确定性渲染高对比度 PNG 预览图，供多模态视觉自检与人工审阅使用（明确标注为离线几何预览）。
 */

import { deflateSync } from "node:zlib";
import type {
  Eprj3PcbGeometry,
  Eprj3SheetGeometry
} from "../contracts/eda.ts";

type Rgb = readonly [number, number, number];

// 标准 IEEE 802.3 CRC32 查表（PNG chunk 必需）
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbPng(width: number, height: number, rgb: Uint8Array): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0; // filter None
    const rowIn = y * stride;
    raw.set(rgb.subarray(rowIn, rowIn + stride), rowOut + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });

  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0))
  ]);
}

// 紧凑 3×5 大写/数字点阵字体，用于位号与网络名标注
const FONT_3X5: Readonly<Record<string, readonly number[]>> = {
  "0": [0b111, 0b101, 0b101, 0b101, 0b111],
  "1": [0b010, 0b110, 0b010, 0b010, 0b111],
  "2": [0b111, 0b001, 0b111, 0b100, 0b111],
  "3": [0b111, 0b001, 0b111, 0b001, 0b111],
  "4": [0b101, 0b101, 0b111, 0b001, 0b001],
  "5": [0b111, 0b100, 0b111, 0b001, 0b111],
  "6": [0b111, 0b100, 0b111, 0b101, 0b111],
  "7": [0b111, 0b001, 0b010, 0b010, 0b010],
  "8": [0b111, 0b101, 0b111, 0b101, 0b111],
  "9": [0b111, 0b101, 0b111, 0b001, 0b111],
  A: [0b010, 0b101, 0b111, 0b101, 0b101],
  B: [0b110, 0b101, 0b110, 0b101, 0b110],
  C: [0b011, 0b100, 0b100, 0b100, 0b011],
  D: [0b110, 0b101, 0b101, 0b101, 0b110],
  E: [0b111, 0b100, 0b110, 0b100, 0b111],
  F: [0b111, 0b100, 0b110, 0b100, 0b100],
  G: [0b011, 0b100, 0b101, 0b101, 0b011],
  H: [0b101, 0b101, 0b111, 0b101, 0b101],
  I: [0b111, 0b010, 0b010, 0b010, 0b111],
  J: [0b001, 0b001, 0b001, 0b101, 0b010],
  K: [0b101, 0b101, 0b110, 0b101, 0b101],
  L: [0b100, 0b100, 0b100, 0b100, 0b111],
  M: [0b101, 0b111, 0b111, 0b101, 0b101],
  N: [0b110, 0b101, 0b101, 0b101, 0b101],
  O: [0b010, 0b101, 0b101, 0b101, 0b010],
  P: [0b110, 0b101, 0b110, 0b100, 0b100],
  Q: [0b010, 0b101, 0b101, 0b111, 0b011],
  R: [0b110, 0b101, 0b110, 0b101, 0b101],
  S: [0b011, 0b100, 0b010, 0b001, 0b110],
  T: [0b111, 0b010, 0b010, 0b010, 0b010],
  U: [0b101, 0b101, 0b101, 0b101, 0b111],
  V: [0b101, 0b101, 0b101, 0b101, 0b010],
  W: [0b101, 0b101, 0b111, 0b111, 0b101],
  X: [0b101, 0b101, 0b010, 0b101, 0b101],
  Y: [0b101, 0b101, 0b010, 0b010, 0b010],
  Z: [0b111, 0b001, 0b010, 0b100, 0b111],
  "-": [0b000, 0b000, 0b111, 0b000, 0b000],
  "+": [0b000, 0b010, 0b111, 0b010, 0b000],
  ".": [0b000, 0b000, 0b000, 0b000, 0b010],
  "_": [0b000, 0b000, 0b000, 0b000, 0b111],
  "/": [0b001, 0b001, 0b010, 0b100, 0b100]
};

class RasterCanvas {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;

  constructor(width: number, height: number, bg: Rgb) {
    this.width = width;
    this.height = height;
    this.rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i += 1) {
      const idx = i * 3;
      this.rgb[idx] = bg[0];
      this.rgb[idx + 1] = bg[1];
      this.rgb[idx + 2] = bg[2];
    }
  }

  setPixel(x: number, y: number, color: Rgb): void {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) return;
    const idx = (iy * this.width + ix) * 3;
    this.rgb[idx] = color[0];
    this.rgb[idx + 1] = color[1];
    this.rgb[idx + 2] = color[2];
  }

  fillRect(x1: number, y1: number, x2: number, y2: number, color: Rgb): void {
    const minX = Math.max(0, Math.floor(Math.min(x1, x2)));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(x1, x2)));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2)));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(y1, y2)));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const idx = (y * this.width + x) * 3;
        this.rgb[idx] = color[0];
        this.rgb[idx + 1] = color[1];
        this.rgb[idx + 2] = color[2];
      }
    }
  }

  strokeRect(x1: number, y1: number, x2: number, y2: number, color: Rgb, thickness = 1): void {
    this.drawLine(x1, y1, x2, y1, color, thickness);
    this.drawLine(x2, y1, x2, y2, color, thickness);
    this.drawLine(x2, y2, x1, y2, color, thickness);
    this.drawLine(x1, y2, x1, y1, color, thickness);
  }

  fillCircle(cx: number, cy: number, radius: number, color: Rgb): void {
    const r = Math.max(1, Math.round(radius));
    const r2 = r * r;
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (dx * dx + dy * dy <= r2) {
          this.setPixel(cx + dx, cy + dy, color);
        }
      }
    }
  }

  drawLine(x0: number, y0: number, x1: number, y1: number, color: Rgb, thickness = 1): void {
    let ix0 = Math.round(x0);
    let iy0 = Math.round(y0);
    const ix1 = Math.round(x1);
    const iy1 = Math.round(y1);
    const dx = Math.abs(ix1 - ix0);
    const dy = Math.abs(iy1 - iy0);
    const sx = ix0 < ix1 ? 1 : -1;
    const sy = iy0 < iy1 ? 1 : -1;
    let err = dx - dy;
    const half = Math.floor(Math.max(1, thickness) / 2);

    while (true) {
      if (half <= 0) {
        this.setPixel(ix0, iy0, color);
      } else {
        this.fillRect(ix0 - half, iy0 - half, ix0 + half, iy0 + half, color);
      }
      if (ix0 === ix1 && iy0 === iy1) break;
      const e2 = 2 * err;
      if (e2 > -dy) {
        err -= dy;
        ix0 += sx;
      }
      if (e2 < dx) {
        err += dx;
        iy0 += sy;
      }
    }
  }

  drawText(x: number, y: number, text: string, color: Rgb, scale = 2): void {
    const upper = text.toUpperCase().slice(0, 18);
    let cursorX = Math.round(x);
    const startY = Math.round(y);
    for (const ch of upper) {
      const glyph = FONT_3X5[ch];
      if (glyph) {
        for (let row = 0; row < 5; row += 1) {
          const bits = glyph[row]!;
          for (let col = 0; col < 3; col += 1) {
            if ((bits & (1 << (2 - col))) !== 0) {
              this.fillRect(
                cursorX + col * scale,
                startY + row * scale,
                cursorX + (col + 1) * scale - 1,
                startY + (row + 1) * scale - 1,
                color
              );
            }
          }
        }
      }
      cursorX += 4 * scale;
    }
  }

  toPng(): Buffer {
    return encodeRgbPng(this.width, this.height, this.rgb);
  }
}

/** 渲染高对比度离线原理图俯视 PNG（Y 轴向上映射为画布向上） */
export function renderOfflineSchematicPng(sheet: Eprj3SheetGeometry): Buffer {
  const W = 1200;
  const H = 800;
  const PAD = 60;
  const canvas = new RasterCanvas(W, H, [248, 250, 252]);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const expand = (x: number, y: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  for (const c of sheet.components) {
    expand(c.bbox.minX, c.bbox.minY);
    expand(c.bbox.maxX, c.bbox.maxY);
  }
  for (const w of sheet.wires) {
    for (const s of w.segments) {
      expand(s.start.x, s.start.y);
      expand(s.end.x, s.end.y);
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 100;
    maxY = 100;
  }

  const spanX = Math.max(20, maxX - minX);
  const spanY = Math.max(20, maxY - minY);
  const scale = Math.min((W - 2 * PAD) / spanX, (H - 2 * PAD) / spanY);
  const offX = PAD + (W - 2 * PAD - spanX * scale) / 2;
  const offY = PAD + (H - 2 * PAD - spanY * scale) / 2;
  const toPxX = (x: number): number => offX + (x - minX) * scale;
  const toPxY = (y: number): number => H - (offY + (y - minY) * scale);

  // 淡灰参考网格
  const gridCol: Rgb = [226, 232, 240];
  for (let gx = PAD; gx <= W - PAD; gx += 60) {
    canvas.drawLine(gx, PAD, gx, H - PAD, gridCol, 1);
  }
  for (let gy = PAD; gy <= H - PAD; gy += 60) {
    canvas.drawLine(PAD, gy, W - PAD, gy, gridCol, 1);
  }

  // 1. 导线（深绿）
  for (const w of sheet.wires) {
    for (const s of w.segments) {
      canvas.drawLine(toPxX(s.start.x), toPxY(s.start.y), toPxX(s.end.x), toPxY(s.end.y), [22, 163, 74], 2);
    }
  }

  // 2. 常规元件与引脚
  for (const c of sheet.components) {
    if (c.kind === "component") {
      const x1 = toPxX(c.bbox.minX);
      const y1 = toPxY(c.bbox.maxY);
      const x2 = toPxX(c.bbox.maxX);
      const y2 = toPxY(c.bbox.minY);
      canvas.fillRect(x1, y1, x2, y2, [254, 249, 195]);
      canvas.strokeRect(x1, y1, x2, y2, [30, 58, 138], 2);
      for (const pin of c.pins) {
        canvas.fillCircle(toPxX(pin.sheetAt.x), toPxY(pin.sheetAt.y), 3, [220, 38, 38]);
      }
      canvas.drawText(x1 + 4, Math.max(8, y1 - 14), `${c.designator} ${c.value}`, [15, 23, 42], 2);
    } else if (c.kind === "power" || c.kind === "port") {
      const fx = toPxX(c.origin.x);
      const fy = toPxY(c.origin.y);
      const col: Rgb = c.kind === "power" ? [185, 28, 28] : [13, 148, 136];
      canvas.fillCircle(fx, fy, 4, col);
      canvas.drawText(fx + 6, fy - 5, c.globalNet ?? c.designator, col, 1);
    }
  }

  // 标题栏
  canvas.drawText(16, 16, `SCH OFFLINE PREVIEW - ${sheet.sheetName}`, [71, 85, 105], 2);
  return canvas.toPng();
}

/** 渲染高对比度离线 PCB 俯视 PNG（红=Top, 蓝=Bottom, 金=TH/Via, 黄=板框） */
export function renderOfflinePcbPng(pcb: Eprj3PcbGeometry): Buffer {
  const W = 1200;
  const H = 800;
  const PAD = 60;
  const canvas = new RasterCanvas(W, H, [15, 23, 30]);

  let minX = pcb.outline?.bbox.minX ?? Number.POSITIVE_INFINITY;
  let minY = pcb.outline?.bbox.minY ?? Number.POSITIVE_INFINITY;
  let maxX = pcb.outline?.bbox.maxX ?? Number.NEGATIVE_INFINITY;
  let maxY = pcb.outline?.bbox.maxY ?? Number.NEGATIVE_INFINITY;
  const expand = (x: number, y: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  for (const c of pcb.components) {
    expand(c.bbox.minX, c.bbox.minY);
    expand(c.bbox.maxX, c.bbox.maxY);
  }
  for (const t of pcb.tracks) {
    expand(t.start.x, t.start.y);
    expand(t.end.x, t.end.y);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 1000;
    maxY = 1000;
  }

  const spanX = Math.max(50, maxX - minX);
  const spanY = Math.max(50, maxY - minY);
  const scale = Math.min((W - 2 * PAD) / spanX, (H - 2 * PAD) / spanY);
  const offX = PAD + (W - 2 * PAD - spanX * scale) / 2;
  const offY = PAD + (H - 2 * PAD - spanY * scale) / 2;
  const toPxX = (x: number): number => offX + (x - minX) * scale;
  const toPxY = (y: number): number => H - (offY + (y - minY) * scale);

  // 1. 板框（黄色）与板内深绿底色
  if (pcb.outline) {
    const ox1 = toPxX(pcb.outline.bbox.minX);
    const oy1 = toPxY(pcb.outline.bbox.maxY);
    const ox2 = toPxX(pcb.outline.bbox.maxX);
    const oy2 = toPxY(pcb.outline.bbox.minY);
    const radius = (pcb.outline.cornerRadiusMil ?? 0) * scale;
    const fillBoard = (inset: number, color: Rgb) => {
      const r = Math.max(0, radius - inset);
      for (let y = Math.ceil(oy1 + inset); y <= oy2 - inset; y++) {
        const dy = Math.max(0, oy1 + radius - y, y - oy2 + radius);
        const dx = r - Math.sqrt(Math.max(0, r * r - dy * dy));
        canvas.fillRect(ox1 + inset + dx, y, ox2 - inset - dx, y, color);
      }
    };
    fillBoard(0, [250, 204, 21]);
    fillBoard(3, [18, 46, 36]);
  }

  // 2. 走线（Top=红, Bottom=蓝）
  for (const t of pcb.tracks) {
    const col: Rgb = t.layerId === 2 ? [56, 189, 248] : [239, 68, 68];
    const thick = Math.max(2, Math.round(t.width * scale));
    canvas.drawLine(toPxX(t.start.x), toPxY(t.start.y), toPxX(t.end.x), toPxY(t.end.y), col, thick);
  }

  // 3. 器件外框（丝印白）与焊盘
  for (const c of pcb.components) {
    const x1 = toPxX(c.bbox.minX);
    const y1 = toPxY(c.bbox.maxY);
    const x2 = toPxX(c.bbox.maxX);
    const y2 = toPxY(c.bbox.minY);
    canvas.strokeRect(x1, y1, x2, y2, [203, 213, 225], 1);

    for (const pad of c.pads) {
      const px = toPxX(pad.pcbAt.x);
      const py = toPxY(pad.pcbAt.y);
      const hw = Math.max(2, (pad.width * scale) / 2);
      const hh = Math.max(2, (pad.height * scale) / 2);
      const col: Rgb =
        pad.layerId === 11
          ? [245, 158, 11]
          : pad.layerId === 2
            ? [59, 130, 246]
            : [248, 113, 113];
      const rad = (c.angle + (pad.padAngleDeg ?? 0)) * Math.PI / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      const extent = Math.ceil(Math.hypot(hw, hh));
      for (let dy = -extent; dy <= extent; dy++) for (let dx = -extent; dx <= extent; dx++) {
        if (Math.abs(dx * cos - dy * sin) <= hw && Math.abs(dx * sin + dy * cos) <= hh) {
          canvas.setPixel(px + dx, py + dy, col);
        }
      }
      if (pad.holeDiameter && pad.holeDiameter > 0) {
        canvas.fillCircle(px, py, Math.max(1, (pad.holeDiameter * scale) / 2), [15, 23, 30]);
      }
    }
    canvas.drawText(x1 + 2, Math.max(8, y1 - 12), c.designator, [241, 245, 249], 2);
  }

  // 4. 过孔（金色环+深色孔）
  for (const v of pcb.vias) {
    const vx = toPxX(v.center.x);
    const vy = toPxY(v.center.y);
    canvas.fillCircle(vx, vy, Math.max(3, (v.viaDiameter * scale) / 2), [251, 191, 36]);
    canvas.fillCircle(vx, vy, Math.max(1, (v.holeDiameter * scale) / 2), [15, 23, 30]);
  }

  canvas.drawText(16, 16, `PCB OFFLINE PREVIEW - ${pcb.pcbName}`, [226, 232, 240], 2);
  return canvas.toPng();
}
