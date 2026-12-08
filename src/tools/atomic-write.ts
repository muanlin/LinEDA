/**
 * LinEDA - 原子文件写入、覆写前备份与残缺文件保护 (atomic-write)
 *
 * 防止模型在写文件时因 max_tokens 截断、网络断流、超时或强制中断导致目标文件残缺/损坏：
 * 1. 临时文件 + fsync + 原子 rename 写入，中断时自动清理临时文件，绝不破坏原文件；
 * 2. 覆写已有文件前滚动备份至 `.lineda/file-backups/`（自动清理旧快照）；
 * 3. 写入前完整性守卫：拦截非法/截断 `.json`、严重括号未闭合的代码截断与省略占位符覆写；
 * 4. 截断/中断草稿抢救：从不完整 JSON 工具参数中提取已生成片段并保存至 `.lineda/interrupted-writes/`。
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, open, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, relative, resolve } from "node:path";

export const FILE_BACKUPS_REL_DIR = ".lineda/file-backups";
export const INTERRUPTED_WRITES_REL_DIR = ".lineda/interrupted-writes";

const MAX_BACKUP_SNAPSHOTS = 30;
const MAX_INTERRUPTED_DRAFTS = 30;

const JSON_EXTS = new Set([".json"]);
const BRACE_CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".rs",
  ".go",
  ".java"
]);
const TEXT_CODE_EXTS = new Set([
  ...BRACE_CODE_EXTS,
  ".py",
  ".html",
  ".htm",
  ".yaml",
  ".yml",
  ".toml",
  ".sh",
  ".ps1"
]);

const OMISSION_MARKER_RE =
  /(?:\/\/|#|\/\*|<!--)\s*(?:\.\.\.\s*(?:rest of|remaining|existing|unchanged|省略|其余|同上)|(?:省略|略去)(?:其余|剩余|中间|部分)?(?:代码|内容|逻辑)|existing\s+code\s+unchanged|rest\s+of\s+(?:the\s+)?(?:file|code))/i;

export interface AtomicWriteOptions {
  readonly rootDir?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly createBackup?: boolean | undefined;
}

export interface AtomicWriteResult {
  readonly backupRelPath?: string | undefined;
}

export interface WriteIntegrityCheck {
  readonly ok: boolean;
  readonly kind?: "invalid_json" | "unbalanced_braces" | "omission_placeholder" | undefined;
  readonly reason?: string | undefined;
}

export interface InterruptedDraftResult {
  readonly draftRelPath: string;
  readonly draftAbsPath: string;
  readonly metaRelPath: string;
  readonly bytes: number;
}

export interface ExtractedPartialWrite {
  readonly path?: string | undefined;
  readonly content?: string | undefined;
  readonly truncatedJson: boolean;
}

async function pruneOldEntries(dirAbs: string, maxKeep: number): Promise<void> {
  try {
    const entries = await readdir(dirAbs);
    if (entries.length <= maxKeep) {
      return;
    }
    const sorted = [...entries].sort();
    const toRemove = sorted.slice(0, sorted.length - maxKeep);
    for (const name of toRemove) {
      await rm(resolve(dirAbs, name), { recursive: true, force: true });
    }
  } catch {
    // 清理失败不影响主写盘流程
  }
}

async function backupExistingFile(rootDir: string, targetAbsPath: string): Promise<string | undefined> {
  if (!existsSync(targetAbsPath)) {
    return undefined;
  }
  try {
    const rel = relative(resolve(rootDir), targetAbsPath).replace(/\\/g, "/");
    if (rel.startsWith("..") || rel.startsWith(".lineda/")) {
      return undefined;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const shortHash = createHash("sha256").update(rel).digest("hex").slice(0, 8);
    const snapshotDirName = `${stamp}_${shortHash}`;
    const backupsRoot = resolve(rootDir, FILE_BACKUPS_REL_DIR);
    const destAbs = resolve(backupsRoot, snapshotDirName, rel);
    await mkdir(dirname(destAbs), { recursive: true });
    await cp(targetAbsPath, destAbs);
    void pruneOldEntries(backupsRoot, MAX_BACKUP_SNAPSHOTS);
    return `${FILE_BACKUPS_REL_DIR}/${snapshotDirName}/${rel}`;
  } catch {
    return undefined;
  }
}

/**
 * 原子写入 UTF-8 文本文件（临时文件 + fsync + rename），支持中止检查与覆写前滚动备份。
 */
export async function atomicWriteTextFile(
  targetAbsPath: string,
  content: string,
  options: AtomicWriteOptions = {}
): Promise<AtomicWriteResult> {
  if (options.signal?.aborted) {
    throw new Error("文件写入在开始前已取消，目标文件保持不变");
  }

  await mkdir(dirname(targetAbsPath), { recursive: true });

  let backupRelPath: string | undefined;
  if (options.createBackup !== false && options.rootDir && existsSync(targetAbsPath)) {
    backupRelPath = await backupExistingFile(options.rootDir, targetAbsPath);
  }

  const tmpPath = `${targetAbsPath}.lineda-tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const handle = await open(tmpPath, "w");
    try {
      await handle.writeFile(content, "utf-8");
      await handle.sync();
    } finally {
      await handle.close();
    }

    if (options.signal?.aborted) {
      await unlink(tmpPath).catch(() => {});
      throw new Error("文件写入过程中收到中断信号，已清理临时文件并保护原文件不被破坏");
    }

    await rename(tmpPath, targetAbsPath);
    return { ...(backupRelPath ? { backupRelPath } : {}) };
  } catch (err: unknown) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * 将中断或残缺的写入片段安全保存到 `.lineda/interrupted-writes/`，避免丢失内容且绝不污染原文件。
 */
export async function saveInterruptedWriteDraft(
  rootDir: string,
  targetPathHint: string | undefined,
  partialContent: string,
  reason: string
): Promise<InterruptedDraftResult> {
  const draftsRoot = resolve(rootDir, INTERRUPTED_WRITES_REL_DIR);
  await mkdir(draftsRoot, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rawBase = targetPathHint ? basename(targetPathHint) : "unnamed";
  const safeBase = rawBase.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "unnamed";
  const baseName = `${stamp}_${safeBase}`;
  const draftRelPath = `${INTERRUPTED_WRITES_REL_DIR}/${baseName}.partial`;
  const metaRelPath = `${INTERRUPTED_WRITES_REL_DIR}/${baseName}.meta.json`;
  const draftAbsPath = resolve(rootDir, draftRelPath);
  const metaAbsPath = resolve(rootDir, metaRelPath);

  const bytes = Buffer.byteLength(partialContent, "utf-8");
  await writeFile(draftAbsPath, partialContent, "utf-8");
  await writeFile(
    metaAbsPath,
    `${JSON.stringify(
      {
        targetPath: targetPathHint ?? null,
        reason,
        bytes,
        savedAt: new Date().toISOString()
      },
      null,
      2
    )}\n`,
    "utf-8"
  );

  void pruneOldEntries(draftsRoot, MAX_INTERRUPTED_DRAFTS * 2);

  return {
    draftRelPath,
    draftAbsPath,
    metaRelPath,
    bytes
  };
}

/**
 * 轻量词法扫描计算代码中的大括号净余量（忽略字符串、模板字面量与单/多行注释），
 * 仅用于识别模型输出截断导致的严重结构不完整。
 */
function countCodeBraceImbalance(code: string): { openBraces: number; closeBraces: number } {
  let openBraces = 0;
  let closeBraces = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]!;
    const next = code[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === "\"") {
        inDouble = false;
      }
      continue;
    }
    if (inTemplate) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === "`") {
        inTemplate = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "\"") {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      continue;
    }
    if (ch === "{") {
      openBraces += 1;
    } else if (ch === "}") {
      closeBraces += 1;
    }
  }

  return { openBraces, closeBraces };
}

/**
 * 写盘前内容完整性守卫：
 * 1. `.json` 强制校验语法合法性，拦截被截断的半成品 JSON；
 * 2. 代码文件拦截严重大括号未闭合（`open - close >= 3`）及覆写大文件时出现的省略占位符。
 */
export function validateWriteIntegrity(
  rawPath: string,
  content: string,
  existingContent: string | null
): WriteIntegrityCheck {
  const ext = extname(rawPath).toLowerCase();

  if (JSON_EXTS.has(ext)) {
    try {
      JSON.parse(content);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        kind: "invalid_json",
        reason: `JSON 内容语法不完整或被截断 (${msg})`
      };
    }
    return { ok: true };
  }

  if (existingContent !== null && TEXT_CODE_EXTS.has(ext)) {
    const oldLines = existingContent.split(/\r?\n/).length;
    const newLines = content.split(/\r?\n/).length;
    if (oldLines >= 40 && newLines < Math.floor(oldLines * 0.35) && OMISSION_MARKER_RE.test(content)) {
      return {
        ok: false,
        kind: "omission_placeholder",
        reason: `检测到疑似省略覆写：原文件共 ${oldLines} 行，新内容仅 ${newLines} 行且包含省略占位注释`
      };
    }
  }

  if (BRACE_CODE_EXTS.has(ext) && content.trim().length > 0) {
    const { openBraces, closeBraces } = countCodeBraceImbalance(content);
    if (openBraces - closeBraces >= 3) {
      return {
        ok: false,
        kind: "unbalanced_braces",
        reason: `检测到代码结构疑似截断：左大括号 ({=${openBraces}) 显著多于右大括号 (}=${closeBraces})`
      };
    }
  }

  return { ok: true };
}

/**
 * 从可能被截断的 JSON 字符串中尽力提取指定键的字符串值（支持标准 JSON 转义解码）。
 */
function extractJsonStringFieldLenient(rawJson: string, fieldName: string): string | undefined {
  const keyPattern = new RegExp(`"${fieldName}"\\s*:\\s*"`);
  const match = keyPattern.exec(rawJson);
  if (!match) {
    return undefined;
  }
  let i = match.index + match[0].length;
  let out = "";
  while (i < rawJson.length) {
    const ch = rawJson[i]!;
    if (ch === "\"") {
      break;
    }
    if (ch === "\\") {
      const next = rawJson[i + 1];
      if (next === undefined) {
        break;
      }
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === "\"") out += "\"";
      else if (next === "\\") out += "\\";
      else if (next === "/") out += "/";
      else if (next === "u" && i + 5 < rawJson.length) {
        const hex = rawJson.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        }
      } else {
        out += next;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 从完整或截断的工具调用参数中提取待写文件路径与内容片段，供中断/截断保护抢救草稿。
 */
export function extractPartialWriteCall(
  toolName: string,
  rawArguments: string
): ExtractedPartialWrite | undefined {
  if (toolName !== "write_file" && toolName !== "edit_file") {
    return undefined;
  }
  try {
    const parsed = JSON.parse(rawArguments) as Record<string, unknown>;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const path = typeof parsed["path"] === "string" ? parsed["path"] : undefined;
      const content =
        typeof parsed["content"] === "string"
          ? parsed["content"]
          : typeof parsed["replacement"] === "string"
            ? parsed["replacement"]
            : undefined;
      return { path, content, truncatedJson: false };
    }
  } catch {
    // JSON 被截断，回退到容错字符串提取
  }
  const path = extractJsonStringFieldLenient(rawArguments, "path");
  const content =
    extractJsonStringFieldLenient(rawArguments, "content") ??
    extractJsonStringFieldLenient(rawArguments, "replacement");
  if (path === undefined && content === undefined) {
    return { truncatedJson: true };
  }
  return { path, content, truncatedJson: true };
}
