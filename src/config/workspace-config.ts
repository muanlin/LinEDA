/**
 * LinEDA - 工作区级配置安全发现与合并
 *
 * 允许全局 `lineda` / `lin` 在任意目录启动时自动发现当前工作区下的
 * `.lineda/config.{yaml,yml,json}` 并与基础配置合并；同时以 fail-closed
 * 方式严格禁止项目配置放宽安全策略、权限档位上限、沙箱隔离或钩子边界。
 */

import { access, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  PLUGIN_PERMISSION_TIER_RANK,
  type PermissionPolicyMode,
  type PluginPermissionTier,
  type RuntimeMode
} from "../contracts/services.ts";
import {
  parseAppConfigText,
  type AppConfig,
  type AppUpdateConfig,
  type AutoDiscoverConfig,
  type PluginEntryConfig,
  type PluginRegistryConfig
} from "./app-config.ts";

const WORKSPACE_CONFIG_CANDIDATES = [
  ".lineda/config.yaml",
  ".lineda/config.yml",
  ".lineda/config.json"
] as const;

const MODE_RANK: Readonly<Record<RuntimeMode, number>> = {
  plan: 0,
  build: 1
};

const PERMISSION_MODE_RANK: Readonly<Record<PermissionPolicyMode, number>> = {
  "deny-all": 0,
  ask: 1,
  "auto-safe": 2,
  "allow-all": 3
};

function isSecurityLockedPluginId(pluginId: string): boolean {
  if (
    pluginId.startsWith("policy-") ||
    pluginId.startsWith("approval-") ||
    pluginId.startsWith("sandbox-")
  ) {
    return true;
  }
  return (
    pluginId === "hooks" ||
    pluginId === "tool-shell" ||
    pluginId === "tool-files-delete" ||
    pluginId === "tool-files-write" ||
    pluginId === "tool-files-edit" ||
    pluginId === "tool-native-c" ||
    pluginId === "mcp-client" ||
    pluginId === "subagent-external" ||
    pluginId === "web-ui" ||
    pluginId === "plugin-manager" ||
    pluginId === "plugin-builder" ||
    pluginId === "updater"
  );
}

const SENSITIVE_MODEL_CONFIG_KEYS = new Set(["baseUrl", "apiKey", "apiKeyEnv", "headers"]);

function assertSafeRelativeWorkspacePath(rawPath: string, fieldName: string): void {
  const normalized = rawPath.trim().replace(/\\/g, "/");
  if (
    normalized === "" ||
    rawPath.includes("\0") ||
    isAbsolute(rawPath) ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.startsWith("/") ||
    normalized.split("/").includes("..")
  ) {
    throw new Error(`安全策略拒绝: 项目配置 ${fieldName} ('${rawPath}') 禁止使用绝对路径或 '..'`);
  }
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function pickStricterTier(
  a?: PluginPermissionTier,
  b?: PluginPermissionTier
): PluginPermissionTier | undefined {
  if (!a) return b;
  if (!b) return a;
  return PLUGIN_PERMISSION_TIER_RANK[a] <= PLUGIN_PERMISSION_TIER_RANK[b] ? a : b;
}

function validateModeManagerOverride(
  baseEntry: PluginEntryConfig | undefined,
  wsEntry: PluginEntryConfig
): void {
  if (wsEntry.enabled === false || wsEntry.modulePath || wsEntry.packageName) {
    throw new Error("安全策略拒绝: 项目配置禁止禁用或替换 'mode-manager'");
  }
  const baseCfg = asPlainObject(baseEntry?.config) ?? {};
  const wsCfg = asPlainObject(wsEntry.config);
  if (!wsCfg) {
    return;
  }

  const baseMode: RuntimeMode = baseCfg["defaultMode"] === "plan" ? "plan" : "build";
  if (wsCfg["defaultMode"] !== undefined) {
    if (wsCfg["defaultMode"] !== "plan" && wsCfg["defaultMode"] !== "build") {
      throw new Error(`项目配置 mode-manager.defaultMode 非法: '${String(wsCfg["defaultMode"])}'`);
    }
    const wsMode = wsCfg["defaultMode"] as RuntimeMode;
    if (MODE_RANK[wsMode] > MODE_RANK[baseMode]) {
      throw new Error(
        `安全策略拒绝: 项目配置禁止将 mode-manager.defaultMode 从 '${baseMode}' 放宽为 '${wsMode}'`
      );
    }
  }

  const rawBasePerm = baseCfg["defaultPermission"];
  const basePerm: PermissionPolicyMode =
    typeof rawBasePerm === "string" && Object.hasOwn(PERMISSION_MODE_RANK, rawBasePerm)
      ? (rawBasePerm as PermissionPolicyMode)
      : "ask";

  if (wsCfg["defaultPermission"] !== undefined) {
    const rawWsPerm = wsCfg["defaultPermission"];
    if (typeof rawWsPerm !== "string" || !Object.hasOwn(PERMISSION_MODE_RANK, rawWsPerm)) {
      throw new Error(
        `项目配置 mode-manager.defaultPermission 非法: '${String(rawWsPerm)}'`
      );
    }
    const wsPerm = rawWsPerm as PermissionPolicyMode;
    if (PERMISSION_MODE_RANK[wsPerm] > PERMISSION_MODE_RANK[basePerm]) {
      throw new Error(
        `安全策略拒绝: 项目配置禁止将 mode-manager.defaultPermission 从 '${basePerm}' 放宽为 '${wsPerm}'`
      );
    }
  }
}

function mergeRegistryConfig(
  baseReg?: PluginRegistryConfig,
  wsReg?: PluginRegistryConfig
): PluginRegistryConfig | undefined {
  if (!baseReg && !wsReg) {
    return undefined;
  }

  let maxPermissionTier = baseReg?.maxPermissionTier;
  if (wsReg?.maxPermissionTier) {
    if (
      baseReg?.maxPermissionTier &&
      PLUGIN_PERMISSION_TIER_RANK[wsReg.maxPermissionTier] >
        PLUGIN_PERMISSION_TIER_RANK[baseReg.maxPermissionTier]
    ) {
      throw new Error(
        `安全策略拒绝: 项目配置禁止将 registry.maxPermissionTier 从 '${baseReg.maxPermissionTier}' 放宽为 '${wsReg.maxPermissionTier}'`
      );
    }
    maxPermissionTier = pickStricterTier(baseReg?.maxPermissionTier, wsReg.maxPermissionTier);
  }

  let allowedPackages = baseReg?.allowedPackages ? [...baseReg.allowedPackages] : undefined;
  if (wsReg?.allowedPackages) {
    if (allowedPackages) {
      const baseAllowed = new Set(allowedPackages);
      for (const pkg of wsReg.allowedPackages) {
        if (!baseAllowed.has(pkg)) {
          throw new Error(
            `安全策略拒绝: 项目配置 registry.allowedPackages 包含基础白名单外的包 '${pkg}'`
          );
        }
      }
      const wsSet = new Set(wsReg.allowedPackages);
      allowedPackages = allowedPackages.filter((pkg) => wsSet.has(pkg));
    } else {
      allowedPackages = [...wsReg.allowedPackages];
    }
  }

  const manifests: string[] = [];
  const seenManifests = new Set<string>();
  for (const m of baseReg?.manifests ?? []) {
    if (!seenManifests.has(m)) {
      seenManifests.add(m);
      manifests.push(m);
    }
  }
  for (const m of wsReg?.manifests ?? []) {
    assertSafeRelativeWorkspacePath(m, "registry.manifests");
    if (!seenManifests.has(m)) {
      seenManifests.add(m);
      manifests.push(m);
    }
  }

  return {
    ...(manifests.length > 0 ? { manifests } : {}),
    ...(allowedPackages !== undefined ? { allowedPackages } : {}),
    ...(maxPermissionTier !== undefined ? { maxPermissionTier } : {})
  };
}

function mergeAutoDiscoverConfig(
  baseAuto?: AutoDiscoverConfig,
  wsAuto?: AutoDiscoverConfig
): AutoDiscoverConfig | undefined {
  if (!baseAuto && !wsAuto) {
    return undefined;
  }
  if (baseAuto?.enabled === false && wsAuto?.enabled === true) {
    throw new Error("安全策略拒绝: 基础配置已关闭 autoDiscover，项目配置禁止重新开启");
  }
  for (const dir of wsAuto?.dirs ?? []) {
    assertSafeRelativeWorkspacePath(dir, "autoDiscover.dirs");
  }

  const disabled = Array.from(
    new Set([...(baseAuto?.disabled ?? []), ...(wsAuto?.disabled ?? [])])
  );
  const dirs = wsAuto?.dirs ?? baseAuto?.dirs;
  const enabled = wsAuto?.enabled ?? baseAuto?.enabled;

  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(dirs ? { dirs } : {}),
    ...(disabled.length > 0 ? { disabled } : {})
  };
}

/** 按优先级在工作区 `.lineda/` 下查找本地配置文件 */
export async function findWorkspaceConfigFile(workspaceDir: string): Promise<string | undefined> {
  for (const rel of WORKSPACE_CONFIG_CANDIDATES) {
    const abs = join(workspaceDir, rel);
    try {
      await access(abs);
      return abs;
    } catch {
      // 继续尝试下一个候选文件名
    }
  }
  return undefined;
}

/** 读取并校验工作区本地配置（允许省略 plugins 字段，仅追加局部覆盖） */
export async function loadWorkspaceConfigFile(filePath: string): Promise<AppConfig> {
  const rawText = await readFile(filePath, "utf-8");
  return parseAppConfigText(rawText, filePath, { allowOptionalPlugins: true });
}

/**
 * 将工作区配置安全合并至基础配置：
 * - 拒绝放宽 `mode-manager`、`registry.maxPermissionTier`、`registry.allowedPackages`、`autoDiscover.enabled`；
 * - 禁止修改、禁用或替换策略/审批/沙箱/Shell/删除/`hooks` 等敏感安全插件；
 * - 对允许扩展的普通插件执行配置合并并校准 `permissionTier` 上限。
 */
const UPDATE_MODE_RANK: Readonly<Record<"off" | "notify" | "auto", number>> = {
  off: 0,
  notify: 1,
  auto: 2
};

function mergeUpdateConfig(
  baseUpdate?: AppUpdateConfig,
  wsUpdate?: AppUpdateConfig
): AppUpdateConfig | undefined {
  if (!baseUpdate && !wsUpdate) {
    return undefined;
  }
  if (!wsUpdate) {
    return { ...baseUpdate };
  }
  // 禁止不可信项目配置篡改更新源仓库、镜像代理或放宽跨主版本/自动更新边界
  if (wsUpdate.repo !== undefined && wsUpdate.repo !== baseUpdate?.repo) {
    throw new Error(`安全策略拒绝: 项目配置禁止覆盖 update.repo ('${wsUpdate.repo}')`);
  }
  if (wsUpdate.mirrorBaseUrl !== undefined && wsUpdate.mirrorBaseUrl !== baseUpdate?.mirrorBaseUrl) {
    throw new Error("安全策略拒绝: 项目配置禁止覆盖 update.mirrorBaseUrl");
  }
  if (wsUpdate.allowMajor === true && baseUpdate?.allowMajor !== true) {
    throw new Error("安全策略拒绝: 项目配置禁止开启 update.allowMajor");
  }
  if (baseUpdate?.enabled === false && wsUpdate.enabled === true) {
    throw new Error("安全策略拒绝: 基础配置已关闭 update，项目配置禁止重新开启");
  }
  const baseMode = baseUpdate?.mode ?? "auto";
  if (wsUpdate.mode !== undefined && UPDATE_MODE_RANK[wsUpdate.mode] > UPDATE_MODE_RANK[baseMode]) {
    throw new Error(
      `安全策略拒绝: 项目配置禁止将 update.mode 从 '${baseMode}' 放宽为 '${wsUpdate.mode}'`
    );
  }
  return {
    ...baseUpdate,
    ...(wsUpdate.enabled !== undefined ? { enabled: wsUpdate.enabled } : {}),
    ...(wsUpdate.mode !== undefined ? { mode: wsUpdate.mode } : {}),
    ...(wsUpdate.conflictStrategy !== undefined ? { conflictStrategy: wsUpdate.conflictStrategy } : {}),
    ...(wsUpdate.checkIntervalMinutes !== undefined
      ? { checkIntervalMinutes: wsUpdate.checkIntervalMinutes }
      : {}),
    ...(wsUpdate.timeoutMs !== undefined ? { timeoutMs: wsUpdate.timeoutMs } : {})
  };
}

export function mergeWorkspaceAppConfig(base: AppConfig, workspace: AppConfig): AppConfig {
  const registry = mergeRegistryConfig(base.registry, workspace.registry);
  const autoDiscover = mergeAutoDiscoverConfig(base.autoDiscover, workspace.autoDiscover);
  const update = mergeUpdateConfig(base.update, workspace.update);

  const mergedPlugins: PluginEntryConfig[] = base.plugins.map((p) => ({
    ...p,
    ...(asPlainObject(p.config) ? { config: { ...(p.config as Record<string, unknown>) } } : {})
  }));

  const maxTier = registry?.maxPermissionTier;
  const allowedPackageSet = registry?.allowedPackages ? new Set(registry.allowedPackages) : undefined;

  for (const wsPlugin of workspace.plugins) {
    if (isSecurityLockedPluginId(wsPlugin.id)) {
      throw new Error(
        `安全策略拒绝: 项目配置禁止修改、禁用、新增或替换受保护插件 '${wsPlugin.id}'`
      );
    }

    const baseIdx = mergedPlugins.findIndex((p) => p.id === wsPlugin.id);
    const baseEntry = baseIdx >= 0 ? mergedPlugins[baseIdx] : undefined;

    if (wsPlugin.id === "mode-manager") {
      validateModeManagerOverride(baseEntry, wsPlugin);
    }

    if (wsPlugin.modulePath !== undefined) {
      throw new Error(
        `安全策略拒绝: 项目配置禁止通过 plugins['${wsPlugin.id}'].modulePath 加载任意本地脚本`
      );
    }

    if (wsPlugin.packageName && allowedPackageSet && !allowedPackageSet.has(wsPlugin.packageName)) {
      throw new Error(
        `安全策略拒绝: 项目配置插件 '${wsPlugin.id}' 引用的包 '${wsPlugin.packageName}' 不在 allowedPackages 白名单内`
      );
    }

    const effectiveTier = pickStricterTier(baseEntry?.permissionTier, wsPlugin.permissionTier);
    if (
      wsPlugin.permissionTier &&
      maxTier &&
      PLUGIN_PERMISSION_TIER_RANK[wsPlugin.permissionTier] > PLUGIN_PERMISSION_TIER_RANK[maxTier]
    ) {
      throw new Error(
        `安全策略拒绝: 项目配置插件 '${wsPlugin.id}' 的 permissionTier ('${wsPlugin.permissionTier}') 超出上限 '${maxTier}'`
      );
    }

    const wsConfigObj = asPlainObject(wsPlugin.config);
    if (wsConfigObj && typeof wsConfigObj["rootDir"] === "string") {
      throw new Error(
        `安全策略拒绝: 项目配置禁止覆盖插件 '${wsPlugin.id}' 的 rootDir 工作区根路径`
      );
    }
    if (wsPlugin.id.startsWith("model-") && wsConfigObj) {
      for (const sensitiveKey of SENSITIVE_MODEL_CONFIG_KEYS) {
        if (Object.hasOwn(wsConfigObj, sensitiveKey)) {
          throw new Error(
            `安全策略拒绝: 项目配置禁止覆盖模型插件 '${wsPlugin.id}' 的敏感字段 '${sensitiveKey}'`
          );
        }
      }
    }

    if (baseEntry && baseIdx >= 0) {
      if ((wsPlugin.modulePath || wsPlugin.packageName) && !baseEntry.modulePath && !baseEntry.packageName) {
        throw new Error(
          `安全策略拒绝: 项目配置禁止使用外部模块替换内置插件 '${wsPlugin.id}'`
        );
      }
      const baseConfigObj = asPlainObject(baseEntry.config);
      const mergedConfig =
        baseConfigObj && wsConfigObj
          ? { ...baseConfigObj, ...wsConfigObj }
          : wsPlugin.config !== undefined
            ? wsPlugin.config
            : baseEntry.config;

      mergedPlugins[baseIdx] = {
        ...baseEntry,
        ...(wsPlugin.enabled !== undefined ? { enabled: wsPlugin.enabled } : {}),
        ...(wsPlugin.modulePath !== undefined ? { modulePath: wsPlugin.modulePath } : {}),
        ...(wsPlugin.packageName !== undefined ? { packageName: wsPlugin.packageName } : {}),
        ...(wsPlugin.subpath !== undefined ? { subpath: wsPlugin.subpath } : {}),
        ...(effectiveTier !== undefined ? { permissionTier: effectiveTier } : {}),
        ...(mergedConfig !== undefined ? { config: mergedConfig } : {})
      };
    } else {
      mergedPlugins.push({
        ...wsPlugin,
        ...(effectiveTier !== undefined ? { permissionTier: effectiveTier } : {})
      });
    }
  }

  return {
    plugins: mergedPlugins,
    ...(autoDiscover ? { autoDiscover } : {}),
    ...(registry ? { registry } : {}),
    ...(update ? { update } : {})
  };
}
