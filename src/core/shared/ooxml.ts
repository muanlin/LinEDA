/**
 * LinEDA - 零外部依赖纯 TypeScript OOXML 引擎 (.docx / .xlsx / .pptx)
 *
 * 职责：
 * 1. 读取：将 `.docx`、`.xlsx`、`.pptx` 直接解包解析为结构化 Markdown / 表格文本；
 * 2. 生成：将 Markdown 直接编译为规范样式 `.docx`，将结构化工作表（含原生 Excel 公式）编译为 `.xlsx`；
 * 3. 全程纯内存 + Node 24 原生 `node:zlib`，跨平台毫秒级执行，零弹窗零第三方依赖。
 */

import { createZipBuffer, readZipBuffer } from "./zip-archive.ts";

export interface XlsxSheetInput {
  name: string;
  headers?: readonly string[] | undefined;
  rows: readonly (readonly (string | number | boolean | null | undefined)[])[];
}

export interface GenerateDocxOptions {
  title?: string | undefined;
  markdown: string;
}

export interface GenerateXlsxOptions {
  sheets: readonly XlsxSheetInput[];
}

export type OfficeDocumentKind = "docx" | "xlsx" | "pptx";

export function escapeXml(raw: string): string {
  // 清除 XML 1.0 非法控制字符，防止 Word/Excel 打开报错
  const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
  return cleaned
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function unescapeXml(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const code = entity.startsWith("#x")
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : "";
      }
    }
  });
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function formatMarkdownTable(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) {
    return "";
  }
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  const normalizeRow = (row: readonly string[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < colCount; i += 1) {
      out.push(escapeMarkdownCell(row[i] ?? ""));
    }
    return out;
  };
  const header = normalizeRow(rows[0]!);
  const sep = Array.from({ length: colCount }, () => "---");
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`
  ];
  for (let i = 1; i < rows.length; i += 1) {
    lines.push(`| ${normalizeRow(rows[i]!).join(" | ")} |`);
  }
  return lines.join("\n");
}

function extractWordParagraphText(paragraphXml: string): string {
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:(?:br|cr)(?:\s[^>]*)?\/>/g;
  let out = "";
  for (const m of paragraphXml.matchAll(tokenRe)) {
    if (m[1] !== undefined) {
      out += unescapeXml(m[1]);
    } else if (m[0].startsWith("<w:tab")) {
      out += "\t";
    } else {
      out += "\n";
    }
  }
  return out;
}

function detectWordHeadingLevel(paragraphXml: string): number | undefined {
  const styleMatch = /<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']/.exec(paragraphXml);
  if (!styleMatch) {
    return undefined;
  }
  const val = styleMatch[1]!.trim();
  const headingMatch = /^(?:Heading|标题|Title)\s*([1-6])?$/i.exec(val);
  if (!headingMatch) {
    const numOnly = /^([1-6])$/.exec(val);
    return numOnly ? Number(numOnly[1]) : undefined;
  }
  if (/^Title$/i.test(val)) {
    return 1;
  }
  return headingMatch[1] ? Number(headingMatch[1]) : 1;
}

function extractWordTableRows(tableXml: string): string[][] {
  const rows: string[][] = [];
  for (const trMatch of tableXml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
    const trBody = trMatch[1] ?? "";
    const cells: string[] = [];
    for (const tcMatch of trBody.matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
      const tcBody = tcMatch[1] ?? "";
      const paras: string[] = [];
      for (const pMatch of tcBody.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
        const text = extractWordParagraphText(pMatch[0]).trim();
        if (text) {
          paras.push(text);
        }
      }
      cells.push(paras.join(" "));
    }
    if (cells.length > 0) {
      rows.push(cells);
    }
  }
  return rows;
}

/**
 * 解析 `.docx` Buffer 为可读的结构化 Markdown（含标题层级、列表、段落与表格）。
 */
export function extractDocxMarkdown(buf: Buffer): string {
  const zip = readZipBuffer(buf);
  const docXml = zip.get("word/document.xml")?.toString("utf8");
  if (!docXml) {
    throw new Error("无效的 .docx 文件：缺少 word/document.xml");
  }

  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(docXml);
  const body = bodyMatch ? bodyMatch[1]! : docXml;

  // 逐块扫描顶层 <w:tbl> 与 <w:p>（避免重复解析表格内部段落）
  const blocks: string[] = [];
  const blockRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  for (const m of body.matchAll(blockRe)) {
    const chunk = m[0];
    if (chunk.startsWith("<w:tbl")) {
      const rows = extractWordTableRows(chunk);
      const mdTable = formatMarkdownTable(rows);
      if (mdTable) {
        blocks.push(mdTable);
      }
      continue;
    }

    const text = extractWordParagraphText(chunk).trim();
    if (!text) {
      continue;
    }
    const headingLevel = detectWordHeadingLevel(chunk);
    if (headingLevel !== undefined) {
      blocks.push(`${"#".repeat(Math.min(6, Math.max(1, headingLevel)))} ${text}`);
    } else if (/<w:numPr\b/.test(chunk)) {
      blocks.push(`- ${text}`);
    } else {
      blocks.push(text);
    }
  }

  return blocks.join("\n\n").trim();
}

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    idx = idx * 26 + (upper.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function indexToColumnLetters(index: number): string {
  let n = index + 1;
  let result = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) {
    return [];
  }
  const strings: string[] = [];
  for (const siMatch of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const siBody = siMatch[1] ?? "";
    let text = "";
    for (const tMatch of siBody.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
      text += unescapeXml(tMatch[1] ?? "");
    }
    strings.push(text);
  }
  return strings;
}

function parseWorkbookSheets(
  workbookXml: string,
  relsXml: string | undefined
): Array<{ name: string; target: string }> {
  const relMap = new Map<string, string>();
  if (relsXml) {
    for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
      const tag = m[0];
      const id = /\bId=["']([^"']+)["']/.exec(tag)?.[1];
      const target = /\bTarget=["']([^"']+)["']/.exec(tag)?.[1];
      if (id && target) {
        const clean = target.replace(/^\/+/, "");
        relMap.set(id, clean.startsWith("xl/") ? clean : `xl/${clean}`);
      }
    }
  }

  const sheets: Array<{ name: string; target: string }> = [];
  let fallbackIdx = 1;
  for (const m of workbookXml.matchAll(/<sheet\b[^>]*>/g)) {
    const tag = m[0];
    const name = unescapeXml(/\bname=["']([^"']+)["']/.exec(tag)?.[1] ?? `Sheet${fallbackIdx}`);
    const relId = /\br:id=["']([^"']+)["']/.exec(tag)?.[1];
    const target = (relId ? relMap.get(relId) : undefined) ?? `xl/worksheets/sheet${fallbackIdx}.xml`;
    sheets.push({ name, target });
    fallbackIdx += 1;
  }
  return sheets;
}

/**
 * 解析 `.xlsx` Buffer 为多工作表 Markdown 表格文本（保留数值、共享字符串与公式）。
 */
export function extractXlsxMarkdown(
  buf: Buffer,
  options?: { maxRowsPerSheet?: number | undefined }
): string {
  const zip = readZipBuffer(buf);
  const workbookXml = zip.get("xl/workbook.xml")?.toString("utf8");
  if (!workbookXml) {
    throw new Error("无效的 .xlsx 文件：缺少 xl/workbook.xml");
  }
  const relsXml = zip.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  const sharedStrings = parseSharedStrings(zip.get("xl/sharedStrings.xml")?.toString("utf8"));
  const sheets = parseWorkbookSheets(workbookXml, relsXml);
  const maxRows = options?.maxRowsPerSheet ?? 500;

  const sections: string[] = [];
  for (const sheet of sheets) {
    const sheetXml = zip.get(sheet.target)?.toString("utf8");
    if (!sheetXml) {
      continue;
    }
    const rows: string[][] = [];
    let truncated = false;
    for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (rows.length >= maxRows) {
        truncated = true;
        break;
      }
      const rowBody = rowMatch[1] ?? "";
      const rowCells: string[] = [];
      let nextCol = 0;

      for (const cellMatch of rowBody.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cellMatch[1] ?? "";
        const cellBody = cellMatch[2] ?? "";
        const ref = /\br=["']([A-Za-z]+)\d+["']/.exec(attrs)?.[1];
        const colIdx = ref ? columnLettersToIndex(ref) : nextCol;
        nextCol = colIdx + 1;

        while (rowCells.length <= colIdx) {
          rowCells.push("");
        }

        const cellType = /\bt=["']([^"']+)["']/.exec(attrs)?.[1] ?? "";
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cellBody);
        const fMatch = /<f\b[^>]*>([\s\S]*?)<\/f>/.exec(cellBody);
        const rawVal = vMatch ? unescapeXml(vMatch[1] ?? "") : "";
        const formula = fMatch ? unescapeXml(fMatch[1] ?? "") : "";

        let display = "";
        if (cellType === "s") {
          const idx = Number(rawVal);
          display = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx]! : rawVal;
        } else if (cellType === "inlineStr") {
          let inlineText = "";
          for (const tMatch of cellBody.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
            inlineText += unescapeXml(tMatch[1] ?? "");
          }
          display = inlineText;
        } else if (cellType === "b") {
          display = rawVal === "1" ? "TRUE" : "FALSE";
        } else if (rawVal !== "") {
          display = formula ? `${rawVal} (=${formula})` : rawVal;
        } else if (formula) {
          display = `=${formula}`;
        }

        rowCells[colIdx] = display;
      }

      if (rowCells.some((c) => c.trim() !== "")) {
        rows.push(rowCells);
      }
    }

    const tableMd = rows.length > 0 ? formatMarkdownTable(rows) : "(空工作表)";
    const note = truncated ? `\n\n> [工作表 '${sheet.name}' 仅展示前 ${maxRows} 行]` : "";
    sections.push(`## Sheet: ${sheet.name}\n\n${tableMd}${note}`);
  }

  return sections.join("\n\n").trim();
}

/**
 * 解析 `.pptx` Buffer 为按页排列的 Markdown 文本。
 */
export function extractPptxMarkdown(buf: Buffer): string {
  const zip = readZipBuffer(buf);
  const slideEntries: Array<{ num: number; xml: string }> = [];
  for (const [name, content] of zip.entries()) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
    if (m) {
      slideEntries.push({ num: Number(m[1]), xml: content.toString("utf8") });
    }
  }
  slideEntries.sort((a, b) => a.num - b.num);
  if (slideEntries.length === 0) {
    throw new Error("无效的 .pptx 文件：未找到 ppt/slides/slide*.xml");
  }

  const sections: string[] = [];
  for (const slide of slideEntries) {
    const paras: string[] = [];
    for (const pMatch of slide.xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
      let line = "";
      for (const tMatch of pMatch[1]!.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)) {
        line += unescapeXml(tMatch[1] ?? "");
      }
      const trimmed = line.trim();
      if (trimmed) {
        paras.push(trimmed);
      }
    }
    sections.push(`## Slide ${slide.num}\n\n${paras.length > 0 ? paras.join("\n\n") : "(无文本)"}`);
  }
  return sections.join("\n\n").trim();
}

export function detectOfficeDocumentKind(filename: string): OfficeDocumentKind | undefined {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".docx")) return "docx";
  if (lower.endsWith(".xlsx")) return "xlsx";
  if (lower.endsWith(".pptx")) return "pptx";
  return undefined;
}

export function extractOfficeDocumentMarkdown(
  filename: string,
  buf: Buffer
): { kind: OfficeDocumentKind; markdown: string } | undefined {
  const kind = detectOfficeDocumentKind(filename);
  if (!kind) {
    return undefined;
  }
  if (kind === "docx") {
    return { kind, markdown: extractDocxMarkdown(buf) };
  }
  if (kind === "xlsx") {
    return { kind, markdown: extractXlsxMarkdown(buf) };
  }
  return { kind, markdown: extractPptxMarkdown(buf) };
}

// ---------------------------------------------------------------------------
// Markdown -> .docx 生成器
// ---------------------------------------------------------------------------

interface InlineRun {
  text: string;
  bold?: boolean | undefined;
  italic?: boolean | undefined;
  code?: boolean | undefined;
}

function parseInlineRuns(raw: string): InlineRun[] {
  const runs: InlineRun[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/g;
  let lastIdx = 0;

  for (const m of raw.matchAll(pattern)) {
    const idx = m.index ?? 0;
    if (idx > lastIdx) {
      runs.push({ text: raw.slice(lastIdx, idx) });
    }
    const token = m[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      runs.push({ text: token.slice(2, -2), bold: true });
    } else if (token.startsWith("`") && token.endsWith("`")) {
      runs.push({ text: token.slice(1, -1), code: true });
    } else if (token.startsWith("*") && token.endsWith("*")) {
      runs.push({ text: token.slice(1, -1), italic: true });
    }
    lastIdx = idx + token.length;
  }

  if (lastIdx < raw.length) {
    runs.push({ text: raw.slice(lastIdx) });
  }
  return runs.length > 0 ? runs : [{ text: raw }];
}

function renderWordRuns(runs: readonly InlineRun[], forceBold = false): string {
  return runs
    .map((run) => {
      const props: string[] = [];
      if (forceBold || run.bold) {
        props.push("<w:b/>");
      }
      if (run.italic) {
        props.push("<w:i/>");
      }
      if (run.code) {
        props.push(
          '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei"/>',
          '<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>'
        );
      }
      const rPr = props.length > 0 ? `<w:rPr>${props.join("")}</w:rPr>` : "";
      return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(run.text)}</w:t></w:r>`;
    })
    .join("");
}

function renderWordParagraph(
  text: string,
  options?: { style?: string | undefined; forceBold?: boolean | undefined; codeBlock?: boolean | undefined; quote?: boolean | undefined }
): string {
  const pPrParts: string[] = [];
  if (options?.style) {
    pPrParts.push(`<w:pStyle w:val="${escapeXml(options.style)}"/>`);
  }
  if (options?.codeBlock) {
    pPrParts.push(
      '<w:shd w:val="clear" w:color="auto" w:fill="F4F6F8"/>',
      '<w:spacing w:before="40" w:after="40" w:line="260" w:lineRule="auto"/>',
      '<w:ind w:left="240" w:right="240"/>'
    );
  } else if (options?.quote) {
    pPrParts.push(
      '<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="3B82F6"/></w:pBdr>',
      '<w:ind w:left="320"/>',
      '<w:spacing w:before="80" w:after="80"/>'
    );
  }
  const pPr = pPrParts.length > 0 ? `<w:pPr>${pPrParts.join("")}</w:pPr>` : "";

  if (options?.codeBlock) {
    const lines = text.split("\n");
    const runs = lines
      .map((line, idx) => {
        const br = idx > 0 ? "<w:br/>" : "";
        return `${br}<w:t xml:space="preserve">${escapeXml(line)}</w:t>`;
      })
      .join("");
    return (
      `<w:p>${pPr}<w:r><w:rPr>` +
      '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei"/>' +
      '<w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr>' +
      `${runs}</w:r></w:p>`
    );
  }

  return `<w:p>${pPr}${renderWordRuns(parseInlineRuns(text), Boolean(options?.forceBold))}</w:p>`;
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) {
    return false;
  }
  const cells = splitMarkdownTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));
}

function splitMarkdownTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (s[i] === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

function renderWordTable(rows: readonly (readonly string[])[]): string {
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  const tblPr =
    '<w:tblPr>' +
    '<w:tblW w:w="0" w:type="auto"/>' +
    '<w:tblBorders>' +
    '<w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '</w:tblBorders>' +
    '<w:tblCellMar>' +
    '<w:top w:w="80" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/>' +
    '<w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/>' +
    '</w:tblCellMar>' +
    '</w:tblPr>';

  const trXml = rows
    .map((row, rowIdx) => {
      const isHeader = rowIdx === 0;
      const cellsXml: string[] = [];
      for (let c = 0; c < colCount; c += 1) {
        const val = row[c] ?? "";
        const shd = isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="EEF2F7"/>' : "";
        const p = renderWordParagraph(val, { forceBold: isHeader });
        cellsXml.push(`<w:tc><w:tcPr>${shd}</w:tcPr>${p}</w:tc>`);
      }
      const trPr = isHeader ? "<w:trPr><w:tblHeader/></w:trPr>" : "";
      return `<w:tr>${trPr}${cellsXml.join("")}</w:tr>`;
    })
    .join("");

  return `<w:tbl>${tblPr}${trXml}</w:tbl>`;
}

/**
 * 将 Markdown 编译为兼容 Word / WPS / LibreOffice 的标准 `.docx` Buffer。
 */
export function generateDocxBuffer(options: GenerateDocxOptions): Buffer {
  const lines = options.markdown.replace(/\r\n/g, "\n").split("\n");
  const bodyNodes: string[] = [];

  if (options.title && options.title.trim() !== "") {
    const firstNonEmpty = lines.find((l) => l.trim() !== "")?.trim() ?? "";
    if (!firstNonEmpty.startsWith("# ")) {
      bodyNodes.push(renderWordParagraph(options.title.trim(), { style: "Heading1" }));
    }
  }

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (trimmed === "") {
      i += 1;
      continue;
    }

    // 围栏代码块
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      bodyNodes.push(renderWordParagraph(codeLines.join("\n"), { codeBlock: true }));
      continue;
    }

    // 标题 H1 - H4
    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const lvl = Math.min(4, heading[1]!.length);
      bodyNodes.push(renderWordParagraph(heading[2]!.trim(), { style: `Heading${lvl}` }));
      i += 1;
      continue;
    }

    // 分割线
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      bodyNodes.push(
        '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="CBD5E1"/></w:pBdr></w:pPr></w:p>'
      );
      i += 1;
      continue;
    }

    // Markdown 表格
    if (trimmed.includes("|") && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]!)) {
      const tableRows: string[][] = [splitMarkdownTableRow(trimmed)];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i]!.trim();
        if (!rowLine || !rowLine.includes("|")) {
          break;
        }
        tableRows.push(splitMarkdownTableRow(rowLine));
        i += 1;
      }
      bodyNodes.push(renderWordTable(tableRows));
      continue;
    }

    // 引用块
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      bodyNodes.push(renderWordParagraph(quoteLines.join(" "), { quote: true }));
      continue;
    }

    // 无序 / 有序列表
    const bullet = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (bullet) {
      bodyNodes.push(renderWordParagraph(`•  ${bullet[1]!.trim()}`));
      i += 1;
      continue;
    }
    const ordered = /^(\d+\.)\s+(.+)$/.exec(trimmed);
    if (ordered) {
      bodyNodes.push(renderWordParagraph(`${ordered[1]!} ${ordered[2]!.trim()}`));
      i += 1;
      continue;
    }

    // 普通段落（合并连续非特殊行）
    const paraLines: string[] = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!.trim();
      if (
        next === "" ||
        next.startsWith("#") ||
        next.startsWith("```") ||
        next.startsWith(">") ||
        /^[-*+]\s+/.test(next) ||
        /^\d+\.\s+/.test(next) ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(next) ||
        (next.includes("|") && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]!))
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    bodyNodes.push(renderWordParagraph(paraLines.join(" ")));
  }

  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${bodyNodes.join("")}` +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>' +
    "</w:sectPr></w:body></w:document>";

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docDefaults><w:rPrDefault><w:rPr>' +
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/>' +
    '<w:sz w:val="21"/><w:szCs w:val="21"/><w:color w:val="1E293B"/>' +
    "</w:rPr></w:rPrDefault>" +
    '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault>' +
    "</w:docDefaults>" +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/>' +
    '<w:pPr><w:spacing w:before="240" w:after="140"/></w:pPr>' +
    '<w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/><w:color w:val="0F172A"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/>' +
    '<w:pPr><w:spacing w:before="200" w:after="100"/></w:pPr>' +
    '<w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/><w:color w:val="1E293B"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/>' +
    '<w:pPr><w:spacing w:before="160" w:after="80"/></w:pPr>' +
    '<w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/><w:color w:val="334155"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/>' +
    '<w:pPr><w:spacing w:before="120" w:after="60"/></w:pPr>' +
    '<w:rPr><w:b/><w:sz w:val="22"/><w:szCs w:val="22"/><w:color w:val="475569"/></w:rPr></w:style>' +
    "</w:styles>";

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    "</Types>";

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    "</Relationships>";

  const docRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    "</Relationships>";

  return createZipBuffer([
    { name: "[Content_Types].xml", data: contentTypesXml },
    { name: "_rels/.rels", data: rootRelsXml },
    { name: "word/_rels/document.xml.rels", data: docRelsXml },
    { name: "word/styles.xml", data: stylesXml },
    { name: "word/document.xml", data: documentXml }
  ]);
}

// ---------------------------------------------------------------------------
// Sheets / Markdown Tables -> .xlsx 生成器
// ---------------------------------------------------------------------------

function sanitizeExcelSheetName(raw: string, fallbackIdx: number, used: Set<string>): string {
  const cleaned = raw.replace(/[\\/*?:[\]]/g, "_").trim().slice(0, 31) || `Sheet${fallbackIdx}`;
  let candidate = cleaned;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    const tag = `_${suffix}`;
    candidate = `${cleaned.slice(0, 31 - tag.length)}${tag}`;
    suffix += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function estimateDisplayChars(text: string): number {
  let w = 0;
  for (const ch of text) {
    w += ch.charCodeAt(0) > 0xff ? 2 : 1;
  }
  return w;
}

/**
 * 从 Markdown 文本中提取一个或多个表格为 `XlsxSheetInput[]`，便于直接导出 `.xlsx`。
 */
export function parseMarkdownTablesToSheets(
  markdown: string,
  defaultSheetName = "Sheet1"
): XlsxSheetInput[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const sheets: XlsxSheetInput[] = [];
  let currentHeading = defaultSheetName;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    const h = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (h) {
      currentHeading = h[1]!.replace(/^Sheet:\s*/i, "").trim() || defaultSheetName;
      continue;
    }
    if (trimmed.includes("|") && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]!)) {
      const headers = splitMarkdownTableRow(trimmed);
      const rows: (string | number)[][] = [];
      i += 2;
      while (i < lines.length) {
        const r = lines[i]!.trim();
        if (!r || !r.includes("|")) {
          i -= 1;
          break;
        }
        const cells = splitMarkdownTableRow(r).map((cell) => {
          if (/^-?\d+(?:\.\d+)?$/.test(cell)) {
            const num = Number(cell);
            if (Number.isFinite(num)) return num;
          }
          return cell;
        });
        rows.push(cells);
        i += 1;
      }
      sheets.push({
        name: currentHeading || `Sheet${sheets.length + 1}`,
        headers,
        rows
      });
    }
  }

  return sheets;
}

/**
 * 将结构化工作表编译为标准 `.xlsx` Buffer（支持多 Sheet、数字/文本类型与原生 Excel 公式 `=...`）。
 */
export function generateXlsxBuffer(options: GenerateXlsxOptions): Buffer {
  if (options.sheets.length === 0) {
    throw new Error("生成 .xlsx 至少需要 1 个工作表 (sheets)");
  }

  const sharedStrings: string[] = [];
  const sharedStringIndex = new Map<string, number>();
  const internString = (s: string): number => {
    const existing = sharedStringIndex.get(s);
    if (existing !== undefined) {
      return existing;
    }
    const idx = sharedStrings.length;
    sharedStrings.push(s);
    sharedStringIndex.set(s, idx);
    return idx;
  };

  const usedNames = new Set<string>();
  const zipEntries: Array<{ name: string; data: string }> = [];
  const sheetXmlMeta: Array<{ idx: number; name: string }> = [];

  for (let sIdx = 0; sIdx < options.sheets.length; sIdx += 1) {
    const sheet = options.sheets[sIdx]!;
    const sheetNumber = sIdx + 1;
    const safeName = sanitizeExcelSheetName(sheet.name, sheetNumber, usedNames);
    sheetXmlMeta.push({ idx: sheetNumber, name: safeName });

    const allRows: Array<{
      isHeader: boolean;
      cells: readonly (string | number | boolean | null | undefined)[];
    }> = [];
    if (sheet.headers && sheet.headers.length > 0) {
      allRows.push({ isHeader: true, cells: sheet.headers });
    }
    for (const r of sheet.rows) {
      allRows.push({ isHeader: false, cells: r });
    }

    const colWidths: number[] = [];
    const rowXmlParts: string[] = [];

    for (let rIdx = 0; rIdx < allRows.length; rIdx += 1) {
      const rowNum = rIdx + 1;
      const { isHeader, cells } = allRows[rIdx]!;
      const styleId = isHeader ? 1 : 2;
      const cellXmlParts: string[] = [];

      for (let cIdx = 0; cIdx < cells.length; cIdx += 1) {
        const val = cells[cIdx];
        if (val === null || val === undefined) {
          continue;
        }
        const ref = `${indexToColumnLetters(cIdx)}${rowNum}`;
        const strVal = String(val);
        colWidths[cIdx] = Math.max(colWidths[cIdx] ?? 10, Math.min(50, estimateDisplayChars(strVal) + 4));

        if (typeof val === "number" && Number.isFinite(val)) {
          cellXmlParts.push(`<c r="${ref}" s="${styleId}"><v>${val}</v></c>`);
        } else if (typeof val === "boolean") {
          cellXmlParts.push(`<c r="${ref}" t="b" s="${styleId}"><v>${val ? 1 : 0}</v></c>`);
        } else if (typeof val === "string" && val.startsWith("=") && val.length > 1) {
          // 原生 Excel 公式节点（去掉前导 '='）
          cellXmlParts.push(`<c r="${ref}" s="${styleId}"><f>${escapeXml(val.slice(1))}</f></c>`);
        } else {
          const sstIdx = internString(strVal);
          cellXmlParts.push(`<c r="${ref}" t="s" s="${styleId}"><v>${sstIdx}</v></c>`);
        }
      }

      rowXmlParts.push(`<row r="${rowNum}">${cellXmlParts.join("")}</row>`);
    }

    const colsXml =
      colWidths.length > 0
        ? `<cols>${colWidths
            .map(
              (w, i) =>
                `<col min="${i + 1}" max="${i + 1}" width="${Math.max(10, w)}" customWidth="1"/>`
            )
            .join("")}</cols>`
        : "";

    const sheetXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      `${colsXml}<sheetData>${rowXmlParts.join("")}</sheetData></worksheet>`;

    zipEntries.push({ name: `xl/worksheets/sheet${sheetNumber}.xml`, data: sheetXml });
  }

  const sharedStringsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
    sharedStrings.map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join("") +
    "</sst>";

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Microsoft YaHei"/></font>' +
    '<font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Microsoft YaHei"/></font>' +
    "</fonts>" +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF5"/><bgColor indexed="64"/></patternFill></fill>' +
    "</fills>" +
    '<borders count="2">' +
    "<border><left/><right/><top/><bottom/><diagonal/></border>" +
    '<border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right>' +
    '<top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>' +
    "</borders>" +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="3">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>' +
    "</cellXfs>" +
    "</styleSheet>";

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
    sheetXmlMeta
      .map((s) => `<sheet name="${escapeXml(s.name)}" sheetId="${s.idx}" r:id="rId${s.idx}"/>`)
      .join("") +
    "</sheets></workbook>";

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheetXmlMeta
      .map(
        (s) =>
          `<Relationship Id="rId${s.idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${s.idx}.xml"/>`
      )
      .join("") +
    `<Relationship Id="rId${sheetXmlMeta.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${sheetXmlMeta.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    "</Relationships>";

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    sheetXmlMeta
      .map(
        (s) =>
          `<Override PartName="/xl/worksheets/sheet${s.idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      )
      .join("") +
    "</Types>";

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    "</Relationships>";

  return createZipBuffer([
    { name: "[Content_Types].xml", data: contentTypesXml },
    { name: "_rels/.rels", data: rootRelsXml },
    { name: "xl/_rels/workbook.xml.rels", data: workbookRelsXml },
    { name: "xl/workbook.xml", data: workbookXml },
    { name: "xl/styles.xml", data: stylesXml },
    { name: "xl/sharedStrings.xml", data: sharedStringsXml },
    ...zipEntries
  ]);
}
