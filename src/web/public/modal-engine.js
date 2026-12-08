/**
 * LinEDA Web UI 居中模态弹窗通用引擎（DialogModal）
 */

import { filterModalItems } from "./formatters.js";
import { $, el, renderDiffLinesInto } from "./markdown.js";
import { state } from "./state.js";

export function openModal(spec, pushHistory = false) {
  if (pushHistory && state.modal) {
    state.modalStack.push(state.modal);
  } else if (!pushHistory) {
    state.modalStack = [];
  }
  state.modal = spec;
  state.modalSelectedIdx = 0;
  state.modalSearch = "";
  renderModal();
}

export function closeModal(popBack = false) {
  if (popBack && state.modalStack.length > 0) {
    state.modal = state.modalStack.pop();
    state.modalSelectedIdx = 0;
    state.modalSearch = "";
    renderModal();
    return;
  }
  state.modal = null;
  state.modalStack = [];
  $("dialog-modal")?.classList.add("hidden");
}

export function getFilteredModalItems() {
  return filterModalItems(state.modal?.items, state.modalSearch);
}

export function getCurrentSelectedModalItem() {
  const selectable = getFilteredModalItems().filter((it) => !it.isHeader);
  return selectable[state.modalSelectedIdx];
}

export function renderModal() {
  const overlay = $("dialog-modal");
  const box = $("dialog-box");
  const m = state.modal;
  if (!overlay || !box || !m) {
    overlay?.classList.add("hidden");
    return;
  }
  overlay.classList.remove("hidden");
  box.className = `dialog-box size-${m.size || "medium"}`;

  $("dialog-title").textContent = m.title || "";
  $("dialog-subtitle").textContent = m.subtitle || "";
  $("dialog-back-btn").classList.toggle("hidden", state.modalStack.length === 0);

  const searchRow = $("dialog-search-row");
  const searchInput = $("dialog-search-input");
  const showSearch = Boolean(m.searchable) && !m.inputMode;
  searchRow.classList.toggle("hidden", !showSearch);
  if (showSearch) {
    searchInput.placeholder = m.searchPlaceholder || "输入关键字过滤…";
    if (searchInput.value !== state.modalSearch) searchInput.value = state.modalSearch;
  }

  const inputModeWrap = $("dialog-input-mode");
  const valueInput = $("dialog-value-input");
  inputModeWrap.classList.toggle("hidden", !m.inputMode);
  if (m.inputMode) {
    $("dialog-input-hint").textContent = m.inputHint || "";
    valueInput.type = m.maskInput ? "password" : "text";
    valueInput.placeholder = m.inputPlaceholder || "";
    valueInput.value = m.initialValue || "";
    setTimeout(() => valueInput.focus(), 0);
  } else if (m.searchable) {
    setTimeout(() => searchInput.focus(), 0);
  } else if (document.activeElement === $("chat-input")) {
    $("chat-input")?.blur();
  }

  const body = $("dialog-body");
  body.replaceChildren();
  if (m.preLines) {
    const pre = el("pre", "dialog-pre");
    renderDiffLinesInto(pre, m.preLines);
    body.append(pre);
  } else if (m.items) {
    const items = getFilteredModalItems();
    const selectable = items.filter((it) => !it.isHeader);
    if (selectable.length === 0) {
      body.append(el("div", "dim-text", m.emptyText || "无匹配项"));
    } else {
      const clampedSel = Math.max(0, Math.min(selectable.length - 1, state.modalSelectedIdx));
      state.modalSelectedIdx = clampedSel;
      const activeItem = selectable[clampedSel];

      for (const item of items) {
        if (item.isHeader) {
          if (item.label) body.append(el("div", "dialog-group-header", item.label));
          continue;
        }
        const isSel = item === activeItem;
        const row = el("div", `dialog-item${isSel ? " selected" : ""}`);
        const main = el("div", "dialog-item-main");
        main.append(el("span", "dialog-item-label", item.label));
        if (item.description) main.append(el("span", "dialog-item-desc", item.description));
        row.append(main);
        if (item.badge) {
          row.append(el("span", `dialog-item-badge${item.badgeWarn ? " warn" : ""}`, item.badge));
        }
        row.addEventListener("click", () => {
          state.modalSelectedIdx = selectable.indexOf(item);
          m.onSelect?.(item);
        });
        body.append(row);
        if (isSel) {
          row.scrollIntoView({ block: "nearest" });
        }
      }
    }
  }

  const statusNode = $("dialog-status");
  statusNode.classList.toggle("hidden", !m.statusMessage);
  statusNode.textContent = m.statusMessage || "";
  $("dialog-hint").textContent = m.footerHint || "↑↓ 选择 · Enter 确认 · Esc 关闭";

  const actions = $("dialog-actions");
  actions.replaceChildren();
  for (const act of m.actions ?? []) {
    const btn = el("button", `tui-btn small${act.danger ? " danger" : ""}`, act.label);
    btn.type = "button";
    btn.addEventListener("click", () => act.onClick(getCurrentSelectedModalItem()));
    actions.append(btn);
  }
}
