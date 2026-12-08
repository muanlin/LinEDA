/**
 * LinEDA Official Plugin (cli-tui) - 居中模态弹窗、权限浮层与斜杠命令浮层渲染
 */

import type { DialogOption, PermissionPolicyMode } from "../../contracts/services.ts";
import {
  ANSI_SHOW_CURSOR,
  displayWidth,
  moveTo,
  padDisplayEnd,
  wrapDisplayLines,
  type AnsiStyle
} from "./ansi.ts";
import type { SlashCommandItem } from "./commands.ts";
import {
  BG_MODAL_SELECTED,
  BG_MODAL_SURFACE,
  PERMISSION_MENU_OPTIONS,
  paintSurfaceRow,
  truncateByDisplayWidth,
  type ModalActionHitbox,
  type ModalHitbox,
  type ModalRenderState,
  type PermPopupHitbox,
  type PopupHitbox
} from "./renderer-types.ts";

export interface CenteredModalParams {
  style: AnsiStyle;
  themeBarCode: string;
  themeText: (text: string) => string;
  modal: ModalRenderState | undefined;
  cols: number;
  rows: number;
}

export function renderCenteredModal(
  frameParts: string[],
  params: CenteredModalParams
): { hitbox: ModalHitbox | undefined; maxScroll: number; bodyRows: number } {
  const modal = params.modal;
  if (!modal) {
    return { hitbox: undefined, maxScroll: 0, bodyRows: 12 };
  }

  const s = params.style;
  const maxAvailW = Math.max(44, params.cols - 6);
  const modalW =
    modal.size === "compact"
      ? Math.min(maxAvailW, 60)
      : modal.size === "medium"
        ? Math.min(maxAvailW, 74)
        : Math.max(46, Math.min(params.cols - 8, Math.floor(params.cols * 0.66)));
  const innerW = modalW - 4;

  const hasLines = modal.lines !== undefined && modal.lines.length > 0;
  const displayLines = hasLines
    ? modal.lines!.flatMap((line) => (line === "" ? [""] : wrapDisplayLines(line, innerW)))
    : [];
  const rawItems = modal.items ?? [];
  const hasItems = rawItems.length > 0;
  const maxBodyRows = Math.max(4, params.rows - 12);

  let linesRows = 0;
  let itemsRows = 0;
  if (hasLines && hasItems) {
    itemsRows = Math.min(rawItems.length, Math.max(2, Math.floor(maxBodyRows / 2)));
    linesRows = Math.min(displayLines.length, Math.max(2, maxBodyRows - itemsRows - 1));
  } else if (hasLines) {
    linesRows = Math.min(displayLines.length, maxBodyRows);
  } else if (hasItems) {
    itemsRows = Math.min(rawItems.length, maxBodyRows);
  }
  const bodyCount =
    hasLines && hasItems
      ? linesRows + 1 + itemsRows
      : hasLines
        ? linesRows
        : Math.max(1, itemsRows);

  const hasFooterRow = Boolean(
    modal.statusMessage ||
      (modal.actions && modal.actions.length > 0) ||
      modal.footerHint ||
      (hasLines && displayLines.length > bodyCount)
  );
  const hasInputRow = Boolean(modal.searchable || modal.isInputMode);
  const overhead =
    2 +
    2 +
    (hasInputRow ? 2 : 0) +
    (modal.subtitle ? 1 : 0) +
    (hasFooterRow ? 2 : 0);

  const modalH = Math.min(params.rows - 2, bodyCount + overhead);
  const left = Math.max(2, Math.floor((params.cols - modalW) / 2) + 1);
  const top = Math.max(2, Math.floor((params.rows - modalH) / 2) + 1);

  const paintRow = (
    rawInner: string,
    bgCode = BG_MODAL_SURFACE,
    selectedBar = false
  ): string =>
    paintSurfaceRow(rawInner, innerW, {
      colorEnabled: s.enabled,
      themeBarCode: params.themeBarCode,
      bgCode,
      selectedBar
    });

  let curRow = top;
  let maxScroll = 0;

  frameParts.push(moveTo(curRow, left) + paintRow(""));
  curRow += 1;

  const escLabel = "esc";
  const backLabel = modal.canGoBack ? "← back" : "";
  const rightControlsText = backLabel ? `${backLabel}  ${escLabel}` : escLabel;
  const rightControlsStyled = backLabel
    ? `${params.themeText(backLabel)}  ${s.dim(escLabel)}`
    : s.dim(escLabel);
  const titleRaw = modal.title;
  const maxTitleW = Math.max(12, innerW - displayWidth(rightControlsText) - 2);
  const titleTrunc = truncateByDisplayWidth(titleRaw, maxTitleW);
  const titleStyled = s.bold(params.themeText(titleTrunc));
  const headerGap = Math.max(1, innerW - displayWidth(titleTrunc) - displayWidth(rightControlsText));
  frameParts.push(
    moveTo(curRow, left) +
      paintRow(`${titleStyled}${" ".repeat(headerGap)}${rightControlsStyled}`)
  );
  const controlsStart = left + 2 + displayWidth(titleTrunc) + headerGap;
  const backLeft = backLabel ? controlsStart : undefined;
  const backRight = backLabel ? controlsStart + displayWidth(backLabel) - 1 : undefined;
  const closeLeft = backLabel ? controlsStart + displayWidth(backLabel) + 2 : controlsStart;
  const closeRight = closeLeft + escLabel.length - 1;
  const closeRow = curRow;
  curRow += 1;

  frameParts.push(moveTo(curRow, left) + paintRow(""));
  curRow += 1;

  let searchCursorPos: { row: number; col: number } | undefined;
  if (hasInputRow) {
    const shownQuery =
      modal.isInputMode && modal.maskInput
        ? "•".repeat([...modal.query].length)
        : modal.query;
    const placeholder = modal.isInputMode
      ? (modal.inputPlaceholder ?? "请输入...")
      : "Type to filter...";
    const searchText =
      shownQuery.length > 0 ? s.brightWhite(truncateByDisplayWidth(shownQuery, innerW - 3)) : s.muted(placeholder);
    frameParts.push(moveTo(curRow, left) + paintRow(`${params.themeText(">")} ${searchText}`));
    searchCursorPos = {
      row: curRow,
      col: left + 4 + Math.min(innerW - 3, displayWidth(shownQuery))
    };
    curRow += 1;
    frameParts.push(moveTo(curRow, left) + paintRow(""));
    curRow += 1;
  }

  if (modal.subtitle) {
    frameParts.push(moveTo(curRow, left) + paintRow(s.light(modal.subtitle)));
    curRow += 1;
  }

  let itemStartRow = curRow;
  let startIdx = 0;
  let lineStartIdx = 0;
  let visibleItems: readonly DialogOption[] = [];

  const styleModalLine = (line: string): string => {
    if (line.startsWith("+ ")) {
      return s.green(line);
    }
    if (line.startsWith("- ")) {
      return s.red(line);
    }
    if (line.startsWith("@@ ") && line.endsWith("@@")) {
      return s.cyan(line);
    }
    return s.light(line);
  };

  if (hasLines) {
    maxScroll = Math.max(0, displayLines.length - linesRows);
    lineStartIdx = Math.max(0, Math.min(modal.scrollOffset, maxScroll));
    const slice = displayLines.slice(lineStartIdx, lineStartIdx + linesRows);
    for (const line of slice) {
      frameParts.push(moveTo(curRow, left) + paintRow(styleModalLine(line)));
      curRow += 1;
    }
    if (hasItems) {
      frameParts.push(moveTo(curRow, left) + paintRow(""));
      curRow += 1;
    }
  }

  if (!hasLines && !hasItems) {
    maxScroll = 0;
    frameParts.push(moveTo(curRow, left) + paintRow(s.dim("No matching items")));
    curRow += 1;
  } else if (hasItems) {
    itemStartRow = curRow;
    if (hasLines) {
      const itemMaxScroll = Math.max(0, rawItems.length - itemsRows);
      startIdx = Math.max(
        0,
        Math.min(itemMaxScroll, modal.selectedIndex - Math.floor(itemsRows / 2))
      );
    } else {
      maxScroll = Math.max(0, rawItems.length - itemsRows);
      startIdx = Math.max(0, Math.min(modal.scrollOffset, maxScroll));
    }
    visibleItems = rawItems.slice(startIdx, startIdx + itemsRows);
    const maxItemLabelW = rawItems
      .filter((it) => !it.isHeader)
      .reduce((max, it) => Math.max(max, displayWidth(it.label)), 0);
    const maxCap = Math.min(26, Math.max(10, Math.floor(innerW * 0.34)));
    const labelColW = Math.min(maxCap, Math.max(6, maxItemLabelW + 2));

    for (let i = 0; i < visibleItems.length; i++) {
      const item = visibleItems[i]!;
      if (item.isHeader) {
        frameParts.push(
          moveTo(curRow, left) + paintRow(s.bold(params.themeText(item.label)), BG_MODAL_SURFACE, false)
        );
        curRow += 1;
        continue;
      }
      const absIdx = startIdx + i;
      const isSelected = absIdx === modal.selectedIndex;
      const rowBg = isSelected ? BG_MODAL_SELECTED : BG_MODAL_SURFACE;

      const selectDot = isSelected ? ` ${s.bold(params.themeText("•"))} ` : "   ";
      const labelPlain = truncateByDisplayWidth(item.label, labelColW);
      const labelPadded = padDisplayEnd(labelPlain, labelColW);
      const labelStyled = isSelected
        ? s.bold(params.themeText(labelPadded))
        : params.themeText(labelPadded);

      const badgePlain = item.badge ? truncateByDisplayWidth(item.badge, 24) : "";
      const badgeW = displayWidth(badgePlain);
      const badgeStyled = !badgePlain
        ? ""
        : badgePlain.startsWith("需 ")
          ? s.yellow(badgePlain)
          : badgePlain.startsWith("✓") || badgePlain === "就绪" || badgePlain === "最新"
            ? s.green(badgePlain)
            : s.cyan(badgePlain);

      const leftWidth = 3 + labelColW + 2;
      const rightReserve = badgeW > 0 ? badgeW + 2 : 0;
      const descMaxW = Math.max(0, innerW - leftWidth - rightReserve);
      const descPlain =
        descMaxW >= 4 && item.description
          ? truncateByDisplayWidth(item.description, descMaxW)
          : "";
      const descStyled = descPlain
        ? isSelected
          ? s.brightWhite(descPlain)
          : s.light(descPlain)
        : "";

      const gapW = Math.max(0, innerW - leftWidth - displayWidth(descPlain) - badgeW);
      const rowContent =
        badgeStyled.length > 0
          ? `${selectDot}${labelStyled}  ${descStyled}${" ".repeat(gapW)}${badgeStyled}`
          : `${selectDot}${labelStyled}  ${descStyled}`;

      frameParts.push(
        moveTo(curRow, left) + paintRow(rowContent, rowBg, isSelected)
      );
      curRow += 1;
    }
  }

  const actionHitboxes: ModalActionHitbox[] = [];
  if (hasFooterRow) {
    frameParts.push(moveTo(curRow, left) + paintRow(""));
    curRow += 1;

    if (modal.statusMessage) {
      frameParts.push(moveTo(curRow, left) + paintRow(modal.statusMessage));
      curRow += 1;
    } else if (modal.actions && modal.actions.length > 0) {
      let colCursor = left + 2;
      const parts: string[] = [];
      for (const act of modal.actions) {
        const btnText = act.label;
        const w = displayWidth(btnText);
        actionHitboxes.push({
          key: act.key,
          left: colCursor,
          right: colCursor + w - 1,
          row: curRow
        });
        parts.push(s.dim(btnText), "   ");
        colCursor += w + 3;
      }
      frameParts.push(moveTo(curRow, left) + paintRow(parts.join("")));
      curRow += 1;
    } else if (modal.footerHint || (hasLines && displayLines.length > linesRows)) {
      const rangeInfo =
        hasLines && displayLines.length > linesRows
          ? `${lineStartIdx + 1}-${Math.min(displayLines.length, lineStartIdx + linesRows)}/${displayLines.length}`
          : "";
      const hintText = [modal.footerHint ?? "", rangeInfo].filter(Boolean).join(" · ");
      if (hintText) {
        frameParts.push(moveTo(curRow, left) + paintRow(s.light(hintText)));
        curRow += 1;
      }
    }
  }

  frameParts.push(moveTo(curRow, left) + paintRow(""));
  curRow += 1;

  if (searchCursorPos) {
    frameParts.push(
      moveTo(searchCursorPos.row, searchCursorPos.col) + ANSI_SHOW_CURSOR
    );
  }

  return {
    hitbox: {
      left,
      top,
      width: modalW,
      height: curRow - top,
      backLeft,
      backRight,
      closeLeft,
      closeRight,
      closeRow,
      itemStartRow,
      startIdx,
      visibleItems,
      actions: actionHitboxes
    },
    maxScroll,
    bodyRows: maxBodyRows
  };
}

export interface PermissionPopupParams {
  style: AnsiStyle;
  themeBarCode: string;
  themeText: (text: string) => string;
  isBusy: boolean;
  permPopupOpen: boolean;
  hasModal: boolean;
  activePerm: PermissionPolicyMode;
  selectedIdx: number;
  cardTop: number;
  cardLeft: number;
  cardW: number;
  rows: number;
  cardHeight: number;
}

export function renderPermissionPopup(
  frameParts: string[],
  params: PermissionPopupParams
): PermPopupHitbox | undefined {
  if (params.isBusy || !params.permPopupOpen || params.hasModal) {
    return undefined;
  }

  const s = params.style;
  const boxW = Math.min(40, Math.max(32, params.cardW - 2));
  const innerW = boxW - 4;
  const left = Math.max(2, params.cardLeft + params.cardW - boxW);
  const spaceAbove = params.cardTop - 2;
  const compact = spaceAbove < 12;
  const rowsPerItem = compact ? 1 : 2;
  const boxH = 4 + PERMISSION_MENU_OPTIONS.length * rowsPerItem;
  const placeAbove = spaceAbove >= boxH || params.cardTop + params.cardHeight + boxH > params.rows;
  const top = placeAbove ? Math.max(2, params.cardTop - boxH) : params.cardTop + params.cardHeight;

  const paintRow = (
    rawInner: string,
    bgCode = BG_MODAL_SURFACE,
    selectedBar = false
  ): string =>
    paintSurfaceRow(rawInner, innerW, {
      colorEnabled: s.enabled,
      themeBarCode: params.themeBarCode,
      bgCode,
      selectedBar
    });

  let curRow = top;
  frameParts.push(moveTo(curRow, left) + paintRow(""));
  curRow += 1;

  const titleLeft = s.bold(params.themeText("权限策略"));
  const titleRight = s.muted("esc");
  const titleGap = Math.max(1, innerW - displayWidth(titleLeft) - displayWidth(titleRight));
  frameParts.push(
    moveTo(curRow, left) + paintRow(`${titleLeft}${" ".repeat(titleGap)}${titleRight}`)
  );
  curRow += 1;

  frameParts.push(moveTo(curRow, left) + paintRow(""));
  curRow += 1;

  const itemStartRow = curRow;

  for (let i = 0; i < PERMISSION_MENU_OPTIONS.length; i++) {
    const opt = PERMISSION_MENU_OPTIONS[i]!;
    const isSelected = i === params.selectedIdx;
    const isActive = opt.mode === params.activePerm;
    const rowBg = isSelected ? BG_MODAL_SELECTED : BG_MODAL_SURFACE;

    const labelRaw = `${opt.icon} ${opt.label}`;
    const labelStyled = isSelected
      ? s.bold(params.themeText(labelRaw))
      : params.themeText(labelRaw);
    const badgePart = opt.badge ? ` ${s.light(opt.badge)}` : "";
    const checkPart = isActive ? params.themeText("✓") : "";
    const leftText = ` ${labelStyled}${badgePart}`;

    if (compact) {
      const rightText = checkPart;
      const gap = Math.max(1, innerW - displayWidth(leftText) - displayWidth(rightText) - 1);
      frameParts.push(
        moveTo(curRow, left) +
          paintRow(`${leftText}${" ".repeat(gap)}${rightText} `, rowBg, isSelected)
      );
      curRow += 1;
    } else {
      const gap = Math.max(1, innerW - displayWidth(leftText) - displayWidth(checkPart) - 1);
      frameParts.push(
        moveTo(curRow, left) +
          paintRow(`${leftText}${" ".repeat(gap)}${checkPart} `, rowBg, isSelected)
      );
      curRow += 1;
      const descText = `   ${truncateByDisplayWidth(opt.description, Math.max(12, innerW - 4))}`;
      frameParts.push(
        moveTo(curRow, left) +
          paintRow(isSelected ? s.brightWhite(descText) : s.light(descText), rowBg, isSelected)
      );
      curRow += 1;
    }
  }

  frameParts.push(moveTo(curRow, left) + paintRow(""));
  curRow += 1;

  return {
    left,
    top,
    width: boxW,
    height: curRow - top,
    itemStartRow,
    rowsPerItem,
    options: PERMISSION_MENU_OPTIONS
  };
}

export interface SlashPopupParams {
  style: AnsiStyle;
  themeBarCode: string;
  themeText: (text: string) => string;
  isBusy: boolean;
  popupItems: readonly SlashCommandItem[];
  popupSelectedIdx: number;
  popupScrollOffset: number;
  cardTop: number;
  cardLeft: number;
  cardW: number;
  rows: number;
  cardHeight: number;
}

export function renderSlashPopup(
  frameParts: string[],
  params: SlashPopupParams
): PopupHitbox | undefined {
  if (params.isBusy || params.popupItems.length === 0) {
    return undefined;
  }

  const s = params.style;
  const spaceAbove = params.cardTop - 2;
  const maxAllowedAbove = Math.max(3, spaceAbove - 4);
  const maxVisible = Math.min(8, maxAllowedAbove, params.popupItems.length);
  const boxH = maxVisible + 4;
  const boxW = params.cardW;
  const innerW = boxW - 4;

  const placeAbove = spaceAbove >= boxH || params.cardTop + params.cardHeight + boxH > params.rows;
  const top = placeAbove ? Math.max(2, params.cardTop - boxH) : params.cardTop + params.cardHeight;

  const startIdx = Math.max(
    0,
    Math.min(params.popupScrollOffset, Math.max(0, params.popupItems.length - maxVisible))
  );
  const visibleItems = params.popupItems.slice(startIdx, startIdx + maxVisible);
  const cmdColW = Math.min(18, Math.max(12, Math.floor(innerW * 0.28)));

  const paintRow = (
    rawInner: string,
    bgCode = BG_MODAL_SURFACE,
    selectedBar = false
  ): string =>
    paintSurfaceRow(rawInner, innerW, {
      colorEnabled: s.enabled,
      themeBarCode: params.themeBarCode,
      bgCode,
      selectedBar
    });

  let curRow = top;
  frameParts.push(moveTo(curRow, params.cardLeft) + paintRow(""));
  curRow += 1;

  const titleLeft = s.bold(params.themeText("Commands"));
  const titleRight = s.muted(`${params.popupSelectedIdx + 1}/${params.popupItems.length} · esc`);
  const titleGap = Math.max(1, innerW - displayWidth(titleLeft) - displayWidth(titleRight));
  frameParts.push(
    moveTo(curRow, params.cardLeft) +
      paintRow(`${titleLeft}${" ".repeat(titleGap)}${titleRight}`)
  );
  curRow += 1;

  frameParts.push(moveTo(curRow, params.cardLeft) + paintRow(""));
  curRow += 1;

  const itemStartRow = curRow;
  for (let i = 0; i < visibleItems.length; i++) {
    const item = visibleItems[i]!;
    const absIdx = startIdx + i;
    const isSelected = absIdx === params.popupSelectedIdx;
    const rowBg = isSelected ? BG_MODAL_SELECTED : BG_MODAL_SURFACE;

    const labelRaw = truncateByDisplayWidth(item.name, cmdColW);
    const labelPadded = padDisplayEnd(labelRaw, cmdColW);
    const labelStyled = isSelected
      ? s.bold(params.themeText(labelPadded))
      : params.themeText(labelPadded);

    const descMaxW = Math.max(8, innerW - cmdColW - 2);
    const descTrunc = truncateByDisplayWidth(item.description, descMaxW);
    const descStyled = isSelected ? s.brightWhite(descTrunc) : s.light(descTrunc);

    frameParts.push(
      moveTo(curRow, params.cardLeft) +
        paintRow(`${labelStyled}  ${descStyled}`, rowBg, isSelected)
    );
    curRow += 1;
  }

  frameParts.push(moveTo(curRow, params.cardLeft) + paintRow(""));
  curRow += 1;

  return {
    left: params.cardLeft,
    top,
    width: boxW,
    height: curRow - top,
    itemStartRow,
    startIdx,
    visibleItems
  };
}
