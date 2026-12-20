import { inflateSync } from "node:zlib";

/** 检查客户端返回的 PNG 是否包含可见图形。无法解码的帧不作为截图使用。 */
export function hasVisiblePngContent(png: Buffer): boolean {
  if (png.length < 33 || !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      png.toString("ascii", 12, 16) !== "IHDR") return false;
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  const color = png[25];
  const channels = color === 0 || color === 3 ? 1 : color === 2 ? 3 : color === 4 ? 2 : color === 6 ? 4 : 0;
  if (!width || !height || width * height > 24_000_000 || png[24] !== 8 || png[28] !== 0 || !channels) return false;
  const chunks: Buffer[] = [];
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    if (length > png.length - offset - 12) return false;
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IDAT") chunks.push(data);
    if (type === "PLTE") palette = data;
    if (type === "tRNS") transparency = data;
    offset += length + 12;
    if (type === "IEND") break;
  }
  if (!chunks.length || (color === 3 && !palette)) return false;
  const stride = width * channels;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: height * (stride + 1) });
  } catch { return false; }
  if (raw.length !== height * (stride + 1)) return false;
  let previous = Buffer.alloc(stride);
  let row = Buffer.alloc(stride);
  const histogram = new Map<number, number>();
  let visible = 0;
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1);
    const filter = raw[start]!;
    if (filter > 4) return false;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? row[x - channels]! : 0;
      const b = previous[x]!;
      const c = x >= channels ? previous[x - channels]! : 0;
      const prediction = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b :
        filter === 3 ? Math.floor((a + b) / 2) : paeth(a, b, c);
      row[x] = (raw[start + 1 + x]! + prediction) & 255;
    }
    for (let x = 0; x < stride; x += channels) {
      let r = row[x]!, g = r, b = r, alpha = 255;
      if (color === 2 || color === 6) {
        g = row[x + 1]!; b = row[x + 2]!;
        if (color === 6) alpha = row[x + 3]!;
      } else if (color === 4) alpha = row[x + 1]!;
      else if (color === 3) {
        const index = r;
        if (index * 3 + 2 >= palette!.length) return false;
        r = palette![index * 3]!; g = palette![index * 3 + 1]!; b = palette![index * 3 + 2]!;
        alpha = transparency?.[index] ?? 255;
      }
      // 透明像素按白色画布合成，避免透明黑误判为图形。
      r = Math.round((r * alpha + 255 * (255 - alpha)) / 255);
      g = Math.round((g * alpha + 255 * (255 - alpha)) / 255);
      b = Math.round((b * alpha + 255 * (255 - alpha)) / 255);
      if (Math.max(r, g, b) > 24) visible += 1;
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      histogram.set(key, (histogram.get(key) ?? 0) + 1);
    }
    [previous, row] = [row, previous];
  }
  const pixels = width * height;
  const dominant = Math.max(...histogram.values());
  return visible >= Math.max(8, pixels * 0.001) && pixels - dominant >= Math.max(8, pixels * 0.001);
}
