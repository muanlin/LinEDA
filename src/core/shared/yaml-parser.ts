/**
 * LinEDA - 零依赖轻量 YAML 解析器
 *
 * 支持 LinEDA 配置文件所需的 YAML 1.2 子集：
 * - 映射 (key: value) 与嵌套缩进
 * - 块级序列 (- item) 与序列内嵌映射 (- id: foo\n  config: ...)
 * - 行内流式集合 ([a, b], { k: v })
 * - 单/双引号字符串（含转义）、多行块标量 (| / >)、布尔值、数值、null/~ 与 # 注释
 * - 保留完整行号语法报错（禁止 Tab 缩进、检测未闭合引号/括号与缩进错位）
 */

interface YamlLine {
  lineNo: number;
  indent: number;
  text: string;
  rawText: string;
}

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

const FORBIDDEN_YAML_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeYamlKey(key: string, lineNo: number): void {
  if (FORBIDDEN_YAML_KEYS.has(key)) {
    throw new Error(`YAML 安全错误 (第 ${lineNo} 行): 禁止使用保留原型键 '${key}'`);
  }
}

function isBlockScalarIndicator(valueText: string): boolean {
  return /^[|>][+-]?$/.test(valueText.trim());
}

function tokenizeLines(input: string): YamlLine[] {
  const normalized = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const rawLines = normalized.split("\n");
  const lines: YamlLine[] = [];
  let blockScalarParentIndent: number | undefined;

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNo = idx + 1;
    const rawLine = rawLines[idx]!;

    // 块标量正文内容允许包含制表符与 # 字符，不按普通 YAML 缩进规则分词
    if (blockScalarParentIndent !== undefined) {
      if (rawLine.trim() === "") {
        continue;
      }
      let leadingSpaces = 0;
      while (leadingSpaces < rawLine.length && rawLine[leadingSpaces] === " ") {
        leadingSpaces += 1;
      }
      if (leadingSpaces > blockScalarParentIndent) {
        continue;
      }
      blockScalarParentIndent = undefined;
    }

    const stripped = stripInlineComment(rawLine);
    if (stripped.trim() === "") {
      continue;
    }
    const trimmed = stripped.trim();
    if (trimmed === "---" || trimmed === "...") {
      continue;
    }

    let indent = 0;
    while (indent < stripped.length) {
      const ch = stripped[indent];
      if (ch === " ") {
        indent += 1;
      } else if (ch === "\t") {
        throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 缩进不允许使用制表符 (Tab)`);
      } else {
        break;
      }
    }

    const text = stripped.slice(indent);
    lines.push({
      lineNo,
      indent,
      text,
      rawText: rawLine
    });

    // 若当前行以块标量指示符结尾（如 `key: |` 或 `- |-`），标记后续缩进行为正文
    if (isSequenceLine(text)) {
      const afterDash = text.slice(1).trim();
      if (isBlockScalarIndicator(afterDash)) {
        blockScalarParentIndent = indent;
      } else {
        const inlineKv = splitKeyValue(afterDash, lineNo);
        if (inlineKv && isBlockScalarIndicator(inlineKv.valueText)) {
          let extraSpaces = 0;
          const restRaw = text.slice(1);
          while (extraSpaces < restRaw.length && restRaw[extraSpaces] === " ") {
            extraSpaces += 1;
          }
          blockScalarParentIndent = indent + 1 + extraSpaces;
        }
      }
    } else {
      const kv = splitKeyValue(text, lineNo);
      if (kv && isBlockScalarIndicator(kv.valueText)) {
        blockScalarParentIndent = indent;
      }
    }
  }

  return lines;
}

function unescapeDoubleQuoted(raw: string, lineNo: number): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) {
      throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 双引号字符串末尾存在孤立反斜杠`);
    }
    const esc = raw[i]!;
    switch (esc) {
      case "\\":
        out += "\\";
        break;
      case '"':
        out += '"';
        break;
      case "/":
        out += "/";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "0":
        out += "\0";
        break;
      case "u": {
        const hex = raw.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 非法 Unicode 转义 \\u${hex}`);
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
        break;
      }
      default:
        out += esc;
        break;
    }
  }
  return out;
}

function parseScalar(token: string, lineNo: number): unknown {
  const trimmed = token.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "Null" || trimmed === "NULL" || trimmed === "~") {
    return null;
  }
  if (trimmed === "true" || trimmed === "True" || trimmed === "TRUE") {
    return true;
  }
  if (trimmed === "false" || trimmed === "False" || trimmed === "FALSE") {
    return false;
  }

  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) {
      throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 双引号字符串未闭合`);
    }
    return unescapeDoubleQuoted(trimmed.slice(1, -1), lineNo);
  }

  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) {
      throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 单引号字符串未闭合`);
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }

  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    return Number.parseInt(trimmed.slice(2), 16);
  }

  return trimmed;
}

function splitFlowElements(inner: string, lineNo: number): string[] {
  const items: string[] = [];
  let start = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") {
      depthBracket -= 1;
      if (depthBracket < 0) {
        throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 流式集合存在未匹配的闭合 ']'`);
      }
    } else if (ch === "{") depthBrace += 1;
    else if (ch === "}") {
      depthBrace -= 1;
      if (depthBrace < 0) {
        throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 流式集合存在未匹配的闭合 '}'`);
      }
    } else if (ch === "," && depthBracket === 0 && depthBrace === 0) {
      items.push(inner.slice(start, i));
      start = i + 1;
    }
  }

  if (inSingle || inDouble || depthBracket !== 0 || depthBrace !== 0) {
    throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 流式集合括号或引号未闭合`);
  }

  const tail = inner.slice(start);
  if (tail.trim() !== "") {
    items.push(tail);
  }
  return items;
}

function splitKeyValue(text: string, lineNo: number): { key: string; valueText: string } | undefined {
  let inSingle = false;
  let inDouble = false;
  let depthBracket = 0;
  let depthBrace = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "[") depthBracket += 1;
    else if (ch === "]") {
      depthBracket -= 1;
      if (depthBracket < 0) {
        throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 存在未匹配的闭合 ']'`);
      }
    } else if (ch === "{") depthBrace += 1;
    else if (ch === "}") {
      depthBrace -= 1;
      if (depthBrace < 0) {
        throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 存在未匹配的闭合 '}'`);
      }
    } else if (ch === ":" && depthBracket === 0 && depthBrace === 0) {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        const rawKey = text.slice(0, i).trim();
        if (rawKey === "") {
          throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 映射键不能为空`);
        }
        const parsedKey = parseScalar(rawKey, lineNo);
        const keyStr = typeof parsedKey === "string" ? parsedKey : String(parsedKey);
        const valueText = text.slice(i + 1).trim();
        return { key: keyStr, valueText };
      }
    }
  }

  return undefined;
}

function assertSingleBalancedFlowContainer(
  trimmed: string,
  open: "[" | "{",
  close: "]" | "}",
  lineNo: number
): void {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (trimmed[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth < 0) {
        throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 流式集合存在未匹配的 '${close}'`);
      }
      if (depth === 0 && i !== trimmed.length - 1) {
        throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 流式集合闭合后存在多余内容`);
      }
    }
  }

  if (inSingle || inDouble || depth !== 0) {
    throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 流式集合缺少闭合 '${close}'`);
  }
}

function parseFlowValue(text: string, lineNo: number): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    if (!trimmed.endsWith("]")) {
      throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 流式数组缺少闭合 ']'`);
    }
    assertSingleBalancedFlowContainer(trimmed, "[", "]", lineNo);
    const inner = trimmed.slice(1, -1);
    if (inner.trim() === "") {
      return [];
    }
    return splitFlowElements(inner, lineNo).map((item) => parseFlowValue(item, lineNo));
  }

  if (trimmed.startsWith("{")) {
    if (!trimmed.endsWith("}")) {
      throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 流式对象缺少闭合 '}'`);
    }
    assertSingleBalancedFlowContainer(trimmed, "{", "}", lineNo);
    const inner = trimmed.slice(1, -1);
    if (inner.trim() === "") {
      return {};
    }
    const obj: Record<string, unknown> = {};
    for (const part of splitFlowElements(inner, lineNo)) {
      const kv = splitKeyValue(part.trim(), lineNo);
      if (!kv) {
        throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 流式对象项 '${part.trim()}' 缺少 ':'`);
      }
      assertSafeYamlKey(kv.key, lineNo);
      if (Object.hasOwn(obj, kv.key)) {
        throw new Error(`YAML 语法错误 (第 ${lineNo} 行): 流式对象存在重复键 '${kv.key}'`);
      }
      obj[kv.key] = parseFlowValue(kv.valueText, lineNo);
    }
    return obj;
  }

  return parseScalar(trimmed, lineNo);
}

function isSequenceLine(text: string): boolean {
  return text === "-" || text.startsWith("- ");
}

function parseBlockScalar(
  rawLines: readonly string[],
  startRawIdx: number,
  parentIndent: number,
  styleText: string
): { value: string; nextRawLineNo: number } {
  const mode = styleText[0] === ">" ? "folded" : "literal";
  const chomp = styleText.includes("-") ? "strip" : styleText.includes("+") ? "keep" : "clip";

  const collected: Array<{ raw: string; indent: number; blank: boolean }> = [];
  let minIndent: number | undefined;
  let i = startRawIdx;

  while (i < rawLines.length) {
    const raw = rawLines[i]!;
    if (raw.trim() === "") {
      collected.push({ raw: "", indent: 0, blank: true });
      i += 1;
      continue;
    }
    let indent = 0;
    while (indent < raw.length && raw[indent] === " ") {
      indent += 1;
    }
    if (indent <= parentIndent) {
      break;
    }
    minIndent = minIndent === undefined ? indent : Math.min(minIndent, indent);
    collected.push({ raw, indent, blank: false });
    i += 1;
  }

  const baseIndent = minIndent ?? parentIndent + 2;
  const contentLines = collected.map((item) => (item.blank ? "" : item.raw.slice(baseIndent)));

  while (chomp !== "keep" && contentLines.length > 0 && contentLines[contentLines.length - 1] === "") {
    contentLines.pop();
  }

  let body: string;
  if (mode === "literal") {
    body = contentLines.join("\n");
  } else {
    const chunks: string[] = [];
    for (let idx = 0; idx < contentLines.length; idx += 1) {
      const line = contentLines[idx]!;
      if (line === "") {
        chunks.push("\n");
      } else if (idx > 0 && contentLines[idx - 1] !== "") {
        chunks.push(` ${line}`);
      } else {
        chunks.push(line);
      }
    }
    body = chunks.join("");
  }

  if ((chomp === "clip" || chomp === "keep") && contentLines.length > 0) {
    body += "\n";
  }

  return { value: body, nextRawLineNo: i + 1 };
}

export function parseYaml(input: string): unknown {
  const normalized = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const rawLines = normalized.split("\n");
  const lines = tokenizeLines(normalized);

  if (lines.length === 0) {
    return {};
  }

  let cursor = 0;

  const skipBlockScalarLines = (afterLineNo: number, parentIndent: number, styleText: string): string => {
    const { value, nextRawLineNo } = parseBlockScalar(rawLines, afterLineNo, parentIndent, styleText);
    while (cursor < lines.length && lines[cursor]!.lineNo < nextRawLineNo) {
      cursor += 1;
    }
    return value;
  };

  const parseNode = (expectedIndent: number): unknown => {
    const head = lines[cursor];
    if (!head) {
      return null;
    }
    if (head.indent < expectedIndent) {
      return null;
    }
    if (isSequenceLine(head.text)) {
      return parseSequence(head.indent);
    }
    if (splitKeyValue(head.text, head.lineNo) !== undefined) {
      return parseMapping(head.indent);
    }
    cursor += 1;
    return parseFlowValue(head.text, head.lineNo);
  };

  const parseSequence = (seqIndent: number): unknown[] => {
    const result: unknown[] = [];

    while (cursor < lines.length) {
      const line = lines[cursor]!;
      if (line.indent < seqIndent) {
        break;
      }
      if (line.indent > seqIndent) {
        throw new Error(`YAML 语法错误 (第 ${line.lineNo} 行): 序列缩进异常`);
      }
      if (!isSequenceLine(line.text)) {
        break;
      }

      if (line.text === "-") {
        cursor += 1;
        const next = lines[cursor];
        if (!next || next.indent <= seqIndent) {
          result.push(null);
        } else {
          result.push(parseNode(next.indent));
        }
        continue;
      }

      // "- <content>"
      const afterDash = line.text.slice(1);
      let extraSpaces = 0;
      while (extraSpaces < afterDash.length && afterDash[extraSpaces] === " ") {
        extraSpaces += 1;
      }
      const itemIndent = line.indent + 1 + extraSpaces;
      const restText = afterDash.slice(extraSpaces);

      if (restText === "") {
        cursor += 1;
        const next = lines[cursor];
        if (!next || next.indent <= seqIndent) {
          result.push(null);
        } else {
          result.push(parseNode(next.indent));
        }
        continue;
      }

      if (/^[|>][+-]?$/.test(restText)) {
        cursor += 1;
        result.push(skipBlockScalarLines(line.lineNo, line.indent, restText));
        continue;
      }

      if (isSequenceLine(restText)) {
        // 嵌套紧凑序列 "- - a"
        lines[cursor] = { ...line, indent: itemIndent, text: restText };
        result.push(parseSequence(itemIndent));
        continue;
      }

      const inlineKv = splitKeyValue(restText, line.lineNo);
      if (inlineKv) {
        // 序列内嵌对象 "- id: foo\n  config: ..."
        lines[cursor] = { ...line, indent: itemIndent, text: restText };
        result.push(parseMapping(itemIndent));
        continue;
      }

      cursor += 1;
      result.push(parseFlowValue(restText, line.lineNo));
    }

    return result;
  };

  const parseMapping = (mapIndent: number): Record<string, unknown> => {
    const obj: Record<string, unknown> = {};

    while (cursor < lines.length) {
      const line = lines[cursor]!;
      if (line.indent < mapIndent) {
        break;
      }
      if (line.indent > mapIndent) {
        throw new Error(`YAML 语法错误 (第 ${line.lineNo} 行): 映射缩进不对齐`);
      }
      if (isSequenceLine(line.text)) {
        break;
      }

      const kv = splitKeyValue(line.text, line.lineNo);
      if (!kv) {
        throw new Error(`YAML 语法错误 (第 ${line.lineNo} 行): 期望键值对 'key: value'，实际为 '${line.text}'`);
      }
      assertSafeYamlKey(kv.key, line.lineNo);
      if (Object.hasOwn(obj, kv.key)) {
        throw new Error(`YAML 语法错误 (第 ${line.lineNo} 行): 存在重复键 '${kv.key}'`);
      }

      cursor += 1;

      if (kv.valueText === "") {
        const next = lines[cursor];
        if (!next || next.indent < mapIndent) {
          obj[kv.key] = null;
        } else if (next.indent === mapIndent && isSequenceLine(next.text)) {
          // 允许标准 YAML 中序列与父键同缩进写法：
          // dirs:
          // - .lineda/plugins
          obj[kv.key] = parseSequence(next.indent);
        } else if (next.indent === mapIndent) {
          obj[kv.key] = null;
        } else {
          obj[kv.key] = parseNode(next.indent);
        }
        continue;
      }

      if (/^[|>][+-]?$/.test(kv.valueText)) {
        obj[kv.key] = skipBlockScalarLines(line.lineNo, mapIndent, kv.valueText);
        continue;
      }

      obj[kv.key] = parseFlowValue(kv.valueText, line.lineNo);
    }

    return obj;
  };

  const root = parseNode(lines[0]!.indent);
  if (cursor < lines.length) {
    const extra = lines[cursor]!;
    throw new Error(`YAML 语法错误 (第 ${extra.lineNo} 行): 存在无法解析的顶层内容 '${extra.text}'`);
  }
  return root;
}
