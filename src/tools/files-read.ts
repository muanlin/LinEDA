/**
 * LinEDA - P3-3 只读文件工具 (list_files / read_file)
 *
 * 安全边界：
 * 1. 所有路径均先 resolve 再 realpath，使用 path.relative 检查是否仍在工作目录内
 *    （防御 `../` 越界、Windows 跨盘符绝对路径与符号链接逃逸）
 * 2. 拒绝读取敏感文件（如 `.env`、`.git/`）
 * 3. 限制最大列举条目数与最大读取字节数，避免撑爆上下文
 */

import { open, readdir, stat } from "node:fs/promises";
import type { ToolDefinition } from "../contracts/tool.ts";
import { resolveSafeExistingPath } from "./path-guard.ts";

export interface FilesReadOptions {
  rootDir: string;
  maxEntries?: number | undefined;
  maxReadBytes?: number | undefined;
}

const DEFAULT_MAX_ENTRIES = 100;
const DEFAULT_MAX_READ_BYTES = 16_384;
const IGNORED_NAMES = new Set([".git", "node_modules"]);

export function createListFilesTool(options: FilesReadOptions): ToolDefinition {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;

  return {
    name: "list_files",
    description: "列出工作目录内指定相对路径下的文件和子目录（只读，最多返回受限条目）。",
    metadata: { readOnly: true, category: "tool", shortDescription: "列出工作目录文件" },
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "相对于工作目录的路径，默认为 '.'"
        }
      },
      required: [],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "path") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawPath = args["path"] ?? ".";
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }

      const targetDir = await resolveSafeExistingPath(options.rootDir, rawPath);
      const info = await stat(targetDir);
      if (!info.isDirectory()) {
        throw new Error(`目标路径 '${rawPath}' 不是目录`);
      }

      const entries = await readdir(targetDir, { withFileTypes: true });
      const visible = entries
        .filter((e) => !IGNORED_NAMES.has(e.name))
        .sort((a, b) => a.name.localeCompare(b.name));

      const truncated = visible.length > maxEntries;
      const lines = visible.slice(0, maxEntries).map((e) => {
        const suffix = e.isDirectory() ? "/" : "";
        return `${e.name}${suffix}`;
      });

      if (lines.length === 0) {
        return "(目录为空)";
      }
      if (truncated) {
        lines.push(`... (已截断，仅展示前 ${maxEntries} 项，共 ${visible.length} 项)`);
      }
      return lines.join("\n");
    }
  };
}

export function createReadFileTool(options: FilesReadOptions): ToolDefinition {
  const maxAllowedBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;

  return {
    name: "read_file",
    description: "读取工作目录内指定文件的文本内容（只读，受最大字节数限制）。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "相对于工作目录的文件路径"
        },
        maxBytes: {
          type: "number",
          description: `可选，最多读取字节数（上限 ${maxAllowedBytes}）`
        }
      },
      required: ["path"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "path" && key !== "maxBytes") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawPath = args["path"];
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }

      let limit = maxAllowedBytes;
      if (args["maxBytes"] !== undefined) {
        const reqLimit = args["maxBytes"];
        if (typeof reqLimit !== "number" || !Number.isInteger(reqLimit) || reqLimit <= 0) {
          throw new Error("参数校验失败: maxBytes 必须是正整数");
        }
        limit = Math.min(reqLimit, maxAllowedBytes);
      }

      const targetFile = await resolveSafeExistingPath(options.rootDir, rawPath);
      const info = await stat(targetFile);
      if (!info.isFile()) {
        throw new Error(`目标路径 '${rawPath}' 不是普通文件`);
      }

      const handle = await open(targetFile, "r");
      try {
        const buffer = Buffer.allocUnsafe(limit);
        const { bytesRead } = await handle.read(buffer, 0, limit, 0);
        const text = buffer.subarray(0, bytesRead).toString("utf-8");
        if (info.size > bytesRead) {
          return `${text}\n... [文件共 ${info.size} 字节，已截断至前 ${bytesRead} 字节]`;
        }
        return text;
      } finally {
        await handle.close();
      }
    }
  };
}
