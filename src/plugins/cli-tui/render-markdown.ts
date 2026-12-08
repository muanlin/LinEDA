/**
 * LinEDA Official Plugin (cli-tui) - 终端 Markdown 转 ANSI 渲染器
 *
 * 零外部依赖、流式安全的轻量级 Markdown 渲染：
 * 剥离刺眼的反引号/星号/井号等原始标记，转为终端可读的 ANSI 样式与结构化缩进。
 */

import { displayWidth, padDisplayEnd, wrapDisplayLines, type AnsiStyle } from "./ansi.ts";

function wrapWithCode(style: AnsiStyle, code: string, text: string): string {
  if (!style.enabled || text.length === 0) {
    return text;
  }
  const preserved = text.replaceAll("\x1b[0m", `\x1b[0m\x1b[${code}m`);
  return `\x1b[${code}m${preserved}\x1b[0m`;
}

/**
 * 渲染行内 Markdown（行内代码、加粗、斜体、删除线、链接）。
 * 采用单遍扫描，确保行内代码中的下划线/星号不被二次解析，且未闭合标记在流式输出期间安全降级为纯文本。
 */
export function renderInlineMarkdown(text: string, style: AnsiStyle): string {
  let out = "";
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;

    // 1. 行内代码: `code` 或 ``code``
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") {
        ticks += 1;
      }
      const fence = "`".repeat(ticks);
      const closeIdx = text.indexOf(fence, i + ticks);
      if (closeIdx !== -1 && closeIdx > i + ticks) {
        const inner = text.slice(i + ticks, closeIdx);
        out += style.cyan(inner);
        i = closeIdx + ticks;
        continue;
      }
      out += fence;
      i += ticks;
      continue;
    }

    // 2. 加粗: **text**
    if (ch === "*" && text[i + 1] === "*") {
      const closeIdx = text.indexOf("**", i + 2);
      if (closeIdx !== -1 && closeIdx > i + 2) {
        const inner = renderInlineMarkdown(text.slice(i + 2, closeIdx), style);
        out += wrapWithCode(style, "1", inner);
        i = closeIdx + 2;
        continue;
      }
    }

    // 3. 删除线: ~~text~~
    if (ch === "~" && text[i + 1] === "~") {
      const closeIdx = text.indexOf("~~", i + 2);
      if (closeIdx !== -1 && closeIdx > i + 2) {
        const inner = renderInlineMarkdown(text.slice(i + 2, closeIdx), style);
        out += style.dim(inner);
        i = closeIdx + 2;
        continue;
      }
    }

    // 4. 斜体: *text*（避免匹配乘号或未闭合星号）
    if (ch === "*" && text[i + 1] !== "*" && text[i + 1] !== " " && text[i + 1] !== undefined) {
      const closeIdx = text.indexOf("*", i + 1);
      if (closeIdx !== -1 && closeIdx > i + 1 && text[closeIdx - 1] !== " ") {
        const inner = renderInlineMarkdown(text.slice(i + 1, closeIdx), style);
        out += wrapWithCode(style, "3", inner);
        i = closeIdx + 1;
        continue;
      }
    }

    // 5. 链接: [label](url)
    if (ch === "[") {
      const linkMatch = text.slice(i).match(/^\[([^\]]+)\]\(([^)\s]+)\)/);
      if (linkMatch) {
        const label = renderInlineMarkdown(linkMatch[1]!, style);
        const url = linkMatch[2]!;
        const showUrl = /^https?:\/\//i.test(url) && url !== linkMatch[1];
        out += style.cyan(label) + (showUrl ? ` ${style.dim(`(${url})`)}` : "");
        i += linkMatch[0].length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function isTableRowLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && trimmed.length >= 2 && trimmed.slice(1).includes("|");
}

function isTableSeparatorLine(line: string): boolean {
  return /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line);
}

function parseTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function renderMarkdownTable(
  headerCells: string[],
  bodyRows: string[][],
  style: AnsiStyle,
  maxWidth: number
): string[] {
  const colCount = Math.max(
    headerCells.length,
    ...bodyRows.map((row) => row.length)
  );
  if (colCount === 0) {
    return [];
  }

  const styledHeader = Array.from({ length: colCount }, (_, idx) =>
    renderInlineMarkdown(headerCells[idx] ?? "", style)
  );
  const styledRows = bodyRows.map((row) =>
    Array.from({ length: colCount }, (_, idx) => renderInlineMarkdown(row[idx] ?? "", style))
  );

  const colWidths = Array.from({ length: colCount }, (_, c) => {
    let maxW = Math.max(2, displayWidth(styledHeader[c]!));
    for (const r of styledRows) {
      maxW = Math.max(maxW, displayWidth(r[c]!));
    }
    return maxW;
  });

  const sepOverhead = colCount * 3 + 1;
  const availableForCells = Math.max(colCount * 4, maxWidth - sepOverhead);
  let totalCellWidth = colWidths.reduce((a, b) => a + b, 0);
  while (totalCellWidth > availableForCells) {
    let widestIdx = 0;
    for (let c = 1; c < colCount; c++) {
      if (colWidths[c]! > colWidths[widestIdx]!) {
        widestIdx = c;
      }
    }
    if (colWidths[widestIdx]! <= 4) {
      break;
    }
    colWidths[widestIdx] = colWidths[widestIdx]! - 1;
    totalCellWidth -= 1;
  }

  const borderOuter = style.gray("│");
  const formatRow = (cells: string[], isHeader: boolean): string[] => {
    const wrappedPerCol = cells.map((cell, idx) =>
      wrapDisplayLines(cell, colWidths[idx]!)
    );
    const rowHeight = Math.max(1, ...wrappedPerCol.map((lines) => lines.length));
    const rowLines: string[] = [];
    for (let r = 0; r < rowHeight; r++) {
      const inner = wrappedPerCol
        .map((lines, idx) => {
          const w = colWidths[idx]!;
          const seg = lines[r] ?? "";
          const fitted = padDisplayEnd(seg, w);
          return isHeader ? wrapWithCode(style, "1;97", fitted) : fitted;
        })
        .join(` ${borderOuter} `);
      rowLines.push(`${borderOuter} ${inner} ${borderOuter}`);
    }
    return rowLines;
  };

  const makeRule = (left: string, mid: string, right: string): string =>
    style.gray(`${left}${colWidths.map((w) => "─".repeat(w + 2)).join(mid)}${right}`);

  const topLine = makeRule("┌", "┬", "┐");
  const midLine = makeRule("├", "┼", "┤");
  const botLine = makeRule("└", "┴", "┘");
  const out: string[] = [topLine, ...formatRow(styledHeader, true)];
  if (styledRows.length > 0) {
    out.push(midLine);
    for (let r = 0; r < styledRows.length; r++) {
      out.push(...formatRow(styledRows[r]!, false));
      if (r < styledRows.length - 1) {
        out.push(midLine);
      }
    }
  }
  out.push(botLine);
  return out;
}

/**
 * 将完整 Markdown 文本按终端最大显示宽度渲染为 ANSI 行数组。
 */
export function renderMarkdownLines(
  markdown: string,
  style: AnsiStyle,
  maxWidth: number
): string[] {
  const width = Math.max(12, maxWidth);
  const rawLines = markdown.replace(/\r\n/g, "\n").split("\n");
  const result: string[] = [];
  let inCodeBlock = false;
  let lastBlockKind: "none" | "heading" | "table" | "code" | "quote" | "list" | "hr" | "paragraph" =
    "none";
  const ensureBlankBefore = (): void => {
    if (result.length > 0 && result.at(-1) !== "") {
      result.push("");
    }
  };

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!;
    const fenceMatch = rawLine.match(/^\s*```(.*)$/);
    if (fenceMatch) {
      if (!inCodeBlock) {
        ensureBlankBefore();
        inCodeBlock = true;
        const lang = fenceMatch[1]!.trim();
        result.push(`${style.gray("┌─")}${lang ? ` ${style.dim(lang)}` : ""}`);
      } else {
        inCodeBlock = false;
        result.push(style.gray("└─"));
        lastBlockKind = "code";
      }
      continue;
    }

    if (inCodeBlock) {
      if (rawLine === "") {
        result.push(style.gray("│"));
      } else {
        for (const seg of wrapDisplayLines(rawLine, Math.max(10, width - 2))) {
          result.push(`${style.gray("│")} ${style.light(seg)}`);
        }
      }
      continue;
    }

    if (rawLine.trim() === "") {
      if (result.at(-1) !== "") {
        result.push("");
      }
      lastBlockKind = "none";
      continue;
    }

    // Markdown 表格: | col1 | col2 | + |---|---|
    if (
      i + 1 < rawLines.length &&
      isTableRowLine(rawLine) &&
      isTableSeparatorLine(rawLines[i + 1]!)
    ) {
      ensureBlankBefore();
      const headerCells = parseTableCells(rawLine);
      const bodyRows: string[][] = [];
      let j = i + 2;
      while (j < rawLines.length && isTableRowLine(rawLines[j]!)) {
        bodyRows.push(parseTableCells(rawLines[j]!));
        j += 1;
      }
      result.push(...renderMarkdownTable(headerCells, bodyRows, style, width));
      lastBlockKind = "table";
      i = j - 1;
      continue;
    }

    // 水平分隔线
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(rawLine)) {
      ensureBlankBefore();
      result.push(style.gray("─".repeat(Math.min(36, Math.max(12, width - 2)))));
      lastBlockKind = "hr";
      continue;
    }

    // 标题: # / ## / ### ...
    const headingMatch = rawLine.match(/^\s*(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      ensureBlankBefore();
      const level = headingMatch[1]!.length;
      const inline = renderInlineMarkdown(headingMatch[2]!.trim(), style);
      const colorCode = level === 1 ? "1;38;5;141" : level <= 3 ? "1;38;5;209" : "1;97";
      for (const seg of wrapDisplayLines(inline, width)) {
        result.push(wrapWithCode(style, colorCode, seg));
      }
      result.push("");
      lastBlockKind = "heading";
      continue;
    }

    // 引用块: > text
    const quoteMatch = rawLine.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      if (lastBlockKind !== "quote") {
        ensureBlankBefore();
      }
      const content = quoteMatch[1]!.trim();
      if (content === "") {
        result.push(style.gray("│"));
      } else {
        const inline = renderInlineMarkdown(content, style);
        for (const seg of wrapDisplayLines(inline, Math.max(10, width - 2))) {
          result.push(`${style.gray("│")} ${style.muted(seg)}`);
        }
      }
      lastBlockKind = "quote";
      continue;
    }

    // 无序列表: - item / * item / + item
    const ulMatch = rawLine.match(/^(\s*)[-*+]\s+(.*)$/);
    if (ulMatch) {
      if (lastBlockKind !== "list" && lastBlockKind !== "heading" && lastBlockKind !== "none") {
        ensureBlankBefore();
      }
      const level = Math.min(3, Math.floor(ulMatch[1]!.length / 2));
      const indent = "  ".repeat(level);
      const bullet = level > 0 ? style.cyan("◦") : style.accent("•");
      const prefix = `${indent}${bullet} `;
      const contIndent = " ".repeat(indent.length + 2);
      const inline = renderInlineMarkdown(ulMatch[2]!, style);
      const wrapped = wrapDisplayLines(inline, Math.max(10, width - indent.length - 2));
      for (let idx = 0; idx < wrapped.length; idx++) {
        result.push((idx === 0 ? prefix : contIndent) + wrapped[idx]!);
      }
      lastBlockKind = "list";
      continue;
    }

    // 有序列表: 1. item
    const olMatch = rawLine.match(/^(\s*)(\d+)\.\s+(.*)$/);
    if (olMatch) {
      if (lastBlockKind !== "list" && lastBlockKind !== "heading" && lastBlockKind !== "none") {
        ensureBlankBefore();
      }
      const level = Math.min(3, Math.floor(olMatch[1]!.length / 2));
      const indent = "  ".repeat(level);
      const numLabel = `${olMatch[2]!}.`;
      const prefix = `${indent}${style.cyan(numLabel)} `;
      const contIndent = " ".repeat(indent.length + numLabel.length + 1);
      const inline = renderInlineMarkdown(olMatch[3]!, style);
      const wrapped = wrapDisplayLines(
        inline,
        Math.max(10, width - indent.length - numLabel.length - 1)
      );
      for (let idx = 0; idx < wrapped.length; idx++) {
        result.push((idx === 0 ? prefix : contIndent) + wrapped[idx]!);
      }
      lastBlockKind = "list";
      continue;
    }

    // 普通段落
    if (
      lastBlockKind === "quote" ||
      lastBlockKind === "table" ||
      lastBlockKind === "code" ||
      lastBlockKind === "list" ||
      lastBlockKind === "hr"
    ) {
      ensureBlankBefore();
    }
    const inline = renderInlineMarkdown(rawLine, style);
    for (const seg of wrapDisplayLines(inline, width)) {
      result.push(seg);
    }
    lastBlockKind = "paragraph";
  }

  while (result.length > 0 && result.at(-1) === "") {
    result.pop();
  }
  return result;
}
