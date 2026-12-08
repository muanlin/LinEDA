/**
 * LinEDA - 命令管理器插件 (commands / CommandManager)
 *
 * 统一负责全部斜杠命令的注册、发现检索（支持主名、别名与描述匹配）、
 * 规范化分发执行以及跨端控制动作（none / clear / exit）返回，
 * 配合 PluginScope 与 ctx.onDispose 实现动态/外部插件命令的自动注册与卸载清理。
 */

import { resolve } from "node:path";
import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  type CommandExecutionResult,
  type CommandRegistry,
  type SlashCommandDefinition,
  type SlashCommandIo,
  type SlashCommandOutcomeAction
} from "../contracts/services.ts";
import {
  loadCustomMarkdownCommands,
  renderCustomCommandTemplate
} from "../context/custom-commands.ts";
import {
  generateStarterLinedaMd,
  writeStarterLinedaMd
} from "../context/project-init.ts";
import { formatDoctorReportLines, runDoctorDiagnostics } from "../diagnostics/doctor.ts";

export interface CommandsPluginConfig {
  workspaceDir?: string | undefined;
}

function normalizeCommandName(name: string): string {
  const trimmed = name.trim().toLowerCase();
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function scoreCommandMatch(cmd: SlashCommandDefinition, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (q === "" || q === "/") {
    return 1;
  }
  const normalizedQ = q.startsWith("/") ? q : `/${q}`;
  const bareQ = normalizedQ.slice(1);

  if (cmd.name === normalizedQ) {
    return 100;
  }
  if ((cmd.aliases ?? []).some((a) => a === normalizedQ)) {
    return 90;
  }
  if (cmd.name.startsWith(normalizedQ)) {
    return 80;
  }
  if ((cmd.aliases ?? []).some((a) => a.startsWith(normalizedQ))) {
    return 70;
  }
  if (cmd.name.includes(bareQ)) {
    return 50;
  }
  if ((cmd.aliases ?? []).some((a) => a.includes(bareQ))) {
    return 40;
  }
  if (cmd.description.toLowerCase().includes(bareQ)) {
    return 20;
  }
  return 0;
}

export function createCommandsPlugin(): PluginDefinition<CommandsPluginConfig> {
  return {
    id: "commands",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [CommandRegistryKey],
    optionalRequires: [DialogServiceKey],

    validateConfig(raw: unknown): CommandsPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      return {
        workspaceDir:
          typeof r["workspaceDir"] === "string" && r["workspaceDir"].trim() !== ""
            ? resolve(r["workspaceDir"])
            : undefined
      };
    },

    async activate(ctx, config) {
      const dialog = ctx.getOptional(DialogServiceKey);
      const workspaceDir = config.workspaceDir ?? process.cwd();
      const primary = new Map<string, SlashCommandDefinition>();
      const aliasToPrimary = new Map<string, string>();

      const registry: CommandRegistry = {
        register(command: SlashCommandDefinition): Disposer {
          const normName = normalizeCommandName(command.name);
          if (normName === "/") {
            throw new Error("斜杠命令名称不能为空");
          }
          if (primary.has(normName) || aliasToPrimary.has(normName)) {
            throw new Error(`斜杠命令 '${normName}' 已被注册`);
          }

          const normAliases = (command.aliases ?? []).map(normalizeCommandName);
          for (const alias of normAliases) {
            if (primary.has(alias) || aliasToPrimary.has(alias) || alias === normName) {
              throw new Error(`斜杠命令别名 '${alias}' 与已有命令冲突`);
            }
          }

          const stored: SlashCommandDefinition = {
            ...command,
            name: normName,
            aliases: normAliases
          };
          primary.set(normName, stored);
          for (const alias of normAliases) {
            aliasToPrimary.set(alias, normName);
          }

          return () => {
            if (primary.get(normName) === stored) {
              primary.delete(normName);
              for (const alias of normAliases) {
                if (aliasToPrimary.get(alias) === normName) {
                  aliasToPrimary.delete(alias);
                }
              }
            }
          };
        },

        list(): SlashCommandDefinition[] {
          return Array.from(primary.values());
        },

        search(query: string): SlashCommandDefinition[] {
          const q = query.trim();
          if (q === "" || q === "/") {
            return Array.from(primary.values());
          }
          const scored: Array<{ cmd: SlashCommandDefinition; score: number }> = [];
          for (const cmd of primary.values()) {
            const score = scoreCommandMatch(cmd, q);
            if (score > 0) {
              scored.push({ cmd, score });
            }
          }
          scored.sort((a, b) => b.score - a.score || a.cmd.name.localeCompare(b.cmd.name));
          return scored.map((item) => item.cmd);
        },

        get(name: string): SlashCommandDefinition | undefined {
          const norm = normalizeCommandName(name);
          const target = primary.get(norm);
          if (target) {
            return target;
          }
          const resolved = aliasToPrimary.get(norm);
          return resolved ? primary.get(resolved) : undefined;
        },

        async executeWithResult(
          rawLine: string,
          cwd: string,
          io: SlashCommandIo
        ): Promise<CommandExecutionResult> {
          const trimmed = rawLine.trim();
          if (!trimmed.startsWith("/")) {
            return { handled: false, action: "none" };
          }
          const spaceIdx = trimmed.search(/\s/);
          const cmdName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
          const rawArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
          const args = rawArgs === "" ? [] : rawArgs.split(/\s+/);

          const cmd = registry.get(cmdName);
          if (!cmd) {
            return { handled: false, action: "none" };
          }

          const outcome = await cmd.execute({ args, rawArgs, cwd, io });
          if (
            typeof outcome === "object" &&
            outcome !== null &&
            outcome.action === "prompt" &&
            typeof outcome.prompt === "string"
          ) {
            return { handled: true, action: "prompt", prompt: outcome.prompt };
          }
          const action: SlashCommandOutcomeAction =
            outcome === "exit" || outcome === "clear" ? outcome : "none";
          return { handled: true, action };
        },

        async execute(rawLine: string, cwd: string, io: SlashCommandIo): Promise<boolean> {
          const res = await registry.executeWithResult(rawLine, cwd, io);
          return res.handled;
        }
      };

      ctx.provide(CommandRegistryKey, registry);

      ctx.onDispose(
        registry.register({
          name: "/doctor",
          description: "执行环境、API Key 与工作区配置安全自检",
          usage: "/doctor",
          execute: async ({ cwd, io }) => {
            const report = await runDoctorDiagnostics({ workspaceDir: cwd });
            const lines = formatDoctorReportLines(report);
            if (dialog) {
              dialog.openModal({
                title: "环境与配置自检 (/doctor)",
                subtitle: report.ok ? "关键运行条件正常" : "存在配置或环境告警，请核查以下条目",
                size: "medium",
                lines,
                footerHint: "↑/↓ 滚动 · Esc 关闭"
              });
              return;
            }
            for (const line of lines) {
              io.raw(line);
            }
          }
        })
      );

      let customDisposers: Disposer[] = [];
      const disposeCustomCommands = (): void => {
        for (let i = customDisposers.length - 1; i >= 0; i -= 1) {
          customDisposers[i]!();
        }
        customDisposers = [];
      };
      ctx.onDispose(disposeCustomCommands);

      const reloadCustomCommands = async (dir: string): Promise<{ loaded: string[]; skipped: string[] }> => {
        disposeCustomCommands();
        const specs = await loadCustomMarkdownCommands(dir);
        const loaded: string[] = [];
        const skipped: string[] = [];
        for (const spec of specs) {
          if (registry.get(spec.name)) {
            skipped.push(`${spec.name} (与已有命令冲突，跳过 ${spec.sourceRelPath})`);
            continue;
          }
          const disposer = registry.register({
            name: spec.name,
            description: spec.description,
            usage: spec.usage,
            category: "custom",
            execute: ({ args, rawArgs }) => ({
              action: "prompt",
              prompt: renderCustomCommandTemplate(spec.template, args, rawArgs)
            })
          });
          customDisposers.push(disposer);
          loaded.push(spec.name);
        }
        return { loaded, skipped };
      };

      const initialCustom = await reloadCustomCommands(workspaceDir);
      for (const msg of initialCustom.skipped) {
        ctx.logger.warn(msg);
      }

      ctx.onDispose(
        registry.register({
          name: "/commands",
          description: "列出或重载工作区 .lineda/commands/*.md 自定义命令",
          usage: "/commands [reload]",
          execute: async ({ args, cwd, io }) => {
            if (args[0]?.toLowerCase() === "reload") {
              const res = await reloadCustomCommands(workspaceDir);
              io.info(
                res.loaded.length > 0
                  ? `已重新加载 ${res.loaded.length} 个自定义命令: ${res.loaded.join(", ")}`
                  : "未在 .lineda/commands/*.md 发现可加载的自定义命令。"
              );
              for (const warnMsg of res.skipped) {
                io.warn(warnMsg);
              }
              return;
            }
            const customSpecs = await loadCustomMarkdownCommands(cwd || workspaceDir);
            if (dialog) {
              if (customSpecs.length === 0) {
                dialog.openModal({
                  title: "工作区自定义斜杠命令 (/commands)",
                  subtitle: "共 0 个模板 (.lineda/commands/*.md)",
                  size: "medium",
                  lines: [
                    "当前工作区未发现自定义斜杠命令模板。",
                    "可在 `.lineda/commands/<name>.md` 创建 Markdown 模板（支持 $ARGUMENTS / $1..$9 替换），",
                    "随后运行 `/commands reload` 即时加载生效。"
                  ],
                  footerHint: "Esc 关闭"
                });
                return;
              }
              dialog.openModal({
                title: "工作区自定义斜杠命令 (/commands)",
                subtitle: `共 ${customSpecs.length} 个模板 (.lineda/commands/*.md)`,
                searchable: true,
                size: "medium",
                items: customSpecs.map((item) => ({
                  id: item.name,
                  label: item.usage,
                  description: item.description,
                  badge: item.sourceRelPath
                })),
                footerHint: "↑/↓ 选择 · Enter 预览模板 · Esc 关闭",
                onSelect: (selected) => {
                  const spec = customSpecs.find((s) => s.name === selected.id);
                  if (!spec) {
                    return;
                  }
                  const openDetail = dialog.pushModal ?? dialog.openModal;
                  openDetail({
                    title: `${spec.name} · ${spec.sourceRelPath}`,
                    size: "medium",
                    lines: [
                      `用法: ${spec.usage}`,
                      `说明: ${spec.description}`,
                      "",
                      "── 模板正文 ──────────────────────────",
                      ...spec.template.split("\n")
                    ],
                    footerHint: "Esc 返回列表"
                  });
                }
              });
              return;
            }
            if (customSpecs.length === 0) {
              io.info("当前未发现自定义命令。可在 `.lineda/commands/<name>.md` 创建模板并使用 `/commands reload` 重载。");
              return;
            }
            io.raw(`自定义命令 (${customSpecs.length}):`);
            for (const item of customSpecs) {
              io.raw(`  ${item.usage.padEnd(20)} ${item.description} (${item.sourceRelPath})`);
            }
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "/init",
          description: "预览或生成工作区 LINEDA.md 规范模板",
          usage: "/init [--write] [--force]",
          execute: async ({ args, cwd, io }) => {
            const targetDir = cwd || workspaceDir;
            const force = args.includes("--force");
            const shouldWrite = force || args.includes("--write");
            if (shouldWrite) {
              const result = await writeStarterLinedaMd(targetDir, { force });
              if (result.written) {
                io.info(`已生成 ${result.path}`);
              } else {
                io.warn(`工作区已存在 LINEDA.md (${result.path})，如需覆盖请运行 /init --force`);
              }
              return;
            }
            const preview = await generateStarterLinedaMd(targetDir);
            if (dialog) {
              dialog.openModal({
                title: "初始化工作区规范 (/init)",
                subtitle: `目标路径: ${resolve(targetDir, "LINEDA.md")}`,
                size: "medium",
                lines: [
                  "── LINEDA.md 预览 ──────────────────────",
                  ...preview.trimEnd().split("\n")
                ],
                footerHint: "Esc 关闭 · 运行 /init --write 或 /init --force 写入"
              });
              return;
            }
            io.raw(preview.trimEnd());
            io.info("以上为 LINEDA.md 预览；运行 `/init --write` 写入文件（已存在时使用 `--force`）。");
          }
        })
      );
    }
  };
}
