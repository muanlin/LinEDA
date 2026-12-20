/**
 * LinEDA - 嘉立创EDA专业版 CLI 探测、版本门禁与安全子进程执行器 (locator)
 *
 * 严格遵循安全边界：
 * - 全程使用 `execFile` / `spawn` 参数数组（`shell: false`），杜绝命令注入；
 * - 统一在隔离临时工作目录执行，避免客户端在仓库根目录生成临时工程文件；
 * - 版本号门禁默认要求 `>= 4.1.94`，且不读取安装包静态 version 文件。
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { JlcCliCandidate } from "../contracts/eda.ts";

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

function resolveLinEdaHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env["LINCODE_HOME_DIR"]?.trim() || env["LINEDA_HOME_DIR"]?.trim();
  if (override) {
    return resolve(override);
  }
  return join(homedir(), ".lineda");
}

/** 获取用户级嘉立创EDA CLI 配置文件路径（默认 ~/.lineda/eda-cli.json） */
export function resolveCliConfigFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveLinEdaHomeDir(env), "eda-cli.json");
}

function readRawCliConfigFile(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  try {
    if (env["NODE_TEST_CONTEXT"] !== undefined && !env["LINEDA_HOME_DIR"]) {
      return {};
    }
    const filePath = resolveCliConfigFilePath(env);
    if (!existsSync(filePath)) {
      return {};
    }
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 读取用户持久化的嘉立创EDA CLI 路径（读取失败或未配置时返回 undefined） */
export function readSavedCliPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = readRawCliConfigFile(env)["cliPath"];
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
}

/** 读取用户持久化的实时观战模式（Live Watch）开关 */
export function readSavedLiveWatch(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const raw = readRawCliConfigFile(env)["liveWatch"];
  return typeof raw === "boolean" ? raw : undefined;
}

/**
 * 若用户传入的是嘉立创EDA安装目录（如 `F:\嘉立创EDA\lceda-pro`），自动补全其中的可执行文件路径。
 */
export function normalizeCliExecutablePath(inputPath: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = inputPath.trim().replace(/^["']|["']$/g, "");
  if (!trimmed || !isAbsolute(trimmed)) {
    return trimmed;
  }
  try {
    if (existsSync(trimmed) && statSync(trimmed).isDirectory()) {
      const exeNames =
        platform === "win32"
          ? ["lceda-pro.exe", "easyeda-pro.exe", "lceda-pro", "easyeda-pro"]
          : ["lceda-pro", "easyeda-pro"];
      for (const name of exeNames) {
        const candidate = join(trimmed, name);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  } catch {
    // 忽略 stat 异常，保留原路径
  }
  return trimmed;
}

/** 持久化保存或清除用户配置的嘉立创EDA CLI 路径（受限环境自动降级，不抛致命异常） */
export function saveCliPathConfig(
  cliPath: string | null,
  env: NodeJS.ProcessEnv = process.env
): { readonly persisted: boolean; readonly configFilePath: string; readonly warning?: string | undefined } {
  const configFilePath = resolveCliConfigFilePath(env);
  try {
    const dir = dirname(configFilePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const existing = readRawCliConfigFile(env);
    const payload: Record<string, unknown> = {
      ...existing,
      cliPath: cliPath && cliPath.trim() !== "" ? cliPath.trim() : null,
      updatedAt: new Date().toISOString()
    };
    writeFileSync(configFilePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return { persisted: true, configFilePath };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      persisted: false,
      configFilePath,
      warning: `无法写入配置文件 ${configFilePath}（仅在当前会话生效）: ${msg}`
    };
  }
}

/** 持久化保存用户设置的实时观战模式（Live Watch）偏好 */
export function saveLiveWatchConfig(
  enabled: boolean,
  env: NodeJS.ProcessEnv = process.env
): { readonly persisted: boolean; readonly configFilePath: string; readonly warning?: string | undefined } {
  const configFilePath = resolveCliConfigFilePath(env);
  if (env["NODE_TEST_CONTEXT"] !== undefined && !env["LINEDA_HOME_DIR"]) {
    return { persisted: false, configFilePath };
  }
  try {
    const dir = dirname(configFilePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const existing = readRawCliConfigFile(env);
    const payload: Record<string, unknown> = {
      ...existing,
      liveWatch: enabled,
      updatedAt: new Date().toISOString()
    };
    writeFileSync(configFilePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return { persisted: true, configFilePath };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      persisted: false,
      configFilePath,
      warning: `无法写入观战配置 ${configFilePath}（仅在当前会话生效）: ${msg}`
    };
  }
}

function getPlatformInstallCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"];
    const programFiles = env["ProgramFiles"] ?? env["PROGRAMFILES"];
    const programFilesX86 = env["ProgramFiles(x86)"] ?? env["PROGRAMFILES(X86)"];
    const drives = ["C", "D", "E", "F"];
    const list: string[] = [
      "C:\\Program Files\\lceda-pro\\lceda-pro.exe",
      "C:\\Program Files\\lceda-pro\\lceda-pro",
      "C:\\Program Files\\EasyEDA Pro\\easyeda-pro.exe",
      "C:\\Program Files\\easyeda-pro\\easyeda-pro.exe"
    ];
    if (programFiles) {
      list.push(
        join(programFiles, "lceda-pro", "lceda-pro.exe"),
        join(programFiles, "EasyEDA Pro", "easyeda-pro.exe"),
        join(programFiles, "easyeda-pro", "easyeda-pro.exe")
      );
    }
    if (programFilesX86) {
      list.push(
        join(programFilesX86, "lceda-pro", "lceda-pro.exe"),
        join(programFilesX86, "EasyEDA Pro", "easyeda-pro.exe"),
        join(programFilesX86, "easyeda-pro", "easyeda-pro.exe")
      );
    }
    if (localAppData) {
      list.push(
        join(localAppData, "Programs", "lceda-pro", "lceda-pro.exe"),
        join(localAppData, "Programs", "EasyEDA Pro", "easyeda-pro.exe"),
        join(localAppData, "lceda-pro", "lceda-pro.exe"),
        join(localAppData, "EasyEDA Pro", "easyeda-pro.exe")
      );
    }
    for (const d of drives) {
      list.push(
        `${d}:\\Program Files\\lceda-pro\\lceda-pro.exe`,
        `${d}:\\Program Files\\EasyEDA Pro\\easyeda-pro.exe`,
        `${d}:\\Program Files (x86)\\lceda-pro\\lceda-pro.exe`,
        `${d}:\\Program Files (x86)\\EasyEDA Pro\\easyeda-pro.exe`,
        `${d}:\\lceda-pro\\lceda-pro.exe`,
        `${d}:\\EasyEDA Pro\\easyeda-pro.exe`,
        `${d}:\\LCEDA-Pro\\lceda-pro.exe`,
        `${d}:\\Software\\lceda-pro\\lceda-pro.exe`
      );
    }
    return Array.from(new Set(list));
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

/** 扫描 Windows 卸载注册表项中记录的嘉立创EDA专业版安装目录（静默容错，超时 4s） */
async function discoverWindowsRegistryCandidates(runner: CliProcessRunner): Promise<readonly string[]> {
  const roots = [
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
  ];
  const found = new Set<string>();
  for (const root of roots) {
    const out = await runner
      .exec("reg", ["query", root, "/s", "/f", "lceda-pro", "/d"], { timeoutMs: 4_000 })
      .catch(() => null);
    if (out && out.exitCode === 0 && out.stdout) {
      for (const match of out.stdout.matchAll(/([A-Za-z]:\\[^\r\n"]*?(?:lceda-pro|easyeda-pro)(?:\.exe)?)/gi)) {
        const rawPath = match[1]?.trim().replace(/,\d+$/, "");
        if (!rawPath) continue;
        if (rawPath.toLowerCase().endsWith(".exe")) {
          if (existsSync(rawPath)) found.add(rawPath);
        } else {
          for (const exe of ["lceda-pro.exe", "easyeda-pro.exe"]) {
            const p = join(rawPath, exe);
            if (existsSync(p)) found.add(p);
          }
        }
      }
    }
  }
  return Array.from(found);
}

export interface LocateCliOptions {
  readonly explicitPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly runner?: CliProcessRunner | undefined;
  /** 跳过持久化配置文件 ~/.lineda/eda-cli.json（内部清除或测试隔离使用） */
  readonly skipSavedConfig?: boolean | undefined;
}

function shouldReadSavedConfig(options: LocateCliOptions): boolean {
  if (options.skipSavedConfig) return false;
  if (options.env === undefined) return true;
  return Boolean(options.env["LINCODE_HOME_DIR"] || options.env["USERPROFILE"] || options.env["HOME"]);
}

/**
 * 扫描并列出本机可用的嘉立创EDA专业版 CLI 候选路径（用于设置页一键自动探测）。
 */
export async function discoverJlcCliCandidates(options: LocateCliOptions = {}): Promise<readonly JlcCliCandidate[]> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? createNodeCliRunner();
  const seen = new Set<string>();
  const results: JlcCliCandidate[] = [];

  const addIfNew = (candidatePath: string, source: string): void => {
    const key = platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ path: candidatePath, source });
  };

  if (options.explicitPath && options.explicitPath.trim() !== "") {
    const p = options.explicitPath.trim();
    if (!isAbsolute(p) || existsSync(p)) {
      addIfNew(p, "当前配置");
    }
  }

  if (shouldReadSavedConfig(options)) {
    const saved = readSavedCliPath(env);
    if (saved && (!isAbsolute(saved) || existsSync(saved))) {
      addIfNew(saved, "用户已保存配置");
    }
  }

  for (const key of ["LCEDA_PRO_CLI", "EASYEDA_PRO_CLI"] as const) {
    const val = env[key];
    if (typeof val === "string" && val.trim() !== "") {
      const trimmed = val.trim();
      if (!isAbsolute(trimmed) || existsSync(trimmed)) {
        addIfNew(trimmed, `环境变量 ${key}`);
      }
    }
  }

  for (const candidate of getPlatformInstallCandidates(platform, env)) {
    if (existsSync(candidate)) {
      addIfNew(candidate, "常见安装目录");
    }
  }

  if (platform === "win32") {
    for (const regPath of await discoverWindowsRegistryCandidates(runner)) {
      addIfNew(regPath, "Windows 注册表");
    }
  }

  for (const cmd of ["lceda-pro", "easyeda-pro"] as const) {
    const probe = await runner.exec(cmd, ["--help"], { timeoutMs: 8_000 });
    if (probe.exitCode === 0) {
      addIfNew(cmd, "系统 PATH");
    }
  }

  return results;
}

/**
 * 按优先级自动探测嘉立创EDA专业版 CLI：
 * 1. 配置显式路径 `explicitPath`；
 * 2. 用户持久化配置 `~/.lineda/eda-cli.json`；
 * 3. 环境变量 `LCEDA_PRO_CLI` / `EASYEDA_PRO_CLI`；
 * 4. 当前操作系统常见安装目录（含多盘符）；
 * 5. Windows 注册表卸载项（仅 win32）；
 * 6. 系统 `PATH` 中的 `lceda-pro` / `easyeda-pro`。
 */
export async function locateJlcCli(options: LocateCliOptions = {}): Promise<string | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? createNodeCliRunner();

  const candidates: string[] = [];
  if (options.explicitPath && options.explicitPath.trim() !== "") {
    const normalized = normalizeCliExecutablePath(options.explicitPath, platform);
    if (normalized) {
      candidates.push(normalized);
    }
  }
  if (shouldReadSavedConfig(options)) {
    const saved = readSavedCliPath(env);
    if (saved) {
      candidates.push(normalizeCliExecutablePath(saved, platform));
    }
  }
  for (const key of ["LCEDA_PRO_CLI", "EASYEDA_PRO_CLI"] as const) {
    const val = env[key];
    if (typeof val === "string" && val.trim() !== "") {
      candidates.push(normalizeCliExecutablePath(val, platform));
    }
  }
  candidates.push(...getPlatformInstallCandidates(platform, env));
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

  if (platform === "win32" && !options.runner) {
    const regCandidates = await discoverWindowsRegistryCandidates(runner);
    if (regCandidates[0]) {
      return regCandidates[0];
    }
  }

  return null;
}
