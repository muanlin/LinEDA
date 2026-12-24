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
  JlcCliCandidate,
  JlcCliConfigSnapshot,
  JlcCliDocQueryOptions,
  JlcCliDoctorReport,
  JlcCliFormatValidateProblem,
  JlcCliFormatValidateResult,
  JlcCliFunctionsResult,
  JlcCliInvokeOptions,
  JlcCliInvokeResult,
  JlcCliModeResult,
  JlcCliRemoteSession,
  JlcCliServerControlResult,
  JlcCliService,
  JlcCliSessionInfo,
  JlcCliSetPathResult
} from "../contracts/eda.ts";
import { resolveSafeExistingPath } from "lincode/workspace";
import {
  createNodeCliRunner,
  discoverJlcCliCandidates,
  ensureCliScratchDir,
  isVersionAtLeast,
  locateJlcCli,
  MIN_JLC_CLI_VERSION,
  normalizeCliExecutablePath,
  parseCliJsonEnvelope,
  readSavedCliPath,
  resolveCliConfigFilePath,
  saveCliPathConfig,
  type CliProcessRunner
} from "./locator.ts";
import { assertNotOfflineDraft } from "../eprj3/project-metadata.ts";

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

const TRANSIENT_RENDER_CRASH_RE =
  /session render died|session render is gone|render-process-gone|command-space-missing|GPU process launch failed|Network service crashed|renderer.*crashed/i;

function isTransientRenderCrash(message: string | undefined): boolean {
  return Boolean(message && TRANSIENT_RENDER_CRASH_RE.test(message));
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
    const status = typeof item["status"] === "string" ? item["status"] : undefined;
    out.push({
      sessionId: sid.trim(),
      origin,
      ...(projectPath ? { projectPath } : {}),
      ...(title ? { title } : {}),
      ...(headless !== undefined ? { headless } : {}),
      ...(status ? { status } : {})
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
  let runtimeCliPathOverride: string | null | undefined;
  let cachedCliPath: string | null | undefined;
  const activeSessions = new Map<string, JlcCliSessionInfo>();
  const destructionPending = new Set<string>();
  const closingSessions = new Map<string, Promise<void>>();
  const openingHeadless = new Set<Promise<JlcCliSessionInfo>>();
  let drainingSessions: Promise<number> | undefined;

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
    const explicitPath =
      runtimeCliPathOverride !== undefined
        ? (runtimeCliPathOverride ?? undefined)
        : options.cliPath;
    if (explicitPath && prefixArgs.length > 0) {
      cachedCliPath = explicitPath;
      return cachedCliPath;
    }
    const found = await locateJlcCli({
      explicitPath,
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
      const details = [
        `exitCode=${out.exitCode}`,
        out.stderr.trim() ? `stderr=${out.stderr.trim().slice(0, 300)}` : "",
        out.stdout.trim() ? `stdout=${out.stdout.trim().slice(0, 200)}` : "",
        out.errorMessage || ""
      ].filter(Boolean).join(" | ");
      return {
        ok: false,
        connected: false,
        errorMessage: details || "CLI doctor 未返回合法 JSON 信封"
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
    if (abortOut?.exitCode === 0 && parseCliJsonEnvelope(abortOut.stdout)?.ok === true) {
      return true;
    }
    const listed = await execCli(bin, ["session", "list"], { timeoutMs: 15_000 }).catch(() => null);
    const inventory = listed?.exitCode === 0 ? parseCliJsonEnvelope(listed.stdout) : null;
    const inventoryValue = inventory?.ok ? inventory.value : undefined;
    const entries = Array.isArray(inventoryValue) ? inventoryValue : isRecord(inventoryValue) ? inventoryValue["sessions"] : undefined;
    if (!Array.isArray(entries)) return false;
    const sessions = parseRemoteSessions(entries);
    return sessions.length === entries.length && !sessions.some((entry) => entry.sessionId === sessionId);
  };

  const closeSessionInternal = async (
    sessionId: string,
    reason: "normal" | "dispose" | "error"
  ): Promise<void> => {
    const pending = closingSessions.get(sessionId);
    if (pending) return pending;
    const existing = activeSessions.get(sessionId);
    if (!existing) return;
    const close = async () => {
      // 附着的可见窗口只解绑本地句柄。
      if (!existing.attachedVisible) {
        destructionPending.add(sessionId);
        const bin = await resolveBin();
        if (!bin || !await destroyRemoteSession(bin, sessionId)) {
          throw new Error(`无头会话 '${sessionId}' 仍待清理，已保留登记供重试`);
        }
      }
      activeSessions.delete(sessionId);
      destructionPending.delete(sessionId);
      await options.onSessionClosed?.(sessionId, reason);
    };
    const attempt = close();
    closingSessions.set(sessionId, attempt);
    try {
      await attempt;
    } finally {
      closingSessions.delete(sessionId);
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
            "未检测到嘉立创EDA专业版 CLI（lceda-pro / easyeda-pro）。请在左下角「设置 → 嘉立创 EDA」中点击「自动探测并配置」或填写实际安装路径（也可设置 LCEDA_PRO_CLI 环境变量，要求客户端 >= V4.1.94）。"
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

    async getCliConfig(): Promise<JlcCliConfigSnapshot> {
      const configFilePath = resolveCliConfigFilePath();
      const savedPath = readSavedCliPath();
      const configuredPath =
        runtimeCliPathOverride !== undefined
          ? (runtimeCliPathOverride ?? undefined)
          : (savedPath ?? options.cliPath);
      const envPath =
        process.env["LCEDA_PRO_CLI"]?.trim() ||
        process.env["EASYEDA_PRO_CLI"]?.trim() ||
        undefined;
      const effectivePath = (await resolveBin()) ?? undefined;
      const source: JlcCliConfigSnapshot["source"] = !effectivePath
        ? "none"
        : configuredPath && effectivePath === configuredPath
          ? "configured"
          : envPath && effectivePath === envPath
            ? "env"
            : "detected";
      return {
        ...(configuredPath ? { configuredPath } : {}),
        ...(envPath ? { envPath } : {}),
        ...(effectivePath ? { effectivePath } : {}),
        source,
        configFilePath
      };
    },

    async setCliPath(cliPath: string | null): Promise<JlcCliSetPathResult> {
      const normalized =
        typeof cliPath === "string" && cliPath.trim() !== ""
          ? normalizeCliExecutablePath(cliPath)
          : null;
      runtimeCliPathOverride = normalized;
      cachedCliPath = undefined;
      const saved = saveCliPathConfig(normalized);
      const report = await service.doctor({ bootIfDisconnected: false });
      return {
        ok: report.ok,
        report,
        persisted: saved.persisted,
        configFilePath: saved.configFilePath,
        ...(saved.warning ? { warning: saved.warning } : {})
      };
    },

    async detectCliCandidates(): Promise<readonly JlcCliCandidate[]> {
      const explicitPath =
        runtimeCliPathOverride !== undefined
          ? (runtimeCliPathOverride ?? undefined)
          : options.cliPath;
      return discoverJlcCliCandidates({
        explicitPath,
        runner
      });
    },

    async openHeadlessSession(
      projectDir?: string,
      openOpts?: { readonly visible?: boolean }
    ): Promise<JlcCliSessionInfo> {
      if (drainingSessions) throw new Error("正在释放 CLI 会话，请在清理完成后再打开无头会话");
      const useVisible = openOpts?.visible === true && projectDir !== undefined && projectDir.trim() !== "";
      const opening = (async () => {
        const { bin } = await ensureReadyCli();
        let resolvedProjectDir: string | undefined;
        if (projectDir !== undefined && projectDir.trim() !== "") {
          resolvedProjectDir = await resolveEprj3FilePath(options.workspaceRoot, projectDir);
          assertNotOfflineDraft(dirname(resolvedProjectDir));
        }
        const tryOpen = async (visible: boolean): Promise<{ ok: true; sessionId: string; headless: boolean } | { ok: false; errMsg: string }> => {
          const args: string[] = visible ? ["open"] : ["open", "--headless", "true"];
          if (resolvedProjectDir) args.push("--path", resolvedProjectDir);
          const out = await execCli(bin, args, { timeoutMs: 60_000 });
          const env = parseCliJsonEnvelope(out.stdout);
          if (env && env.ok && isRecord(env.value) && typeof env.value["sessionId"] === "string") {
            return { ok: true, sessionId: env.value["sessionId"], headless: !visible };
          }
          return { ok: false, errMsg: env?.error?.message ?? out.errorMessage ?? out.stderr ?? "缺少 sessionId" };
        };

        let opened = await tryOpen(useVisible);
        if (!opened.ok && isTransientRenderCrash(opened.errMsg)) {
          await service.cleanupOrphanHeadlessSessions?.().catch(() => 0);
          await sleep(1_000);
          opened = await tryOpen(useVisible);
          if (!opened.ok && useVisible && isTransientRenderCrash(opened.errMsg)) {
            opened = await tryOpen(false);
          }
        }
        if (!opened.ok) {
          throw new Error(`${useVisible ? "打开可见构建观战窗口" : "打开无头会话"}失败: ${opened.errMsg}`);
        }
        const info: JlcCliSessionInfo = {
          sessionId: opened.sessionId,
          ...(resolvedProjectDir ? { projectDir: resolvedProjectDir } : {}),
          headless: opened.headless,
          openedAt: Date.now()
        };
        activeSessions.set(info.sessionId, info);
        return info;
      })();
      openingHeadless.add(opening);
      let info: JlcCliSessionInfo;
      try {
        info = await opening;
      } finally {
        openingHeadless.delete(opening);
      }
      if (drainingSessions) throw new Error(`无头会话 '${info.sessionId}' 已进入清理流程`);
      if (options.onSessionOpened) await options.onSessionOpened(info);
      return info;
    },

    async attachOrOpenVisibleSession(projectDir: string): Promise<JlcCliSessionInfo> {
      const { bin } = await ensureReadyCli();
      const eprj3Abs = await resolveEprj3FilePath(options.workspaceRoot, projectDir);
      assertNotOfflineDraft(dirname(eprj3Abs));
      const targetFileNorm = normalizePathForCompare(eprj3Abs);
      const targetDirNorm = normalizePathForCompare(dirname(eprj3Abs));

      // 优先查找用户桌面已打开且存活的同名可见工程窗口并直接附着（不重复弹窗、不销毁用户窗口，跳过已崩溃死会话）
      const remoteSessions = await service.listRemoteSessions();
      const matched = remoteSessions.find((s) => {
        if (s.headless === true || !s.projectPath) return false;
        if (s.status !== undefined && s.status.toLowerCase() !== "alive") return false;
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

      // 若桌面尚未打开该工程，则以可见窗口打开（不传 --headless），并标记为 attachedVisible 供实时观战；
      // 若桌面渲染进程瞬时崩溃/OOM（command-space-missing / GPU process launch failed），清理孤儿会话重试一次，仍失败则平滑降级为无头会话避免中断整板任务。
      const tryVisibleOpen = async (): Promise<{ ok: true; sessionId: string } | { ok: false; errMsg: string }> => {
        const out = await execCli(bin, ["open", "--path", eprj3Abs], { timeoutMs: 60_000 });
        const env = parseCliJsonEnvelope(out.stdout);
        if (env && env.ok && isRecord(env.value) && typeof env.value["sessionId"] === "string") {
          return { ok: true, sessionId: env.value["sessionId"] };
        }
        return { ok: false, errMsg: env?.error?.message ?? out.errorMessage ?? out.stderr ?? "缺少 sessionId" };
      };

      let visibleRes = await tryVisibleOpen();
      if (!visibleRes.ok && isTransientRenderCrash(visibleRes.errMsg)) {
        await service.cleanupOrphanHeadlessSessions?.().catch(() => 0);
        await sleep(1_200);
        visibleRes = await tryVisibleOpen();
        if (!visibleRes.ok && isTransientRenderCrash(visibleRes.errMsg)) {
          return service.openHeadlessSession(projectDir);
        }
      }
      if (!visibleRes.ok) {
        throw new Error(`打开可见观战窗口失败: ${visibleRes.errMsg}`);
      }
      const info: JlcCliSessionInfo = {
        sessionId: visibleRes.sessionId,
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
      if (!activeSessions.has(sessionId) || destructionPending.has(sessionId)) {
        return {
          ok: false,
          error: { code: "INVALID_SESSION", message: `未知或已关闭的无头会话 '${sessionId}'` }
        };
      }

      const scratchDir = ensureCliScratchDir();
      const scriptPath = join(scratchDir, `invoke-${randomBytes(8).toString("hex")}.js`);
      const serializedArgs = invokeOpts?.args !== undefined ? JSON.stringify(invokeOpts.args) : undefined;
      // Windows CreateProcess 命令行上限约 32KB；大参数（如批量走线/重布）直接内联进 --code-file，彻底杜绝 spawn ENAMETOOLONG
      const inlineArgsIntoScript = serializedArgs !== undefined && serializedArgs.length > 4096;
      const effectiveCode = inlineArgsIntoScript
        ? `return await (async (__CLI__) => {\n${code}\n})(Object.assign(Object.create(null), typeof __CLI__ === "object" && __CLI__ !== null ? __CLI__ : {}, { args: ${serializedArgs} }));\n`
        : code;
      await writeFile(scriptPath, effectiveCode, "utf-8");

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
        if (serializedArgs !== undefined && !inlineArgsIntoScript) {
          args.push("--args", serializedArgs);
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
      let operationFailure: { readonly error: unknown } | undefined;
      try {
        return await fn(session);
      } catch (err: unknown) {
        operationFailure = { error: err };
        throw err;
      } finally {
        try {
          await closeSessionInternal(session.sessionId, operationFailure ? "error" : "normal");
        } catch (closeError: unknown) {
          if (operationFailure) {
            throw new AggregateError([operationFailure.error, closeError], `无头会话 '${session.sessionId}' 操作失败且仍待清理`);
          }
          throw closeError;
        }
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
      if (drainingSessions) return drainingSessions;
      drainingSessions = (async () => {
        await Promise.allSettled(openingHeadless);
        const ids = [...activeSessions.keys()];
        const results = await Promise.allSettled(ids.map((id) => closeSessionInternal(id, "dispose")));
        const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason as unknown] : []);
        if (failures.length > 0) {
          const pending = ids.filter((id) => activeSessions.has(id));
          throw new AggregateError(failures, `已释放 ${ids.length - pending.length} 个会话，待清理：${pending.join(", ") || "无"}`);
        }
        return ids.length;
      })();
      try {
        return await drainingSessions;
      } finally {
        drainingSessions = undefined;
      }
    },

    async openVisiblePreview(projectDir: string): Promise<{
      readonly ok: boolean;
      readonly sessionId?: string | undefined;
      readonly message: string;
    }> {
      const { bin } = await ensureReadyCli();
      const eprj3Abs = await resolveEprj3FilePath(options.workspaceRoot, projectDir);
      assertNotOfflineDraft(dirname(eprj3Abs));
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
      return service.queryDoc!({ namespace: "api", className });
    },

    async queryDoc(docOpts: JlcCliDocQueryOptions): Promise<JlcCliApiDocResult> {
      const ns: "api" | "format" | "external" =
        docOpts.namespace === "format"
          ? "format"
          : docOpts.namespace === "external"
            ? "external"
            : "api";
      const className = docOpts.className?.trim();
      const methodName = docOpts.methodName?.trim();
      const search = docOpts.search?.trim();
      const label = className
        ? methodName
          ? `${ns}:${className}.${methodName}`
          : `${ns}:${className}`
        : search
          ? `${ns}:search=${search}`
          : `${ns}:index`;

      if (className && !/^[A-Za-z0-9_.-]+$/.test(className)) {
        throw new Error(`非法 API 类名 '${className}'：仅允许字母、数字、下划线、点与连字符`);
      }
      if (methodName && !/^[A-Za-z0-9_.-]+$/.test(methodName)) {
        throw new Error(`非法方法名 '${methodName}'：仅允许字母、数字、下划线、点与连字符`);
      }
      const bin = await resolveBin();
      if (!bin) {
        return {
          ok: false,
          className: className ?? label,
          content: "未检测到嘉立创EDA CLI，无法查询官方文档"
        };
      }
      if (ns === "external") {
        return service.withHeadlessSession(undefined, async (session) => {
          const cliArgs: string[] = ["doc", "external", "--session", session.sessionId];
          if (className) cliArgs.push("--class-name", className);
          if (methodName) cliArgs.push("--method-name", methodName);
          const out = await execCli(bin, cliArgs, { timeoutMs: 30_000 });
          const env = parseCliJsonEnvelope(out.stdout);
          if (env && env.ok) {
            const content =
              typeof env.value === "string" ? env.value : JSON.stringify(env.value ?? {}, null, 2);
            return { ok: true, className: className ?? label, content };
          }
          return {
            ok: false,
            className: className ?? label,
            content: env?.error?.message ?? out.errorMessage ?? out.stderr ?? "external API 文档查询失败"
          };
        });
      }
      const cliArgs: string[] = ["doc", ns];
      if (search) {
        cliArgs.push("--search", search);
      } else {
        if (className) cliArgs.push("--class-name", className);
        if (methodName && ns === "api") cliArgs.push("--method-name", methodName);
      }
      const out = await execCli(bin, cliArgs, { timeoutMs: 30_000 });
      const env = parseCliJsonEnvelope(out.stdout);
      if (env && env.ok) {
        const content =
          typeof env.value === "string" ? env.value : JSON.stringify(env.value ?? {}, null, 2);
        return { ok: true, className: className ?? label, content };
      }
      if (out.exitCode === 0 && out.stdout.trim() !== "") {
        return { ok: true, className: className ?? label, content: out.stdout.trim() };
      }
      return {
        ok: false,
        className: className ?? label,
        content: env?.error?.message ?? out.errorMessage ?? out.stderr ?? "官方文档查询失败"
      };
    },

    async listSessionFunctions(projectDir?: string): Promise<JlcCliFunctionsResult> {
      const { bin } = await ensureReadyCli();
      return service.withHeadlessSession(projectDir, async (session) => {
        const out = await execCli(bin, ["functions", "--session", session.sessionId], {
          timeoutMs: 30_000
        });
        const env = parseCliJsonEnvelope(out.stdout);
        if (!env || !env.ok) {
          return {
            ok: false,
            extensions: [],
            message: `查询会话扩展索引失败: ${env?.error?.message ?? out.errorMessage ?? out.stderr}`
          };
        }
        const rawVal = env.value;
        const arr = Array.isArray(rawVal)
          ? rawVal
          : isRecord(rawVal) && Array.isArray(rawVal["extensions"])
            ? rawVal["extensions"]
            : isRecord(rawVal) && Array.isArray(rawVal["items"])
              ? rawVal["items"]
              : [];
        const extensions = arr.filter((x): x is Record<string, unknown> => isRecord(x));
        return {
          ok: true,
          extensions,
          raw: rawVal,
          message: `已获取会话扩展命令空间索引（共 ${extensions.length} 项）`
        };
      });
    },

    async controlServer(action: "activate" | "stop"): Promise<JlcCliServerControlResult> {
      const bin = await resolveBin();
      if (!bin) {
        return { ok: false, action, message: "未检测到嘉立创EDA CLI" };
      }
      const out = await execCli(bin, [action], { timeoutMs: 25_000 });
      const env = parseCliJsonEnvelope(out.stdout);
      const ok = Boolean(env ? env.ok : out.exitCode === 0);
      return {
        ok,
        action,
        message: ok
          ? action === "activate"
            ? "已唤起嘉立创EDA专业版主窗口"
            : "已优雅关闭嘉立创EDA专业版后台桥接服务"
          : `${action} 执行失败: ${env?.error?.message ?? out.errorMessage ?? out.stderr}`
      };
    },

    async queryMode(): Promise<JlcCliModeResult> {
      const bin = await resolveBin();
      if (!bin) {
        return { ok: false, message: "未检测到嘉立创EDA CLI，无法查询运行模式" };
      }
      const out = await execCli(bin, ["mode", "query"], { timeoutMs: 15_000 });
      const env = parseCliJsonEnvelope(out.stdout);
      if (!env || !env.ok) {
        return {
          ok: false,
          message: `查询运行模式失败: ${env?.error?.message ?? out.errorMessage ?? out.stderr}`
        };
      }
      const mode =
        isRecord(env.value) && typeof env.value["mode"] === "string"
          ? env.value["mode"]
          : typeof env.value === "string"
            ? env.value
            : undefined;
      return {
        ok: true,
        ...(mode ? { mode } : {}),
        message: `当前客户端运行模式: ${mode ?? "unknown"}`
      };
    },

    async switchMode(target: "offline" | "half_offline"): Promise<JlcCliModeResult> {
      const { bin } = await ensureReadyCli();
      const out = await execCli(bin, ["mode", "switch", "--target", target], { timeoutMs: 20_000 });
      const env = parseCliJsonEnvelope(out.stdout);
      if (!env || !env.ok) {
        return {
          ok: false,
          message: `切换运行模式失败: ${env?.error?.message ?? out.errorMessage ?? out.stderr}`
        };
      }
      const val = isRecord(env.value) ? env.value : {};
      const mode = typeof val["mode"] === "string" ? val["mode"] : target.toUpperCase();
      const previous = typeof val["previous"] === "string" ? val["previous"] : undefined;
      const changed = typeof val["changed"] === "boolean" ? val["changed"] : undefined;
      return {
        ok: true,
        mode,
        ...(previous ? { previous } : {}),
        ...(changed !== undefined ? { changed } : {}),
        message: `运行模式已切换为 ${mode}${previous ? `（原模式: ${previous}）` : ""}`
      };
    },

    async validateFormatFile(
      filePath: string,
      valOpts?: {
        readonly lenient?: boolean | undefined;
        readonly noSchema?: boolean | undefined;
        readonly maxProblems?: number | undefined;
      }
    ): Promise<JlcCliFormatValidateResult> {
      const absPath = await resolveSafeExistingPath(options.workspaceRoot, filePath);
      const bin = await resolveBin();
      if (!bin) {
        return {
          ok: false,
          status: "unavailable",
          filePath: absPath,
          errorCount: 1,
          warningCount: 0,
          problems: [
            {
              severity: "error",
              message: "未检测到嘉立创EDA CLI，无法运行官方 format validate"
            }
          ],
          message: "未检测到嘉立创EDA CLI"
        };
      }
      const cliArgs: string[] = ["format", "validate", "--file", absPath];
      if (valOpts?.lenient === true) cliArgs.push("--lenient", "true");
      if (valOpts?.noSchema === true) cliArgs.push("--no-schema", "true");
      if (typeof valOpts?.maxProblems === "number" && Number.isFinite(valOpts.maxProblems)) {
        cliArgs.push("--max-problems", String(Math.max(1, Math.floor(valOpts.maxProblems))));
      }
      const out = await execCli(bin, cliArgs, { timeoutMs: 30_000 });
      const env = parseCliJsonEnvelope(out.stdout);
      const val = env && isRecord(env.value) ? env.value : undefined;
      const summaryObj = val && isRecord(val["summary"]) ? val["summary"] : undefined;
      const recognized = typeof val?.["ok"] === "boolean" || typeof val?.["errorCount"] === "number" ||
        typeof summaryObj?.["error"] === "number" || typeof summaryObj?.["errors"] === "number" ||
        Array.isArray(val?.["problems"]) || Array.isArray(val?.["issues"]);
      if (!env || !recognized) {
        return {
          ok: false,
          status: "unavailable",
          filePath: absPath,
          errorCount: 0,
          warningCount: 0,
          problems: [],
          message: env?.error?.message || out.errorMessage || out.stderr || "官方 format validate 未返回校验结果"
        };
      }
      const rawProblems = Array.isArray(val?.["problems"])
        ? val["problems"]
        : Array.isArray(val?.["issues"])
          ? val["issues"]
          : [];
      const problems: JlcCliFormatValidateProblem[] = [];
      for (const item of rawProblems) {
        if (!isRecord(item)) continue;
        const sevRaw = String(item["severity"] ?? item["level"] ?? "error").toLowerCase();
        const severity: "error" | "warning" | "info" =
          sevRaw.includes("warn") ? "warning" : sevRaw.includes("info") ? "info" : "error";
        const line =
          typeof item["fileLine"] === "number"
            ? item["fileLine"]
            : typeof item["line"] === "number"
              ? item["line"]
              : undefined;
        const recordId =
          typeof item["recordId"] === "string"
            ? item["recordId"]
            : typeof item["id"] === "string"
              ? item["id"]
              : undefined;
        const field = typeof item["field"] === "string" ? item["field"] : undefined;
        const hint =
          typeof item["hint"] === "string"
            ? item["hint"]
            : typeof item["expected"] === "string"
              ? item["expected"]
              : undefined;
        const message =
          typeof item["message"] === "string"
            ? item["message"]
            : JSON.stringify(item);
        problems.push({
          severity,
          ...(line !== undefined ? { line } : {}),
          ...(recordId ? { recordId } : {}),
          ...(field ? { field } : {}),
          message,
          ...(hint ? { hint } : {})
        });
      }
      const errorCount =
        typeof summaryObj?.["error"] === "number"
          ? summaryObj["error"]
          : typeof summaryObj?.["errors"] === "number"
            ? summaryObj["errors"]
            : typeof val?.["errorCount"] === "number"
              ? val["errorCount"]
              : problems.filter((p) => p.severity === "error").length;
      const warningCount =
        typeof summaryObj?.["warning"] === "number"
          ? summaryObj["warning"]
          : typeof summaryObj?.["warnings"] === "number"
            ? summaryObj["warnings"]
            : typeof val?.["warningCount"] === "number"
              ? val["warningCount"]
              : problems.filter((p) => p.severity === "warning").length;
      const ok = out.exitCode === 0 && env.ok && val?.["ok"] !== false && errorCount === 0;
      return {
        ok,
        status: ok ? "passed" : "failed",
        filePath: absPath,
        errorCount,
        warningCount,
        problems,
        ...(val !== undefined ? { raw: val } : {}),
        message: ok
          ? `官方 format validate 通过（0 错误，${warningCount} 警告）`
          : `官方 format validate 发现 ${errorCount} 个错误、${warningCount} 个警告`
      };
    }
  };

  return service;
}
