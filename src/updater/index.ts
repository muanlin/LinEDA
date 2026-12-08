/**
 * LinCode - 检查更新与框架子集同步门面 (Updater Facade)
 *
 * 统一向 CLI (`bootstrap.ts`)、斜杠命令 (`/update`) 与下游衍生项目提供：
 * - `checkForUpdates`: GitHub 新版本探测（支持短 TTL 缓存、ETag 与零限流重定向）
 * - `runUpdate`: 全量 / 子集 / Git / npm 一体化更新编排
 * - `initFrameworkLock`: 衍生项目存量框架子集自动扫描与锁文件生成
 * - `getUpdateStatus`: 当前形态、订阅模块、本地修改状态与备份列表总览
 * - `rollbackUpdate`: 回滚最近一次更新快照
 * - `runStartupAutoUpdate`: 启动期自动检查与自更新（默认 auto 模式 + 冲突/跨主版本保护）
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  classifySemverUpgrade,
  isNewerVersion,
  normalizeSemver,
  satisfiesMinVersion,
  type SemverUpgradeKind
} from "../core/shared/semver.ts";
import { resolveLinEdaPackageRoot } from "../core/shared/package-root.ts";
import {
  applyGitUpdate,
  applyManifestPlan,
  applyPackageManagerUpdate,
  buildNpmUpgradeCommand,
  listUpdateBackups,
  rollbackLastUpdate,
  type ApplyGitUpdateResult,
  type ApplyManifestResult,
  type ApplyPackageManagerUpdateResult,
  type GitCommandRunner,
  type PackageManagerRunner,
  type RollbackResult,
  type UpdateBackupManifest
} from "./applier.ts";
import {
  buildInitialFrameworkLock,
  detectManagedInstallOwner,
  detectPackageManager,
  detectProjectState,
  writeFrameworkLock,
  type DetectedProjectState,
  type InstallMode,
  type ManagedInstallOwner,
  type PackageManagerKind,
  type SubsetDiscoveryResult
} from "./detector.ts";
import {
  fetchLatestReleaseInfo,
  fetchRemoteManifest,
  type LatestReleaseInfo
} from "./github-client.ts";
import { withUpdateLock, UPDATE_LOCK_REL_PATH, type UpdateLockOptions } from "./lockfile.ts";
import {
  computeSha256,
  DEFAULT_GITHUB_REPO,
  MANIFEST_FILENAME,
  mapUpstreamToLocalPath,
  UPDATE_CACHE_REL_PATH,
  validateFrameworkManifest,
  type FrameworkLockFile,
  type FrameworkManifest
} from "./manifest.ts";
import {
  planManifestUpdate,
  type UpdateConflictStrategy,
  type UpdatePlan
} from "./planner.ts";
import {
  conciseOutputDetail,
  decideUpdateAction,
  formatUpdateErrorLines,
  UpdateError,
  type UpdateDecision,
  type UpdateErrorDetails,
  type UpdatePolicyMode
} from "./policy.ts";

export {
  buildFrameworkManifest,
  DEFAULT_GITHUB_REPO,
  FRAMEWORK_LOCK_REL_PATH,
  MANIFEST_FILENAME,
  resolveModuleClosure,
  validateFrameworkLock,
  validateFrameworkManifest,
  type FrameworkLockFile,
  type FrameworkManifest
} from "./manifest.ts";
export {
  detectManagedInstallOwner,
  detectPackageManager,
  detectProjectState,
  discoverSubsetModules,
  readFrameworkLock,
  writeFrameworkLock,
  type DetectedProjectState,
  type InstallMode,
  type ManagedInstallOwner,
  type PackageManagerKind,
  type SubsetDiscoveryResult
} from "./detector.ts";
export {
  planManifestUpdate,
  type FileActionKind,
  type PlannedFileOperation,
  type UpdateConflictStrategy,
  type UpdatePlan
} from "./planner.ts";
export {
  applyGitUpdate,
  applyManifestPlan,
  applyPackageManagerUpdate,
  buildNpmUpgradeCommand,
  listUpdateBackups,
  rollbackLastUpdate,
  UPSTREAM_SIDECAR_SUFFIX,
  type ApplyGitUpdateResult,
  type ApplyManifestResult,
  type ApplyPackageManagerUpdateResult,
  type PackageManagerRunner,
  type RollbackResult,
  type UpdateBackupManifest
} from "./applier.ts";
export {
  conciseOutputDetail,
  decideUpdateAction,
  formatUpdateErrorLines,
  UpdateError,
  type UpdateDecision,
  type UpdateErrorDetails,
  type UpdatePolicyMode
} from "./policy.ts";
export { withUpdateLock, UPDATE_LOCK_REL_PATH, type UpdateLockOptions } from "./lockfile.ts";

export type UpdateAutoMode = UpdatePolicyMode;
export type UpdateMethodOverride = InstallMode | PackageManagerKind;

export interface UpdaterOptions {
  /** 目标项目根目录（未指定时自动选择工作区或 LinCode 包根目录） */
  readonly projectRoot?: string | undefined;
  readonly repo?: string | undefined;
  readonly channel?: "stable" | "main" | undefined;
  readonly mirrorBaseUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** 本地检查缓存有效时长（分钟，0 表示每次都即时向 GitHub 探测） */
  readonly checkIntervalMinutes?: number | undefined;
  readonly forceCheck?: boolean | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export interface UpdateCheckResult {
  readonly ok: boolean;
  readonly projectRoot: string;
  readonly installMode: InstallMode;
  readonly repo: string;
  readonly currentVersion: string;
  readonly latestVersion?: string | undefined;
  readonly targetTag?: string | undefined;
  readonly releaseUrl?: string | undefined;
  readonly releaseNotes?: string | undefined;
  readonly hasUpdate: boolean;
  readonly upgradeKind: SemverUpgradeKind;
  readonly fromCache: boolean;
  readonly hasLockFile: boolean;
  readonly error?: string | undefined;
}

export interface RunUpdateOptions extends UpdaterOptions {
  /** 显式指定目标版本（如 `1.4.2` 或 `v1.4.2`），跳过 releases/latest 探测并允许定点切换 */
  readonly targetVersion?: string | undefined;
  /** 显式覆盖自动识别的更新方式（git / npm / pnpm / yarn / bun / full / subset） */
  readonly method?: UpdateMethodOverride | undefined;
  /** npm/pnpm/yarn/bun 模式下是否直接调用包管理器执行升级（默认 false，仅输出命令，避免自动覆盖用户环境） */
  readonly executePackageManager?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  readonly allowMajor?: boolean | undefined;
  readonly conflictStrategy?: UpdateConflictStrategy | undefined;
  readonly verifyTypecheck?: boolean | undefined;
  readonly autoRollbackOnVerifyFailure?: boolean | undefined;
  readonly autoInitSubset?: boolean | undefined;
  readonly lockOptions?: UpdateLockOptions | undefined;
  readonly gitRunner?: GitCommandRunner | undefined;
  readonly packageManagerRunner?: PackageManagerRunner | undefined;
}

export interface RunUpdateResult {
  readonly ok: boolean;
  readonly updated: boolean;
  readonly installMode: InstallMode;
  readonly check: UpdateCheckResult;
  readonly plan?: UpdatePlan | undefined;
  readonly manifestResult?: ApplyManifestResult | undefined;
  readonly gitResult?: ApplyGitUpdateResult | undefined;
  readonly packageManagerResult?: ApplyPackageManagerUpdateResult | undefined;
  readonly npmCommand?: string | undefined;
  readonly structuredError?: UpdateErrorDetails | undefined;
  readonly message: string;
  readonly warnings: readonly string[];
}

export interface UpdateStatusSummary {
  readonly projectRoot: string;
  readonly installMode: InstallMode;
  readonly packageManager: PackageManagerKind;
  readonly managedOwner?: ManagedInstallOwner | undefined;
  readonly currentVersion: string;
  readonly hasLockFile: boolean;
  readonly repo: string;
  readonly modules: readonly string[];
  readonly managedFileCount: number;
  readonly locallyModifiedFiles: readonly string[];
  readonly missingManagedFiles: readonly string[];
  readonly backups: readonly UpdateBackupManifest[];
}

export interface StartupAutoUpdateOptions extends RunUpdateOptions {
  readonly mode?: UpdateAutoMode | undefined;
  readonly enabled?: boolean | undefined;
  readonly headless?: boolean | undefined;
  readonly disableUpdateCheck?: boolean | undefined;
  readonly relaunchOnUpdate?: boolean | undefined;
  readonly log?: ((line: string) => void) | undefined;
  readonly relaunchImpl?: ((prevVersion: string, newVersion: string) => number) | undefined;
}

export interface StartupAutoUpdateOutcome {
  readonly action: "skipped" | "up-to-date" | "notified" | "updated" | "error";
  readonly relaunched: boolean;
  readonly relaunchExitCode?: number | undefined;
  readonly result?: RunUpdateResult | undefined;
  readonly message?: string | undefined;
}

interface UpdateCheckCacheRecord {
  readonly checkedAt: number;
  readonly repo: string;
  readonly channel: "stable" | "main";
  readonly latestVersion: string;
  readonly targetTag: string;
  readonly releaseUrl: string;
  readonly etag?: string | undefined;
}

export const LINCODE_UPDATED_FROM_ENV = "LINCODE_UPDATED_FROM";

async function resolveTargetRootAsync(
  explicitRoot?: string,
  fromMetaUrl = import.meta.url
): Promise<string> {
  if (explicitRoot) {
    return resolve(explicitRoot);
  }
  const absWs = resolve(process.cwd());
  if (existsSync(resolve(absWs, ".lincode", "framework-lock.json"))) {
    return absWs;
  }
  const wsPkgPath = resolve(absWs, "package.json");
  if (existsSync(wsPkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(wsPkgPath, "utf-8")) as { name?: unknown };
      if (pkg.name === "lincode") {
        return absWs;
      }
    } catch {
      // ignore
    }
  }
  const subsetMarkers = [
    "src/runtime/plugin-runtime.ts",
    "vendor/lincode/runtime/plugin-runtime.ts",
    "vendor/lincode/src/runtime/plugin-runtime.ts",
    "packages/lincode/src/runtime/plugin-runtime.ts"
  ];
  if (subsetMarkers.some((m) => existsSync(resolve(absWs, m)))) {
    return absWs;
  }
  return resolveLinEdaPackageRoot(fromMetaUrl);
}

async function readCheckCache(projectRoot: string): Promise<UpdateCheckCacheRecord | undefined> {
  const cachePath = resolve(projectRoot, UPDATE_CACHE_REL_PATH);
  if (!existsSync(cachePath)) {
    return undefined;
  }
  try {
    const raw = JSON.parse(await readFile(cachePath, "utf-8")) as Partial<UpdateCheckCacheRecord>;
    if (
      typeof raw.checkedAt === "number" &&
      typeof raw.repo === "string" &&
      typeof raw.latestVersion === "string" &&
      typeof raw.targetTag === "string" &&
      typeof raw.releaseUrl === "string"
    ) {
      return {
        checkedAt: raw.checkedAt,
        repo: raw.repo,
        channel: raw.channel === "main" ? "main" : "stable",
        latestVersion: raw.latestVersion,
        targetTag: raw.targetTag,
        releaseUrl: raw.releaseUrl,
        etag: typeof raw.etag === "string" ? raw.etag : undefined
      };
    }
  } catch {
    // 忽略损坏缓存
  }
  return undefined;
}

async function writeCheckCache(projectRoot: string, record: UpdateCheckCacheRecord): Promise<void> {
  const cachePath = resolve(projectRoot, UPDATE_CACHE_REL_PATH);
  try {
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
  } catch {
    // 缓存写入失败不阻断更新流程
  }
}

/**
 * 从 GitHub 检查是否存在比当前项目更新的 LinCode 版本。
 */
export async function checkForUpdates(options: UpdaterOptions = {}): Promise<UpdateCheckResult> {
  const projectRoot = await resolveTargetRootAsync(options.projectRoot);
  const state: DetectedProjectState = await detectProjectState(projectRoot);
  const repo = options.repo?.trim() || state.lock?.upstream.repo || DEFAULT_GITHUB_REPO;
  const channel = options.channel ?? state.lock?.upstream.channel ?? "stable";
  const mirrorBaseUrl = options.mirrorBaseUrl ?? state.lock?.upstream.mirrorBaseUrl;
  const intervalMs = Math.max(0, options.checkIntervalMinutes ?? 0) * 60_000;

  const cache = await readCheckCache(projectRoot);
  if (
    !options.forceCheck &&
    intervalMs > 0 &&
    cache &&
    cache.repo === repo &&
    cache.channel === channel &&
    Date.now() - cache.checkedAt < intervalMs
  ) {
    const hasUpdate = isNewerVersion(cache.latestVersion, state.currentVersion);
    return {
      ok: true,
      projectRoot,
      installMode: state.installMode,
      repo,
      currentVersion: state.currentVersion,
      latestVersion: cache.latestVersion,
      targetTag: cache.targetTag,
      releaseUrl: cache.releaseUrl,
      hasUpdate,
      upgradeKind: classifySemverUpgrade(state.currentVersion, cache.latestVersion),
      fromCache: true,
      hasLockFile: state.lock !== undefined
    };
  }

  try {
    const release: LatestReleaseInfo = await fetchLatestReleaseInfo({
      repo,
      channel,
      mirrorBaseUrl,
      token: options.token,
      timeoutMs: options.timeoutMs ?? 2500,
      etag: cache?.repo === repo && cache.channel === channel ? cache.etag : undefined,
      fetchImpl: options.fetchImpl
    });

    const resolvedVersion = release.notModified && cache ? cache.latestVersion : release.version;
    const resolvedTag = release.notModified && cache ? cache.targetTag : release.tag;
    const resolvedUrl = release.notModified && cache ? cache.releaseUrl : release.releaseUrl;

    await writeCheckCache(projectRoot, {
      checkedAt: Date.now(),
      repo,
      channel,
      latestVersion: resolvedVersion,
      targetTag: resolvedTag,
      releaseUrl: resolvedUrl,
      etag: release.etag ?? cache?.etag
    });

    const hasUpdate = isNewerVersion(resolvedVersion, state.currentVersion);
    return {
      ok: true,
      projectRoot,
      installMode: state.installMode,
      repo,
      currentVersion: state.currentVersion,
      latestVersion: resolvedVersion,
      targetTag: resolvedTag,
      releaseUrl: resolvedUrl,
      releaseNotes: release.releaseNotes,
      hasUpdate,
      upgradeKind: classifySemverUpgrade(state.currentVersion, resolvedVersion),
      fromCache: false,
      hasLockFile: state.lock !== undefined
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      projectRoot,
      installMode: state.installMode,
      repo,
      currentVersion: state.currentVersion,
      hasUpdate: false,
      upgradeKind: "none",
      fromCache: false,
      hasLockFile: state.lock !== undefined,
      error: msg
    };
  }
}

/**
 * 为当前项目（尤其是只包含部分框架的衍生项目）自动扫描 LinCode 文件并生成 `.lincode/framework-lock.json`。
 */
export async function initFrameworkLock(options: UpdaterOptions & {
  readonly explicitModules?: readonly string[] | undefined;
  readonly rootMapping?: Readonly<Record<string, string>> | undefined;
  readonly localManifestPath?: string | undefined;
  readonly currentVersion?: string | undefined;
  readonly write?: boolean | undefined;
}): Promise<{
  readonly lockPath?: string | undefined;
  readonly lock: FrameworkLockFile;
  readonly discovery: SubsetDiscoveryResult;
}> {
  const projectRoot = await resolveTargetRootAsync(options.projectRoot);
  const state = await detectProjectState(projectRoot);
  const repo = options.repo?.trim() || state.lock?.upstream.repo || DEFAULT_GITHUB_REPO;
  const channel = options.channel ?? state.lock?.upstream.channel ?? "stable";
  const mirrorBaseUrl = options.mirrorBaseUrl ?? state.lock?.upstream.mirrorBaseUrl;

  let manifest: FrameworkManifest;
  if (options.localManifestPath) {
    const raw = JSON.parse(await readFile(resolve(options.localManifestPath), "utf-8")) as unknown;
    manifest = validateFrameworkManifest(raw);
  } else {
    // 优先拉取远程最新版本清单，离线时回退到当前 LinCode 包内自带清单
    try {
      const latest = await fetchLatestReleaseInfo({
        repo,
        channel,
        mirrorBaseUrl,
        token: options.token,
        timeoutMs: options.timeoutMs ?? 5000,
        fetchImpl: options.fetchImpl
      });
      manifest = await fetchRemoteManifest({
        repo,
        tag: latest.tag,
        mirrorBaseUrl,
        token: options.token,
        timeoutMs: options.timeoutMs ?? 10000,
        fetchImpl: options.fetchImpl
      });
    } catch {
      const bundledPath = resolve(resolveLinEdaPackageRoot(import.meta.url), MANIFEST_FILENAME);
      if (!existsSync(bundledPath)) {
        throw new Error(
          `无法从 GitHub 获取 ${MANIFEST_FILENAME}，且本地未找到内置清单；请检查网络或指定本地清单`
        );
      }
      manifest = validateFrameworkManifest(JSON.parse(await readFile(bundledPath, "utf-8")));
    }
  }

  const installMode: "full" | "subset" = state.isLinCodeRepo ? "full" : "subset";
  const { lock, discovery } = await buildInitialFrameworkLock({
    projectRoot,
    manifest,
    installMode,
    currentVersion: options.currentVersion ?? state.currentVersion,
    repo,
    channel,
    mirrorBaseUrl,
    explicitModules: options.explicitModules,
    rootMapping: options.rootMapping
  });

  if (options.write === false) {
    return { lock, discovery };
  }
  const lockPath = await writeFrameworkLock(projectRoot, lock);
  return { lockPath, lock, discovery };
}

function resolveEffectiveMode(
  detected: DetectedProjectState,
  override?: UpdateMethodOverride
): { installMode: InstallMode; packageManager: PackageManagerKind } {
  if (!override) {
    return { installMode: detected.installMode, packageManager: detected.packageManager };
  }
  if (override === "npm" || override === "pnpm" || override === "yarn" || override === "bun") {
    return { installMode: "npm", packageManager: override };
  }
  return { installMode: override, packageManager: detected.packageManager };
}

/**
 * 执行完整检查与更新编排（自动适配 Git / npm·pnpm·yarn·bun / 全量源码 / 下游子集，
 * 支持 `--target` 定点版本、`--method` 覆盖与跨进程文件锁防并发竞态）。
 */
export async function runUpdate(options: RunUpdateOptions = {}): Promise<RunUpdateResult> {
  const projectRoot = await resolveTargetRootAsync(options.projectRoot);
  const state = await detectProjectState(projectRoot);
  const { installMode: effectiveMode, packageManager: effectivePm } = resolveEffectiveMode(
    state,
    options.method
  );

  let check: UpdateCheckResult;
  const explicitTargetRaw = options.targetVersion?.trim();
  const hasExplicitTarget = Boolean(explicitTargetRaw);

  if (explicitTargetRaw) {
    const normalizedTarget = normalizeSemver(explicitTargetRaw);
    const repo = options.repo?.trim() || state.lock?.upstream.repo || DEFAULT_GITHUB_REPO;
    if (!normalizedTarget) {
      const structuredError: UpdateErrorDetails = {
        title: `非法的目标版本号 '${explicitTargetRaw}'`,
        detail: "版本号必须符合 SemVer 格式（例如 1.4.2 或 v1.4.2）。",
        retry: "请修正 --target 参数后重新运行更新。"
      };
      const badCheck: UpdateCheckResult = {
        ok: false,
        projectRoot,
        installMode: effectiveMode,
        repo,
        currentVersion: state.currentVersion,
        hasUpdate: false,
        upgradeKind: "none",
        fromCache: false,
        hasLockFile: state.lock !== undefined,
        error: structuredError.detail
      };
      return {
        ok: false,
        updated: false,
        installMode: effectiveMode,
        check: badCheck,
        structuredError,
        message: `${structuredError.title}: ${structuredError.detail}`,
        warnings: []
      };
    }
    const tag = explicitTargetRaw.startsWith("v") ? explicitTargetRaw : `v${normalizedTarget}`;
    const decisionPreview = decideUpdateAction({
      currentVersion: state.currentVersion,
      targetVersion: normalizedTarget,
      policy: "auto",
      allowMajor: true,
      explicitTarget: true
    });
    check = {
      ok: true,
      projectRoot,
      installMode: effectiveMode,
      repo,
      currentVersion: state.currentVersion,
      latestVersion: normalizedTarget,
      targetTag: tag,
      releaseUrl: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
      hasUpdate: decisionPreview.action !== "none",
      upgradeKind: decisionPreview.upgradeKind,
      fromCache: false,
      hasLockFile: state.lock !== undefined
    };
  } else {
    check = await checkForUpdates({
      ...options,
      projectRoot,
      forceCheck: options.forceCheck !== false
    });
  }

  if (!check.ok || !check.latestVersion || !check.targetTag) {
    return {
      ok: false,
      updated: false,
      installMode: effectiveMode,
      check,
      message: `检查更新失败: ${check.error ?? "未能获取最新版本"}`,
      warnings: []
    };
  }

  const decision = decideUpdateAction({
    currentVersion: check.currentVersion,
    targetVersion: check.latestVersion,
    policy: "auto",
    allowMajor: options.allowMajor,
    explicitTarget: hasExplicitTarget
  });

  if (decision.action === "none") {
    return {
      ok: true,
      updated: false,
      installMode: effectiveMode,
      check,
      message: `当前已是目标版本 v${check.currentVersion} (${check.repo})`,
      warnings: []
    };
  }

  if (decision.action === "blocked-major") {
    return {
      ok: true,
      updated: false,
      installMode: effectiveMode,
      check,
      message: `发现跨主版本更新 v${check.currentVersion} → v${check.latestVersion} (${check.targetTag})，可能包含不兼容变更；如需升级请显式传入 --allow-major`,
      warnings: ["跨主版本升级已默认阻止，以防破坏业务代码"]
    };
  }

  const executeBody = async (): Promise<RunUpdateResult> => {
    const warnings: string[] = [];

    if (effectiveMode === "npm") {
      if (options.executePackageManager) {
        const pmRes = await applyPackageManagerUpdate({
          projectRoot,
          fromVersion: check.currentVersion,
          toVersion: check.latestVersion!,
          packageManager: effectivePm,
          managedOwner: state.managedOwner,
          dryRun: options.dryRun,
          timeoutMs: options.timeoutMs,
          runner: options.packageManagerRunner
        });
        return {
          ok: pmRes.applied || Boolean(options.dryRun),
          updated: pmRes.applied && !options.dryRun,
          installMode: "npm",
          check,
          packageManagerResult: pmRes,
          npmCommand: pmRes.command,
          ...(pmRes.structuredError ? { structuredError: pmRes.structuredError } : {}),
          message: pmRes.message,
          warnings
        };
      }
      const npmCommand = buildNpmUpgradeCommand(
        projectRoot,
        check.latestVersion!,
        effectivePm,
        state.managedOwner
      );
      const ownerPrefix = state.managedOwner
        ? `检测到 LinCode 由 ${state.managedOwner.name} 托管安装`
        : `检测到 LinCode 以 ${effectivePm} 依赖包方式安装`;
      return {
        ok: true,
        updated: false,
        installMode: "npm",
        check,
        npmCommand,
        message: `${ownerPrefix}（v${check.currentVersion} → v${check.latestVersion}），请运行: ${npmCommand}`,
        warnings
      };
    }

    if (effectiveMode === "git") {
      const gitResult = applyGitUpdate({
        projectRoot,
        fromVersion: check.currentVersion,
        toVersion: check.latestVersion!,
        targetTag: check.targetTag!,
        channel: options.channel,
        dryRun: options.dryRun,
        timeoutMs: options.timeoutMs,
        gitRunner: options.gitRunner
      });
      return {
        ok: gitResult.applied || Boolean(options.dryRun),
        updated: gitResult.applied,
        installMode: "git",
        check,
        gitResult,
        ...(gitResult.structuredError ? { structuredError: gitResult.structuredError } : {}),
        message: gitResult.message,
        warnings
      };
    }

    // full 或 subset 模式：拉取目标版本框架清单并执行按需差量同步
    const mirrorBaseUrl = options.mirrorBaseUrl ?? state.lock?.upstream.mirrorBaseUrl;
    const manifest = await fetchRemoteManifest({
      repo: check.repo,
      tag: check.targetTag!,
      mirrorBaseUrl,
      token: options.token,
      timeoutMs: options.timeoutMs ?? 10000,
      fetchImpl: options.fetchImpl
    });

    if (!satisfiesMinVersion(process.versions.node, manifest.minNodeVersion)) {
      const structuredError: UpdateErrorDetails = {
        title: `Node.js 版本不满足目标要求`,
        detail: `目标版本 v${manifest.version} 要求 Node.js >= ${manifest.minNodeVersion}，当前为 v${process.versions.node}。`,
        retry: `请升级本地 Node.js 至 >= ${manifest.minNodeVersion} 后重新执行更新。`
      };
      return {
        ok: false,
        updated: false,
        installMode: effectiveMode,
        check,
        structuredError,
        message: `${structuredError.detail}，已中止更新`,
        warnings
      };
    }

    let lock = state.lock;
    if (!lock) {
      if (options.autoInitSubset === false) {
        return {
          ok: false,
          updated: false,
          installMode: effectiveMode,
          check,
          message:
            "当前项目尚未初始化 `.lincode/framework-lock.json`；请先运行 `lincode --init-framework-lock`（或 `/update init`）识别已包含的框架子集",
          warnings
        };
      }
      const initRes = await buildInitialFrameworkLock({
        projectRoot,
        manifest,
        installMode: effectiveMode === "full" ? "full" : "subset",
        currentVersion: check.currentVersion,
        repo: check.repo,
        channel: options.channel,
        mirrorBaseUrl
      });
      if (initRes.lock.modules.length === 0) {
        return {
          ok: false,
          updated: false,
          installMode: effectiveMode,
          check,
          message: "未在当前目录探测到任何 LinCode 框架文件，已中止更新",
          warnings
        };
      }
      lock = initRes.lock;
      warnings.push(
        `自动探测到本项目包含 ${lock.modules.length} 个框架模块 (${lock.modules.join(", ")})，已跳过未使用的 ${initRes.discovery.skippedFrameworkFiles} 个 LinCode 文件`
      );
    }

    const plan = await planManifestUpdate({
      projectRoot,
      lock,
      manifest,
      targetTag: check.targetTag!
    });

    const manifestResult = await applyManifestPlan({
      projectRoot,
      lock,
      plan,
      conflictStrategy: options.conflictStrategy,
      dryRun: options.dryRun,
      verifyTypecheck: options.verifyTypecheck,
      autoRollbackOnVerifyFailure: options.autoRollbackOnVerifyFailure,
      token: options.token,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl
    });

    warnings.push(...manifestResult.warnings);

    const summaryMsg = options.dryRun
      ? `[预览] 将把 ${effectiveMode === "subset" ? "LinCode 框架子集" : "LinCode"} 从 v${plan.fromVersion} 更新至 v${plan.toVersion}：新增 ${plan.summary.add}、更新 ${plan.summary.update}、删除 ${plan.summary.delete}、冲突 ${plan.summary.conflict}（跳过未订阅的 ${plan.summary.skippedOutsideScope} 个文件）`
      : manifestResult.rolledBack
        ? `更新至 v${plan.toVersion} 后校验未通过，已自动回滚到 v${plan.fromVersion}`
        : `已完成更新 v${plan.fromVersion} → v${plan.toVersion}（实际下载 ${manifestResult.downloadedFileCount} 个文件，共 ${manifestResult.downloadedBytes} 字节；跳过范围外 ${plan.summary.skippedOutsideScope} 个文件）`;

    return {
      ok: manifestResult.applied || Boolean(options.dryRun),
      updated: manifestResult.applied && !options.dryRun,
      installMode: effectiveMode,
      check,
      plan,
      manifestResult,
      message: summaryMsg,
      warnings
    };
  };

  if (options.dryRun) {
    return executeBody();
  }

  try {
    return await withUpdateLock(
      projectRoot,
      `update:${effectiveMode}:${check.latestVersion}`,
      executeBody,
      options.lockOptions
    );
  } catch (err: unknown) {
    if (err instanceof UpdateError) {
      return {
        ok: false,
        updated: false,
        installMode: effectiveMode,
        check,
        structuredError: {
          title: err.title,
          detail: err.detail,
          command: err.command,
          retry: err.retry
        },
        message: `${err.title}: ${err.detail}`,
        warnings: []
      };
    }
    throw err;
  }
}

/** 获取当前项目框架子集状态、本地修改文件与可回滚快照列表 */
export async function getUpdateStatus(projectRoot?: string): Promise<UpdateStatusSummary> {
  const absRoot = await resolveTargetRootAsync(projectRoot);
  const state = await detectProjectState(absRoot);
  const backups = await listUpdateBackups(absRoot);

  const locallyModifiedFiles: string[] = [];
  const missingManagedFiles: string[] = [];

  if (state.lock) {
    for (const [upstreamPath, rec] of Object.entries(state.lock.managedFiles)) {
      const localRel = mapUpstreamToLocalPath(upstreamPath, state.lock.rootMapping);
      const localAbs = resolve(absRoot, localRel);
      if (!existsSync(localAbs)) {
        missingManagedFiles.push(localRel);
        continue;
      }
      const localSha = computeSha256(await readFile(localAbs));
      if (localSha !== rec.sha256) {
        locallyModifiedFiles.push(localRel);
      }
    }
  }

  return {
    projectRoot: absRoot,
    installMode: state.installMode,
    packageManager: state.packageManager,
    ...(state.managedOwner ? { managedOwner: state.managedOwner } : {}),
    currentVersion: state.currentVersion,
    hasLockFile: state.lock !== undefined,
    repo: state.lock?.upstream.repo ?? DEFAULT_GITHUB_REPO,
    modules: state.lock?.modules ?? [],
    managedFileCount: state.lock ? Object.keys(state.lock.managedFiles).length : 0,
    locallyModifiedFiles: locallyModifiedFiles.sort(),
    missingManagedFiles: missingManagedFiles.sort(),
    backups
  };
}

export async function rollbackUpdate(
  projectRoot?: string,
  backupId?: string,
  lockOptions?: UpdateLockOptions
): Promise<RollbackResult> {
  const absRoot = await resolveTargetRootAsync(projectRoot);
  return withUpdateLock(
    absRoot,
    `rollback:${backupId ?? "latest"}`,
    () => rollbackLastUpdate(absRoot, backupId),
    lockOptions
  );
}

function defaultRelaunch(prevVersion: string, newVersion: string): number {
  const child = spawnSync(process.execPath, process.argv.slice(1), {
    cwd: process.cwd(),
    stdio: "inherit",
    env: {
      ...process.env,
      [LINCODE_UPDATED_FROM_ENV]: `${prevVersion}->${newVersion}`
    }
  });
  return child.status ?? 0;
}

/**
 * 启动期自动探测与更新钩子（供 `bootstrap.ts` 调用，默认 `mode: "auto"`）。
 * - 遇到 CI / 无头 `--print` / `--no-update-check` / 已重启进程时自动跳过；
 * - 网络异常或超时静默降级，绝不阻塞正常启动；
 * - 更新成功后可选原地重拉进程以立即生效。
 */
export async function runStartupAutoUpdate(
  options: StartupAutoUpdateOptions = {}
): Promise<StartupAutoUpdateOutcome> {
  const mode: UpdateAutoMode = options.mode ?? "auto";
  const log = options.log ?? ((line: string) => console.error(line));

  if (
    options.enabled === false ||
    mode === "off" ||
    options.disableUpdateCheck ||
    options.headless ||
    process.env["LINCODE_NO_UPDATE_CHECK"] === "1" ||
    process.env["CI"] === "true" ||
    process.env[LINCODE_UPDATED_FROM_ENV]
  ) {
    return { action: "skipped", relaunched: false };
  }

  const check = await checkForUpdates({
    projectRoot: options.projectRoot,
    repo: options.repo,
    channel: options.channel,
    mirrorBaseUrl: options.mirrorBaseUrl,
    token: options.token,
    timeoutMs: options.timeoutMs ?? 2500,
    checkIntervalMinutes: options.checkIntervalMinutes ?? 0,
    fetchImpl: options.fetchImpl
  });

  if (!check.ok) {
    return {
      action: "error",
      relaunched: false,
      message: check.error
    };
  }

  if (!check.latestVersion) {
    return { action: "up-to-date", relaunched: false };
  }

  const decision = decideUpdateAction({
    currentVersion: check.currentVersion,
    targetVersion: check.latestVersion,
    policy: mode,
    allowMajor: options.allowMajor
  });

  if (decision.action === "none") {
    return { action: "up-to-date", relaunched: false };
  }

  if (decision.action === "notify" || decision.action === "blocked-major") {
    const notice =
      decision.action === "blocked-major"
        ? `[update] 发现跨主版本更新 v${check.latestVersion}（当前 v${check.currentVersion}），请确认兼容性后运行 lincode --update --allow-major`
        : `[update] 发现新版本 v${check.latestVersion}（当前 v${check.currentVersion}），运行 lincode --update 或 /update apply 升级`;
    log(notice);
    return { action: "notified", relaunched: false, message: notice };
  }

  // auto 模式：执行自动升级（跨主版本与本地冲突均受保护）
  log(`[update] 检测到新版本 v${check.currentVersion} → v${check.latestVersion}，正在自动更新...`);
  const updateRes = await runUpdate({
    ...options,
    projectRoot: check.projectRoot,
    forceCheck: false,
    conflictStrategy: options.conflictStrategy ?? "write-upstream-sidecar"
  });

  log(`[update] ${updateRes.message}`);
  for (const warn of updateRes.warnings) {
    log(`[update] 注意: ${warn}`);
  }

  if (!updateRes.updated) {
    return {
      action: "notified",
      relaunched: false,
      result: updateRes,
      message: updateRes.message
    };
  }

  if (options.relaunchOnUpdate !== false) {
    log(`[update] 正在启动新版本 v${check.latestVersion}...`);
    const relaunch = options.relaunchImpl ?? defaultRelaunch;
    const exitCode = relaunch(check.currentVersion, check.latestVersion);
    return {
      action: "updated",
      relaunched: true,
      relaunchExitCode: exitCode,
      result: updateRes,
      message: updateRes.message
    };
  }

  return {
    action: "updated",
    relaunched: false,
    result: updateRes,
    message: updateRes.message
  };
}

/** 将版本探测结果格式化为可读文本行（供 CLI / TUI 弹窗复用） */
export function formatUpdateCheckLines(res: UpdateCheckResult): string[] {
  const lines = [
    `更新源: https://github.com/${res.repo}`,
    `目标目录: ${res.projectRoot}`,
    `安装形态: ${res.installMode}${res.hasLockFile ? " (已配置 framework-lock.json)" : ""}`,
    `当前版本: v${res.currentVersion}`
  ];
  if (!res.ok) {
    lines.push(`探测状态: 失败 (${res.error ?? "未知错误"})`);
    return lines;
  }
  lines.push(`最新版本: v${res.latestVersion ?? "unknown"} (${res.targetTag ?? "-"})`);
  if (res.hasUpdate) {
    lines.push(`升级级别: ${res.upgradeKind} · 发现可用更新`);
    if (res.releaseUrl) {
      lines.push(`发布说明: ${res.releaseUrl}`);
    }
    lines.push("提示: 运行 `lincode --update` 或 `/update apply` 执行更新。");
  } else {
    lines.push("状态: 已是最新版本，无需更新。");
  }
  return lines;
}

/** 将更新执行结果格式化为可读文本行 */
export function formatUpdateResultLines(res: RunUpdateResult): string[] {
  const lines = [res.message];
  if (res.plan) {
    const s = res.plan.summary;
    lines.push(
      `模块范围 (${res.plan.resolvedModules.length}): ${res.plan.resolvedModules.join(", ")}`
    );
    lines.push(
      `文件变更: +${s.add} 新增 · ~${s.update} 更新 · -${s.delete} 删除 · !${s.conflict} 冲突 · =${s.unchanged} 未变更 (已跳过无关文件 ${s.skippedOutsideScope} 个)`
    );
  }
  if (res.manifestResult?.sidecarFiles.length) {
    lines.push("冲突参照文件 (.lincode-upstream):");
    for (const f of res.manifestResult.sidecarFiles) {
      lines.push(`  - ${f}`);
    }
  }
  if (res.manifestResult?.backupId) {
    lines.push(`回滚快照: ${res.manifestResult.backupId}（可使用 --rollback-update 或 /update rollback 恢复）`);
  }
  if (res.npmCommand) {
    lines.push(`建议命令: ${res.npmCommand}`);
  }
  if (res.structuredError) {
    lines.push(...formatUpdateErrorLines(res.structuredError));
  }
  for (const w of res.warnings) {
    lines.push(`[提示] ${w}`);
  }
  return lines;
}

/** 将框架状态摘要格式化为可读文本行 */
export function formatUpdateStatusLines(status: UpdateStatusSummary): string[] {
  const lines = [
    `目标目录: ${status.projectRoot}`,
    `安装形态: ${status.installMode}${status.installMode === "npm" ? ` (${status.packageManager})` : ""}`,
    ...(status.managedOwner
      ? [`托管工具: ${status.managedOwner.name}（建议通过 ${status.managedOwner.commandPrefix}lincode@<version> 升级）`]
      : []),
    `当前版本: v${status.currentVersion}`,
    `上游仓库: https://github.com/${status.repo}`,
    `锁文件: ${status.hasLockFile ? ".lincode/framework-lock.json" : "未初始化（可运行 /update init 自动探测子集）"}`
  ];
  if (status.modules.length > 0) {
    lines.push(`已订阅模块 (${status.modules.length}): ${status.modules.join(", ")}`);
    lines.push(`受管框架文件: ${status.managedFileCount} 个`);
  }
  if (status.locallyModifiedFiles.length > 0) {
    lines.push(`本地已自定义修改 (${status.locallyModifiedFiles.length}):`);
    for (const f of status.locallyModifiedFiles.slice(0, 15)) {
      lines.push(`  * ${f}`);
    }
  }
  if (status.missingManagedFiles.length > 0) {
    lines.push(`本地缺失受管文件 (${status.missingManagedFiles.length}):`);
    for (const f of status.missingManagedFiles.slice(0, 15)) {
      lines.push(`  ? ${f}`);
    }
  }
  lines.push(`可用回滚快照: ${status.backups.length} 个`);
  for (const b of status.backups.slice(0, 5)) {
    lines.push(`  - ${b.backupId} (v${b.fromVersion} → v${b.toVersion})`);
  }
  return lines;
}
