/**
 * LinEDA - P15-2 外部编码 Agent 子代理适配器
 *
 * 将外部 CLI 编码 Agent（Claude Code / Codex / Generic CLI）封装为 SubagentBackend：
 * - 强制 shell: false 参数数组传递，杜绝命令注入；
 * - 复用 sanitizeSandboxEnv 清洗宿主机密钥；
 * - 复用 resolveSafeExistingPath 校验工作目录边界；
 * - 支持超时、父子取消传播与跨平台进程树终止。
 */

import { spawn } from "node:child_process";
import type { ModelUsage } from "../contracts/model.ts";
import type { SubagentBackend, SubagentSpawnRequest } from "../contracts/services.ts";
import { resolveSafeExistingPath } from "../tools/path-guard.ts";
import { sanitizeSandboxEnv, truncateUtf8 } from "../tools/sandbox-local.ts";

export type ExternalAgentDriver = "claude-code" | "codex" | "generic-cli";

export interface ExternalAgentProfileConfig {
  id: string;
  displayName?: string | undefined;
  driver: ExternalAgentDriver;
  command: string;
  args?: readonly string[] | undefined;
  extraEnvKeys?: readonly string[] | undefined;
  readOnly?: boolean | undefined;
  timeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
  enabled?: boolean | undefined;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true
      });
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 进程已退出
      }
    }
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 进程已退出
      }
    }
  }, 1_500);
  timer.unref();
}

function buildDriverArgs(
  profile: ExternalAgentProfileConfig,
  request: SubagentSpawnRequest,
  cwd: string
): string[] {
  const effectiveTask =
    request.systemPrompt && request.systemPrompt.trim() !== ""
      ? `${request.systemPrompt.trim()}\n\n${request.task}`
      : request.task;

  if (profile.args && profile.args.length > 0) {
    let hasTaskPlaceholder = false;
    const mapped = profile.args.map((arg) => {
      if (arg.includes("{{task}}")) {
        hasTaskPlaceholder = true;
      }
      return arg.replaceAll("{{task}}", effectiveTask).replaceAll("{{cwd}}", cwd);
    });
    if (!hasTaskPlaceholder && profile.driver === "generic-cli") {
      mapped.push(effectiveTask);
    }
    return mapped;
  }

  if (profile.driver === "claude-code") {
    return ["-p", effectiveTask, "--output-format", "json"];
  }
  if (profile.driver === "codex") {
    return ["exec", effectiveTask];
  }
  return [effectiveTask];
}

function parseDriverOutput(
  driver: ExternalAgentDriver,
  stdoutText: string
): { reply: string; usage?: ModelUsage | undefined; error?: string | undefined } {
  const trimmed = stdoutText.trim();
  if (!trimmed) {
    return { reply: "" };
  }

  const tryParseJson = (raw: string): Record<string, unknown> | undefined => {
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  };

  if (driver === "claude-code" || driver === "generic-cli") {
    const obj = tryParseJson(trimmed);
    if (obj) {
      const reply =
        typeof obj["result"] === "string"
          ? obj["result"]
          : typeof obj["reply"] === "string"
            ? obj["reply"]
            : trimmed;
      const usageRaw =
        typeof obj["usage"] === "object" && obj["usage"] !== null
          ? (obj["usage"] as Record<string, unknown>)
          : undefined;
      const usage: ModelUsage | undefined =
        usageRaw &&
        typeof usageRaw["promptTokens"] === "number" &&
        typeof usageRaw["completionTokens"] === "number"
          ? {
              promptTokens: usageRaw["promptTokens"],
              completionTokens: usageRaw["completionTokens"],
              totalTokens:
                typeof usageRaw["totalTokens"] === "number"
                  ? usageRaw["totalTokens"]
                  : usageRaw["promptTokens"] + usageRaw["completionTokens"]
            }
          : undefined;
      return {
        reply,
        usage,
        error: typeof obj["error"] === "string" ? obj["error"] : undefined
      };
    }
  }

  if (driver === "codex") {
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim() !== "");
    const lastLine = lines[lines.length - 1];
    if (lastLine) {
      const obj = tryParseJson(lastLine);
      if (obj) {
        const reply =
          typeof obj["reply"] === "string"
            ? obj["reply"]
            : typeof obj["result"] === "string"
              ? obj["result"]
              : typeof obj["message"] === "string"
                ? obj["message"]
                : trimmed;
        return { reply };
      }
    }
  }

  return { reply: trimmed };
}

export function createExternalSubagentBackend(
  profile: ExternalAgentProfileConfig,
  rootDir: string
): SubagentBackend {
  const timeoutMs = profile.timeoutMs ?? 120_000;
  const maxOutputBytes = profile.maxOutputBytes ?? 65_536;
  const readOnly = profile.readOnly === true;

  return {
    info: {
      id: profile.id,
      displayName: profile.displayName ?? profile.id,
      kind: "external",
      readOnly,
      description: `外部 CLI 编码代理 (${profile.driver}: ${profile.command})`
    },
    async execute(request, context) {
      const safeCwd = await resolveSafeExistingPath(rootDir, request.cwd ?? ".");
      const args = buildDriverArgs(profile, request, safeCwd);
      const env = sanitizeSandboxEnv(process.env, profile.extraEnvKeys);

      const effectiveTimeoutMs =
        typeof request.budget?.timeoutMs === "number" && request.budget.timeoutMs > 0
          ? Math.min(request.budget.timeoutMs, timeoutMs)
          : timeoutMs;
      const localTimeout = AbortSignal.timeout(effectiveTimeoutMs);
      const combined = AbortSignal.any([context.signal, localTimeout]);

      return await new Promise((resolve) => {
        if (combined.aborted) {
          resolve({
            status: "cancelled",
            reply: "",
            steps: 1,
            toolCallsExecuted: 0,
            error: "外部子代理执行已取消"
          });
          return;
        }

        const child = spawn(profile.command, args, {
          cwd: safeCwd,
          env,
          shell: false,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        });

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;

        const finish = (result: {
          status: "completed" | "failed" | "cancelled";
          reply: string;
          usage?: ModelUsage | undefined;
          error?: string | undefined;
        }): void => {
          if (settled) return;
          settled = true;
          combined.removeEventListener("abort", onAbort);
          resolve({
            status: result.status,
            reply: result.reply,
            steps: 1,
            toolCallsExecuted: 0,
            usage: result.usage,
            error: result.error
          });
        };

        const onAbort = (): void => {
          killProcessTree(child.pid);
          finish({
            status: localTimeout.aborted && !context.signal.aborted ? "failed" : "cancelled",
            reply: "",
            error:
              localTimeout.aborted && !context.signal.aborted
                ? `外部子代理 '${profile.id}' 执行超时 (${effectiveTimeoutMs}ms)`
                : `外部子代理 '${profile.id}' 已取消`
          });
        };

        combined.addEventListener("abort", onAbort, { once: true });

        child.stdout.on("data", (chunk: Buffer) => {
          if (stdoutBytes < maxOutputBytes) {
            stdoutChunks.push(chunk);
            stdoutBytes += chunk.length;
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderrBytes < maxOutputBytes) {
            stderrChunks.push(chunk);
            stderrBytes += chunk.length;
          }
        });

        child.on("error", (err) => {
          finish({
            status: "failed",
            reply: "",
            error: `外部子代理 '${profile.id}' 启动失败: ${err.message}`
          });
        });

        child.on("close", (code) => {
          if (settled) return;
          const stdoutText = truncateUtf8(
            Buffer.concat(stdoutChunks).toString("utf8"),
            maxOutputBytes
          ).text;
          const stderrText = truncateUtf8(
            Buffer.concat(stderrChunks).toString("utf8"),
            maxOutputBytes
          ).text;

          if (code === 0) {
            const parsed = parseDriverOutput(profile.driver, stdoutText);
            finish({
              status: parsed.error ? "failed" : "completed",
              reply: parsed.reply,
              usage: parsed.usage,
              error: parsed.error
            });
            return;
          }

          finish({
            status: "failed",
            reply: stdoutText.trim(),
            error: `外部子代理 '${profile.id}' 退出码 ${String(code)}${stderrText ? `: ${stderrText.trim()}` : ""}`
          });
        });
      });
    }
  };
}
