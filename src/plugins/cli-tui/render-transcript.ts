/**
 * LinEDA Official Plugin (cli-tui) - Logo、输入框卡片、对话消息流与横幅渲染
 */

import type { PermissionPolicyMode } from "../../contracts/services.ts";
import { APP_VERSION } from "../../version.ts";
import { displayWidth, padDisplayEnd, wrapDisplayLines, type AnsiStyle } from "./ansi.ts";
import { renderMarkdownLines } from "./render-markdown.ts";
import {
  PERMISSION_MENU_OPTIONS,
  SPINNER_FRAMES,
  formatModelDisplayName,
  formatThinkingLevelLabel,
  sliceTailByWidth,
  truncateByDisplayWidth,
  truncateStyled,
  type BannerInfo,
  type TranscriptEntry,
  type TurnSummary
} from "./renderer-types.ts";

export function buildBigLogoLines(style: AnsiStyle): string[] {
  const linGlyphs = [
    ["MM....", "MM....", "MM....", "MM....", "MM....", "MM....", "MMSSSS", "MMMMMM"],
    ["MMMMMM", "SSMMSS", "..MM..", "..MM..", "..MM..", "..MM..", "SSMMSS", "MMMMMM"],
    ["MM..MM", "MMM.MM", "MMMMMM", "MM.MMM", "MM..MM", "MM..MM", "MM..MM", "MM..MM"]
  ];

  const edaGlyphs = [
    ["MMMMMM", "MMSSSS", "MM....", "MMMMM.", "MMSSSS", "MM....", "MMSSSS", "MMMMMM"],
    ["MMMMM.", "MMSSMM", "MM..MM", "MM..MM", "MM..MM", "MM..MM", "MMSSMM", "MMMMM."],
    [".MMMM.", "MMSSMM", "MM..MM", "MMMMMM", "MMSSMM", "MM..MM", "MM..MM", "MM..MM"]
  ];

  const renderGroup = (glyphs: string[][], fgMain: string): string[] => {
    const fgShadow = "38;5;238";
    const bgShadow = "48;5;238";
    const rows: string[] = ["", "", "", ""];

    for (let g = 0; g < glyphs.length; g++) {
      const bitmap = glyphs[g]!;
      const w = bitmap[0]!.length;
      for (let tr = 0; tr < 4; tr++) {
        const topRow = bitmap[tr * 2]!;
        const botRow = bitmap[tr * 2 + 1]!;
        let seg = "";
        for (let c = 0; c < w; c++) {
          const t = topRow[c]!;
          const b = botRow[c]!;
          if (t === "M" && b === "M") {
            seg += style.pixel(fgMain, null, "█");
          } else if (t === "S" && b === "S") {
            seg += style.pixel(fgShadow, null, "█");
          } else if (t === "M" && b === "S") {
            seg += style.pixel(fgMain, bgShadow, "▀");
          } else if (t === "S" && b === "M") {
            seg += style.pixel(fgMain, bgShadow, "▄");
          } else if (t === "M" && b === ".") {
            seg += style.pixel(fgMain, null, "▀");
          } else if (t === "." && b === "M") {
            seg += style.pixel(fgMain, null, "▄");
          } else if (t === "S" && b === ".") {
            seg += style.pixel(fgShadow, null, "▀");
          } else if (t === "." && b === "S") {
            seg += style.pixel(fgShadow, null, "▄");
          } else {
            seg += " ";
          }
        }
        rows[tr] += (g > 0 ? " " : "") + seg;
      }
    }
    return rows;
  };

  const leftRows = renderGroup(linGlyphs, "38;5;246");
  const rightRows = renderGroup(edaGlyphs, "97");
  return [0, 1, 2, 3].map((i) => `${leftRows[i]!} ${rightRows[i]!}`);
}

export function formatPermissionBadge(params: {
  style: AnsiStyle;
  perm: PermissionPolicyMode;
  permPopupOpen: boolean;
  themeText: (text: string) => string;
}): string {
  const s = params.style;
  const opt =
    PERMISSION_MENU_OPTIONS.find((o) => o.mode === params.perm) ?? PERMISSION_MENU_OPTIONS[0]!;
  const caret = params.permPopupOpen ? "▴" : "▾";
  if (params.permPopupOpen) {
    return params.themeText(`${opt.icon} ${opt.label} ${caret}`);
  }
  switch (params.perm) {
    case "ask":
      return `${s.dim(opt.icon)} ${s.brightWhite(opt.label)} ${s.dim(caret)}`;
    case "auto-safe":
      return `${s.green(opt.icon)} ${s.brightWhite(opt.label)} ${s.dim(caret)}`;
    case "allow-all":
      return `${s.yellow(opt.icon)} ${s.brightWhite(opt.label)} ${s.dim(caret)}`;
    case "deny-all":
      return `${s.dim(`${opt.icon} ${opt.label} ${caret}`)}`;
  }
}

export function buildInputCardLines(params: {
  style: AnsiStyle;
  cardWidth: number;
  info: BannerInfo | undefined;
  placeholderText: string;
  isBusy: boolean;
  inputText: string;
  inputCursor: number;
  isBuildMode: boolean;
  themeBarCode: string;
  themeText: (text: string) => string;
  sidebarVisible: boolean;
  permissionMode: PermissionPolicyMode;
  permPopupOpen: boolean;
}): {
  cardLines: string[];
  cursorColOffset: number;
  permOffset?: number | undefined;
  permWidth: number;
  thinkingOffset?: number | undefined;
  thinkingWidth: number;
} {
  const s = params.style;
  const innerWidth = Math.max(20, params.cardWidth - 3);

  let row2Content = "";
  let cursorColOffset = 3;

  if (params.isBusy) {
    row2Content = ` ${s.dim("生成中... 按 Ctrl+C 取消")}`;
  } else if (params.inputText.length === 0) {
    row2Content = ` ${s.dim(params.placeholderText)}`;
  } else {
    const maxInputWidth = Math.max(10, innerWidth - 2);
    const beforeCursor = params.inputText.slice(0, params.inputCursor);
    const afterCursor = params.inputText.slice(params.inputCursor);
    let displayInput = params.inputText;
    let displayBefore = beforeCursor;

    if (displayWidth(displayInput) > maxInputWidth) {
      const tail = afterCursor.slice(0, 8);
      displayBefore = sliceTailByWidth(
        beforeCursor,
        Math.max(4, maxInputWidth - displayWidth(tail))
      );
      displayInput = displayBefore + tail;
    }

    row2Content = ` ${s.brightWhite(displayInput)}`;
    cursorColOffset = 3 + displayWidth(displayBefore);
  }

  const modelName = formatModelDisplayName(params.info?.modelName ?? "LinEDA");
  const barColor = params.themeBarCode;
  const modeLabel = params.themeText(params.isBuildMode ? "Build" : "Plan");
  const thinking = formatThinkingLevelLabel(params.info?.thinkingLevel);
  const thinkingBadge = thinking.isDefault ? s.muted(thinking.text) : s.accent(thinking.text);
  const leftPrefix = ` ${modeLabel} ${s.gray("·")} ${s.brightWhite(modelName)} ${s.gray("·")} `;
  const thinkingOffset = 2 + displayWidth(leftPrefix);
  const thinkingWidth = displayWidth(thinkingBadge);
  const metaLeft = `${leftPrefix}${thinkingBadge}`;

  const permBadge = formatPermissionBadge({
    style: s,
    perm: params.info?.permissionMode ?? params.permissionMode,
    permPopupOpen: params.permPopupOpen,
    themeText: params.themeText
  });
  const permWidth = displayWidth(permBadge);
  const metaLeftWidth = displayWidth(metaLeft);
  let metaContent = metaLeft;
  let permOffset: number | undefined;

  if (metaLeftWidth + 2 + permWidth + 1 <= innerWidth) {
    const gap = innerWidth - metaLeftWidth - permWidth - 1;
    metaContent = `${metaLeft}${" ".repeat(gap)}${permBadge} `;
    permOffset = 2 + metaLeftWidth + gap;
  }

  return {
    cardLines: [
      s.cardHalfTop(innerWidth, barColor),
      s.cardRow(barColor, row2Content, innerWidth),
      s.cardRow(barColor, "", innerWidth),
      s.cardRow(barColor, metaContent, innerWidth),
      s.cardHalfBottom(innerWidth, barColor)
    ],
    cursorColOffset,
    permOffset,
    permWidth,
    thinkingOffset,
    thinkingWidth
  };
}

export function formatTurnSummaryLine(
  style: AnsiStyle,
  summary: TurnSummary,
  elapsedSec: string
): string {
  const s = style;
  const modeBadge = summary.mode === "plan" ? s.blue("Plan") : s.purple("Build");
  const statusBadge =
    summary.status === "completed"
      ? modeBadge
      : summary.status === "cancelled"
        ? s.yellow("⚠ cancelled")
        : s.yellow("⚠ budget exhausted");

  const parts = [
    statusBadge,
    s.dim(`${summary.steps} step${summary.steps === 1 ? "" : "s"}`),
    s.dim(`${summary.toolCallsExecuted} tool${summary.toolCallsExecuted === 1 ? "" : "s"}`)
  ];
  if (summary.usage) {
    parts.push(s.dim(`${summary.usage.totalTokens} tokens`));
  }
  parts.push(s.dim(`${elapsedSec}s`));
  if (summary.endReason) {
    const isNormal = summary.status === "completed" && summary.endReason === "已完成";
    parts.push(isNormal ? s.dim(summary.endReason) : s.yellow(summary.endReason));
  }
  return `  ${parts.join(s.gray(" · "))}`;
}

export interface TranscriptToolRange {
  callId: string;
  startLine: number;
  endLine: number;
}

export interface TranscriptToolGroupRange {
  groupId: string;
  line: number;
}

type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

function parseToolArgsObject(rawArguments?: string): Record<string, unknown> | undefined {
  if (!rawArguments) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 忽略半截或非 JSON 参数
  }
  return undefined;
}

interface ResolvedToolDisplay {
  headerArgs: string;
  expandableText?: string | undefined;
  collapsedSuffix?: string | undefined;
  colorizeDiff?: boolean | undefined;
}

function resolveToolDisplay(entry: ToolEntry): ResolvedToolDisplay {
  const args = parseToolArgsObject(entry.rawArguments);
  if (entry.name === "write_file" && args) {
    const filePath = typeof args["path"] === "string" ? args["path"] : "";
    const content = typeof args["content"] === "string" ? args["content"] : undefined;
    const lineCount = content ? content.replace(/\r\n/g, "\n").split("\n").length : 0;
    return {
      headerArgs: filePath || entry.argsPreview,
      expandableText: content && content.length > 0 ? content : entry.fullOutput,
      collapsedSuffix: lineCount > 0 ? ` · ${lineCount} 行` : undefined,
      colorizeDiff: false
    };
  }
  if (entry.name === "edit_file" && args) {
    const filePath = typeof args["path"] === "string" ? args["path"] : "";
    let expandableText = entry.fullOutput;
    if ((!expandableText || !expandableText.includes("\n")) && typeof args["target"] === "string") {
      const targetLines = args["target"].replace(/\r\n/g, "\n").split("\n").map((l) => `- ${l}`);
      const replLines =
        typeof args["replacement"] === "string"
          ? args["replacement"].replace(/\r\n/g, "\n").split("\n").map((l) => `+ ${l}`)
          : [];
      expandableText = [...targetLines, ...replLines].join("\n");
    }
    return {
      headerArgs: filePath || entry.argsPreview,
      expandableText,
      colorizeDiff: true
    };
  }
  if (entry.name === "question" && args) {
    const qList = Array.isArray(args["questions"]) ? args["questions"] : undefined;
    let summary = "";
    if (qList && qList.length > 0) {
      const firstQ =
        qList[0] && typeof qList[0] === "object" && typeof (qList[0] as Record<string, unknown>)["question"] === "string"
          ? String((qList[0] as Record<string, unknown>)["question"]).trim()
          : "";
      summary = qList.length === 1 && firstQ ? firstQ : `${qList.length} 个问题`;
    } else if (typeof args["question"] === "string") {
      summary = args["question"].trim();
    }
    return {
      headerArgs: summary.length > 48 ? `${summary.slice(0, 45)}...` : summary || entry.argsPreview,
      expandableText: entry.fullOutput,
      colorizeDiff: false
    };
  }
  return {
    headerArgs: entry.argsPreview,
    expandableText: entry.fullOutput,
    colorizeDiff: false
  };
}

export function isToolEntryExpandable(entry: ToolEntry): boolean {
  if (entry.status === "running") {
    return false;
  }
  const resolved = resolveToolDisplay(entry);
  const text = resolved.expandableText;
  if (!text) {
    return false;
  }
  if (entry.name === "write_file" || entry.name === "edit_file") {
    return text.length > 0;
  }
  return text.includes("\n") || text.length > 72;
}

export function isToolGroupCollapsed(
  group: readonly ToolEntry[],
  collapsedToolGroups?: ReadonlySet<string>,
  expandedToolGroups?: ReadonlySet<string>
): boolean {
  const groupId = group[0]?.callId;
  if (!groupId || group.length < 2) {
    return false;
  }
  if (expandedToolGroups?.has(groupId)) {
    return false;
  }
  if (collapsedToolGroups?.has(groupId)) {
    return true;
  }
  return group.length >= 3;
}

function formatToolGroupHeader(
  s: AnsiStyle,
  group: readonly ToolEntry[],
  collapsed: boolean,
  maxWidth: number
): string {
  const runningTool = [...group].reverse().find((t) => t.status === "running");
  const anyRunning = Boolean(runningTool);
  const errorCount = group.filter((t) => t.status === "error").length;
  const statusIcon = anyRunning ? s.yellow("⟳") : errorCount > 0 ? s.yellow("⚠") : s.green("✓");
  const uniqueNames: string[] = [];
  for (const t of group) {
    if (!uniqueNames.includes(t.name)) {
      uniqueNames.push(t.name);
    }
  }
  const shownNames = uniqueNames.slice(0, 3).join(", ");
  const namesText = uniqueNames.length > 3 ? `${shownNames} 等` : shownNames;
  const totalMs = group.reduce((acc, t) => acc + (t.elapsedMs ?? 0), 0);
  const elapsedText = !anyRunning && totalMs > 0 ? ` ${s.gray(`(${totalMs}ms)`)}` : "";
  const errorText = !anyRunning && errorCount > 0 ? ` ${s.yellow(`· ${errorCount} 项异常`)}` : "";
  const arrow = collapsed ? s.cyan("▸") : s.cyan("▾");
  const title = collapsed
    ? anyRunning
      ? `正在执行第 ${group.length} 个工具 (${runningTool!.name})`
      : `已执行 ${group.length} 个工具`
    : `执行流程 · ${group.length} 个工具`;
  const hint = collapsed ? "[点击/Ctrl+E 展开]" : "[点击/Ctrl+E 收起]";
  const line = `  ${arrow} ${statusIcon} ${s.light(title)} ${s.dim(`(${namesText})`)}${errorText}${elapsedText} ${s.gray(hint)}`;
  return truncateByDisplayWidth(line, maxWidth);
}

export function buildTranscriptLines(params: {
  style: AnsiStyle;
  entries: readonly TranscriptEntry[];
  maxWidth: number;
  themeBarCode: string;
  spinnerFrame: number;
  thinkingStartMs: number;
  collapsedToolGroups?: ReadonlySet<string> | undefined;
  expandedToolGroups?: ReadonlySet<string> | undefined;
}): string[] {
  return buildTranscriptLinesWithMeta(params).lines;
}

export function buildTranscriptLinesWithMeta(params: {
  style: AnsiStyle;
  entries: readonly TranscriptEntry[];
  maxWidth: number;
  themeBarCode: string;
  spinnerFrame: number;
  thinkingStartMs: number;
  collapsedToolGroups?: ReadonlySet<string> | undefined;
  expandedToolGroups?: ReadonlySet<string> | undefined;
}): {
  lines: string[];
  toolRanges: TranscriptToolRange[];
  toolGroupRanges: TranscriptToolGroupRange[];
} {
  const s = params.style;
  const lines: string[] = [];
  const toolRanges: TranscriptToolRange[] = [];
  const toolGroupRanges: TranscriptToolGroupRange[] = [];

  const appendToolEntry = (entry: ToolEntry): void => {
    const startLine = lines.length;
    if (entry.name === "question" && entry.status !== "error") {
      const args = parseToolArgsObject(entry.rawArguments);
      const qCount = Array.isArray(args?.["questions"]) ? Math.max(1, args["questions"].length) : 1;
      const qNoun = qCount === 1 ? "question" : "questions";
      if (entry.status === "running") {
        lines.push(`  ${s.cyan("→")} ${s.dim(`Asking ${qCount} ${qNoun}...`)}`);
        return;
      }
      const elapsedText =
        entry.elapsedMs !== undefined ? ` ${s.gray(`(${entry.elapsedMs}ms)`)}` : "";
      const isExpandable = isToolEntryExpandable(entry);
      if (isExpandable && entry.collapsed === false && entry.fullOutput) {
        lines.push(
          `  ${s.cyan("→")} ${s.dim(`Asked ${qCount} ${qNoun}`)}${elapsedText} ${s.gray("[Ctrl+O 收起]")}`
        );
        for (const rawLine of entry.fullOutput.replace(/\r\n/g, "\n").split("\n").slice(0, 12)) {
          lines.push(`    ${s.dim(rawLine)}`);
        }
      } else {
        const hint = isExpandable ? ` ${s.gray("[Ctrl+O 展开]")}` : "";
        lines.push(`  ${s.cyan("→")} ${s.dim(`Asked ${qCount} ${qNoun}`)}${elapsedText}${hint}`);
      }
      if (isExpandable) {
        toolRanges.push({ callId: entry.callId, startLine, endLine: lines.length - 1 });
      }
      return;
    }

    const resolved = resolveToolDisplay(entry);
    const header = resolved.headerArgs
      ? `${s.cyan(entry.name)}${s.dim(`(${resolved.headerArgs})`)}`
      : s.cyan(entry.name);
    lines.push(`  ${s.gray("╭─")} ${s.cyan("⚙")} ${header}`);
    if (entry.status === "running") {
      lines.push(`  ${s.gray("╰─")} ${s.yellow("⟳")} ${s.dim("running...")}`);
    } else {
      const icon = entry.status === "ok" ? s.green("✓") : s.red("✗");
      const elapsedText =
        entry.elapsedMs !== undefined ? ` ${s.gray(`(${entry.elapsedMs}ms)`)}` : "";
      const isExpandable = isToolEntryExpandable(entry);
      const bodySource = resolved.expandableText;
      if (isExpandable && entry.collapsed === false && bodySource) {
        const rawLines = bodySource.replace(/\r\n/g, "\n").split("\n");
        const maxExpandedLines = 40;
        const bodyWidth = Math.max(20, params.maxWidth - 8);
        const showLineNumbers = entry.name === "write_file";
        const slicedLines = rawLines.slice(0, maxExpandedLines);
        lines.push(
          `  ${s.gray("├─")} ${icon}${resolved.collapsedSuffix ? s.gray(resolved.collapsedSuffix) : ""}${elapsedText} ${s.gray("[Ctrl+O 收起]")}`
        );
        for (let idx = 0; idx < slicedLines.length; idx++) {
          const rawLine = slicedLines[idx]!;
          const wrapped =
            rawLine === ""
              ? [""]
              : wrapDisplayLines(
                  rawLine,
                  showLineNumbers ? Math.max(14, bodyWidth - 6) : bodyWidth
                );
          for (let wIdx = 0; wIdx < wrapped.length; wIdx++) {
            const bLine = wrapped[wIdx]!;
            let styled: string;
            if (entry.status !== "ok") {
              styled = s.red(bLine);
            } else if (resolved.colorizeDiff) {
              if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
                styled = s.green(bLine);
              } else if (rawLine.startsWith("-") && !rawLine.startsWith("---")) {
                styled = s.red(bLine);
              } else if (rawLine.startsWith("@@")) {
                styled = s.cyan(bLine);
              } else {
                styled = s.dim(bLine);
              }
            } else if (showLineNumbers) {
              const ln = wIdx === 0 ? String(idx + 1).padStart(3, " ") : "   ";
              styled = `${s.gray(`${ln} │`)} ${s.light(bLine)}`;
            } else {
              styled = s.dim(bLine);
            }
            lines.push(`  ${s.gray("│")}  ${styled}`);
          }
        }
        const tailNote =
          rawLines.length > maxExpandedLines
            ? `... (共 ${rawLines.length} 行，已截断)`
            : "end";
        lines.push(`  ${s.gray("╰─")} ${s.gray(tailNote)}`);
      } else {
        const previewStyled =
          entry.status === "ok"
            ? s.dim(entry.resultPreview ?? "done")
            : s.red(entry.resultPreview ?? "failed");
        const suffix = resolved.collapsedSuffix ? s.gray(resolved.collapsedSuffix) : "";
        const toggleHint = isExpandable ? ` ${s.gray("[Ctrl+O 展开]")}` : "";
        lines.push(
          `  ${s.gray("╰─")} ${icon} ${previewStyled}${suffix}${elapsedText}${toggleHint}`
        );
      }
      if (isExpandable) {
        toolRanges.push({
          callId: entry.callId,
          startLine,
          endLine: lines.length - 1
        });
      }
    }
  };

  for (let i = 0; i < params.entries.length; i++) {
    const entry = params.entries[i]!;
    if (entry.kind === "tool") {
      const group: ToolEntry[] = [entry];
      let j = i + 1;
      while (j < params.entries.length && params.entries[j]!.kind === "tool") {
        group.push(params.entries[j] as ToolEntry);
        j += 1;
      }
      if (group.length >= 2) {
        const groupId = group[0]!.callId;
        const collapsed = isToolGroupCollapsed(
          group,
          params.collapsedToolGroups,
          params.expandedToolGroups
        );
        toolGroupRanges.push({ groupId, line: lines.length });
        lines.push(formatToolGroupHeader(s, group, collapsed, params.maxWidth));
        if (!collapsed) {
          for (const item of group) {
            appendToolEntry(item);
          }
        }
      } else {
        appendToolEntry(entry);
      }
      if (j < params.entries.length && params.entries[j]!.kind === "assistant") {
        lines.push("");
      }
      i = j - 1;
      continue;
    }

    switch (entry.kind) {
      case "user": {
        if (lines.length > 0 && lines.at(-1) !== "") {
          lines.push("");
        }
        const panelInner = Math.max(20, params.maxWidth - 3);
        const barColor = params.themeBarCode;
        lines.push(s.cardHalfTop(panelInner, barColor));
        if (entry.text.startsWith("# Questions\n")) {
          const rawCardLines = entry.text.replace(/\r\n/g, "\n").split("\n");
          let expectAnswer = false;
          for (const rawCardLine of rawCardLines) {
            if (rawCardLine === "# Questions") {
              lines.push(s.cardRow(barColor, ` ${s.muted(rawCardLine)}`, panelInner));
              expectAnswer = false;
              continue;
            }
            if (rawCardLine === "") {
              lines.push(s.cardRow(barColor, "", panelInner));
              expectAnswer = false;
              continue;
            }
            for (const wLine of wrapDisplayLines(rawCardLine, panelInner - 1)) {
              const styled = expectAnswer ? s.brightWhite(wLine) : s.muted(wLine);
              lines.push(s.cardRow(barColor, ` ${styled}`, panelInner));
            }
            expectAnswer = !expectAnswer;
          }
        } else {
          const wrapped = wrapDisplayLines(entry.text, panelInner - 1);
          for (const wLine of wrapped) {
            lines.push(s.cardRow(barColor, ` ${s.brightWhite(wLine)}`, panelInner));
          }
        }
        lines.push(s.cardHalfBottom(panelInner, barColor));
        lines.push("");
        break;
      }
      case "thinking": {
        if (lines.length > 0 && lines.at(-1) !== "") {
          lines.push("");
        }
        const frame = SPINNER_FRAMES[params.spinnerFrame % SPINNER_FRAMES.length]!;
        const sec = Math.max(0, Math.floor((Date.now() - params.thinkingStartMs) / 1000));
        const label = entry.step > 1 ? `Thinking (step ${entry.step})...` : "Thinking...";
        lines.push(`${s.accent(frame)} ${s.dim(`${label} ${sec}s`)}`);
        lines.push("");
        break;
      }
      case "assistant": {
        const rendered = renderMarkdownLines(entry.text, s, params.maxWidth - 3);
        for (let idx = 0; idx < rendered.length; idx++) {
          const prefix = idx === 0 ? `${s.accent("◆")} ` : "  ";
          lines.push(prefix + rendered[idx]!);
        }
        break;
      }
      case "turn_summary": {
        lines.push("");
        if (
          entry.summary.endReason &&
          (entry.summary.status !== "completed" || entry.summary.endReason !== "已完成")
        ) {
          for (const wLine of wrapDisplayLines(
            `输出结束: ${entry.summary.endReason}`,
            Math.max(16, params.maxWidth - 6)
          )) {
            lines.push(`  ${s.yellow("⚠")} ${s.yellow(wLine)}`);
          }
        }
        lines.push(formatTurnSummaryLine(s, entry.summary, entry.elapsedSec));
        lines.push("");
        break;
      }
      case "info": {
        for (const line of wrapDisplayLines(entry.text, params.maxWidth - 3)) {
          lines.push(`${s.cyan("ℹ")} ${line}`);
        }
        break;
      }
      case "warning": {
        for (const line of wrapDisplayLines(entry.text, params.maxWidth - 3)) {
          lines.push(`${s.yellow("⚠")} ${s.yellow(line)}`);
        }
        break;
      }
      case "error": {
        for (const line of wrapDisplayLines(entry.text, params.maxWidth - 8)) {
          lines.push(`${s.red("✗ 错误:")} ${line}`);
        }
        lines.push("");
        break;
      }
      case "raw": {
        lines.push(entry.text);
        break;
      }
    }
  }

  return { lines, toolRanges, toolGroupRanges };
}

export function buildBoxBannerText(style: AnsiStyle, cols: number, info: BannerInfo): string {
  const s = style;
  const w = Math.max(54, Math.min(82, cols - 2));
  const inner = w - 4;
  const titleSegment = `${s.accent("◆")} ${s.bold("LinEDA")} ${s.dim(`v${APP_VERSION} · Interactive CLI`)}`;
  const topFill = Math.max(2, w - 5 - displayWidth(titleSegment));
  const topBorder = `${s.gray("╭─")} ${titleSegment} ${s.gray("─".repeat(topFill) + "╮")}`;

  const toolsText = info.toolNames.length > 0 ? info.toolNames.join(", ") : "(无)";
  const rows = [
    `${s.dim("Model   ")} ${s.cyan(info.modelName)}`,
    `${s.dim("CWD     ")} ${info.cwd}`,
    `${s.dim("Tools   ")} ${toolsText}`,
    `${s.dim("Session ")} ${info.sessionCount} messages`,
    `${s.dim("Commands")} ${s.cyan("/help")}  ${s.cyan("/tools")}  ${s.cyan("/clear")}  ${s.cyan("/exit")}  ${s.gray("· Ctrl+C cancel")}`
  ];

  const lines = [topBorder];
  for (const row of rows) {
    const padded = padDisplayEnd(truncateStyled(row, inner), inner);
    lines.push(`${s.gray("│")} ${padded} ${s.gray("│")}`);
  }
  lines.push(s.gray(`╰${"─".repeat(w - 2)}╯`));
  return lines.join("\n") + "\n\n";
}

export function summarizeSessionTitle(rawInput: string): string {
  const normalized = rawInput.replace(/\s+/g, " ").trim();
  if (normalized === "") {
    return "New Session";
  }
  return truncateByDisplayWidth(normalized, 40);
}
