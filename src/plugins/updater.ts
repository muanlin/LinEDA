/**
 * LinCode - 自动检查更新与框架子集同步插件 (updater)
 *
 * 独立可插拔插件，提供 `UpdaterServiceKey` 并向 `CommandRegistryKey` 注册 `/update` 命令：
 * - `/update` / `/update check`：从 GitHub 探测新版本
 * - `/update apply [--dry-run] [--allow-major] [--conflict=<mode>]`：按需差量更新（支持全量与下游部分框架子集）
 * - `/update status`：查看当前安装形态、订阅模块、本地修改与可回滚快照
 * - `/update init`：自动嗅探下游衍生项目包含的框架子集并生成 `.lincode/framework-lock.json`
 * - `/update rollback [backupId]`：一键回滚最近一次更新快照
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  UpdaterServiceKey,
  type UpdaterConflictStrategy,
  type UpdaterMethodOverride,
  type UpdaterService
} from "../contracts/services.ts";
import {
  checkForUpdates,
  formatUpdateCheckLines,
  formatUpdateResultLines,
  formatUpdateStatusLines,
  getUpdateStatus,
  initFrameworkLock,
  rollbackUpdate,
  runUpdate
} from "../updater/index.ts";

export interface UpdaterPluginConfig {
  projectRoot?: string | undefined;
  repo?: string | undefined;
  channel?: "stable" | "main" | undefined;
  mirrorBaseUrl?: string | undefined;
  timeoutMs?: number | undefined;
  checkIntervalMinutes?: number | undefined;
  allowMajor?: boolean | undefined;
  conflictStrategy?: UpdaterConflictStrategy | undefined;
}

const VALID_CONFLICT_STRATEGIES = new Set<UpdaterConflictStrategy>([
  "write-upstream-sidecar",
  "skip",
  "keep-local",
  "use-upstream"
]);

const VALID_METHODS = new Set<UpdaterMethodOverride>([
  "git",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "full",
  "subset"
]);

export function createUpdaterPlugin(): PluginDefinition<UpdaterPluginConfig> {
  return {
    id: "updater",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [UpdaterServiceKey],
    optionalRequires: [CommandRegistryKey, DialogServiceKey],

    validateConfig(raw: unknown): UpdaterPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const channel =
        r["channel"] === "stable" || r["channel"] === "main" ? r["channel"] : undefined;
      const conflictStrategy =
        typeof r["conflictStrategy"] === "string" &&
        VALID_CONFLICT_STRATEGIES.has(r["conflictStrategy"] as UpdaterConflictStrategy)
          ? (r["conflictStrategy"] as UpdaterConflictStrategy)
          : undefined;
      return {
        projectRoot:
          typeof r["projectRoot"] === "string" && r["projectRoot"].trim() !== ""
            ? r["projectRoot"].trim()
            : undefined,
        repo:
          typeof r["repo"] === "string" && r["repo"].trim() !== "" ? r["repo"].trim() : undefined,
        channel,
        mirrorBaseUrl:
          typeof r["mirrorBaseUrl"] === "string" && r["mirrorBaseUrl"].trim() !== ""
            ? r["mirrorBaseUrl"].trim()
            : undefined,
        timeoutMs:
          typeof r["timeoutMs"] === "number" && Number.isFinite(r["timeoutMs"]) && r["timeoutMs"] >= 200
            ? Math.floor(r["timeoutMs"])
            : undefined,
        checkIntervalMinutes:
          typeof r["checkIntervalMinutes"] === "number" &&
          Number.isFinite(r["checkIntervalMinutes"]) &&
          r["checkIntervalMinutes"] >= 0
            ? r["checkIntervalMinutes"]
            : undefined,
        allowMajor: typeof r["allowMajor"] === "boolean" ? r["allowMajor"] : undefined,
        conflictStrategy
      };
    },

    activate(ctx, config) {
      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);

      const baseOpts = {
        projectRoot: config.projectRoot,
        repo: config.repo,
        channel: config.channel,
        mirrorBaseUrl: config.mirrorBaseUrl,
        timeoutMs: config.timeoutMs,
        checkIntervalMinutes: config.checkIntervalMinutes
      };

      // 会话内已落盘版本追踪（参考 OpenCode `installedVersion` Ref）：避免重复提示已安装待重启的版本
      let sessionInstalledVersion: string | undefined;

      const service: UpdaterService = {
        async check(options) {
          const res = await checkForUpdates({
            ...baseOpts,
            forceCheck: options?.forceCheck ?? true
          });
          if (res.ok && res.hasUpdate && res.latestVersion && res.latestVersion !== sessionInstalledVersion) {
            ctx.emit("updater:available", {
              currentVersion: res.currentVersion,
              latestVersion: res.latestVersion,
              targetTag: res.targetTag,
              installMode: res.installMode,
              releaseUrl: res.releaseUrl
            });
          }
          return {
            ok: res.ok,
            projectRoot: res.projectRoot,
            installMode: res.installMode,
            repo: res.repo,
            currentVersion: res.currentVersion,
            latestVersion: res.latestVersion,
            ...(sessionInstalledVersion ? { installedVersion: sessionInstalledVersion } : {}),
            targetTag: res.targetTag,
            releaseUrl: res.releaseUrl,
            hasUpdate: res.hasUpdate && res.latestVersion !== sessionInstalledVersion,
            upgradeKind: res.upgradeKind,
            fromCache: res.fromCache,
            hasLockFile: res.hasLockFile,
            error: res.error
          };
        },

        async apply(options) {
          const res = await runUpdate({
            ...baseOpts,
            targetVersion: options?.targetVersion,
            method: options?.method,
            executePackageManager: options?.executePackageManager,
            dryRun: options?.dryRun,
            allowMajor: options?.allowMajor ?? config.allowMajor,
            conflictStrategy: options?.conflictStrategy ?? config.conflictStrategy,
            verifyTypecheck: true
          });
          if (res.updated && res.check.latestVersion) {
            sessionInstalledVersion = res.check.latestVersion;
            ctx.emit("updater:updated", {
              fromVersion: res.check.currentVersion,
              toVersion: res.check.latestVersion,
              installMode: res.installMode,
              restartRequired: true
            });
          }
          return {
            ok: res.ok,
            updated: res.updated,
            installMode: res.installMode,
            message: res.message,
            warnings: res.warnings
          };
        },

        async getStatus() {
          const st = await getUpdateStatus(config.projectRoot);
          return {
            projectRoot: st.projectRoot,
            installMode: st.installMode,
            currentVersion: st.currentVersion,
            hasLockFile: st.hasLockFile,
            repo: st.repo,
            modules: st.modules,
            managedFileCount: st.managedFileCount,
            locallyModifiedFiles: st.locallyModifiedFiles,
            missingManagedFiles: st.missingManagedFiles,
            backupCount: st.backups.length
          };
        },

        async initFrameworkLock(projectRoot?: string) {
          const res = await initFrameworkLock({
            ...baseOpts,
            projectRoot: projectRoot ?? config.projectRoot
          });
          return {
            lockPath: res.lockPath,
            installMode: res.lock.installMode,
            version: res.lock.version,
            modules: res.lock.modules,
            matchedFileCount: res.discovery.matchedFileCount,
            skippedFrameworkFiles: res.discovery.skippedFrameworkFiles
          };
        },

        async rollback(backupId?: string) {
          const rb = await rollbackUpdate(config.projectRoot, backupId);
          return {
            rolledBack: rb.rolledBack,
            backupId: rb.backupId,
            message: rb.message
          };
        }
      };

      ctx.provide(UpdaterServiceKey, service);

      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/update",
            description:
              "检查 GitHub 新版本、按需更新框架子集或回滚（支持 --dry-run / --allow-major / --conflict=...）",
            usage: "/update [check|apply|status|init|rollback]",
            execute: async ({ args, cwd, io }) => {
              const sub = (args[0] ?? "check").toLowerCase();
              const showLines = (title: string, subtitle: string, lines: string[]): void => {
                if (dialog) {
                  dialog.openModal({
                    title,
                    subtitle,
                    size: "medium",
                    lines,
                    footerHint: "↑/↓ 滚动 · Esc 关闭"
                  });
                  return;
                }
                for (const line of lines) {
                  io.raw(line);
                }
              };

              if (sub === "status") {
                const status = await getUpdateStatus(config.projectRoot);
                showLines(
                  "LinCode 更新与框架子集状态 (/update status)",
                  `形态: ${status.installMode} · 当前 v${status.currentVersion}`,
                  formatUpdateStatusLines(status)
                );
                return;
              }

              if (sub === "init") {
                const res = await initFrameworkLock({
                  ...baseOpts,
                  projectRoot: config.projectRoot ?? cwd
                });
                const lines = [
                  `锁文件路径: ${res.lockPath ?? ".lincode/framework-lock.json"}`,
                  `安装形态: ${res.lock.installMode}`,
                  `基准版本: v${res.lock.version}`,
                  `订阅模块 (${res.lock.modules.length}): ${res.lock.modules.join(", ") || "(无)"}`,
                  `命中受管文件: ${res.discovery.matchedFileCount} 个`,
                  `跳过无关 LinCode 文件: ${res.discovery.skippedFrameworkFiles} 个`
                ];
                showLines("初始化框架子集锁文件 (/update init)", "已完成本地框架指纹扫描", lines);
                return;
              }

              if (sub === "rollback") {
                const backupId = args[1];
                const rb = await rollbackUpdate(config.projectRoot, backupId);
                const lines = [
                  rb.message,
                  ...(rb.restoredFiles.length > 0
                    ? [`已还原文件 (${rb.restoredFiles.length}):`, ...rb.restoredFiles.map((f) => `  - ${f}`)]
                    : []),
                  ...(rb.removedAddedFiles.length > 0
                    ? [
                        `已清理新增文件 (${rb.removedAddedFiles.length}):`,
                        ...rb.removedAddedFiles.map((f) => `  - ${f}`)
                      ]
                    : [])
                ];
                showLines(
                  "回滚框架更新 (/update rollback)",
                  rb.rolledBack ? "回滚成功" : "未执行回滚",
                  lines
                );
                return;
              }

              if (sub === "apply") {
                const dryRun = args.includes("--dry-run");
                const allowMajor = args.includes("--allow-major") || config.allowMajor === true;
                const conflictArg = args.find((a) => a.startsWith("--conflict="));
                const rawConflict = conflictArg?.slice("--conflict=".length);
                const conflictStrategy =
                  rawConflict && VALID_CONFLICT_STRATEGIES.has(rawConflict as UpdaterConflictStrategy)
                    ? (rawConflict as UpdaterConflictStrategy)
                    : config.conflictStrategy;
                const targetArg = args.find((a) => a.startsWith("--target="));
                const targetVersion = targetArg?.slice("--target=".length).trim() || undefined;
                const methodArg = args.find((a) => a.startsWith("--method="));
                const rawMethod = methodArg?.slice("--method=".length).trim();
                const method =
                  rawMethod && VALID_METHODS.has(rawMethod as UpdaterMethodOverride)
                    ? (rawMethod as UpdaterMethodOverride)
                    : undefined;

                const res = await runUpdate({
                  ...baseOpts,
                  targetVersion,
                  method,
                  dryRun,
                  allowMajor,
                  conflictStrategy,
                  verifyTypecheck: true
                });
                if (res.updated && res.check.latestVersion) {
                  sessionInstalledVersion = res.check.latestVersion;
                  ctx.emit("updater:updated", {
                    fromVersion: res.check.currentVersion,
                    toVersion: res.check.latestVersion,
                    installMode: res.installMode,
                    restartRequired: true
                  });
                }
                const lines = formatUpdateResultLines(res);
                if (res.updated) {
                  lines.push("提示: 更新已落盘，重启 LinCode 后立即加载最新版本。");
                }
                showLines(
                  dryRun ? "更新变更预览 (/update apply --dry-run)" : "执行框架更新 (/update apply)",
                  res.ok ? (res.updated ? "更新成功" : "无需更改") : "更新未完成",
                  lines
                );
                return;
              }

              const check = await checkForUpdates({ ...baseOpts, forceCheck: true });
              const lines = formatUpdateCheckLines(check);
              if (sessionInstalledVersion && check.latestVersion === sessionInstalledVersion) {
                lines.push(`已就绪: 本次会话已安装 v${sessionInstalledVersion}，请重启 LinCode 使新版本生效。`);
              } else if (check.ok && check.hasUpdate && check.latestVersion) {
                ctx.emit("updater:available", {
                  currentVersion: check.currentVersion,
                  latestVersion: check.latestVersion,
                  targetTag: check.targetTag,
                  installMode: check.installMode,
                  releaseUrl: check.releaseUrl
                });
              }
              showLines(
                "检查 LinCode 更新 (/update)",
                sessionInstalledVersion && check.latestVersion === sessionInstalledVersion
                  ? `已安装 v${sessionInstalledVersion}（待重启）`
                  : check.hasUpdate
                    ? `发现新版本 v${check.latestVersion}`
                    : `当前 v${check.currentVersion}`,
                lines
              );
            }
          })
        );
      }
    }
  };
}
