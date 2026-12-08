/**
 * LinEDA - 受控工作区文件/目录安全删除工具 (delete_path)
 *
 * 相比自由拼接 rm / del 终端命令，提供结构化、可审计的删除能力：
 * 1. 逐一校验目标在工作区内部（拒绝 ../、UNC、.env、.git、工作区根目录与符号链接逃逸）；
 * 2. 禁止通配符（*、?）与环境变量展开，目标不存在时直接报错（杜绝“未命中子目录反而删了父目录”）；
 * 3. 非空目录必须显式指定 recursive: true 才允许递归删除；
 * 4. 变更同步记入 TaskPlanService 文件变更台账，并从会话新建路径集合移除。
 */

import { lstat, realpath, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import type { FileChangeDiffRecord } from "../contracts/services.ts";
import type { ToolDefinition } from "../contracts/tool.ts";
import { evaluateDeleteTargets, normalizeRelPosix } from "./command-guard.ts";
import { buildDeleteDiffPreview, countDiffStats } from "./diff.ts";

export interface FilesDeleteOptions {
  rootDir: string;
  onFileDeleted?: ((change: Omit<FileChangeDiffRecord, "updatedAt">) => void) | undefined;
}

export function createDeletePathTool(options: FilesDeleteOptions): ToolDefinition {
  return {
    name: "delete_path",
    description:
      "安全删除工作区内的指定文件或目录（结构化路径校验，禁止通配符、未命中路径与越界操作；删除文件/中间产物建议优先使用此工具）。",
    parameters: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          description: "相对于工作区的目标文件或目录路径数组（至少 1 项，禁止通配符或 ..）"
        },
        recursive: {
          type: "boolean",
          description: "可选，删除非空目录时必须显式设为 true（默认 false）"
        },
        reason: {
          type: "string",
          description: "可选，删除原因说明（例如清理临时产物或重做新建草稿）"
        }
      },
      required: ["paths"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "paths" && key !== "recursive" && key !== "reason") {
          if (key === "path" && args["paths"] === undefined) {
            throw new Error(
              "参数校验失败: delete_path 需要字符串数组参数 paths（例如 {\"paths\": [\"...\"]}），请勿使用单数 path"
            );
          }
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawPaths = args["paths"];
      if (
        !Array.isArray(rawPaths) ||
        rawPaths.length === 0 ||
        !rawPaths.every((p) => typeof p === "string" && p.trim() !== "")
      ) {
        throw new Error("参数校验失败: paths 必须是非空字符串数组（例如 {\"paths\": [\"file.txt\"]}）");
      }

      if (args["recursive"] !== undefined && typeof args["recursive"] !== "boolean") {
        throw new Error("参数校验失败: recursive 必须是布尔值");
      }
      if (args["reason"] !== undefined && typeof args["reason"] !== "string") {
        throw new Error("参数校验失败: reason 必须是字符串");
      }

      const recursive = args["recursive"] === true;
      const check = await evaluateDeleteTargets({
        rootDir: options.rootDir,
        rawPaths,
        recursive,
        createdPaths: new Set()
      });
      if (check.status === "hard-deny") {
        throw new Error(check.reason);
      }

      if (signal?.aborted) {
        throw new Error("删除操作已取消");
      }

      const realRoot = await realpath(options.rootDir);
      const deleted: Array<{ path: string; type: "file" | "directory" | "symlink" }> = [];

      for (const relPath of check.resolvedRelPaths) {
        if (signal?.aborted) {
          throw new Error("删除操作已取消");
        }
        const candidate = path.resolve(realRoot, relPath);
        const stats = await lstat(candidate);
        const normRel = normalizeRelPosix(relPath);
        const diffLines = options.onFileDeleted
          ? await buildDeleteDiffPreview(realRoot, normRel, 40)
          : [];
        const { removedLines } = countDiffStats(diffLines);

        if (stats.isSymbolicLink()) {
          await rm(candidate, { force: false });
          deleted.push({ path: normRel, type: "symlink" });
        } else if (stats.isDirectory()) {
          if (recursive) {
            await rm(candidate, { recursive: true, force: false });
          } else {
            try {
              await rmdir(candidate);
            } catch (err: unknown) {
              const code = (err as { code?: string }).code;
              if (code === "ENOTEMPTY" || code === "EEXIST") {
                throw new Error(
                  `删除失败: '${normRel}' 是非空目录，如需递归删除请显式设置 recursive: true`
                );
              }
              throw err;
            }
          }
          deleted.push({ path: normRel, type: "directory" });
        } else {
          await rm(candidate, { force: false });
          deleted.push({ path: normRel, type: "file" });
        }

        options.onFileDeleted?.({
          path: normRel,
          kind: "delete",
          addedLines: 0,
          removedLines,
          diffLines
        });
      }

      return JSON.stringify(
        {
          deleted,
          count: deleted.length
        },
        null,
        2
      );
    }
  };
}
