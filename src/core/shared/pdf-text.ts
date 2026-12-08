/**
 * LinEDA - 零外部依赖纯 Node PDF 文本提取引擎
 *
 * 支持现代无头浏览器（Edge/Chrome Skia PDF）、Microsoft Word、LibreOffice 与标准 PDF：
 * 1. 解析间接对象与 FlateDecode 压缩流（兼容 stream/endstream 各类换行变体）；
 * 2. 完整解析 `/ToUnicode` CMap（`begincodespacerange`、`beginbfchar`、`beginbfrange` 含范围递增与数组形式），
 *    支持 1/2/4 字节 CID 编码与 UTF-16BE（含代理对）解码，精准还原中文与多语言文本；
 * 3. 解析 `/Font` 资源表与 `BT ... ET` 内容流（`Tf`、`Td`/`TD`/`Tm`/`T*`、`Tj`/`TJ`/`'`/`"`），
 *    同时支持字面量字符串 `(...)`（含八进制转义）与十六进制字符串 `<...>`。
 */

import { inflateSync } from "node:zlib";

interface CMapTable {
  /** 每字符编码字节长度（默认 2，从 begincodespacerange 推断） */
  readonly codeByteLen: number;
  /** 十六进制编码（大写定长） -> Unicode 字符串 */
  readonly map: Map<string, string>;
}

const MAX_INFLATE_BYTES = 4 * 1024 * 1024;
const MAX_PDF_OBJECTS = 4000;

function decodeUtf16BeHex(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length === 0 || clean.length % 2 !== 0) {
    return "";
  }
  const bytes = Buffer.from(clean, "hex");
  if (bytes.length === 1) {
    return String.fromCharCode(bytes[0]!);
  }
  if (bytes.length % 2 === 0) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 2) {
      const codeUnit = (bytes[i]! << 8) | bytes[i + 1]!;
      out += String.fromCharCode(codeUnit);
    }
    return out;
  }
  return bytes.toString("latin1");
}

function incrementHexCode(hex: string, delta: number): string {
  const width = hex.length;
  const val = parseInt(hex, 16) + delta;
  return val.toString(16).toUpperCase().padStart(width, "0");
}

function parseToUnicodeCMap(cmapText: string): CMapTable | undefined {
  if (!cmapText.includes("beginbfchar") && !cmapText.includes("beginbfrange")) {
    return undefined;
  }

  let codeByteLen = 2;
  const csMatch = /begincodespacerange\s*([\s\S]*?)endcodespacerange/.exec(cmapText);
  if (csMatch?.[1]) {
    const firstHex = /<([0-9A-Fa-f]+)>/.exec(csMatch[1]);
    if (firstHex?.[1]) {
      codeByteLen = Math.max(1, Math.floor(firstHex[1].length / 2));
    }
  }

  const map = new Map<string, string>();

  for (const section of cmapText.matchAll(/beginbfchar\s*([\s\S]*?)endbfchar/g)) {
    const body = section[1] ?? "";
    for (const m of body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const src = m[1]!.toUpperCase();
      const dst = decodeUtf16BeHex(m[2]!);
      if (dst) {
        map.set(src, dst);
      }
    }
  }

  for (const section of cmapText.matchAll(/beginbfrange\s*([\s\S]*?)endbfrange/g)) {
    const body = section[1] ?? "";
    // 形式 1: <lo> <hi> [<d1> <d2> ...]
    // 形式 2: <lo> <hi> <dstStart>
    const rangeRe =
      /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:\[([\s\S]*?)\]|<([0-9A-Fa-f]+)>)/g;
    for (const m of body.matchAll(rangeRe)) {
      const loHex = m[1]!.toUpperCase();
      const hiHex = m[2]!.toUpperCase();
      const lo = parseInt(loHex, 16);
      const hi = parseInt(hiHex, 16);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || hi - lo > 4096) {
        continue;
      }
      if (m[3] !== undefined) {
        const dstList = [...m[3].matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => x[1]!);
        for (let offset = 0; offset <= hi - lo && offset < dstList.length; offset += 1) {
          const srcKey = (lo + offset).toString(16).toUpperCase().padStart(loHex.length, "0");
          const decoded = decodeUtf16BeHex(dstList[offset]!);
          if (decoded) {
            map.set(srcKey, decoded);
          }
        }
      } else if (m[4] !== undefined) {
        const dstStartHex = m[4].toUpperCase();
        for (let offset = 0; offset <= hi - lo; offset += 1) {
          const srcKey = (lo + offset).toString(16).toUpperCase().padStart(loHex.length, "0");
          const dstHex = incrementHexCode(dstStartHex, offset);
          const decoded = decodeUtf16BeHex(dstHex);
          if (decoded) {
            map.set(srcKey, decoded);
          }
        }
      }
    }
  }

  if (map.size === 0) {
    return undefined;
  }
  return { codeByteLen, map };
}

function unescapePdfLiteral(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    if (next === "\r" && raw[i + 2] === "\n") {
      i += 2;
      continue;
    }
    if (next === "\n" || next === "\r") {
      i += 1;
      continue;
    }
    if (next >= "0" && next <= "7") {
      let oct = next;
      if (raw[i + 2] && raw[i + 2]! >= "0" && raw[i + 2]! <= "7") {
        oct += raw[i + 2]!;
        if (raw[i + 3] && raw[i + 3]! >= "0" && raw[i + 3]! <= "7") {
          oct += raw[i + 3]!;
        }
      }
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
      i += oct.length;
      continue;
    }
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "(":
      case ")":
      case "\\":
        out += next;
        break;
      default:
        out += next;
        break;
    }
    i += 1;
  }
  return out;
}

function decodeHexStringWithCMap(
  hexRaw: string,
  cmap: CMapTable | undefined,
  fallbackCMap: CMapTable | undefined
): string {
  const clean = hexRaw.replace(/\s+/g, "").toUpperCase();
  if (clean.length === 0) {
    return "";
  }
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;

  // UTF-16BE BOM 直接解码
  if (padded.startsWith("FEFF") && padded.length > 4) {
    return decodeUtf16BeHex(padded.slice(4));
  }

  const active = cmap ?? fallbackCMap;
  if (active && active.map.size > 0) {
    const stepHex = active.codeByteLen * 2;
    let out = "";
    let matchedAny = false;
    for (let i = 0; i + stepHex <= padded.length; i += stepHex) {
      const code = padded.slice(i, i + stepHex);
      const hit = active.map.get(code) ?? fallbackCMap?.map.get(code);
      if (hit !== undefined) {
        out += hit;
        matchedAny = true;
      } else if (stepHex === 4) {
        // 尝试按单字节回退（部分混合字体）
        const hi = active.map.get(code.slice(0, 2));
        const lo = active.map.get(code.slice(2, 4));
        if (hi !== undefined || lo !== undefined) {
          out += (hi ?? "") + (lo ?? "");
          matchedAny = true;
        }
      }
    }
    if (matchedAny) {
      return out;
    }
  }

  // 无 CMap 时尝试可打印 ASCII 回退
  const bytes = Buffer.from(padded, "hex");
  let printable = 0;
  let ascii = "";
  for (const b of bytes) {
    if (b >= 32 && b <= 126) {
      printable += 1;
      ascii += String.fromCharCode(b);
    } else if (b === 9 || b === 10 || b === 13) {
      printable += 1;
      ascii += String.fromCharCode(b);
    }
  }
  return bytes.length > 0 && printable / bytes.length >= 0.8 ? ascii : "";
}

function decodeLiteralStringWithCMap(
  rawEscaped: string,
  cmap: CMapTable | undefined
): string {
  const unescaped = unescapePdfLiteral(rawEscaped);
  if (!cmap || cmap.map.size === 0) {
    return unescaped;
  }
  // 若字面量本身是可读 ASCII 且不含高字节控制符，直接保留
  let looksPlainAscii = true;
  for (let i = 0; i < unescaped.length; i += 1) {
    const c = unescaped.charCodeAt(i);
    if (c < 9 || (c > 13 && c < 32) || c > 126) {
      looksPlainAscii = false;
      break;
    }
  }
  if (looksPlainAscii && cmap.codeByteLen === 2) {
    // 仍检查是否恰好为 2 字节 CID 编码（仅当偶数长度且全部命中 CMap 时优先用 CMap）
    if (unescaped.length >= 2 && unescaped.length % 2 === 0) {
      let allHit = true;
      let decoded = "";
      for (let i = 0; i < unescaped.length; i += 2) {
        const code =
          unescaped.charCodeAt(i).toString(16).toUpperCase().padStart(2, "0") +
          unescaped.charCodeAt(i + 1).toString(16).toUpperCase().padStart(2, "0");
        const hit = cmap.map.get(code);
        if (hit === undefined) {
          allHit = false;
          break;
        }
        decoded += hit;
      }
      if (allHit && decoded.trim() !== "") {
        return decoded;
      }
    }
    return unescaped;
  }

  const step = cmap.codeByteLen;
  if (unescaped.length >= step) {
    let out = "";
    let hits = 0;
    for (let i = 0; i + step <= unescaped.length; i += step) {
      let hex = "";
      for (let j = 0; j < step; j += 1) {
        hex += (unescaped.charCodeAt(i + j) & 0xff).toString(16).toUpperCase().padStart(2, "0");
      }
      const mapped = cmap.map.get(hex);
      if (mapped !== undefined) {
        out += mapped;
        hits += 1;
      }
    }
    if (hits > 0) {
      return out;
    }
  }
  return unescaped;
}

interface ParsedPdfObject {
  readonly num: number;
  readonly header: string;
  readonly streamText?: string | undefined;
}

function tryDecompressStream(header: string, rawStreamLatin1: string): string {
  const buf = Buffer.from(rawStreamLatin1, "latin1");
  const isFlate = /\/Filter\s*(?:\[[^\]]*)?\/FlateDecode/.test(header);
  if (isFlate) {
    try {
      return inflateSync(buf, { maxOutputLength: MAX_INFLATE_BYTES }).toString("latin1");
    } catch {
      // 某些 PDF 流头部或尾部多 1-2 字节空白，尝试裁剪后解压
      try {
        return inflateSync(Buffer.from(rawStreamLatin1.trimEnd(), "latin1"), {
          maxOutputLength: MAX_INFLATE_BYTES
        }).toString("latin1");
      } catch {
        return "";
      }
    }
  }
  // 其他二进制滤镜（DCTDecode 图片 / JPXDecode / ASCII85 等）跳过
  if (/\/Filter\b/.test(header)) {
    return "";
  }
  return rawStreamLatin1;
}

function extractTextFromContentStream(
  content: string,
  fontNameToCMap: Map<string, CMapTable>,
  fallbackCMap: CMapTable | undefined
): string {
  const lines: string[] = [];
  let currentLine = "";
  let currentFont: string | undefined;
  let lastY: number | undefined;

  const flushLine = (): void => {
    const cleaned = currentLine.replace(/[ \t]{2,}/g, " ").trim();
    if (cleaned) {
      lines.push(cleaned);
    }
    currentLine = "";
  };

  for (const btMatch of content.matchAll(/\bBT\b([\s\S]*?)\bET\b/g)) {
    const block = btMatch[1] ?? "";
    const tokenRe =
      /\/([A-Za-z0-9_.+-]+)\s+[-+]?\d*\.?\d+\s+Tf\b|([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+T[dD]\b|[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+Tm\b|\bT\*\b|\(((?:\\.|[^\\()])*)\)\s*(?:Tj|'|")|<([0-9A-Fa-f\s]+)>\s*(?:Tj|'|")|\[((?:\\.|[^\]])*?)\]\s*TJ\b/g;

    for (const m of block.matchAll(tokenRe)) {
      if (m[1] !== undefined) {
        currentFont = m[1];
        continue;
      }
      if (m[2] !== undefined && m[3] !== undefined) {
        // dx dy Td/TD
        const dy = Number(m[3]);
        if (Math.abs(dy) > 1) {
          flushLine();
        }
        continue;
      }
      if (m[4] !== undefined && m[5] !== undefined) {
        // a b c d x y Tm
        const y = Number(m[5]);
        if (lastY !== undefined && Math.abs(y - lastY) > 2) {
          flushLine();
        } else if (currentLine && !currentLine.endsWith(" ")) {
          // 同行不同单元格（如表格列）插入空格分隔
          currentLine += " ";
        }
        lastY = y;
        continue;
      }
      if (m[0] === "T*") {
        flushLine();
        continue;
      }

      const activeCMap = currentFont ? fontNameToCMap.get(currentFont) : undefined;
      if (m[6] !== undefined) {
        currentLine += decodeLiteralStringWithCMap(m[6], activeCMap);
      } else if (m[7] !== undefined) {
        currentLine += decodeHexStringWithCMap(m[7], activeCMap, fallbackCMap);
      } else if (m[8] !== undefined) {
        const arrayBody = m[8];
        const elemRe = /\(((?:\\.|[^\\()])*)\)|<([0-9A-Fa-f\s]+)>|([-+]?\d*\.?\d+)/g;
        for (const el of arrayBody.matchAll(elemRe)) {
          if (el[1] !== undefined) {
            currentLine += decodeLiteralStringWithCMap(el[1], activeCMap);
          } else if (el[2] !== undefined) {
            currentLine += decodeHexStringWithCMap(el[2], activeCMap, fallbackCMap);
          } else if (el[3] !== undefined) {
            const kern = Number(el[3]);
            if (kern <= -150 && currentLine && !currentLine.endsWith(" ")) {
              currentLine += " ";
            }
          }
        }
      }
    }
  }

  flushLine();
  return lines.join("\n").trim();
}

/**
 * 纯 Node 零依赖解析 PDF Buffer 中的可读文本（支持中文 /ToUnicode CMap 与标准流）。
 */
export function extractPdfTextFromBuffer(rawBuf: Buffer): string {
  const latin = rawBuf.toString("latin1");
  const objects = new Map<number, ParsedPdfObject>();
  const cmapsByObj = new Map<number, CMapTable>();
  const fontObjToToUnicodeObj = new Map<number, number>();
  const fontNameToFontObj = new Map<string, number>();

  const objRe = /(\d+)\s+\d+\s+obj\b([\s\S]*?)endobj/g;
  let objCount = 0;
  for (const m of latin.matchAll(objRe)) {
    if (objCount >= MAX_PDF_OBJECTS) break;
    objCount += 1;
    const num = Number(m[1]);
    const body = m[2] ?? "";
    const streamMatch = /([\s\S]*?)\bstream\r?\n([\s\S]*?)\r?\n?endstream/.exec(body);

    const header = streamMatch ? streamMatch[1]! : body;
    let streamText: string | undefined;

    if (streamMatch) {
      // 跳过明显非文本流（图片、字体二进制、元数据 XML、ICC 色彩配置）
      const isBinaryAsset =
        /\/Subtype\s*\/Image\b/.test(header) ||
        /\/Subtype\s*\/Type1C\b/.test(header) ||
        /\/Subtype\s*\/CIDFontType0C\b/.test(header) ||
        /\/Subtype\s*\/XML\b/.test(header) ||
        /\/Length1\s+\d+/.test(header);
      if (!isBinaryAsset) {
        streamText = tryDecompressStream(header, streamMatch[2]!);
      }
    }

    objects.set(num, { num, header, streamText });

    // 收集 Font -> /ToUnicode 引用
    const toUniMatch = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(header);
    if (toUniMatch?.[1]) {
      fontObjToToUnicodeObj.set(num, Number(toUniMatch[1]));
    }

    // 收集 /Font << /F4 4 0 R /F5 5 0 R >> 名称映射
    for (const fontDictMatch of header.matchAll(/\/Font\s*<<([\s\S]*?)>>/g)) {
      const dictBody = fontDictMatch[1] ?? "";
      for (const entry of dictBody.matchAll(/\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+\d+\s+R/g)) {
        fontNameToFontObj.set(entry[1]!, Number(entry[2]!));
      }
    }

    // 若本身就是独立 Font 资源字典（如 `<< /F1 5 0 R /F2 6 0 R >>`）
    if (!header.includes("/Type ") && /\/[A-Za-z0-9_.+-]+\s+\d+\s+\d+\s+R/.test(header)) {
      for (const entry of header.matchAll(/\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+\d+\s+R/g)) {
        const name = entry[1]!;
        if (/^(?:F|TT|C|T|R)\d/i.test(name)) {
          fontNameToFontObj.set(name, Number(entry[2]!));
        }
      }
    }

    if (streamText && (streamText.includes("beginbfchar") || streamText.includes("beginbfrange"))) {
      const cmap = parseToUnicodeCMap(streamText);
      if (cmap) {
        cmapsByObj.set(num, cmap);
      }
    }
  }

  // 构建 fontName -> CMap 映射与兜底合并 CMap
  const fontNameToCMap = new Map<string, CMapTable>();
  for (const [fontName, fontObjNum] of fontNameToFontObj.entries()) {
    const toUniObj = fontObjToToUnicodeObj.get(fontObjNum);
    if (toUniObj !== undefined) {
      const cmap = cmapsByObj.get(toUniObj);
      if (cmap) {
        fontNameToCMap.set(fontName, cmap);
      }
    }
  }

  let fallbackCMap: CMapTable | undefined;
  if (cmapsByObj.size > 0) {
    const merged = new Map<string, string>();
    let defaultLen = 2;
    for (const cm of cmapsByObj.values()) {
      defaultLen = cm.codeByteLen;
      for (const [k, v] of cm.map.entries()) {
        if (!merged.has(k)) {
          merged.set(k, v);
        }
      }
    }
    fallbackCMap = { codeByteLen: defaultLen, map: merged };
  }

  // 提取全部含 BT...ET 的页面内容流
  const chunks: string[] = [];
  for (const obj of objects.values()) {
    if (!obj.streamText || cmapsByObj.has(obj.num)) {
      continue;
    }
    if (!obj.streamText.includes("BT") || !obj.streamText.includes("ET")) {
      continue;
    }
    const text = extractTextFromContentStream(obj.streamText, fontNameToCMap, fallbackCMap);
    if (text) {
      chunks.push(text);
    }
  }

  // 兜底：若部分非标准 PDF 流未封装在 obj/endobj 或无 BT/ET 包裹，保留原始流扫描
  if (chunks.length === 0) {
    for (const obj of objects.values()) {
      if (!obj.streamText || cmapsByObj.has(obj.num)) continue;
      const simplePieces: string[] = [];
      for (const m of obj.streamText.matchAll(/\(((?:\\.|[^\\()])*)\)\s*Tj|\[((?:[^\]])*?)\]\s*TJ/g)) {
        if (m[1] !== undefined) {
          simplePieces.push(unescapePdfLiteral(m[1]));
        } else if (m[2] !== undefined) {
          let row = "";
          for (const inner of m[2].matchAll(/\(((?:\\.|[^\\()])*)\)/g)) {
            row += unescapePdfLiteral(inner[1] ?? "");
          }
          if (row) simplePieces.push(row);
        }
      }
      const joined = simplePieces.join(" ").replace(/\s{2,}/g, " ").trim();
      if (joined) {
        chunks.push(joined);
      }
    }
  }

  return chunks.join("\n\n").trim();
}
