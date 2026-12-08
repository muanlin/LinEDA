/**
 * LinEDA - 受控终端命令执行工具 (run_command)
 *
 * 必须配合 policy-mode (Build 模式) 使用：
 * 1. 工作目录限制在 rootDir 内部（通过 path-guard 校验，拒绝越界与敏感路径）；
 * 2. 通过 SandboxService（L1 本地隔离 / L2 Docker 容器）执行命令，支持超时与 AbortSignal 协同取消；
 * 3. 限制 stdout/stderr 返回字节数，防止超长输出撑爆上下文。
 */

import type { SandboxService } from "../contracts/services.ts";
import type { ToolDefinition } from "../contracts/tool.ts";
import { resolveSafeExistingPath } from "./path-guard.ts";
import { createLocalSandboxService } from "./sandbox-local.ts";

export interface ShellExecOptions {
  rootDir: string;
  defaultTimeoutMs?: number | undefined;
  maxTimeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
  sandbox?: SandboxService | undefined;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 32_768;

export function createShellExecTool(options: ShellExecOptions): ToolDefinition {
  const defaultTimeout = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxTimeout = options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const sandbox = options.sandbox ?? createLocalSandboxService({ rootDir: options.rootDir });

  return {
    name: "run_command",
    description:
      "在工作目录内通过执行沙箱运行受控终端命令并返回 exitCode、stdout、stderr 与 sandbox（仅 Build 模式可用）。",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的终端命令" },
        cwd: { type: "string", description: "可选：相对于工作目录的执行子目录" },
        timeoutMs: {
          type: "number",
          description: `可选：超时时间（毫秒，上限 ${maxTimeout}）`
        }
      },
      required: ["command"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "command" && key !== "cwd" && key !== "timeoutMs") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawCommand = args["command"];
      if (typeof rawCommand !== "string" || rawCommand.trim() === "") {
        throw new Error("参数校验失败: command 必须是非空字符串");
      }
      if (rawCommand.includes("\0")) {
        throw new Error("参数校验失败: command 包含非法空字节");
      }

      let execCwd = await resolveSafeExistingPath(options.rootDir, ".");
      if (args["cwd"] !== undefined) {
        if (typeof args["cwd"] !== "string" || args["cwd"].trim() === "") {
          throw new Error("参数校验失败: cwd 必须是非空字符串");
        }
        execCwd = await resolveSafeExistingPath(options.rootDir, args["cwd"]);
      }

      let timeoutMs = defaultTimeout;
      if (args["timeoutMs"] !== undefined) {
        if (typeof args["timeoutMs"] !== "number" || !Number.isFinite(args["timeoutMs"]) || args["timeoutMs"] <= 0) {
          throw new Error("参数校验失败: timeoutMs 必须是正数");
        }
        timeoutMs = Math.min(Math.floor(args["timeoutMs"]), maxTimeout);
      }

      if (signal?.aborted) {
        throw new Error("命令执行已取消");
      }

      const result = await sandbox.execute(
        {
          command: rawCommand,
          cwd: execCwd,
          timeoutMs,
          maxOutputBytes
        },
        signal
      );

      const payload = {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: result.truncated,
        sandbox: result.sandboxKind
      };
      return JSON.stringify(payload, null, 2);
    }
  };
}
