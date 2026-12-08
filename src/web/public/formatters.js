/**
 * LinEDA Web UI 纯函数格式化与辅助计算模块（零 DOM 依赖，可直接在 Node 测试）
 */

export const PERMISSION_OPTIONS = [
  { mode: "ask", icon: "⚑", label: "每次询问", badge: "默认", description: "写入与命令均弹窗确认" },
  { mode: "auto-safe", icon: "◈", label: "自动审批", description: "安全写入与只读命令自动放行" },
  { mode: "allow-all", icon: "⚡", label: "全部允许", description: "除高危确认外均自动放行" },
  { mode: "deny-all", icon: "✕", label: "严格拦截", description: "仅允许只读分析工具" }
];

export const COMMAND_ORDER = [
  "/models", "/thinking", "/sessions", "/new", "/fork", "/compact",
  "/tasks", "/diff", "/keys", "/help", "/clear", "/trajectory", "/cost", "/doctor", "/init",
  "/tools", "/plugins", "/mcp", "/hooks", "/commands", "/rag", "/agents", "/perm"
];

export const BUILTIN_WEB_COMMANDS = [
  { name: "/models", description: "切换模型、配置 API Key 与思考强度", usage: "/models" },
  { name: "/thinking", description: "调整当前模型思考强度", usage: "/thinking" },
  { name: "/sessions", description: "浏览、切换、分叉、导出或删除会话", usage: "/sessions" },
  { name: "/new", description: "创建并切换至新空白会话", usage: "/new" },
  { name: "/fork", description: "从当前会话派生分叉会话", usage: "/fork" },
  { name: "/compact", description: "压缩长上下文历史释放 Token 空间", usage: "/compact [补充指令]" },
  { name: "/tasks", description: "查看结构化任务规划与进度", usage: "/tasks" },
  { name: "/diff", description: "查看本会话文件变更完整 Diff", usage: "/diff" },
  { name: "/keys", description: "查看键盘快捷键面板", usage: "/keys" },
  { name: "/help", description: "命令导航与环境诊断", usage: "/help" },
  { name: "/clear", description: "清空当前会话视图", usage: "/clear" },
  { name: "/trajectory", description: "查看执行轨迹与审批决策", usage: "/trajectory" },
  { name: "/cost", description: "统计当前会话 Token 与步数开销", usage: "/cost" },
  { name: "/doctor", description: "执行环境、API Key 与工作区配置安全自检", usage: "/doctor" },
  { name: "/tools", description: "查看已装配工具清单", usage: "/tools" },
  { name: "/plugins", description: "管理与热重载已装配插件", usage: "/plugins" },
  { name: "/mcp", description: "查看 MCP 服务、资源与提示词", usage: "/mcp" },
  { name: "/hooks", description: "查看声明式生命周期钩子规则", usage: "/hooks" },
  { name: "/rag", description: "工作区混合代码检索与重建索引", usage: "/rag [查询词]" },
  { name: "/agents", description: "查看运行中子代理与后端", usage: "/agents" },
  { name: "/perm", description: "切换权限策略档位", usage: "/perm" }
];

const KNOWN_MODEL_TOKENS = {
  deepseek: "DeepSeek",
  openai: "OpenAI",
  qwen: "Qwen",
  claude: "Claude",
  gemini: "Gemini",
  gpt: "GPT",
  glm: "GLM"
};

export function formatModelDisplayName(rawName) {
  const trimmed = (rawName || "").trim();
  if (!trimmed) return "LinEDA";
  const colonIdx = trimmed.indexOf(":");
  const core = colonIdx !== -1 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
  if (!core) return trimmed;
  const lower = core.toLowerCase();
  if (
    lower === "deepseek-flash" ||
    lower === "deepseek-v4-flash" ||
    lower === "deepseek-v4.1-flash" ||
    lower === "deepseek-v4-flash-vision-exp"
  ) {
    return "DeepSeek-V4.1-Flash-1017";
  }
  if (lower === "deepseek-v4-pro") return "DeepSeek-V4-Pro-0813";
  return core
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const pLower = part.toLowerCase();
      if (KNOWN_MODEL_TOKENS[pLower]) return KNOWN_MODEL_TOKENS[pLower];
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export function formatThinkingLabel(level) {
  switch (level) {
    case "enabled": return { text: "思考: 开启", isDefault: false };
    case "disabled": return { text: "思考: 关闭", isDefault: false };
    case "low": return { text: "思考: 低", isDefault: false };
    case "medium": return { text: "思考: 中", isDefault: false };
    case "high": return { text: "思考: 高", isDefault: false };
    default: return { text: "默认", isDefault: true };
  }
}

export function formatArgsPreview(raw) {
  if (!raw) return "";
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const pairs = Object.entries(obj).slice(0, 2).map(([k, v]) => {
        const str = typeof v === "string" ? v : JSON.stringify(v);
        const clipped = str.length > 36 ? `${str.slice(0, 33)}...` : str;
        return `${k}: ${clipped}`;
      });
      return pairs.join(", ");
    }
  } catch {
    /* 忽略半截 JSON */
  }
  const clean = String(raw).replace(/\s+/g, " ").trim();
  return clean.length > 48 ? `${clean.slice(0, 45)}...` : clean;
}

export function parseJsonObject(raw) {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    /* 忽略非 JSON */
  }
  return undefined;
}

export function resolveToolDisplay(entry) {
  const args = parseJsonObject(entry.rawArguments);
  if (entry.name === "write_file" && args) {
    const filePath = typeof args.path === "string" ? args.path : "";
    const content = typeof args.content === "string" ? args.content : undefined;
    const lineCount = content ? content.replace(/\r\n/g, "\n").split("\n").length : 0;
    return {
      headerArgs: filePath || entry.argsPreview,
      expandableText: content && content.length > 0 ? content : entry.fullOutput,
      collapsedSuffix: lineCount > 0 ? ` · ${lineCount} 行` : "",
      colorizeDiff: false,
      showLineNumbers: true
    };
  }
  if (entry.name === "edit_file" && args) {
    const filePath = typeof args.path === "string" ? args.path : "";
    let expandableText = entry.fullOutput;
    if ((!expandableText || !expandableText.includes("\n")) && typeof args.target === "string") {
      const targetLines = args.target.replace(/\r\n/g, "\n").split("\n").map((l) => `- ${l}`);
      const replLines = typeof args.replacement === "string"
        ? args.replacement.replace(/\r\n/g, "\n").split("\n").map((l) => `+ ${l}`)
        : [];
      expandableText = [...targetLines, ...replLines].join("\n");
    }
    return {
      headerArgs: filePath || entry.argsPreview,
      expandableText,
      collapsedSuffix: "",
      colorizeDiff: true,
      showLineNumbers: false
    };
  }
  if (entry.name === "question" && args) {
    const qList = Array.isArray(args.questions) ? args.questions : undefined;
    let summary = "";
    if (qList && qList.length > 0) {
      const firstQ = qList[0] && typeof qList[0].question === "string" ? qList[0].question.trim() : "";
      summary = qList.length === 1 && firstQ ? firstQ : `${qList.length} 个问题`;
    } else if (typeof args.question === "string") {
      summary = args.question.trim();
    }
    return {
      headerArgs: summary || entry.argsPreview,
      expandableText: entry.fullOutput,
      collapsedSuffix: "",
      colorizeDiff: false,
      showLineNumbers: false
    };
  }
  return {
    headerArgs: entry.argsPreview,
    expandableText: entry.fullOutput,
    collapsedSuffix: "",
    colorizeDiff: false,
    showLineNumbers: false
  };
}

export function isToolExpandable(entry) {
  if (entry.status === "running") return false;
  const resolved = resolveToolDisplay(entry);
  const text = resolved.expandableText;
  if (!text) return false;
  if (entry.name === "write_file" || entry.name === "edit_file") return text.length > 0;
  return text.includes("\n") || text.length > 72;
}

export function isToolGroupCollapsed(group, collapsedToolGroups, expandedToolGroups) {
  const groupId = group[0]?.callId;
  if (!groupId || group.length < 2) return false;
  if (expandedToolGroups.has(groupId)) return false;
  if (collapsedToolGroups.has(groupId)) return true;
  return group.length >= 3;
}

export function filterModalItems(items, rawQuery) {
  if (!Array.isArray(items)) return [];
  const q = (rawQuery || "").trim().toLowerCase();
  if (!q) return items;
  return items.filter((it) => {
    if (it.isHeader) return false;
    return (
      it.label.toLowerCase().includes(q) ||
      (it.description ?? "").toLowerCase().includes(q) ||
      it.id.toLowerCase().includes(q)
    );
  });
}

export function mergeSlashCommandLists(serverCommands, rawQuery = "") {
  const byName = new Map();
  for (const c of BUILTIN_WEB_COMMANDS) byName.set(c.name, c);
  for (const c of serverCommands ?? []) {
    const name = c.name.startsWith("/") ? c.name : `/${c.name}`;
    byName.set(name, { name, description: c.description, usage: c.usage || name });
  }
  const rank = new Map(COMMAND_ORDER.map((n, idx) => [n, idx]));
  const q = (rawQuery || "").trim().toLowerCase();
  const list = [...byName.values()].filter((c) => {
    if (!q || q === "/") return true;
    const bare = q.startsWith("/") ? q.slice(1) : q;
    return c.name.toLowerCase().includes(q) || (c.description || "").toLowerCase().includes(bare);
  });
  list.sort((a, b) => (rank.get(a.name) ?? 100) - (rank.get(b.name) ?? 100) || a.name.localeCompare(b.name));
  return list;
}
