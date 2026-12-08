/**
 * LinEDA - 独立模型切换插件 (model-switcher)
 *
 * 依赖 ModelProviderKey 作为初始模型来源，向容器提供 ModelSwitcherKey，
 * 并向 CommandRegistry（若已装配）注册 `/models` 命令，支持在交互弹窗或
 * 命令行下按提供商分组切换运行时模型（通过 `model:switched` 事件广播）。
 */

import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import type { ModelCatalogEntry, ModelProvider, ThinkingLevel } from "../contracts/model.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  ModelProviderKey,
  ModelSwitcherKey,
  type DialogOption,
  type DialogService,
  type ModalSpec,
  type ModelSwitcherService,
  type SlashCommandIo
} from "../contracts/services.ts";
import { ModelCatalog } from "../model/model-catalog.ts";

function formatThinkingOptionLabel(level: ThinkingLevel | undefined): string {
  switch (level) {
    case "enabled":
      return "开启";
    case "disabled":
      return "关闭";
    case "low":
      return "低";
    case "medium":
      return "中";
    case "high":
      return "高";
    default:
      return "默认";
  }
}

export function buildThinkingModalSpec(
  switcher: ModelSwitcherService,
  entry: ModelCatalogEntry,
  dialog?: DialogService,
  io?: SlashCommandIo,
  isSubmenu = false
): ModalSpec {
  const supported = entry.thinkingLevels ?? [];
  const currentModel = switcher.getCurrentModel();
  const activeLevel = entry.active ? currentModel.thinkingLevel : entry.thinking;
  const choices: Array<ThinkingLevel | undefined> = [undefined, ...supported];

  const items: DialogOption[] = choices.map((level) => {
    const label = formatThinkingOptionLabel(level);
    const isCurrent = level === activeLevel;
    return {
      id: level ?? "__default__",
      label,
      description: level === undefined ? "使用模型默认配置" : undefined,
      badge: isCurrent ? "✓ 当前" : undefined
    };
  });

  return {
    title: "思考强度 (Thinking effort)",
    subtitle: `${entry.providerLabel} · ${entry.model}`,
    size: "compact",
    searchable: false,
    items,
    footerHint: isSubmenu ? "↑/↓ 选择 · Enter 确认 · Esc 返回" : "↑/↓ 选择 · Enter 确认 · Esc 关闭",
    onSelect: (selected) => {
      const targetLevel =
        selected.id === "__default__" ? null : (selected.id as ThinkingLevel);
      try {
        const switched = switcher.switchModel(entry.id, targetLevel);
        dialog?.closeModal();
        io?.info(
          `已切换模型为 '${switched.provider.name}'（思考强度: ${formatThinkingOptionLabel(switched.provider.thinkingLevel)}）。`
        );
      } catch (err: unknown) {
        dialog?.updateModal({
          statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }
  };
}

function formatCompactModelLabel(model: string): string {
  const lower = model.toLowerCase();
  if (
    lower === "deepseek-flash" ||
    lower === "deepseek-v4-flash" ||
    lower === "deepseek-v4.1-flash" ||
    lower === "deepseek-v4-flash-vision-exp"
  ) {
    return "DeepSeek-V4.1-Flash-1017";
  }
  if (lower === "deepseek-v4-pro") {
    return "DeepSeek-V4-Pro-0813";
  }
  return model
    .replace(/-\d{8}$/, "")
    .replace(/-latest$/, "")
    .replace(/^claude-3-7-/, "claude-3.7-")
    .replace(/^claude-3-5-/, "claude-3.5-");
}

function buildModelsItems(entries: readonly ModelCatalogEntry[]): DialogOption[] {
  const items: DialogOption[] = [];
  let lastProvider = "";

  for (const entry of entries) {
    if (entry.providerLabel !== lastProvider) {
      if (items.length > 0) {
        items.push({ id: `__spacer_${entry.providerLabel}`, label: "", isHeader: true });
      }
      items.push({
        id: `__header_${entry.providerLabel}`,
        label: entry.providerLabel,
        isHeader: true
      });
      lastProvider = entry.providerLabel;
    }

    const hasThinking = (entry.thinkingLevels?.length ?? 0) > 0;
    const badge = entry.active
      ? hasThinking
        ? "✓ 当前 ›"
        : "✓ 当前"
      : entry.configured
        ? hasThinking
          ? "就绪 ›"
          : "就绪"
        : "需 Key";

    items.push({
      id: entry.id,
      label: formatCompactModelLabel(entry.model),
      description: entry.description,
      badge
    });
  }

  return items;
}

export function buildApiKeyModalSpec(
  switcher: ModelSwitcherService,
  entry: ModelCatalogEntry,
  dialog: DialogService,
  io?: SlashCommandIo,
  continueSwitchAfterSave = false
): ModalSpec {
  const envName = entry.envNames[0] ?? "API_KEY";
  const masked = switcher.getMaskedApiKey?.(envName);

  return {
    title: `设置 ${entry.providerLabel} API Key`,
    subtitle: `${envName} · ${masked ? `当前: ${masked}` : "当前: 未配置"}`,
    size: "compact",
    inputPlaceholder: `输入或粘贴 ${envName}...`,
    maskInput: true,
    footerHint: "Enter 保存 · Esc 返回",
    onSubmitInput: (rawValue) => {
      const clean = rawValue.trim();
      if (clean === "") {
        dialog.updateModal({ statusMessage: "✗ API Key 不能为空" });
        return;
      }
      try {
        const res = switcher.setApiKey?.(envName, clean);
        if (continueSwitchAfterSave) {
          const refreshed = switcher.listEntries().find((e) => e.id === entry.id) ?? entry;
          if ((refreshed.thinkingLevels?.length ?? 0) > 0 && dialog.pushModal) {
            dialog.popModal?.();
            dialog.pushModal(buildThinkingModalSpec(switcher, refreshed, dialog, io, true));
            return;
          }
          switcher.switchModel(entry.id);
          dialog.closeModal();
          return;
        }

        const updatedEntries = switcher.listEntries();
        dialog.popModal?.();
        dialog.updateModal({
          items: buildModelsItems(updatedEntries),
          statusMessage: res?.reloadedActive
            ? `✓ 已更新 ${envName} 并重载当前模型`
            : `✓ 已保存 ${envName}`
        });
      } catch (err: unknown) {
        dialog.updateModal({
          statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }
  };
}

export function buildModelsModalSpec(
  switcher: ModelSwitcherService,
  dialog?: DialogService,
  io?: SlashCommandIo
): ModalSpec {
  const entries = switcher.listEntries();
  const items = buildModelsItems(entries);

  const findEntry = (id: string): ModelCatalogEntry | undefined =>
    switcher.listEntries().find((e) => e.id === id);

  return {
    title: "切换模型与提供商 (Models)",
    subtitle: `共 ${entries.length} 个模型`,
    size: "medium",
    searchable: true,
    items,
    actions: [{ key: "set_key", label: "ctrl+k 更换Key" }],
    footerHint: "↑/↓ 选择 · Enter 切换 · Ctrl+K 改Key · Esc 关闭",
    onAction: (actionKey, selected) => {
      if (actionKey !== "set_key" || !dialog || selected.isHeader) {
        return;
      }
      const entry = findEntry(selected.id);
      if (!entry || entry.envNames.length === 0) {
        dialog.updateModal({ statusMessage: "当前模型无需配置 API Key" });
        return;
      }
      const push = dialog.pushModal ?? dialog.openModal;
      push(buildApiKeyModalSpec(switcher, entry, dialog, io, false));
    },
    onSelect: (selected) => {
      if (selected.isHeader) {
        return;
      }
      const entry = findEntry(selected.id);
      if (entry && !entry.configured && entry.envNames.length > 0 && dialog?.pushModal) {
        dialog.pushModal(buildApiKeyModalSpec(switcher, entry, dialog, io, true));
        return;
      }
      if (entry && (entry.thinkingLevels?.length ?? 0) > 0 && entry.configured && dialog?.pushModal) {
        dialog.pushModal(buildThinkingModalSpec(switcher, entry, dialog, io, true));
        return;
      }
      try {
        const switched = switcher.switchModel(selected.id);
        dialog?.closeModal();
        io?.info(`已切换模型为 '${switched.provider.name}'。`);
      } catch (err: unknown) {
        dialog?.updateModal({
          statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }
  };
}

export function createModelSwitcherPlugin(): PluginDefinition {
  return {
    id: "model-switcher",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ModelProviderKey],
    optionalRequires: [CommandRegistryKey, DialogServiceKey],
    provides: [ModelSwitcherKey],

    activate(ctx) {
      const initialModel = ctx.get(ModelProviderKey);
      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);
      const catalog = new ModelCatalog(initialModel);
      const listeners = new Set<(provider: ModelProvider) => void>();

      const service: ModelSwitcherService = {
        getCurrentModel() {
          return catalog.getCurrentProvider();
        },
        listEntries() {
          return catalog.listEntries();
        },
        switchModel(target: string, thinkingLevel?: ThinkingLevel | null) {
          const result = catalog.switchModel(target, thinkingLevel);
          for (const listener of [...listeners]) {
            try {
              listener(result.provider);
            } catch {
              // 观察者异常不阻断切换流程
            }
          }
          void ctx
            .emit("model:switched", {
              provider: result.provider,
              name: result.provider.name,
              presetId: result.entry.id,
              thinkingLevel: result.provider.thinkingLevel
            })
            .catch(() => {});
          return result;
        },
        getSupportedThinkingLevels(presetId?: string) {
          return catalog.getSupportedThinkingLevels(presetId);
        },
        setThinkingLevel(level?: ThinkingLevel) {
          const result = catalog.setThinkingLevel(level);
          for (const listener of [...listeners]) {
            try {
              listener(result.provider);
            } catch {
              // 观察者异常不阻断切换流程
            }
          }
          void ctx
            .emit("model:switched", {
              provider: result.provider,
              name: result.provider.name,
              presetId: result.entry.id,
              thinkingLevel: result.provider.thinkingLevel
            })
            .catch(() => {});
          return result;
        },
        setApiKey(envName: string, apiKey: string) {
          const res = catalog.setApiKey(envName, apiKey);
          if (res.reloadedActive) {
            const current = catalog.getCurrentProvider();
            for (const listener of [...listeners]) {
              try {
                listener(current);
              } catch {
                // 观察者异常不阻断更新流程
              }
            }
            void ctx
              .emit("model:switched", {
                provider: current,
                name: current.name,
                presetId: catalog.getCurrentId(),
                thinkingLevel: current.thinkingLevel
              })
              .catch(() => {});
          }
          return res;
        },
        getMaskedApiKey(envName: string) {
          return catalog.getMaskedApiKey(envName);
        },
        onChange(listener: (provider: ModelProvider) => void): Disposer {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        }
      };

      ctx.provide(ModelSwitcherKey, service);
      ctx.onDispose(() => {
        listeners.clear();
      });

      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/models",
            aliases: ["/model"],
            description: "切换模型与提供商",
            usage: "/models [模型ID]",
            execute: ({ rawArgs, io }) => {
              const target = rawArgs.trim();
              if (target !== "") {
                try {
                  const res = service.switchModel(target);
                  io.info(`已切换模型为 '${res.provider.name}'。`);
                } catch (err: unknown) {
                  io.error(err instanceof Error ? err.message : String(err));
                }
                return;
              }

              if (dialog) {
                dialog.openModal(buildModelsModalSpec(service, dialog, io));
                return;
              }

              const entries = service.listEntries();
              io.raw("");
              io.raw(`可用提供商与模型 (当前: ${service.getCurrentModel().name}):`);
              let lastProvider = "";
              for (const entry of entries) {
                if (entry.providerLabel !== lastProvider) {
                  io.raw(`  [${entry.providerLabel}]`);
                  lastProvider = entry.providerLabel;
                }
                const mark = entry.active ? "*" : " ";
                const status = entry.configured
                  ? "就绪"
                  : `需 ${entry.envNames[0] ?? "API_KEY"}`;
                io.raw(`    ${mark} ${entry.id}  (${status})  ${entry.description}`);
              }
              io.raw("  用法: /models <模型ID>（例如 /models deepseek/deepseek-chat）");
              io.raw("");
            }
          })
        );

        ctx.onDispose(
          commands.register({
            name: "/thinking",
            aliases: ["/think"],
            description: "调整模型思考强度",
            usage: "/thinking [档位]",
            execute: ({ rawArgs, io }) => {
              const activeEntry = service.listEntries().find((e) => e.active);
              if (!activeEntry || (activeEntry.thinkingLevels?.length ?? 0) === 0) {
                io.info(`当前模型 '${service.getCurrentModel().name}' 不支持调整思考强度（显示为默认）。`);
                return;
              }
              const arg = rawArgs.trim().toLowerCase();
              if (arg !== "") {
                const mapped: ThinkingLevel | undefined =
                  arg === "on" || arg === "enable" || arg === "enabled" || arg === "开启"
                    ? "enabled"
                    : arg === "off" || arg === "disable" || arg === "disabled" || arg === "关闭"
                      ? "disabled"
                      : arg === "default" || arg === "默认"
                        ? undefined
                        : (arg as ThinkingLevel);
                if (
                  arg !== "default" &&
                  arg !== "默认" &&
                  (!mapped || !activeEntry.thinkingLevels?.includes(mapped))
                ) {
                  const allowedLabels = [
                    "默认",
                    ...(activeEntry.thinkingLevels ?? []).map((lvl) => formatThinkingOptionLabel(lvl))
                  ].join(" / ");
                  io.warn(`无效档位 '${rawArgs.trim()}'，可选: ${allowedLabels}`);
                  return;
                }
                const switched = service.setThinkingLevel!(mapped);
                io.info(
                  `已设置思考强度为 '${formatThinkingOptionLabel(switched.provider.thinkingLevel)}'。`
                );
                return;
              }
              if (dialog) {
                dialog.openModal(buildThinkingModalSpec(service, activeEntry, dialog, io, false));
                return;
              }
              io.info(
                `当前思考强度: ${formatThinkingOptionLabel(service.getCurrentModel().thinkingLevel)}（用法: /thinking 默认|开启|关闭）`
              );
            }
          })
        );
      }
    }
  };
}
