import { deflateSync, inflateSync } from "node:zlib";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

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
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodeRgbPng(width: number, height: number, rgb: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const out = y * (stride + 1);
    raw[out] = 0;
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), out + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([PNG_SIG, makePngChunk("IHDR", ihdr), makePngChunk("IDAT", compressed), makePngChunk("IEND", Buffer.alloc(0))]);
}

export interface DecodedPngRgb {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
}

/** 解码 8-bit 非隔行 PNG 为 RGB 像素缓冲（透明通道按白底合成）。 */
export function decodePngRgb(png: Buffer): DecodedPngRgb | undefined {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIG) || png.toString("ascii", 12, 16) !== "IHDR") return undefined;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const color = png[25];
  const channels = color === 0 || color === 3 ? 1 : color === 2 ? 3 : color === 4 ? 2 : color === 6 ? 4 : 0;
  if (!width || !height || width * height > 24_000_000 || png[24] !== 8 || png[28] !== 0 || !channels) return undefined;
  const chunks: Buffer[] = [];
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    if (length > png.length - offset - 12) return undefined;
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IDAT") chunks.push(data);
    if (type === "PLTE") palette = data;
    if (type === "tRNS") transparency = data;
    offset += length + 12;
    if (type === "IEND") break;
  }
  if (!chunks.length || (color === 3 && !palette)) return undefined;
  const stride = width * channels;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: height * (stride + 1) });
  } catch { return undefined; }
  if (raw.length !== height * (stride + 1)) return undefined;

  const rgb = new Uint8Array(width * height * 3);
  let previous = Buffer.alloc(stride);
  let row = Buffer.alloc(stride);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1);
    const filter = raw[start]!;
    if (filter > 4) return undefined;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? row[x - channels]! : 0;
      const b = previous[x]!;
      const c = x >= channels ? previous[x - channels]! : 0;
      const prediction = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b :
        filter === 3 ? Math.floor((a + b) / 2) : paeth(a, b, c);
      row[x] = (raw[start + 1 + x]! + prediction) & 255;
    }
    let outIdx = y * width * 3;
    for (let x = 0; x < stride; x += channels) {
      let r = row[x]!, g = r, b = r, alpha = 255;
      if (color === 2 || color === 6) {
        g = row[x + 1]!; b = row[x + 2]!;
        if (color === 6) alpha = row[x + 3]!;
      } else if (color === 4) alpha = row[x + 1]!;
      else if (color === 3) {
        const index = r;
        if (index * 3 + 2 >= palette!.length) return undefined;
        r = palette![index * 3]!; g = palette![index * 3 + 1]!; b = palette![index * 3 + 2]!;
        alpha = transparency?.[index] ?? 255;
      }
      rgb[outIdx++] = Math.round((r * alpha + 255 * (255 - alpha)) / 255);
      rgb[outIdx++] = Math.round((g * alpha + 255 * (255 - alpha)) / 255);
      rgb[outIdx++] = Math.round((b * alpha + 255 * (255 - alpha)) / 255);
    }
    [previous, row] = [row, previous];
  }
  return { width, height, rgb };
}

export interface NormalizedCropRect {
  /** 左上角 X 占全图宽比例 [0, 1] */
  readonly xRatio: number;
  /** 左上角 Y 占全图高比例 [0, 1]（图像向下为正） */
  readonly yRatio: number;
  /** 裁切宽占比 (0, 1] */
  readonly wRatio: number;
  /** 裁切高占比 (0, 1] */
  readonly hRatio: number;
}

/** 将 Y 轴向上的工程坐标区域映射到 PNG 归一化裁切框（自动加安全外边距避免截断邻近标注）。 */
export function computeNormalizedCropRect(
  bounds: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number },
  region: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number },
  padRatio = 0.08
): NormalizedCropRect | undefined {
  const bw = bounds.maxX - bounds.minX;
  const bh = bounds.maxY - bounds.minY;
  if (!(bw > 0) || !(bh > 0)) return undefined;
  const rMinX = Math.min(region.minX, region.maxX);
  const rMaxX = Math.max(region.minX, region.maxX);
  const rMinY = Math.min(region.minY, region.maxY);
  const rMaxY = Math.max(region.minY, region.maxY);
  const padX = Math.max((rMaxX - rMinX) * padRatio, bw * 0.02);
  const padY = Math.max((rMaxY - rMinY) * padRatio, bh * 0.02);
  const x0 = Math.max(0, Math.min(1, (rMinX - padX - bounds.minX) / bw));
  const x1 = Math.max(0, Math.min(1, (rMaxX + padX - bounds.minX) / bw));
  // 工程坐标 Y 向上，PNG Y 向下
  const y0 = Math.max(0, Math.min(1, (bounds.maxY - (rMaxY + padY)) / bh));
  const y1 = Math.max(0, Math.min(1, (bounds.maxY - (rMinY - padY)) / bh));
  const wRatio = Math.max(0.04, x1 - x0);
  const hRatio = Math.max(0.04, y1 - y0);
  return {
    xRatio: Math.min(1 - wRatio, x0),
    yRatio: Math.min(1 - hRatio, y0),
    wRatio,
    hRatio
  };
}

/** 对全图 PNG 做确定性局部裁切并按整数倍清晰放大（最近邻保持文字锐利），用于客户端 region 接口未生效时的兜底。 */
export function cropPngRegion(
  png: Buffer,
  rect: NormalizedCropRect,
  maxOutputWidth = 1800
): Buffer | undefined {
  const decoded = decodePngRgb(png);
  if (!decoded) return undefined;
  const { width, height, rgb } = decoded;
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(rect.xRatio * width)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(rect.yRatio * height)));
  const cw = Math.max(Math.min(32, width - x0), Math.min(width - x0, Math.ceil(rect.wRatio * width)));
  const ch = Math.max(Math.min(32, height - y0), Math.min(height - y0, Math.ceil(rect.hRatio * height)));
  if (cw <= 0 || ch <= 0) return undefined;
  const scale = cw < 900 ? Math.max(1, Math.min(3, Math.floor(maxOutputWidth / cw))) : 1;
  const outW = cw * scale;
  const outH = ch * scale;
  if (outW * outH > 16_000_000) return undefined;
  const out = new Uint8Array(outW * outH * 3);
  for (let y = 0; y < ch; y += 1) {
    const srcRow = (y0 + y) * width * 3;
    for (let x = 0; x < cw; x += 1) {
      const srcIdx = srcRow + (x0 + x) * 3;
      const r = rgb[srcIdx]!;
      const g = rgb[srcIdx + 1]!;
      const b = rgb[srcIdx + 2]!;
      for (let sy = 0; sy < scale; sy += 1) {
        const dstRow = (y * scale + sy) * outW * 3;
        for (let sx = 0; sx < scale; sx += 1) {
          const dstIdx = dstRow + (x * scale + sx) * 3;
          out[dstIdx] = r;
          out[dstIdx + 1] = g;
          out[dstIdx + 2] = b;
        }
      }
    }
  }
  return encodeRgbPng(outW, outH, out);
}

/** 检查客户端返回的 PNG 是否包含可见图形。无法解码的帧不作为截图使用。 */
export function hasVisiblePngContent(png: Buffer): boolean {
  const decoded = decodePngRgb(png);
  if (!decoded) return false;
  const { width, height, rgb } = decoded;
  const histogram = new Map<number, number>();
  let visible = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    const r = rgb[i]!;
    const g = rgb[i + 1]!;
    const b = rgb[i + 2]!;
    if (Math.max(r, g, b) > 24) visible += 1;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    histogram.set(key, (histogram.get(key) ?? 0) + 1);
  }
  const pixels = width * height;
  const dominant = Math.max(...histogram.values());
  return visible >= Math.max(8, pixels * 0.001) && pixels - dominant >= Math.max(8, pixels * 0.001);
}
