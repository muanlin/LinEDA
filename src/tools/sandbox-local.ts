/**
 * LinEDA - L1 本地隔离执行沙箱 (sandbox-local)
 * 提供环境变量白名单清洗、工作区路径守卫、跨平台进程树终止与 UTF-8 输出截断。
 */

import { spawn, type ChildProcess } from "node:child_process";
import type {
  SandboxExecRequest,
  SandboxExecResult,
  SandboxInfo,
  SandboxKind,
  SandboxService
} from "../contracts/services.ts";
import { resolveSafeExistingPath } from "./path-guard.ts";

const DEFAULT_SAFE_ENV_KEYS = new Set<string>([
  "PATH",
  "Path",
  "PATHEXT",
  "COMSPEC",
  "ComSpec",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "OS",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "HOME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NODE_ENV",
  "FORCE_COLOR",
  "NO_COLOR",
  "CI",
  "TZ"
]);

export interface LocalSandboxOptions {
  rootDir: string;
  extraEnvKeys?: readonly string[] | undefined;
  networkEnabled?: boolean | undefined;
}

export interface SpawnSandboxOptions {
  command: string;
  args?: readonly string[] | undefined;
  shell: boolean;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  sandboxKind: SandboxKind;
}

/**
 * 解码子进程输出：优先按 UTF-8，在 Windows 下若出现替换字符 (\uFFFD) 则尝试回退 GBK (CP936)。
 */
export function decodeProcessOutput(chunks: readonly Buffer[]): string {
  const buf = Buffer.concat(chunks);
  if (buf.length === 0) {
    return "";
  }
  const utf8 = buf.toString("utf8");
  if (process.platform === "win32" && utf8.includes("\uFFFD")) {
    try {
      return new TextDecoder("gbk", { fatal: false }).decode(buf);
    } catch {
      return utf8;
    }
  }
  return utf8;
}

/**
 * 按 UTF-8 字节上限截断文本，避免截断到半个多字节字符。
 */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }

  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return {
    text: `${buf.subarray(0, end).toString("utf8")}\n...[output truncated]`,
    truncated: true
  };
}

/**
 * 清洗子进程环境变量：仅保留安全系统变量与显式允许的变量，剥离宿主机密钥/令牌。
 */
export function sanitizeSandboxEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraAllowedKeys: readonly string[] = [],
  overrides?: Readonly<Record<string, string>>,
  sandboxLabel = "local"
): Record<string, string> {
  const allowed = new Set<string>(DEFAULT_SAFE_ENV_KEYS);
  for (const key of extraAllowedKeys) {
    if (key.trim().length > 0) {
      allowed.add(key);
    }
  }

  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string" && allowed.has(key)) {
      sanitized[key] = value;
    }
  }

  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (typeof value === "string") {
        sanitized[key] = value;
      }
    }
  }

  sanitized.LINEDA_SANDBOX = sandboxLabel;
  return sanitized;
}

/**
 * 尽量终止子进程及其派生的整个进程树。
 */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid && process.platform === "win32") {
    try {
      // Windows 下不能在 taskkill 启动前同步 kill 父进程（cmd.exe），否则子进程会变成孤儿导致无法按树清理
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true
      });
      let fallbackDone = false;
      const fallbackKill = (): void => {
        if (fallbackDone) {
          return;
        }
        fallbackDone = true;
        try {
          child.kill();
        } catch {
          // 忽略已退出进程的 kill 异常
        }
      };
      killer.on("error", fallbackKill);
      killer.on("close", (code) => {
        // taskkill 不存在、权限不足或目标已退出时可能返回非 0，回退到单进程 kill
        if (code !== 0) {
          fallbackKill();
        }
      });
      return;
    } catch {
      // 回退到单进程 kill
    }
  } else if (pid) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // 进程组不存在或已退出时回退单进程 kill
    }
  }

  try {
    child.kill("SIGTERM");
  } catch {
    // 忽略已退出进程的 kill 异常
  }
}

/**
 * 在受控超时、AbortSignal 与输出上限下执行子进程。
 */
export async function runSpawnInSandbox(
  options: SpawnSandboxOptions,
  signal?: AbortSignal
): Promise<SandboxExecResult> {
  if (signal?.aborted) {
    throw new Error("命令执行已取消");
  }

  return new Promise<SandboxExecResult>((resolve, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const child = spawn(options.command, [...(options.args ?? [])], {
      cwd: options.cwd,
      shell: options.shell,
      env: options.env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let killFallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      if (killFallbackTimer) {
        clearTimeout(killFallbackTimer);
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      fn();
    };

    const scheduleTerminate = (errMessage: string) => {
      killProcessTree(child);
      if (!killFallbackTimer) {
        killFallbackTimer = setTimeout(() => {
          finish(() => reject(new Error(errMessage)));
        }, 1000);
      }
    };

    const onAbort = () => {
      if (aborted || timedOut) {
        return;
      }
      aborted = true;
      scheduleTerminate("命令执行已取消");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (aborted || timedOut) {
        return;
      }
      timedOut = true;
      scheduleTerminate(`命令执行超时（>${options.timeoutMs}ms）`);
    }, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (stdoutBytes <= options.maxOutputBytes * 2) {
        stdoutChunks.push(buf);
        stdoutBytes += buf.length;
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (stderrBytes <= options.maxOutputBytes * 2) {
        stderrChunks.push(buf);
        stderrBytes += buf.length;
      }
    });

    child.on("error", (err: Error) => {
      finish(() => reject(new Error(`命令启动失败: ${err.message}`)));
    });

    child.on("close", (code: number | null) => {
      if (timedOut) {
        finish(() => reject(new Error(`命令执行超时（>${options.timeoutMs}ms）`)));
        return;
      }
      if (aborted) {
        finish(() => reject(new Error("命令执行已取消")));
        return;
      }
      const rawStdout = decodeProcessOutput(stdoutChunks);
      const rawStderr = decodeProcessOutput(stderrChunks);
      const outTrunc = truncateUtf8(rawStdout, options.maxOutputBytes);
      const errTrunc = truncateUtf8(rawStderr, options.maxOutputBytes);

      finish(() =>
        resolve({
          exitCode: code ?? -1,
          stdout: outTrunc.text,
          stderr: errTrunc.text,
          truncated: outTrunc.truncated || errTrunc.truncated,
          sandboxKind: options.sandboxKind
        })
      );
    });
  });
}

/**
 * 创建 L1 本地隔离沙箱服务实例。
 */
export function createLocalSandboxService(options: LocalSandboxOptions): SandboxService {
  const networkEnabled = options.networkEnabled ?? true;

  return {
    getInfo(): SandboxInfo {
      return {
        kind: "local",
        rootDir: options.rootDir,
        networkEnabled,
        description: "L1 本地隔离沙箱（工作区路径守卫 + 环境变量白名单 + 进程树超时回收）"
      };
    },

    async execute(request: SandboxExecRequest, signal?: AbortSignal): Promise<SandboxExecResult> {
      const execCwd = await resolveSafeExistingPath(options.rootDir, request.cwd || ".");
      const env = sanitizeSandboxEnv(process.env, options.extraEnvKeys, request.env, "local");
      return runSpawnInSandbox(
        {
          command: request.command,
          shell: true,
          cwd: execCwd,
          env,
          timeoutMs: request.timeoutMs,
          maxOutputBytes: request.maxOutputBytes,
          sandboxKind: "local"
        },
        signal
      );
    }
  };
}
