/**
 * LinEDA Official Plugin (cli-tui) - Raw Mode 键盘输入控制器
 *
 * 接管 TTY 下的按键事件（Enter / Backspace / 左右移动 / 历史上下键 / PageUp-PageDown 滚动 / Ctrl+C），
 * 退出时安全恢复 stdin 原始模式。
 */

import { emitKeypressEvents, type Key } from "node:readline";
import { PassThrough } from "node:stream";

export interface SgrMouseEvent {
  kind: "press" | "release" | "wheel";
  button: "left" | "middle" | "right" | "wheelUp" | "wheelDown";
  x: number;
  y: number;
}

const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
const SGR_MOUSE_GLOBAL_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
const PARTIAL_SGR_SUFFIX_RE = /\x1b(?:\[(?:<[\d;]*)?)?$/;

/**
 * 解析终端 SGR (1006) 鼠标事件序列，如 `\x1b[<0;12;20M` 或 `\x1b[<64;10;15M`。
 */
export function parseSgrMouseEvent(sequence: string): SgrMouseEvent | undefined {
  const match = SGR_MOUSE_RE.exec(sequence);
  if (!match) {
    return undefined;
  }
  const code = Number(match[1]);
  const x = Number(match[2]);
  const y = Number(match[3]);
  const suffix = match[4];

  if ((code & 64) !== 0) {
    return {
      kind: "wheel",
      button: (code & 1) === 0 ? "wheelUp" : "wheelDown",
      x,
      y
    };
  }

  // 忽略纯移动/拖拽事件 (bit 32)，避免误触发点击
  if ((code & 32) !== 0) {
    return undefined;
  }

  const baseButton = code & 0b11;
  const button: SgrMouseEvent["button"] =
    baseButton === 0 ? "left" : baseButton === 1 ? "middle" : "right";
  return {
    kind: suffix === "M" ? "press" : "release",
    button,
    x,
    y
  };
}

export interface RawInputCallbacks {
  onChange(text: string, cursor: number): void;
  onSubmit(text: string): void;
  onInterrupt(): void;
  onScroll(deltaLines: number): void;
  onClear(): void;
  isBusy(): boolean;
  isPopupOpen?(): boolean;
  onPopupNavigate?(delta: number): void;
  onPopupConfirm?(mode: "tab" | "enter"): boolean;
  onPopupDismiss?(): void;
  isModalOpen?(): boolean;
  onModalKey?(str: string | undefined, key: Key): void;
  isPermPopupOpen?(): boolean;
  onPermPopupKey?(str: string | undefined, key: Key): void;
  isPromptDockOpen?(): boolean;
  onPromptDockKey?(str: string | undefined, key: Key): void;
  onMouse?(event: SgrMouseEvent): void;
  onModeToggle?(): void;
  onToggleToolOutputs?(): void;
  onToggleToolGroups?(): void;
  onToggleSidebar?(): void;
  onOpenDiffViewer?(): void;
  onOpenShortcuts?(): void;
  onOpenPermissionPicker?(): void;
  onCyclePermission?(): void;
}

export class RawTuiInput {
  private readonly stdin: NodeJS.ReadStream;
  private readonly cb: RawInputCallbacks;
  private buffer = "";
  private cursor = 0;
  private readonly history: string[] = [];
  private historyIdx = -1;
  private draftBeforeHistory = "";
  private active = false;
  private keyStream: PassThrough | undefined;
  private pendingEsc = "";
  private escFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private onDataHandler: ((chunk: Buffer | string) => void) | undefined;
  private onKeypressHandler: ((str: string | undefined, key: Key) => void) | undefined;

  constructor(stdin: NodeJS.ReadStream, cb: RawInputCallbacks) {
    this.stdin = stdin;
    this.cb = cb;
  }

  start(): void {
    if (this.active || !this.stdin.isTTY) {
      return;
    }
    this.active = true;

    // 通过独立 PassThrough 流剥离 SGR 鼠标转义序列，避免 node:readline 将 \x1b[<0;x;yM 拆成普通字符输入
    const keyStream = new PassThrough();
    this.keyStream = keyStream;
    emitKeypressEvents(keyStream, { escapeCodeTimeout: 15 } as never);

    this.stdin.setRawMode(true);
    this.stdin.resume();

    this.onKeypressHandler = (str: string | undefined, key: Key): void => {
      this.handleKey(str, key);
    };
    keyStream.on("keypress", this.onKeypressHandler);
    this.stdin.on("keypress", this.onKeypressHandler);

    this.onDataHandler = (chunk: Buffer | string): void => {
      this.handleRawData(typeof chunk === "string" ? chunk : chunk.toString("utf-8"));
    };
    this.stdin.on("data", this.onDataHandler);
  }

  stop(): void {
    if (!this.active) {
      return;
    }
    this.active = false;
    if (this.escFlushTimer !== undefined) {
      clearTimeout(this.escFlushTimer);
      this.escFlushTimer = undefined;
    }
    this.pendingEsc = "";
    if (this.onDataHandler) {
      this.stdin.off("data", this.onDataHandler);
      this.onDataHandler = undefined;
    }
    if (this.onKeypressHandler) {
      this.stdin.off("keypress", this.onKeypressHandler);
      this.keyStream?.off("keypress", this.onKeypressHandler);
      this.onKeypressHandler = undefined;
    }
    this.keyStream?.end();
    this.keyStream = undefined;
    if (this.stdin.isTTY) {
      try {
        this.stdin.setRawMode(false);
      } catch {
        // 忽略流已销毁时的异常
      }
    }
    this.stdin.pause();
  }

  private dispatchMouse(mouse: SgrMouseEvent): void {
    if (this.cb.onMouse) {
      this.cb.onMouse(mouse);
    } else if (mouse.button === "wheelUp") {
      this.cb.onScroll(3);
    } else if (mouse.button === "wheelDown") {
      this.cb.onScroll(-3);
    }
  }

  private handleRawData(raw: string): void {
    if (!this.keyStream) {
      return;
    }
    if (this.escFlushTimer !== undefined) {
      clearTimeout(this.escFlushTimer);
      this.escFlushTimer = undefined;
    }

    const combined = this.pendingEsc + raw;
    this.pendingEsc = "";

    let cursor = 0;
    SGR_MOUSE_GLOBAL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SGR_MOUSE_GLOBAL_RE.exec(combined)) !== null) {
      if (match.index > cursor) {
        this.keyStream.write(combined.slice(cursor, match.index));
      }
      const parsed = parseSgrMouseEvent(match[0]);
      if (parsed) {
        this.dispatchMouse(parsed);
      }
      cursor = match.index + match[0].length;
    }

    let rest = combined.slice(cursor);
    const partial = PARTIAL_SGR_SUFFIX_RE.exec(rest);
    if (partial) {
      this.pendingEsc = partial[0];
      rest = rest.slice(0, rest.length - partial[0].length);
      this.escFlushTimer = setTimeout(() => {
        this.escFlushTimer = undefined;
        if (this.pendingEsc && this.keyStream && this.active) {
          const flushSeq = this.pendingEsc;
          this.pendingEsc = "";
          this.keyStream.write(flushSeq);
        }
      }, 8);
    }

    if (rest.length > 0) {
      this.keyStream.write(rest);
    }
  }

  setText(text: string, cursor?: number): void {
    this.buffer = text;
    this.cursor = cursor !== undefined ? Math.max(0, Math.min(text.length, cursor)) : text.length;
    this.cb.onChange(this.buffer, this.cursor);
  }

  setCursor(cursor: number): void {
    this.cursor = Math.max(0, Math.min(this.buffer.length, cursor));
    this.cb.onChange(this.buffer, this.cursor);
  }

  private handleKey(str: string | undefined, key: Key): void {
    if (key.sequence) {
      const mouse = parseSgrMouseEvent(key.sequence);
      if (mouse) {
        this.dispatchMouse(mouse);
        return;
      }
    }

    if (key.ctrl && key.name === "c") {
      this.cb.onInterrupt();
      return;
    }

    if (this.cb.isModalOpen?.()) {
      this.cb.onModalKey?.(str, key);
      return;
    }

    if (this.cb.isPromptDockOpen?.()) {
      this.cb.onPromptDockKey?.(str, key);
      return;
    }

    if (this.cb.isPermPopupOpen?.()) {
      this.cb.onPermPopupKey?.(str, key);
      return;
    }

    if (key.name === "pageup") {
      this.cb.onScroll(6);
      return;
    }
    if (key.name === "pagedown") {
      this.cb.onScroll(-6);
      return;
    }

    // 生成期间仅允许滚动、Ctrl+C、Ctrl+O 折叠/展开工具输出、Ctrl+B 开关侧边栏与无感模式切换 (Tab)
    if (this.cb.isBusy()) {
      if (key.name === "tab") {
        this.cb.onModeToggle?.();
      } else if (key.ctrl && key.name === "o") {
        this.cb.onToggleToolOutputs?.();
      } else if (key.ctrl && key.name === "e") {
        this.cb.onToggleToolGroups?.();
      } else if (key.ctrl && key.name === "b") {
        this.cb.onToggleSidebar?.();
      }
      return;
    }

    if (key.ctrl && key.name === "l") {
      this.cb.onClear();
      return;
    }

    if (key.ctrl && key.name === "o") {
      this.cb.onToggleToolOutputs?.();
      return;
    }

    if (key.ctrl && key.name === "e") {
      this.cb.onToggleToolGroups?.();
      return;
    }

    if (key.ctrl && key.name === "b") {
      this.cb.onToggleSidebar?.();
      return;
    }

    if (key.ctrl && key.name === "g") {
      this.cb.onOpenDiffViewer?.();
      return;
    }

    if (key.name === "f1" || (key.ctrl && key.name === "k")) {
      this.cb.onOpenShortcuts?.();
      return;
    }

    if (key.ctrl && key.name === "p") {
      this.cb.onOpenPermissionPicker?.();
      return;
    }

    if (key.shift && key.name === "tab") {
      this.cb.onCyclePermission?.();
      return;
    }

    if (key.name === "escape") {
      if (this.cb.isPopupOpen?.()) {
        this.cb.onPopupDismiss?.();
      }
      return;
    }

    if (key.name === "tab") {
      if (this.cb.isPopupOpen?.() && this.cb.onPopupConfirm?.("tab")) {
        return;
      }
      this.cb.onModeToggle?.();
      return;
    }

    if (key.name === "return" || key.name === "enter") {
      if (this.cb.isPopupOpen?.() && this.cb.onPopupConfirm?.("enter")) {
        return;
      }
      const submitted = this.buffer;
      if (submitted.trim() !== "") {
        this.history.push(submitted);
      }
      this.historyIdx = -1;
      this.draftBeforeHistory = "";
      this.buffer = "";
      this.cursor = 0;
      this.cb.onChange(this.buffer, this.cursor);
      this.cb.onSubmit(submitted);
      return;
    }

    if (key.name === "backspace") {
      if (this.cursor > 0) {
        const before = [...this.buffer.slice(0, this.cursor)];
        before.pop();
        const nextBefore = before.join("");
        this.buffer = nextBefore + this.buffer.slice(this.cursor);
        this.cursor = nextBefore.length;
        this.cb.onChange(this.buffer, this.cursor);
      }
      return;
    }

    if (key.name === "delete") {
      if (this.cursor < this.buffer.length) {
        const after = [...this.buffer.slice(this.cursor)];
        after.shift();
        this.buffer = this.buffer.slice(0, this.cursor) + after.join("");
        this.cb.onChange(this.buffer, this.cursor);
      }
      return;
    }

    if (key.name === "left") {
      if (this.cursor > 0) {
        const before = [...this.buffer.slice(0, this.cursor)];
        before.pop();
        this.cursor = before.join("").length;
        this.cb.onChange(this.buffer, this.cursor);
      }
      return;
    }

    if (key.name === "right") {
      if (this.cursor < this.buffer.length) {
        const after = [...this.buffer.slice(this.cursor)];
        const first = after[0] ?? "";
        this.cursor += first.length;
        this.cb.onChange(this.buffer, this.cursor);
      }
      return;
    }

    if (key.name === "home" || (key.ctrl && key.name === "a")) {
      this.cursor = 0;
      this.cb.onChange(this.buffer, this.cursor);
      return;
    }

    if (key.name === "end" || (key.ctrl && key.name === "e")) {
      this.cursor = this.buffer.length;
      this.cb.onChange(this.buffer, this.cursor);
      return;
    }

    if (key.name === "up") {
      if (this.cb.isPopupOpen?.()) {
        this.cb.onPopupNavigate?.(-1);
        return;
      }
      if (this.history.length === 0) {
        return;
      }
      if (this.historyIdx === -1) {
        this.draftBeforeHistory = this.buffer;
        this.historyIdx = this.history.length - 1;
      } else if (this.historyIdx > 0) {
        this.historyIdx -= 1;
      }
      this.buffer = this.history[this.historyIdx] ?? "";
      this.cursor = this.buffer.length;
      this.cb.onChange(this.buffer, this.cursor);
      return;
    }

    if (key.name === "down") {
      if (this.cb.isPopupOpen?.()) {
        this.cb.onPopupNavigate?.(1);
        return;
      }
      if (this.historyIdx === -1) {
        return;
      }
      if (this.historyIdx < this.history.length - 1) {
        this.historyIdx += 1;
        this.buffer = this.history[this.historyIdx] ?? "";
      } else {
        this.historyIdx = -1;
        this.buffer = this.draftBeforeHistory;
      }
      this.cursor = this.buffer.length;
      this.cb.onChange(this.buffer, this.cursor);
      return;
    }

    if (!key.ctrl && !key.meta && str && str.length > 0 && str >= " ") {
      this.buffer = this.buffer.slice(0, this.cursor) + str + this.buffer.slice(this.cursor);
      this.cursor += str.length;
      this.cb.onChange(this.buffer, this.cursor);
    }
  }
}
