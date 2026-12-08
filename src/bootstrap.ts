/**
 * LinEDA - 组合根与启动入口 (Bootstrap)
 *
 * 读取显式插件清单配置（JSON / YAML），结合 `.lineda/plugins/*.ts` 自动发现
 * 与开关持久化状态，通过 PluginRuntime 拓扑装配并启动整个系统。
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadAppConfigFile,
  parseAppConfigText,
  validateAppConfig,
  type AppConfig,
  type AutoDiscoverConfig,
  type PluginEntryConfig
} from "./config/app-config.ts";
import {
  findWorkspaceConfigFile,
  loadWorkspaceConfigFile,
  mergeWorkspaceAppConfig
} from "./config/workspace-config.ts";
import {
  applyCliConfigOverrides,
  formatCliHelpText,
  parseBootstrapCliArgs
} from "./config/cli-args.ts";
import { resolveHeadlessPrompt, runHeadlessPrintTurn } from "./cli/headless.ts";
import { createPathAttachments } from "./context/attachments.ts";
import { formatDoctorReportLines, runDoctorDiagnostics } from "./diagnostics/doctor.ts";
import {
  checkForUpdates,
  formatUpdateCheckLines,
  formatUpdateResultLines,
  initFrameworkLock,
  rollbackUpdate,
  runStartupAutoUpdate,
  runUpdate
} from "./updater/index.ts";
import { findLatestSessionId } from "./storage/jsonl-store.ts";
import { APP_VERSION } from "./version.ts";
import type { PluginDefinition } from "./contracts/plugin.ts";
import { ToolRegistryKey } from "./contracts/services.ts";
import { PluginRuntime } from "./runtime/plugin-runtime.ts";
import type { PluginRegistration } from "./runtime/dependency-graph.ts";
import {
  loadDisabledPluginIds,
  loadExternalPluginModule,
  scanLocalPluginFiles
} from "./runtime/plugin-discovery.ts";
import { loadNpmPluginModule } from "./runtime/package-loader.ts";
import { createBuiltinCatalog } from "./catalog.ts";
import {
  CORE_PROTECTED_PLUGIN_IDS,
  createPluginManagerPlugin,
  type PluginInventorySeed,
  type PluginManagerController
} from "./plugins/plugin-manager.ts";

export {
  createBuiltinCatalog,
  loadAppConfigFile,
  parseAppConfigText,
  validateAppConfig,
  type AppConfig,
  type AutoDiscoverConfig,
  type PluginEntryConfig
};

export interface StartAppOptions {
  includeCli?: boolean | undefined;
  silentLogger?: boolean | undefined;
  rootDir?: string | undefined;
  persistPluginState?: boolean | undefined;
}

export async function startFromAppConfig(
  appConfig: AppConfig,
  options: StartAppOptions = {}
): Promise<PluginRuntime> {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const stateFilePath =
    options.persistPluginState === false
      ? undefined
      : resolve(rootDir, ".lineda", "plugins-state.json");

  const runtime = new PluginRuntime(
    options.silentLogger
      ? () => ({ info: () => {}, warn: () => {}, error: () => {} })
      : undefined
  );

  const persistedDisabled = stateFilePath
    ? await loadDisabledPluginIds(stateFilePath)
    : new Set<string>();

  const autoDiscoverEnabled = appConfig.autoDiscover?.enabled !== false;
  const autoDiscoverDirs =
    appConfig.autoDiscover?.dirs && appConfig.autoDiscover.dirs.length > 0
      ? appConfig.autoDiscover.dirs
      : [".lineda/plugins"];
  const autoDiscoverDisabledSet = new Set(appConfig.autoDiscover?.disabled ?? []);

  const inventorySeeds: PluginInventorySeed[] = [];
  let controllerRef: PluginManagerController | undefined;

  const catalog = createBuiltinCatalog(
    async () => {
      await runtime.shutdown();
    },
    undefined
  );

  const listToolNames = (): readonly string[] => {
    if (!runtime.hasService(ToolRegistryKey)) {
      return [];
    }
    return runtime.getService(ToolRegistryKey).list().map((t) => t.name);
  };

  // 为 plugin-manager 构造延迟绑定的控制器，避免循环初始化
  const managerController: PluginManagerController = {
    rootDir,
    autoDiscoverEnabled,
    autoDiscoverDirs,
    stateFilePath,
    initialRecords: inventorySeeds,
    mountPlugin: (reg) => runtime.mount(reg),
    unmountPlugin: (id) => runtime.unmount(id),
    reloadPlugin: (reg) => runtime.reload(reg),
    getRuntimeInfo: (id) => runtime.listPlugins().find((p) => p.id === id),
    listRuntimePlugins: () => runtime.listPlugins(),
    createBuiltinPlugin: (id) => catalog.get(id)?.(),
    listToolNames,
    registryManifests: appConfig.registry?.manifests
  };
  controllerRef = managerController;
  catalog.set(
    "plugin-manager",
    () => createPluginManagerPlugin({ controller: controllerRef }) as PluginDefinition<unknown>
  );

  const explicitIds = new Set<string>();
  const explicitPaths = new Set<string>();
  const explicitRegistrations: PluginRegistration[] = [];

  for (const entry of appConfig.plugins) {
    if ((entry.id === "cli" || entry.id === "cli-tui") && options.includeCli === false) {
      continue;
    }

    const isProtected = CORE_PROTECTED_PLUGIN_IDS.has(entry.id);
    const explicitDisabled =
      entry.enabled === false ||
      (entry.enabled === undefined && !isProtected && persistedDisabled.has(entry.id));

    if (entry.modulePath !== undefined) {
      const absPath = resolve(rootDir, entry.modulePath);
      explicitIds.add(entry.id);
      explicitPaths.add(absPath);

      if (explicitDisabled) {
        inventorySeeds.push({
          id: entry.id,
          version: "0.0.0",
          source: "configured",
          enabled: false,
          modulePath: entry.modulePath,
          config: entry.config,
          protected: isProtected
        });
        continue;
      }

      const def = await loadExternalPluginModule(absPath, entry.id, false);
      explicitIds.add(def.id);
      inventorySeeds.push({
        id: def.id,
        version: def.version,
        source: "configured",
        enabled: true,
        modulePath: entry.modulePath,
        config: entry.config,
        provides: (def.provides ?? []).map((k) => k.id),
        requires: (def.requires ?? []).map((k) => k.id),
        protected: CORE_PROTECTED_PLUGIN_IDS.has(def.id)
      });
      explicitRegistrations.push({ plugin: def, config: entry.config });
      continue;
    }

    if (entry.packageName !== undefined) {
      explicitIds.add(entry.id);
      if (explicitDisabled) {
        inventorySeeds.push({
          id: entry.id,
          version: "0.0.0",
          source: "package",
          packageName: entry.packageName,
          permissionTier: entry.permissionTier,
          enabled: false
        });
        continue;
      }

      const loadedPkg = await loadNpmPluginModule({
        rootDir,
        packageName: entry.packageName,
        fallbackId: entry.id,
        subpath: entry.subpath,
        allowedPackages: appConfig.registry?.allowedPackages,
        maxPermissionTier: appConfig.registry?.maxPermissionTier,
        overridePermissionTier: entry.permissionTier
      });
      explicitIds.add(loadedPkg.definition.id);
      explicitPaths.add(loadedPkg.entryAbsPath);
      inventorySeeds.push({
        id: loadedPkg.definition.id,
        version: loadedPkg.definition.version,
        source: "package",
        packageName: entry.packageName,
        permissionTier: loadedPkg.permissionTier,
        enabled: true,
        modulePath: loadedPkg.entryAbsPath,
        config: entry.config,
        provides: (loadedPkg.definition.provides ?? []).map((k) => k.id),
        requires: (loadedPkg.definition.requires ?? []).map((k) => k.id),
        protected: CORE_PROTECTED_PLUGIN_IDS.has(loadedPkg.definition.id)
      });
      explicitRegistrations.push({ plugin: loadedPkg.definition, config: entry.config });
      continue;
    }

    const factory = catalog.get(entry.id);
    if (!factory) {
      throw new Error(`未知插件 '${entry.id}'`);
    }

    const def = factory();
    explicitIds.add(entry.id);
    explicitIds.add(def.id);

    if (explicitDisabled) {
      inventorySeeds.push({
        id: entry.id,
        version: def.version,
        source: "builtin",
        enabled: false,
        config: entry.config,
        provides: (def.provides ?? []).map((k) => k.id),
        requires: (def.requires ?? []).map((k) => k.id),
        protected: isProtected
      });
      continue;
    }

    inventorySeeds.push({
      id: def.id,
      version: def.version,
      source: "builtin",
      enabled: true,
      config: entry.config,
      provides: (def.provides ?? []).map((k) => k.id),
      requires: (def.requires ?? []).map((k) => k.id),
      protected: isProtected
    });
    explicitRegistrations.push({ plugin: def, config: entry.config });
  }

  // 扫描本地自动发现目录（如 `.lineda/plugins/*.ts`）
  const discoveredRegistrations: PluginRegistration[] = [];
  if (autoDiscoverEnabled) {
    const { candidates } = await scanLocalPluginFiles({
      rootDir,
      dirs: autoDiscoverDirs
    });

    for (const candidate of candidates) {
      if (explicitPaths.has(candidate.absPath)) {
        continue;
      }

      try {
        const def = await loadExternalPluginModule(candidate.absPath, candidate.fallbackId, false);
        if (explicitIds.has(def.id)) {
          if (!options.silentLogger) {
            console.warn(
              `[plugin-discovery] 本地插件 '${candidate.relPath}' 的 ID '${def.id}' 已被显式配置覆盖，已跳过`
            );
          }
          continue;
        }

        const isDisabled =
          autoDiscoverDisabledSet.has(def.id) || persistedDisabled.has(def.id);

        inventorySeeds.push({
          id: def.id,
          version: def.version,
          source: "discovered",
          enabled: !isDisabled,
          modulePath: candidate.relPath,
          provides: (def.provides ?? []).map((k) => k.id),
          requires: (def.requires ?? []).map((k) => k.id),
          protected: CORE_PROTECTED_PLUGIN_IDS.has(def.id)
        });

        if (!isDisabled) {
          discoveredRegistrations.push({ plugin: def });
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!options.silentLogger) {
          console.warn(`[plugin-discovery] 加载本地插件 '${candidate.relPath}' 失败: ${msg}`);
        }
        inventorySeeds.push({
          id: candidate.fallbackId,
          version: "0.0.0",
          source: "discovered",
          enabled: false,
          modulePath: candidate.relPath,
          loadError: msg
        });
      }
    }
  }

  // 统一对显式装配插件（builtin / modulePath / packageName）执行拓扑排序激活，
  // 通过生命周期激活前后快照为非内置插件记录其注册的工具名（供策略权限档位校验使用）
  const beforeToolsByPlugin = new Map<string, ReadonlySet<string>>();
  const trackHooks = {
    onBeforePluginActivate: (pluginId: string): void => {
      const seed = inventorySeeds.find((s) => s.id === pluginId);
      if (seed && seed.source !== "builtin") {
        beforeToolsByPlugin.set(pluginId, new Set(listToolNames()));
      }
    },
    onAfterPluginActivate: (pluginId: string): void => {
      const beforeTools = beforeToolsByPlugin.get(pluginId);
      if (!beforeTools) {
        return;
      }
      beforeToolsByPlugin.delete(pluginId);
      const addedTools = listToolNames().filter((name) => !beforeTools.has(name));
      const seed = inventorySeeds.find((s) => s.id === pluginId);
      if (seed && addedTools.length > 0) {
        seed.tools = addedTools;
      }
    }
  };

  if (discoveredRegistrations.length === 0) {
    await runtime.startAll(explicitRegistrations, trackHooks);
    return runtime;
  }

  // 先严格激活显式装配插件（暂缓 start），挂载自动发现插件后统一启动
  await runtime.startAll(explicitRegistrations, { skipStart: true, ...trackHooks });
  for (const reg of discoveredRegistrations) {
    const beforeTools = new Set(listToolNames());
    try {
      await runtime.mount(reg);
      const afterTools = listToolNames();
      const addedTools = afterTools.filter((name) => !beforeTools.has(name));
      const seed = inventorySeeds.find((s) => s.id === reg.plugin.id);
      if (seed && addedTools.length > 0) {
        seed.tools = addedTools;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!options.silentLogger) {
        console.warn(`[plugin-discovery] 挂载本地插件 '${reg.plugin.id}' 失败: ${msg}`);
      }
    }
  }
  await runtime.startDeferred();
  return runtime;
}

export async function resolveBootstrapAppConfig(options: {
  configPath: string;
  workspaceDir?: string | undefined;
  disableLocalConfig?: boolean | undefined;
}): Promise<{ appConfig: AppConfig; workspaceConfigPath?: string | undefined }> {
  const workspaceDir = resolve(options.workspaceDir ?? process.cwd());
  const baseConfig = await loadAppConfigFile(options.configPath);
  if (options.disableLocalConfig) {
    return { appConfig: baseConfig };
  }

  const localConfigPath = await findWorkspaceConfigFile(workspaceDir);
  if (!localConfigPath || resolve(localConfigPath) === resolve(options.configPath)) {
    return { appConfig: baseConfig };
  }

  const wsConfig = await loadWorkspaceConfigFile(localConfigPath);
  const merged = mergeWorkspaceAppConfig(baseConfig, wsConfig);
  return { appConfig: merged, workspaceConfigPath: localConfigPath };
}

export async function runBootstrap(defaultConfigPath?: string): Promise<void> {
  const cli = parseBootstrapCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(formatCliHelpText(APP_VERSION));
    return;
  }
  if (cli.version) {
    console.log(`LinEDA v${APP_VERSION}`);
    return;
  }

  const workspaceDir = process.cwd();
  const configPath = cli.configPath
    ? resolve(cli.configPath)
    : defaultConfigPath ?? resolve(workspaceDir, "configs/mock-readonly.json");

  if (cli.doctor) {
    let baseConfig: AppConfig | undefined;
    try {
      baseConfig = await loadAppConfigFile(configPath);
    } catch {
      baseConfig = undefined;
    }
    const report = await runDoctorDiagnostics({ workspaceDir, baseConfig });
    for (const line of formatDoctorReportLines(report)) {
      console.log(line);
    }
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (cli.initFrameworkLock) {
    const res = await initFrameworkLock({ projectRoot: workspaceDir });
    console.log(`[update] 已生成框架锁文件: ${res.lockPath ?? ".lincode/framework-lock.json"}`);
    console.log(
      `[update] 识别形态: ${res.lock.installMode} · 版本: v${res.lock.version} · 模块 (${res.lock.modules.length}): ${res.lock.modules.join(", ") || "(无)"}`
    );
    console.log(
      `[update] 命中受管文件 ${res.discovery.matchedFileCount} 个，跳过未包含的 LinCode 文件 ${res.discovery.skippedFrameworkFiles} 个`
    );
    return;
  }

  if (cli.rollbackUpdate) {
    const rb = await rollbackUpdate();
    console.log(rb.message);
    if (!rb.rolledBack) {
      process.exitCode = 1;
    }
    return;
  }

  if (cli.checkUpdate) {
    const res = await checkForUpdates({ forceCheck: true });
    for (const line of formatUpdateCheckLines(res)) {
      console.log(line);
    }
    if (!res.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (cli.update) {
    const res = await runUpdate({
      targetVersion: cli.updateTarget,
      method: cli.updateMethod,
      executePackageManager:
        cli.updateMethod === "npm" ||
        cli.updateMethod === "pnpm" ||
        cli.updateMethod === "yarn" ||
        cli.updateMethod === "bun",
      dryRun: cli.dryRun,
      allowMajor: cli.allowMajor,
      conflictStrategy: cli.conflictStrategy,
      verifyTypecheck: true
    });
    for (const line of formatUpdateResultLines(res)) {
      console.log(line);
    }
    if (!res.ok) {
      process.exitCode = 1;
    }
    return;
  }

  const resolved = await resolveBootstrapAppConfig({
    configPath,
    workspaceDir,
    disableLocalConfig: cli.disableLocalConfig
  });

  // 衍生项目 LinEDA 默认仅在配置显式开启 update.enabled 时执行启动期框架更新检查
  const startupUpdate = await runStartupAutoUpdate({
    enabled: resolved.appConfig.update?.enabled ?? false,
    mode: resolved.appConfig.update?.mode ?? "notify",
    repo: resolved.appConfig.update?.repo,
    channel: resolved.appConfig.update?.channel,
    mirrorBaseUrl: resolved.appConfig.update?.mirrorBaseUrl,
    allowMajor: resolved.appConfig.update?.allowMajor,
    conflictStrategy: resolved.appConfig.update?.conflictStrategy,
    checkIntervalMinutes: resolved.appConfig.update?.checkIntervalMinutes,
    timeoutMs: resolved.appConfig.update?.timeoutMs,
    headless: cli.print,
    disableUpdateCheck: cli.noUpdateCheck
  });
  if (startupUpdate.relaunched) {
    process.exitCode = startupUpdate.relaunchExitCode ?? 0;
    return;
  }

  let effectiveSessionId = cli.sessionId;
  if (cli.continueSession && !effectiveSessionId) {
    const jsonlEntry = resolved.appConfig.plugins.find(
      (p) => p.id === "storage-jsonl" && p.enabled !== false
    );
    const jsonlCfg =
      typeof jsonlEntry?.config === "object" &&
      jsonlEntry.config !== null &&
      !Array.isArray(jsonlEntry.config)
        ? (jsonlEntry.config as Record<string, unknown>)
        : undefined;
    const sessionDir =
      typeof jsonlCfg?.["dir"] === "string" && jsonlCfg["dir"].trim() !== ""
        ? resolve(jsonlCfg["dir"])
        : resolve(workspaceDir, ".lineda", "sessions");
    effectiveSessionId = await findLatestSessionId(sessionDir);
  }

  const appConfig = applyCliConfigOverrides(resolved.appConfig, {
    web: cli.web,
    port: cli.port,
    headless: cli.print,
    sessionId: effectiveSessionId
  });

  if (cli.print) {
    const cliAttachments = createPathAttachments([...cli.images, ...cli.files]);
    const prompt =
      cliAttachments.length > 0 && (!cli.prompt || cli.prompt.trim() === "")
        ? "请分析附带的文件内容。"
        : await resolveHeadlessPrompt(cli.prompt);
    const runtime = await startFromAppConfig(appConfig, {
      includeCli: false,
      silentLogger: true,
      rootDir: workspaceDir
    });
    const execution = await runHeadlessPrintTurn({
      runtime,
      prompt,
      ...(cliAttachments.length > 0 ? { attachments: cliAttachments } : {}),
      sessionId: effectiveSessionId,
      json: cli.json
    });
    if (execution.exitCode !== 0) {
      process.exitCode = execution.exitCode;
    }
    return;
  }

  const runtime = await startFromAppConfig(appConfig, {
    includeCli: !cli.web,
    rootDir: workspaceDir
  });

  const hasCliTui =
    !cli.web && appConfig.plugins.some((p) => p.id === "cli-tui" && p.enabled !== false);
  if (!hasCliTui) {
    process.once("SIGINT", () => {
      void runtime.shutdown();
    });
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runBootstrap().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[启动失败] ${msg}`);
    process.exitCode = 1;
  });
}
