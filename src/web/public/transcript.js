/**
 * LinEDA Web UI 对话流与工具分组 1:1 渲染模块（零 innerHTML 安全渲染）
 */

import {
  formatArgsPreview,
  isToolExpandable,
  isToolGroupCollapsed as checkToolGroupCollapsed,
  parseJsonObject,
  resolveToolDisplay
} from "./formatters.js";
import { $, el, renderSafeMarkdown, showToast } from "./markdown.js";
import { downloadWorkspaceFile, state } from "./state.js";

const hooks = {
  onSyncViewMode: () => {},
  onRenderSidebar: () => {}
};

export function configureTranscript(config = {}) {
  if (typeof config.onSyncViewMode === "function") {
    hooks.onSyncViewMode = config.onSyncViewMode;
  }
  if (typeof config.onRenderSidebar === "function") {
    hooks.onRenderSidebar = config.onRenderSidebar;
  }
}

function isToolGroupCollapsed(group) {
  return checkToolGroupCollapsed(group, state.collapsedToolGroups, state.expandedToolGroups);
}

function buildToolBoxNode(entry) {
  if (entry.name === "question" && entry.status !== "error") {
    const args = parseJsonObject(entry.rawArguments);
    const qCount = Array.isArray(args?.questions) ? Math.max(1, args.questions.length) : 1;
    const qNoun = qCount === 1 ? "question" : "questions";
    const wrap = el("div", "tui-question-summary");
    wrap.append(el("span", "q-arrow", "→"));
    if (entry.status === "running") {
      wrap.append(document.createTextNode(`Asking ${qCount} ${qNoun}...`));
      return wrap;
    }
    const elapsed = entry.elapsedMs !== undefined ? ` (${entry.elapsedMs}ms)` : "";
    wrap.append(document.createTextNode(`Asked ${qCount} ${qNoun}${elapsed}`));
    if (isToolExpandable(entry)) {
      const toggle = el("button", "q-toggle", entry.collapsed ? "[Ctrl+O 展开]" : "[Ctrl+O 收起]");
      toggle.addEventListener("click", () => {
        entry.collapsed = !entry.collapsed;
        renderTranscript();
      });
      wrap.append(toggle);
      if (!entry.collapsed && entry.fullOutput) {
        wrap.append(el("div", "q-detail", entry.fullOutput));
      }
    }
    return wrap;
  }

  const resolved = resolveToolDisplay(entry);
  const box = el("div", "tui-tool-box");
  const top = el("div", "tui-tool-top");
  top.append(el("span", "box-branch", "╭─"), el("span", "tool-gear", "⚙"), el("span", "tool-fn", entry.name));
  if (resolved.headerArgs) {
    top.append(el("span", "tool-args", `(${resolved.headerArgs})`));
  }
  box.append(top);

  if (entry.status === "running") {
    const mid = el("div", "tui-tool-mid");
    mid.append(el("span", "box-branch", "╰─"), el("span", "", "⟳"), el("span", "dim-text", "running..."));
    box.append(mid);
    return box;
  }

  const expandable = isToolExpandable(entry);
  const elapsed = entry.elapsedMs !== undefined ? ` (${entry.elapsedMs}ms)` : "";
  const statusIcon = el("span", entry.status === "ok" ? "stat-add" : "stat-del", entry.status === "ok" ? "✓" : "✗");

  if (expandable && !entry.collapsed && resolved.expandableText) {
    const mid = el("div", "tui-tool-mid");
    mid.append(el("span", "box-branch", "├─"), statusIcon);
    if (resolved.collapsedSuffix) mid.append(el("span", "dim-text", resolved.collapsedSuffix));
    if (elapsed) mid.append(el("span", "dim-text", elapsed));
    const toggle = el("button", "tui-tool-toggle", "[Ctrl+O 收起]");
    toggle.addEventListener("click", () => {
      entry.collapsed = true;
      renderTranscript();
    });
    mid.append(toggle);
    box.append(mid);

    const body = el("div", "tui-tool-expanded");
    const lines = resolved.expandableText.replace(/\r\n/g, "\n").split("\n").slice(0, 80);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      const row = el("div", "tui-tool-line");
      if (entry.status !== "ok") row.classList.add("err");
      else if (resolved.colorizeDiff) {
        if (lineText.startsWith("+") && !lineText.startsWith("+++")) row.classList.add("add");
        else if (lineText.startsWith("-") && !lineText.startsWith("---")) row.classList.add("del");
        else if (lineText.startsWith("@@")) row.classList.add("hunk");
      }
      if (resolved.showLineNumbers) {
        row.append(el("span", "ln", String(i + 1)));
      }
      row.append(el("span", "", lineText || " "));
      body.append(row);
    }
    box.append(body);

    const bot = el("div", "tui-tool-mid");
    bot.append(el("span", "box-branch", "╰─"), el("span", "dim-text", "end"));
    box.append(bot);
    return box;
  }

  const bot = el("div", "tui-tool-mid");
  bot.append(
    el("span", "box-branch", "╰─"),
    statusIcon,
    el("span", entry.status === "ok" ? "dim-text" : "error-text", entry.resultPreview || "done")
  );
  if (resolved.collapsedSuffix) bot.append(el("span", "dim-text", resolved.collapsedSuffix));
  if (elapsed) bot.append(el("span", "dim-text", elapsed));
  if (expandable) {
    const toggle = el("button", "tui-tool-toggle", "[Ctrl+O 展开]");
    toggle.addEventListener("click", () => {
      entry.collapsed = false;
      renderTranscript();
    });
    bot.append(toggle);
  }
  box.append(bot);
  return box;
}

function buildToolGroupNode(group) {
  const groupId = group[0].callId;
  const collapsed = isToolGroupCollapsed(group);
  const runningTool = [...group].reverse().find((t) => t.status === "running");
  const errorCount = group.filter((t) => t.status === "error").length;
  const uniqueNames = [];
  for (const t of group) {
    if (!uniqueNames.includes(t.name)) uniqueNames.push(t.name);
  }
  const namesText = uniqueNames.length > 3
    ? `${uniqueNames.slice(0, 3).join(", ")} 等`
    : uniqueNames.join(", ");
  const totalMs = group.reduce((acc, t) => acc + (t.elapsedMs ?? 0), 0);

  const wrap = el("div", "tui-tool-group");
  const head = el("button", "tui-tool-group-head");
  head.type = "button";
  head.append(el("span", "tool-gear", collapsed ? "▸" : "▾"));
  head.append(
    el(
      "span",
      runningTool ? "warn-text" : errorCount > 0 ? "warn-text" : "stat-add",
      runningTool ? "⟳" : errorCount > 0 ? "⚠" : "✓"
    )
  );
  const titleText = collapsed
    ? runningTool
      ? `正在执行第 ${group.length} 个工具 (${runningTool.name})`
      : `已执行 ${group.length} 个工具`
    : `执行流程 · ${group.length} 个工具`;
  head.append(el("span", "", `${titleText} (${namesText})`));
  if (!runningTool && errorCount > 0) head.append(el("span", "error-text", `· ${errorCount} 项异常`));
  if (!runningTool && totalMs > 0) head.append(el("span", "dim-text", `(${totalMs}ms)`));
  head.append(el("span", "dim-text", collapsed ? "[点击/Ctrl+E 展开]" : "[点击/Ctrl+E 收起]"));

  head.addEventListener("click", () => {
    if (collapsed) {
      state.collapsedToolGroups.delete(groupId);
      state.expandedToolGroups.add(groupId);
    } else {
      state.expandedToolGroups.delete(groupId);
      state.collapsedToolGroups.add(groupId);
    }
    renderTranscript();
  });
  wrap.append(head);

  if (!collapsed) {
    const body = el("div", "tui-tool-group-body");
    for (const item of group) {
      body.append(buildToolBoxNode(item));
    }
    wrap.append(body);
  }
  return wrap;
}

export function renderTranscript() {
  hooks.onSyncViewMode();
  const timeline = $("timeline");
  if (!timeline) return;
  timeline.replaceChildren();

  for (let i = 0; i < state.entries.length; i++) {
    const entry = state.entries[i];
    if (entry.kind === "user") {
      timeline.append(el("div", "tui-user-entry", entry.text));
      continue;
    }
    if (entry.kind === "assistant") {
      const box = el("div", "tui-assistant-entry");
      renderSafeMarkdown(box, entry.text);
      timeline.append(box);
      continue;
    }
    if (entry.kind === "thinking") {
      timeline.append(el("div", "tui-thinking-entry", entry.text || "⟳ 思考中..."));
      continue;
    }
    if (entry.kind === "note") {
      timeline.append(el("div", `tui-note ${entry.level || ""}`, entry.text));
      continue;
    }
    if (entry.kind === "turn_summary") {
      const s = entry.summary;
      const row = el("div", "tui-turn-summary");
      const modeCls = s.status === "completed" ? (s.mode === "plan" ? "plan" : "build") : "warn";
      const modeLabel = s.status === "completed"
        ? (s.mode === "plan" ? "Plan" : "Build")
        : s.status === "cancelled"
          ? "⚠ cancelled"
          : `⚠ ${s.status}`;
      row.append(el("span", `summary-status ${modeCls}`, modeLabel));
      const parts = [
        `${s.steps} step${s.steps === 1 ? "" : "s"}`,
        `${s.toolCallsExecuted} tool${s.toolCallsExecuted === 1 ? "" : "s"}`
      ];
      if (s.usage) parts.push(`${s.usage.totalTokens} tokens`);
      parts.push(`${entry.elapsedSec}s`);
      if (s.endReason) parts.push(s.endReason);
      row.append(document.createTextNode(`· ${parts.join(" · ")}`));
      timeline.append(row);
      continue;
    }
    if (entry.kind === "artifact") {
      const card = el("div", "artifact-card");
      const head = el("div", "artifact-head");
      head.append(
        el("span", "artifact-badge", "ARTIFACT"),
        el("span", "artifact-tool", entry.toolName || "tool")
      );
      card.append(head);
      for (const art of entry.artifacts || []) {
        const item = el("div", "artifact-item");
        const titleRow = el("div", "artifact-title-row");
        titleRow.append(
          el("span", "artifact-title", art.title || art.id),
          el("span", "artifact-mime", `${art.kind} · ${art.mimeType || ""}`)
        );
        item.append(titleRow);
        if (art.path) {
          const pathRow = el("div", "artifact-path-row");
          pathRow.append(el("span", "artifact-path", art.path));
          const dlBtn = el("button", "artifact-download-btn", "⬇ 下载");
          dlBtn.type = "button";
          dlBtn.title = `下载 ${art.path}`;
          dlBtn.addEventListener("click", () => {
            void downloadWorkspaceFile(art.path, art.path.split(/[\\/]/).pop() || art.title).catch((err) => {
              showToast(`下载失败: ${err.message}`, "error");
            });
          });
          pathRow.append(dlBtn);
          item.append(pathRow);
        }
        if (art.kind === "image" && typeof art.content === "string" && art.content) {
          const img = document.createElement("img");
          img.className = "artifact-img";
          img.alt = art.title || "image";
          img.src = art.content.startsWith("data:")
            ? art.content
            : `data:${art.mimeType || "image/png"};base64,${art.content}`;
          item.append(img);
        } else if (art.kind === "svg" && typeof art.content === "string" && art.content) {
          // 通过 data:image/svg+xml 渲染在 <img> 内，彻底隔离 SVG 脚本防 XSS
          const img = document.createElement("img");
          img.className = "artifact-img";
          img.alt = art.title || "svg";
          const b64 = btoa(unescape(encodeURIComponent(art.content)));
          img.src = `data:image/svg+xml;base64,${b64}`;
          item.append(img);
        } else if (typeof art.content === "string" && art.content) {
          const details = document.createElement("details");
          details.className = "artifact-details";
          const summary = document.createElement("summary");
          summary.textContent = "查看内容";
          const pre = el("pre", "artifact-pre", art.content);
          details.append(summary, pre);
          item.append(details);
        }
        card.append(item);
      }
      timeline.append(card);
      continue;
    }
    if (entry.kind === "tool") {
      const group = [entry];
      let j = i + 1;
      while (j < state.entries.length && state.entries[j].kind === "tool") {
        group.push(state.entries[j]);
        j++;
      }
      if (group.length >= 2) {
        timeline.append(buildToolGroupNode(group));
        i = j - 1;
      } else {
        timeline.append(buildToolBoxNode(entry));
      }
    }
  }

  if (!state.userScrolledUp) {
    timeline.scrollTop = timeline.scrollHeight;
  }
  updateJumpLatestPill();
}

export function scheduleTranscriptRender() {
  if (state.renderRaf) return;
  state.renderRaf = requestAnimationFrame(() => {
    state.renderRaf = 0;
    renderTranscript();
  });
}

export function updateJumpLatestPill() {
  const timeline = $("timeline");
  const pill = $("jump-latest-btn");
  if (!timeline || !pill) return;
  const dist = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
  const show = state.entries.length > 0 && state.userScrolledUp && dist > 28;
  pill.classList.toggle("hidden", !show);
}

export function toggleAllToolOutputs() {
  const expandable = state.entries.filter((e) => e.kind === "tool" && isToolExpandable(e));
  if (expandable.length === 0) return;
  const shouldExpand = expandable.some((e) => e.collapsed !== false);
  for (const e of expandable) e.collapsed = !shouldExpand;
  renderTranscript();
}

export function toggleAllToolGroups() {
  const groups = [];
  for (let i = 0; i < state.entries.length; i++) {
    if (state.entries[i].kind !== "tool") continue;
    const g = [state.entries[i]];
    let j = i + 1;
    while (j < state.entries.length && state.entries[j].kind === "tool") {
      g.push(state.entries[j]);
      j++;
    }
    if (g.length >= 2) groups.push(g);
    i = j - 1;
  }
  if (groups.length === 0) return;
  const shouldExpand = groups.some((g) => isToolGroupCollapsed(g));
  for (const g of groups) {
    const id = g[0].callId;
    if (shouldExpand) {
      state.collapsedToolGroups.delete(id);
      state.expandedToolGroups.add(id);
    } else {
      state.expandedToolGroups.delete(id);
      state.collapsedToolGroups.add(id);
    }
  }
  renderTranscript();
}

export function loadHistoryIntoEntries(messages) {
  state.entries = [];
  state.collapsedToolGroups.clear();
  state.expandedToolGroups.clear();
  state.userScrolledUp = false;
  state.sessionTitle = "";

  let restoredTokens = 0;
  let lastStepTokens = 0;
  const toolById = new Map();
  for (const m of messages) {
    if (m.role === "user") {
      if (!state.sessionTitle) {
        const line = m.content.replace(/\s+/g, " ").trim();
        state.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
      }
      state.entries.push({ kind: "user", text: m.content });
    } else if (m.role === "assistant") {
      if (m.usage?.totalTokens) {
        restoredTokens += m.usage.totalTokens;
        lastStepTokens = m.usage.totalTokens;
      }
      if (m.content && m.content.trim() !== "") {
        state.entries.push({ kind: "assistant", text: m.content });
      }
      for (const tc of m.toolCalls ?? []) {
        const toolEntry = {
          kind: "tool",
          callId: tc.id,
          name: tc.name,
          rawArguments: tc.rawArguments,
          argsPreview: formatArgsPreview(tc.rawArguments),
          status: "ok",
          resultPreview: "done",
          collapsed: true
        };
        toolById.set(tc.id, toolEntry);
        state.entries.push(toolEntry);
      }
    } else if (m.role === "tool" && m.toolCallId) {
      const target = toolById.get(m.toolCallId);
      if (target) {
        const compact = m.content.replace(/\r?\n/g, " ⏎ ").trim();
        target.resultPreview = compact.length > 72 ? `${compact.slice(0, 69)}...` : (compact || "done");
        target.fullOutput = m.content;
        if (m.content.startsWith("错误") || m.content.startsWith("策略拒绝") || m.content.startsWith("[恢复提示]")) {
          target.status = "error";
        }
      }
    }
  }
  state.lastTokens = restoredTokens;
  if (lastStepTokens > 0 || messages.length === 0) {
    state.contextTokens = lastStepTokens;
  }
  renderTranscript();
  hooks.onRenderSidebar();
}
