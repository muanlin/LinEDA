/**
 * LinEDA - 独立 npm 包插件加载器与兼容预检
 *
 * 仅从本地已安装的 node_modules 解析插件包（绝不自动执行 npm install），
 * 并在执行插件代码前完成包名白名单、apiVersion 兼容性与 permissionTier 校验。
 */

import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import {
  PLUGIN_API_VERSION,
  isApiVersionCompatible,
  type PluginDefinition
} from "../contracts/plugin.ts";
import {
  PLUGIN_PERMISSION_TIER_RANK,
  type PluginPackageManifestMeta,
  type PluginPermissionTier
} from "../contracts/services.ts";
import { assertValidNpmPackageName } from "../core/shared/npm-name.ts";
import { isInsideRoot } from "../core/shared/path-guard.ts";
import { loadExternalPluginModule } from "./plugin-discovery.ts";

export { isApiVersionCompatible };

function parseManifestMeta(raw: unknown): PluginPackageManifestMeta | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const apiVersion =
    typeof r["apiVersion"] === "string" && r["apiVersion"].trim() !== ""
      ? r["apiVersion"].trim()
      : PLUGIN_API_VERSION;
  const tierRaw = r["permissionTier"];
  const permissionTier: PluginPermissionTier =
    typeof tierRaw === "string" && Object.hasOwn(PLUGIN_PERMISSION_TIER_RANK, tierRaw)
      ? (tierRaw as PluginPermissionTier)
      : "workspace-write";

  return {
    apiVersion,
    pluginId: typeof r["pluginId"] === "string" ? r["pluginId"] : undefined,
    entry: typeof r["entry"] === "string" ? r["entry"] : undefined,
    permissionTier,
    displayName: typeof r["displayName"] === "string" ? r["displayName"] : undefined,
    description: typeof r["description"] === "string" ? r["description"] : undefined,
    tags: Array.isArray(r["tags"])
      ? r["tags"].filter((t): t is string => typeof t === "string")
      : undefined
  };
}

export interface ResolvedNpmPluginPackage {
  packageName: string;
  packageVersion: string;
  pkgDir: string;
  entryAbsPath: string;
  permissionTier: PluginPermissionTier;
  manifestMeta?: PluginPackageManifestMeta | undefined;
}

export async function resolveNpmPluginPackage(options: {
  rootDir: string;
  packageName: string;
  subpath?: string | undefined;
  allowedPackages?: readonly string[] | undefined;
  maxPermissionTier?: PluginPermissionTier | undefined;
  overridePermissionTier?: PluginPermissionTier | undefined;
}): Promise<ResolvedNpmPluginPackage> {
  assertValidNpmPackageName(options.packageName);

  if (
    options.allowedPackages &&
    options.allowedPackages.length > 0 &&
    !options.allowedPackages.includes(options.packageName)
  ) {
    throw new Error(`npm 插件包 '${options.packageName}' 未在 registry.allowedPackages 白名单中`);
  }

  const req = createRequire(resolve(options.rootDir, "package.json"));
  let pkgJsonPath: string;
  try {
    pkgJsonPath = req.resolve(`${options.packageName}/package.json`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `无法解析本地 npm 插件包 '${options.packageName}'（请先手动安装，LinEDA 不会自动执行 npm install）: ${msg}`
    );
  }

  const pkgDir = dirname(pkgJsonPath);
  const pkgRaw = JSON.parse(await readFile(pkgJsonPath, "utf-8")) as Record<string, unknown>;
  const packageVersion = typeof pkgRaw["version"] === "string" ? pkgRaw["version"] : "0.0.0";
  const manifestMeta = parseManifestMeta(pkgRaw["lineda"]);

  if (manifestMeta && !isApiVersionCompatible(manifestMeta.apiVersion)) {
    throw new Error(
      `npm 插件包 '${options.packageName}' 声明的 apiVersion '${manifestMeta.apiVersion}' 与当前宿主 '${PLUGIN_API_VERSION}' 不兼容`
    );
  }

  const declaredTier: PluginPermissionTier = manifestMeta?.permissionTier ?? "workspace-write";
  const effectiveTier: PluginPermissionTier = options.overridePermissionTier ?? declaredTier;

  if (options.maxPermissionTier) {
    const maxRank = PLUGIN_PERMISSION_TIER_RANK[options.maxPermissionTier];
    const actualRank = PLUGIN_PERMISSION_TIER_RANK[effectiveTier];
    if (actualRank > maxRank) {
      throw new Error(
        `npm 插件包 '${options.packageName}' 权限等级 '${effectiveTier}' 超出上限 '${options.maxPermissionTier}'`
      );
    }
  }

  let entryAbsPath: string;
  if (options.subpath) {
    const cleanSub = options.subpath.replace(/^\.\//, "");
    entryAbsPath = req.resolve(`${options.packageName}/${cleanSub}`);
  } else if (manifestMeta?.entry) {
    entryAbsPath = resolve(pkgDir, manifestMeta.entry);
  } else {
    entryAbsPath = req.resolve(options.packageName);
  }

  if (!isInsideRoot(pkgDir, entryAbsPath)) {
    throw new Error(`npm 插件包 '${options.packageName}' 入口路径超出包目录边界`);
  }

  // 解析真实路径以拦截包内符号链接逃逸到包目录之外
  const realPkgDir = await realpath(pkgDir);
  const realEntryAbsPath = await realpath(entryAbsPath);
  if (!isInsideRoot(realPkgDir, realEntryAbsPath)) {
    throw new Error(`npm 插件包 '${options.packageName}' 入口符号链接超出包目录边界`);
  }

  return {
    packageName: options.packageName,
    packageVersion,
    pkgDir: realPkgDir,
    entryAbsPath: realEntryAbsPath,
    permissionTier: effectiveTier,
    manifestMeta
  };
}

export async function loadNpmPluginModule(options: {
  rootDir: string;
  packageName: string;
  fallbackId: string;
  subpath?: string | undefined;
  allowedPackages?: readonly string[] | undefined;
  maxPermissionTier?: PluginPermissionTier | undefined;
  overridePermissionTier?: PluginPermissionTier | undefined;
  bustCache?: boolean | undefined;
}): Promise<{
  definition: PluginDefinition<unknown>;
  packageVersion: string;
  entryAbsPath: string;
  permissionTier: PluginPermissionTier;
}> {
  const resolved = await resolveNpmPluginPackage(options);
  const definition = await loadExternalPluginModule(
    resolved.entryAbsPath,
    options.fallbackId,
    options.bustCache
  );

  if (!isApiVersionCompatible(definition.apiVersion)) {
    throw new Error(
      `npm 插件包 '${options.packageName}' 导出插件 '${definition.id}' 的 apiVersion '${definition.apiVersion}' 与宿主 '${PLUGIN_API_VERSION}' 不兼容`
    );
  }

  return {
    definition,
    packageVersion: resolved.packageVersion,
    entryAbsPath: resolved.entryAbsPath,
    permissionTier: resolved.permissionTier
  };
}
