/**
 * LinEDA - P11-2 代码检索工具 (glob / grep)
 *
 * 只读检索工作区内的文件名与文本内容：
 * - 统一受 path-guard 安全边界保护（禁止越界、符号链接逃逸与读取 .env / .git）
 * - 默认跳过 .git 与 node_modules，自动忽略二进制文件与超大文件
 */

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { ToolDefinition } from "../contracts/tool.ts";
import { isInsideRoot, isSensitivePath, resolveSafeExistingPath } from "./path-guard.ts";

export interface CodeSearchOptions {
  rootDir: string;
  maxGlobResults?: number | undefined;
  maxGrepResults?: number | undefined;
  maxFileBytes?: number | undefined;
}

const DEFAULT_MAX_GLOB_RESULTS = 100;
const DEFAULT_MAX_GREP_RESULTS = 50;
const DEFAULT_MAX_FILE_BYTES = 524_288;
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".lineda"]);

/**
 * 将简易 glob 表达式（支持 `*`、`**`、`?`、`{a,b}`）编译为正则表达式（针对 POSIX 相对路径）。
 */
export function compileGlobRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  // 若模式中不含 `/`（如 `*.ts`），则匹配任意层级下的文件名
  const effective = normalized.includes("/") ? normalized : `**/${normalized}`;

  let regexStr = "^";
  let i = 0;
  while (i < effective.length) {
    const ch = effective[i]!;
    if (ch === "*") {
      if (effective[i + 1] === "*") {
        if (effective[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 3;
          continue;
        }
        regexStr += ".*";
        i += 2;
        continue;
      }
      regexStr += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "{") {
      const closeIdx = effective.indexOf("}", i + 1);
      if (closeIdx !== -1) {
        const parts = effective
          .slice(i + 1, closeIdx)
          .split(",")
          .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        regexStr += `(?:${parts.join("|")})`;
        i = closeIdx + 1;
        continue;
      }
    }
    regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  regexStr += "$";
  return new RegExp(regexStr);
}

async function collectWorkspaceFiles(
  realRoot: string,
  startDir: string,
  visitedDirs = new Set<string>()
): Promise<Array<{ absPath: string; relPosix: string }>> {
  const realStart = await realpath(startDir);
  if (!isInsideRoot(realRoot, realStart) || visitedDirs.has(realStart)) {
    return [];
  }
  visitedDirs.add(realStart);

  const out: Array<{ absPath: string; relPosix: string }> = [];
  const entries = await readdir(realStart, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const childPath = join(realStart, entry.name);
    let realChild: string;
    try {
      realChild = await realpath(childPath);
    } catch {
      continue;
    }
    if (!isInsideRoot(realRoot, realChild) || isSensitivePath(realRoot, realChild)) {
      continue;
    }

    let info;
    try {
      info = await stat(realChild);
    } catch {
      continue;
    }

    if (info.isDirectory()) {
      const nested = await collectWorkspaceFiles(realRoot, realChild, visitedDirs);
      out.push(...nested);
    } else if (info.isFile()) {
      const relPosix = relative(realRoot, realChild).replace(/\\/g, "/");
      out.push({ absPath: realChild, relPosix });
    }
  }
  return out;
}

export function createGlobTool(options: CodeSearchOptions): ToolDefinition {
  const defaultMax = options.maxGlobResults ?? DEFAULT_MAX_GLOB_RESULTS;

  return {
    name: "glob",
    description: "按 glob 模式在工作目录内高速检索文件路径（只读，如 '**/*.ts' 或 'src/*.json'）。",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "glob 匹配模式，如 '**/*.ts'、'*.md'" },
        path: { type: "string", description: "可选，起始相对目录，默认为 '.'" },
        maxResults: {
          type: "number",
          description: `可选，最多返回条目数（1-500，默认 ${defaultMax}）`
        }
      },
      required: ["pattern"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "pattern" && key !== "path" && key !== "maxResults") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const pattern = args["pattern"];
      const rawPath = args["path"] ?? ".";
      const maxReq = args["maxResults"] ?? defaultMax;

      if (typeof pattern !== "string" || pattern.trim() === "") {
        throw new Error("参数校验失败: pattern 必须是非空字符串");
      }
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }
      if (
        typeof maxReq !== "number" ||
        !Number.isInteger(maxReq) ||
        maxReq < 1 ||
        maxReq > 500
      ) {
        throw new Error("参数校验失败: maxResults 必须是 1 到 500 之间的整数");
      }

      const realRoot = await realpath(options.rootDir);
      const targetDir = await resolveSafeExistingPath(options.rootDir, rawPath);
      const info = await stat(targetDir);
      if (!info.isDirectory()) {
        throw new Error(`目标路径 '${rawPath}' 不是目录`);
      }

      const regex = compileGlobRegex(pattern.trim());
      const files = await collectWorkspaceFiles(realRoot, targetDir);
      const baseRel = relative(realRoot, targetDir).replace(/\\/g, "/");

      const matched: string[] = [];
      for (const f of files) {
        const matchTarget =
          baseRel === ""
            ? f.relPosix
            : f.relPosix.startsWith(`${baseRel}/`)
              ? f.relPosix.slice(baseRel.length + 1)
              : f.relPosix;
        if (regex.test(matchTarget) || regex.test(f.relPosix)) {
          matched.push(f.relPosix);
        }
      }

      if (matched.length === 0) {
        return `(未找到匹配 '${pattern}' 的文件)`;
      }

      const truncated = matched.length > maxReq;
      const slice = matched.slice(0, maxReq);
      if (truncated) {
        slice.push(`... (已截断，仅展示前 ${maxReq} 项，共匹配 ${matched.length} 项)`);
      }
      return slice.join("\n");
    }
  };
}

export function createGrepTool(options: CodeSearchOptions): ToolDefinition {
  const defaultMax = options.maxGrepResults ?? DEFAULT_MAX_GREP_RESULTS;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

  return {
    name: "grep",
    description:
      "在工作目录文件内容中搜索正则或关键词（只读），返回 `文件:行号: 内容` 匹配行。",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "正则表达式或搜索关键词" },
        path: { type: "string", description: "可选，相对文件或目录路径，默认为 '.'" },
        glob: { type: "string", description: "可选，文件名过滤 glob（如 '*.ts'）" },
        caseSensitive: { type: "boolean", description: "是否区分大小写，默认 true" },
        literal: { type: "boolean", description: "是否按纯文本字面量匹配（不解析正则），默认 false" },
        maxResults: {
          type: "number",
          description: `可选，最多返回匹配行数（1-200，默认 ${defaultMax}）`
        }
      },
      required: ["pattern"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      for (const key of Object.keys(args)) {
        if (
          key !== "pattern" &&
          key !== "path" &&
          key !== "glob" &&
          key !== "caseSensitive" &&
          key !== "literal" &&
          key !== "maxResults"
        ) {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const pattern = args["pattern"];
      const rawPath = args["path"] ?? ".";
      const globFilter = args["glob"];
      const caseSensitive = args["caseSensitive"] ?? true;
      const literal = args["literal"] ?? false;
      const maxReq = args["maxResults"] ?? defaultMax;

      if (typeof pattern !== "string" || pattern.length === 0) {
        throw new Error("参数校验失败: pattern 必须是非空字符串");
      }
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }
      if (globFilter !== undefined && (typeof globFilter !== "string" || globFilter.trim() === "")) {
        throw new Error("参数校验失败: glob 必须是非空字符串");
      }
      if (typeof caseSensitive !== "boolean") {
        throw new Error("参数校验失败: caseSensitive 必须是布尔值");
      }
      if (typeof literal !== "boolean") {
        throw new Error("参数校验失败: literal 必须是布尔值");
      }
      if (
        typeof maxReq !== "number" ||
        !Number.isInteger(maxReq) ||
        maxReq < 1 ||
        maxReq > 200
      ) {
        throw new Error("参数校验失败: maxResults 必须是 1 到 200 之间的整数");
      }

      let matcher: RegExp;
      try {
        const source = literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
        matcher = new RegExp(source, caseSensitive ? "" : "i");
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`参数校验失败: 无效正则表达式 '${pattern}' (${msg})`);
      }

      const globRegex = globFilter ? compileGlobRegex(globFilter.trim()) : undefined;
      const realRoot = await realpath(options.rootDir);
      const targetPath = await resolveSafeExistingPath(options.rootDir, rawPath);
      const info = await stat(targetPath);

      const files = info.isFile()
        ? [{ absPath: targetPath, relPosix: relative(realRoot, targetPath).replace(/\\/g, "/") }]
        : await collectWorkspaceFiles(realRoot, targetPath);

      const matches: string[] = [];
      let totalMatches = 0;

      for (const f of files) {
        if (globRegex && !globRegex.test(f.relPosix)) {
          continue;
        }
        let fStat;
        try {
          fStat = await stat(f.absPath);
        } catch {
          continue;
        }
        if (fStat.size > maxFileBytes) {
          continue;
        }

        let content: string;
        try {
          content = await readFile(f.absPath, "utf-8");
        } catch {
          continue;
        }
        if (content.includes("\0")) {
          continue;
        }

        const lines = content.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          const line = lines[idx]!;
          if (matcher.test(line)) {
            totalMatches += 1;
            if (matches.length < maxReq) {
              const trimmed = line.length > 200 ? `${line.slice(0, 197)}...` : line;
              matches.push(`${f.relPosix}:${idx + 1}: ${trimmed}`);
            }
          }
        }
      }

      if (matches.length === 0) {
        return `(未找到匹配 '${pattern}' 的内容)`;
      }

      if (totalMatches > maxReq) {
        matches.push(`... (已截断，仅展示前 ${maxReq} 条，共匹配 ${totalMatches} 条)`);
      }
      return matches.join("\n");
    }
  };
}
