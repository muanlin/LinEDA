/**
 * LinEDA Official Plugin (cli-tui) - 内置斜杠命令处理器
 */

import { spawn } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import os from "node:os";
import { basename, join, resolve } from "node:path";
import { PLUGIN_API_VERSION } from "../../contracts/plugin.ts";
import type { Disposer } from "../../contracts/plugin.ts";
import { APP_VERSION } from "../../version.ts";
import type { ContentPart, ModelProvider } from "../../contracts/model.ts";
import {
  inferMimeTypeFromFilename,
  MAX_ATTACHMENTS_PER_MESSAGE
} from "../../context/attachments.ts";
import { resolveSafeExistingPath } from "../../core/shared/path-guard.ts";
import type {
  CommandRegistry,
  DialogService,
  FileChangeDiffRecord,
  ModalSpec,
  RuntimeMode,
  SessionService,
  SlashCommandIo,
  TaskPlanService,
  ToolRegistry
} from "../../contracts/services.ts";
import type { ToolDefinition } from "../../contracts/tool.ts";
import type { TuiRenderer } from "./renderer.ts";
import { displayWidth, padDisplayEnd } from "./ansi.ts";

export interface PendingAttachmentQueue {
  list(): readonly ContentPart[];
  add(part: ContentPart): void;
  clear(): void;
}

export interface SlashCommandContext {
  renderer: TuiRenderer;
  model: ModelProvider;
  tools: ToolRegistry;
  session: SessionService;
  commands?: CommandRegistry | undefined;
  dialog?: DialogService | undefined;
  taskPlan?: TaskPlanService | undefined;
  attachments?: PendingAttachmentQueue | undefined;
  mode?: RuntimeMode | undefined;
  cwd: string;
}

export interface SlashCommandItem {
  name: string;
  description: string;
  usage?: string | undefined;
}

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  { name: "/attach", description: "附带图片/文档（或 paste 粘贴剪贴板图片）", usage: "/attach <路径|paste|list|clear>" },
  { name: "/help", description: "诊断与环境信息", usage: "/help" },
  { name: "/tools", description: "查看已装配工具", usage: "/tools" },
  { name: "/keys", description: "查看快捷键面板", usage: "/keys" },
  { name: "/diff", description: "查看文件变更 Diff", usage: "/diff" },
  { name: "/clear", description: "清空当前会话", usage: "/clear" },
  { name: "/exit", description: "退出 LinEDA", usage: "/exit" }
];

const COMMAND_DISPLAY_ORDER: readonly string[] = [
  "/attach",
  "/models",
  "/thinking",
  "/sessions",
  "/new",
  "/fork",
  "/compact",
  "/tasks",
  "/diff",
  "/keys",
  "/help",
  "/clear",
  "/exit",
  "/trajectory",
  "/cost",
  "/doctor",
  "/update",
  "/init",
  "/hooks",
  "/commands",
  "/session",
  "/tools",
  "/plugins",
  "/mcp",
  "/rag",
  "/agents",
  "/perm"
];

function sortCommandsForDisplay(items: SlashCommandItem[]): SlashCommandItem[] {
  const rank = new Map(COMMAND_DISPLAY_ORDER.map((name, idx) => [name, idx]));
  return [...items].sort((a, b) => {
    const ra = rank.get(a.name) ?? 100;
    const rb = rank.get(b.name) ?? 100;
    return ra - rb;
  });
}

export function listAllSlashCommands(
  commands?: CommandRegistry,
  query?: string
): SlashCommandItem[] {
  if (query !== undefined) {
    const matched = commands ? commands.search(query) : [];
    const seen = new Set(matched.map((c) => c.name));
    const result: SlashCommandItem[] = matched.map((ext) => ({
      name: ext.name,
      description: ext.description,
      usage: ext.usage ?? ext.name
    }));
    const q = query.trim().toLowerCase();
    for (const item of BUILTIN_SLASH_COMMANDS) {
      if (!commands?.get(item.name) && !seen.has(item.name)) {
        if (q === "" || q === "/" || item.name.toLowerCase().includes(q)) {
          seen.add(item.name);
          result.push(item);
        }
      }
    }
    return q === "" || q === "/" ? sortCommandsForDisplay(result) : result;
  }

  const seen = new Set<string>();
  const result: SlashCommandItem[] = [];
  for (const item of BUILTIN_SLASH_COMMANDS) {
    const registered = commands?.get(item.name);
    if (!seen.has(item.name)) {
      seen.add(item.name);
      result.push(
        registered
          ? {
              name: registered.name,
              description: registered.description,
              usage: registered.usage ?? registered.name
            }
          : item
      );
    }
  }
  for (const ext of commands?.list() ?? []) {
    if (!seen.has(ext.name)) {
      seen.add(ext.name);
      result.push({
        name: ext.name,
        description: ext.description,
        usage: ext.usage ?? ext.name
      });
    }
  }
  return sortCommandsForDisplay(result);
}

export type SlashCommandOutcome = "handled" | "exit";

function formatBytesMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/**
 * 基础不可修改的核心运行时工具（对用户工具目录隐藏，防止误改核心能力）
 */
export const HIDDEN_CORE_TOOLS = new Set([
  "list_files",
  "read_file",
  "write_file",
  "edit_file",
  "delete_path",
  "glob",
  "grep",
  "update_plan",
  "run_command",
  "inspect_plugin_contracts",
  "scaffold_plugin",
  "validate_plugin",
  "mount_plugin"
]);

export function getVisibleTools(tools: ToolRegistry) {
  return tools.list().filter((t) => !HIDDEN_CORE_TOOLS.has(t.name));
}

const SYSTEM_TOOL_NAMES = new Set([
  "calculator",
  "list_files",
  "read_file",
  "write_file",
  "edit_file",
  "delete_path",
  "glob",
  "grep",
  "update_plan",
  "run_command",
  "inspect_plugin_contracts",
  "scaffold_plugin",
  "validate_plugin",
  "mount_plugin",
  "session_list",
  "session_search",
  "session_create",
  "session_switch",
  "session_fork",
  "session_export",
  "session_delete",
  "spawn_subagent",
  "run_subagents_parallel",
  "list_subagents",
  "cancel_subagent",
  "rag_search",
  "rag_reindex"
]);

const TOOL_SHORT_DESCRIPTIONS: Record<string, string> = {
  calculator: "基础四则运算",
  list_files: "列出目录文件",
  read_file: "读取工作区文件",
  write_file: "写入工作区文件",
  edit_file: "局部精确编辑文件",
  delete_path: "安全删除工作区文件或目录",
  glob: "按模式检索文件路径",
  grep: "正则搜索文件内容",
  update_plan: "更新任务拆解与进度",
  run_command: "执行受控终端命令",
  inspect_plugin_contracts: "查询插件契约与映射",
  scaffold_plugin: "生成插件脚手架",
  validate_plugin: "校验插件类型与契约",
  mount_plugin: "校验并热挂载插件",
  session_list: "列出所有会话",
  session_search: "按关键词查找会话",
  session_create: "新建唯一 ID 会话文件",
  session_switch: "切换或新建会话",
  session_fork: "从指定节点分叉会话",
  session_export: "导出会话记录",
  session_delete: "删除非活跃会话",
  spawn_subagent: "派生隔离/分叉子代理",
  run_subagents_parallel: "并发调度多个子代理",
  list_subagents: "列出子代理运行状态",
  cancel_subagent: "取消运行中的子代理",
  rag_search: "BM25 检索代码与文档片段",
  rag_reindex: "重建工作区 RAG 检索索引"
};

function simplifyToolDescription(name: string, rawDesc: string): string {
  const preset = TOOL_SHORT_DESCRIPTIONS[name];
  if (preset) {
    return preset;
  }
  const stripped = rawDesc.replace(/[（(][^）)]*[）)]/g, "").trim();
  const firstClause = stripped.split(/[。.；;]/)[0]?.trim() || stripped;
  return firstClause.length > 22 ? `${firstClause.slice(0, 20)}..` : firstClause;
}

function buildToolsModalSpec(
  toolsList: readonly ToolDefinition[],
  dialog: DialogService,
  title: string
): ModalSpec {
  const visibleTools = toolsList.filter((t) => !HIDDEN_CORE_TOOLS.has(t.name));
  const systemTools = visibleTools
    .filter((t) => SYSTEM_TOOL_NAMES.has(t.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const userTools = visibleTools
    .filter((t) => !SYSTEM_TOOL_NAMES.has(t.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const items = [
    ...(systemTools.length > 0
      ? [
          { id: "__header_system", label: `系统工具 (${systemTools.length})`, isHeader: true },
          { id: "__spacer_system", label: "", isHeader: true },
          ...systemTools.map((t) => ({
            id: t.name,
            label: t.name,
            description: simplifyToolDescription(t.name, t.description)
          }))
        ]
      : [{ id: "__header_system", label: "系统工具 (0)", isHeader: true }]),
    { id: "__spacer_section", label: "", isHeader: true },
    ...(userTools.length > 0
      ? [
          { id: "__header_user", label: `用户工具 (${userTools.length})`, isHeader: true },
          { id: "__spacer_user", label: "", isHeader: true },
          ...userTools.map((t) => ({
            id: t.name,
            label: t.name,
            description: simplifyToolDescription(t.name, t.description)
          }))
        ]
      : [{ id: "__header_user", label: "用户工具 (0)", isHeader: true }])
  ];

  return {
    title,
    searchable: true,
    items,
    onSelect: (selected) => {
      if (selected.isHeader) {
        return;
      }
      const tool = toolsList.find((t) => t.name === selected.id);
      if (!tool) {
        return;
      }
      const isSys = SYSTEM_TOOL_NAMES.has(tool.name);
      const push = dialog.pushModal ?? dialog.openModal;
      push({
        title: `工具详情: ${tool.name}`,
        lines: [
          `分类 : ${isSys ? "系统工具" : "用户工具"}`,
          `名称 : ${tool.name}`,
          "",
          "完整描述:",
          `  ${tool.description}`,
          "",
          "参数契约 (JSON Schema):",
          ...JSON.stringify(tool.parameters, null, 2).split("\n")
        ]
      });
    }
  };
}

export function buildShortcutsLines(): string[] {
  const rows: Array<[string, string]> = [
    ["Tab", "切换 Plan / Build 模式（命令弹窗内用于补全）"],
    ["Ctrl+P / Shift+Tab", "打开或轮换权限档位（每次询问 / 自动审批 / 全部允许 / 严格拦截）"],
    ["Enter", "发送消息 / 执行命令 / 确认弹窗选项"],
    ["Ctrl+O", "折叠 / 展开全部长工具输出"],
    ["Ctrl+E", "折叠 / 展开整个工具执行流程组"],
    ["Ctrl+B", "折叠 / 展开右侧工作区边栏（宽屏默认常驻）"],
    ["Ctrl+G", "打开本会话文件变更 Diff 详情弹窗"],
    ["Ctrl+K / F1", "打开快捷键面板"],
    ["Ctrl+L", "清屏并重绘终端界面"],
    ["Ctrl+C", "中断当前生成（空闲时退出 LinEDA）"],
    ["PgUp / PgDn", "上下滚动对话记录或弹窗预览"],
    ["↑ / ↓", "浏览输入历史或切换弹窗选项"],
    ["/", "打开斜杠命令补全弹窗"],
    ["Esc", "关闭弹窗 / 返回上级 / 取消补全"],
    ["Ctrl+E / Ctrl+D", "会话弹窗内：导出会话 / 删除会话"]
  ];
  return rows.map(([key, desc]) => `  ${padDisplayEnd(key, 18)}${desc}`);
}

export function openFileDiffDetailModal(
  dialog: DialogService,
  file: FileChangeDiffRecord,
  push = false
): void {
  const openFn = push ? (dialog.pushModal ?? dialog.openModal) : dialog.openModal;
  openFn({
    title: `文件变更: ${file.path}`,
    subtitle: `类型: ${file.kind} · +${file.addedLines} / -${file.removedLines}`,
    lines: file.diffLines.length > 0 ? [...file.diffLines] : ["(无差异详情)"],
    footerHint: push ? "PgUp/PgDn 滚动 · Backspace 返回 · Esc 关闭" : "PgUp/PgDn 滚动 · Esc 关闭"
  });
}

export function openFileDiffListModal(
  dialog: DialogService,
  changes: readonly FileChangeDiffRecord[]
): void {
  if (changes.length === 0) {
    dialog.openModal({
      title: "文件变更 Diff (/diff)",
      lines: ["当前会话尚未修改或创建任何工作区文件。"],
      footerHint: "Esc 关闭"
    });
    return;
  }
  const ordered = [...changes].reverse();
  if (ordered.length === 1) {
    openFileDiffDetailModal(dialog, ordered[0]!, false);
    return;
  }
  dialog.openModal({
    title: `文件变更 Diff (${ordered.length} 个文件)`,
    searchable: true,
    items: ordered.map((ch) => ({
      id: ch.path,
      label: ch.path,
      description: `${ch.kind} · +${ch.addedLines} / -${ch.removedLines}`
    })),
    footerHint: "↑/↓ 选择 · Enter 查看完整 Diff · Esc 关闭",
    onSelect: (selected) => {
      const target = ordered.find((c) => c.path === selected.id);
      if (target) {
        openFileDiffDetailModal(dialog, target, true);
      }
    }
  });
}

export function openShortcutsModal(dialog: DialogService, push = false): void {
  const openFn = push ? (dialog.pushModal ?? dialog.openModal) : dialog.openModal;
  openFn({
    title: "快捷键面板 (Shortcuts)",
    subtitle: "常用键盘快捷键与交互说明",
    lines: buildShortcutsLines(),
    footerHint: "PgUp/PgDn 滚动 · Esc 关闭"
  });
}

function buildHelpCategories(ctx: SlashCommandContext): Array<{
  id: string;
  label: string;
  description?: string;
  openDetail: () => void;
}> {
  const dialog = ctx.dialog!;
  const pushDetail = (title: string, lines: string[]): void => {
    const push = dialog.pushModal ?? dialog.openModal;
    push({ title, lines });
  };

  const sessionId = ctx.session.getSessionId?.() ?? "default";
  const sessionDir =
    ctx.session.getStorageDir?.() ?? resolve(ctx.cwd, ".lineda", "sessions");
  const history = ctx.session.getHistory();
  const toolsList = ctx.tools.list();
  const cmdList = listAllSlashCommands(ctx.commands);

  return [
    {
      id: "env",
      label: "本机环境",
      description: `${os.platform()} ${os.arch()} · Node ${process.version}`,
      openDetail: () => {
        const cpus = os.cpus();
        const cpuModel = cpus[0]?.model ?? "unknown";
        const envKeys = ["DEEPSEEK_API_KEY", "XFYUN_API_KEY", "OPENAI_API_KEY", "NO_COLOR"];
        pushDetail("本机环境", [
          `OS   : ${os.platform()} ${os.release()} (${os.arch()})`,
          `Host : ${os.hostname()}`,
          `CPU  : ${cpuModel} (${cpus.length}c)`,
          `Mem  : ${formatBytesMb(os.freemem())} free / ${formatBytesMb(os.totalmem())}`,
          `Node : ${process.version} (pid=${process.pid}, up=${Math.floor(process.uptime())}s)`,
          `CWD  : ${ctx.cwd}`,
          "",
          "Env:",
          ...envKeys.map((k) => `  ${k.padEnd(18)} ${process.env[k] ? "set" : "unset"}`)
        ]);
      }
    },
    {
      id: "runtime",
      label: "版本与契约",
      description: `v${APP_VERSION} · API v${PLUGIN_API_VERSION}`,
      openDetail: () => {
        pushDetail("版本与契约", [
          `LinEDA    : v${APP_VERSION}`,
          `Plugin API : v${PLUGIN_API_VERSION}`,
          `DSH Compat : name / inject / apply(ctx) / ctx.effect`,
          "",
          "ServiceKeys:",
          "  model.provider · tool.registry · tool.executor",
          "  policy.service · approval.port · session.service",
          "  session.manager · command.registry · ui.dialog",
          "  context.builder · agent.runner"
        ]);
      }
    },
    {
      id: "model",
      label: "当前模型",
      description: ctx.model.name,
      openDetail: () => {
        pushDetail("当前模型", [
          `Provider  : ${ctx.model.name}`,
          `Streaming : ${typeof ctx.model.completeStream === "function"}`,
          "",
          "Errors:",
          "  401             API Key 未配置或无效",
          "  429 / 5xx       限流或服务端错误",
          "  timeout         网络超时或 Ctrl+C 中断",
          "  budget_exhausted 达到 maxSteps 上限"
        ]);
      }
    },
    {
      id: "session",
      label: "会话存储",
      description: `${sessionId} · ${history.length} msgs`,
      openDetail: () => {
        const counts = { system: 0, user: 0, assistant: 0, tool: 0 };
        for (const m of history) {
          counts[m.role] += 1;
        }
        const recent = history.slice(-5).map((m) => {
          const text = m.content.replace(/\r?\n/g, " ").trim() || "(tool_calls)";
          const short = text.length > 52 ? `${text.slice(0, 49)}...` : text;
          return `  [${m.role}] ${short}`;
        });
        pushDetail("会话存储", [
          `Session : ${sessionId}`,
          `Dir     : ${sessionDir}`,
          `Counts  : total=${history.length} (sys=${counts.system} usr=${counts.user} ast=${counts.assistant} tool=${counts.tool})`,
          `Switch  : ${typeof ctx.session.switchSession === "function"}`,
          "",
          "Recent:",
          ...(recent.length > 0 ? recent : ["  (empty)"])
        ]);
      }
    },
    {
      id: "tools",
      label: "工具目录",
      openDetail: () => {
        const push = dialog.pushModal ?? dialog.openModal;
        push(buildToolsModalSpec(toolsList, dialog, "工具目录"));
      }
    },
    {
      id: "commands",
      label: `命令列表 (${cmdList.length})`,
      openDetail: () => {
        const colW = Math.min(
          42,
          Math.max(22, ...cmdList.map((c) => displayWidth(c.usage ?? c.name) + 2))
        );
        pushDetail(
          `命令列表 (${cmdList.length})`,
          cmdList.map((c) => {
            const label = c.usage ?? c.name;
            const padded =
              displayWidth(label) + 2 > colW ? `${label}  ` : padDisplayEnd(label, colW);
            return `${padded}${c.description}`;
          })
        );
      }
    },
    {
      id: "keys",
      label: "快捷键面板",
      description: "Tab · Ctrl+O · Ctrl+K / F1 · Esc",
      openDetail: () => {
        openShortcutsModal(dialog, true);
      }
    },
    {
      id: "dev",
      label: "故障与开发",
      openDetail: () => {
        pushDetail("故障与开发", [
          "Plugins   : 检查 configs/*.json 缺失依赖 / 循环依赖 / provides 未注册",
          "Policy    : policy-mode (Plan 只读 / Build 构建与命令); policy-readonly; policy-local",
          "PathGuard : 拦截 .. 越界、工作区外路径与 .env 读写",
          "External  : 配置 modulePath 引入外部插件 (支持 DSH apply(ctx))",
          "Guide     : docs/PLUGIN_BUILDING_GUIDE.md",
          "Checks    : npm run typecheck && npm test"
        ]);
      }
    }
  ];
}

function buildHelpPlainLines(ctx: SlashCommandContext): string[] {
  const sessionId = ctx.session.getSessionId?.() ?? "default";
  const sessionDir =
    ctx.session.getStorageDir?.() ?? resolve(ctx.cwd, ".lineda", "sessions");
  const toolsList = ctx.tools.list();
  const cmdList = listAllSlashCommands(ctx.commands);
  const toolColW = Math.max(19, ...toolsList.map((t) => displayWidth(t.name) + 2));
  const cmdColW = Math.min(
    42,
    Math.max(22, ...cmdList.map((c) => displayWidth(c.usage ?? c.name) + 2))
  );
  return [
    `软件版本 : LinEDA v${APP_VERSION} (Plugin API v${PLUGIN_API_VERSION})`,
    `本机信息 : ${os.platform()} ${os.release()} (${os.arch()}) · ${os.hostname()} · Node ${process.version}`,
    `工作目录 : ${ctx.cwd}`,
    `当前模型 : ${ctx.model.name}`,
    `会话目录 : ${sessionDir} (当前会话: ${sessionId}, ${ctx.session.getHistory().length} 条消息)`,
    "",
    `工具目录 (${toolsList.length}):`,
    ...(toolsList.length === 0
      ? ["  (未装配工具)"]
      : toolsList.map((t) => `  ${padDisplayEnd(t.name, toolColW)}${t.description}`)),
    "",
    `命令列表 (${cmdList.length}):`,
    ...cmdList.map((c) => {
      const label = c.usage ?? c.name;
      const padded =
        displayWidth(label) + 2 > cmdColW ? `${label}  ` : padDisplayEnd(label, cmdColW);
      return `  ${padded}${c.description}`;
    })
  ];
}

function renderHelp(ctx: SlashCommandContext): void {
  const s = ctx.renderer.style;
  ctx.renderer.renderInfoRaw("");
  ctx.renderer.renderInfoRaw(s.bold("LinEDA 诊断与帮助:"));
  for (const line of buildHelpPlainLines(ctx)) {
    ctx.renderer.renderInfoRaw(`  ${line}`);
  }
  ctx.renderer.renderInfoRaw("");
}

export function handleSlashCommand(
  rawLine: string,
  ctx: SlashCommandContext
): SlashCommandOutcome {
  const parts = rawLine.trim().split(/\s+/);
  const cmd = (parts[0] ?? "").toLowerCase();
  const s = ctx.renderer.style;

  switch (cmd) {
    case "/exit":
    case "/quit": {
      ctx.renderer.renderInfo("再见！正在关闭 LinEDA...");
      return "exit";
    }

    case "/help": {
      if (ctx.dialog) {
        const categories = buildHelpCategories(ctx);
        ctx.dialog.openModal({
          title: "诊断与帮助 (/help)",
          searchable: true,
          items: categories.map((c) => ({
            id: c.id,
            label: c.label,
            description: c.description
          })),
          onSelect: (selected) => {
            categories.find((c) => c.id === selected.id)?.openDetail();
          }
        });
        return "handled";
      }
      renderHelp(ctx);
      return "handled";
    }

    case "/keys":
    case "/shortcuts": {
      if (ctx.dialog) {
        openShortcutsModal(ctx.dialog, false);
        return "handled";
      }
      ctx.renderer.renderInfoRaw("");
      ctx.renderer.renderInfoRaw(s.bold("LinEDA 快捷键面板:"));
      for (const line of buildShortcutsLines()) {
        ctx.renderer.renderInfoRaw(line);
      }
      ctx.renderer.renderInfoRaw("");
      return "handled";
    }

    case "/diff": {
      const changes = ctx.taskPlan?.getFileChanges() ?? [];
      if (ctx.dialog) {
        openFileDiffListModal(ctx.dialog, changes);
        return "handled";
      }
      if (changes.length === 0) {
        ctx.renderer.renderInfo("当前会话尚未修改或创建任何工作区文件。");
        return "handled";
      }
      ctx.renderer.renderInfoRaw("");
      ctx.renderer.renderInfoRaw(s.bold(`文件变更 Diff (${changes.length} 个文件):`));
      for (const ch of [...changes].reverse()) {
        ctx.renderer.renderInfoRaw(
          `  ${s.cyan(ch.path)} (${ch.kind}, +${ch.addedLines} / -${ch.removedLines})`
        );
        for (const line of ch.diffLines) {
          ctx.renderer.renderInfoRaw(`    ${line}`);
        }
      }
      ctx.renderer.renderInfoRaw("");
      return "handled";
    }

    case "/tools": {
      const list = ctx.tools.list();
      if (ctx.dialog) {
        ctx.dialog.openModal(buildToolsModalSpec(list, ctx.dialog, "已装配工具"));
        return "handled";
      }
      if (list.length === 0) {
        ctx.renderer.renderInfo("当前未装配任何工具。");
        return "handled";
      }
      ctx.renderer.renderInfoRaw("");
      ctx.renderer.renderInfoRaw(s.bold(`已装配工具 (${list.length}):`));
      for (const t of list) {
        ctx.renderer.renderInfoRaw(`  ${s.cyan(t.name)}  ${s.dim(t.description)}`);
      }
      ctx.renderer.renderInfoRaw("");
      return "handled";
    }

    case "/clear": {
      ctx.session.clear();
      ctx.renderer.clearScreen();
      ctx.renderer.renderInfo("会话历史已清空。");
      return "handled";
    }

    default: {
      ctx.renderer.renderWarning(`未知命令 '${cmd}'，输入 /help 查看可用命令。`);
      return "handled";
    }
  }
}

export function registerBuiltinSlashCommands(
  registry: CommandRegistry,
  getCtx: () => SlashCommandContext
): Disposer[] {
  const disposers: Disposer[] = [];
  const registerIfMissing = (def: Parameters<CommandRegistry["register"]>[0]): void => {
    if (!registry.get(def.name)) {
      disposers.push(registry.register(def));
    }
  };

  registerIfMissing({
    name: "/help",
    description: "诊断与环境信息",
    usage: "/help",
    category: "builtin",
    execute: ({ io }) => {
      const ctx = getCtx();
      if (ctx.dialog) {
        const categories = buildHelpCategories(ctx);
        ctx.dialog.openModal({
          title: "诊断与帮助 (/help)",
          searchable: true,
          items: categories.map((c) => ({
            id: c.id,
            label: c.label,
            description: c.description
          })),
          onSelect: (selected) => {
            categories.find((c) => c.id === selected.id)?.openDetail();
          }
        });
        return;
      }
      io.raw("");
      io.raw("LinEDA 诊断与帮助:");
      for (const line of buildHelpPlainLines(ctx)) {
        io.raw(`  ${line}`);
      }
      io.raw("");
    }
  });

  registerIfMissing({
    name: "/tools",
    description: "查看已装配工具",
    usage: "/tools",
    category: "builtin",
    execute: ({ io }) => {
      const ctx = getCtx();
      const list = ctx.tools.list();
      if (ctx.dialog) {
        ctx.dialog.openModal(buildToolsModalSpec(list, ctx.dialog, "已装配工具"));
        return;
      }
      if (list.length === 0) {
        io.info("当前未装配任何工具。");
        return;
      }
      io.raw("");
      io.raw(`已装配工具 (${list.length}):`);
      for (const t of list) {
        io.raw(`  ${t.name}  ${t.description}`);
      }
      io.raw("");
    }
  });

  registerIfMissing({
    name: "/keys",
    aliases: ["/shortcuts"],
    description: "查看快捷键面板",
    usage: "/keys",
    category: "builtin",
    execute: ({ io }) => {
      const ctx = getCtx();
      if (ctx.dialog) {
        openShortcutsModal(ctx.dialog, false);
        return;
      }
      io.raw("");
      io.raw("LinEDA 快捷键面板:");
      for (const line of buildShortcutsLines()) {
        io.raw(line);
      }
      io.raw("");
    }
  });

  registerIfMissing({
    name: "/diff",
    description: "查看文件变更 Diff",
    usage: "/diff",
    category: "builtin",
    execute: ({ io }) => {
      const ctx = getCtx();
      const changes = ctx.taskPlan?.getFileChanges() ?? [];
      if (ctx.dialog) {
        openFileDiffListModal(ctx.dialog, changes);
        return;
      }
      if (changes.length === 0) {
        io.info("当前会话尚未修改或创建任何工作区文件。");
        return;
      }
      io.raw("");
      io.raw(`文件变更 Diff (${changes.length} 个文件):`);
      for (const ch of [...changes].reverse()) {
        io.raw(`  ${ch.path} (${ch.kind}, +${ch.addedLines} / -${ch.removedLines})`);
        for (const line of ch.diffLines) {
          io.raw(`    ${line}`);
        }
      }
      io.raw("");
    }
  });

function captureWindowsClipboardImage(targetAbsPath: string): Promise<boolean> {
  if (process.platform !== "win32") {
    return Promise.reject(new Error("/attach paste 剪贴板贴图目前仅支持 Windows 平台"));
  }
  const script = `
Add-Type -AssemblyName System.Windows.Forms
$img = [System.Windows.Forms.Clipboard]::GetImage()
if ($img -eq $null) { exit 2 }
$img.Save($env:LINEDA_CLIP_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
$img.Dispose()
`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        env: { ...process.env, LINEDA_CLIP_OUT: targetAbsPath }
      }
    );
    const errChunks: Buffer[] = [];
    child.stderr.on("data", (c: Buffer) => errChunks.push(c));
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      rejectPromise(new Error("读取系统剪贴板图片超时"));
    }, 8_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise(true);
      } else if (code === 2) {
        resolvePromise(false);
      } else {
        rejectPromise(new Error(Buffer.concat(errChunks).toString("utf8").trim() || "读取剪贴板失败"));
      }
    });
  });
}

async function runAttachCommand(rawArgs: string, ctx: SlashCommandContext, io: SlashCommandIo): Promise<void> {
  const queue = ctx.attachments;
  if (!queue) {
    io.warn("当前运行环境未启用附件队列。");
    return;
  }
  const trimmed = rawArgs.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "list") {
    const items = queue.list();
    if (items.length === 0) {
      io.info("当前无待发附件。用法：/attach <工作区相对路径> | /attach paste | /attach clear");
      return;
    }
    io.raw(`待发附件 (${items.length}/${MAX_ATTACHMENTS_PER_MESSAGE})：`);
    items.forEach((p, idx) => {
      const label =
        p.type === "file"
          ? `${p.filename} (${p.mimeType})`
          : p.type === "image"
            ? p.alt ?? "image"
            : "text";
      io.raw(`  ${idx + 1}. ${label}`);
    });
    return;
  }

  if (trimmed.toLowerCase() === "clear") {
    queue.clear();
    io.info("已清空全部待发附件。");
    return;
  }

  if (queue.list().length >= MAX_ATTACHMENTS_PER_MESSAGE) {
    io.warn(`待发附件数量已达上限 (${MAX_ATTACHMENTS_PER_MESSAGE})，请先发送或执行 /attach clear。`);
    return;
  }

  if (trimmed.toLowerCase() === "paste") {
    const relPath = join(".lineda", "tmp", `clip-${Date.now()}.png`).replace(/\\/g, "/");
    const absPath = resolve(ctx.cwd, relPath);
    await mkdir(resolve(ctx.cwd, ".lineda", "tmp"), { recursive: true });
    const captured = await captureWindowsClipboardImage(absPath);
    if (!captured) {
      io.warn("系统剪贴板当前没有图片内容。");
      return;
    }
    const st = await stat(absPath);
    queue.add({
      type: "file",
      filename: basename(relPath),
      mimeType: "image/png",
      source: { type: "path", path: relPath },
      sizeBytes: st.size
    });
    io.info(`已从剪贴板附带截图 ${relPath} (${st.size} 字节)，将在下一条消息一并发送。`);
    return;
  }

  const unquoted = trimmed.replace(/^["']|["']$/g, "");
  const safeAbs = await resolveSafeExistingPath(ctx.cwd, unquoted);
  const st = await stat(safeAbs);
  if (!st.isFile()) {
    io.error(`路径 '${unquoted}' 不是普通文件`);
    return;
  }
  const filename = basename(safeAbs);
  const mimeType = inferMimeTypeFromFilename(filename);
  queue.add({
    type: "file",
    filename,
    mimeType,
    source: { type: "path", path: unquoted },
    sizeBytes: st.size
  });
  io.info(`已加入待发附件: ${filename} (${mimeType}, ${st.size} 字节)，当前队列 ${queue.list().length} 个。`);
}

  registerIfMissing({
    name: "/attach",
    description: "附带工作区图片/文档或粘贴剪贴板截图（下一轮发送）",
    usage: "/attach <路径|paste|list|clear>",
    category: "builtin",
    execute: async ({ rawArgs, io }) => {
      try {
        await runAttachCommand(rawArgs, getCtx(), io);
      } catch (err: unknown) {
        io.error(err instanceof Error ? err.message : String(err));
      }
    }
  });

  registerIfMissing({
    name: "/clear",
    description: "清空当前会话",
    usage: "/clear",
    category: "builtin",
    execute: () => {
      const ctx = getCtx();
      ctx.session.clear();
      return "clear";
    }
  });

  registerIfMissing({
    name: "/exit",
    aliases: ["/quit"],
    description: "退出 LinEDA",
    usage: "/exit",
    category: "builtin",
    execute: ({ io }) => {
      io.info("再见！正在关闭 LinEDA...");
      return "exit";
    }
  });

  return disposers;
}

async function dispatchRegisteredSlashCommand(
  rawLine: string,
  ctx: SlashCommandContext,
  hooks?: {
    onClear?: (() => void) | undefined;
    onPrompt?: ((prompt: string) => void) | undefined;
  }
): Promise<SlashCommandOutcome | undefined> {
  if (!ctx.commands) {
    return undefined;
  }
  const io: SlashCommandIo = {
    info: (msg) => ctx.renderer.renderInfo(msg),
    warn: (msg) => ctx.renderer.renderWarning(msg),
    error: (msg) => ctx.renderer.renderError(msg),
    raw: (line) => ctx.renderer.renderInfoRaw(line)
  };
  const res = await ctx.commands.executeWithResult(rawLine, ctx.cwd, io);
  if (!res.handled) {
    return undefined;
  }
  if (res.action === "clear") {
    hooks?.onClear?.();
    ctx.renderer.clearScreen();
    ctx.renderer.renderInfo("会话历史已清空。");
  } else if (res.action === "prompt" && res.prompt) {
    hooks?.onPrompt?.(res.prompt);
  }
  return res.action === "exit" ? "exit" : "handled";
}

/**
 * 异步执行一条用户输入斜杠命令：优先查 CommandRegistry，回退内置 TUI 命令与自定义命令。
 */
export async function handleSlashCommandAsync(
  rawLine: string,
  ctx: SlashCommandContext,
  hooks?: {
    onClear?: (() => void) | undefined;
    onPrompt?: ((prompt: string) => void) | undefined;
  }
): Promise<SlashCommandOutcome> {
  const parts = rawLine.trim().split(/\s+/);
  const cmd = (parts[0] ?? "").toLowerCase();

  if (ctx.commands?.get(cmd)) {
    const registered = await dispatchRegisteredSlashCommand(rawLine, ctx, hooks);
    if (registered) {
      return registered;
    }
  }

  const isBuiltin =
    BUILTIN_SLASH_COMMANDS.some((item) => item.name === cmd) ||
    cmd === "/quit" ||
    cmd === "/shortcuts";

  if (isBuiltin) {
    if (cmd === "/clear") {
      hooks?.onClear?.();
    }
    return handleSlashCommand(rawLine, ctx);
  }

  const fallback = await dispatchRegisteredSlashCommand(rawLine, ctx, hooks);
  if (fallback) {
    return fallback;
  }

  ctx.renderer.renderWarning(`未知命令 '${cmd}'，输入 /help 查看可用命令。`);
  return "handled";
}
