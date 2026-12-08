/**
 * LinEDA - 嘉立创EDA专业版 CLI 探测、版本门禁与安全子进程执行器 (locator)
 *
 * 严格遵循安全边界：
 * - 全程使用 `execFile` / `spawn` 参数数组（`shell: false`），杜绝命令注入；
 * - 统一在隔离临时工作目录执行，避免客户端在仓库根目录生成临时工程文件；
 * - 版本号门禁默认要求 `>= 4.1.94`，且不读取安装包静态 version 文件。
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

export const MIN_JLC_CLI_VERSION = "4.1.94";

export interface CliExecOptions {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface CliExecOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorMessage?: string | undefined;
}

export interface CliProcessRunner {
  exec(bin: string, args: readonly string[], options?: CliExecOptions): Promise<CliExecOutput>;
  spawnDetached(bin: string, args: readonly string[], options?: { readonly cwd?: string | undefined }): void;
}

export interface ParsedCliEnvelope {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: { readonly code: string; readonly message: string } | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 获取隔离的 CLI 临时工作目录，防止客户端污染用户仓库根目录 */
export function ensureCliScratchDir(): string {
  const dir = join(tmpdir(), "lineda-jlc-cli-scratch");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/** 归一化并解析前 3 段语义化版本元组 [major, minor, patch] */
export function parseSemverTuple(raw: string): readonly [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!m) {
    return null;
  }
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 判定 actual 是否满足 >= minRequired */
export function isVersionAtLeast(actual: string | undefined, minRequired = MIN_JLC_CLI_VERSION): boolean {
  if (!actual) return false;
  const a = parseSemverTuple(actual);
  const b = parseSemverTuple(minRequired);
  if (!a || !b) return false;
  if (a[0] !== b[0]) return a[0] > b[0];
  if (a[1] !== b[1]) return a[1] > b[1];
  return a[2] >= b[2];
}

/**
 * 解析嘉立创EDA CLI 输出的 `{ ok, value, error }` JSON 信封。
 * 兼容 stdout 前后夹杂客户端非 JSON 警告日志的场景。
 */
export function parseCliJsonEnvelope(stdout: string): ParsedCliEnvelope | null {
  const text = stdout.trim();
  if (text === "") {
    return null;
  }

  const tryDecode = (raw: string): ParsedCliEnvelope | null => {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) {
        return null;
      }
      if (typeof parsed["ok"] === "boolean") {
        const errRaw = parsed["error"];
        let error: { readonly code: string; readonly message: string } | undefined;
        if (isRecord(errRaw)) {
          error = {
            code: typeof errRaw["code"] === "string" ? errRaw["code"] : "CLI_ERROR",
            message:
              typeof errRaw["message"] === "string"
                ? errRaw["message"]
                : JSON.stringify(errRaw)
          };
        } else if (typeof errRaw === "string" && errRaw.trim() !== "") {
          error = { code: "CLI_ERROR", message: errRaw };
        }
        return {
          ok: parsed["ok"],
          ...("value" in parsed ? { value: parsed["value"] } : {}),
          ...(error ? { error } : {})
        };
      }
      // 某些子命令可能直接输出纯 JSON 对象
      return { ok: true, value: parsed };
    } catch {
      return null;
    }
  };

  const whole = tryDecode(text);
  if (whole) {
    return whole;
  }

  // 逐行扫描首个合法 JSON 对象行
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    const decoded = tryDecode(line);
    if (decoded) {
      return decoded;
    }
  }
  return null;
}

/** Node.js 原生零依赖进程执行器（强制 shell: false + windowsHide: true） */
export function createNodeCliRunner(): CliProcessRunner {
  return {
    exec(bin: string, args: readonly string[], options?: CliExecOptions): Promise<CliExecOutput> {
      return new Promise<CliExecOutput>((resolveExec) => {
        const timeoutMs = options?.timeoutMs ?? 120_000;
        const cwd = options?.cwd ?? ensureCliScratchDir();
        execFile(
          bin,
          [...args],
          {
            cwd,
            timeout: timeoutMs,
            maxBuffer: 64 * 1024 * 1024,
            windowsHide: true,
            ...(options?.signal ? { signal: options.signal } : {}),
            ...(options?.env ? { env: options.env } : {})
          },
          (err, stdout, stderr) => {
            if (err) {
              const exitCode =
                typeof (err as { code?: unknown }).code === "number"
                  ? ((err as { code: number }).code)
                  : 1;
              resolveExec({
                exitCode,
                stdout: String(stdout ?? ""),
                stderr: String(stderr ?? ""),
                errorMessage: err.message
              });
              return;
            }
            resolveExec({
              exitCode: 0,
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? "")
            });
          }
        );
      });
    },

    spawnDetached(bin: string, args: readonly string[], options?: { readonly cwd?: string | undefined }): void {
      const child = spawn(bin, [...args], {
        cwd: options?.cwd ?? ensureCliScratchDir(),
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        shell: false
      });
      child.unref();
    }
  };
}

function getPlatformInstallCandidates(platform: NodeJS.Platform): readonly string[] {
  if (platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"];
    return [
      "C:\\Program Files\\lceda-pro\\lceda-pro.exe",
      "C:\\Program Files\\lceda-pro\\lceda-pro",
      "C:\\Program Files\\EasyEDA Pro\\easyeda-pro.exe",
      "C:\\Program Files\\easyeda-pro\\easyeda-pro.exe",
      ...(localAppData
        ? [
            join(localAppData, "Programs", "lceda-pro", "lceda-pro.exe"),
            join(localAppData, "Programs", "EasyEDA Pro", "easyeda-pro.exe")
          ]
        : [])
    ];
  }
  if (platform === "darwin") {
    return [
      "/Applications/LCEDA-Pro.app/Contents/MacOS/lceda-pro",
      "/Applications/EasyEDA-Pro.app/Contents/MacOS/easyeda-pro"
    ];
  }
  return [
    "/opt/lceda-pro/lceda-pro",
    "/opt/easyeda-pro/easyeda-pro",
    "/usr/local/bin/lceda-pro",
    "/usr/local/bin/easyeda-pro"
  ];
}

export interface LocateCliOptions {
  readonly explicitPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly runner?: CliProcessRunner | undefined;
}

/**
 * 按优先级自动探测嘉立创EDA专业版 CLI：
 * 1. 配置显式路径 `explicitPath`；
 * 2. 环境变量 `LCEDA_PRO_CLI` / `EASYEDA_PRO_CLI`；
 * 3. 当前操作系统标准安装目录；
 * 4. 系统 `PATH` 中的 `lceda-pro` / `easyeda-pro`。
 */
export async function locateJlcCli(options: LocateCliOptions = {}): Promise<string | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? createNodeCliRunner();

  const candidates: string[] = [];
  if (options.explicitPath && options.explicitPath.trim() !== "") {
    candidates.push(options.explicitPath.trim());
  }
  for (const key of ["LCEDA_PRO_CLI", "EASYEDA_PRO_CLI"] as const) {
    const val = env[key];
    if (typeof val === "string" && val.trim() !== "") {
      candidates.push(val.trim());
    }
  }
  candidates.push(...getPlatformInstallCandidates(platform));
  candidates.push("lceda-pro", "easyeda-pro");

  for (const candidate of candidates) {
    if (isAbsolute(candidate)) {
      if (existsSync(candidate)) {
        return candidate;
      }
      continue;
    }
    const probe = await runner.exec(candidate, ["--help"], { timeoutMs: 10_000 });
    if (probe.exitCode === 0) {
      return candidate;
    }
  }

  return null;
}
