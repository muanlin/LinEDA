/**
 * LinEDA - 零外部依赖 ZIP 归档读写工具 (基于 Node.js 24 原生 node:zlib)
 *
 * 专供 OOXML (.docx / .xlsx / .pptx) 读写与校验使用：
 * - 支持 STORE (0) 与 DEFLATE (8) 压缩算法及 UTF-8 中文文件名标志位 (0x0800)；
 * - 解压侧严格校验 ZIP 头部、CRC32、路径遍历与解压总上限（防 ZIP Bomb）。
 */

import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipWriteEntry {
  name: string;
  data: Buffer | string;
  /** 默认 true（使用 DEFLATE 压缩） */
  compress?: boolean | undefined;
}

export interface ZipReadLimits {
  maxEntries?: number | undefined;
  maxSingleEntryBytes?: number | undefined;
  maxTotalUncompressedBytes?: number | undefined;
}

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_SINGLE_ENTRY_BYTES = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_MAX_TOTAL_BYTES = 20 * 1024 * 1024; // 20 MiB

const SIG_LOCAL_FILE = 0x04034b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_UTF8 = 0x0800;

function normalizeZipEntryName(raw: string): string {
  const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    normalized === "" ||
    normalized.includes("\0") ||
    normalized.split("/").some((seg) => seg === "..")
  ) {
    throw new Error(`ZIP 条目路径非法: '${raw}'`);
  }
  return normalized;
}

function getDosDateTime(date = new Date()): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * 将内存条目打包为标准 ZIP Buffer。
 */
export function createZipBuffer(entries: readonly ZipWriteEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  const { dosTime, dosDate } = getDosDateTime();
  let offset = 0;

  for (const entry of entries) {
    const name = normalizeZipEntryName(entry.name);
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : entry.data;
    const checksum = crc32(rawBuf) >>> 0;

    const shouldCompress = entry.compress !== false && rawBuf.length > 0;
    const compressedBuf = shouldCompress ? deflateRawSync(rawBuf) : rawBuf;
    const useDeflate = shouldCompress && compressedBuf.length < rawBuf.length;
    const payload = useDeflate ? compressedBuf : rawBuf;
    const method = useDeflate ? 8 : 0;

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(SIG_LOCAL_FILE, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(FLAG_UTF8, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, payload);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(SIG_CENTRAL_DIR, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(FLAG_UTF8, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      return i;
    }
  }
  return -1;
}

/**
 * 安全解包 ZIP Buffer，返回 `归一化路径 -> Buffer` 映射表。
 */
export function readZipBuffer(buf: Buffer, limits: ZipReadLimits = {}): Map<string, Buffer> {
  if (buf.length < 22) {
    throw new Error("无效的 ZIP 文件：长度过短");
  }
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new Error("无效的 ZIP 文件：未找到 End of Central Directory 标记");
  }

  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxSingleEntryBytes = limits.maxSingleEntryBytes ?? DEFAULT_MAX_SINGLE_ENTRY_BYTES;
  const maxTotalBytes = limits.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);

  if (entryCount > maxEntries) {
    throw new Error(`ZIP 条目数 (${entryCount}) 超出安全上限 (${maxEntries})`);
  }
  if (centralOffset + centralSize > buf.length) {
    throw new Error("无效的 ZIP 文件：中央目录越界");
  }

  const files = new Map<string, Buffer>();
  let cursor = centralOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== SIG_CENTRAL_DIR) {
      throw new Error(`无效的 ZIP 文件：第 ${i + 1} 个中央目录头损坏`);
    }

    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    // 跳过目录条目
    if (rawName.endsWith("/")) {
      continue;
    }

    const safeName = normalizeZipEntryName(rawName);
    if (uncompressedSize > maxSingleEntryBytes) {
      throw new Error(
        `ZIP 条目 '${safeName}' 声明大小 (${uncompressedSize} bytes) 超出单文件安全上限`
      );
    }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== SIG_LOCAL_FILE) {
      throw new Error(`ZIP 条目 '${safeName}' 的本地文件头损坏`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`ZIP 条目 '${safeName}' 的数据区越界`);
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      if (compressedSlice.length > maxSingleEntryBytes) {
        throw new Error(`ZIP 条目 '${safeName}' 超出单文件安全上限`);
      }
      content = Buffer.from(compressedSlice);
    } else if (method === 8) {
      try {
        content = inflateRawSync(compressedSlice, { maxOutputLength: maxSingleEntryBytes });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`ZIP 条目 '${safeName}' 解压失败或超出安全上限: ${msg}`);
      }
    } else {
      throw new Error(`ZIP 条目 '${safeName}' 使用了不支持的压缩算法 (${method})`);
    }

    totalUncompressed += content.length;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(`ZIP 解压总大小超出安全上限 (${maxTotalBytes} bytes)`);
    }

    const actualCrc = crc32(content) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new Error(`ZIP 条目 '${safeName}' CRC32 校验失败`);
    }

    files.set(safeName, content);
  }

  return files;
}
