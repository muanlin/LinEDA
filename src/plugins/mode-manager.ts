/**
 * LinEDA - 运行模式管理插件 (mode-manager)
 *
 * 参考 OpenCode 的 Plan / Build 双模式设计：
 * - plan: 只读分析与方案规划模式（禁止修改文件、插件、客户端或执行终端命令）
 * - build: 开发与构建模式（允许修改代码、新建/修改本地插件、更新配置与执行受控终端命令）
 */

import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  ModeServiceKey,
  PermissionServiceKey,
  type DialogOption,
  type ModeService,
  type PermissionPolicyMode,
  type PermissionService,
  type RuntimeMode
} from "../contracts/services.ts";

export interface ModeManagerConfig {
  defaultMode: RuntimeMode;
  defaultPermission: PermissionPolicyMode;
}

const PERMISSION_ORDER: readonly PermissionPolicyMode[] = [
  "ask",
  "auto-safe",
  "allow-all",
  "deny-all"
];

const MODE_DESCRIPTIONS: Record<RuntimeMode, string> = {
  plan: "Plan 模式：只读分析、代码检索与方案规划（禁止修改文件、插件与执行终端命令）。",
  build: "Build 模式：开发与构建模式，允许修改文件、新建/修改本地插件、客户端与执行受控终端命令。"
};

const PERMISSION_DESCRIPTIONS: Record<PermissionPolicyMode, string> = {
  ask: "每次询问：Build 模式下所有文件修改、插件脚手架与终端命令均需人工确认。",
  "auto-safe": "自动审批：安全写入、插件脚手架与只读/测试类命令自动放行，其余命令需人工确认。",
  "allow-all": "全部允许：除高危破坏性命令外自动放行全部 Build 工具，无需逐次弹窗确认。",
  "deny-all": "严格拦截：仅放行只读工具，拦截所有文件写入、脚手架与终端命令。"
};

function isValidPermissionMode(value: unknown): value is PermissionPolicyMode {
  return value === "ask" || value === "auto-safe" || value === "allow-all" || value === "deny-all";
}

export function createModeManagerPlugin(): PluginDefinition<ModeManagerConfig> {
  return {
    id: "mode-manager",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    optionalRequires: [CommandRegistryKey, DialogServiceKey],
    provides: [ModeServiceKey, PermissionServiceKey],

    validateConfig(raw: unknown): ModeManagerConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const defaultMode: RuntimeMode = r["defaultMode"] === "plan" ? "plan" : "build";
      const defaultPermission: PermissionPolicyMode = isValidPermissionMode(r["defaultPermission"])
        ? r["defaultPermission"]
        : "allow-all";
      return { defaultMode, defaultPermission };
    },

    activate(ctx, config) {
      let currentMode: RuntimeMode = config.defaultMode;
      let currentPermission: PermissionPolicyMode = config.defaultPermission;
      const listeners = new Set<(mode: RuntimeMode) => void>();
      const permissionListeners = new Set<(mode: PermissionPolicyMode) => void>();

      const notify = (prev: RuntimeMode, next: RuntimeMode): void => {
        if (prev === next) {
          return;
        }
        for (const listener of [...listeners]) {
          try {
            listener(next);
          } catch {
            // 观察者异常不阻断模式切换
          }
        }
        void ctx.emit("runtime:mode:changed", { previousMode: prev, mode: next }).catch(() => {});
      };

      const notifyPermission = (
        prev: PermissionPolicyMode,
        next: PermissionPolicyMode
      ): void => {
        if (prev === next) {
          return;
        }
        for (const listener of [...permissionListeners]) {
          try {
            listener(next);
          } catch {
            // 观察者异常不阻断权限档位切换
          }
        }
        void ctx
          .emit("runtime:permission:changed", { previousPermission: prev, permissionMode: next })
          .catch(() => {});
      };

      const service: ModeService = {
        getMode(): RuntimeMode {
          return currentMode;
        },

        setMode(mode: RuntimeMode): void {
          if (mode !== "plan" && mode !== "build") {
            throw new Error(`非法运行模式 '${String(mode)}'，仅支持 'plan' 或 'build'`);
          }
          const prev = currentMode;
          currentMode = mode;
          notify(prev, currentMode);
        },

        toggleMode(): RuntimeMode {
          const next: RuntimeMode = currentMode === "plan" ? "build" : "plan";
          service.setMode(next);
          return next;
        },

        onChange(listener: (mode: RuntimeMode) => void): Disposer {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },

        getModeDescription(mode: RuntimeMode = currentMode): string {
          return MODE_DESCRIPTIONS[mode];
        }
      };

      const permissionService: PermissionService = {
        getPermissionMode(): PermissionPolicyMode {
          return currentPermission;
        },

        setPermissionMode(mode: PermissionPolicyMode): void {
          if (!isValidPermissionMode(mode)) {
            throw new Error(
              `非法权限档位 '${String(mode)}'，仅支持 ask | auto-safe | allow-all | deny-all`
            );
          }
          const prev = currentPermission;
          currentPermission = mode;
          notifyPermission(prev, currentPermission);
        },

        cyclePermissionMode(): PermissionPolicyMode {
          const idx = PERMISSION_ORDER.indexOf(currentPermission);
          const next = PERMISSION_ORDER[(idx + 1) % PERMISSION_ORDER.length]!;
          permissionService.setPermissionMode(next);
          return next;
        },

        onChange(listener: (mode: PermissionPolicyMode) => void): Disposer {
          permissionListeners.add(listener);
          return () => {
            permissionListeners.delete(listener);
          };
        },

        getPermissionDescription(mode: PermissionPolicyMode = currentPermission): string {
          return PERMISSION_DESCRIPTIONS[mode];
        }
      };

      ctx.provide(ModeServiceKey, service);
      ctx.provide(PermissionServiceKey, permissionService);
      ctx.onDispose(() => {
        listeners.clear();
        permissionListeners.clear();
      });

      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);
      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/perm",
            aliases: ["/permission"],
            description: "查看或切换权限档位",
            usage: "/perm [档位]",
            execute(cmdCtx) {
              const arg = (cmdCtx.args[0] ?? "").trim().toLowerCase();
              if (arg === "") {
                if (dialog) {
                  const labels: Record<PermissionPolicyMode, string> = {
                    ask: "每次询问",
                    "auto-safe": "自动审批",
                    "allow-all": "全部允许",
                    "deny-all": "严格拦截"
                  };
                  const shortDescriptions: Record<PermissionPolicyMode, string> = {
                    ask: "写入、脚手架与命令均需确认",
                    "auto-safe": "安全写入与只读命令自动放行",
                    "allow-all": "除高危命令外全部自动放行",
                    "deny-all": "仅放行只读工具，拦截修改"
                  };
                  const items: DialogOption[] = PERMISSION_ORDER.map((mode) => ({
                    id: mode,
                    label: labels[mode],
                    description: shortDescriptions[mode],
                    badge: mode === currentPermission ? "✓ 当前" : undefined
                  }));
                  dialog.openModal({
                    title: "权限档位",
                    searchable: false,
                    items,
                    footerHint: "↑/↓ 选择 · Enter 切换 · Esc 关闭",
                    onSelect(selected) {
                      if (isValidPermissionMode(selected.id)) {
                        permissionService.setPermissionMode(selected.id);
                        dialog.closeModal();
                      }
                    }
                  });
                  return;
                }
                cmdCtx.io.info(
                  `当前权限档位: ${currentPermission} (可用 /perm <ask|auto-safe|allow-all|deny-all|next> 或点击右下角切换)`
                );
                return;
              }
              if (arg === "next" || arg === "cycle") {
                const next = permissionService.cyclePermissionMode();
                cmdCtx.io.info(
                  `已切换权限档位为 ${next}: ${permissionService.getPermissionDescription(next)}`
                );
                return;
              }
              if (isValidPermissionMode(arg)) {
                permissionService.setPermissionMode(arg);
                cmdCtx.io.info(
                  `已切换权限档位为 ${arg}: ${permissionService.getPermissionDescription(arg)}`
                );
                return;
              }
              cmdCtx.io.warn(
                `未知权限档位 '${arg}'，请使用 ask、auto-safe、allow-all、deny-all 或 next。`
              );
            }
          })
        );
      }
    }
  };
}
