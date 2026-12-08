/**
 * LinEDA Web UI 业务弹窗集合（与 cli-tui 模态视图逐项对齐）
 */

import { formatModelDisplayName, formatThinkingLabel } from "./formatters.js";
import { showToast } from "./markdown.js";
import { closeModal, openModal, renderModal } from "./modal-engine.js";
import { api, post, state } from "./state.js";

const hooks = {
  onRefreshModels: async () => {},
  onRefreshSessions: async () => {},
  onRefreshPlugins: async () => {},
  onReloadCurrentMessages: async () => {},
  onSwitchSession: async () => {},
  onRenderSidebar: () => {}
};

export function configureModals(config = {}) {
  for (const key of Object.keys(hooks)) {
    if (typeof config[key] === "function") {
      hooks[key] = config[key];
    }
  }
}

export async function openModelsModal(pushHistory = false) {
  await hooks.onRefreshModels();
  const items = [];
  let lastProvider = "";
  for (const entry of state.models) {
    if (entry.providerLabel !== lastProvider) {
      items.push({ id: `__hdr_${entry.providerLabel}`, label: entry.providerLabel, isHeader: true });
      lastProvider = entry.providerLabel;
    }
    const statusBadge = entry.active
      ? "✓ 当前"
      : entry.configured
        ? "就绪"
        : `需 ${entry.envNames[0] ?? "API_KEY"}`;
    items.push({
      id: entry.id,
      label: formatModelDisplayName(entry.model),
      description: entry.description,
      badge: statusBadge,
      badgeWarn: !entry.configured && !entry.active,
      entry
    });
  }

  openModal({
    title: "模型切换 (Models)",
    subtitle: `当前: ${formatModelDisplayName(state.currentModel?.name ?? "LinEDA")}`,
    size: "large",
    searchable: true,
    searchPlaceholder: "搜索模型或提供商…",
    items,
    footerHint: "Enter 切换模型 · 未配置 Key 自动跳转录入 · Ctrl+K / 按钮配 Key",
    actions: [
      {
        label: "配置 API Key (Ctrl+K)",
        onClick: (item) => {
          const target = item?.entry ?? state.models.find((e) => e.envNames.length > 0);
          if (!target || target.envNames.length === 0) {
            showToast("当前选中项不需要配置 API Key");
            return;
          }
          openApiKeyModal(target, true);
        }
      },
      {
        label: "思考强度",
        onClick: () => openThinkingModal(true)
      }
    ],
    onSelect: async (item) => {
      const entry = item.entry;
      if (!entry.configured && entry.envNames.length > 0) {
        openApiKeyModal(entry, true);
        return;
      }
      try {
        await post("/api/models/switch", { presetId: entry.id });
        showToast(`已切换模型为 ${formatModelDisplayName(entry.model)}`);
        closeModal();
        await hooks.onRefreshModels();
      } catch (err) {
        state.modal.statusMessage = `✗ ${err.message}`;
        renderModal();
      }
    }
  }, pushHistory);
}

export function openApiKeyModal(entry, pushHistory = true) {
  const envName = entry.envNames[0];
  const masked = entry.maskedKey ? `当前: ${entry.maskedKey}` : "当前未配置";
  openModal({
    title: `配置 API Key · ${entry.providerLabel}`,
    subtitle: `${envName} (${masked})`,
    size: "compact",
    inputMode: true,
    maskInput: true,
    inputHint: `请输入 ${envName}（仅保存于当前服务端运行内存，绝不写入日志）`,
    inputPlaceholder: "粘贴 API Key…",
    footerHint: "Enter 保存并刷新 · Esc 返回",
    onSubmitInput: async (val) => {
      if (!val.trim()) return;
      try {
        const res = await post("/api/models/key", { envName, apiKey: val.trim() });
        showToast(`已更新 ${res.updatedEnvName} (${res.maskedKey || "已保存"})`);
        await hooks.onRefreshModels();
        closeModal(true);
        if (state.modal?.title?.startsWith("模型切换")) {
          await openModelsModal(false);
        }
      } catch (err) {
        state.modal.statusMessage = `✗ ${err.message}`;
        renderModal();
      }
    }
  }, pushHistory);
}

export async function openThinkingModal(pushHistory = false) {
  await hooks.onRefreshModels();
  const supported = state.currentModel?.supportedThinkingLevels ?? [];
  if (supported.length === 0) {
    showToast("当前模型不支持调整思考强度");
    return;
  }
  const choices = [null, ...supported];
  const cur = state.currentModel?.thinkingLevel ?? null;
  openModal({
    title: "思考强度 (Thinking effort)",
    subtitle: formatModelDisplayName(state.currentModel?.name ?? ""),
    size: "compact",
    items: choices.map((lv) => ({
      id: lv ?? "__default__",
      label: formatThinkingLabel(lv).text,
      description: lv === null ? "使用模型默认配置" : undefined,
      badge: lv === cur ? "✓ 当前" : undefined,
      level: lv
    })),
    onSelect: async (item) => {
      try {
        await post("/api/models/thinking", { level: item.level });
        showToast(`已设置 ${item.label}`);
        closeModal();
        await hooks.onRefreshModels();
      } catch (err) {
        state.modal.statusMessage = `✗ ${err.message}`;
        renderModal();
      }
    }
  }, pushHistory);
}

export async function openSessionsModal(pushHistory = false) {
  await hooks.onRefreshSessions();
  openModal({
    title: "会话管理 (Sessions)",
    subtitle: `共 ${state.sessions.length} 个会话 · 当前: ${state.sessionId}`,
    size: "large",
    searchable: true,
    searchPlaceholder: "搜索会话 ID 或摘要…",
    items: state.sessions.map((s) => ({
      id: s.sessionId,
      label: s.sessionId,
      description: s.preview || `${s.messageCount} 条消息`,
      badge: s.active ? "✓ 当前" : `${s.messageCount} msgs`,
      session: s
    })),
    actions: [
      {
        label: "+ 新建",
        onClick: async () => {
          await post("/api/sessions", {});
          closeModal();
          await hooks.onRefreshSessions();
          await hooks.onReloadCurrentMessages();
        }
      },
      {
        label: "分叉 (/fork)",
        onClick: async (item) => {
          if (!item) return;
          if (!item.session.active) await post(`/api/sessions/${encodeURIComponent(item.id)}/switch`);
          const res = await post(`/api/sessions/${encodeURIComponent(item.id)}/fork`, {});
          showToast(`已分叉会话 ${res.sessionId}`);
          closeModal();
          await hooks.onRefreshSessions();
          await hooks.onReloadCurrentMessages();
        }
      },
      {
        label: "导出 MD",
        onClick: async (item) => {
          if (!item) return;
          await downloadExport(item.id, "md");
        }
      },
      {
        label: "删除",
        danger: true,
        onClick: async (item) => {
          if (!item) return;
          await api(`/api/sessions/${encodeURIComponent(item.id)}`, { method: "DELETE" });
          showToast(`已删除会话 ${item.id}`);
          await openSessionsModal(false);
          await hooks.onReloadCurrentMessages();
        }
      }
    ],
    onSelect: async (item) => {
      await hooks.onSwitchSession(item.id);
      closeModal();
    }
  }, pushHistory);
}

export async function downloadExport(sessionId, format) {
  try {
    const res = await api(`/api/sessions/${encodeURIComponent(sessionId)}/export?format=${format}`);
    const blob = new Blob([res.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${res.sessionId}.${res.format}`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出 ${res.sessionId}.${res.format}`);
  } catch (err) {
    showToast(`导出失败: ${err.message}`, "error");
  }
}

export function openDiffModal(initialIdx = 0, pushHistory = false) {
  const ordered = [...(state.fileDiffs ?? [])].reverse();
  if (ordered.length === 0) {
    showToast("本会话暂无文件变更");
    return;
  }
  const target = ordered[Math.max(0, Math.min(ordered.length - 1, initialIdx))];
  openModal({
    title: `文件变更 Diff · ${target.path}`,
    subtitle: `+${target.addedLines} / -${target.removedLines}（共 ${ordered.length} 个变更文件）`,
    size: "large",
    preLines: target.diffLines ?? [],
    actions: ordered.length > 1
      ? ordered.map((f, idx) => ({
          label: `${idx === initialIdx ? "▸ " : ""}${f.path.split(/[\\/]/).pop()}`,
          onClick: () => openDiffModal(idx, false)
        }))
      : []
  }, pushHistory);
}

export function openTasksModal(pushHistory = false) {
  const steps = state.taskPlan?.steps ?? [];
  openModal({
    title: "任务规划 (Tasks)",
    subtitle: state.taskPlan?.goal || "当前会话任务步骤",
    size: "medium",
    items: steps.map((st, idx) => ({
      id: String(idx),
      label: `${idx + 1}. ${st.title}`,
      description: st.preview,
      badge: st.status
    })),
    emptyText: "暂无任务规划步骤"
  }, pushHistory);
}

export async function openTrajectoryModal(pushHistory = false) {
  const data = await api("/api/trajectory");
  const lines = [];
  for (const turn of data.turns ?? []) {
    lines.push(`── 回合 #${turn.turnIndex} [${turn.status}] ──`);
    lines.push(`输入: ${turn.userInput}`);
    for (const step of turn.steps ?? []) {
      const usage = step.usage
        ? `tokens ${step.usage.totalTokens} (p:${step.usage.promptTokens}/c:${step.usage.completionTokens})`
        : "无用量";
      lines.push(`  step ${step.step}: ${usage}`);
      for (const t of step.tools ?? []) {
        const dec = t.policy ? ` [${t.policy.decision}]` : "";
        lines.push(`    ⚙ ${t.name}${dec} -> ${t.ok === false ? "✗" : "✓"} ${t.outputPreview ?? ""}`);
      }
    }
    lines.push("");
  }
  openModal({
    title: "执行轨迹 (Trajectory)",
    subtitle: `共 ${(data.turns ?? []).length} 个回合`,
    size: "large",
    preLines: lines.length > 0 ? lines : ["暂无执行轨迹"]
  }, pushHistory);
}

export async function openPluginsModal(pushHistory = false) {
  await hooks.onRefreshPlugins();
  const groups = [
    { key: "discovered", label: "本地发现 (.lineda/plugins)" },
    { key: "package", label: "npm 包插件" },
    { key: "configured", label: "显式配置插件" },
    { key: "builtin", label: "内置插件" }
  ];
  const items = [];
  for (const g of groups) {
    const matched = state.plugins.filter((p) => p.source === g.key);
    if (matched.length === 0) continue;
    items.push({ id: `__hdr_${g.key}`, label: `${g.label} (${matched.length})`, isHeader: true });
    for (const p of matched) {
      items.push({
        id: p.id,
        label: p.id,
        description: `v${p.version}${p.permissionTier ? ` · ${p.permissionTier}` : ""}${p.error ? ` · ${p.error}` : ""}`,
        badge: `${p.state}${p.protected ? " · 核心" : ""}`,
        badgeWarn: p.state !== "active",
        plugin: p
      });
    }
  }
  openModal({
    title: "插件管理 (Plugins)",
    subtitle: `已注册 ${state.plugins.length} 个插件`,
    size: "large",
    searchable: true,
    items,
    actions: [
      {
        label: "启用/禁用",
        onClick: async (item) => {
          if (!item?.plugin) return;
          if (item.plugin.protected) {
            showToast("核心插件受保护不可禁用", "error");
            return;
          }
          await post(`/api/plugins/${encodeURIComponent(item.id)}/toggle`, { enabled: !item.plugin.enabled });
          showToast(`已${item.plugin.enabled ? "禁用" : "启用"} ${item.id}`);
          await openPluginsModal(false);
        }
      },
      {
        label: "热重载",
        onClick: async (item) => {
          if (!item?.plugin) return;
          await post(`/api/plugins/${encodeURIComponent(item.id)}/reload`);
          showToast(`已热重载 ${item.id}`);
          await openPluginsModal(false);
        }
      }
    ]
  }, pushHistory);
}

export async function openToolsModal(pushHistory = false) {
  const data = await api("/api/tools");
  const tools = data.tools ?? [];
  openModal({
    title: "已装配工具 (Tools)",
    subtitle: `共 ${tools.length} 个工具`,
    size: "large",
    searchable: true,
    items: tools.map((t) => ({
      id: t.name,
      label: t.name,
      description: t.description,
      badge: t.interactive ? "交互" : undefined
    }))
  }, pushHistory);
}

export async function openRagModal(initialQuery = "", pushHistory = false) {
  if (!initialQuery) {
    let statsText = "工作区检索索引";
    try {
      const s = await api("/api/rag/stats");
      statsText = `${s.stats.fileCount} 文件 · ${s.stats.chunkCount} 分块`;
    } catch {
      /* 可能未装配 rag-basic */
    }
    openModal({
      title: "代码检索 (RAG)",
      subtitle: statsText,
      size: "medium",
      inputMode: true,
      inputHint: "输入检索关键词（BM25 + 向量混合检索），或点击下方重建索引",
      inputPlaceholder: "例如：PluginRuntime reload",
      actions: [
        {
          label: "重建索引",
          onClick: async () => {
            try {
              const r = await post("/api/rag/reindex");
              showToast(`索引完成: ${r.stats.fileCount} 文件 / ${r.stats.chunkCount} 分块`);
              await openRagModal("", false);
            } catch (err) {
              showToast(`重建失败: ${err.message}`, "error");
            }
          }
        }
      ],
      onSubmitInput: (q) => {
        if (q.trim()) void openRagModal(q.trim(), true);
      }
    }, pushHistory);
    return;
  }

  try {
    const res = await post("/api/rag/search", { query: initialQuery, topK: 8 });
    const lines = (res.hits ?? []).flatMap((h, idx) => [
      `#${idx + 1} ${h.path}:${h.startLine}-${h.endLine} (score=${h.score.toFixed(3)})`,
      h.snippet,
      ""
    ]);
    openModal({
      title: `RAG 检索结果 · "${initialQuery}"`,
      subtitle: `命中 ${(res.hits ?? []).length} 条`,
      size: "large",
      preLines: lines.length > 0 ? lines : ["未找到相关片段"]
    }, pushHistory);
  } catch (err) {
    showToast(`RAG 检索失败: ${err.message}`, "error");
  }
}

export async function refreshSubagentsQuiet() {
  try {
    const data = await api("/api/subagents");
    state.subagents = data.runs ?? [];
    state.subagentBudget = data.budget ?? null;
    hooks.onRenderSidebar();
    if (state.modal?.kind === "agents") {
      await openAgentsModal(false);
    }
  } catch {
    /* 忽略刷新瞬断 */
  }
}

export async function openAgentsModal(pushHistory = false) {
  const data = await api("/api/subagents");
  const runs = data.runs ?? [];
  const backends = (data.backends ?? []).map((b) => (typeof b === "string" ? b : b.id));
  const b = data.budget;
  if (b) state.subagentBudget = b;
  const budgetSummary = b
    ? ` · 活跃 ${b.activeRuns} · 共享步数 ${b.usedSteps}/${b.maxTotalSteps} · 工具 ${b.usedToolCalls}/${b.maxTotalToolCalls}`
    : "";
  openModal({
    kind: "agents",
    title: "子代理实时观测 (Subagents)",
    subtitle: `后端: ${backends.join(", ") || "builtin"} · 记录 ${runs.length} 条${budgetSummary}`,
    size: "large",
    items: runs.map((r) => ({
      id: r.runId,
      label: `${r.role || r.runId.slice(0, 8)} (d=${r.depth ?? 1})`,
      description: `${r.backend} · steps=${r.steps} · tools=${r.toolCallsExecuted}${r.lastProgress ? ` · ${r.lastProgress}` : ""} · ${r.task.slice(0, 48)}`,
      badge: r.status,
      badgeWarn: r.status === "failed" || r.status === "cancelled" || r.status === "budget_exhausted",
      run: r
    })),
    emptyText: "暂无子代理运行记录",
    onSelect: (item) => {
      if (!item?.run) return;
      const r = item.run;
      openModal({
        title: `子代理详情 · ${r.role || r.runId}`,
        subtitle: `${r.runId} · ${r.status} · ${r.backend}`,
        size: "large",
        preLines: [
          `Run ID: ${r.runId}`,
          `状态: ${r.status} (depth=${r.depth ?? 1}, mode=${r.mode ?? "isolated"})`,
          `统计: steps=${r.steps}, tools=${r.toolCallsExecuted}`,
          ...(r.lastProgress ? [`最新进度: ${r.lastProgress}`] : []),
          `任务: ${r.task}`,
          "",
          ...(r.reply || r.error || "(暂无输出)").split(/\r?\n/)
        ]
      }, true);
    },
    actions: [
      {
        label: "取消选中任务",
        danger: true,
        onClick: async (item) => {
          if (!item?.run) return;
          await post(`/api/subagents/${encodeURIComponent(item.id)}/cancel`);
          await openAgentsModal(false);
        }
      },
      {
        label: "全部取消",
        danger: true,
        onClick: async () => {
          await post("/api/subagents/cancel-all");
          await openAgentsModal(false);
        }
      }
    ]
  }, pushHistory);
}

export async function openMcpModal(pushHistory = false) {
  try {
    const [res, srvRes] = await Promise.all([
      post("/api/commands/execute", { line: "/mcp" }),
      post("/api/commands/execute", { line: "/mcp servers" }).catch(() => ({ lines: [] }))
    ]);
    const srvLines = (srvRes.lines ?? []).map((l) => l.text);
    const lines = (res.lines ?? []).map((l) => l.text);
    const merged = [
      ...(srvLines.length > 0 ? ["[服务连接与重连状态]", ...srvLines, ""] : []),
      ...lines
    ];
    openModal({
      title: "MCP 服务与资源 (/mcp)",
      subtitle: "已连接 MCP 服务器（Stdio/HTTP）、工具、Resources 与 Prompts",
      size: "large",
      preLines: merged.length > 0 ? merged : ["未配置或未发现 MCP 服务输出"]
    }, pushHistory);
  } catch (err) {
    showToast(`查询 MCP 失败: ${err.message}`, "error");
  }
}

export async function openHooksModal(pushHistory = false) {
  try {
    const data = await api("/api/hooks");
    const hooksList = data.hooks ?? [];
    openModal({
      title: "声明式生命周期钩子 (/hooks)",
      subtitle: `共 ${hooksList.length} 条规则`,
      size: "large",
      searchable: true,
      items: hooksList.map((h) => ({
        id: h.id,
        label: `[${h.phase}] ${h.id}`,
        description: `matcher=${h.matcher || "*"} · blocking=${h.blocking} · failClosed=${h.failClosed} · cmd=${h.command}`,
        badge: `${h.timeoutMs}ms`
      })),
      emptyText: "当前未配置声明式钩子规则"
    }, pushHistory);
  } catch (err) {
    showToast(`查询钩子失败: ${err.message}`, "error");
  }
}

export async function openCommandLinesModal(line, title, subtitle, pushHistory = false) {
  try {
    const res = await post("/api/commands/execute", { line });
    const lines = (res.lines ?? []).map((l) => l.text);
    openModal({
      title,
      subtitle,
      size: "medium",
      preLines: lines.length > 0 ? lines : [`命令 ${line} 暂无输出`]
    }, pushHistory);
  } catch (err) {
    showToast(`执行 ${line} 失败: ${err.message}`, "error");
  }
}

export function openCostModal(pushHistory = false) {
  return openCommandLinesModal("/cost", "会话 Token 与开销统计 (/cost)", `当前会话 ${state.sessionId || "default"}`, pushHistory);
}

export function openDoctorModal(pushHistory = false) {
  return openCommandLinesModal("/doctor", "LinEDA 运行诊断 (/doctor)", `工作目录: ${state.cwd}`, pushHistory);
}

export function openUpdateModal(subcommand = "status", pushHistory = false) {
  const line = subcommand ? `/update ${subcommand}` : "/update";
  return openCommandLinesModal(line, `检查与框架更新 (${line})`, `当前版本: v${state.version || "unknown"}`, pushHistory);
}

export function openCommandsModal(pushHistory = false) {
  return openCommandLinesModal("/commands", "自定义工作区斜杠命令 (/commands)", ".lineda/commands/*.md", pushHistory);
}

export function openInitModal(pushHistory = false) {
  return openCommandLinesModal("/init", "初始化工作区规范 (/init)", `工作目录: ${state.cwd}`, pushHistory);
}

export function openKeysModal(pushHistory = false) {
  openModal({
    title: "快捷键面板 (Shortcuts)",
    subtitle: "与 cli-tui 保持一致的键盘优先热键",
    size: "medium",
    items: [
      { id: "k1", label: "Tab", description: "输入框为空时切换 Plan / Build 模式" },
      { id: "k2", label: "Shift+Tab / Ctrl+P", description: "打开或轮换权限档位浮层" },
      { id: "k3", label: "Ctrl+B", description: "折叠 / 展开右侧任务与 Diff 边栏" },
      { id: "k4", label: "Ctrl+O", description: "折叠 / 展开全部长工具输出" },
      { id: "k5", label: "Ctrl+E", description: "折叠 / 展开全部工具执行流程组" },
      { id: "k6", label: "Ctrl+G", description: "打开文件变更完整 Diff 弹窗" },
      { id: "k7", label: "Alt+S", description: "打开 / 关闭左侧会话列表抽屉" },
      { id: "k8", label: "F1 / Alt+K", description: "打开快捷键面板" },
      { id: "k9", label: "Esc", description: "关闭弹窗/浮层，或中断生成中的回合" }
    ]
  }, pushHistory);
}

export function openHelpModal() {
  openModal({
    title: `LinEDA v${state.version} · 帮助与诊断`,
    subtitle: `工作目录: ${state.cwd}`,
    size: "medium",
    items: [
      { id: "models", label: "模型与 API Key (/models)", description: "切换厂商预设、配置 Key 与思考强度", badge: formatModelDisplayName(state.currentModel?.name ?? "") },
      { id: "sessions", label: "多会话管理 (/sessions)", description: "搜索、切换、分叉、导出或删除会话", badge: `${state.sessions.length} 个` },
      { id: "tools", label: "已装配工具 (/tools)", description: "查看全部可用工具清单", badge: `${state.toolNames.length} 个` },
      { id: "plugins", label: "插件管理 (/plugins)", description: "启停或热重载插件", badge: `${state.plugins.length} 个` },
      { id: "mcp", label: "MCP 能力 (/mcp)", description: "查看 MCP 服务、重连状态、Resources 与 Prompts" },
      { id: "hooks", label: "生命周期钩子 (/hooks)", description: "查看 PreToolUse / PostToolUse / TurnEnd 规则" },
      { id: "commands", label: "自定义命令 (/commands)", description: "查看并重载 .lineda/commands/*.md 模板" },
      { id: "cost", label: "Token 开销统计 (/cost)", description: "查看当前会话各回合与累计 Token 消耗" },
      { id: "doctor", label: "运行诊断自检 (/doctor)", description: "检查 Node 环境、API Key 与工作区安全配置" },
      { id: "update", label: "检查与框架更新 (/update)", description: "查看更新状态、按需同步 LinEDA 子集或回滚快照" },
      { id: "init", label: "初始化工作区规范 (/init)", description: "预览或生成项目根目录 LINEDA.md 协作模板" },
      { id: "rag", label: "代码检索 (/rag)", description: "混合 BM25 + 向量检索工作区资料" },
      { id: "keys", label: "快捷键面板 (/keys)", description: "查看全部键盘快捷键" }
    ],
    onSelect: (item) => {
      if (item.id === "models") void openModelsModal(true);
      else if (item.id === "sessions") void openSessionsModal(true);
      else if (item.id === "tools") void openToolsModal(true);
      else if (item.id === "plugins") void openPluginsModal(true);
      else if (item.id === "mcp") void openMcpModal(true);
      else if (item.id === "hooks") void openHooksModal(true);
      else if (item.id === "commands") void openCommandsModal(true);
      else if (item.id === "cost") void openCostModal(true);
      else if (item.id === "doctor") void openDoctorModal(true);
      else if (item.id === "update") void openUpdateModal("status", true);
      else if (item.id === "init") void openInitModal(true);
      else if (item.id === "rag") void openRagModal("", true);
      else if (item.id === "keys") openKeysModal(true);
    }
  });
}
