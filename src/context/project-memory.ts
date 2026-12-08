/**
 * LinEDA - P26 工作区项目记忆 (`LINEDA.md` / `AGENTS.md` / `.lineda/rules/*.md`)
 * 与 `@path/to/file` 瞬态上下文引用解析
 *
 * 复用 `src/tools/path-guard.ts` 路径守卫，严格拦截越界、符号链接逃逸、UNC 与敏感文件。
 */

import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join, relative } from "node:path";
import type { ContentPart } from "../contracts/model.ts";
import {
  detectOfficeDocumentKind,
  extractOfficeDocumentMarkdown
} from "../core/shared/ooxml.ts";
import {
  isInsideRoot,
  isSensitivePath,
  resolveSafeExistingPath
} from "../tools/path-guard.ts";
import { inferMimeTypeFromFilename, isImageMediaType } from "./attachments.ts";

const DEFAULT_MAX_INSTRUCTIONS_CHARS = 6_000;
const DEFAULT_MAX_MENTIONS = 8;
const DEFAULT_MAX_FILE_CHARS = 6_000;
const DEFAULT_MAX_TOTAL_MENTION_CHARS = 16_000;
const MAX_READ_BYTES = 256 * 1024;

const INSTRUCTION_CANDIDATES = [
  "LINEDA.md",
  ".lineda/LINEDA.md",
  "AGENTS.md"
] as const;

async function readBoundedTextFile(
  absPath: string,
  maxChars: number
): Promise<{ text: string; truncated: boolean; binary?: boolean } | undefined> {
  const info = await stat(absPath);
  if (!info.isFile()) {
    return undefined;
  }

  const readLen = Math.min(info.size, MAX_READ_BYTES);
  const fh = await open(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const { bytesRead } = await fh.read(buf, offset, readLen - offset, offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    const slice = buf.subarray(0, offset);
    if (slice.includes(0)) {
      return { text: "", truncated: false, binary: true };
    }
    const decoded = slice.toString("utf8");
    const clippedByBytes = info.size > MAX_READ_BYTES;
    if (decoded.length > maxChars) {
      return { text: decoded.slice(0, maxChars), truncated: true };
    }
    return { text: decoded, truncated: clippedByBytes };
  } finally {
    await fh.close();
  }
}

async function listRuleFiles(rootDir: string): Promise<string[]> {
  try {
    const safeRulesDir = await resolveSafeExistingPath(rootDir, ".lineda/rules");
    const entries = await readdir(safeRulesDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
      .map((e) => join(".lineda/rules", e.name).replace(/\\/g, "/"))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/**
 * 加载工作区指令记忆（`LINEDA.md` -> `.lineda/LINEDA.md` -> `AGENTS.md` -> `.lineda/rules/*.md`）
 */
export async function loadWorkspaceInstructions(
  rootDir: string,
  maxTotalChars = DEFAULT_MAX_INSTRUCTIONS_CHARS
): Promise<string | undefined> {
  const ruleFiles = await listRuleFiles(rootDir);
  const candidates = [...INSTRUCTION_CANDIDATES, ...ruleFiles];
  const sections: string[] = [];
  let remaining = Math.max(200, maxTotalChars);

  for (const relPath of candidates) {
    if (remaining <= 0) {
      break;
    }
    let safePath: string;
    try {
      safePath = await resolveSafeExistingPath(rootDir, relPath);
    } catch {
      continue;
    }
    try {
      const loaded = await readBoundedTextFile(safePath, remaining);
      if (!loaded || loaded.binary) {
        continue;
      }
      const trimmed = loaded.text.trim();
      if (trimmed === "") {
        continue;
      }
      const suffix = loaded.truncated ? "\n... [已截断至项目规范预算上限]" : "";
      sections.push(`--- ${relPath} ---\n${trimmed}${suffix}`);
      remaining -= trimmed.length;
    } catch {
      continue;
    }
  }

  if (sections.length === 0) {
    return undefined;
  }

  return `[工作区项目规范与记忆]\n${sections.join("\n\n")}`;
}

export interface AtMentionMatch {
  query: string;
  start: number;
  end: number;
}

/**
 * 匹配光标前正在输入的 `@path` 片段（用于 TUI / Web 自动补全；自动排除邮箱地址等）
 */
export function findAtMentionBeforeCursor(text: string, cursorPos: number): AtMentionMatch | undefined {
  const safeCursor = Math.max(0, Math.min(text.length, cursorPos));
  const before = text.slice(0, safeCursor);
  const m = /(?:^|[\s(\[{"'`:,，；：])@([^\s"'`<>()[\]{}，。；：、,!?;]*)$/.exec(before);
  if (!m) {
    return undefined;
  }
  const query = m[1] ?? "";
  const atIdx = before.length - query.length - 1;
  return { query, start: atIdx, end: safeCursor };
}

/**
 * 从用户输入中提取相对路径式的 `@path` 引用（自动排除邮箱地址等）
 */
export function extractAtFileMentions(input: string, maxMentions = DEFAULT_MAX_MENTIONS): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const pattern = /(?:^|[\s(\[{"'`:,，；：])@([^\s"'`<>()[\]{}，。；：、,!?;]+)/g;

  for (const match of input.matchAll(pattern)) {
    const raw = match[1]?.replace(/[.)\]"':]+$/, (m) => (m.includes(")") ? "" : m.replace(/^\.+/, ""))) ?? "";
    const cleaned = raw.replace(/\.+$/, "");
    if (!cleaned) {
      continue;
    }
    const looksLikeFileRef = cleaned.includes("/") || cleaned.includes("\\") || cleaned.includes(".");
    if (!looksLikeFileRef || seen.has(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    result.push(cleaned);
    if (result.length >= maxMentions) {
      break;
    }
  }

  return result;
}

/**
 * 解析并安全读取用户输入中引用的 `@file` 文本片段（仅本轮瞬态注入，不写入永久历史）
 */
export async function buildAtFileContextHint(
  rootDir: string,
  userInput: string,
  options?: {
    maxFileChars?: number | undefined;
    maxTotalChars?: number | undefined;
    maxMentions?: number | undefined;
  }
): Promise<string | undefined> {
  const mentions = extractAtFileMentions(userInput, options?.maxMentions ?? DEFAULT_MAX_MENTIONS);
  if (mentions.length === 0) {
    return undefined;
  }

  const maxFileChars = options?.maxFileChars ?? DEFAULT_MAX_FILE_CHARS;
  let remainingTotal = options?.maxTotalChars ?? DEFAULT_MAX_TOTAL_MENTION_CHARS;
  const parts: string[] = [];

  for (const relPath of mentions) {
    if (remainingTotal <= 0) {
      break;
    }
    let safePath: string;
    try {
      safePath = await resolveSafeExistingPath(rootDir, relPath);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("权限拒绝:") || msg.startsWith("路径非法:")) {
        parts.push(`--- @${relPath} ---\n[${msg}]`);
      }
      continue;
    }

    try {
      const cap = Math.min(maxFileChars, remainingTotal);
      const ext = extname(safePath).toLowerCase();
      const mime = inferMimeTypeFromFilename(safePath);

      // 图片与 PDF 交由 extractAtFileAttachments 以原生多模态附件方式发送，避免此处误报跳过
      if (isImageMediaType(mime) || ext === ".pdf") {
        continue;
      }

      // .docx / .xlsx / .pptx 自动解包为可读 Markdown 上下文
      if (detectOfficeDocumentKind(safePath)) {
        const st = await stat(safePath);
        if (st.isFile() && st.size <= 5 * 1024 * 1024) {
          const buf = await readFile(safePath);
          const extracted = extractOfficeDocumentMarkdown(safePath, buf);
          if (extracted) {
            const raw = extracted.markdown || `(${extracted.kind.toUpperCase()} 文档无文本内容)`;
            const clipped = raw.length > cap ? `${raw.slice(0, cap)}\n... [文档内容已截断]` : raw;
            parts.push(`--- @${relPath} (${extracted.kind.toUpperCase()}) ---\n${clipped}`);
            remainingTotal -= Math.min(raw.length, cap);
            continue;
          }
        }
      }

      const loaded = await readBoundedTextFile(safePath, cap);
      if (!loaded) {
        continue;
      }
      if (loaded.binary) {
        parts.push(`--- @${relPath} ---\n[已跳过二进制文件]`);
        continue;
      }
      const suffix = loaded.truncated ? "\n... [文件内容已截断]" : "";
      parts.push(`--- @${relPath} ---\n${loaded.text}${suffix}`);
      remainingTotal -= loaded.text.length;
    } catch {
      continue;
    }
  }

  if (parts.length === 0) {
    return undefined;
  }

  return `[用户 @文件引用上下文]\n${parts.join("\n\n")}`;
}

/**
 * 从用户输入中的 `@path` 引用自动提取工作区内的图片（PNG/JPEG/WebP/GIF）与 PDF 为待物化多模态附件，
 * 使 TUI / CLI / Headless / Web UI 均支持 `@diagram.png`、`@spec.pdf` 等 Codex 风格引用。
 */
export async function extractAtFileAttachments(
  rootDir: string,
  userInput: string,
  maxMentions = DEFAULT_MAX_MENTIONS
): Promise<ContentPart[]> {
  const mentions = extractAtFileMentions(userInput, maxMentions);
  if (mentions.length === 0) {
    return [];
  }
  const attachments: ContentPart[] = [];
  for (const relPath of mentions) {
    const mime = inferMimeTypeFromFilename(relPath);
    const ext = extname(relPath).toLowerCase();
    if (!isImageMediaType(mime) && ext !== ".pdf") {
      continue;
    }
    try {
      const safePath = await resolveSafeExistingPath(rootDir, relPath);
      const st = await stat(safePath);
      if (!st.isFile()) {
        continue;
      }
      attachments.push({
        type: "file",
        filename: basename(safePath),
        mimeType: mime,
        source: { type: "path", path: relPath },
        sizeBytes: st.size
      });
    } catch {
      continue;
    }
  }
  return attachments;
}

const SKIP_INDEX_DIRS = new Set([".git", ".ssh", "node_modules", "dist"]);

/**
 * 安全列举工作区相对文件路径（供 Web `@file` 自动补全使用）：
 * 严格跳过 `.git`、`node_modules`、敏感文件（`.env*` 等）与工作区外符号链接。
 */
export async function listSafeWorkspaceFiles(
  rootDir: string,
  query = "",
  limit = 20
): Promise<string[]> {
  const realRoot = await realpath(rootDir);
  const maxResults = Math.max(1, Math.min(50, Math.floor(limit)));
  const normQuery = query.trim().toLowerCase().replace(/\\/g, "/");
  const collected: string[] = [];
  const queue: Array<{ absDir: string; depth: number }> = [{ absDir: realRoot, depth: 0 }];
  let scannedDirs = 0;

  while (queue.length > 0 && scannedDirs < 200 && collected.length < 400) {
    const current = queue.shift()!;
    scannedDirs += 1;
    let entries;
    try {
      entries = await readdir(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const childAbs = join(current.absDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_INDEX_DIRS.has(entry.name) || current.depth >= 5) {
          continue;
        }
        try {
          const realChild = await realpath(childAbs);
          if (isInsideRoot(realRoot, realChild) && !isSensitivePath(realRoot, realChild)) {
            queue.push({ absDir: realChild, depth: current.depth + 1 });
          }
        } catch {
          continue;
        }
        continue;
      }

      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }
      try {
        const realFile = await realpath(childAbs);
        if (!isInsideRoot(realRoot, realFile) || isSensitivePath(realRoot, realFile)) {
          continue;
        }
        const st = await stat(realFile);
        if (!st.isFile()) {
          continue;
        }
        const rel = relative(realRoot, childAbs).replace(/\\/g, "/");
        if (!normQuery || rel.toLowerCase().includes(normQuery)) {
          collected.push(rel);
        }
      } catch {
        continue;
      }
    }
  }

  collected.sort((a, b) => {
    if (normQuery) {
      const aStarts = a.toLowerCase().startsWith(normQuery) ? 0 : 1;
      const bStarts = b.toLowerCase().startsWith(normQuery) ? 0 : 1;
      if (aStarts !== bStarts) {
        return aStarts - bStarts;
      }
    }
    return a.localeCompare(b);
  });

  return collected.slice(0, maxResults);
}
