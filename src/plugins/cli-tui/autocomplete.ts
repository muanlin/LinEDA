/**
 * LinEDA Official Plugin (cli-tui) - `/` 斜杠命令与 `@file` 工作区文件自动补全控制器
 */

import type { CommandRegistry } from "../../contracts/services.ts";
import { findAtMentionBeforeCursor, type AtMentionMatch } from "../../context/project-memory.ts";
import { listAllSlashCommands, type SlashCommandItem } from "./commands.ts";

export type TuiPopupConfirmOutcome =
  | { type: "none" }
  | { type: "replace"; text: string; cursor: number }
  | { type: "submit"; line: string };

export interface TuiAutocompleteOptions {
  commands?: CommandRegistry | undefined;
  listWorkspaceFiles: (query: string) => Promise<string[]>;
  onRender: (items: readonly SlashCommandItem[], selectedIdx: number) => void;
  mentionDebounceMs?: number | undefined;
}

export class TuiAutocompleteController {
  private readonly commands: CommandRegistry | undefined;
  private readonly listWorkspaceFiles: (query: string) => Promise<string[]>;
  private readonly onRender: (items: readonly SlashCommandItem[], selectedIdx: number) => void;
  private readonly mentionDebounceMs: number;

  private currentText = "";
  private popupKind: "slash" | "mention" = "slash";
  private items: SlashCommandItem[] = [];
  private selectedIdx = 0;
  private dismissedText: string | undefined;
  private mentionRange: AtMentionMatch | undefined;
  private mentionTimer: ReturnType<typeof setTimeout> | undefined;
  private requestSeq = 0;
  private disposed = false;

  constructor(options: TuiAutocompleteOptions) {
    this.commands = options.commands;
    this.listWorkspaceFiles = options.listWorkspaceFiles;
    this.onRender = options.onRender;
    this.mentionDebounceMs = options.mentionDebounceMs ?? 50;
  }

  isOpen(): boolean {
    return this.items.length > 0;
  }

  getState(): {
    kind: "slash" | "mention";
    items: readonly SlashCommandItem[];
    selectedIdx: number;
  } {
    return { kind: this.popupKind, items: this.items, selectedIdx: this.selectedIdx };
  }

  close(): void {
    this.clearMentionTimer();
    this.requestSeq += 1;
    this.mentionRange = undefined;
    this.popupKind = "slash";
    if (this.items.length > 0 || this.selectedIdx !== 0) {
      this.items = [];
      this.selectedIdx = 0;
      this.onRender([], 0);
    }
  }

  dismiss(): void {
    this.dismissedText = this.currentText;
    this.close();
  }

  dispose(): void {
    this.disposed = true;
    this.clearMentionTimer();
    this.items = [];
    this.selectedIdx = 0;
  }

  private clearMentionTimer(): void {
    if (this.mentionTimer !== undefined) {
      clearTimeout(this.mentionTimer);
      this.mentionTimer = undefined;
    }
  }

  sync(text: string, cursor: number): void {
    const textChanged = text !== this.currentText;
    this.currentText = text;
    this.clearMentionTimer();

    if (this.dismissedText !== undefined && text !== this.dismissedText) {
      this.dismissedText = undefined;
    }
    if (this.dismissedText === text) {
      this.close();
      return;
    }

    if (text.startsWith("/") && !/\s/.test(text)) {
      this.requestSeq += 1;
      this.popupKind = "slash";
      this.mentionRange = undefined;
      const matched = listAllSlashCommands(this.commands, text.toLowerCase());
      this.items = matched;
      if (textChanged) {
        this.selectedIdx = 0;
      } else if (this.items.length > 0) {
        this.selectedIdx = Math.min(this.selectedIdx, this.items.length - 1);
      }
      this.onRender(this.items, this.selectedIdx);
      return;
    }

    const mention = findAtMentionBeforeCursor(text, cursor);
    if (!mention) {
      this.close();
      return;
    }

    this.popupKind = "mention";
    this.mentionRange = mention;
    const seq = ++this.requestSeq;
    const runLookup = async (): Promise<void> => {
      try {
        const files = await this.listWorkspaceFiles(mention.query);
        if (this.disposed || seq !== this.requestSeq || this.popupKind !== "mention") {
          return;
        }
        this.items = files.map((relPath) => ({
          name: `@${relPath}`,
          description: "引用工作区文件上下文"
        }));
        this.selectedIdx = 0;
        this.onRender(this.items, this.selectedIdx);
      } catch {
        if (!this.disposed && seq === this.requestSeq) {
          this.close();
        }
      }
    };

    if (this.mentionDebounceMs <= 0) {
      void runLookup();
    } else {
      this.mentionTimer = setTimeout(() => {
        this.mentionTimer = undefined;
        void runLookup();
      }, this.mentionDebounceMs);
    }
  }

  navigate(delta: number): void {
    if (this.items.length === 0) {
      return;
    }
    this.selectedIdx =
      (((this.selectedIdx + delta) % this.items.length) + this.items.length) % this.items.length;
    this.onRender(this.items, this.selectedIdx);
  }

  setSelectedIndex(index: number): void {
    if (this.items.length === 0) {
      return;
    }
    this.selectedIdx = Math.max(0, Math.min(this.items.length - 1, index));
    this.onRender(this.items, this.selectedIdx);
  }

  confirm(mode: "tab" | "enter"): TuiPopupConfirmOutcome {
    const item = this.items[this.selectedIdx];
    if (!item) {
      return { type: "none" };
    }

    if (this.popupKind === "mention" && this.mentionRange) {
      const before = this.currentText.slice(0, this.mentionRange.start);
      const after = this.currentText.slice(this.mentionRange.end);
      const inserted = `${item.name} `;
      const nextText = `${before}${inserted}${after}`;
      const nextCursor = before.length + inserted.length;
      this.close();
      return { type: "replace", text: nextText, cursor: nextCursor };
    }

    const needsArg = item.usage?.includes("<") ?? false;
    if (mode === "tab" || (needsArg && this.currentText.trim() !== item.name)) {
      this.close();
      return { type: "replace", text: `${item.name} `, cursor: item.name.length + 1 };
    }

    this.close();
    return { type: "submit", line: item.name };
  }
}
