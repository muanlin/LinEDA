/**
 * LinEDA Official Plugin (cli-tui) - 右侧边栏（任务规划 + 文件变更 Diff）渲染
 */

import type { FileChangeDiffRecord, TaskPlanSnapshot } from "../../contracts/services.ts";
import { displayWidth, moveTo, wrapDisplayLines, type AnsiStyle } from "./ansi.ts";
import {
  BG_MODAL_SELECTED,
  BG_MODAL_SURFACE,
  paintSurfaceRow,
  truncateByDisplayWidth,
  type SidebarHitbox
} from "./renderer-types.ts";

export interface SubagentSidebarSnapshot {
  activeCount: number;
  queuedCount: number;
  totalCount: number;
  budgetText?: string | undefined;
  recentRuns: ReadonlyArray<{
    runId: string;
    role: string;
    status: string;
    progress?: string | undefined;
  }>;
}

export interface SidebarRenderParams {
  style: AnsiStyle;
  themeBarCode: string;
  themeText: (text: string) => string;
  sessionTitle: string;
  lastTokens: number;
  contextTokens?: number | undefined;
  maxContextTokens?: number | undefined;
  toolCount: number;
  taskPlan: TaskPlanSnapshot;
  subagents?: SubagentSidebarSnapshot | undefined;
  orderedFiles: readonly FileChangeDiffRecord[];
  selectedFileIndex: number;
  sidebarLeft: number;
  sidebarW: number;
  panelHeight: number;
}

export function renderRightSidebar(
  frameParts: string[],
  params: SidebarRenderParams
): SidebarHitbox {
  const s = params.style;
  const innerW = Math.max(20, params.sidebarW - 4);
  const totalRows = Math.max(4, params.panelHeight);
  const bodySlots = totalRows - 2;

  interface SidebarRowSpec {
    text: string;
    bg?: string | undefined;
    selectedBar?: boolean | undefined;
    fileIndex?: number | undefined;
    filePath?: string | undefined;
    isDiff?: boolean | undefined;
  }

  const contentRows: SidebarRowSpec[] = [];
  const pushText = (text: string): void => {
    contentRows.push({ text });
  };

  const sessionName = truncateByDisplayWidth(params.sessionTitle || "New Session", innerW);
  pushText(s.bold(s.brightWhite(sessionName)));
  const displayTokens =
    params.contextTokens !== undefined && params.contextTokens > 0
      ? params.contextTokens
      : params.lastTokens;
  const maxCtx =
    params.maxContextTokens !== undefined && params.maxContextTokens > 0
      ? params.maxContextTokens
      : 128000;
  const contextPct =
    displayTokens > 0 ? ` (${Math.min(100, Math.round((displayTokens / maxCtx) * 100))}%)` : "";
  pushText(
    `${s.light(`${displayTokens} tokens`)}${contextPct ? s.muted(contextPct) : ""} ${s.muted("·")} ${s.muted(`${params.toolCount} tools`)}`
  );
  pushText("");

  const steps = params.taskPlan.steps;
  const doneSteps = steps.filter((st) => st.status === "done").length;
  const failedSteps = steps.filter((st) => st.status === "failed").length;
  const taskTitle = s.bold(params.themeText("▼ 任务规划"));
  const pct = steps.length > 0 ? Math.round((doneSteps / steps.length) * 100) : 0;
  const taskCount =
    steps.length > 0 ? s.light(`${doneSteps}/${steps.length} · ${pct}%`) : s.muted("0");
  const taskGap = Math.max(1, innerW - displayWidth(taskTitle) - displayWidth(taskCount));
  pushText(`${taskTitle}${" ".repeat(taskGap)}${taskCount}`);

  if (steps.length === 0) {
    pushText(s.muted("  暂无任务拆解"));
  } else {
    const barW = Math.max(10, Math.min(22, innerW - 8));
    const filled = Math.round((doneSteps / steps.length) * barW);
    const bar = `${params.themeText("━".repeat(filled))}${s.muted("─".repeat(barW - filled))}`;
    const statusSuffix = failedSteps > 0 ? ` ${s.red(`${failedSteps} failed`)}` : "";
    pushText(`  ${bar}${statusSuffix}`);

    if (params.taskPlan.goal) {
      pushText(
        `  ${s.brightWhite(truncateByDisplayWidth(params.taskPlan.goal, Math.max(10, innerW - 2)))}`
      );
    }

    const reservedForFiles =
      params.orderedFiles.length > 0
        ? Math.min(10, 4 + Math.min(4, params.orderedFiles.length))
        : 3;
    const maxStepLines = Math.max(3, bodySlots - contentRows.length - reservedForFiles);

    let focusIdx = steps.findIndex((st) => st.status === "in_progress");
    if (focusIdx === -1) {
      focusIdx = steps.findIndex((st) => st.status === "failed" || st.status === "pending");
    }
    if (focusIdx === -1) {
      focusIdx = Math.max(0, steps.length - 1);
    }

    const maxVisibleSteps = Math.max(2, Math.min(steps.length, maxStepLines - 2));
    let winStart = Math.max(0, focusIdx - Math.floor(maxVisibleSteps / 2));
    if (winStart + maxVisibleSteps > steps.length) {
      winStart = Math.max(0, steps.length - maxVisibleSteps);
    }
    const winEnd = Math.min(steps.length, winStart + maxVisibleSteps);

    if (winStart > 0) {
      pushText(s.muted(`  ↑ 还有 ${winStart} 项已完成/前置`));
    }

    for (let i = winStart; i < winEnd; i++) {
      const st = steps[i]!;
      const icon =
        st.status === "done"
          ? s.green("✓")
          : st.status === "in_progress"
            ? params.themeText("▸")
            : st.status === "failed"
              ? s.red("✗")
              : st.status === "skipped"
                ? s.muted("–")
                : s.light("○");
      const titleMax = Math.max(10, innerW - 4);
      const title = truncateByDisplayWidth(st.title, titleMax);
      const styledTitle =
        st.status === "in_progress"
          ? s.bold(s.brightWhite(title))
          : st.status === "failed"
            ? s.red(title)
            : st.status === "done" || st.status === "skipped"
              ? s.muted(title)
              : s.light(title);
      pushText(`  ${icon} ${styledTitle}`);

      if ((st.status === "in_progress" || st.status === "failed") && st.preview) {
        const previewLines = wrapDisplayLines(st.preview, Math.max(12, innerW - 4)).slice(0, 2);
        for (const pLine of previewLines) {
          pushText(`    ${s.light(pLine)}`);
        }
      }
    }

    if (winEnd < steps.length) {
      pushText(s.muted(`  ↓ 还有 ${steps.length - winEnd} 项待执行`));
    }
  }
  pushText("");

  const sub = params.subagents;
  if (sub && sub.totalCount > 0) {
    const subTitle = s.bold(params.themeText("▼ 子代理"));
    const subCount =
      sub.activeCount > 0
        ? params.themeText(`${sub.activeCount} active`)
        : s.muted(`${sub.totalCount}`);
    const subGap = Math.max(1, innerW - displayWidth(subTitle) - displayWidth(subCount));
    pushText(`${subTitle}${" ".repeat(subGap)}${subCount}`);
    if (sub.budgetText) {
      pushText(`  ${s.muted(truncateByDisplayWidth(sub.budgetText, Math.max(10, innerW - 2)))}`);
    }
    for (const r of sub.recentRuns.slice(0, 2)) {
      const icon =
        r.status === "running" || r.status === "queued"
          ? params.themeText("▸")
          : r.status === "completed"
            ? s.green("✓")
            : s.red("✗");
      const detail = r.progress ? `${r.role} · ${r.progress}` : `${r.role} [${r.status}]`;
      pushText(`  ${icon} ${s.light(truncateByDisplayWidth(detail, Math.max(10, innerW - 4)))}`);
    }
    pushText("");
  }

  const orderedFiles = params.orderedFiles;
  const filesTitle = s.bold(params.themeText("▼ 文件变更"));
  const filesCount =
    orderedFiles.length > 0 ? s.light(`${orderedFiles.length}`) : s.muted("0");
  const filesGap = Math.max(1, innerW - displayWidth(filesTitle) - displayWidth(filesCount));
  pushText(`${filesTitle}${" ".repeat(filesGap)}${filesCount}`);

  if (orderedFiles.length === 0) {
    pushText(s.muted("  暂无文件修改"));
  } else {
    const selectedIdx = Math.max(0, Math.min(orderedFiles.length - 1, params.selectedFileIndex));
    const maxFilesShown = Math.min(orderedFiles.length, 4);
    let fileWinStart = Math.max(0, selectedIdx - Math.floor(maxFilesShown / 2));
    if (fileWinStart + maxFilesShown > orderedFiles.length) {
      fileWinStart = Math.max(0, orderedFiles.length - maxFilesShown);
    }
    const fileWinEnd = Math.min(orderedFiles.length, fileWinStart + maxFilesShown);

    for (let i = fileWinStart; i < fileWinEnd; i++) {
      const ch = orderedFiles[i]!;
      const isSel = i === selectedIdx;
      const statText = `${s.green(`+${ch.addedLines}`)} ${s.red(`-${ch.removedLines}`)}`;
      const nameMax = Math.max(8, innerW - displayWidth(statText) - 4);
      const shortName = truncateByDisplayWidth(ch.path, nameMax);
      const pointer = isSel ? params.themeText("▸") : " ";
      const label = isSel ? s.bold(s.brightWhite(shortName)) : s.light(shortName);
      const gap = Math.max(1, innerW - 3 - displayWidth(shortName) - displayWidth(statText));
      contentRows.push({
        text: ` ${pointer} ${label}${" ".repeat(gap)}${statText}`,
        bg: isSel ? BG_MODAL_SELECTED : BG_MODAL_SURFACE,
        selectedBar: isSel,
        fileIndex: i,
        filePath: ch.path
      });
    }

    const selectedFile = orderedFiles[selectedIdx];
    const remaining = bodySlots - contentRows.length;
    if (selectedFile && remaining >= 3) {
      pushText("");
      const diffTitle = truncateByDisplayWidth(`Diff · ${selectedFile.path}`, innerW);
      contentRows.push({
        text: s.bold(params.themeText(diffTitle)),
        isDiff: true
      });
      const maxDiffLines = Math.max(1, bodySlots - contentRows.length - (remaining >= 5 ? 1 : 0));
      for (const dLine of selectedFile.diffLines.slice(0, maxDiffLines)) {
        const clipped = truncateByDisplayWidth(dLine, Math.max(12, innerW - 2));
        const styled = dLine.startsWith("+ ")
          ? s.green(clipped)
          : dLine.startsWith("- ")
            ? s.red(clipped)
            : dLine.startsWith("@@ ")
              ? s.cyan(clipped)
              : s.light(clipped);
        contentRows.push({
          text: ` ${styled}`,
          isDiff: true
        });
      }
      if (selectedFile.diffLines.length > maxDiffLines && contentRows.length < bodySlots) {
        contentRows.push({
          text: s.muted(` … 点击或 /diff 查看完整 (${selectedFile.diffLines.length} 行)`),
          isDiff: true
        });
      }
    }
  }

  const fileRows: Array<{ row: number; index: number; path: string }> = [];
  let diffStartRow: number | undefined;
  let diffEndRow: number | undefined;

  const paintOpts = (bgCode?: string, selectedBar?: boolean) => ({
    colorEnabled: s.enabled,
    themeBarCode: params.themeBarCode,
    bgCode,
    selectedBar
  });

  frameParts.push(moveTo(1, params.sidebarLeft) + paintSurfaceRow("", innerW, paintOpts()));
  for (let i = 0; i < bodySlots; i++) {
    const rowNum = 2 + i;
    const spec = contentRows[i];
    if (spec?.fileIndex !== undefined && spec.filePath !== undefined) {
      fileRows.push({ row: rowNum, index: spec.fileIndex, path: spec.filePath });
    }
    if (spec?.isDiff) {
      if (diffStartRow === undefined) {
        diffStartRow = rowNum;
      }
      diffEndRow = rowNum;
    }
    frameParts.push(
      moveTo(rowNum, params.sidebarLeft) +
        paintSurfaceRow(spec?.text ?? "", innerW, paintOpts(spec?.bg, spec?.selectedBar))
    );
  }
  frameParts.push(
    moveTo(totalRows, params.sidebarLeft) + paintSurfaceRow("", innerW, paintOpts())
  );

  return {
    left: params.sidebarLeft,
    top: 1,
    width: params.sidebarW,
    height: totalRows,
    fileRows,
    diffStartRow,
    diffEndRow
  };
}
