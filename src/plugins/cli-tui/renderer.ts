/**
 * LinEDA Official Plugin (cli-tui) - 全屏独立交互终端渲染器
 *
 * 参考 OpenCode CLI 与 Claude Code CLI 的终端界面架构：
 * - TTY 模式下进入备用屏幕缓冲区 (Alternate Screen Buffer)，拥有独立全屏视口
 * - 顶部状态栏 + 中部可滚动对话流 + 底部固定输入栏与状态栏
 * - 退出时自动恢复原 PowerShell / 终端现场
 * - 非 TTY 模式下自动降级为线性输出，保证测试与管道场景可用
 */

import type { ChatMessage, ThinkingLevel } from "../../contracts/model.ts";
import type {
  DialogOption,
  FileChangeDiffRecord,
  PermissionPolicyMode,
  RuntimeMode,
  TaskPlanSnapshot
} from "../../contracts/services.ts";
import { APP_VERSION } from "../../version.ts";
import {
  ANSI_CLEAR_SCREEN,
  ANSI_DISABLE_MOUSE,
  ANSI_ENABLE_MOUSE,
  ANSI_ENTER_ALT_SCREEN,
  ANSI_EXIT_ALT_SCREEN,
  ANSI_HIDE_CURSOR,
  ANSI_SHOW_CURSOR,
  ANSI_SYNC_END,
  ANSI_SYNC_START,
  BUILD_THEME_COLOR,
  PLAN_THEME_COLOR,
  createAnsiStyle,
  displayWidth,
  moveTo,
  setTerminalTitle,
  type AnsiStyle
} from "./ansi.ts";
import type { SlashCommandItem } from "./commands.ts";
import {
  PERMISSION_MENU_OPTIONS,
  formatArgsPreview,
  formatModelDisplayName,
  sliceTailByWidth,
  truncateByDisplayWidth,
  truncatePlain,
  type BannerInfo,
  type HitTestResult,
  type InputHitbox,
  type ModalHitbox,
  type ModalRenderState,
  type PermPopupHitbox,
  type PermissionMenuOption,
  type PopupHitbox,
  type PromptDockHitbox,
  type PromptDockState,
  type SidebarHitbox,
  type TranscriptEntry,
  type TranscriptToolGroupHitbox,
  type TranscriptToolHitbox,
  type TuiOutput,
  type TurnSummary
} from "./renderer-types.ts";
import { renderRightSidebar, type SubagentSidebarSnapshot } from "./render-sidebar.ts";
import {
  renderCenteredModal,
  renderPermissionPopup,
  renderSlashPopup
} from "./render-modal.ts";
import {
  buildBigLogoLines,
  buildBoxBannerText,
  buildInputCardLines,
  buildTranscriptLinesWithMeta,
  formatTurnSummaryLine,
  isToolEntryExpandable,
  isToolGroupCollapsed,
  summarizeSessionTitle
} from "./render-transcript.ts";

export {
  PERMISSION_MENU_OPTIONS,
  formatModelDisplayName,
  type BannerInfo,
  type HitTestResult,
  type ModalRenderState,
  type PermissionMenuOption,
  type TuiOutput,
  type TurnSummary
} from "./renderer-types.ts";

export class TuiRenderer {
  private readonly out: TuiOutput;
  readonly style: AnsiStyle;
  private altScreenActive = false;
  private bannerInfo: BannerInfo | undefined;
  private sessionTitle = "";
  private readonly entries: TranscriptEntry[] = [];
  private scrollOffset = 0; // 0 = 紧贴底部；>0 = 向上滚动的行数
  private inputText = "";
  private inputCursor = 0; // 字符索引 (code units)
  private isBusy = false;
  private busyLabel = "";
  private spinnerTimer: ReturnType<typeof setInterval> | undefined;
  private spinnerFrame = 0;
  private turnStartMs = 0;
  private thinkingStartMs = 0;
  private currentStep = 0;
  private hasStreamedTextInSegment = false;
  private readonly toolStarts = new Map<string, number>();
  private lastTokens = 0;
  private contextTokens = 0;
  private maxContextTokens = 128000;
  private popupItems: readonly SlashCommandItem[] = [];
  private popupSelectedIdx = 0;
  private popupScrollOffset = 0;
  private lastPopupHitbox: PopupHitbox | undefined;
  private lastPermPopupHitbox: PermPopupHitbox | undefined;
  private lastInputHitbox: InputHitbox | undefined;
  private permissionMode: PermissionPolicyMode = "ask";
  private permPopupOpen = false;
  private permPopupSelectedIdx = 0;
  private sidebarCollapsed = false;
  private taskPlan: TaskPlanSnapshot = { steps: [], updatedAt: "" };
  private subagentSummary: SubagentSidebarSnapshot | undefined;
  private fileChanges: readonly FileChangeDiffRecord[] = [];
  private selectedFileIndex = 0;
  private lastSidebarHitbox: SidebarHitbox | undefined;
  private lastTranscriptToolHitboxes: TranscriptToolHitbox[] = [];
  private lastTranscriptToolGroupHitboxes: TranscriptToolGroupHitbox[] = [];
  private lastJumpLatestHitbox: { row: number; left: number; right: number } | undefined;
  private promptDockState: PromptDockState | undefined;
  private lastPromptDockHitbox: PromptDockHitbox | undefined;
  private collapsedToolGroups = new Set<string>();
  private expandedToolGroups = new Set<string>();
  private fullClearPending = true;
  private lastViewportCols = 0;
  private lastViewportRows = 0;
  private prevRowContents: string[] = [];
  private modalState: ModalRenderState | undefined;
  private lastModalHitbox: ModalHitbox | undefined;
  private modalMaxScroll = 0;
  private modalBodyRows = 8;
  private welcomeNotice: { kind: "info" | "warn" | "error"; text: string } | undefined;

  constructor(out: TuiOutput, useColor?: boolean) {
    this.out = out;
    const colorEnabled = useColor ?? (out.isTTY && process.env["NO_COLOR"] === undefined);
    this.style = createAnsiStyle(colorEnabled);
  }

  private getCols(): number {
    return Math.max(48, this.out.columns || 80);
  }

  private getRows(): number {
    return Math.max(16, this.out.rows ?? 24);
  }

  enterAltScreen(): void {
    if (!this.out.isTTY || this.altScreenActive) {
      return;
    }
    this.altScreenActive = true;
    this.fullClearPending = true;
    this.prevRowContents = [];
    this.out.write(ANSI_ENTER_ALT_SCREEN + ANSI_ENABLE_MOUSE + setTerminalTitle("LinEDA"));
  }

  exitAltScreen(): void {
    this.stopSpinner();
    if (!this.altScreenActive) {
      return;
    }
    this.altScreenActive = false;
    this.out.write(ANSI_DISABLE_MOUSE + ANSI_SHOW_CURSOR + setTerminalTitle("") + ANSI_EXIT_ALT_SCREEN);
  }

  renderBanner(info: BannerInfo): void {
    this.bannerInfo = info;
    if (info.permissionMode) {
      this.permissionMode = info.permissionMode;
    }
    if (!this.out.isTTY) {
      this.writeBoxBanner(info);
      return;
    }
    this.renderViewport();
  }

  setMode(mode: RuntimeMode): void {
    if (this.bannerInfo) {
      this.bannerInfo = { ...this.bannerInfo, mode };
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setModelName(modelName: string, thinkingLevel?: ThinkingLevel): void {
    if (this.bannerInfo) {
      this.bannerInfo = { ...this.bannerInfo, modelName, thinkingLevel };
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setToolNames(toolNames: readonly string[]): void {
    if (this.bannerInfo) {
      this.bannerInfo = { ...this.bannerInfo, toolNames: [...toolNames] };
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setPermissionMode(mode: PermissionPolicyMode): void {
    this.permissionMode = mode;
    if (this.bannerInfo) {
      this.bannerInfo = { ...this.bannerInfo, permissionMode: mode };
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  getPermissionMode(): PermissionPolicyMode {
    return this.permissionMode;
  }

  setPermissionPopupState(open: boolean, selectedIndex = 0): void {
    this.permPopupOpen = open;
    this.permPopupSelectedIdx = Math.max(
      0,
      Math.min(PERMISSION_MENU_OPTIONS.length - 1, selectedIndex)
    );
    if (!open) {
      this.lastPermPopupHitbox = undefined;
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  toggleSidebar(): boolean {
    this.sidebarCollapsed = !this.sidebarCollapsed;
    if (this.out.isTTY) {
      this.renderViewport();
    }
    return !this.sidebarCollapsed;
  }

  isSidebarVisible(): boolean {
    return this.entries.length > 0 && !this.sidebarCollapsed && this.getCols() >= 96;
  }

  getSidebarWidth(): number {
    if (!this.isSidebarVisible()) {
      return 0;
    }
    const cols = this.getCols();
    return Math.max(32, Math.min(42, Math.floor(cols * 0.3)));
  }

  setTaskPlanData(plan: TaskPlanSnapshot, fileChanges: readonly FileChangeDiffRecord[]): void {
    const prevLen = this.fileChanges.length;
    this.taskPlan = plan;
    this.fileChanges = fileChanges;
    if (fileChanges.length === 0) {
      this.selectedFileIndex = 0;
    } else if (fileChanges.length > prevLen) {
      // 有新文件变更时自动聚焦最新一项（倒序列表索引 0）
      this.selectedFileIndex = 0;
    } else {
      this.selectedFileIndex = Math.max(
        0,
        Math.min(fileChanges.length - 1, this.selectedFileIndex)
      );
    }
    if (this.out.isTTY && this.entries.length > 0) {
      this.renderViewport();
    }
  }

  setSubagentSummary(summary: SubagentSidebarSnapshot | undefined): void {
    this.subagentSummary = summary;
    if (this.out.isTTY && this.entries.length > 0) {
      this.renderViewport();
    }
  }

  getOrderedFileChanges(): readonly FileChangeDiffRecord[] {
    return [...this.fileChanges].reverse();
  }

  selectSidebarFile(index: number): void {
    if (this.fileChanges.length === 0) {
      this.selectedFileIndex = 0;
      return;
    }
    this.selectedFileIndex = Math.max(
      0,
      Math.min(this.fileChanges.length - 1, index)
    );
    if (this.out.isTTY && this.entries.length > 0) {
      this.renderViewport();
    }
  }

  getSelectedFileIndex(): number {
    return this.selectedFileIndex;
  }

  getSelectedFileChange(): FileChangeDiffRecord | undefined {
    const ordered = this.getOrderedFileChanges();
    return ordered[this.selectedFileIndex];
  }

  private isBuildMode(): boolean {
    return this.bannerInfo?.mode === "build";
  }

  private themeBarCode(): string {
    return this.isBuildMode() ? BUILD_THEME_COLOR : PLAN_THEME_COLOR;
  }

  private themeText(text: string): string {
    return this.isBuildMode() ? this.style.purple(text) : this.style.blue(text);
  }

  setInputState(text: string, cursor: number): void {
    this.inputText = text;
    this.inputCursor = Math.max(0, Math.min(text.length, cursor));
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setPopupState(items: readonly SlashCommandItem[], selectedIdx: number): void {
    this.popupItems = items;
    if (items.length === 0) {
      this.popupSelectedIdx = 0;
      this.popupScrollOffset = 0;
      this.lastPopupHitbox = undefined;
    } else {
      const clamped = ((selectedIdx % items.length) + items.length) % items.length;
      this.popupSelectedIdx = clamped;
      const maxVisible = Math.min(8, items.length);
      if (clamped < this.popupScrollOffset) {
        this.popupScrollOffset = clamped;
      } else if (clamped >= this.popupScrollOffset + maxVisible) {
        this.popupScrollOffset = clamped - maxVisible + 1;
      }
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setModalState(state: ModalRenderState | undefined): void {
    this.modalState = state;
    if (!state) {
      this.lastModalHitbox = undefined;
      this.modalMaxScroll = 0;
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setPromptDockState(state?: PromptDockState): void {
    this.promptDockState = state;
    if (!state) {
      this.lastPromptDockHitbox = undefined;
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  getPromptDockState(): PromptDockState | undefined {
    return this.promptDockState;
  }

  getModalMaxScroll(): number {
    return this.modalMaxScroll;
  }

  getModalBodyRows(): number {
    return this.modalBodyRows;
  }

  getLastTokens(): number {
    return this.lastTokens;
  }

  getContextTokens(): number {
    return this.contextTokens;
  }

  onContextTokensUpdate(tokens: number, maxContextTokens?: number): void {
    this.contextTokens = Math.max(0, Math.round(tokens));
    if (maxContextTokens !== undefined && maxContextTokens > 0) {
      this.maxContextTokens = Math.round(maxContextTokens);
    }
    if (this.out.isTTY && this.altScreenActive) {
      this.renderViewport();
    }
  }

  loadSessionMessages(
    messages: readonly ChatMessage[],
    sessionId?: string,
    restoredTokens = 0
  ): void {
    this.stopSpinner();
    this.welcomeNotice = undefined;
    this.entries.length = 0;
    this.scrollOffset = 0;
    const computedTokens =
      restoredTokens > 0
        ? restoredTokens
        : messages.reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0);
    this.lastTokens = Math.max(0, computedTokens);
    const lastStepUsage = [...messages].reverse().find((m) => m.role === "assistant" && m.usage?.totalTokens)?.usage;
    this.contextTokens = lastStepUsage ? Math.max(0, lastStepUsage.totalTokens) : 0;
    this.toolStarts.clear();
    this.isBusy = false;
    this.busyLabel = "";
    this.hasStreamedTextInSegment = false;
    this.selectedFileIndex = 0;
    this.collapsedToolGroups.clear();
    this.expandedToolGroups.clear();
    this.sessionTitle = sessionId ? `Session: ${sessionId}` : "";

    const toolEntriesById = new Map<string, Extract<TranscriptEntry, { kind: "tool" }>>();

    for (const msg of messages) {
      if (msg.role === "user") {
        if (this.sessionTitle === "" || this.sessionTitle.startsWith("Session: ")) {
          this.sessionTitle = summarizeSessionTitle(msg.content);
        }
        this.entries.push({ kind: "user", text: msg.content });
      } else if (msg.role === "assistant") {
        if (msg.content.trim() !== "") {
          this.entries.push({ kind: "assistant", text: msg.content });
        }
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          for (const tc of msg.toolCalls) {
            const toolEntry: Extract<TranscriptEntry, { kind: "tool" }> = {
              kind: "tool",
              callId: tc.id,
              name: tc.name,
              argsPreview: formatArgsPreview(tc.rawArguments),
              rawArguments: tc.rawArguments,
              status: "ok",
              resultPreview: "done",
              collapsed: true
            };
            toolEntriesById.set(tc.id, toolEntry);
            this.entries.push(toolEntry);
          }
        }
      } else if (msg.role === "tool" && msg.toolCallId) {
        const entry = toolEntriesById.get(msg.toolCallId);
        if (entry) {
          const compact = msg.content.replace(/\r?\n/g, " ⏎ ").trim();
          entry.resultPreview =
            compact.length > 72 ? `${compact.slice(0, 69)}...` : compact || "done";
          entry.fullOutput = msg.content;
          if (msg.content.startsWith("错误:") || msg.content.startsWith("[恢复提示]")) {
            entry.status = "error";
          }
        }
      }
    }

    if (this.altScreenActive) {
      this.out.write(setTerminalTitle(this.sessionTitle ? `LinEDA · ${this.sessionTitle}` : "LinEDA"));
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  hitTest(x: number, y: number): HitTestResult {
    const modal = this.lastModalHitbox;
    if (modal) {
      if (
        modal.backLeft !== undefined &&
        modal.backRight !== undefined &&
        y === modal.closeRow &&
        x >= modal.backLeft &&
        x <= modal.backRight
      ) {
        return { target: "modal_back" };
      }
      if (y === modal.closeRow && x >= modal.closeLeft && x <= modal.closeRight) {
        return { target: "modal_close" };
      }
      for (const act of modal.actions) {
        if (y === act.row && x >= act.left && x <= act.right) {
          return { target: "modal_action", key: act.key };
        }
      }
      if (
        x >= modal.left &&
        x < modal.left + modal.width &&
        y >= modal.top &&
        y < modal.top + modal.height
      ) {
        const relRow = y - modal.itemStartRow;
        if (relRow >= 0 && relRow < modal.visibleItems.length) {
          const index = modal.startIdx + relRow;
          const item = modal.visibleItems[relRow]!;
          return { target: "modal_item", index, item };
        }
        return { target: "modal_box" };
      }
      return { target: "outside" };
    }

    const permPopup = this.lastPermPopupHitbox;
    if (
      permPopup &&
      x >= permPopup.left &&
      x < permPopup.left + permPopup.width &&
      y >= permPopup.top &&
      y < permPopup.top + permPopup.height
    ) {
      const relRow = y - permPopup.itemStartRow;
      if (relRow >= 0) {
        const index = Math.floor(relRow / permPopup.rowsPerItem);
        const opt = permPopup.options[index];
        if (opt) {
          return { target: "perm_item", index, mode: opt.mode };
        }
      }
      return { target: "perm_box" };
    }

    const popup = this.lastPopupHitbox;
    if (
      popup &&
      x >= popup.left &&
      x < popup.left + popup.width &&
      y >= popup.top &&
      y < popup.top + popup.height
    ) {
      const relRow = y - popup.itemStartRow;
      if (relRow >= 0 && relRow < popup.visibleItems.length) {
        const index = popup.startIdx + relRow;
        const item = popup.visibleItems[relRow]!;
        return { target: "popup_item", index, item };
      }
      return { target: "popup_box" };
    }

    const dock = this.lastPromptDockHitbox;
    if (
      dock &&
      x >= dock.left &&
      x < dock.left + dock.width &&
      y >= dock.top &&
      y < dock.top + dock.height
    ) {
      const optHit = dock.optionRows.find((r) => r.row === y);
      if (optHit) {
        return { target: "prompt_dock_item", index: optHit.index };
      }
      return { target: "prompt_dock_box" };
    }

    const input = this.lastInputHitbox;
    if (
      input &&
      x >= input.left &&
      x < input.left + input.width &&
      y >= input.top &&
      y < input.top + input.height
    ) {
      if (
        input.permRow !== undefined &&
        input.permLeft !== undefined &&
        input.permRight !== undefined &&
        y === input.permRow &&
        x >= input.permLeft &&
        x <= input.permRight
      ) {
        return { target: "input_permission" };
      }
      if (
        input.thinkingRow !== undefined &&
        input.thinkingLeft !== undefined &&
        input.thinkingRight !== undefined &&
        y === input.thinkingRow &&
        x >= input.thinkingLeft &&
        x <= input.thinkingRight
      ) {
        return { target: "input_thinking" };
      }
      const targetCol = Math.max(0, x - input.textStartCol);
      let widthAcc = 0;
      let cursorIndex = 0;
      for (const ch of this.inputText) {
        const cw = displayWidth(ch);
        if (widthAcc + cw / 2 > targetCol) {
          break;
        }
        widthAcc += cw;
        cursorIndex += ch.length;
      }
      return { target: "input", cursorIndex };
    }

    const sidebar = this.lastSidebarHitbox;
    if (
      sidebar &&
      x >= sidebar.left &&
      x < sidebar.left + sidebar.width &&
      y >= sidebar.top &&
      y < sidebar.top + sidebar.height
    ) {
      const fileHit = sidebar.fileRows.find((f) => f.row === y);
      if (fileHit) {
        return { target: "sidebar_file", index: fileHit.index, path: fileHit.path };
      }
      if (
        sidebar.diffStartRow !== undefined &&
        sidebar.diffEndRow !== undefined &&
        y >= sidebar.diffStartRow &&
        y <= sidebar.diffEndRow
      ) {
        return { target: "sidebar_diff" };
      }
      return { target: "sidebar_box" };
    }

    for (const groupHit of this.lastTranscriptToolGroupHitboxes) {
      if (
        y === groupHit.row &&
        x >= groupHit.left &&
        x <= groupHit.right
      ) {
        return { target: "transcript_tool_group", groupId: groupHit.groupId };
      }
    }

    for (const toolHit of this.lastTranscriptToolHitboxes) {
      if (
        y >= toolHit.startRow &&
        y <= toolHit.endRow &&
        x >= toolHit.left &&
        x <= toolHit.right
      ) {
        return { target: "transcript_tool", callId: toolHit.callId };
      }
    }

    if (
      this.lastJumpLatestHitbox &&
      y === this.lastJumpLatestHitbox.row &&
      x >= this.lastJumpLatestHitbox.left &&
      x <= this.lastJumpLatestHitbox.right
    ) {
      return { target: "jump_latest" };
    }

    return { target: "outside" };
  }

  scrollBy(deltaLines: number): void {
    if (!this.out.isTTY) {
      return;
    }
    this.scrollOffset = Math.max(0, this.scrollOffset + deltaLines);
    this.renderViewport();
  }

  scrollToLatest(): void {
    if (!this.out.isTTY || this.scrollOffset === 0) {
      return;
    }
    this.scrollOffset = 0;
    this.renderViewport();
  }

  appendUserMessage(text: string): void {
    if (this.sessionTitle === "") {
      this.sessionTitle = summarizeSessionTitle(text);
      if (this.altScreenActive) {
        this.out.write(setTerminalTitle(`LinEDA · ${this.sessionTitle}`));
      }
    }
    this.entries.push({ kind: "user", text });
    this.scrollOffset = 0;
    if (!this.out.isTTY) {
      this.out.write(`${this.style.accent("❯")} ${text}\n`);
      return;
    }
    this.renderViewport();
  }

  renderPromptHeader(): void {
    if (!this.out.isTTY) {
      const w = Math.min(76, this.getCols() - 2);
      this.out.write(this.style.gray("─".repeat(w)) + "\n");
    }
  }

  getPromptPrefix(): string {
    return `${this.style.accent("❯")} `;
  }

  beginTurn(): void {
    this.turnStartMs = Date.now();
    this.thinkingStartMs = this.turnStartMs;
    this.isBusy = true;
    this.currentStep = 1;
    this.busyLabel = "Thinking...";
    this.welcomeNotice = undefined;
    this.hasStreamedTextInSegment = false;
    this.toolStarts.clear();
    this.scrollOffset = 0;
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  startThinking(step: number): void {
    this.stopSpinner();
    this.currentStep = step;
    if (step === 1 && this.turnStartMs > 0) {
      this.thinkingStartMs = this.turnStartMs;
    } else {
      this.thinkingStartMs = Date.now();
    }
    this.hasStreamedTextInSegment = false;
    this.busyLabel = step > 1 ? `Thinking (step ${step})...` : "Thinking...";

    if (!this.out.isTTY) {
      this.out.write(this.style.dim(`… Step ${step} thinking\n`));
      return;
    }

    this.removeThinkingEntry();
    this.entries.push({ kind: "thinking", step });
    this.spinnerFrame = 0;
    this.renderViewport();
    this.spinnerTimer = setInterval(() => {
      this.spinnerFrame += 1;
      this.renderViewport(true);
    }, 120);
  }

  private removeThinkingEntry(): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]?.kind === "thinking") {
        this.entries.splice(i, 1);
      }
    }
  }

  stopSpinner(): void {
    if (this.spinnerTimer !== undefined) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
  }

  onTextDelta(delta: string): void {
    this.stopSpinner();
    this.removeThinkingEntry();
    this.busyLabel = "Streaming...";
    if (!this.hasStreamedTextInSegment) {
      this.hasStreamedTextInSegment = true;
      if (!this.out.isTTY) {
        this.out.write(`${this.style.accent("◆")} `);
      } else {
        this.entries.push({ kind: "assistant", text: "" });
      }
    }

    if (!this.out.isTTY) {
      this.out.write(delta);
      return;
    }

    const last = this.entries.at(-1);
    if (last && last.kind === "assistant") {
      last.text += delta;
    } else {
      this.entries.push({ kind: "assistant", text: delta });
    }
    this.scrollOffset = 0;
    this.renderViewport();
  }

  onToolStart(callId: string, name: string, rawArguments?: string): void {
    this.stopSpinner();
    this.removeThinkingEntry();
    this.busyLabel = `Running ${name}...`;
    if (this.hasStreamedTextInSegment && !this.out.isTTY) {
      this.out.write("\n");
    }
    this.hasStreamedTextInSegment = false;
    this.toolStarts.set(callId, Date.now());
    const argsPreview = formatArgsPreview(rawArguments);

    if (!this.out.isTTY) {
      const header = argsPreview
        ? `${this.style.cyan(name)}${this.style.dim(`(${argsPreview})`)}`
        : this.style.cyan(name);
      this.out.write(`  ${this.style.gray("╭─")} ${this.style.cyan("⚙")} ${header}\n`);
      return;
    }

    this.entries.push({
      kind: "tool",
      callId,
      name,
      argsPreview,
      rawArguments,
      status: "running"
    });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  onToolEnd(
    callId: string,
    name: string,
    ok: boolean,
    outputPreview?: string,
    fullOutput?: string
  ): void {
    const startMs = this.toolStarts.get(callId);
    this.toolStarts.delete(callId);
    const elapsedMs = startMs !== undefined ? Date.now() - startMs : undefined;
    const rawFull = fullOutput ?? outputPreview ?? "";
    const compact = (outputPreview ?? rawFull).replace(/\r?\n/g, " ⏎ ").trim();
    const preview =
      compact.length > 72 ? `${compact.slice(0, 69)}...` : compact || (ok ? "done" : "failed");

    if (!this.out.isTTY) {
      const elapsedText = elapsedMs !== undefined ? ` ${this.style.gray(`(${elapsedMs}ms)`)}` : "";
      const icon = ok ? this.style.green("✓") : this.style.red("✗");
      const previewStyled = ok ? this.style.dim(preview) : this.style.red(preview);
      this.out.write(`  ${this.style.gray("╰─")} ${icon} ${previewStyled}${elapsedText}\n`);
      return;
    }

    let updated = false;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (entry && entry.kind === "tool" && entry.callId === callId) {
        entry.status = ok ? "ok" : "error";
        entry.resultPreview = preview;
        entry.fullOutput = rawFull;
        entry.collapsed = true;
        if (elapsedMs !== undefined) {
          entry.elapsedMs = elapsedMs;
        }
        updated = true;
        break;
      }
    }
    // 兜底：若未找到对应 start，补一条记录
    if (!updated) {
      this.entries.push({
        kind: "tool",
        callId,
        name,
        argsPreview: "",
        status: ok ? "ok" : "error",
        resultPreview: preview,
        fullOutput: rawFull,
        collapsed: true,
        elapsedMs
      });
    }
    this.scrollOffset = 0;
    this.renderViewport();
  }

  toggleToolOutputs(): boolean {
    const expandable = this.entries.filter(
      (e): e is Extract<TranscriptEntry, { kind: "tool" }> =>
        e.kind === "tool" && isToolEntryExpandable(e)
    );
    if (expandable.length === 0) {
      return false;
    }
    const shouldExpand = expandable.some((e) => e.collapsed !== false);
    for (const entry of expandable) {
      entry.collapsed = !shouldExpand;
    }
    this.renderViewport();
    return true;
  }

  toggleToolOutputById(callId: string): boolean {
    const target = this.entries.find(
      (e): e is Extract<TranscriptEntry, { kind: "tool" }> =>
        e.kind === "tool" && e.callId === callId && isToolEntryExpandable(e)
    );
    if (!target) {
      return false;
    }
    target.collapsed = target.collapsed === false;
    this.renderViewport();
    return true;
  }

  private collectToolGroups(): Array<Array<Extract<TranscriptEntry, { kind: "tool" }>>> {
    const groups: Array<Array<Extract<TranscriptEntry, { kind: "tool" }>>> = [];
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]!;
      if (entry.kind !== "tool") {
        continue;
      }
      const group: Array<Extract<TranscriptEntry, { kind: "tool" }>> = [entry];
      let j = i + 1;
      while (j < this.entries.length && this.entries[j]!.kind === "tool") {
        group.push(this.entries[j] as Extract<TranscriptEntry, { kind: "tool" }>);
        j += 1;
      }
      if (group.length >= 2) {
        groups.push(group);
      }
      i = j - 1;
    }
    return groups;
  }

  toggleToolGroupById(groupId: string): boolean {
    const group = this.collectToolGroups().find((g) => g[0]!.callId === groupId);
    if (!group) {
      return false;
    }
    const currentlyCollapsed = isToolGroupCollapsed(
      group,
      this.collapsedToolGroups,
      this.expandedToolGroups
    );
    if (currentlyCollapsed) {
      this.collapsedToolGroups.delete(groupId);
      this.expandedToolGroups.add(groupId);
    } else {
      this.expandedToolGroups.delete(groupId);
      this.collapsedToolGroups.add(groupId);
    }
    this.renderViewport();
    return true;
  }

  toggleToolGroups(): boolean {
    const groups = this.collectToolGroups();
    if (groups.length === 0) {
      return false;
    }
    const shouldExpand = groups.some((g) =>
      isToolGroupCollapsed(g, this.collapsedToolGroups, this.expandedToolGroups)
    );
    for (const g of groups) {
      const groupId = g[0]!.callId;
      if (shouldExpand) {
        this.collapsedToolGroups.delete(groupId);
        this.expandedToolGroups.add(groupId);
      } else {
        this.expandedToolGroups.delete(groupId);
        this.collapsedToolGroups.add(groupId);
      }
    }
    this.renderViewport();
    return true;
  }

  onTurnEnd(summary: TurnSummary): void {
    this.stopSpinner();
    this.removeThinkingEntry();
    this.isBusy = false;
    this.busyLabel = "";
    if (summary.usage) {
      this.lastTokens += summary.usage.totalTokens;
    }
    if (summary.contextTokens !== undefined && summary.contextTokens > 0) {
      this.contextTokens = summary.contextTokens;
    } else if (summary.usage && this.contextTokens === 0) {
      this.contextTokens = summary.usage.totalTokens;
    }
    const elapsedSec = ((Date.now() - this.turnStartMs) / 1000).toFixed(2);
    const frozenSummary: TurnSummary = {
      ...summary,
      mode: summary.mode ?? this.bannerInfo?.mode ?? "build"
    };

    if (!this.out.isTTY) {
      if (this.hasStreamedTextInSegment) {
        this.out.write("\n");
        this.hasStreamedTextInSegment = false;
      }
      this.out.write(formatTurnSummaryLine(this.style, frozenSummary, elapsedSec) + "\n\n");
      return;
    }

    this.hasStreamedTextInSegment = false;
    this.entries.push({ kind: "turn_summary", summary: frozenSummary, elapsedSec });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  renderInfo(message: string): void {
    this.stopSpinner();
    if (!this.out.isTTY) {
      this.out.write(`${this.style.cyan("ℹ")} ${message}\n`);
      return;
    }
    if (this.entries.length === 0 && this.bannerInfo && !this.promptDockState) {
      this.welcomeNotice = { kind: "info", text: message.replace(/\r?\n/g, " ").trim() };
      this.renderViewport();
      return;
    }
    this.entries.push({ kind: "info", text: message });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  renderInfoRaw(line: string): void {
    this.stopSpinner();
    if (!this.out.isTTY) {
      this.out.write(`${line}\n`);
      return;
    }
    if (this.entries.length === 0 && this.bannerInfo && !this.promptDockState) {
      const cleaned = line.replace(/\r?\n/g, " ").trim();
      if (cleaned !== "") {
        this.welcomeNotice = { kind: "info", text: cleaned };
        this.renderViewport();
      }
      return;
    }
    this.entries.push({ kind: "raw", text: line });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  renderWarning(message: string): void {
    this.stopSpinner();
    if (!this.out.isTTY) {
      this.out.write(`${this.style.yellow("⚠")} ${this.style.yellow(message)}\n`);
      return;
    }
    if (this.entries.length === 0 && this.bannerInfo && !this.promptDockState) {
      this.welcomeNotice = { kind: "warn", text: message.replace(/\r?\n/g, " ").trim() };
      this.renderViewport();
      return;
    }
    this.entries.push({ kind: "warning", text: message });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  renderError(message: string): void {
    this.stopSpinner();
    this.removeThinkingEntry();
    this.isBusy = false;
    if (!this.out.isTTY) {
      if (this.hasStreamedTextInSegment) {
        this.out.write("\n");
        this.hasStreamedTextInSegment = false;
      }
      this.out.write(`${this.style.red("✗ 错误:")} ${message}\n\n`);
      return;
    }
    this.hasStreamedTextInSegment = false;
    if (this.entries.length === 0 && this.bannerInfo && !this.promptDockState) {
      this.welcomeNotice = { kind: "error", text: message.replace(/\r?\n/g, " ").trim() };
      this.renderViewport();
      return;
    }
    this.entries.push({ kind: "error", text: message });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  clearScreen(): void {
    this.stopSpinner();
    this.welcomeNotice = undefined;
    this.welcomeNotice = undefined;
    this.entries.length = 0;
    this.sessionTitle = "";
    this.scrollOffset = 0;
    this.lastTokens = 0;
    this.toolStarts.clear();
    this.isBusy = false;
    this.busyLabel = "";
    this.hasStreamedTextInSegment = false;
    this.selectedFileIndex = 0;
    if (this.altScreenActive) {
      this.out.write(setTerminalTitle("LinEDA"));
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  dispose(): void {
    this.stopSpinner();
    this.exitAltScreen();
  }

  /**
   * 完整视口渲染（仅 TTY 模式）。
   */
  renderViewport(diffOnly = false): void {
    if (!this.out.isTTY) {
      return;
    }

    const cols = this.getCols();
    const rows = this.getRows();
    const s = this.style;

    if (cols !== this.lastViewportCols || rows !== this.lastViewportRows) {
      this.fullClearPending = true;
      this.lastViewportCols = cols;
      this.lastViewportRows = rows;
    }

    const frameParts: string[] = [ANSI_SYNC_START, ANSI_HIDE_CURSOR];
    const shouldFullClear = this.fullClearPending;
    if (shouldFullClear) {
      frameParts.push(ANSI_CLEAR_SCREEN);
      this.fullClearPending = false;
      this.prevRowContents = [];
    }
    this.lastTranscriptToolHitboxes = [];
    this.lastTranscriptToolGroupHitboxes = [];
    this.lastJumpLatestHitbox = undefined;
    this.lastPromptDockHitbox = undefined;

    if (this.entries.length === 0 && this.bannerInfo && !this.promptDockState) {
      // OpenCode 风格居中大 Logo + 宽松留白 + 居中输入框首页
      const cardW = Math.max(50, Math.min(76, cols - 8));
      const cardLeft = Math.max(3, Math.floor((cols - cardW) / 2) + 1);
      const logoLines = this.buildBigLogoLines(); // 4 行高
      const subtitle = `${this.themeText("/help")} ${s.dim(`for commands · v${APP_VERSION}`)}`;

      // 总高度：logo(4) + gap(1) + subtitle(1) + gap(2) + card(5) + gap(1) + hint(1) = 15 行
      const totalH = 15;
      const startRow = Math.max(2, Math.floor((rows - 2 - totalH) / 2));

      for (let i = 0; i < logoLines.length; i++) {
        const line = logoLines[i]!;
        const pad = Math.max(1, Math.floor((cols - displayWidth(line)) / 2) + 1);
        frameParts.push(moveTo(startRow + i, pad) + line);
      }

      const subPad = Math.max(1, Math.floor((cols - displayWidth(subtitle)) / 2) + 1);
      frameParts.push(moveTo(startRow + 5, subPad) + subtitle);

      const cardTop = startRow + 8;
      const hintRow = cardTop + 6;
      const cwdText = s.dim(truncatePlain(this.bannerInfo.cwd, Math.max(14, cardW - 30)));
      const keysText = `${s.brightWhite("tab")} ${s.dim("mode")}  ${s.brightWhite("/")} ${s.dim("commands")}  ${s.brightWhite("ctrl+c")} ${s.dim("exit")}`;
      const hintGap = Math.max(1, cardW - displayWidth(cwdText) - displayWidth(keysText));
      frameParts.push(moveTo(hintRow, cardLeft) + cwdText + " ".repeat(hintGap) + keysText);

      const footerRow = Math.max(hintRow + 2, rows - 1);
      if (this.welcomeNotice && hintRow + 2 < footerRow) {
        const prefix =
          this.welcomeNotice.kind === "error"
            ? s.red("✗ ")
            : this.welcomeNotice.kind === "warn"
              ? s.yellow("⚠ ")
              : s.cyan("ℹ ");
        const noticeText = truncatePlain(this.welcomeNotice.text, Math.max(16, cardW - 2));
        const styledNotice =
          this.welcomeNotice.kind === "error"
            ? s.red(noticeText)
            : this.welcomeNotice.kind === "warn"
              ? s.yellow(noticeText)
              : s.dim(noticeText);
        frameParts.push(moveTo(hintRow + 2, cardLeft) + prefix + styledNotice);
      }

      // 底部角落状态栏（留出 1 行底边距与左右边距，对齐 OpenCode 风格）
      const footerLeft = `${s.green("●")} ${s.dim(`${this.bannerInfo.toolNames.length} tools loaded`)} ${s.gray("/tools")}`;
      const footerRight = s.dim(APP_VERSION);
      const footerGap = Math.max(1, cols - displayWidth(footerLeft) - displayWidth(footerRight) - 6);
      frameParts.push(moveTo(footerRow, 4) + footerLeft + " ".repeat(footerGap) + footerRight);

      const { cardLines, cursorColOffset, permOffset, permWidth, thinkingOffset, thinkingWidth } =
        this.buildInputCardLines(cardW, this.bannerInfo, 'Ask anything... "帮我计算 2+3"');
      this.lastInputHitbox = {
        left: cardLeft,
        top: cardTop,
        width: cardW,
        height: cardLines.length,
        textStartCol: cardLeft + 3,
        permLeft: permOffset !== undefined ? cardLeft + permOffset : undefined,
        permRight: permOffset !== undefined ? cardLeft + permOffset + permWidth - 1 : undefined,
        permRow: permOffset !== undefined ? cardTop + 3 : undefined,
        thinkingLeft: thinkingOffset !== undefined ? cardLeft + thinkingOffset : undefined,
        thinkingRight:
          thinkingOffset !== undefined ? cardLeft + thinkingOffset + thinkingWidth - 1 : undefined,
        thinkingRow: thinkingOffset !== undefined ? cardTop + 3 : undefined
      };

      const renderCardTo = (parts: string[]): void => {
        for (let i = 0; i < cardLines.length; i++) {
          parts.push(moveTo(cardTop + i, cardLeft) + cardLines[i]!);
        }
      };

      let output = "";
      if (this.modalState) {
        this.prevRowContents = [];
        renderCardTo(frameParts);
        output = this.composeDiffFrame(rows, frameParts, true);
        if (s.enabled) {
          output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
        }
        const modalParts: string[] = [];
        this.appendCenteredModal(modalParts, cols, rows);
        output += modalParts.join("");
      } else if (this.popupItems.length > 0 && !this.isBusy) {
        // 背景暗化，但输入卡片与命令弹窗同时保持全亮高亮
        this.prevRowContents = [];
        output = this.composeDiffFrame(rows, frameParts, true);
        if (s.enabled) {
          output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
        }
        const activeParts: string[] = [];
        renderCardTo(activeParts);
        this.appendSlashPopup(activeParts, cardTop, cardLeft, cardW, rows, cardLines.length);
        activeParts.push(moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR);
        output += activeParts.join("");
      } else {
        renderCardTo(frameParts);
        this.appendSlashPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
        this.appendPermissionPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
        output = this.composeDiffFrame(rows, frameParts, true);
        if (!this.isBusy && !this.permPopupOpen) {
          output += moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR;
        }
      }

      this.out.write(output + ANSI_SYNC_END);
      return;
    }

    // 对话模式：顶部留白 1 行（会话标题已移至侧边栏头部），宽屏 (>=96 cols) 常驻右侧边栏
    const showSidebar = this.isSidebarVisible();
    const sidebarW = showSidebar ? this.getSidebarWidth() : 0;
    const mainCols = showSidebar ? cols - sidebarW - 1 : cols;
    const cardW = Math.max(40, mainCols - 4);
    const cardLeft = 3;

    const activeDock = this.promptDockState;
    const dockBuilt = activeDock ? this.buildPromptDockLines(cardW, activeDock, rows) : undefined;
    const dockHeight = dockBuilt ? dockBuilt.lines.length : 5;

    const headerRows = 1;
    const footerRows = dockHeight + 3; // topGap(1) + dock/card(dockHeight) + bottomGap(1) + status(1)
    const bodyHeight = Math.max(4, rows - headerRows - footerRows);

    const { lines: rawRenderedLines, toolRanges, toolGroupRanges } =
      this.buildTranscriptLinesWithMeta(mainCols - 4);
    // 底部预留 3 行弹性留白，防止长内容最后几行紧贴输入框难以阅读
    const renderedLines =
      rawRenderedLines.length > 0 ? [...rawRenderedLines, "", "", ""] : rawRenderedLines;
    const maxScroll = Math.max(0, renderedLines.length - bodyHeight);
    if (this.scrollOffset > maxScroll) {
      this.scrollOffset = maxScroll;
    }
    const endIdx = renderedLines.length - this.scrollOffset;
    const startIdx = Math.max(0, endIdx - bodyHeight);
    const visible = renderedLines.slice(startIdx, endIdx);

    for (let i = 0; i < visible.length; i++) {
      frameParts.push(moveTo(headerRows + 1 + i, 3) + visible[i]!);
    }
    for (const grp of toolGroupRanges) {
      if (grp.line >= startIdx && grp.line < endIdx) {
        this.lastTranscriptToolGroupHitboxes.push({
          groupId: grp.groupId,
          row: headerRows + 1 + (grp.line - startIdx),
          left: 3,
          right: Math.max(3, mainCols - 2)
        });
      }
    }
    for (const range of toolRanges) {
      const visStart = Math.max(range.startLine, startIdx);
      const visEnd = Math.min(range.endLine, endIdx - 1);
      if (visStart <= visEnd) {
        this.lastTranscriptToolHitboxes.push({
          callId: range.callId,
          startRow: headerRows + 1 + (visStart - startIdx),
          endRow: headerRows + 1 + (visEnd - startIdx),
          left: 3,
          right: Math.max(3, mainCols - 2)
        });
      }
    }

    // 底部固定输入卡片（或交互式 PromptDock，与最底行状态栏之间间隔 1 行）
    const cardTop = rows - 1 - dockHeight;
    let cardLines: string[];
    let cursorColOffset = 3;
    if (dockBuilt && activeDock) {
      cardLines = dockBuilt.lines;
      this.lastInputHitbox = undefined;
      this.lastPromptDockHitbox = {
        left: cardLeft,
        top: cardTop,
        width: cardW,
        height: cardLines.length,
        optionRows: dockBuilt.optionRelRows.map((o) => ({
          row: cardTop + o.relRow,
          index: o.index
        }))
      };
    } else {
      const builtCard = this.buildInputCardLines(
        cardW,
        this.bannerInfo,
        "Ask anything... (/help 查看命令)"
      );
      cardLines = builtCard.cardLines;
      cursorColOffset = builtCard.cursorColOffset;
      this.lastInputHitbox = {
        left: cardLeft,
        top: cardTop,
        width: cardW,
        height: cardLines.length,
        textStartCol: cardLeft + 3,
        permLeft: builtCard.permOffset !== undefined ? cardLeft + builtCard.permOffset : undefined,
        permRight:
          builtCard.permOffset !== undefined
            ? cardLeft + builtCard.permOffset + builtCard.permWidth - 1
            : undefined,
        permRow: builtCard.permOffset !== undefined ? cardTop + 3 : undefined,
        thinkingLeft:
          builtCard.thinkingOffset !== undefined ? cardLeft + builtCard.thinkingOffset : undefined,
        thinkingRight:
          builtCard.thinkingOffset !== undefined
            ? cardLeft + builtCard.thinkingOffset + builtCard.thinkingWidth - 1
            : undefined,
        thinkingRow: builtCard.thinkingOffset !== undefined ? cardTop + 3 : undefined
      };
    }

    if (showSidebar) {
      const sidebarLeft = cols - sidebarW + 1;
      this.appendRightSidebar(frameParts, sidebarLeft, sidebarW, rows - 1);
    } else {
      this.lastSidebarHitbox = undefined;
    }

    // 最底行状态栏（上方留 1 行黑色间距，保持单行克制不重复）
    const cwd = this.bannerInfo?.cwd ?? process.cwd();
    const pulseBar = this.isBusy ? `${this.buildBusyPulseBar()} ` : "";
    const statusLeft = pulseBar + s.dim(truncatePlain(cwd, Math.max(14, cols - 48)));
    const scrollHint =
      this.scrollOffset > 0 ? `${s.yellow(`↑${this.scrollOffset}`)} · ` : "";
    const tokenText =
      !showSidebar && this.lastTokens > 0 ? `${this.lastTokens} tokens · ` : "";
    const statusRight = this.isBusy
      ? `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("ctrl+c")} ${s.dim("cancel")}`
      : cols >= 96
        ? `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("ctrl+b")} ${s.dim(showSidebar ? "hide" : "panel")}  ${s.brightWhite("ctrl+k")} ${s.dim("keys")}  ${s.brightWhite("ctrl+c")} ${s.dim("exit")}`
        : `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("tab")} ${s.dim("mode")}  ${s.brightWhite("ctrl+k")} ${s.dim("keys")}  ${s.brightWhite("ctrl+c")} ${s.dim("exit")}`;
    const statusGap = Math.max(1, cols - displayWidth(statusLeft) - displayWidth(statusRight) - 4);
    frameParts.push(moveTo(rows, 3) + statusLeft + " ".repeat(statusGap) + statusRight);

    const renderCardTo = (parts: string[]): void => {
      for (let i = 0; i < cardLines.length; i++) {
        parts.push(moveTo(cardTop + i, cardLeft) + cardLines[i]!);
      }
    };

    let output = "";
    if (this.modalState) {
      this.prevRowContents = [];
      if (!shouldFullClear) {
        frameParts.unshift(ANSI_CLEAR_SCREEN);
      }
      renderCardTo(frameParts);
      output = frameParts.join("");
      if (s.enabled) {
        output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
      }
      const modalParts: string[] = [];
      this.appendCenteredModal(modalParts, cols, rows);
      output += modalParts.join("");
    } else if (this.popupItems.length > 0 && !this.isBusy) {
      // 背景对话区暗化，输入框与命令弹窗同时全亮高亮，确保打字筛选清晰可见
      this.prevRowContents = [];
      if (!shouldFullClear) {
        frameParts.unshift(ANSI_CLEAR_SCREEN);
      }
      output = frameParts.join("");
      if (s.enabled) {
        output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
      }
      const activeParts: string[] = [];
      renderCardTo(activeParts);
      this.appendSlashPopup(activeParts, cardTop, cardLeft, cardW, rows, cardLines.length);
      activeParts.push(moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR);
      output += activeParts.join("");
    } else {
      if (this.scrollOffset > 0 && cardTop - 1 > headerRows) {
        const label = "Jump to latest ↓";
        const pill = s.enabled ? `\x1b[48;5;236;38;5;252m ${label} \x1b[0m` : `[${label}]`;
        const pillW = displayWidth(pill);
        const pillLeft = Math.max(3, cardLeft + cardW - pillW);
        const pillRow = cardTop - 1;
        frameParts.push(moveTo(pillRow, pillLeft) + pill);
        this.lastJumpLatestHitbox = {
          row: pillRow,
          left: pillLeft,
          right: pillLeft + pillW - 1
        };
      }
      renderCardTo(frameParts);
      this.appendSlashPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
      this.appendPermissionPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
      const cursorSuffix =
        dockBuilt && activeDock
          ? dockBuilt.cursorRelRow !== undefined && dockBuilt.cursorColOffset !== undefined
            ? moveTo(cardTop + dockBuilt.cursorRelRow, cardLeft + dockBuilt.cursorColOffset) +
              ANSI_SHOW_CURSOR
            : ""
          : !this.isBusy && !this.permPopupOpen
            ? moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR
            : "";
      output = this.composeDiffFrame(rows, frameParts, shouldFullClear || !diffOnly) + cursorSuffix;
    }

    this.out.write(output + ANSI_SYNC_END);
  }

  private buildPromptDockLines(
    cardW: number,
    state: PromptDockState,
    totalRows: number
  ): {
    lines: string[];
    optionRelRows: Array<{ relRow: number; index: number }>;
    cursorRelRow?: number | undefined;
    cursorColOffset?: number | undefined;
  } {
    const s = this.style;
    const innerW = Math.max(20, cardW - 3);
    const barColor = state.kind === "approval" ? "38;5;214" : this.themeBarCode();
    const lines: string[] = [s.cardHalfTop(innerW, barColor)];
    const optionRelRows: Array<{ relRow: number; index: number }> = [];
    let cursorRelRow: number | undefined;
    let cursorColOffset: number | undefined;

    const pushRow = (content: string): number => {
      const relRow = lines.length;
      lines.push(s.cardRow(barColor, ` ${truncateByDisplayWidth(content, innerW - 1)}`, innerW));
      return relRow;
    };

    pushRow(state.kind === "approval" ? s.yellow(state.header) : s.muted(state.header));
    pushRow("");
    pushRow(s.bold(s.brightWhite(state.prompt)));

    if (state.detailLines && state.detailLines.length > 0) {
      const maxDetails = Math.max(2, Math.min(6, Math.floor(totalRows / 4)));
      for (const dl of state.detailLines.slice(0, maxDetails)) {
        if (dl.startsWith("+") && !dl.startsWith("+++")) {
          pushRow(s.green(dl));
        } else if (dl.startsWith("-") && !dl.startsWith("---")) {
          pushRow(s.red(dl));
        } else {
          pushRow(s.dim(dl));
        }
      }
    }

    pushRow("");
    const maxOptionSlots = Math.max(2, Math.floor(Math.max(4, totalRows - 10) / 2));
    let startOptIdx = 0;
    let endOptIdx = state.options.length;
    if (state.options.length > maxOptionSlots) {
      startOptIdx = Math.max(
        0,
        Math.min(
          state.options.length - maxOptionSlots,
          state.selectedIndex - Math.floor(maxOptionSlots / 2)
        )
      );
      endOptIdx = Math.min(state.options.length, startOptIdx + maxOptionSlots);
    }

    if (startOptIdx > 0) {
      pushRow(s.dim(`  ↑ 还有 ${startOptIdx} 项`));
    }

    for (let idx = startOptIdx; idx < endOptIdx; idx++) {
      const opt = state.options[idx]!;
      const selected = idx === state.selectedIndex;
      const numPrefix = `${idx + 1}. `;
      const checkPrefix = state.multiple && !opt.isCustom ? (opt.checked ? "[✓] " : "[ ] ") : "";
      const labelStyled = selected
        ? s.bold(this.themeText(`${numPrefix}${checkPrefix}${opt.label}`))
        : `${s.dim(numPrefix)}${checkPrefix}${s.brightWhite(opt.label)}`;
      const optRow = pushRow(labelStyled);
      optionRelRows.push({ relRow: optRow, index: idx });

      if (opt.isCustom && selected && state.isEditingCustom) {
        const typed = state.customText ?? "";
        const cursor = Math.max(0, Math.min(typed.length, state.customCursor ?? typed.length));
        const availW = Math.max(10, innerW - 7);
        const beforeCursor = typed.slice(0, cursor);
        const visibleBefore = sliceTailByWidth(beforeCursor, availW);
        const visibleAfter = truncatePlain(
          typed.slice(cursor),
          Math.max(0, availW - displayWidth(visibleBefore))
        );
        const customLine = `   ${s.cyan(">")} ${s.brightWhite(visibleBefore + visibleAfter)}`;
        cursorRelRow = pushRow(customLine);
        cursorColOffset = 3 + displayWidth(`   > ${visibleBefore}`);
      } else if (opt.description) {
        pushRow(`   ${s.muted(opt.description)}`);
      }
    }

    if (endOptIdx < state.options.length) {
      pushRow(s.dim(`  ↓ 还有 ${state.options.length - endOptIdx} 项`));
    }

    pushRow("");
    pushRow(this.formatDockFooterHint(state.footerHint));
    lines.push(s.cardHalfBottom(innerW, barColor));
    return { lines, optionRelRows, cursorRelRow, cursorColOffset };
  }

  private formatDockFooterHint(hint: string): string {
    const s = this.style;
    return hint
      .split("  ")
      .map((part) => {
        const spaceIdx = part.indexOf(" ");
        if (spaceIdx === -1) {
          return s.dim(part);
        }
        const keyPart = part.slice(0, spaceIdx);
        const descPart = part.slice(spaceIdx + 1);
        return `${s.brightWhite(keyPart)} ${s.dim(descPart)}`;
      })
      .join("  ");
  }

  private buildBusyPulseBar(): string {
    const trackLen = 8;
    const cycle = this.spinnerFrame % ((trackLen - 2) * 2);
    const pos = cycle <= trackLen - 2 ? cycle : (trackLen - 2) * 2 - cycle;
    const leftDots = pos > 0 ? this.style.gray("·".repeat(pos)) : "";
    const block = this.themeText("■■");
    const rightCount = trackLen - 2 - pos;
    const rightDots = rightCount > 0 ? this.style.gray("·".repeat(rightCount)) : "";
    return `${leftDots}${block}${rightDots}`;
  }

  private composeDiffFrame(
    rows: number,
    frameParts: readonly string[],
    forceFull: boolean
  ): string {
    const rowBuckets = Array.from({ length: rows }, () => "");
    const prefixParts: string[] = [];
    for (const part of frameParts) {
      const m = part.match(/^\x1b\[(\d+);(\d+)H/);
      if (m) {
        const r = Number(m[1]);
        if (r >= 1 && r <= rows) {
          rowBuckets[r - 1] += part;
          continue;
        }
      }
      prefixParts.push(part);
    }

    if (forceFull || this.prevRowContents.length !== rows) {
      this.prevRowContents = rowBuckets;
      if (forceFull) {
        const fullLines: string[] = [...prefixParts];
        for (let r = 0; r < rows; r++) {
          fullLines.push(moveTo(r + 1, 1) + "\x1b[2K" + rowBuckets[r]!);
        }
        return fullLines.join("");
      }
      return prefixParts.join("") + rowBuckets.join("");
    }

    const diffParts: string[] = [...prefixParts];
    for (let r = 0; r < rows; r++) {
      const next = rowBuckets[r]!;
      if (next !== this.prevRowContents[r]) {
        diffParts.push(moveTo(r + 1, 1) + "\x1b[2K" + next);
      }
    }
    this.prevRowContents = rowBuckets;
    return diffParts.join("");
  }

  private appendRightSidebar(
    frameParts: string[],
    sidebarLeft: number,
    sidebarW: number,
    panelHeight: number
  ): void {
    this.lastSidebarHitbox = renderRightSidebar(frameParts, {
      style: this.style,
      themeBarCode: this.themeBarCode(),
      themeText: (text) => this.themeText(text),
      sessionTitle: this.sessionTitle,
      lastTokens: this.lastTokens,
      contextTokens: this.contextTokens,
      maxContextTokens: this.maxContextTokens,
      toolCount: this.bannerInfo?.toolNames.length ?? 0,
      taskPlan: this.taskPlan,
      subagents: this.subagentSummary,
      orderedFiles: this.getOrderedFileChanges(),
      selectedFileIndex: this.selectedFileIndex,
      sidebarLeft,
      sidebarW,
      panelHeight
    });
  }

  private appendCenteredModal(frameParts: string[], cols: number, rows: number): void {
    const res = renderCenteredModal(frameParts, {
      style: this.style,
      themeBarCode: this.themeBarCode(),
      themeText: (text) => this.themeText(text),
      modal: this.modalState,
      cols,
      rows
    });
    this.lastModalHitbox = res.hitbox;
    this.modalMaxScroll = res.maxScroll;
    this.modalBodyRows = res.bodyRows;
  }

  private appendPermissionPopup(
    frameParts: string[],
    cardTop: number,
    cardLeft: number,
    cardW: number,
    rows: number,
    cardHeight: number
  ): void {
    this.lastPermPopupHitbox = renderPermissionPopup(frameParts, {
      style: this.style,
      themeBarCode: this.themeBarCode(),
      themeText: (text) => this.themeText(text),
      isBusy: this.isBusy,
      permPopupOpen: this.permPopupOpen,
      hasModal: Boolean(this.modalState),
      activePerm: this.bannerInfo?.permissionMode ?? this.permissionMode,
      selectedIdx: this.permPopupSelectedIdx,
      cardTop,
      cardLeft,
      cardW,
      rows,
      cardHeight
    });
  }

  private appendSlashPopup(
    frameParts: string[],
    cardTop: number,
    cardLeft: number,
    cardW: number,
    rows: number,
    cardHeight: number
  ): void {
    this.lastPopupHitbox = renderSlashPopup(frameParts, {
      style: this.style,
      themeBarCode: this.themeBarCode(),
      themeText: (text) => this.themeText(text),
      isBusy: this.isBusy,
      popupItems: this.popupItems,
      popupSelectedIdx: this.popupSelectedIdx,
      popupScrollOffset: this.popupScrollOffset,
      cardTop,
      cardLeft,
      cardW,
      rows,
      cardHeight
    });
  }

  private buildBigLogoLines(): string[] {
    return buildBigLogoLines(this.style);
  }

  private buildInputCardLines(
    cardWidth: number,
    info: BannerInfo | undefined,
    placeholderText: string
  ): {
    cardLines: string[];
    cursorColOffset: number;
    permOffset?: number | undefined;
    permWidth: number;
    thinkingOffset?: number | undefined;
    thinkingWidth: number;
  } {
    return buildInputCardLines({
      style: this.style,
      cardWidth,
      info,
      placeholderText,
      isBusy: this.isBusy,
      inputText: this.inputText,
      inputCursor: this.inputCursor,
      isBuildMode: this.isBuildMode(),
      themeBarCode: this.themeBarCode(),
      themeText: (text) => this.themeText(text),
      sidebarVisible: this.isSidebarVisible(),
      permissionMode: this.permissionMode,
      permPopupOpen: this.permPopupOpen
    });
  }

  private buildTranscriptLinesWithMeta(maxWidth: number): {
    lines: string[];
    toolRanges: Array<{ callId: string; startLine: number; endLine: number }>;
    toolGroupRanges: Array<{ groupId: string; line: number }>;
  } {
    return buildTranscriptLinesWithMeta({
      style: this.style,
      entries: this.entries,
      maxWidth,
      themeBarCode: this.themeBarCode(),
      spinnerFrame: this.spinnerFrame,
      thinkingStartMs: this.thinkingStartMs,
      collapsedToolGroups: this.collapsedToolGroups,
      expandedToolGroups: this.expandedToolGroups
    });
  }

  private writeBoxBanner(info: BannerInfo): void {
    this.out.write(buildBoxBannerText(this.style, this.getCols(), info));
  }
}
