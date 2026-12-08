/**
 * LinEDA - P11-2 局部精确编辑工具 (edit_file)
 *
 * 支持基于 search/replace 的精确局部替换、唯一性校验、行号与 Diff 预览，
 * 并严格复用共享路径安全守卫 (path-guard)。
 */

import { readFile, stat } from "node:fs/promises";
import type { FileChangeDiffRecord } from "../contracts/services.ts";
import type { ToolDefinition } from "../contracts/tool.ts";
import { atomicWriteTextFile } from "./atomic-write.ts";
import { countDiffStats, formatUnifiedDiff } from "./diff.ts";
import { resolveSafeExistingPath } from "./path-guard.ts";

export interface FilesEditOptions {
  rootDir: string;
  maxFileBytes?: number | undefined;
  onFileEdited?: ((change: Omit<FileChangeDiffRecord, "updatedAt">) => void) | undefined;
}

const DEFAULT_MAX_FILE_BYTES = 1_048_576;

export interface AppliedEditPreview {
  nextContent: string;
  replacements: number;
  startLine: number;
  endLine: number;
  diffLines: string[];
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) {
      break;
    }
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

/**
 * 在文本中应用精确字符串替换，并返回替换结果、首处行号范围及 Diff 预览。
 */
export function applyTextEdit(
  original: string,
  target: string,
  replacement: string,
  replaceAll = false
): AppliedEditPreview {
  if (target === "") {
    throw new Error("参数校验失败: target 不能为空字符串");
  }

  let effectiveTarget = target;
  let effectiveReplacement = replacement;
  let count = countOccurrences(original, effectiveTarget);

  // 若原文件使用 CRLF 而模型传入 LF，自动适配并保留文件原有换行风格
  if (count === 0 && original.includes("\r\n") && !target.includes("\r\n")) {
    const crlfTarget = target.replace(/\n/g, "\r\n");
    const crlfCount = countOccurrences(original, crlfTarget);
    if (crlfCount > 0) {
      effectiveTarget = crlfTarget;
      effectiveReplacement = replacement.replace(/\r?\n/g, "\r\n");
      count = crlfCount;
    }
  }

  if (count === 0) {
    throw new Error("编辑失败: 未在目标文件中找到匹配的 target 内容");
  }
  if (count > 1 && !replaceAll) {
    throw new Error(
      `编辑失败: target 在文件中出现 ${count} 次（非唯一）。请补充更多上下文，或设置 replaceAll=true`
    );
  }

  const firstIdx = original.indexOf(effectiveTarget);
  const startLine = original.slice(0, firstIdx).split(/\r?\n/).length;
  const replacedLineCount = effectiveReplacement.split(/\r?\n/).length;
  const endLine = startLine + Math.max(0, replacedLineCount - 1);

  const nextContent = replaceAll
    ? original.split(effectiveTarget).join(effectiveReplacement)
    : original.slice(0, firstIdx) +
      effectiveReplacement +
      original.slice(firstIdx + effectiveTarget.length);

  const diffLines = formatUnifiedDiff(original, nextContent, 30);

  return {
    nextContent,
    replacements: replaceAll ? count : 1,
    startLine,
    endLine,
    diffLines
  };
}

/**
 * 供策略审批弹窗调用：读取当前文件并生成待审批的局部编辑 Diff 预览。
 */
export async function buildEditDiffPreview(
  rootDir: string,
  targetPath: string,
  target: string,
  replacement: string,
  replaceAll = false
): Promise<string[]> {
  try {
    const safePath = await resolveSafeExistingPath(rootDir, targetPath);
    const original = await readFile(safePath, "utf-8");
    return applyTextEdit(original, target, replacement, replaceAll).diffLines;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return [`(无法生成编辑 Diff 预览: ${msg})`];
  }
}

export function createEditFileTool(options: FilesEditOptions): ToolDefinition {
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

  return {
    name: "edit_file",
    description:
      "对工作目录内已有文件执行局部精确替换（基于 target/replacement，无需全量覆写，返回行号与 Diff 预览）。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对于工作目录的目标文件路径" },
        target: { type: "string", description: "要被替换的原文本片段（默认要求在文件内唯一匹配）" },
        replacement: { type: "string", description: "替换后的新文本片段（传空字符串表示删除）" },
        replaceAll: {
          type: "boolean",
          description: "是否替换文件内全部匹配项，默认 false"
        }
      },
      required: ["path", "target", "replacement"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      for (const key of Object.keys(args)) {
        if (
          key !== "path" &&
          key !== "target" &&
          key !== "replacement" &&
          key !== "replaceAll"
        ) {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawPath = args["path"];
      const target = args["target"];
      const replacement = args["replacement"];
      const replaceAll = args["replaceAll"] ?? false;

      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }
      if (typeof target !== "string" || target.length === 0) {
        throw new Error("参数校验失败: target 必须是非空字符串");
      }
      if (typeof replacement !== "string") {
        throw new Error("参数校验失败: replacement 必须是字符串");
      }
      if (typeof replaceAll !== "boolean") {
        throw new Error("参数校验失败: replaceAll 必须是布尔值");
      }

      const safeFile = await resolveSafeExistingPath(options.rootDir, rawPath);
      const info = await stat(safeFile);
      if (!info.isFile()) {
        throw new Error(`编辑失败: 目标 '${rawPath}' 不是普通文件`);
      }
      if (info.size > maxBytes) {
        throw new Error(`编辑拒绝: 文件大小 (${info.size} 字节) 超过上限 (${maxBytes} 字节)`);
      }

      const original = await readFile(safeFile, "utf-8");
      const applied = applyTextEdit(original, target, replacement, replaceAll);
      const nextBytes = Buffer.byteLength(applied.nextContent, "utf-8");
      if (nextBytes > maxBytes) {
        throw new Error(`编辑拒绝: 修改后文件大小 (${nextBytes} 字节) 超过上限 (${maxBytes} 字节)`);
      }

      await atomicWriteTextFile(safeFile, applied.nextContent, {
        rootDir: options.rootDir,
        signal,
        createBackup: true
      });

      if (options.onFileEdited) {
        const { addedLines, removedLines } = countDiffStats(applied.diffLines);
        options.onFileEdited({
          path: rawPath,
          kind: "edit",
          addedLines,
          removedLines,
          diffLines: applied.diffLines
        });
      }

      const lineInfo =
        applied.startLine === applied.endLine
          ? `L${applied.startLine}`
          : `L${applied.startLine}-L${applied.endLine}`;
      return [
        `成功编辑 ${rawPath}（替换 ${applied.replacements} 处，首处位于 ${lineInfo}）`,
        ...applied.diffLines
      ].join("\n");
    }
  };
}
