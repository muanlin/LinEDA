/**
 * LinEDA - 嘉立创EDA专业版 CLI 无头会话池与桥接服务 (session-pool)
 *
 * 严格落实 Phase 3 工程规范与避坑经验：
 * - 所有工程路径经 `path-guard` 校验后才允许传给外部客户端；
 * - 冷启动未连接时通过 `--owner` 启动隐藏后台托盘桥接并做退避重试，避免批处理阶段弹窗；
 * - `invoke` 一律采用临时 `--code-file` 传入脚本并在 `finally` 中清理，规避 Windows 命令行转义与长度上限；
 * - 全量追踪活跃 `sessionId`，供 `PluginScope.onDispose()` 在停机/卸载/热重载时零泄漏回收。
 */

import { randomBytes } from "node:crypto";
import { readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  JlcCliApiDocResult,
  JlcCliDoctorReport,
  JlcCliInvokeOptions,
  JlcCliInvokeResult,
  JlcCliRemoteSession,
  JlcCliService,
  JlcCliSessionInfo
} from "../../contracts/services/eda.ts";
import { resolveSafeExistingPath } from "../../core/shared/path-guard.ts";
import {
  createNodeCliRunner,
  ensureCliScratchDir,
  isVersionAtLeast,
  locateJlcCli,
  MIN_JLC_CLI_VERSION,
  parseCliJsonEnvelope,
  type CliProcessRunner
} from "./locator.ts";

export interface JlcCliServiceOptions {
  readonly workspaceRoot: string;
  readonly cliPath?: string | undefined;
  /** 仅用于测试或自定义包装脚本：位于 bin 之前的固定前置参数（如 node + script.mjs） */
  readonly cliPrefixArgs?: readonly string[] | undefined;
  readonly minVersion?: string | undefined;
  readonly autoBootBridge?: boolean | undefined;
  readonly liveWatch?: boolean | undefined;
  readonly bridgePollAttempts?: number | undefined;
  readonly bridgePollIntervalMs?: number | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly runner?: CliProcessRunner | undefined;
  readonly onSessionOpened?: ((info: JlcCliSessionInfo) => void | Promise<void>) | undefined;
  readonly onSessionClosed?: ((sessionId: string, reason: "normal" | "dispose" | "error") => void | Promise<void>) | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function resolveEprj3FilePath(workspaceRoot: string, projectDirInput: string): Promise<string> {
  const safePath = await resolveSafeExistingPath(workspaceRoot, projectDirInput);
  if (safePath.endsWith(".eprj3")) {
    return safePath;
  }
  const entries = await readdir(safePath, { withFileTypes: true });
  const manifest = entries.find((e) => e.isFile() && e.name.endsWith(".eprj3"));
  if (!manifest) {
    throw new Error(`目录 '${projectDirInput}' 中未找到 .eprj3 工程清单文件`);
  }
  return resolveSafeExistingPath(safePath, manifest.name);
}

function normalizePathForCompare(p: string): string {
  const norm = resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function parseRemoteSessions(raw: unknown): readonly JlcCliRemoteSession[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw["sessions"])
      ? raw["sessions"]
      : [];
  const out: JlcCliRemoteSession[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const sid =
      typeof item["sessionId"] === "string"
        ? item["sessionId"]
        : typeof item["id"] === "string"
          ? item["id"]
          : undefined;
    if (!sid || sid.trim() === "") continue;
    const originRaw = item["origin"];
    const origin: "cli" | "user" | "unknown" =
      originRaw === "cli" || originRaw === "user" ? originRaw : "unknown";
    const projectPath =
      typeof item["projectPath"] === "string"
        ? item["projectPath"]
        : typeof item["path"] === "string"
          ? item["path"]
          : undefined;
    const title = typeof item["title"] === "string" ? item["title"] : undefined;
    const headless = typeof item["headless"] === "boolean" ? item["headless"] : undefined;
    out.push({
      sessionId: sid.trim(),
      origin,
      ...(projectPath ? { projectPath } : {}),
      ...(title ? { title } : {}),
      ...(headless !== undefined ? { headless } : {})
    });
  }
  return out;
}

export function createJlcCliService(options: JlcCliServiceOptions): JlcCliService {
  const runner: CliProcessRunner = options.runner ?? createNodeCliRunner();
  const minRequiredVersion = options.minVersion ?? MIN_JLC_CLI_VERSION;
  const prefixArgs = options.cliPrefixArgs ?? [];
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
  const bridgePollAttempts = options.bridgePollAttempts ?? 15;
  const bridgePollIntervalMs = options.bridgePollIntervalMs ?? 500;
  const autoBootBridge = options.autoBootBridge !== false;

  let liveWatchEnabled = options.liveWatch === true;
  let cachedCliPath: string | null | undefined;
  const activeSessions = new Map<string, JlcCliSessionInfo>();

  const execCli = async (
    bin: string,
    subArgs: readonly string[],
    opts?: { readonly timeoutMs?: number | undefined; readonly signal?: AbortSignal | undefined }
  ) => {
    return runner.exec(bin, [...prefixArgs, ...subArgs], {
      timeoutMs: opts?.timeoutMs ?? defaultTimeoutMs,
      signal: opts?.signal,
      cwd: ensureCliScratchDir()
    });
  };

  const resolveBin = async (): Promise<string | null> => {
    if (cachedCliPath !== undefined && cachedCliPath !== null) {
      return cachedCliPath;
    }
    if (options.cliPath && prefixArgs.length > 0) {
      cachedCliPath = options.cliPath;
      return cachedCliPath;
    }
    const found = await locateJlcCli({
      explicitPath: options.cliPath,
      runner
    });
    if (found) {
      cachedCliPath = found;
    }
    return found;
  };

  const runDoctorRaw = async (bin: string): Promise<{
    readonly ok: boolean;
    readonly bridgeVersion?: string | undefined;
    readonly editorVersion?: string | undefined;
    readonly connected: boolean;
    readonly errorMessage?: string | undefined;
  }> => {
    const out = await execCli(bin, ["doctor"], { timeoutMs: 30_000 });
    const env = parseCliJsonEnvelope(out.stdout);
    if (!env) {
      return {
        ok: false,
        connected: false,
        errorMessage: out.errorMessage || out.stderr || "CLI doctor 未返回合法 JSON 信封"
      };
    }
    if (!env.ok || !isRecord(env.value)) {
      return {
        ok: false,
        connected: false,
        errorMessage: env.error?.message || "CLI doctor 执行失败"
      };
    }
    const bridgeVersion =
      typeof env.value["bridgeVersion"] === "string"
        ? env.value["bridgeVersion"]
        : typeof env.value["version"] === "string"
          ? env.value["version"]
          : undefined;
    const editorVersion =
      typeof env.value["editorVersion"] === "string" ? env.value["editorVersion"] : undefined;
    const connected = env.value["connected"] === true;
    return {
      ok: true,
      ...(bridgeVersion ? { bridgeVersion } : {}),
      ...(editorVersion ? { editorVersion } : {}),
      connected
    };
  };

  const ensureReadyCli = async (): Promise<{ readonly bin: string; readonly report: JlcCliDoctorReport }> => {
    const report = await service.doctor({ bootIfDisconnected: autoBootBridge });
    if (!report.ok || !report.cliPath) {
      throw new Error(report.message);
    }
    return { bin: report.cliPath, report };
  };

  const destroyRemoteSession = async (bin: string, sessionId: string): Promise<boolean> => {
    await execCli(
      bin,
      ["session", "close", "--session", sessionId, "--destroy", "true"],
      { timeoutMs: 15_000 }
    ).catch(() => null);
    // 实测嘉立创EDA V4.1.126：`session close --destroy true` 虽返回 ok=true，
    // 但仅将无头会话标记为 status="closed" 仍保留在 session list 中；
    // 必须追加 `session abort`（约 1ms）才能彻底从桥接移除，避免多会话双向同步互相覆盖 .eprj3。
    const abortOut = await execCli(
      bin,
      ["session", "abort", "--session", sessionId],
      { timeoutMs: 15_000 }
    ).catch(() => null);
    if (abortOut && abortOut.exitCode === 0) {
      return true;
    }
    return false;
  };

  const closeSessionInternal = async (
    sessionId: string,
    reason: "normal" | "dispose" | "error"
  ): Promise<void> => {
    const existing = activeSessions.get(sessionId);
    activeSessions.delete(sessionId);
    // 附着于用户桌面可见窗口（Live Watch）时仅解绑本地句柄，绝不销毁用户正在观看的桌面窗口
    if (!existing?.attachedVisible) {
      const bin = await resolveBin();
      if (bin) {
        await destroyRemoteSession(bin, sessionId);
      }
    }
    if (existing && options.onSessionClosed) {
      await options.onSessionClosed(sessionId, reason);
    }
  };

  const service: JlcCliService = {
    async doctor(docOpts): Promise<JlcCliDoctorReport> {
      const bin = await resolveBin();
      if (!bin) {
        return {
          ok: false,
          connected: false,
          minRequiredVersion,
          versionSatisfied: false,
          message:
            "未检测到嘉立创EDA专业版 CLI（lceda-pro / easyeda-pro）。请安装 >= V4.1.94 客户端，或通过 LCEDA_PRO_CLI 环境变量指定路径。"
        };
      }

      let probe = await runDoctorRaw(bin);
      if (!probe.connected && docOpts?.bootIfDisconnected === true) {
        // 冷启动以隐藏托盘模式（--owner）拉起本地桥接，避免弹出完整 GUI 窗口
        runner.spawnDetached(bin, [...prefixArgs, "--owner"], {
          cwd: ensureCliScratchDir()
        });
        for (let attempt = 0; attempt < bridgePollAttempts; attempt += 1) {
          await sleep(bridgePollIntervalMs);
          probe = await runDoctorRaw(bin);
          if (probe.connected) {
            break;
          }
        }
      }

      const effectiveVersion = probe.editorVersion ?? probe.bridgeVersion;
      const versionSatisfied = isVersionAtLeast(effectiveVersion, minRequiredVersion);
      if (!probe.ok) {
        return {
          ok: false,
          cliPath: bin,
          connected: false,
          minRequiredVersion,
          versionSatisfied: false,
          message: `嘉立创EDA CLI doctor 失败: ${probe.errorMessage ?? "未知错误"}`
        };
      }
      if (!probe.connected) {
        return {
          ok: false,
          cliPath: bin,
          ...(probe.bridgeVersion ? { bridgeVersion: probe.bridgeVersion } : {}),
          ...(probe.editorVersion ? { editorVersion: probe.editorVersion } : {}),
          connected: false,
          minRequiredVersion,
          versionSatisfied: effectiveVersion ? versionSatisfied : false,
          message:
            "已检测到嘉立创EDA专业版 CLI，但本地桥接尚未连接（客户端未启动）。请直接打开嘉立创EDA专业版客户端，或在调用时允许 bootIfDisconnected=true 自动拉起后台桥接。"
        };
      }
      if (!versionSatisfied) {
        return {
          ok: false,
          cliPath: bin,
          ...(probe.bridgeVersion ? { bridgeVersion: probe.bridgeVersion } : {}),
          ...(probe.editorVersion ? { editorVersion: probe.editorVersion } : {}),
          connected: probe.connected,
          minRequiredVersion,
          versionSatisfied: false,
          message: `嘉立创EDA CLI 版本不满足要求：当前 '${effectiveVersion ?? "unknown"}'，最低要求 '${minRequiredVersion}'`
        };
      }

      return {
        ok: true,
        cliPath: bin,
        ...(probe.bridgeVersion ? { bridgeVersion: probe.bridgeVersion } : {}),
        ...(probe.editorVersion ? { editorVersion: probe.editorVersion } : {}),
        connected: true,
        minRequiredVersion,
        versionSatisfied: true,
        message: `嘉立创EDA CLI 就绪 (version=${effectiveVersion}, connected=true)`
      };
    },

    async openHeadlessSession(projectDir?: string): Promise<JlcCliSessionInfo> {
      const { bin } = await ensureReadyCli();
      const args: string[] = ["open", "--headless", "true"];
      let resolvedProjectDir: string | undefined;
      if (projectDir !== undefined && projectDir.trim() !== "") {
        const eprj3Abs = await resolveEprj3FilePath(options.workspaceRoot, projectDir);
        resolvedProjectDir = eprj3Abs;
        args.push("--path", eprj3Abs);
      }

      const out = await execCli(bin, args, { timeoutMs: 60_000 });
      const env = parseCliJsonEnvelope(out.stdout);
      if (!env || !env.ok || !isRecord(env.value) || typeof env.value["sessionId"] !== "string") {
        throw new Error(
          `打开无头会话失败: ${env?.error?.message ?? out.errorMessage ?? out.stderr ?? "缺少 sessionId"}`
        );
      }

      const info: JlcCliSessionInfo = {
        sessionId: env.value["sessionId"],
        ...(resolvedProjectDir ? { projectDir: resolvedProjectDir } : {}),
        headless: true,
        openedAt: Date.now()
      };
      activeSessions.set(info.sessionId, info);
      if (options.onSessionOpened) {
        await options.onSessionOpened(info);
      }
      return info;
    },

    async attachOrOpenVisibleSession(projectDir: string): Promise<JlcCliSessionInfo> {
      const { bin } = await ensureReadyCli();
      const eprj3Abs = await resolveEprj3FilePath(options.workspaceRoot, projectDir);
      const targetFileNorm = normalizePathForCompare(eprj3Abs);
      const targetDirNorm = normalizePathForCompare(dirname(eprj3Abs));

      // 优先查找用户桌面已打开的同名可见工程窗口并直接附着（不重复弹窗、不销毁用户窗口）
      const remoteSessions = await service.listRemoteSessions();
      const matched = remoteSessions.find((s) => {
        if (s.headless === true || !s.projectPath) return false;
        const pNorm = normalizePathForCompare(s.projectPath);
        return pNorm === targetFileNorm || pNorm === targetDirNorm;
      });

      if (matched) {
        const info: JlcCliSessionInfo = {
          sessionId: matched.sessionId,
          projectDir: eprj3Abs,
          headless: false,
          attachedVisible: true,
          openedAt: Date.now()
        };
        activeSessions.set(info.sessionId, info);
        if (options.onSessionOpened) {
          await options.onSessionOpened(info);
        }
        return info;
      }

      // 若桌面尚未打开该工程，则以可见窗口打开（不传 --headless），并标记为 attachedVisible 供实时观战
      const out = await execCli(bin, ["open", "--path", eprj3Abs], { timeoutMs: 60_000 });
      const env = parseCliJsonEnvelope(out.stdout);
      if (!env || !env.ok || !isRecord(env.value) || typeof env.value["sessionId"] !== "string") {
        throw new Error(
          `打开可见观战窗口失败: ${env?.error?.message ?? out.errorMessage ?? out.stderr ?? "缺少 sessionId"}`
        );
      }
      const info: JlcCliSessionInfo = {
        sessionId: env.value["sessionId"],
        projectDir: eprj3Abs,
        headless: false,
        attachedVisible: true,
        openedAt: Date.now()
      };
      activeSessions.set(info.sessionId, info);
      if (options.onSessionOpened) {
        await options.onSessionOpened(info);
      }
      return info;
    },

    async invokeSession(
      sessionId: string,
      code: string,
      invokeOpts?: JlcCliInvokeOptions
    ): Promise<JlcCliInvokeResult> {
      const bin = await resolveBin();
      if (!bin) {
        return {
          ok: false,
          error: { code: "CLI_NOT_FOUND", message: "未找到嘉立创EDA CLI 可执行文件" }
        };
      }
      if (!activeSessions.has(sessionId)) {
        return {
          ok: false,
          error: { code: "INVALID_SESSION", message: `未知或已关闭的无头会话 '${sessionId}'` }
        };
      }

      const scratchDir = ensureCliScratchDir();
      const scriptPath = join(scratchDir, `invoke-${randomBytes(8).toString("hex")}.js`);
      await writeFile(scriptPath, code, "utf-8");

      try {
        const effectiveTimeoutMs = invokeOpts?.timeoutMs ?? defaultTimeoutMs;
        const args = [
          "invoke",
          "--session",
          sessionId,
          "--code-file",
          scriptPath,
          "--timeout",
          String(effectiveTimeoutMs)
        ];
        if (invokeOpts?.args !== undefined) {
          args.push("--args", JSON.stringify(invokeOpts.args));
        }
        const out = await execCli(bin, args, {
          timeoutMs: effectiveTimeoutMs + 15_000,
          signal: invokeOpts?.signal
        });
        const env = parseCliJsonEnvelope(out.stdout);
        if (!env) {
          return {
            ok: false,
            error: {
              code: "UNPARSEABLE_OUTPUT",
              message: out.errorMessage || out.stderr || "CLI invoke 未返回合法 JSON 信封"
            }
          };
        }
        return env;
      } finally {
        await unlink(scriptPath).catch(() => {});
      }
    },

    async closeSession(sessionId: string): Promise<void> {
      await closeSessionInternal(sessionId, "normal");
    },

    async withHeadlessSession<T>(
      projectDir: string | undefined,
      fn: (session: JlcCliSessionInfo) => Promise<T>
    ): Promise<T> {
      // Live Watch 实时观战模式下，涉及具体工程的操作自动附着/打开可见桌面窗口，
      // 裸会话（例如后台器件库检索）继续使用无头会话并自动销毁，不打扰桌面。
      const useVisible = liveWatchEnabled && projectDir !== undefined && projectDir.trim() !== "";
      const session = useVisible
        ? await service.attachOrOpenVisibleSession(projectDir)
        : await service.openHeadlessSession(projectDir);
      let failed = false;
      try {
        return await fn(session);
      } catch (err: unknown) {
        failed = true;
        throw err;
      } finally {
        await closeSessionInternal(session.sessionId, failed ? "error" : "normal");
      }
    },

    listActiveSessions(): readonly JlcCliSessionInfo[] {
      return [...activeSessions.values()];
    },

    async listRemoteSessions(): Promise<readonly JlcCliRemoteSession[]> {
      const bin = await resolveBin();
      if (!bin) {
        return [];
      }
      const out = await execCli(bin, ["session", "list"], { timeoutMs: 20_000 });
      const env = parseCliJsonEnvelope(out.stdout);
      if (!env || !env.ok) {
        return [];
      }
      return parseRemoteSessions(env.value);
    },

    async cleanupOrphanHeadlessSessions(): Promise<number> {
      const bin = await resolveBin();
      if (!bin) {
        return 0;
      }
      const remote = await service.listRemoteSessions();
      let cleaned = 0;
      for (const s of remote) {
        if (s.origin !== "cli" || s.headless !== true) continue;
        if (activeSessions.has(s.sessionId)) continue;
        const ok = await destroyRemoteSession(bin, s.sessionId);
        if (ok) {
          cleaned += 1;
        }
      }
      return cleaned;
    },

    isLiveWatchEnabled(): boolean {
      return liveWatchEnabled;
    },

    setLiveWatch(enabled: boolean): void {
      liveWatchEnabled = enabled;
    },

    async closeAllSessions(): Promise<number> {
      const ids = [...activeSessions.keys()];
      for (const id of ids) {
        await closeSessionInternal(id, "dispose");
      }
      return ids.length;
    },

    async openVisiblePreview(projectDir: string): Promise<{
      readonly ok: boolean;
      readonly sessionId?: string | undefined;
      readonly message: string;
    }> {
      const { bin } = await ensureReadyCli();
      const eprj3Abs = await resolveEprj3FilePath(options.workspaceRoot, projectDir);
      const out = await execCli(bin, ["open", "--path", eprj3Abs], { timeoutMs: 60_000 });
      const env = parseCliJsonEnvelope(out.stdout);
      if (!env || !env.ok) {
        return {
          ok: false,
          message: `可见打开工程失败: ${env?.error?.message ?? out.errorMessage ?? out.stderr}`
        };
      }
      const sessionId =
        isRecord(env.value) && typeof env.value["sessionId"] === "string"
          ? env.value["sessionId"]
          : undefined;
      return {
        ok: true,
        ...(sessionId ? { sessionId } : {}),
        message: `已在嘉立创EDA专业版中打开工程: ${eprj3Abs}`
      };
    },

    async queryApiDoc(className: string): Promise<JlcCliApiDocResult> {
      const trimmed = className.trim();
      if (!/^[A-Za-z0-9_.-]+$/.test(trimmed)) {
        throw new Error(`非法 API 类名 '${className}'：仅允许字母、数字、下划线、点与连字符`);
      }
      const bin = await resolveBin();
      if (!bin) {
        return {
          ok: false,
          className: trimmed,
          content: "未检测到嘉立创EDA CLI，无法查询 API 文档"
        };
      }
      const out = await execCli(bin, ["doc", "api", "--class-name", trimmed], { timeoutMs: 30_000 });
      const env = parseCliJsonEnvelope(out.stdout);
      if (env && env.ok) {
        const content =
          typeof env.value === "string" ? env.value : JSON.stringify(env.value ?? {}, null, 2);
        return { ok: true, className: trimmed, content };
      }
      if (out.exitCode === 0 && out.stdout.trim() !== "") {
        return { ok: true, className: trimmed, content: out.stdout.trim() };
      }
      return {
        ok: false,
        className: trimmed,
        content: env?.error?.message ?? out.errorMessage ?? out.stderr ?? "API 文档查询失败"
      };
    }
  };

  return service;
}
