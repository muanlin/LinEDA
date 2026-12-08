/**
 * LinEDA - 多模态附件校验、安全加载与摘要工具
 *
 * 职责：
 * 1. 对外部输入（Web API / JSONL / 工具返回）中的 `ContentPart[]` 执行严格运行时校验；
 * 2. 将工作区路径型文件附件（`source.type === "path"`）经 `resolveSafeExistingPath` 安全读取并物化为
 *    `image`（base64）或 `file`（text/base64），防止越界与超大文件撑爆内存；
 * 3. 提供纯文本摘要与 MIME 类型判定工具，供纯文本模型降级、TUI 展示与检索索引使用。
 */

import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { ContentPart, ImageMediaType } from "../contracts/model.ts";
import {
  detectOfficeDocumentKind,
  extractOfficeDocumentMarkdown
} from "../core/shared/ooxml.ts";
import { extractPdfTextFromBuffer } from "../core/shared/pdf-text.ts";
import { resolveSafeExistingPath } from "../core/shared/path-guard.ts";

export const MAX_ATTACHMENTS_PER_MESSAGE = 8;
export const MAX_BINARY_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_TEXT_ATTACHMENT_CHARS = 128_000;

const VALID_IMAGE_MEDIA_TYPES = new Set<ImageMediaType>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
]);

const EXT_TO_IMAGE_MIME: Readonly<Record<string, ImageMediaType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".eprj3": "application/json",
  ".kicad_sch": "text/plain",
  ".kicad_pcb": "text/plain",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".ts": "text/typescript",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".py": "text/x-python",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cpp": "text/x-c++",
  ".html": "text/html",
  ".css": "text/css"
};

export function isImageMediaType(value: string): value is ImageMediaType {
  return VALID_IMAGE_MEDIA_TYPES.has(value as ImageMediaType);
}

export function isTextLikeMimeType(mimeType: string): boolean {
  const lower = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  return (
    lower.startsWith("text/") ||
    lower === "application/json" ||
    lower === "application/xml" ||
    lower === "application/yaml" ||
    lower === "application/x-yaml" ||
    lower === "application/javascript" ||
    lower === "image/svg+xml"
  );
}

export function inferMimeTypeFromFilename(filename: string): string {
  const ext = extname(filename).toLowerCase();
  return EXT_TO_IMAGE_MIME[ext] ?? EXT_TO_MIME[ext] ?? "application/octet-stream";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 校验并规范化外部传入的 `ContentPart[]`（支持 text / image / file）。
 */
export function validateContentParts(raw: unknown): ContentPart[] {
  if (!Array.isArray(raw)) {
    throw new Error("attachments / parts 必须是数组");
  }
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`单条消息最多附带 ${MAX_ATTACHMENTS_PER_MESSAGE} 个多模态块`);
  }

  const out: ContentPart[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isRecord(item) || typeof item["type"] !== "string") {
      throw new Error(`第 ${i + 1} 个附件格式非法：缺少 type 字段`);
    }

    if (item["type"] === "text") {
      if (typeof item["text"] !== "string") {
        throw new Error(`第 ${i + 1} 个文本块缺少 text 字符串`);
      }
      out.push({ type: "text", text: item["text"] });
      continue;
    }

    if (item["type"] === "image") {
      const src = item["source"];
      if (!isRecord(src) || typeof src["type"] !== "string") {
        throw new Error(`第 ${i + 1} 个图像附件缺少合法的 source`);
      }
      const alt = typeof item["alt"] === "string" ? item["alt"] : undefined;
      const detail =
        item["detail"] === "auto" || item["detail"] === "low" || item["detail"] === "high"
          ? item["detail"]
          : undefined;

      if (src["type"] === "base64") {
        const mediaType = src["mediaType"];
        const data = src["data"];
        if (typeof mediaType !== "string" || !isImageMediaType(mediaType)) {
          throw new Error(
            `第 ${i + 1} 个图像附件 mediaType 不受支持: '${String(mediaType)}'（仅支持 png/jpeg/webp/gif）`
          );
        }
        if (typeof data !== "string" || data.trim() === "") {
          throw new Error(`第 ${i + 1} 个图像附件缺少 base64 data`);
        }
        const approxBytes = Math.ceil((data.length * 3) / 4);
        if (approxBytes > MAX_BINARY_ATTACHMENT_BYTES) {
          throw new Error(`第 ${i + 1} 个图像附件体积超出上限 (${MAX_BINARY_ATTACHMENT_BYTES} bytes)`);
        }
        out.push({
          type: "image",
          source: { type: "base64", mediaType, data },
          ...(alt !== undefined ? { alt } : {}),
          ...(detail !== undefined ? { detail } : {})
        });
        continue;
      }

      if (src["type"] === "url") {
        const url = src["url"];
        if (typeof url !== "string" || !/^https?:\/\//i.test(url.trim())) {
          throw new Error(`第 ${i + 1} 个图像 URL 必须以 http:// 或 https:// 开头`);
        }
        out.push({
          type: "image",
          source: { type: "url", url: url.trim() },
          ...(alt !== undefined ? { alt } : {}),
          ...(detail !== undefined ? { detail } : {})
        });
        continue;
      }

      throw new Error(`第 ${i + 1} 个图像附件 source.type 非法: '${src["type"]}'`);
    }

    if (item["type"] === "file") {
      const filename = typeof item["filename"] === "string" ? item["filename"].trim() : "";
      if (!filename) {
        throw new Error(`第 ${i + 1} 个文件附件缺少 filename`);
      }
      const mimeType =
        typeof item["mimeType"] === "string" && item["mimeType"].trim() !== ""
          ? item["mimeType"].trim()
          : inferMimeTypeFromFilename(filename);
      const src = item["source"];
      if (!isRecord(src) || typeof src["type"] !== "string") {
        throw new Error(`第 ${i + 1} 个文件附件 '${filename}' 缺少合法 source`);
      }
      const sizeBytes =
        typeof item["sizeBytes"] === "number" && Number.isFinite(item["sizeBytes"])
          ? item["sizeBytes"]
          : undefined;

      if (src["type"] === "text") {
        if (typeof src["text"] !== "string") {
          throw new Error(`文件附件 '${filename}' 缺少 text 内容`);
        }
        const text =
          src["text"].length > MAX_TEXT_ATTACHMENT_CHARS
            ? `${src["text"].slice(0, MAX_TEXT_ATTACHMENT_CHARS)}\n...[文件内容已截断]`
            : src["text"];
        out.push({
          type: "file",
          filename,
          mimeType,
          source: { type: "text", text },
          sizeBytes: sizeBytes ?? Buffer.byteLength(text, "utf-8")
        });
        continue;
      }

      if (src["type"] === "base64") {
        const data = src["data"];
        if (typeof data !== "string" || data.trim() === "") {
          throw new Error(`文件附件 '${filename}' 缺少 base64 data`);
        }
        const approxBytes = Math.ceil((data.length * 3) / 4);
        if (approxBytes > MAX_BINARY_ATTACHMENT_BYTES) {
          throw new Error(`文件附件 '${filename}' 体积超出上限 (${MAX_BINARY_ATTACHMENT_BYTES} bytes)`);
        }
        out.push({
          type: "file",
          filename,
          mimeType,
          source: { type: "base64", data },
          sizeBytes: sizeBytes ?? approxBytes
        });
        continue;
      }

      if (src["type"] === "path") {
        const relPath = typeof src["path"] === "string" ? src["path"].trim() : "";
        if (!relPath) {
          throw new Error(`文件附件 '${filename}' 缺少 path`);
        }
        out.push({
          type: "file",
          filename,
          mimeType,
          source: { type: "path", path: relPath },
          ...(sizeBytes !== undefined ? { sizeBytes } : {})
        });
        continue;
      }

      throw new Error(`文件附件 '${filename}' 的 source.type 非法: '${src["type"]}'`);
    }

    throw new Error(`不支持的附件类型 '${item["type"]}'（仅支持 text / image / file）`);
  }

  return out;
}

function clipAttachmentText(rawText: string): string {
  return rawText.length > MAX_TEXT_ATTACHMENT_CHARS
    ? `${rawText.slice(0, MAX_TEXT_ATTACHMENT_CHARS)}\n...[文件内容已截断，原长 ${rawText.length} 字符]`
    : rawText;
}

function tryConvertOfficeBufferToTextPart(
  filename: string,
  buf: Buffer,
  sizeBytes: number
): ContentPart | undefined {
  const officeKind = detectOfficeDocumentKind(filename);
  if (!officeKind) {
    return undefined;
  }
  try {
    const extracted = extractOfficeDocumentMarkdown(filename, buf);
    if (!extracted) {
      return undefined;
    }
    const text = clipAttachmentText(
      extracted.markdown || `(${officeKind.toUpperCase()} 文档无文本内容)`
    );
    return {
      type: "file",
      filename,
      mimeType: "text/markdown",
      source: { type: "text", text },
      sizeBytes
    };
  } catch {
    return undefined;
  }
}

function tryConvertPdfBufferToTextPart(
  filename: string,
  mimeType: string,
  buf: Buffer,
  sizeBytes: number
): ContentPart | undefined {
  if (mimeType !== "application/pdf" && !filename.toLowerCase().endsWith(".pdf")) {
    return undefined;
  }
  try {
    const extracted = extractPdfTextFromBuffer(buf);
    if (!extracted) {
      return undefined;
    }
    return {
      type: "file",
      filename,
      mimeType: "text/plain",
      source: { type: "text", text: clipAttachmentText(extracted) },
      sizeBytes
    };
  } catch {
    return undefined;
  }
}

/**
 * 将本地相对文件路径数组构建为待物化的 `ContentPart[]`（供 CLI `-i`/`-f` 与 TUI `/attach` 使用）。
 */
export function createPathAttachments(paths: readonly string[]): ContentPart[] {
  const out: ContentPart[] = [];
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const filename = basename(trimmed);
    out.push({
      type: "file",
      filename,
      mimeType: inferMimeTypeFromFilename(filename),
      source: { type: "path", path: trimmed }
    });
  }
  return out;
}

/**
 * 将工作区相对路径型附件（`file` + `source.type === "path"`）经 path-guard 安全物化为
 * `image`（base64）或 `file`（text / base64），并自动对 `.docx`/`.xlsx`/`.pptx` 解包为 Markdown 文本。
 */
export async function materializeAttachments(
  rootDir: string,
  parts: readonly ContentPart[]
): Promise<ContentPart[]> {
  const result: ContentPart[] = [];
  for (const part of parts) {
    if (part.type === "file" && part.source.type === "base64") {
      // Web UI 上传的 Office OOXML 与含文本 PDF 自动在服务端提取为可读文本，兼容全系模型（防止 OpenAI 兼容接口 HTTP 400）
      if (detectOfficeDocumentKind(part.filename)) {
        const buf = Buffer.from(part.source.data, "base64");
        const converted = tryConvertOfficeBufferToTextPart(
          part.filename,
          buf,
          part.sizeBytes ?? buf.length
        );
        if (converted) {
          result.push(converted);
          continue;
        }
      }
      if (part.mimeType === "application/pdf" || part.filename.toLowerCase().endsWith(".pdf")) {
        const buf = Buffer.from(part.source.data, "base64");
        const convertedPdf = tryConvertPdfBufferToTextPart(
          part.filename,
          part.mimeType,
          buf,
          part.sizeBytes ?? buf.length
        );
        if (convertedPdf) {
          result.push(convertedPdf);
          continue;
        }
      }
      result.push(part);
      continue;
    }

    if (part.type !== "file" || part.source.type !== "path") {
      result.push(part);
      continue;
    }

    const safeAbs = await resolveSafeExistingPath(rootDir, part.source.path);
    const st = await stat(safeAbs);
    if (!st.isFile()) {
      throw new Error(`附件路径 '${part.source.path}' 不是普通文件`);
    }
    if (st.size > MAX_BINARY_ATTACHMENT_BYTES) {
      throw new Error(
        `附件文件 '${part.source.path}' 体积 (${st.size} bytes) 超出上限 (${MAX_BINARY_ATTACHMENT_BYTES} bytes)`
      );
    }

    const filename = part.filename || basename(safeAbs);
    const mimeType =
      part.mimeType && part.mimeType !== "application/octet-stream"
        ? part.mimeType
        : inferMimeTypeFromFilename(filename);

    const buf = await readFile(safeAbs);
    if (isImageMediaType(mimeType)) {
      result.push({
        type: "image",
        source: { type: "base64", mediaType: mimeType, data: buf.toString("base64") },
        alt: filename
      });
      continue;
    }

    const officePart = tryConvertOfficeBufferToTextPart(filename, buf, st.size);
    if (officePart) {
      result.push(officePart);
      continue;
    }

    const pdfTextPart = tryConvertPdfBufferToTextPart(filename, mimeType, buf, st.size);
    if (pdfTextPart) {
      result.push(pdfTextPart);
      continue;
    }

    if (isTextLikeMimeType(mimeType)) {
      const text = clipAttachmentText(buf.toString("utf-8"));
      result.push({
        type: "file",
        filename,
        mimeType,
        source: { type: "text", text },
        sizeBytes: st.size
      });
      continue;
    }

    result.push({
      type: "file",
      filename,
      mimeType,
      source: { type: "base64", data: buf.toString("base64") },
      sizeBytes: st.size
    });
  }
  return result;
}

/**
 * 为纯文本展示、日志检索和纯文本模型降级生成紧凑可读的附件摘要标签。
 */
export function formatAttachmentSummary(parts: readonly ContentPart[]): string {
  const labels: string[] = [];
  for (const p of parts) {
    if (p.type === "image") {
      const name = p.alt ?? (p.source.type === "base64" ? p.source.mediaType : p.source.url);
      labels.push(`图片: ${name}`);
    } else if (p.type === "file") {
      labels.push(`文件: ${p.filename} (${p.mimeType})`);
    }
  }
  return labels.length > 0 ? `[附件: ${labels.join(", ")}]` : "";
}
