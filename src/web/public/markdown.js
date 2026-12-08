/**
 * LinEDA Web UI 安全 DOM 工具、Logo 与零 innerHTML Markdown 渲染
 */

export const $ = (id) => document.getElementById(id);

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function showToast(message, kind = "ok") {
  const container = $("toast-container");
  if (!container) return;
  const item = el("div", `toast ${kind}`, message);
  container.append(item);
  setTimeout(() => item.remove(), 2600);
}

export async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const prev = btn.textContent;
      btn.textContent = "已复制";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1200);
    }
    showToast("已复制到剪贴板", "ok");
  } catch {
    showToast("复制失败，请手动选中文本", "error");
  }
}

export function renderDiffLinesInto(pre, lines) {
  pre.replaceChildren();
  for (const line of lines) {
    let cls = "dl-line";
    if (line.startsWith("+") && !line.startsWith("+++")) cls = "dl-line dl-add";
    else if (line.startsWith("-") && !line.startsWith("---")) cls = "dl-line dl-del";
    else if (line.startsWith("@@")) cls = "dl-line dl-hunk";
    pre.append(el("span", cls, line));
  }
}

export function createLinEdaLogoSvg(className) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 42 8");
  svg.setAttribute("class", className);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "LinEDA");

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

  const drawGroup = (glyphs, startX, mainColor) => {
    let offsetX = startX;
    for (const bitmap of glyphs) {
      for (let y = 0; y < bitmap.length; y++) {
        const row = bitmap[y];
        for (let x = 0; x < row.length; x++) {
          const ch = row[x];
          if (ch !== "M" && ch !== "S") continue;
          const rect = document.createElementNS(ns, "rect");
          rect.setAttribute("x", String(offsetX + x));
          rect.setAttribute("y", String(y));
          rect.setAttribute("width", "1");
          rect.setAttribute("height", "1");
          rect.setAttribute("fill", ch === "M" ? mainColor : "#46464f");
          svg.append(rect);
        }
      }
      offsetX += 7;
    }
  };

  drawGroup(linGlyphs, 0, "#9ca3af");
  drawGroup(edaGlyphs, 22, "#f4f4f6");
  return svg;
}

function appendInlineFormatted(parent, text) {
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const raw = match[0];
    if (raw.startsWith("`")) {
      parent.append(el("code", "md-code-inline", raw.slice(1, -1)));
    } else if (raw.startsWith("**")) {
      parent.append(el("strong", "", raw.slice(2, -2)));
    } else {
      parent.append(el("em", "", raw.slice(1, -1)));
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

function splitTableCells(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(line) {
  const cells = splitTableCells(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function appendTextBlock(container, text) {
  const lines = text.split("\n");
  let listEl = null;
  let listTag = "";
  let quoteLines = [];
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    const p = el("p", "md-p");
    appendInlineFormatted(p, paraLines.join("\n"));
    container.append(p);
    paraLines = [];
  };
  const flushList = () => {
    if (listEl) {
      container.append(listEl);
      listEl = null;
      listTag = "";
    }
  };
  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    const q = el("blockquote", "md-quote");
    appendInlineFormatted(q, quoteLines.join("\n"));
    container.append(q);
    quoteLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      flushPara();
      flushList();
      flushQuote();
      const headers = splitTableCells(line);
      const wrap = el("div", "md-table-wrap");
      const table = el("table", "md-table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of headers) {
        const th = el("th");
        appendInlineFormatted(th, h);
        hr.append(th);
      }
      thead.append(hr);
      table.append(thead);
      const tbody = el("tbody");
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        const rowCells = splitTableCells(lines[i]);
        const tr = el("tr");
        for (let c = 0; c < headers.length; c++) {
          const td = el("td");
          appendInlineFormatted(td, rowCells[c] ?? "");
          tr.append(td);
        }
        tbody.append(tr);
        i++;
      }
      i -= 1;
      table.append(tbody);
      wrap.append(table);
      container.append(wrap);
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushPara();
      flushList();
      flushQuote();
      const level = Math.min(3, headingMatch[1].length);
      const h = el("div", `md-h md-h${level}`);
      appendInlineFormatted(h, headingMatch[2]);
      container.append(h);
      continue;
    }

    const quoteMatch = /^\s*>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      flushPara();
      flushList();
      quoteLines.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    const ulMatch = /^\s*[-*]\s+(.+)$/.exec(line);
    const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (ulMatch || olMatch) {
      flushPara();
      const nextTag = olMatch ? "ol" : "ul";
      if (!listEl || listTag !== nextTag) {
        flushList();
        listTag = nextTag;
        listEl = el(nextTag, nextTag === "ol" ? "md-ol" : "md-ul");
      }
      const li = el("li");
      appendInlineFormatted(li, (ulMatch ?? olMatch)[1]);
      listEl.append(li);
      continue;
    }

    if (line.trim() === "") {
      flushPara();
      flushList();
      continue;
    }

    flushList();
    paraLines.push(line);
  }
  flushPara();
  flushList();
  flushQuote();
}

export function renderSafeMarkdown(container, text) {
  container.replaceChildren();
  container.classList.add("md-body");
  if (!text) return;

  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendTextBlock(container, text.slice(lastIndex, match.index));
    }
    const lang = match[1].trim() || "text";
    const codeText = match[2].replace(/\n$/, "");
    const block = el("div", "md-code-block");
    const head = el("div", "md-code-head");
    head.append(el("span", "", lang));
    const copyBtn = el("button", "tui-btn small", "复制");
    copyBtn.addEventListener("click", () => copyText(codeText, copyBtn));
    head.append(copyBtn);
    block.append(head);
    block.append(el("pre", "md-code-pre", codeText));
    container.append(block);
    lastIndex = fenceRe.lastIndex;
  }
  if (lastIndex < text.length) {
    appendTextBlock(container, text.slice(lastIndex));
  }
}
