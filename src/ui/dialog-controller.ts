/**
 * LinEDA - 居中模态弹窗状态机与控制器
 *
 * 管理多层弹窗栈 (push/pop)、实时搜索过滤、跳过分组头的上下导航、
 * 列表/文本滚动与动作触发，供 dialog-selector 插件与 UI 宿主共同复用。
 */

import type { Disposer } from "../contracts/plugin.ts";
import type {
  DialogKeyEvent,
  DialogOption,
  DialogRenderState,
  DialogService,
  ModalSpec
} from "../contracts/services.ts";

interface SavedModalFrame {
  spec: ModalSpec;
  query: string;
  selectedIdx: number;
  scrollOffset: number;
}

export function filterDialogItems(spec: ModalSpec, query: string): readonly DialogOption[] {
  const items = spec.items ?? [];
  if (spec.onSubmitInput) {
    return items;
  }
  const q = query.trim().toLowerCase();
  if (!q) {
    return items;
  }
  return items.filter(
    (item) =>
      !item.isHeader &&
      (item.label.toLowerCase().includes(q) ||
        (item.description?.toLowerCase().includes(q) ?? false) ||
        item.id.toLowerCase().includes(q))
  );
}

export function stepSelectableDialogIndex(
  items: readonly DialogOption[],
  current: number,
  delta: number
): number {
  if (items.length === 0) {
    return 0;
  }
  const dir = delta >= 0 ? 1 : -1;
  const steps = Math.max(1, Math.abs(delta));
  let idx = ((current % items.length) + items.length) % items.length;
  for (let s = 0; s < steps; s += 1) {
    for (let tries = 0; tries < items.length; tries += 1) {
      idx = (idx + dir + items.length) % items.length;
      if (!items[idx]?.isHeader) {
        break;
      }
    }
  }
  return idx;
}

export class DialogSelectorController implements DialogService {
  private readonly modalStack: SavedModalFrame[] = [];
  private readonly listeners = new Set<(state: DialogRenderState | undefined) => void>();
  private activeModal: ModalSpec | undefined;
  private modalQuery = "";
  private modalSelectedIdx = 0;
  private modalScrollOffset = 0;
  private maxBodyRows = 12;
  private maxScroll = 0;

  setViewportLimits = (limits: {
    maxBodyRows?: number | undefined;
    maxScroll?: number | undefined;
  }): void => {
    if (typeof limits.maxBodyRows === "number" && limits.maxBodyRows > 0) {
      this.maxBodyRows = limits.maxBodyRows;
    }
    if (typeof limits.maxScroll === "number" && limits.maxScroll >= 0) {
      this.maxScroll = limits.maxScroll;
      if (
        this.activeModal?.lines &&
        this.activeModal.lines.length > 0 &&
        this.modalScrollOffset > this.maxScroll
      ) {
        this.modalScrollOffset = this.maxScroll;
      }
    }
  };

  onRenderChange = (listener: (state: DialogRenderState | undefined) => void): Disposer => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emitRender(): void {
    const state = this.buildRenderState();
    for (const listener of [...this.listeners]) {
      try {
        listener(state);
      } catch {
        // 渲染观察者异常不阻断控制器状态流转
      }
    }
  }

  private buildRenderState(): DialogRenderState | undefined {
    if (!this.activeModal) {
      return undefined;
    }
    const hasLines = this.activeModal.lines !== undefined && this.activeModal.lines.length > 0;
    const filtered = filterDialogItems(this.activeModal, this.modalQuery);

    if (hasLines) {
      if (filtered.length === 0) {
        this.modalSelectedIdx = 0;
      } else {
        this.modalSelectedIdx = Math.max(0, Math.min(filtered.length - 1, this.modalSelectedIdx));
        if (filtered[this.modalSelectedIdx]?.isHeader) {
          const firstValid = filtered.findIndex((item) => !item.isHeader);
          if (firstValid !== -1) {
            this.modalSelectedIdx = firstValid;
          }
        }
      }
      this.modalScrollOffset = Math.max(0, this.modalScrollOffset);
    } else if (filtered.length === 0) {
      this.modalSelectedIdx = 0;
      this.modalScrollOffset = 0;
    } else {
      this.modalSelectedIdx = Math.max(0, Math.min(filtered.length - 1, this.modalSelectedIdx));
      if (filtered[this.modalSelectedIdx]?.isHeader) {
        const firstValid = filtered.findIndex((item) => !item.isHeader);
        if (firstValid !== -1) {
          this.modalSelectedIdx = firstValid;
        }
      }
      const maxBody = Math.max(4, this.maxBodyRows);
      if (this.modalSelectedIdx < this.modalScrollOffset) {
        const prevIsHeader =
          this.modalSelectedIdx > 0 && filtered[this.modalSelectedIdx - 1]?.isHeader === true;
        this.modalScrollOffset = prevIsHeader ? this.modalSelectedIdx - 1 : this.modalSelectedIdx;
      } else if (this.modalSelectedIdx >= this.modalScrollOffset + maxBody) {
        this.modalScrollOffset = this.modalSelectedIdx - maxBody + 1;
      }
    }

    return {
      title: this.activeModal.title,
      subtitle: this.activeModal.subtitle,
      size: this.activeModal.size,
      searchable: this.activeModal.searchable,
      isInputMode: Boolean(this.activeModal.onSubmitInput),
      inputPlaceholder: this.activeModal.inputPlaceholder,
      maskInput: this.activeModal.maskInput,
      canGoBack: this.modalStack.length > 0,
      query: this.modalQuery,
      items: filtered,
      selectedIndex: this.modalSelectedIdx,
      scrollOffset: this.modalScrollOffset,
      lines: this.activeModal.lines,
      actions: this.activeModal.actions,
      footerHint: this.activeModal.footerHint,
      statusMessage: this.activeModal.statusMessage
    };
  }

  getRenderState = (): DialogRenderState | undefined => {
    return this.buildRenderState();
  };

  openModal = (spec: ModalSpec): void => {
    this.modalStack.length = 0;
    this.activeModal = spec;
    this.modalQuery = spec.initialQuery ?? "";
    this.modalSelectedIdx = 0;
    this.modalScrollOffset = 0;
    this.emitRender();
  };

  pushModal = (spec: ModalSpec): void => {
    if (this.activeModal) {
      this.modalStack.push({
        spec: this.activeModal,
        query: this.modalQuery,
        selectedIdx: this.modalSelectedIdx,
        scrollOffset: this.modalScrollOffset
      });
    }
    this.activeModal = spec;
    this.modalQuery = spec.initialQuery ?? "";
    this.modalSelectedIdx = 0;
    this.modalScrollOffset = 0;
    this.emitRender();
  };

  popModal = (): void => {
    const prev = this.modalStack.pop();
    if (!prev) {
      this.closeModal();
      return;
    }
    this.activeModal = prev.spec;
    this.modalQuery = prev.query;
    this.modalSelectedIdx = prev.selectedIdx;
    this.modalScrollOffset = prev.scrollOffset;
    this.emitRender();
  };

  updateModal = (patch: Partial<ModalSpec>): void => {
    if (!this.activeModal) {
      return;
    }
    this.activeModal = { ...this.activeModal, ...patch };
    this.emitRender();
  };

  closeModal = (): void => {
    if (!this.activeModal) {
      return;
    }
    const onClose = this.activeModal.onClose;
    this.modalStack.length = 0;
    this.activeModal = undefined;
    this.modalQuery = "";
    this.modalSelectedIdx = 0;
    this.modalScrollOffset = 0;
    this.emitRender();
    onClose?.();
  };

  isModalOpen = (): boolean => {
    return this.activeModal !== undefined;
  };

  handleScroll = (delta: number): void => {
    if (!this.activeModal) {
      return;
    }
    const filtered = filterDialogItems(this.activeModal, this.modalQuery);
    if (this.activeModal.lines && this.activeModal.lines.length > 0 && filtered.length === 0) {
      this.modalScrollOffset = Math.max(0, Math.min(this.maxScroll, this.modalScrollOffset + delta));
    } else if (filtered.length > 0) {
      this.modalSelectedIdx = stepSelectableDialogIndex(filtered, this.modalSelectedIdx, delta);
    }
    this.emitRender();
  };

  handleSelectItem = (index: number, item: DialogOption): void => {
    if (!this.activeModal || item.isHeader) {
      return;
    }
    this.modalSelectedIdx = index;
    this.emitRender();
    if (this.activeModal.onSelect) {
      void this.activeModal.onSelect(item);
    }
  };

  handleAction = (actionKey: string): void => {
    if (!this.activeModal) {
      return;
    }
    const filtered = filterDialogItems(this.activeModal, this.modalQuery);
    const selected = filtered[this.modalSelectedIdx];
    if (selected && this.activeModal.onAction) {
      void this.activeModal.onAction(actionKey, selected);
    }
  };

  handleKey = (str: string, key: DialogKeyEvent): boolean => {
    if (!this.activeModal) {
      return false;
    }

    if (key.name === "escape") {
      if (this.modalStack.length > 0) {
        this.popModal();
      } else {
        this.closeModal();
      }
      return true;
    }

    if (key.name === "backspace" && !this.activeModal.searchable && !this.activeModal.onSubmitInput && this.modalStack.length > 0) {
      this.popModal();
      return true;
    }

    const filtered = filterDialogItems(this.activeModal, this.modalQuery);
    const hasLines = this.activeModal.lines !== undefined && this.activeModal.lines.length > 0;

    if (key.name === "up") {
      if (filtered.length > 0) {
        this.modalSelectedIdx = stepSelectableDialogIndex(filtered, this.modalSelectedIdx, -1);
      } else if (hasLines) {
        this.modalScrollOffset = Math.max(0, this.modalScrollOffset - 1);
      }
      this.emitRender();
      return true;
    }

    if (key.name === "down") {
      if (filtered.length > 0) {
        this.modalSelectedIdx = stepSelectableDialogIndex(filtered, this.modalSelectedIdx, 1);
      } else if (hasLines) {
        this.modalScrollOffset = Math.min(this.maxScroll, this.modalScrollOffset + 1);
      }
      this.emitRender();
      return true;
    }

    if (key.name === "pageup") {
      if (hasLines) {
        this.modalScrollOffset = Math.max(0, this.modalScrollOffset - 5);
      } else if (filtered.length > 0) {
        this.modalSelectedIdx = stepSelectableDialogIndex(filtered, this.modalSelectedIdx, -5);
      }
      this.emitRender();
      return true;
    }

    if (key.name === "pagedown") {
      if (hasLines) {
        this.modalScrollOffset = Math.min(this.maxScroll, this.modalScrollOffset + 5);
      } else if (filtered.length > 0) {
        this.modalSelectedIdx = stepSelectableDialogIndex(filtered, this.modalSelectedIdx, 5);
      }
      this.emitRender();
      return true;
    }

    if (key.name === "return" || key.name === "enter") {
      if (this.activeModal.onSubmitInput) {
        void this.activeModal.onSubmitInput(this.modalQuery);
        return true;
      }
      const selected = filtered[this.modalSelectedIdx];
      if (selected && !selected.isHeader && this.activeModal.onSelect) {
        void this.activeModal.onSelect(selected);
      } else if (!this.activeModal.items || this.activeModal.items.length === 0) {
        this.closeModal();
      }
      return true;
    }

    if (key.ctrl && key.name === "e") {
      this.handleAction("export");
      return true;
    }

    if (key.ctrl && key.name === "k") {
      this.handleAction("set_key");
      return true;
    }

    if ((key.ctrl && key.name === "d") || key.name === "delete") {
      this.handleAction("delete");
      return true;
    }

    if (this.activeModal.searchable || this.activeModal.onSubmitInput) {
      if (key.name === "backspace") {
        if (this.modalQuery.length > 0) {
          const chars = [...this.modalQuery];
          chars.pop();
          this.modalQuery = chars.join("");
          this.modalSelectedIdx = 0;
          this.modalScrollOffset = 0;
          this.emitRender();
        }
        return true;
      }
      if (!key.ctrl && !key.meta && str && str.length > 0 && str >= " ") {
        this.modalQuery += str;
        this.modalSelectedIdx = 0;
        this.modalScrollOffset = 0;
        this.emitRender();
        return true;
      }
    }

    return true;
  };

  dispose = (): void => {
    this.modalStack.length = 0;
    this.activeModal = undefined;
    this.listeners.clear();
  };
}
