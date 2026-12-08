/**
 * LinEDA Web UI 原地交互面板 (PromptDock：审批与 tool-question 提问交互)
 */

import { $, el, renderDiffLinesInto, showToast } from "./markdown.js";
import { hasActiveDock, post, state } from "./state.js";

let syncViewCallback = () => {};

export function configurePromptDock(options = {}) {
  if (typeof options.onSyncViewMode === "function") {
    syncViewCallback = options.onSyncViewMode;
  }
}

export function initQuestionDraft(qItem) {
  state.questionDraft = {
    questionId: qItem.questionId,
    questions: qItem.questions,
    qIdx: 0,
    answers: qItem.questions.map(() => new Set()),
    customInputs: qItem.questions.map(() => ""),
    editingCustom: false
  };
  state.dockSelectedIdx = 0;
}

function getCurrentDockOptions() {
  if (state.pendingApprovals.length > 0) {
    const item = state.pendingApprovals[0];
    const opts = [{ id: "allow", label: "允许执行", description: "仅本次放行该操作" }];
    if (!item.requireExplicitConfirm) {
      opts.push({ id: "allow_session", label: "本次会话始终允许", description: `本会话内自动放行 ${item.toolName}` });
    }
    opts.push({ id: "deny", label: "拒绝执行", description: "拦截本次工具调用" });
    return opts;
  }
  if (state.questionDraft) {
    const q = state.questionDraft.questions[state.questionDraft.qIdx];
    const opts = q.options.map((o, idx) => ({ id: `opt_${idx}`, label: o.label, description: o.description }));
    if (q.allowCustom !== false) {
      opts.push({ id: "__custom__", label: "自定义输入", description: "输入自己的回答", isCustom: true });
    }
    return opts;
  }
  return [];
}

async function submitApprovalDecision(optId) {
  const item = state.pendingApprovals[0];
  if (!item) return;
  const approved = optId === "allow" || optId === "allow_session";
  const scope = optId === "allow_session" ? "session" : "once";
  try {
    await post(`/api/approvals/${encodeURIComponent(item.approvalId)}/decision`, { approved, scope });
  } catch (err) {
    showToast(`审批提交失败: ${err.message}`, "error");
    state.pendingApprovals.shift();
    syncViewCallback();
  }
}

async function submitQuestionAnswers(cancelled) {
  const draft = state.questionDraft;
  if (!draft) return;
  let payload = null;
  if (!cancelled) {
    payload = draft.questions.map((q, i) => {
      const selected = [...draft.answers[i]];
      const custom = draft.customInputs[i].trim();
      if (custom) selected.push(custom);
      return selected;
    });
  }
  try {
    await post(`/api/questions/${encodeURIComponent(draft.questionId)}/answer`, { answers: payload });
  } catch (err) {
    showToast(`提交回答失败: ${err.message}`, "error");
    state.pendingQuestions.shift();
    state.questionDraft = null;
    syncViewCallback();
  }
}

function confirmQuestionOption(idx) {
  const draft = state.questionDraft;
  if (!draft) return;
  const q = draft.questions[draft.qIdx];
  const opts = getCurrentDockOptions();
  const opt = opts[idx];
  if (!opt) return;

  if (opt.isCustom) {
    draft.editingCustom = true;
    renderPromptDock();
    return;
  }

  if (q.multiple) {
    if (draft.answers[draft.qIdx].has(opt.label)) draft.answers[draft.qIdx].delete(opt.label);
    else draft.answers[draft.qIdx].add(opt.label);
    renderPromptDock();
    return;
  }

  draft.answers[draft.qIdx] = new Set([opt.label]);
  draft.customInputs[draft.qIdx] = "";
  if (draft.qIdx + 1 < draft.questions.length) {
    draft.qIdx += 1;
    state.dockSelectedIdx = 0;
    draft.editingCustom = false;
    renderPromptDock();
  } else {
    void submitQuestionAnswers(false);
  }
}

export function renderPromptDock() {
  const dock = $("prompt-dock");
  if (!dock) return;
  dock.replaceChildren();
  clearInterval(state.approvalTicker);

  // 1. 优先渲染挂起审批
  if (state.pendingApprovals.length > 0) {
    const item = state.pendingApprovals[0];
    dock.className = "prompt-dock kind-approval";
    const opts = getCurrentDockOptions();
    state.dockSelectedIdx = Math.max(0, Math.min(opts.length - 1, state.dockSelectedIdx));

    const headerTitle = item.kind === "escalation"
      ? "⚡ 提权高危审批 (Escalation)"
      : item.kind === "delete"
        ? "⚠ 删除确认审批 (Delete)"
        : `Permission · ${item.toolName}`;
    const promptText = item.kind === "escalation"
      ? "检测到提权请求，是否授权继续？"
      : item.kind === "delete"
        ? `确认删除 ${item.targetScope}？`
        : `是否允许执行 ${item.toolName}？`;

    const headRow = el("div", "dock-header-row");
    headRow.append(el("span", "dock-header-title", headerTitle));
    const countdownNode = el("span", "dim-text", "");
    headRow.append(countdownNode);
    dock.append(headRow);

    state.approvalDeadline = Date.now() + (item.timeoutMs ?? 120000);
    const updateTick = () => {
      const remain = Math.max(0, Math.round((state.approvalDeadline - Date.now()) / 1000));
      countdownNode.textContent = `自动拒绝倒计时 ${remain}s`;
    };
    updateTick();
    state.approvalTicker = setInterval(updateTick, 500);

    dock.append(el("div", "dock-prompt", promptText));

    const detailLines = [
      `目标: ${item.targetScope}`,
      `说明: ${item.summary}`,
      ...(item.diffLines ?? []).slice(0, 18)
    ];
    const detailsPre = el("pre", "dock-details");
    renderDiffLinesInto(detailsPre, detailLines);
    dock.append(detailsPre);

    const optList = el("div", "dock-options");
    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      const row = el("div", `dock-opt${i === state.dockSelectedIdx ? " selected" : ""}`);
      row.append(el("div", "dock-opt-main", `${i + 1}. ${opt.label}`));
      if (opt.description) row.append(el("div", "dock-opt-desc", opt.description));
      row.addEventListener("click", () => {
        state.dockSelectedIdx = i;
        void submitApprovalDecision(opt.id);
      });
      optList.append(row);
    }
    dock.append(optList);

    const foot = el("div", "dock-footer");
    foot.append(el("span", "", "↑↓ select  1-3 quick  enter submit  esc dismiss"));
    const btns = el("div", "dock-footer-actions");
    const denyBtn = el("button", "tui-btn danger small", "拒绝");
    denyBtn.addEventListener("click", () => void submitApprovalDecision("deny"));
    const allowBtn = el("button", "tui-btn primary small", "允许执行");
    allowBtn.addEventListener("click", () => void submitApprovalDecision("allow"));
    btns.append(denyBtn, allowBtn);
    foot.append(btns);
    dock.append(foot);
    return;
  }

  // 2. 渲染 tool-question 提问面板
  if (state.pendingQuestions.length > 0) {
    const qItem = state.pendingQuestions[0];
    if (!state.questionDraft || state.questionDraft.questionId !== qItem.questionId) {
      initQuestionDraft(qItem);
    }
    const draft = state.questionDraft;
    const q = draft.questions[draft.qIdx];
    const opts = getCurrentDockOptions();
    state.dockSelectedIdx = Math.max(0, Math.min(opts.length - 1, state.dockSelectedIdx));

    dock.className = "prompt-dock";
    const headRow = el("div", "dock-header-row");
    const headerTitle = draft.questions.length > 1
      ? `? Questions (${draft.qIdx + 1}/${draft.questions.length})${q.header ? ` · ${q.header}` : ""}`
      : `? ${q.header || "Questions"}`;
    headRow.append(el("span", "dock-header-title theme-text", headerTitle));

    if (draft.questions.length > 1) {
      const tabs = el("div", "dock-tabs");
      draft.questions.forEach((item, idx) => {
        const answered = draft.answers[idx].size > 0 || draft.customInputs[idx].trim() !== "";
        const tab = el("button", `dock-tab${idx === draft.qIdx ? " active" : ""}${answered ? " answered" : ""}`, item.header || `Q${idx + 1}`);
        tab.type = "button";
        tab.addEventListener("click", () => {
          draft.qIdx = idx;
          draft.editingCustom = false;
          state.dockSelectedIdx = 0;
          renderPromptDock();
        });
        tabs.append(tab);
      });
      headRow.append(tabs);
    }
    dock.append(headRow);
    dock.append(el("div", "dock-prompt", q.question));

    const optList = el("div", "dock-options");
    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      const selected = i === state.dockSelectedIdx;
      const checked = opt.isCustom
        ? draft.customInputs[draft.qIdx].trim() !== ""
        : draft.answers[draft.qIdx].has(opt.label);
      const row = el("div", `dock-opt${selected ? " selected" : ""}`);
      const prefix = q.multiple && !opt.isCustom ? (checked ? "[✓] " : "[ ] ") : (checked && !q.multiple ? "● " : "");
      row.append(el("div", "dock-opt-main", `${i + 1}. ${prefix}${opt.label}`));

      if (opt.isCustom && draft.editingCustom) {
        const wrap = el("div", "dock-custom-wrap");
        const input = el("input", "dock-custom-input");
        input.type = "text";
        input.placeholder = "输入自定义回答后按 Enter…";
        input.value = draft.customInputs[draft.qIdx];
        input.addEventListener("compositionstart", () => { state.imeComposing = true; });
        input.addEventListener("compositionend", () => { state.imeComposing = false; });
        input.addEventListener("input", () => {
          draft.customInputs[draft.qIdx] = input.value;
        });
        input.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !state.imeComposing && !ev.isComposing) {
            ev.preventDefault();
            ev.stopPropagation();
            if (draft.qIdx + 1 < draft.questions.length) {
              draft.qIdx += 1;
              draft.editingCustom = false;
              state.dockSelectedIdx = 0;
              renderPromptDock();
            } else {
              void submitQuestionAnswers(false);
            }
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            draft.editingCustom = false;
            renderPromptDock();
          }
        });
        wrap.append(input);
        row.append(wrap);
        setTimeout(() => input.focus(), 0);
      } else if (opt.description) {
        row.append(el("div", "dock-opt-desc", opt.description));
      }

      row.addEventListener("click", (ev) => {
        if (ev.target instanceof HTMLInputElement) return;
        state.dockSelectedIdx = i;
        confirmQuestionOption(i);
      });
      optList.append(row);
    }
    dock.append(optList);

    const foot = el("div", "dock-footer");
    foot.append(el("span", "", q.multiple ? "↑↓ select  click/enter toggle  ←→ tab  esc cancel" : "↑↓ select  1-9 quick  enter submit  esc cancel"));
    const btns = el("div", "dock-footer-actions");
    const cancelBtn = el("button", "tui-btn small", "取消");
    cancelBtn.addEventListener("click", () => void submitQuestionAnswers(true));
    const submitBtn = el("button", "tui-btn primary small", draft.qIdx + 1 < draft.questions.length ? "下一题 / 提交" : "提交回答");
    submitBtn.addEventListener("click", () => {
      if (q.multiple && draft.qIdx + 1 < draft.questions.length) {
        draft.qIdx += 1;
        state.dockSelectedIdx = 0;
        renderPromptDock();
      } else {
        void submitQuestionAnswers(false);
      }
    });
    btns.append(cancelBtn, submitBtn);
    foot.append(btns);
    dock.append(foot);
  }
}

export function handlePromptDockKey(ev) {
  if (!hasActiveDock() || state.modal) return false;
  if (document.activeElement?.classList.contains("dock-custom-input")) return false;

  const opts = getCurrentDockOptions();
  if (opts.length === 0) return false;

  if (ev.key === "ArrowUp") {
    ev.preventDefault();
    state.dockSelectedIdx = (state.dockSelectedIdx - 1 + opts.length) % opts.length;
    renderPromptDock();
    return true;
  }
  if (ev.key === "ArrowDown") {
    ev.preventDefault();
    state.dockSelectedIdx = (state.dockSelectedIdx + 1) % opts.length;
    renderPromptDock();
    return true;
  }
  if (ev.key === "Escape") {
    ev.preventDefault();
    if (state.pendingApprovals.length > 0) void submitApprovalDecision("deny");
    else void submitQuestionAnswers(true);
    return true;
  }
  if (ev.key === "Enter" && !state.imeComposing) {
    ev.preventDefault();
    if (state.pendingApprovals.length > 0) {
      void submitApprovalDecision(opts[state.dockSelectedIdx].id);
    } else {
      const q = state.questionDraft.questions[state.questionDraft.qIdx];
      if (q.multiple && state.questionDraft.answers[state.questionDraft.qIdx].size > 0 && !opts[state.dockSelectedIdx].isCustom) {
        if (state.questionDraft.qIdx + 1 < state.questionDraft.questions.length) {
          state.questionDraft.qIdx += 1;
          state.dockSelectedIdx = 0;
          renderPromptDock();
        } else {
          void submitQuestionAnswers(false);
        }
      } else {
        confirmQuestionOption(state.dockSelectedIdx);
      }
    }
    return true;
  }
  if (state.questionDraft && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) {
    const total = state.questionDraft.questions.length;
    if (total > 1) {
      ev.preventDefault();
      state.questionDraft.qIdx = (state.questionDraft.qIdx + (ev.key === "ArrowRight" ? 1 : -1) + total) % total;
      state.questionDraft.editingCustom = false;
      state.dockSelectedIdx = 0;
      renderPromptDock();
      return true;
    }
  }
  if (/^[1-9]$/.test(ev.key)) {
    const idx = Number(ev.key) - 1;
    if (idx >= 0 && idx < opts.length) {
      ev.preventDefault();
      state.dockSelectedIdx = idx;
      if (state.pendingApprovals.length > 0) void submitApprovalDecision(opts[idx].id);
      else confirmQuestionOption(idx);
      return true;
    }
  }
  return false;
}
