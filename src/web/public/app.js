/**
 * LinEDA P18/P22 Web 工作台前端逻辑（TUI-Twin 1:1 视觉孪生，原生 ESM 零依赖）。
 *
 * 安全约束：所有模型输出、工具参数、文件路径与 Diff 一律通过
 * textContent / createElement 渲染，严禁对不可信内容拼接 innerHTML，
 * 防止 Prompt Injection / 恶意文件内容触发 XSS 窃取 Bearer Token。
 */

import {
  PERMISSION_OPTIONS,
  formatArgsPreview,
  formatModelDisplayName,
  formatThinkingLabel,
  mergeSlashCommandLists
} from "./formatters.js";
import {
  $,
  copyText,
  createLinEdaLogoSvg,
  el,
  renderDiffLinesInto,
  showToast
} from "./markdown.js";
import {
  closeModal,
  getCurrentSelectedModalItem,
  getFilteredModalItems,
  renderModal
} from "./modal-engine.js";
import {
  configureModals,
  openAgentsModal,
  openApiKeyModal,
  openCommandsModal,
  openCostModal,
  openDiffModal,
  openDoctorModal,
  openHelpModal,
  openHooksModal,
  openInitModal,
  openKeysModal,
  openMcpModal,
  openModelsModal,
  openPluginsModal,
  openRagModal,
  openSessionsModal,
  openTasksModal,
  openThinkingModal,
  openToolsModal,
  openTrajectoryModal,
  openUpdateModal,
  refreshSubagentsQuiet
} from "./modals.js";
import {
  configurePromptDock,
  handlePromptDockKey,
  initQuestionDraft,
  renderPromptDock
} from "./prompt-dock.js";
import {
  api,
  clearToken,
  getToken,
  hasActiveDock,
  post,
  setToken,
  state
} from "./state.js";
import {
  configureTranscript,
  loadHistoryIntoEntries,
  renderTranscript,
  scheduleTranscriptRender,
  toggleAllToolGroups,
  toggleAllToolOutputs,
  updateJumpLatestPill
} from "./transcript.js";

configurePromptDock({ onSyncViewMode: syncViewMode });
configureTranscript({ onSyncViewMode: syncViewMode, onRenderSidebar: renderSidebar });
configureModals({
  onRefreshModels: refreshModels,
  onRefreshSessions: refreshSessions,
  onRefreshPlugins: refreshPlugins,
  onReloadCurrentMessages: reloadCurrentMessages,
  onSwitchSession: switchSession,
  onRenderSidebar: renderSidebar
});

// ── 双态视图切换与共享 InputCard 迁移 ─────────────────────────────

function syncViewMode() {
  const showChat = state.entries.length > 0 || hasActiveDock();
  document.body.classList.toggle("view-chat", showChat);
  document.body.classList.toggle("view-welcome", !showChat);
  $("welcome-screen")?.classList.toggle("hidden", showChat);
  $("chat-screen")?.classList.toggle("hidden", !showChat);

  const card = $("input-card");
  const targetSlot = showChat ? $("chat-card-slot") : $("welcome-card-slot");
  if (card && targetSlot && card.parentElement !== targetSlot) {
    const hadFocus = document.activeElement === $("chat-input");
    targetSlot.append(card);
    if (hadFocus) $("chat-input").focus();
  }

  const dockActive = hasActiveDock();
  if (card) card.classList.toggle("hidden", showChat && dockActive);
  $("prompt-dock")?.classList.toggle("hidden", !(showChat && dockActive));

  if (showChat && dockActive) {
    renderPromptDock();
  }
}

function renderHeaderAndMeta() {
  document.body.classList.toggle("mode-plan", state.mode === "plan");
  document.body.classList.toggle("mode-build", state.mode !== "plan");

  const modeBtn = $("meta-mode-btn");
  if (modeBtn) modeBtn.textContent = state.mode === "plan" ? "Plan" : "Build";

  const modelBtn = $("meta-model-btn");
  if (modelBtn) {
    modelBtn.textContent = formatModelDisplayName(state.currentModel?.name ?? "LinEDA");
  }

  const thinkingBtn = $("meta-thinking-btn");
  if (thinkingBtn) {
    const info = formatThinkingLabel(state.currentModel?.thinkingLevel);
    thinkingBtn.textContent = info.text;
    thinkingBtn.classList.toggle("muted-link", info.isDefault);
    thinkingBtn.classList.toggle("theme-text", !info.isDefault);
  }

  const permBtn = $("meta-perm-btn");
  if (permBtn) {
    const opt = PERMISSION_OPTIONS.find((o) => o.mode === state.permissionMode) ?? PERMISSION_OPTIONS[0];
    permBtn.className = `perm-badge perm-${opt.mode}`;
    permBtn.replaceChildren(
      el("span", "perm-icon", opt.icon),
      document.createTextNode(` ${opt.label} ${state.permOpen ? "▴" : "▾"}`)
    );
  }

  const welcomeVer = $("welcome-version");
  if (welcomeVer) {
    welcomeVer.textContent = state.version ? `for commands · v${state.version}` : "for commands";
  }
  const footerVer = $("welcome-footer-version");
  if (footerVer) footerVer.textContent = state.version ? `v${state.version}` : "";
  const toolsCount = $("welcome-tools-count");
  if (toolsCount) toolsCount.textContent = `${state.toolNames.length} tools loaded`;
  if ($("welcome-cwd")) $("welcome-cwd").textContent = state.cwd || "";
  if ($("status-cwd")) $("status-cwd").textContent = state.cwd || "";

  const statusRight = $("status-right");
  if (statusRight) {
    statusRight.textContent = state.isRunning
      ? "esc / ctrl+c cancel"
      : "ctrl+b panel  F1 keys  /help";
  }

  const sendBtn = $("send-btn");
  if (sendBtn) {
    sendBtn.textContent = state.isRunning ? "■" : "→";
    sendBtn.classList.toggle("running", state.isRunning);
  }
  const chatInput = $("chat-input");
  if (chatInput) {
    chatInput.placeholder = state.isRunning
      ? "生成中... 点击 ■ 或按 Esc 取消"
      : "Ask anything... (/help 查看命令)";
  }
}

function setWelcomeNotice(text, kind = "info") {
  const node = $("welcome-notice");
  if (!node) return;
  if (!text) {
    node.classList.add("hidden");
    return;
  }
  node.className = `welcome-notice ${kind}`;
  node.textContent = text;
}

function setStatusMsg(text) {
  const node = $("status-msg");
  if (node) node.textContent = text || "";
}

function setConnection(online) {
  const dot = $("conn-dot");
  if (!dot) return;
  dot.classList.toggle("online", online);
  dot.classList.toggle("offline", !online);
  dot.title = online ? "SSE 已连接" : "SSE 重连中…";
}

function setRunning(running) {
  state.isRunning = running;
  const bar = $("pulse-bar");
  clearInterval(state.pulseTimer);
  if (running) {
    state.turnStartMs = state.turnStartMs || Date.now();
    if (bar) bar.classList.remove("hidden");
    state.pulseTimer = setInterval(() => {
      state.pulseFrame = (state.pulseFrame + 1) % 12;
      const pos = state.pulseFrame <= 6 ? state.pulseFrame : 12 - state.pulseFrame;
      if (bar) {
        bar.textContent = `${"·".repeat(pos)}■■${"·".repeat(6 - pos)}`;
      }
    }, 110);
  } else {
    if (bar) bar.classList.add("hidden");
  }
  renderHeaderAndMeta();
}

// ── 工具显示与 Transcript 1:1 渲染（由 transcript.js 提供） ───────

// ── 右侧边栏 1:1 渲染（renderRightSidebar） ──────────────────────

function renderSidebar() {
  const titleNode = $("sb-session-title");
  if (titleNode) {
    titleNode.textContent = state.sessionTitle || (state.sessionId ? `Session: ${state.sessionId}` : "New Session");
  }
  const metaNode = $("sb-session-meta");
  if (metaNode) {
    const ctxTokens = state.contextTokens > 0 ? state.contextTokens : state.lastTokens;
    const pct = ctxTokens > 0 && state.maxContextTokens > 0
      ? ` (${Math.min(100, Math.round((ctxTokens / state.maxContextTokens) * 100))}%)`
      : "";
    metaNode.textContent = `${ctxTokens} tokens${pct} · ${state.toolNames.length} tools`;
  }

  // 任务规划
  const steps = state.taskPlan?.steps ?? [];
  const done = steps.filter((s) => s.status === "done").length;
  const failed = steps.filter((s) => s.status === "failed").length;
  const ratio = $("sb-plan-ratio");
  if (ratio) {
    ratio.textContent = steps.length > 0 ? `${done}/${steps.length} · ${Math.round((done / steps.length) * 100)}%` : "0";
  }
  const progWrap = $("sb-plan-progress-wrap");
  const progFill = $("sb-plan-progress-fill");
  const failedBadge = $("sb-plan-failed");
  if (progWrap && progFill) {
    progWrap.classList.toggle("hidden", steps.length === 0);
    progFill.style.width = steps.length > 0 ? `${Math.round((done / steps.length) * 100)}%` : "0%";
  }
  if (failedBadge) {
    failedBadge.classList.toggle("hidden", failed === 0);
    failedBadge.textContent = failed > 0 ? `${failed} failed` : "";
  }
  const goalEl = $("sb-plan-goal");
  if (goalEl) {
    goalEl.classList.toggle("hidden", !state.taskPlan?.goal);
    goalEl.textContent = state.taskPlan?.goal || "";
  }
  const stepsEl = $("sb-plan-steps");
  if (stepsEl) {
    stepsEl.replaceChildren();
    if (steps.length === 0) {
      stepsEl.append(el("div", "dim-text", "  暂无任务拆解"));
    } else {
      for (const st of steps) {
        const icon = st.status === "done" ? "✓" : st.status === "in_progress" ? "▸" : st.status === "failed" ? "✗" : st.status === "skipped" ? "–" : "○";
        const row = el("div", `sb-step ${st.status}`);
        row.append(el("span", "sb-step-icon", icon), el("span", "", st.title));
        stepsEl.append(row);
        if ((st.status === "in_progress" || st.status === "failed") && st.preview) {
          stepsEl.append(el("div", "sb-step-preview", st.preview));
        }
      }
    }
  }

  // 子代理实时观测（仅当存在记录或共享预算活跃时显示，保持单会话零噪音）
  const subBlock = $("sb-subagents-block");
  const subRatio = $("sb-subagents-ratio");
  const subBudgetEl = $("sb-subagents-budget");
  const subListEl = $("sb-subagents-list");
  if (subBlock && subRatio && subBudgetEl && subListEl) {
    const runs = state.subagents ?? [];
    subBlock.classList.toggle("hidden", runs.length === 0);
    if (runs.length > 0) {
      const activeCount = runs.filter((r) => r.status === "running" || r.status === "queued").length;
      subRatio.textContent = activeCount > 0 ? `${activeCount} active / ${runs.length}` : String(runs.length);
      const b = state.subagentBudget;
      if (b) {
        subBudgetEl.classList.remove("hidden");
        subBudgetEl.textContent = `共享预算: steps ${b.usedSteps}/${b.maxTotalSteps} · tools ${b.usedToolCalls}/${b.maxTotalToolCalls}`;
      } else {
        subBudgetEl.classList.add("hidden");
      }
      subListEl.replaceChildren();
      for (const r of runs.slice(-4).reverse()) {
        const icon = r.status === "running" || r.status === "queued" ? "▸" : r.status === "completed" ? "✓" : "✗";
        const cls = r.status === "running" || r.status === "queued" ? "in_progress" : r.status === "completed" ? "done" : "failed";
        const row = el("div", `sb-step ${cls}`);
        row.append(
          el("span", "sb-step-icon", icon),
          el("span", "", `${r.role || r.runId.slice(0, 8)} [${r.status}]`)
        );
        if (r.status === "running" || r.status === "queued") {
          const stopBtn = el("button", "link-btn danger-text", "中止");
          stopBtn.type = "button";
          stopBtn.style.marginLeft = "auto";
          stopBtn.addEventListener("click", async () => {
            await post(`/api/subagents/${encodeURIComponent(r.runId)}/cancel`);
            await refreshSubagentsQuiet();
          });
          row.append(stopBtn);
        }
        subListEl.append(row);
        if (r.lastProgress) {
          subListEl.append(el("div", "sb-step-preview", r.lastProgress));
        }
      }
    }
  }

  // 文件变更（倒序展示，点击选中内联 Diff）
  const ordered = [...(state.fileDiffs ?? [])].reverse();
  const countNode = $("sb-files-count");
  if (countNode) countNode.textContent = String(ordered.length);
  $("open-diff-modal-btn")?.classList.toggle("hidden", ordered.length === 0);

  const listEl = $("sb-files-list");
  const diffBox = $("sb-diff-preview");
  if (!listEl || !diffBox) return;
  listEl.replaceChildren();

  if (ordered.length === 0) {
    listEl.append(el("div", "dim-text", "  暂无文件修改"));
    diffBox.classList.add("hidden");
    return;
  }

  state.selectedFileIndex = Math.max(0, Math.min(ordered.length - 1, state.selectedFileIndex));
  for (let i = 0; i < ordered.length; i++) {
    const ch = ordered[i];
    const row = el("div", `sb-file-row${i === state.selectedFileIndex ? " selected" : ""}`);
    const nameWrap = el("span", "sb-file-name", `${i === state.selectedFileIndex ? "▸ " : "  "}${ch.path}`);
    const statWrap = el("span", "sb-file-stat");
    statWrap.append(el("span", "stat-add", `+${ch.addedLines}`), el("span", "stat-del", `-${ch.removedLines}`));
    row.append(nameWrap, statWrap);
    row.addEventListener("click", () => {
      state.selectedFileIndex = i;
      renderSidebar();
    });
    row.addEventListener("dblclick", () => openDiffModal(i));
    listEl.append(row);
  }

  const selected = ordered[state.selectedFileIndex];
  if (selected) {
    diffBox.classList.remove("hidden");
    $("sb-diff-title").textContent = `Diff · ${selected.path}`;
    renderDiffLinesInto($("sb-diff-lines"), (selected.diffLines ?? []).slice(0, 60));
  }
}

// ── 斜杠命令菜单 & @文件自动补全 ──────────────────────────────────
function getMergedSlashCommands(query = "") {
  return mergeSlashCommandLists(state.serverCommands, query);
}

function getAtMentionMatch(text, cursorPos) {
  const before = text.slice(0, cursorPos);
  const m = /(?:^|[\s(\[{"'`:,，；：])@([^\s"'`<>()[\]{}，。；：、,!?;]*)$/.exec(before);
  if (!m) return null;
  const query = m[1] ?? "";
  const atIdx = before.length - query.length - 1;
  return { query, start: atIdx, end: cursorPos };
}

function applyAutocompleteSelection(chosen, submitIfSlash = false) {
  const input = $("chat-input");
  if (!chosen || !input) return;
  if (state.popupKind === "mention" && state.mentionRange) {
    const val = input.value;
    const before = val.slice(0, state.mentionRange.start);
    const after = val.slice(state.mentionRange.end);
    const inserted = `${chosen.name} `;
    input.value = `${before}${inserted}${after}`;
    const nextPos = before.length + inserted.length;
    input.setSelectionRange(nextPos, nextPos);
    autoResizeInput();
    closeSlashPopup();
    input.focus();
    return;
  }
  closeSlashPopup();
  if (submitIfSlash) {
    input.value = "";
    autoResizeInput();
    void runSlashCommand(chosen.name);
  } else {
    input.value = `${chosen.name} `;
    autoResizeInput();
  }
}

function updateSlashPopupFromInput() {
  const input = $("chat-input");
  const val = input.value;
  clearTimeout(state.mentionFetchTimer);

  if (val.startsWith("/") && !val.includes("\n") && !val.includes(" ")) {
    state.popupKind = "slash";
    state.mentionRange = null;
    state.slashItems = getMergedSlashCommands(val);
    state.slashOpen = state.slashItems.length > 0;
    state.slashSelectedIdx = Math.max(0, Math.min(state.slashItems.length - 1, state.slashSelectedIdx));
    renderSlashPopup();
    return;
  }

  const cursorPos = typeof input.selectionStart === "number" ? input.selectionStart : val.length;
  const mention = getAtMentionMatch(val, cursorPos);
  if (!mention) {
    closeSlashPopup();
    return;
  }

  state.popupKind = "mention";
  state.mentionRange = { start: mention.start, end: mention.end };
  state.mentionFetchTimer = setTimeout(async () => {
    try {
      const data = await api(`/api/files?q=${encodeURIComponent(mention.query)}&limit=16`);
      if (state.popupKind !== "mention") return;
      state.slashItems = (data.files ?? []).map((relPath) => ({
        name: `@${relPath}`,
        description: "引用工作区文件上下文"
      }));
      state.slashOpen = state.slashItems.length > 0;
      state.slashSelectedIdx = 0;
      renderSlashPopup();
    } catch {
      closeSlashPopup();
    }
  }, 60);
}

function closeSlashPopup() {
  clearTimeout(state.mentionFetchTimer);
  state.slashOpen = false;
  state.mentionRange = null;
  state.popupKind = "slash";
  $("slash-popup")?.classList.add("hidden");
}

function renderSlashPopup() {
  const popup = $("slash-popup");
  if (!popup) return;
  if (!state.slashOpen || state.slashItems.length === 0) {
    popup.classList.add("hidden");
    return;
  }
  popup.classList.remove("hidden");
  popup.replaceChildren();
  state.slashItems.forEach((item, idx) => {
    const row = el("div", `slash-item${idx === state.slashSelectedIdx ? " selected" : ""}`);
    row.append(el("span", "slash-name", item.name), el("span", "slash-desc", item.description));
    row.addEventListener("click", () => {
      applyAutocompleteSelection(item, state.popupKind === "slash");
    });
    popup.append(row);
  });
}

function togglePermPopup(force) {
  state.permOpen = force !== undefined ? force : !state.permOpen;
  if (state.permOpen) {
    closeSlashPopup();
    const curIdx = PERMISSION_OPTIONS.findIndex((o) => o.mode === state.permissionMode);
    state.permSelectedIdx = curIdx >= 0 ? curIdx : 0;
  }
  renderPermPopup();
  renderHeaderAndMeta();
}

function renderPermPopup() {
  const popup = $("perm-popup");
  if (!popup) return;
  if (!state.permOpen) {
    popup.classList.add("hidden");
    return;
  }
  popup.classList.remove("hidden");
  popup.replaceChildren(el("div", "perm-popup-title", "权限档位 (Ctrl+P / Shift+Tab)"));
  PERMISSION_OPTIONS.forEach((opt, idx) => {
    const active = opt.mode === state.permissionMode;
    const row = el("div", `perm-option${idx === state.permSelectedIdx ? " selected" : ""}`);
    const top = el("div", "perm-opt-top");
    top.append(el("span", "", `${active ? "●" : "○"} ${opt.icon} ${opt.label}`));
    if (opt.badge) top.append(el("span", "dim-text", `[${opt.badge}]`));
    row.append(top, el("div", "perm-opt-desc", opt.description));
    row.addEventListener("click", async () => {
      togglePermPopup(false);
      await setPermissionMode(opt.mode);
    });
    popup.append(row);
  });
}

// ── 统一居中模态弹窗体系（由 modal-engine.js + modals.js 提供） ──

async function runSlashCommand(rawLine) {
  const trimmed = rawLine.trim();
  const spaceIdx = trimmed.search(/\s/);
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (cmd === "/models" || cmd === "/model") {
    await openModelsModal();
    return;
  }
  if (cmd === "/thinking" || cmd === "/think") {
    await openThinkingModal();
    return;
  }
  if (cmd === "/sessions" || cmd === "/session") {
    await openSessionsModal();
    return;
  }
  if (cmd === "/new") {
    await post("/api/sessions", {});
    await refreshSessions();
    await reloadCurrentMessages();
    return;
  }
  if (cmd === "/fork") {
    const res = await post(`/api/sessions/${encodeURIComponent(state.sessionId)}/fork`, {});
    showToast(`已分叉新会话 ${res.sessionId}`);
    await refreshSessions();
    await reloadCurrentMessages();
    return;
  }
  if (cmd === "/compact") {
    try {
      const res = await post("/api/compact", { instructions: arg || undefined, force: true });
      showToast(res.compacted ? `已压缩 ${res.compactedMessages} 条消息 (${res.beforeTokens}→${res.afterTokens})` : "无需压缩");
      await refreshState();
    } catch (err) {
      showToast(`压缩失败: ${err.message}`, "error");
    }
    return;
  }
  if (cmd === "/tasks") { openTasksModal(); return; }
  if (cmd === "/diff") { openDiffModal(0); return; }
  if (cmd === "/keys" || cmd === "/shortcuts") { openKeysModal(); return; }
  if (cmd === "/help") { openHelpModal(); return; }
  if (cmd === "/trajectory" || cmd === "/trace") { await openTrajectoryModal(); return; }
  if (cmd === "/cost") { await openCostModal(); return; }
  if (cmd === "/doctor") { await openDoctorModal(); return; }
  if (cmd === "/update" && !arg) { await openUpdateModal("check"); return; }
  if (cmd === "/init" && !arg) { await openInitModal(); return; }
  if (cmd === "/tools") { await openToolsModal(); return; }
  if (cmd === "/plugins") { await openPluginsModal(); return; }
  if (cmd === "/mcp" && !arg) { await openMcpModal(); return; }
  if (cmd === "/hooks") { await openHooksModal(); return; }
  if (cmd === "/commands" && !arg) { await openCommandsModal(); return; }
  if (cmd === "/rag") { await openRagModal(arg); return; }
  if (cmd === "/agents") { await openAgentsModal(); return; }
  if (cmd === "/perm") { togglePermPopup(true); return; }
  if (cmd === "/clear") {
    state.entries = [];
    renderTranscript();
    return;
  }

  // 兜底转发给 CommandRegistry（如自定义插件注册的斜杠命令或带参 /mcp）
  try {
    const res = await post("/api/commands/execute", { line: trimmed });
    if (!res.handled) {
      showToast(`未知命令: ${cmd}`, "error");
      return;
    }
    if (res.action === "prompt" && typeof res.prompt === "string" && res.prompt.trim() !== "") {
      await post("/api/chat/turn", { input: res.prompt });
      setRunning(true);
      return;
    }
    const outputLines = res.lines ?? [];
    if (state.entries.length === 0) {
      if (outputLines.length > 0) {
        const hasError = outputLines.some((l) => l.kind === "error");
        const hasWarn = outputLines.some((l) => l.kind === "warn");
        const joined = outputLines.map((l) => l.text).join("\n");
        setWelcomeNotice(joined, hasError ? "error" : hasWarn ? "warn" : "info");
      }
    } else {
      for (const l of outputLines) {
        state.entries.push({ kind: "note", level: l.kind === "error" ? "error" : l.kind === "warn" ? "warn" : "", text: l.text });
      }
    }
    if (res.action === "clear") state.entries = [];
    renderTranscript();
  } catch (err) {
    showToast(`命令执行失败: ${err.message}`, "error");
  }
}

// ── 数据刷新与 SSE 订阅 ──────────────────────────────────────────
async function refreshState() {
  const data = await api("/api/state");
  state.version = data.version || state.version;
  state.cwd = data.cwd || state.cwd;
  state.sessionId = data.sessionId || "";
  state.mode = data.mode || "build";
  state.permissionMode = data.permissionMode || "ask";
  state.toolNames = data.toolNames ?? [];
  state.currentModel = data.model;
  state.taskPlan = data.taskPlan ?? { steps: [], updatedAt: "" };
  state.fileDiffs = data.fileDiffs ?? [];
  state.subagents = data.subagents ?? [];
  state.subagentBudget = data.subagentBudget ?? null;
  state.plugins = data.plugins ?? [];
  state.pendingApprovals = data.pendingApprovals ?? [];
  state.pendingQuestions = data.pendingQuestions ?? [];
  if (data.contextPressure) {
    state.maxContextTokens = data.contextPressure.maxContextTokens || 128000;
    state.contextTokens = data.contextPressure.estimatedTokens ?? state.contextTokens;
  }
  setRunning(Boolean(data.isRunning));
  renderHeaderAndMeta();
  renderSidebar();
  syncViewMode();
}

async function refreshSessions() {
  try {
    const data = await api("/api/sessions");
    state.sessionId = data.currentSessionId || state.sessionId;
    state.sessions = data.sessions ?? [];
    renderSessionDrawer();
  } catch {
    /* 静默 */
  }
}

function renderSessionDrawer() {
  const list = $("session-list");
  if (!list) return;
  const kw = ($("session-filter")?.value ?? "").trim().toLowerCase();
  list.replaceChildren();
  const filtered = kw
    ? state.sessions.filter((s) => s.sessionId.toLowerCase().includes(kw) || (s.preview ?? "").toLowerCase().includes(kw))
    : state.sessions;
  if (filtered.length === 0) {
    list.append(el("li", "dim-text", kw ? "无匹配会话" : "暂无历史会话"));
    return;
  }
  for (const s of filtered) {
    const li = el("li", `session-item${s.active ? " active" : ""}`);
    li.append(el("div", "session-id", s.sessionId), el("div", "session-preview", s.preview || `${s.messageCount} 条消息`));
    li.addEventListener("click", () => {
      void switchSession(s.sessionId);
      toggleDrawer(false);
    });
    const acts = el("div", "session-actions");
    const forkBtn = el("button", "tui-btn small", "分叉");
    forkBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!s.active) await post(`/api/sessions/${encodeURIComponent(s.sessionId)}/switch`);
      await post(`/api/sessions/${encodeURIComponent(s.sessionId)}/fork`, {});
      await refreshSessions();
      await reloadCurrentMessages();
    });
    const delBtn = el("button", "tui-btn small danger", "删除");
    delBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      await api(`/api/sessions/${encodeURIComponent(s.sessionId)}`, { method: "DELETE" });
      await refreshSessions();
      await reloadCurrentMessages();
    });
    acts.append(forkBtn, delBtn);
    li.append(acts);
    list.append(li);
  }
}

async function refreshModels() {
  try {
    const data = await api("/api/models");
    state.models = data.presets ?? [];
    state.currentModel = data.current;
    renderHeaderAndMeta();
  } catch {
    /* 未装配时静默 */
  }
}

async function refreshPlugins() {
  try {
    const data = await api("/api/plugins");
    state.plugins = data.plugins ?? [];
  } catch {
    /* 静默 */
  }
}

async function refreshCommands() {
  try {
    const data = await api("/api/commands");
    state.serverCommands = data.commands ?? [];
  } catch {
    /* 静默 */
  }
}

async function switchSession(sessionId) {
  if (sessionId === state.sessionId) return;
  try {
    const res = await post(`/api/sessions/${encodeURIComponent(sessionId)}/switch`);
    state.sessionId = res.sessionId;
    loadHistoryIntoEntries(res.messages ?? []);
    await refreshSessions();
    await refreshState();
  } catch (err) {
    showToast(`会话切换失败: ${err.message}`, "error");
  }
}

async function reloadCurrentMessages() {
  if (!state.sessionId) {
    loadHistoryIntoEntries([]);
    return;
  }
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/messages`);
    loadHistoryIntoEntries(data.messages ?? []);
  } catch {
    loadHistoryIntoEntries([]);
  }
}

async function setRuntimeMode(next) {
  try {
    const res = await post("/api/mode", { mode: next });
    state.mode = res?.mode ?? next;
    renderHeaderAndMeta();
  } catch (err) {
    showToast(`模式切换失败: ${err.message}`, "error");
  }
}

async function setPermissionMode(mode) {
  try {
    const res = await post("/api/permission", { permissionMode: mode });
    state.permissionMode = res?.permissionMode ?? mode;
    renderHeaderAndMeta();
    renderPermPopup();
  } catch (err) {
    showToast(`权限切换失败: ${err.message}`, "error");
  }
}

const SSE_EVENTS = [
  "agent:turn:start", "agent:step:start", "agent:text:delta", "agent:step:end",
  "agent:tool:start", "agent:tool:end", "agent:artifact:created", "agent:question:answered", "agent:turn:end",
  "web:turn:error", "context:compacted",
  "approval:pending", "approval:resolved",
  "question:pending", "question:resolved",
  "task:plan:updated", "task:files:updated", "policy:decision",
  "runtime:mode:changed", "runtime:permission:changed", "model:switched",
  "session:switched", "session:forked", "session:deleted", "session:cleared",
  "session:active-deleted", "plugins:changed",
  "subagent:spawned", "subagent:progress", "subagent:completed",
  "subagent:failed", "subagent:cancelled"
];

function handleSseEvent(name, data) {
  switch (name) {
    case "agent:turn:start":
      state.turnStartMs = Date.now();
      setRunning(true);
      setWelcomeNotice("");
      if (!state.sessionTitle && data.userInput) {
        const line = String(data.userInput).replace(/\s+/g, " ").trim();
        state.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
      }
      if (state.optimisticTurnPending) {
        state.optimisticTurnPending = false;
        const lastUser = [...state.entries].reverse().find((e) => e.kind === "user" && e.optimistic);
        if (lastUser) {
          lastUser.text = data.userInput ?? lastUser.text;
          delete lastUser.optimistic;
        } else {
          state.entries.push({ kind: "user", text: data.userInput ?? "" });
        }
        if (!state.entries.some((e) => e.kind === "thinking")) {
          state.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
        }
      } else {
        state.entries.push({ kind: "user", text: data.userInput ?? "" });
        state.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
      }
      state.userScrolledUp = false;
      renderTranscript();
      renderSidebar();
      break;

    case "agent:step:end": {
      if (data.usage?.totalTokens) {
        state.contextTokens = data.usage.totalTokens;
        renderSidebar();
      }
      break;
    }

    case "agent:text:delta": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      const last = state.entries[state.entries.length - 1];
      if (last && last.kind === "assistant" && last.step === data.step) {
        last.text += data.delta ?? "";
      } else {
        state.entries.push({ kind: "assistant", step: data.step, text: data.delta ?? "" });
      }
      scheduleTranscriptRender();
      break;
    }

    case "agent:tool:start": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      state.entries.push({
        kind: "tool",
        callId: data.callId,
        name: data.name,
        rawArguments: data.rawArguments ?? "",
        argsPreview: formatArgsPreview(data.rawArguments ?? ""),
        status: "running",
        startedAt: Date.now(),
        collapsed: true
      });
      renderTranscript();
      break;
    }

    case "agent:tool:end": {
      const target = [...state.entries].reverse().find((e) => e.kind === "tool" && e.callId === data.callId);
      if (target) {
        target.status = data.ok ? "ok" : "error";
        target.elapsedMs = target.startedAt ? Date.now() - target.startedAt : undefined;
        target.fullOutput = data.fullOutput ?? data.outputPreview ?? "";
        const compact = target.fullOutput.replace(/\r?\n/g, " ⏎ ").trim();
        target.resultPreview = compact.length > 72 ? `${compact.slice(0, 69)}...` : (compact || "done");
      }
      renderTranscript();
      break;
    }

    case "agent:artifact:created":
      if (Array.isArray(data.artifacts) && data.artifacts.length > 0) {
        state.entries.push({
          kind: "artifact",
          callId: data.callId,
          toolName: data.toolName,
          artifacts: data.artifacts
        });
        renderTranscript();
      }
      break;

    case "agent:question:answered":
      if (data.content) {
        state.entries.push({ kind: "note", level: "", text: data.content });
        renderTranscript();
      }
      break;

    case "agent:turn:end": {
      state.optimisticTurnPending = false;
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      setRunning(false);
      if (data.usage?.totalTokens) {
        state.lastTokens += data.usage.totalTokens;
      }
      if (typeof data.contextTokens === "number" && data.contextTokens > 0) {
        state.contextTokens = data.contextTokens;
      } else if (data.usage?.totalTokens && state.contextTokens === 0) {
        state.contextTokens = data.usage.totalTokens;
      }
      const elapsedSec = ((Date.now() - (state.turnStartMs || Date.now())) / 1000).toFixed(2);
      state.entries.push({
        kind: "turn_summary",
        elapsedSec,
        summary: {
          mode: state.mode,
          status: data.status,
          steps: data.steps ?? 0,
          toolCallsExecuted: data.toolCallsExecuted ?? 0,
          usage: data.usage,
          endReason: data.endReason
        }
      });
      if (data.status === "error" && data.error) {
        state.entries.push({ kind: "note", level: "error", text: `✗ 回合异常: ${data.error}` });
      }
      setStatusMsg(`回合结束: ${data.status}`);
      renderTranscript();
      renderSidebar();
      void refreshSessions();
      break;
    }

    case "web:turn:error":
      state.optimisticTurnPending = false;
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      setRunning(false);
      if (data.error) {
        state.entries.push({ kind: "note", level: "error", text: `✗ 执行错误: ${data.error}` });
        renderTranscript();
      }
      break;

    case "context:compacted":
      if (typeof data.afterTokens === "number") {
        state.contextTokens = data.afterTokens;
        renderSidebar();
      }
      showToast(`上下文已压缩 (${data.beforeTokens ?? ""}→${data.afterTokens ?? ""} tokens)`);
      void refreshState();
      break;

    case "policy:decision":
      if (data.decision === "deny" && data.reason) {
        state.entries.push({ kind: "note", level: "warn", text: `⚠ 策略拦截 [${data.toolName}]: ${data.reason}` });
        renderTranscript();
      }
      break;

    case "approval:pending":
      state.pendingApprovals.push(data);
      state.dockSelectedIdx = 0;
      syncViewMode();
      break;

    case "approval:resolved":
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.approvalId !== data.approvalId);
      state.dockSelectedIdx = 0;
      if (data.reason !== "session_memory") {
        state.entries.push({ kind: "note", level: "", text: `ℹ 审批已${data.approved ? "批准" : "拒绝"}（${data.reason}）` });
      }
      renderTranscript();
      break;

    case "question:pending":
      state.pendingQuestions.push(data);
      initQuestionDraft(data);
      syncViewMode();
      break;

    case "question:resolved":
      state.pendingQuestions = state.pendingQuestions.filter((q) => q.questionId !== data.questionId);
      if (state.questionDraft?.questionId === data.questionId) state.questionDraft = null;
      syncViewMode();
      break;

    case "task:plan:updated":
      state.taskPlan = data;
      renderSidebar();
      break;

    case "task:files:updated":
      state.fileDiffs = data ?? [];
      if (state.fileDiffs.length > 0) state.selectedFileIndex = 0;
      renderSidebar();
      break;

    case "runtime:mode:changed":
      state.mode = data.mode;
      renderHeaderAndMeta();
      break;

    case "runtime:permission:changed":
      state.permissionMode = data.permissionMode;
      renderHeaderAndMeta();
      break;

    case "model:switched":
      void refreshModels();
      break;

    case "session:switched":
    case "session:forked":
    case "session:deleted":
    case "session:cleared":
    case "session:active-deleted":
      void refreshSessions();
      void refreshState();
      break;

    case "plugins:changed":
      void refreshPlugins();
      void refreshState();
      break;

    case "subagent:spawned": {
      const idx = state.subagents.findIndex((r) => r.runId === data.runId);
      const entry = {
        runId: data.runId,
        role: data.role || "subagent",
        backend: data.backend || "builtin",
        mode: data.mode || "isolated",
        depth: data.depth ?? 1,
        task: "",
        status: "running",
        steps: 0,
        toolCallsExecuted: 0
      };
      if (idx >= 0) Object.assign(state.subagents[idx], entry);
      else state.subagents.push(entry);
      renderSidebar();
      void refreshSubagentsQuiet();
      break;
    }

    case "subagent:progress": {
      if (data.budget) state.subagentBudget = data.budget;
      const target = state.subagents.find((r) => r.runId === data.runId);
      if (target) {
        if (typeof data.message === "string") target.lastProgress = data.message;
        if (typeof data.steps === "number") target.steps = data.steps;
        if (typeof data.toolCallsExecuted === "number") target.toolCallsExecuted = data.toolCallsExecuted;
        renderSidebar();
      } else if (data.budget) {
        renderSidebar();
      }
      if (state.modal?.kind === "agents") {
        void refreshSubagentsQuiet();
      }
      break;
    }

    case "subagent:completed":
    case "subagent:failed":
    case "subagent:cancelled":
      void refreshSubagentsQuiet();
      break;

    default:
      break;
  }
}

async function connectSse() {
  clearTimeout(state.reconnectTimer);
  try {
    const { ticket } = await post("/api/auth/sse-ticket");
    state.eventSource?.close();
    const source = new EventSource(`/api/events?ticket=${encodeURIComponent(ticket)}`);
    state.eventSource = source;
    source.onopen = () => {
      const wasDisconnected = !state.sseConnected;
      state.sseConnected = true;
      setConnection(true);
      if (wasDisconnected) {
        void refreshState().catch(() => {});
      }
    };
    source.onerror = () => {
      state.sseConnected = false;
      setConnection(false);
      source.close();
      state.reconnectTimer = setTimeout(connectSse, 2000);
    };
    for (const name of SSE_EVENTS) {
      source.addEventListener(name, (ev) => {
        try {
          handleSseEvent(name, JSON.parse(ev.data));
        } catch {
          /* 忽略非法帧 */
        }
      });
    }
  } catch (err) {
    state.sseConnected = false;
    setConnection(false);
    if (err.status === 401) {
      clearToken();
      $("token-gate").classList.remove("hidden");
      $("token-error").textContent = "令牌无效，请重新输入。";
      return;
    }
    state.reconnectTimer = setTimeout(connectSse, 2000);
  }
}

// ── 输入发送与全局热键 ───────────────────────────────────────────
function autoResizeInput() {
  const input = $("chat-input");
  if (!input) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(160, Math.max(24, input.scrollHeight))}px`;
}

const pendingAttachments = [];
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function renderAttachmentBar() {
  const bar = $("attachment-bar");
  if (!bar) return;
  bar.textContent = "";
  if (pendingAttachments.length === 0) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  pendingAttachments.forEach((att, idx) => {
    const chip = document.createElement("span");
    chip.className = "attachment-chip";
    const label = att.type === "image" ? `🖼 ${att.alt || att.source.mediaType}` : `📄 ${att.filename}`;
    chip.append(document.createTextNode(label));
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "attachment-rm";
    rm.textContent = "×";
    rm.addEventListener("click", () => {
      pendingAttachments.splice(idx, 1);
      renderAttachmentBar();
    });
    chip.append(rm);
    bar.append(chip);
  });
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

async function handleSelectedFiles(fileList) {
  for (const file of Array.from(fileList || [])) {
    if (pendingAttachments.length >= 8) {
      showToast("单条消息最多附加 8 个文件", "error");
      break;
    }
    if (file.size > 5 * 1024 * 1024) {
      showToast(`文件 '${file.name}' 超过 5MB 上限`, "error");
      continue;
    }
    const mime = file.type || "application/octet-stream";
    if (IMAGE_MIMES.has(mime)) {
      const data = await readFileAsBase64(file);
      pendingAttachments.push({
        type: "image",
        source: { type: "base64", mediaType: mime, data },
        alt: file.name
      });
    } else if (
      mime.startsWith("text/") ||
      mime === "application/json" ||
      mime === "image/svg+xml" ||
      /\.(md|txt|json|yaml|yml|ts|js|mjs|py|c|h|cpp|eprj3|kicad_sch|kicad_pcb|csv|xml|svg)$/i.test(file.name)
    ) {
      const text = await file.text();
      pendingAttachments.push({
        type: "file",
        filename: file.name,
        mimeType: mime,
        source: { type: "text", text },
        sizeBytes: file.size
      });
    } else {
      const data = await readFileAsBase64(file);
      pendingAttachments.push({
        type: "file",
        filename: file.name,
        mimeType: mime,
        source: { type: "base64", data },
        sizeBytes: file.size
      });
    }
  }
  renderAttachmentBar();
}

async function sendCurrentInput() {
  if (state.isRunning) {
    try {
      const res = await post("/api/chat/cancel");
      if (!res || res.cancelled === false) {
        state.optimisticTurnPending = false;
        state.entries = state.entries.filter((e) => e.kind !== "thinking");
        setRunning(false);
        setStatusMsg("当前无进行中回合，已同步最新状态");
        renderTranscript();
        await refreshState();
        await reloadCurrentMessages();
      } else {
        setStatusMsg("正在取消当前回合...");
        // 若 SSE 意外断连导致未收到 turn:end，兜底同步运行态
        setTimeout(() => {
          if (state.isRunning) {
            void refreshState().then(() => {
              if (!state.isRunning) {
                state.entries = state.entries.filter((e) => e.kind !== "thinking");
                renderTranscript();
                void reloadCurrentMessages();
              }
            }).catch(() => {});
          }
        }, 2500);
      }
    } catch (err) {
      showToast(`取消失败: ${err.message}`, "error");
    }
    return;
  }
  const chatInputEl = $("chat-input");
  const input = chatInputEl.value.trim();
  const attachments = pendingAttachments.splice(0, pendingAttachments.length);
  renderAttachmentBar();
  if (!input && attachments.length === 0) {
    if (chatInputEl.value !== "") {
      chatInputEl.value = "";
      autoResizeInput();
    }
    return;
  }

  if (input) {
    state.inputHistory.push(input);
    state.inputHistoryIdx = -1;
  }
  chatInputEl.value = "";
  autoResizeInput();
  closeSlashPopup();
  queueMicrotask(() => {
    if (chatInputEl.value.trim() === "" && chatInputEl.value !== "") {
      chatInputEl.value = "";
      autoResizeInput();
    }
  });

  if (input.startsWith("/") && attachments.length === 0) {
    await runSlashCommand(input);
    return;
  }

  const displayText =
    input ||
    `[附件: ${attachments.map((a) => (a.type === "image" ? a.alt || "image" : a.filename)).join(", ")}]`;

  try {
    // 立即切入对话视图并展示用户消息，避免等待 SSE 首帧或短时断连造成页面停留在欢迎页
    state.optimisticTurnPending = true;
    state.turnStartMs = Date.now();
    if (!state.sessionTitle && displayText) {
      const line = displayText.replace(/\s+/g, " ").trim();
      state.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
    }
    state.entries.push({ kind: "user", text: displayText, optimistic: true });
    state.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
    state.userScrolledUp = false;
    setRunning(true);
    setWelcomeNotice("");
    renderTranscript();
    renderSidebar();

    if (!state.sseConnected) {
      void connectSse();
    }

    await post("/api/chat/turn", {
      input,
      ...(attachments.length > 0 ? { attachments } : {})
    });
  } catch (err) {
    state.optimisticTurnPending = false;
    state.entries = state.entries.filter((e) => !(e.kind === "user" && e.optimistic) && e.kind !== "thinking");
    setRunning(false);
    renderTranscript();
    showToast(`发送失败: ${err.message}`, "error");
    $("chat-input").value = input;
    pendingAttachments.push(...attachments);
    renderAttachmentBar();
    autoResizeInput();
  }
}

function toggleDrawer(force) {
  const drawer = $("session-drawer");
  const backdrop = $("drawer-backdrop");
  if (!drawer || !backdrop) return;
  const open = force !== undefined ? force : drawer.classList.contains("hidden");
  drawer.classList.toggle("hidden", !open);
  backdrop.classList.toggle("hidden", !open);
}

function bindEvents() {
  let lastEnterSubmitAt = 0;
  const markEnterSubmitted = () => {
    lastEnterSubmitAt = Date.now();
  };

  const attachBtn = $("attach-btn");
  const attachInput = $("attach-file-input");
  if (attachBtn && attachInput) {
    attachBtn.addEventListener("click", () => attachInput.click());
    attachInput.addEventListener("change", () => {
      void handleSelectedFiles(attachInput.files).finally(() => {
        attachInput.value = "";
      });
    });
  }

  const input = $("chat-input");
  input.addEventListener("compositionstart", () => { state.imeComposing = true; });
  input.addEventListener("compositionend", () => { state.imeComposing = false; });
  input.addEventListener("beforeinput", (ev) => {
    if (ev.inputType === "insertLineBreak" && Date.now() - lastEnterSubmitAt < 120) {
      ev.preventDefault();
    }
  });
  input.addEventListener("input", () => {
    // 拦截 Enter 提交后由浏览器/自动化注入的残留换行符，确保输入框彻底归空并恢复 placeholder
    if (Date.now() - lastEnterSubmitAt < 120 && input.value.trim() === "" && input.value !== "") {
      input.value = "";
    }
    autoResizeInput();
    updateSlashPopupFromInput();
  });

  // 支持 Ctrl+V 直接粘贴剪贴板截图/文件
  input.addEventListener("paste", (ev) => {
    const items = Array.from(ev.clipboardData?.items || []);
    const files = items
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (files.length > 0) {
      ev.preventDefault();
      void handleSelectedFiles(files);
    }
  });

  // 支持拖拽图片/Office/PDF/代码文件到输入卡片
  const inputCard = $("input-card");
  if (inputCard) {
    inputCard.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      inputCard.classList.add("drag-over");
    });
    inputCard.addEventListener("dragleave", () => {
      inputCard.classList.remove("drag-over");
    });
    inputCard.addEventListener("drop", (ev) => {
      ev.preventDefault();
      inputCard.classList.remove("drag-over");
      const files = ev.dataTransfer?.files;
      if (files && files.length > 0) {
        void handleSelectedFiles(files);
      }
    });
  }

  input.addEventListener("keydown", (ev) => {
    if (state.modal) return;
    if (state.imeComposing || ev.isComposing) return;

    if (state.permOpen) {
      if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
        ev.preventDefault();
        state.permSelectedIdx = (state.permSelectedIdx + (ev.key === "ArrowDown" ? 1 : -1) + PERMISSION_OPTIONS.length) % PERMISSION_OPTIONS.length;
        renderPermPopup();
        return;
      }
      if (ev.key === "Enter") {
        ev.preventDefault();
        const chosen = PERMISSION_OPTIONS[state.permSelectedIdx];
        togglePermPopup(false);
        if (chosen) void setPermissionMode(chosen.mode);
        return;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        togglePermPopup(false);
        return;
      }
    }

    if (state.slashOpen) {
      if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
        ev.preventDefault();
        state.slashSelectedIdx = (state.slashSelectedIdx + (ev.key === "ArrowDown" ? 1 : -1) + state.slashItems.length) % state.slashItems.length;
        renderSlashPopup();
        return;
      }
      if (ev.key === "Tab") {
        ev.preventDefault();
        const chosen = state.slashItems[state.slashSelectedIdx];
        applyAutocompleteSelection(chosen, false);
        return;
      }
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        ev.stopPropagation();
        markEnterSubmitted();
        const chosen = state.slashItems[state.slashSelectedIdx];
        applyAutocompleteSelection(chosen, state.popupKind === "slash");
        return;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeSlashPopup();
        return;
      }
    }

    if (ev.key === "Tab" && !ev.shiftKey && input.value === "") {
      ev.preventDefault();
      const next = state.mode === "plan" ? "build" : "plan";
      void setRuntimeMode(next);
      return;
    }

    if (ev.key === "ArrowUp" && input.selectionStart === 0 && input.selectionEnd === 0 && state.inputHistory.length > 0) {
      ev.preventDefault();
      state.inputHistoryIdx = state.inputHistoryIdx === -1
        ? state.inputHistory.length - 1
        : Math.max(0, state.inputHistoryIdx - 1);
      input.value = state.inputHistory[state.inputHistoryIdx];
      autoResizeInput();
      return;
    }

    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      ev.stopPropagation();
      markEnterSubmitted();
      void sendCurrentInput();
    }
  });

  // 全局键盘热键（与 cli-tui 对齐）
  document.addEventListener("keydown", (ev) => {
    if (state.modal) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeModal(state.modalStack.length > 0);
        return;
      }
      if (ev.ctrlKey && ev.key.toLowerCase() === "k" && state.modal.title?.startsWith("模型切换")) {
        ev.preventDefault();
        const sel = getCurrentSelectedModalItem();
        if (sel?.entry?.envNames?.length) openApiKeyModal(sel.entry, true);
        return;
      }
      if (!state.modal.inputMode && state.modal.items) {
        const selectable = getFilteredModalItems().filter((it) => !it.isHeader);
        if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
          ev.preventDefault();
          if (selectable.length > 0) {
            state.modalSelectedIdx = (state.modalSelectedIdx + (ev.key === "ArrowDown" ? 1 : -1) + selectable.length) % selectable.length;
            renderModal();
          }
          return;
        }
        if (ev.key === "Enter" && !state.imeComposing) {
          ev.preventDefault();
          const sel = selectable[state.modalSelectedIdx];
          if (sel) state.modal.onSelect?.(sel);
          return;
        }
      }
      return;
    }

    if (handlePromptDockKey(ev)) return;

    if (ev.key === "Tab" && ev.shiftKey) {
      ev.preventDefault();
      togglePermPopup();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "p") {
      ev.preventDefault();
      togglePermPopup();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "b") {
      ev.preventDefault();
      if (window.innerWidth <= 960) document.body.classList.toggle("force-show-right");
      else document.body.classList.toggle("collapse-right");
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "o") {
      ev.preventDefault();
      toggleAllToolOutputs();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "e") {
      ev.preventDefault();
      toggleAllToolGroups();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "g") {
      ev.preventDefault();
      openDiffModal(state.selectedFileIndex);
      return;
    }
    if (ev.key === "F1" || (ev.altKey && ev.key.toLowerCase() === "k")) {
      ev.preventDefault();
      openKeysModal();
      return;
    }
    if (ev.altKey && ev.key.toLowerCase() === "s") {
      ev.preventDefault();
      toggleDrawer();
      return;
    }
    if (ev.key === "Escape" && state.isRunning) {
      ev.preventDefault();
      void sendCurrentInput();
    }
  });

  // 弹窗过滤与输入提交
  $("dialog-search-input")?.addEventListener("input", (ev) => {
    state.modalSearch = ev.target.value;
    state.modalSelectedIdx = 0;
    renderModal();
  });
  $("dialog-value-input")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !state.imeComposing && !ev.isComposing) {
      ev.preventDefault();
      state.modal?.onSubmitInput?.(ev.target.value);
    }
  });
  $("dialog-value-submit")?.addEventListener("click", () => {
    state.modal?.onSubmitInput?.($("dialog-value-input").value);
  });
  $("dialog-back-btn")?.addEventListener("click", () => closeModal(true));
  $("dialog-close-btn")?.addEventListener("click", () => closeModal(false));

  // 时间线滚动侦听 + Jump to latest
  const timeline = $("timeline");
  timeline?.addEventListener("scroll", () => {
    const dist = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
    state.userScrolledUp = dist > 28;
    updateJumpLatestPill();
  });
  $("jump-latest-btn")?.addEventListener("click", () => {
    state.userScrolledUp = false;
    timeline.scrollTop = timeline.scrollHeight;
    updateJumpLatestPill();
  });

  // 按钮绑定
  $("send-btn")?.addEventListener("click", () => void sendCurrentInput());
  $("meta-mode-btn")?.addEventListener("click", () => {
    const next = state.mode === "plan" ? "build" : "plan";
    void setRuntimeMode(next);
  });
  $("meta-model-btn")?.addEventListener("click", () => void openModelsModal());
  $("meta-thinking-btn")?.addEventListener("click", () => void openThinkingModal());
  $("meta-perm-btn")?.addEventListener("click", () => togglePermPopup());

  $("welcome-help-link")?.addEventListener("click", openHelpModal);
  $("welcome-tools-link")?.addEventListener("click", () => void openToolsModal());
  $("open-commands-btn")?.addEventListener("click", openHelpModal);
  $("open-models-btn")?.addEventListener("click", () => void openModelsModal());
  $("toggle-groups-btn")?.addEventListener("click", toggleAllToolGroups);
  $("toggle-tools-btn")?.addEventListener("click", toggleAllToolOutputs);
  $("open-diff-modal-btn")?.addEventListener("click", () => openDiffModal(state.selectedFileIndex));
  $("toggle-sidebar-btn")?.addEventListener("click", () => {
    if (window.innerWidth <= 960) document.body.classList.toggle("force-show-right");
    else document.body.classList.toggle("collapse-right");
  });
  $("sb-diff-expand")?.addEventListener("click", () => openDiffModal(state.selectedFileIndex));
  $("sb-agents-modal-btn")?.addEventListener("click", () => void openAgentsModal());

  $("open-drawer-btn")?.addEventListener("click", () => toggleDrawer(true));
  $("close-drawer-btn")?.addEventListener("click", () => toggleDrawer(false));
  $("drawer-backdrop")?.addEventListener("click", () => toggleDrawer(false));
  $("session-filter")?.addEventListener("input", renderSessionDrawer);
  $("drawer-new-session")?.addEventListener("click", async () => {
    await post("/api/sessions", {});
    await refreshSessions();
    await reloadCurrentMessages();
    toggleDrawer(false);
  });
  $("drawer-sessions-modal")?.addEventListener("click", () => {
    toggleDrawer(false);
    void openSessionsModal();
  });

  const submitToken = async () => {
    const value = $("token-input").value.trim();
    if (!value) return;
    setToken(value);
    try {
      await api("/api/state");
      $("token-error").textContent = "";
      $("token-gate").classList.add("hidden");
      await bootstrap();
    } catch {
      clearToken();
      $("token-error").textContent = "令牌无效，请核对启动横幅后重试。";
    }
  };
  $("token-submit")?.addEventListener("click", () => void submitToken());
  $("token-input")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void submitToken();
    }
  });
}

// ── 启动 ─────────────────────────────────────────────────────────
async function bootstrap() {
  await Promise.all([refreshState(), refreshSessions(), refreshModels(), refreshCommands()]);
  await reloadCurrentMessages();
  await connectSse();
}

const wLogo = $("welcome-logo");
if (wLogo) wLogo.replaceChildren(createLinEdaLogoSvg("lineda-logo-hero"));
const dLogo = $("drawer-brand-logo");
if (dLogo) dLogo.replaceChildren(createLinEdaLogoSvg("lineda-logo"));

bindEvents();
syncViewMode();
renderHeaderAndMeta();

// 启动时优先从免鉴权 /api/health 拉取运行时真实版本号，避免未鉴权阶段显示过期版本
fetch("/api/health")
  .then((r) => (r.ok ? r.json() : null))
  .then((data) => {
    if (data && typeof data.version === "string" && data.version && !state.version) {
      state.version = data.version;
      renderHeaderAndMeta();
    }
  })
  .catch(() => {});

if (!getToken()) {
  $("token-gate").classList.remove("hidden");
} else {
  bootstrap().catch((err) => {
    if (err.status === 401) {
      clearToken();
      $("token-gate").classList.remove("hidden");
      $("token-error").textContent = "令牌无效，请重新输入。";
    } else {
      setStatusMsg(`初始化失败: ${err.message}`);
    }
  });
}
