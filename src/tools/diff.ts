/**
 * LinEDA - 文件变更 Diff 预览生成工具
 *
 * 用于在审批弹窗或预览场景中生成简洁的统一 Diff 片段。
 */

import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const DEFAULT_MAX_DIFF_LINES = 36;
const CONTEXT_LINES = 2;

type DiffOp = { kind: "equal" | "del" | "add"; text: string };

function computeLineOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  const m = oldLines.length;
  const n = newLines.length;

  // 超大文件跳过 O(m*n) DP，直接退化为头尾摘要，避免卡顿事件循环
  if (m * n > 200_000) {
    return [
      ...oldLines.slice(0, 10).map((text): DiffOp => ({ kind: "del", text })),
      ...newLines.slice(0, 10).map((text): DiffOp => ({ kind: "add", text }))
    ];
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        row[j] = nextRow[j + 1]! + 1;
      } else {
        row[j] = Math.max(nextRow[j]!, row[j + 1]!);
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: "equal", text: oldLines[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ kind: "del", text: oldLines[i]! });
      i += 1;
    } else {
      ops.push({ kind: "add", text: newLines[j]! });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ kind: "del", text: oldLines[i++]! });
  }
  while (j < n) {
    ops.push({ kind: "add", text: newLines[j++]! });
  }
  return ops;
}

export function formatUnifiedDiff(
  oldText: string | null,
  newText: string,
  maxLines = DEFAULT_MAX_DIFF_LINES
): string[] {
  const newLines = newText.replace(/\r\n/g, "\n").split("\n");
  if (oldText === null) {
    const header = [`@@ 新建文件 (${newLines.length} 行) @@`];
    const body = newLines.slice(0, Math.max(1, maxLines - 2)).map((line) => `+ ${line}`);
    if (newLines.length > body.length) {
      body.push(`... (还有 ${newLines.length - body.length} 行)`);
    }
    return [...header, ...body];
  }

  const normalizedOld = oldText.replace(/\r\n/g, "\n");
  if (normalizedOld === newText.replace(/\r\n/g, "\n")) {
    return ["(文件内容无变更)"];
  }

  const oldLines = normalizedOld.split("\n");
  const ops = computeLineOps(oldLines, newLines);

  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.kind !== "equal") {
      changeIndices.push(idx);
    }
  }
  if (changeIndices.length === 0) {
    return ["(文件内容无变更)"];
  }

  const keep = new Uint8Array(ops.length);
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + CONTEXT_LINES);
    for (let k = start; k <= end; k++) {
      keep[k] = 1;
    }
  }

  const out: string[] = [];
  let inGap = false;
  for (let idx = 0; idx < ops.length; idx++) {
    if (!keep[idx]) {
      if (!inGap && out.length > 0) {
        out.push("@@ ... @@");
        inGap = true;
      }
      continue;
    }
    inGap = false;
    const op = ops[idx]!;
    const prefix = op.kind === "add" ? "+ " : op.kind === "del" ? "- " : "  ";
    out.push(`${prefix}${op.text}`);
    if (out.length >= maxLines - 1) {
      out.push("... (Diff 已截断，仅展示部分变更)");
      break;
    }
  }
  return out;
}

export async function buildFileDiffPreview(
  rootDir: string,
  targetPath: string,
  nextContent: string,
  maxLines = DEFAULT_MAX_DIFF_LINES
): Promise<string[]> {
  let oldText: string | null = null;
  try {
    oldText = await readFile(resolve(rootDir, targetPath), "utf-8");
  } catch {
    oldText = null;
  }
  return formatUnifiedDiff(oldText, nextContent, maxLines);
}

/**
 * 为待删除文件/目录生成内容摘要与 `- 行` Diff 预览。
 */
export async function buildDeleteDiffPreview(
  rootDir: string,
  targetPath: string,
  maxLines = DEFAULT_MAX_DIFF_LINES
): Promise<string[]> {
  try {
    const abs = resolve(rootDir, targetPath);
    const st = await lstat(abs);
    if (st.isDirectory()) {
      return [`@@ 删除目录: ${targetPath} @@`];
    }
    if (st.isSymbolicLink()) {
      return [`@@ 删除符号链接: ${targetPath} @@`];
    }
    if (st.size > 65_536) {
      return [`@@ 删除文件 (${st.size} 字节，内容过大略过预览) @@`];
    }
    const oldText = await readFile(abs, "utf-8");
    const normalized = oldText.replace(/\r\n/g, "\n");
    const trimmedTrailing = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
    const oldLines = trimmedTrailing.length === 0 ? [] : trimmedTrailing.split("\n");
    const header = [`@@ 删除文件 (${oldLines.length} 行) @@`];
    const body = oldLines.slice(0, Math.max(1, maxLines - 2)).map((line) => `- ${line}`);
    if (oldLines.length > body.length) {
      body.push(`... (还有 ${oldLines.length - body.length} 行)`);
    }
    return [...header, ...body];
  } catch {
    return [`@@ 删除: ${targetPath} @@`];
  }
}

export function countDiffStats(diffLines: readonly string[]): {
  addedLines: number;
  removedLines: number;
} {
  let addedLines = 0;
  let removedLines = 0;
  for (const line of diffLines) {
    if (line.startsWith("+ ")) {
      addedLines += 1;
    } else if (line.startsWith("- ")) {
      removedLines += 1;
    }
  }
  return { addedLines, removedLines };
}
