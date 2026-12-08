/**
 * LinEDA - 插件管理与开关控制插件 (plugin-manager)
 *
 * 提供 PluginManagerKey 服务与 `/plugins`（别名 `/plugin`）命令：
 * - 统一查看内置插件、显式配置外部插件与 `.lineda/plugins/*.ts` 自动发现插件的状态
 * - 运行时动态启用 / 禁用 / 切换 / 热重载插件（依托 PluginRuntime 时空可组合性与事务回滚）
 * - 支持重新扫描本地插件目录与 `.lineda/plugins-state.json` 懒落盘开关记忆
 * - 在 TUI 中提供分组搜索弹窗（Enter 切换开关、r 热重载、s 重扫目录、d 查看详情）
 */

import { realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  PluginManagerKey,
  type DialogOption,
  type DialogService,
  type ManagedPluginRecord,
  type ModalSpec,
  type PluginManagerService,
  type PluginPermissionTier,
  type PluginScanResult,
  type PluginSourceKind,
  type SlashCommandIo
} from "../contracts/services.ts";
import type { PluginRegistration } from "../runtime/dependency-graph.ts";
import {
  loadDisabledPluginIds,
  loadExternalPluginModule,
  saveDisabledPluginIds,
  scanLocalPluginFiles
} from "../runtime/plugin-discovery.ts";
import type {
  MountResult,
  PluginRuntimeInfo,
  UnmountResult
} from "../runtime/plugin-runtime.ts";
import { loadPluginMarketCatalog } from "../runtime/plugin-manifest.ts";
import { isInsideRoot } from "../tools/path-guard.ts";

export const CORE_PROTECTED_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "plugin-manager",
  "cli",
  "cli-tui",
  "commands",
  "tools",
  "agent-loop",
  "context-basic",
  "dialog-selector",
  "policy-mode",
  "policy-readonly",
  "policy-local",
  "session-memory",
  "storage-jsonl"
]);

export interface PluginInventorySeed {
  id: string;
  version: string;
  source: PluginSourceKind;
  enabled: boolean;
  modulePath?: string | undefined;
  packageName?: string | undefined;
  permissionTier?: PluginPermissionTier | undefined;
  config?: unknown;
  provides?: readonly string[] | undefined;
  requires?: readonly string[] | undefined;
  tools?: readonly string[] | undefined;
  loadError?: string | undefined;
  protected?: boolean | undefined;
}

export interface PluginManagerController {
  rootDir: string;
  autoDiscoverEnabled: boolean;
  autoDiscoverDirs: readonly string[];
  stateFilePath?: string | undefined;
  initialRecords: PluginInventorySeed[];
  mountPlugin(reg: PluginRegistration): Promise<MountResult>;
  unmountPlugin(id: string): Promise<UnmountResult>;
  reloadPlugin(reg: PluginRegistration): Promise<MountResult>;
  getRuntimeInfo(id: string): PluginRuntimeInfo | undefined;
  listRuntimePlugins(): readonly PluginRuntimeInfo[];
  createBuiltinPlugin(id: string): PluginDefinition<unknown> | undefined;
  listToolNames?: (() => readonly string[]) | undefined;
  registryManifests?: readonly string[] | undefined;
}

export interface PluginManagerPluginOptions {
  controller?: PluginManagerController | undefined;
}

export interface PluginManagerPluginConfig {
  persistState: boolean;
}

function formatStateBadge(record: ManagedPluginRecord): string {
  if (record.state === "load_error") {
    return "✗ 加载失败";
  }
  if (!record.enabled || record.state === "disabled") {
    return "○ 已禁用";
  }
  switch (record.state) {
    case "active":
      return record.protected ? "🔒 运行中" : "✓ 运行中";
    case "dormant":
      return "⏸ 休眠中";
    case "failed":
      return "✗ 激活失败";
    case "activating":
      return "… 激活中";
    case "stopping":
      return "… 停止中";
    default:
      return record.state;
  }
}

function buildPluginDetailLines(record: ManagedPluginRecord): string[] {
  const lines = [
    `ID       : ${record.id}`,
    `版本     : ${record.version}`,
    `来源     : ${record.source}${record.protected ? " (核心受保护)" : ""}`,
    `开关     : ${record.enabled ? "已启用" : "已禁用"}`,
    `状态     : ${record.state}`,
    `模块路径 : ${record.modulePath ?? "(内置插件)"}`,
    ...(record.packageName ? [`npm 包名 : ${record.packageName}`] : []),
    ...(record.permissionTier ? [`权限等级 : ${record.permissionTier}`] : []),
    `提供服务 : ${record.provides.length > 0 ? record.provides.join(", ") : "(无)"}`,
    `强依赖   : ${record.requires.length > 0 ? record.requires.join(", ") : "(无)"}`,
    `缺失依赖 : ${record.missingRequires.length > 0 ? record.missingRequires.join(", ") : "(无)"}`
  ];
  if (record.tools && record.tools.length > 0) {
    lines.push(`注册工具 : ${record.tools.join(", ")}`);
  }
  if (record.error) {
    lines.push("", "错误信息:", `  ${record.error}`);
  }
  return lines;
}

export function buildPluginsModalSpec(
  manager: PluginManagerService,
  dialog?: DialogService,
  io?: SlashCommandIo
): ModalSpec {
  const buildItems = (): DialogOption[] => {
    const all = manager.listPlugins();
    const discovered = all.filter((p) => p.source === "discovered");
    const packages = all.filter((p) => p.source === "package");
    const configured = all.filter((p) => p.source === "configured");
    const optionalBuiltins = all.filter((p) => p.source === "builtin" && !p.protected);
    const coreBuiltins = all.filter((p) => p.source === "builtin" && p.protected);

    const groups: Array<{ title: string; list: readonly ManagedPluginRecord[] }> = [
      { title: `本地自动发现 (.lineda/plugins) (${discovered.length})`, list: discovered },
      { title: `npm 包插件 (${packages.length})`, list: packages },
      { title: `显式配置外部插件 (${configured.length})`, list: configured },
      { title: `可选内置插件 (${optionalBuiltins.length})`, list: optionalBuiltins },
      { title: `核心运行时组件 (${coreBuiltins.length})`, list: coreBuiltins }
    ];

    const items: DialogOption[] = [];
    for (const group of groups) {
      if (group.list.length === 0) {
        continue;
      }
      if (items.length > 0) {
        items.push({ id: `__spacer_${group.title}`, label: "", isHeader: true });
      }
      items.push({ id: `__header_${group.title}`, label: group.title, isHeader: true });
      for (const rec of group.list) {
        const descParts: string[] = [];
        if (rec.modulePath) {
          descParts.push(rec.modulePath);
        } else if (rec.provides.length > 0) {
          descParts.push(`provides: ${rec.provides.join(", ")}`);
        }
        if (rec.missingRequires.length > 0) {
          descParts.push(`缺: ${rec.missingRequires.join(", ")}`);
        }
        if (rec.error) {
          descParts.push(`错: ${rec.error}`);
        }
        items.push({
          id: rec.id,
          label: rec.id,
          description: descParts.join(" · ") || `v${rec.version}`,
          badge: formatStateBadge(rec)
        });
      }
    }

    if (items.length === 0) {
      items.push({ id: "__empty", label: "(暂无已管理插件)", isHeader: true });
    }
    return items;
  };

  const refreshModal = (statusMessage: string): void => {
    const list = manager.listPlugins();
    const activeCount = list.filter((p) => p.state === "active").length;
    dialog?.updateModal({
      subtitle: `共 ${list.length} 个插件 · 运行中 ${activeCount}`,
      items: buildItems(),
      statusMessage
    });
  };

  const initialList = manager.listPlugins();
  const initialActive = initialList.filter((p) => p.state === "active").length;

  return {
    title: "插件管理与开关 (/plugins)",
    subtitle: `共 ${initialList.length} 个插件 · 运行中 ${initialActive}`,
    searchable: true,
    items: buildItems(),
    actions: [
      { key: "r", label: "重载" },
      { key: "s", label: "扫描" },
      { key: "d", label: "详情" }
    ],
    footerHint: "Enter 开关 · r 热重载 · s 重扫 .lineda/plugins · d 详情 · Esc 关闭",
    onSelect: async (selected) => {
      if (selected.isHeader) {
        return;
      }
      try {
        const updated = await manager.togglePlugin(selected.id);
        const msg = updated.enabled
          ? `✓ 已启用 '${updated.id}' (${updated.state})`
          : `○ 已禁用 '${updated.id}'`;
        refreshModal(msg);
        io?.info(msg);
      } catch (err: unknown) {
        const msg = `✗ ${err instanceof Error ? err.message : String(err)}`;
        dialog?.updateModal({ statusMessage: msg });
      }
    },
    onAction: async (actionKey, selected) => {
      if (actionKey === "s") {
        try {
          const scan = await manager.rescanLocalPlugins();
          const msg =
            scan.errors.length > 0
              ? `扫描完成: 发现 ${scan.discoveredIds.length} 个，失败 ${scan.errors.length} 个`
              : `扫描完成: 发现 ${scan.discoveredIds.length} 个本地插件`;
          refreshModal(msg);
        } catch (err: unknown) {
          dialog?.updateModal({
            statusMessage: `✗ 扫描失败: ${err instanceof Error ? err.message : String(err)}`
          });
        }
        return;
      }

      if (selected.isHeader) {
        return;
      }

      if (actionKey === "d") {
        const rec = manager.getPlugin(selected.id);
        if (!rec) {
          return;
        }
        const push = dialog?.pushModal ?? dialog?.openModal;
        push?.({
          title: `插件详情: ${rec.id}`,
          lines: buildPluginDetailLines(rec),
          footerHint: "Backspace 返回 · Esc 关闭"
        });
        return;
      }

      if (actionKey === "r") {
        try {
          const updated = await manager.reloadPlugin(selected.id);
          const msg = `✓ 已热重载 '${updated.id}' (${updated.state})`;
          refreshModal(msg);
          io?.info(msg);
        } catch (err: unknown) {
          const msg = `✗ 热重载失败: ${err instanceof Error ? err.message : String(err)}`;
          dialog?.updateModal({ statusMessage: msg });
        }
      }
    }
  };
}

export function createPluginManagerPlugin(
  options: PluginManagerPluginOptions = {}
): PluginDefinition<PluginManagerPluginConfig> {
  return {
    id: "plugin-manager",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    optionalRequires: [CommandRegistryKey, DialogServiceKey],
    provides: [PluginManagerKey],

    validateConfig(raw: unknown): PluginManagerPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      return {
        persistState: r["persistState"] !== false
      };
    },

    async activate(ctx, config) {
      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);
      const controller = options.controller;

      if (!controller) {
        throw new Error("plugin-manager 缺少运行时控制器注入（需由 bootstrap 装配启动）");
      }

      const inventory = new Map<string, PluginInventorySeed>();
      for (const seed of controller.initialRecords) {
        inventory.set(seed.id, seed);
      }

      const persistedDisabled = controller.stateFilePath
        ? await loadDisabledPluginIds(controller.stateFilePath)
        : new Set<string>();
      for (const seed of inventory.values()) {
        if (!seed.enabled && !seed.protected) {
          persistedDisabled.add(seed.id);
        } else if (seed.enabled) {
          persistedDisabled.delete(seed.id);
        }
      }

      const saveStateIfNeeded = async (): Promise<void> => {
        if (!config.persistState || !controller.stateFilePath) {
          return;
        }
        await saveDisabledPluginIds(controller.stateFilePath, persistedDisabled);
      };

      const resolveSafeModulePath = async (rawModulePath: string): Promise<{ absPath: string; relPath: string }> => {
        const realRoot = await realpath(controller.rootDir);
        const abs = resolve(realRoot, rawModulePath);
        if (!isInsideRoot(realRoot, abs)) {
          throw new Error(`插件模块路径 '${rawModulePath}' 超出工作区根目录边界`);
        }
        // 校验目标文件真实路径，拦截工作区内符号链接指向根目录外的越界加载
        const realAbs = await realpath(abs);
        if (!isInsideRoot(realRoot, realAbs)) {
          throw new Error(`插件模块路径 '${rawModulePath}' 符号链接目标超出工作区根目录边界`);
        }
        const rel = relative(realRoot, realAbs);
        return {
          absPath: realAbs,
          relPath: rel.replace(/\\/g, "/")
        };
      };

      const toRecord = (seed: PluginInventorySeed): ManagedPluginRecord => {
        const rt = controller.getRuntimeInfo(seed.id);
        if (seed.loadError) {
          return {
            id: seed.id,
            version: seed.version,
            source: seed.source,
            enabled: false,
            state: "load_error",
            modulePath: seed.modulePath,
            packageName: seed.packageName,
            permissionTier: seed.permissionTier,
            provides: seed.provides ?? [],
            requires: seed.requires ?? [],
            missingRequires: [],
            tools: seed.tools,
            error: seed.loadError,
            protected: seed.protected
          };
        }
        if (!seed.enabled) {
          return {
            id: seed.id,
            version: seed.version,
            source: seed.source,
            enabled: false,
            state: "disabled",
            modulePath: seed.modulePath,
            packageName: seed.packageName,
            permissionTier: seed.permissionTier,
            provides: seed.provides ?? [],
            requires: seed.requires ?? [],
            missingRequires: [],
            tools: seed.tools,
            protected: seed.protected
          };
        }
        if (rt) {
          return {
            id: seed.id,
            version: rt.version,
            source: seed.source,
            enabled: true,
            state: rt.state,
            modulePath: seed.modulePath,
            packageName: seed.packageName,
            permissionTier: seed.permissionTier,
            provides: rt.provides,
            requires: rt.requires,
            missingRequires: rt.missingRequires,
            tools: seed.tools,
            error: rt.error,
            protected: seed.protected
          };
        }
        return {
          id: seed.id,
          version: seed.version,
          source: seed.source,
          enabled: seed.enabled,
          state: "disposed",
          modulePath: seed.modulePath,
          packageName: seed.packageName,
          permissionTier: seed.permissionTier,
          provides: seed.provides ?? [],
          requires: seed.requires ?? [],
          missingRequires: [],
          tools: seed.tools,
          protected: seed.protected
        };
      };

      const snapshotTools = (): Set<string> => new Set(controller.listToolNames?.() ?? []);

      const mountOrReloadWithToolTrack = async (
        seed: PluginInventorySeed,
        reg: PluginRegistration,
        forceReload: boolean
      ): Promise<void> => {
        const before = snapshotTools();
        const rtState = controller.getRuntimeInfo(reg.plugin.id)?.state;
        if (forceReload || (rtState && rtState !== "disposed")) {
          await controller.reloadPlugin(reg);
        } else {
          await controller.mountPlugin(reg);
        }
        const after = snapshotTools();
        const added: string[] = [];
        for (const name of after) {
          if (!before.has(name)) {
            added.push(name);
          }
        }
        if (added.length > 0) {
          seed.tools = added;
        } else if (forceReload) {
          seed.tools = (seed.tools ?? []).filter((name) => after.has(name));
        }
      };

      const instantiatePlugin = async (
        seed: PluginInventorySeed,
        bustCache: boolean
      ): Promise<PluginDefinition<unknown>> => {
        if (seed.modulePath) {
          const { absPath } = await resolveSafeModulePath(seed.modulePath);
          const def = await loadExternalPluginModule(absPath, seed.id, bustCache);
          seed.version = def.version;
          seed.provides = (def.provides ?? []).map((k) => k.id);
          seed.requires = (def.requires ?? []).map((k) => k.id);
          return def;
        }
        const builtin = controller.createBuiltinPlugin(seed.id);
        if (!builtin) {
          throw new Error(`找不到内置插件 '${seed.id}' 的工厂定义`);
        }
        seed.version = builtin.version;
        seed.provides = (builtin.provides ?? []).map((k) => k.id);
        seed.requires = (builtin.requires ?? []).map((k) => k.id);
        return builtin;
      };

      const service: PluginManagerService = {
        listPlugins(): readonly ManagedPluginRecord[] {
          const records: ManagedPluginRecord[] = [];
          const seen = new Set<string>();
          for (const seed of inventory.values()) {
            seen.add(seed.id);
            records.push(toRecord(seed));
          }
          for (const rt of controller.listRuntimePlugins()) {
            if (!seen.has(rt.id)) {
              records.push({
                id: rt.id,
                version: rt.version,
                source: "discovered",
                enabled: rt.state !== "disposed",
                state: rt.state,
                provides: rt.provides,
                requires: rt.requires,
                missingRequires: rt.missingRequires,
                error: rt.error,
                protected: CORE_PROTECTED_PLUGIN_IDS.has(rt.id)
              });
            }
          }
          return records;
        },

        getPlugin(id: string): ManagedPluginRecord | undefined {
          const seed = inventory.get(id);
          if (seed) {
            return toRecord(seed);
          }
          const rt = controller.getRuntimeInfo(id);
          if (!rt) {
            return undefined;
          }
          return {
            id: rt.id,
            version: rt.version,
            source: "discovered",
            enabled: rt.state !== "disposed",
            state: rt.state,
            provides: rt.provides,
            requires: rt.requires,
            missingRequires: rt.missingRequires,
            error: rt.error,
            protected: CORE_PROTECTED_PLUGIN_IDS.has(rt.id)
          };
        },

        async enablePlugin(id: string): Promise<ManagedPluginRecord> {
          const seed = inventory.get(id);
          if (!seed) {
            throw new Error(`未知插件 '${id}'`);
          }
          if (seed.enabled && controller.getRuntimeInfo(id)?.state === "active") {
            return toRecord(seed);
          }

          let def: PluginDefinition<unknown>;
          try {
            def = await instantiatePlugin(seed, true);
          } catch (err: unknown) {
            seed.loadError = err instanceof Error ? err.message : String(err);
            seed.enabled = false;
            throw err;
          }

          seed.loadError = undefined;
          seed.enabled = true;
          persistedDisabled.delete(id);

          await mountOrReloadWithToolTrack(seed, { plugin: def, config: seed.config }, false);

          await saveStateIfNeeded();
          await ctx.emit("plugins:changed", { action: "enable", pluginId: id });
          return toRecord(seed);
        },

        async disablePlugin(id: string): Promise<ManagedPluginRecord> {
          const seed = inventory.get(id);
          if (!seed) {
            throw new Error(`未知插件 '${id}'`);
          }
          if (seed.protected) {
            throw new Error(`插件 '${id}' 为核心运行时组件，受保护禁止在运行中禁用`);
          }

          seed.enabled = false;
          seed.loadError = undefined;
          seed.tools = [];
          await controller.unmountPlugin(id);

          persistedDisabled.add(id);
          await saveStateIfNeeded();
          await ctx.emit("plugins:changed", { action: "disable", pluginId: id });
          return toRecord(seed);
        },

        async togglePlugin(id: string): Promise<ManagedPluginRecord> {
          const seed = inventory.get(id);
          if (!seed) {
            throw new Error(`未知插件 '${id}'`);
          }
          if (seed.enabled && !seed.loadError) {
            return service.disablePlugin(id);
          }
          return service.enablePlugin(id);
        },

        async reloadPlugin(id: string): Promise<ManagedPluginRecord> {
          const seed = inventory.get(id);
          if (!seed) {
            throw new Error(`未知插件 '${id}'`);
          }
          if (seed.protected && (id === "plugin-manager" || id === "cli-tui" || id === "cli")) {
            throw new Error(`插件 '${id}' 正在托管当前交互会话，不可在运行中热重载`);
          }

          let def: PluginDefinition<unknown>;
          try {
            def = await instantiatePlugin(seed, true);
          } catch (err: unknown) {
            seed.loadError = err instanceof Error ? err.message : String(err);
            throw err;
          }

          seed.loadError = undefined;
          seed.enabled = true;
          persistedDisabled.delete(id);

          await mountOrReloadWithToolTrack(seed, { plugin: def, config: seed.config }, true);
          await saveStateIfNeeded();
          await ctx.emit("plugins:changed", { action: "reload", pluginId: id });
          return toRecord(seed);
        },

        async rescanLocalPlugins(): Promise<PluginScanResult> {
          if (!controller.autoDiscoverEnabled) {
            return { scannedDirs: [], discoveredIds: [], errors: [] };
          }

          const { scannedDirs, candidates } = await scanLocalPluginFiles({
            rootDir: controller.rootDir,
            dirs: controller.autoDiscoverDirs
          });

          const discoveredIds: string[] = [];
          const errors: Array<{ path: string; error: string }> = [];
          let changed = false;

          for (const candidate of candidates) {
            const existingByPath = Array.from(inventory.values()).find(
              (s) => s.modulePath === candidate.relPath
            );
            if (existingByPath && existingByPath.enabled && !existingByPath.loadError) {
              discoveredIds.push(existingByPath.id);
              continue;
            }

            try {
              const def = await loadExternalPluginModule(
                candidate.absPath,
                candidate.fallbackId,
                true
              );

              const conflict = inventory.get(def.id);
              if (conflict && conflict.source !== "discovered" && conflict.modulePath !== candidate.relPath) {
                errors.push({
                  path: candidate.relPath,
                  error: `插件 ID '${def.id}' 与已配置插件冲突，已跳过自动发现`
                });
                continue;
              }

              const isDisabled = persistedDisabled.has(def.id) || (conflict ? !conflict.enabled : false);
              const seed: PluginInventorySeed = {
                id: def.id,
                version: def.version,
                source: "discovered",
                enabled: !isDisabled,
                modulePath: candidate.relPath,
                config: conflict?.config,
                provides: (def.provides ?? []).map((k) => k.id),
                requires: (def.requires ?? []).map((k) => k.id),
                protected: CORE_PROTECTED_PLUGIN_IDS.has(def.id)
              };
              inventory.set(def.id, seed);
              discoveredIds.push(def.id);
              changed = true;

              if (!isDisabled) {
                await mountOrReloadWithToolTrack(seed, { plugin: def, config: seed.config }, false);
              }
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              errors.push({ path: candidate.relPath, error: msg });
              inventory.set(candidate.fallbackId, {
                id: candidate.fallbackId,
                version: "0.0.0",
                source: "discovered",
                enabled: false,
                modulePath: candidate.relPath,
                loadError: msg
              });
              changed = true;
            }
          }

          if (changed) {
            await ctx.emit("plugins:changed", { action: "rescan", discoveredIds });
          }

          return { scannedDirs, discoveredIds, errors };
        },

        async mountExternalPlugin(req): Promise<ManagedPluginRecord> {
          const { absPath, relPath } = await resolveSafeModulePath(req.modulePath);
          const def = await loadExternalPluginModule(absPath, req.id, true);
          const existing = inventory.get(def.id);

          if (existing && existing.enabled && !req.reloadIfExists) {
            throw new Error(`插件 '${def.id}' 已挂载，如需热替换请开启 reloadIfExists`);
          }

          const seed: PluginInventorySeed = {
            id: def.id,
            version: def.version,
            source: existing?.source ?? "discovered",
            enabled: true,
            modulePath: relPath,
            config: req.config ?? existing?.config,
            provides: (def.provides ?? []).map((k) => k.id),
            requires: (def.requires ?? []).map((k) => k.id),
            tools: existing?.tools,
            protected: CORE_PROTECTED_PLUGIN_IDS.has(def.id)
          };
          inventory.set(def.id, seed);
          persistedDisabled.delete(def.id);

          await mountOrReloadWithToolTrack(
            seed,
            { plugin: def, config: seed.config },
            Boolean(existing)
          );

          await saveStateIfNeeded();
          await ctx.emit("plugins:changed", { action: "mount", pluginId: def.id });
          return toRecord(seed);
        }
      };

      ctx.provide(PluginManagerKey, service);

      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/plugins",
            aliases: ["/plugin"],
            description: "查看、扫描与开关插件",
            usage: "/plugins [操作] [id]",
            execute: async ({ args, io }) => {
              const sub = (args[0] ?? "").toLowerCase();
              const targetId = args[1]?.trim();

              if (sub === "" && dialog) {
                dialog.openModal(buildPluginsModalSpec(service, dialog, io));
                return;
              }

              if (sub === "" || sub === "list") {
                const list = service.listPlugins();
                io.raw("");
                io.raw(`插件清单 (${list.length}):`);
                for (const rec of list) {
                  const tag = formatStateBadge(rec);
                  const src = rec.modulePath ? `${rec.source}: ${rec.modulePath}` : rec.source;
                  io.raw(`  ${rec.id.padEnd(22)} ${tag.padEnd(10)} [${src}]`);
                  if (rec.missingRequires.length > 0) {
                    io.raw(`    └─ 等待依赖: ${rec.missingRequires.join(", ")}`);
                  }
                  if (rec.error) {
                    io.raw(`    └─ 错误: ${rec.error}`);
                  }
                }
                io.raw("  用法: /plugins [enable|disable|toggle|reload|info] <id> 或 /plugins scan");
                io.raw("");
                return;
              }

              if (sub === "market" || sub === "catalog") {
                const manifests = controller?.registryManifests ?? [];
                if (manifests.length === 0) {
                  io.info("当前未配置 registry.manifests 声明式市场清单。");
                  return;
                }
                const entries = await loadPluginMarketCatalog(
                  controller?.rootDir ?? process.cwd(),
                  manifests
                );
                io.raw("");
                io.raw(`声明式插件市场清单 (${entries.length}):`);
                for (const item of entries) {
                  const mark = item.installed
                    ? `✓ 已安装(${item.installedVersion ?? item.version})`
                    : `○ 未安装 (需手动: npm install ${item.packageName})`;
                  const compat = item.compatible ? "" : ` [不兼容: ${item.compatibilityIssue}]`;
                  io.raw(
                    `  ${item.id.padEnd(20)} [${item.permissionTier}] ${mark}${compat}`
                  );
                  if (item.description) {
                    io.raw(`    └─ ${item.description}`);
                  }
                }
                io.raw("");
                return;
              }

              if (sub === "scan" || sub === "rescan") {
                const scan = await service.rescanLocalPlugins();
                io.info(
                  `扫描目录 [${scan.scannedDirs.join(", ") || "(无)"}]：发现 ${scan.discoveredIds.length} 个本地插件${scan.errors.length > 0 ? `，${scan.errors.length} 个加载失败` : ""}。`
                );
                for (const err of scan.errors) {
                  io.warn(`  ${err.path}: ${err.error}`);
                }
                return;
              }

              if (!targetId) {
                io.warn(`缺少插件 ID，用法: /plugins ${sub} <pluginId>`);
                return;
              }

              try {
                if (sub === "enable") {
                  const rec = await service.enablePlugin(targetId);
                  io.info(`已启用插件 '${rec.id}'（当前状态: ${rec.state}）。`);
                } else if (sub === "disable") {
                  const rec = await service.disablePlugin(targetId);
                  io.info(`已禁用插件 '${rec.id}'。`);
                } else if (sub === "toggle") {
                  const rec = await service.togglePlugin(targetId);
                  io.info(
                    rec.enabled
                      ? `已启用插件 '${rec.id}'（当前状态: ${rec.state}）。`
                      : `已禁用插件 '${rec.id}'。`
                  );
                } else if (sub === "reload") {
                  const rec = await service.reloadPlugin(targetId);
                  io.info(`已热重载插件 '${rec.id}'（当前状态: ${rec.state}）。`);
                } else if (sub === "info") {
                  const rec = service.getPlugin(targetId);
                  if (!rec) {
                    io.warn(`未找到插件 '${targetId}'。`);
                    return;
                  }
                  io.raw("");
                  for (const line of buildPluginDetailLines(rec)) {
                    io.raw(`  ${line}`);
                  }
                  io.raw("");
                } else {
                  io.warn(`未知子命令 '${sub}'，支持: list / enable / disable / toggle / reload / scan / info`);
                }
              } catch (err: unknown) {
                io.error(err instanceof Error ? err.message : String(err));
              }
            }
          })
        );
      }
    }
  };
}
