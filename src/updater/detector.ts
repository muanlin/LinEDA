/**
 * LinCode - 项目运行形态识别与下游框架子集自动嗅探器
 *
 * 职责：
 * 1. 自动识别当前项目是 LinCode Git 开发态、npm 包安装态、全量源码态，还是基于 LinCode 的部分框架衍生项目；
 * 2. 对尚未创建 `.lincode/framework-lock.json` 的存量衍生项目，依据上游清单自动探测本地包含的模块与路径映射；
 * 3. 负责 `.lincode/framework-lock.json` 的安全读写。
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { normalizeSemver } from "../core/shared/semver.ts";
import {
  computeSha256,
  DEFAULT_GITHUB_REPO,
  FRAMEWORK_LOCK_REL_PATH,
  MANIFEST_SCHEMA_VERSION,
  mapUpstreamToLocalPath,
  validateFrameworkLock,
  type FrameworkLockFile,
  type FrameworkManifest,
  type ManagedFileRecord
} from "./manifest.ts";

export type InstallMode = "git" | "npm" | "full" | "subset";

export type PackageManagerKind = "npm" | "pnpm" | "yarn" | "bun";

export interface ManagedInstallOwner {
  readonly name: "Volta" | "mise";
  readonly commandPrefix: string;
}

export interface DetectedProjectState {
  readonly projectRoot: string;
  readonly installMode: InstallMode;
  readonly currentVersion: string;
  readonly isLinCodeRepo: boolean;
  readonly hasGitDir: boolean;
  readonly inNodeModules: boolean;
  readonly packageManager: PackageManagerKind;
  readonly managedOwner?: ManagedInstallOwner | undefined;
  readonly lockFilePath: string;
  readonly lock?: FrameworkLockFile | undefined;
}

export interface SubsetDiscoveryResult {
  readonly rootMapping?: Readonly<Record<string, string>> | undefined;
  readonly detectedModules: readonly string[];
  readonly partialModules: readonly string[];
  readonly matchedFiles: Readonly<Record<string, ManagedFileRecord>>;
  readonly matchedFileCount: number;
  readonly totalFrameworkFiles: number;
  readonly skippedFrameworkFiles: number;
}

const CANDIDATE_SRC_MAPPINGS: readonly (Readonly<Record<string, string>> | undefined)[] = [
  undefined,
  { "src/": "vendor/lincode/" },
  { "src/": "vendor/lincode/src/" },
  { "src/": "packages/lincode/src/" },
  { "src/": "lib/lincode/" },
  { "src/": "lib/lincode/src/" },
  { "src/": "third_party/lincode/src/" }
];

export async function readFrameworkLock(projectRoot: string): Promise<FrameworkLockFile | undefined> {
  const lockPath = resolve(projectRoot, FRAMEWORK_LOCK_REL_PATH);
  if (!existsSync(lockPath)) {
    return undefined;
  }
  const rawText = await readFile(lockPath, "utf-8");
  return validateFrameworkLock(JSON.parse(rawText));
}

export async function writeFrameworkLock(
  projectRoot: string,
  lock: FrameworkLockFile
): Promise<string> {
  const validated = validateFrameworkLock(lock);
  const lockPath = resolve(projectRoot, FRAMEWORK_LOCK_REL_PATH);
  await mkdir(dirname(lockPath), { recursive: true });
  await writeFile(lockPath, `${JSON.stringify(validated, null, 2)}\n`, "utf-8");
  return lockPath;
}

/**
 * 探测安装路径是否由 Volta 或 mise 等版本管理器接管（参考 OpenCode `installedOwner` 设计）。
 * 这些工具会独立记录包版本，原地使用 npm 覆盖会导致版本元数据不同步。
 */
export function detectManagedInstallOwner(targetPath: string): ManagedInstallOwner | undefined {
  if (/[\\/]tools[\\/]image[\\/]packages[\\/]/i.test(targetPath)) {
    return { name: "Volta", commandPrefix: "volta install " };
  }
  if (/[\\/]installs[\\/]npm-[^\\/]+[\\/]/i.test(targetPath)) {
    return { name: "mise", commandPrefix: "mise use -g npm:" };
  }
  return undefined;
}

/**
 * 依据安装路径与工作区锁文件识别所属包管理器（npm / pnpm / yarn / bun）。
 */
export function detectPackageManager(projectRoot: string): PackageManagerKind {
  const normalized = projectRoot.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("/.pnpm/") || normalized.includes("/pnpm/")) {
    return "pnpm";
  }
  if (normalized.includes("/.bun/") || normalized.includes("/bun/install/")) {
    return "bun";
  }
  if (normalized.includes("/yarn/") || normalized.includes("/.yarn/")) {
    return "yarn";
  }
  const absRoot = resolve(projectRoot);
  if (existsSync(resolve(absRoot, "pnpm-lock.yaml"))) {
    return "pnpm";
  }
  if (existsSync(resolve(absRoot, "bun.lock")) || existsSync(resolve(absRoot, "bun.lockb"))) {
    return "bun";
  }
  if (existsSync(resolve(absRoot, "yarn.lock"))) {
    return "yarn";
  }
  return "npm";
}

/**
 * 探测当前项目的 LinCode 安装形态与当前版本号。
 */
export async function detectProjectState(projectRoot: string): Promise<DetectedProjectState> {
  const absRoot = resolve(projectRoot);
  const lockFilePath = resolve(absRoot, FRAMEWORK_LOCK_REL_PATH);
  const lock = await readFrameworkLock(absRoot);

  let pkgName: string | undefined;
  let pkgVersion: string | undefined;
  const pkgPath = resolve(absRoot, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(await readFile(pkgPath, "utf-8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (typeof parsed.name === "string") {
        pkgName = parsed.name.trim();
      }
      if (typeof parsed.version === "string") {
        pkgVersion = normalizeSemver(parsed.version);
      }
    } catch {
      // 忽略损坏的 package.json，继续基于锁文件判断
    }
  }

  const isLinCodeRepo = pkgName === "lincode";
  const hasGitDir = existsSync(resolve(absRoot, ".git"));
  const normalizedRoot = absRoot.replace(/\\/g, "/");
  const inNodeModules = normalizedRoot.includes("/node_modules/");
  const packageManager = detectPackageManager(absRoot);
  const managedOwner = inNodeModules ? detectManagedInstallOwner(absRoot) : undefined;

  let installMode: InstallMode;
  let currentVersion: string;

  if (lock?.installMode === "subset") {
    installMode = "subset";
    currentVersion = lock.version;
  } else if (isLinCodeRepo) {
    if (inNodeModules && !hasGitDir) {
      installMode = "npm";
    } else if (hasGitDir) {
      installMode = "git";
    } else {
      installMode = "full";
    }
    currentVersion = lock?.version ?? pkgVersion ?? "0.0.0";
  } else {
    installMode = "subset";
    currentVersion = lock?.version ?? "0.0.0";
  }

  return {
    projectRoot: absRoot,
    installMode,
    currentVersion,
    isLinCodeRepo,
    hasGitDir,
    inNodeModules,
    packageManager,
    ...(managedOwner ? { managedOwner } : {}),
    lockFilePath,
    lock
  };
}

/**
 * 自动嗅探存量衍生项目中实际包含的 LinCode 框架子集（支持标准 `src/` 及 `vendor/lincode/` 等映射）。
 */
export async function discoverSubsetModules(
  projectRoot: string,
  manifest: FrameworkManifest,
  explicitMapping?: Readonly<Record<string, string>>
): Promise<SubsetDiscoveryResult> {
  const absRoot = resolve(projectRoot);
  const candidates = explicitMapping ? [explicitMapping] : CANDIDATE_SRC_MAPPINGS;

  let bestMapping: Readonly<Record<string, string>> | undefined;
  let bestMatchedPaths: string[] = [];

  for (const mapping of candidates) {
    const matched: string[] = [];
    for (const upstreamPath of Object.keys(manifest.files)) {
      const localRel = mapUpstreamToLocalPath(upstreamPath, mapping);
      if (existsSync(resolve(absRoot, localRel))) {
        matched.push(upstreamPath);
      }
    }
    if (matched.length > bestMatchedPaths.length) {
      bestMatchedPaths = matched;
      bestMapping = mapping;
    }
  }

  const matchedSet = new Set(bestMatchedPaths);
  const matchedFiles: Record<string, ManagedFileRecord> = {};
  for (const upstreamPath of bestMatchedPaths) {
    const entry = manifest.files[upstreamPath]!;
    const localRel = mapUpstreamToLocalPath(upstreamPath, bestMapping);
    const buf = await readFile(resolve(absRoot, localRel));
    matchedFiles[upstreamPath] = {
      sha256: computeSha256(buf),
      module: entry.module
    };
  }

  const detectedModules: string[] = [];
  const partialModules: string[] = [];

  for (const [modId, modEntry] of Object.entries(manifest.modules)) {
    const totalInMod = modEntry.files.length;
    if (totalInMod === 0) continue;
    const hitCount = modEntry.files.filter((f) => matchedSet.has(f)).length;
    if (hitCount === 0) {
      continue;
    }
    // 组合根 app 仅在所有关键入口文件均存在时才自动纳入，避免误把衍生项目自有 bootstrap 覆盖
    if (modId === "app" && hitCount < totalInMod) {
      continue;
    }
    detectedModules.push(modId);
    if (hitCount < totalInMod) {
      partialModules.push(modId);
    }
  }

  const totalFrameworkFiles = Object.keys(manifest.files).length;
  return {
    ...(bestMapping ? { rootMapping: bestMapping } : {}),
    detectedModules: detectedModules.sort(),
    partialModules: partialModules.sort(),
    matchedFiles,
    matchedFileCount: bestMatchedPaths.length,
    totalFrameworkFiles,
    skippedFrameworkFiles: Math.max(0, totalFrameworkFiles - bestMatchedPaths.length)
  };
}

/**
 * 基于自动嗅探或显式模块列表构造初始 `.lincode/framework-lock.json`。
 */
export async function buildInitialFrameworkLock(options: {
  readonly projectRoot: string;
  readonly manifest: FrameworkManifest;
  readonly installMode: "full" | "subset";
  readonly currentVersion?: string | undefined;
  readonly repo?: string | undefined;
  readonly channel?: "stable" | "main" | undefined;
  readonly mirrorBaseUrl?: string | undefined;
  readonly explicitModules?: readonly string[] | undefined;
  readonly rootMapping?: Readonly<Record<string, string>> | undefined;
}): Promise<{ lock: FrameworkLockFile; discovery: SubsetDiscoveryResult }> {
  const discovery = await discoverSubsetModules(
    options.projectRoot,
    options.manifest,
    options.rootMapping
  );

  const modules =
    options.installMode === "full"
      ? Object.keys(options.manifest.modules).sort()
      : options.explicitModules && options.explicitModules.length > 0
        ? Array.from(new Set(options.explicitModules)).sort()
        : [...discovery.detectedModules];

  const version =
    options.currentVersion && normalizeSemver(options.currentVersion)
      ? normalizeSemver(options.currentVersion)!
      : options.manifest.version;

  const lock: FrameworkLockFile = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    upstream: {
      repo: options.repo?.trim() || options.manifest.repo || DEFAULT_GITHUB_REPO,
      ...(options.channel ? { channel: options.channel } : {}),
      ...(options.mirrorBaseUrl ? { mirrorBaseUrl: options.mirrorBaseUrl } : {})
    },
    installMode: options.installMode,
    version,
    ...(discovery.rootMapping ? { rootMapping: discovery.rootMapping } : {}),
    modules,
    managedFiles: discovery.matchedFiles,
    updatedAt: new Date().toISOString()
  };

  return { lock, discovery };
}
