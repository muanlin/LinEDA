/**
 * LinEDA - `.eprj3` V3 行式日志编解码器 (log-codec)
 *
 * 忠实解析嘉立创EDA专业版 `.esch2` / `.epcb2` / `.epan2` V3 日志格式：
 * - 创建/更新记录：`{"type":"...","ticket":N,"id":"..."}||{...}|`
 * - 墓碑删除记录：`{"type":"...","ticket":N,"id":"..."}|||`
 * - 文档头切分：`DOCHEAD` 将单文件切分为主文档（SCH_PAGE / PCB）与嵌入子文档（SYMBOL / FOOTPRINT / DEVICE）
 * - 无损往返：保留未改动原始行，增量修改仅在目标文档块末尾追加单调递增 ticket 的记录
 */

export interface V3RecordHeader {
  readonly type: string;
  readonly ticket?: number | undefined;
  readonly id?: string | undefined;
}

export interface V3LogLine {
  readonly lineNumber: number;
  readonly raw: string;
  readonly header: V3RecordHeader;
  /** `null` 表示 `|||` 墓碑删除记录 */
  readonly body: Readonly<Record<string, unknown>> | null;
}

export interface V3MaterializedRecord {
  readonly id: string;
  readonly type: string;
  readonly ticket: number;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface V3DocumentBlock {
  readonly docIndex: number;
  readonly docType: string;
  readonly uuid: string;
  readonly headBody: Readonly<Record<string, unknown>>;
  /** 该文档块在原文件中的起止行索引（含首尾，0-based） */
  readonly startLineIdx: number;
  readonly endLineIdx: number;
  readonly lines: readonly V3LogLine[];
  readonly maxTicket: number;
  /** 按出现顺序重放创建、局部浅合并更新与 `|||` 墓碑后的活跃记录表（按 id 索引） */
  readonly activeRecords: ReadonlyMap<string, V3MaterializedRecord>;
  /** 全部活跃记录（含无 id 的特殊记录），保持创建顺序 */
  readonly activeList: readonly V3MaterializedRecord[];
}

export interface V3LogFile {
  readonly rawText: string;
  readonly rawLines: readonly string[];
  readonly documents: readonly V3DocumentBlock[];
  readonly maxTicket: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 解析单行 V3 日志记录 */
export function parseV3LogLine(rawLine: string, lineNumber: number): V3LogLine {
  const trimmed = rawLine.trim();
  const sepIdx = trimmed.indexOf("||");
  if (sepIdx === -1) {
    throw new Error(`第 ${lineNumber} 行缺少 '||' 分隔符，不符合 .eprj3 V3 日志格式`);
  }

  const headStr = trimmed.slice(0, sepIdx);
  let rest = trimmed.slice(sepIdx + 2);
  if (rest.endsWith("|")) {
    rest = rest.slice(0, -1);
  }

  let headParsed: unknown;
  try {
    headParsed = JSON.parse(headStr);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`第 ${lineNumber} 行外层元数据 JSON 解析失败: ${msg}`);
  }

  if (!isPlainRecord(headParsed) || typeof headParsed["type"] !== "string" || headParsed["type"] === "") {
    throw new Error(`第 ${lineNumber} 行外层元数据缺少有效的 string 字段 'type'`);
  }

  const ticketRaw = headParsed["ticket"];
  if (ticketRaw !== undefined && (typeof ticketRaw !== "number" || !Number.isFinite(ticketRaw))) {
    throw new Error(`第 ${lineNumber} 行字段 'ticket' 必须为有限数字`);
  }

  const idRaw = headParsed["id"];
  if (idRaw !== undefined && typeof idRaw !== "string") {
    throw new Error(`第 ${lineNumber} 行字段 'id' 必须为字符串`);
  }

  const header: V3RecordHeader = {
    type: headParsed["type"],
    ...(ticketRaw !== undefined ? { ticket: ticketRaw } : {}),
    ...(idRaw !== undefined ? { id: idRaw } : {})
  };

  if (rest.trim() === "") {
    return { lineNumber, raw: rawLine, header, body: null };
  }

  let bodyParsed: unknown;
  try {
    bodyParsed = JSON.parse(rest);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`第 ${lineNumber} 行内层载荷 JSON 解析失败: ${msg}`);
  }

  if (!isPlainRecord(bodyParsed)) {
    throw new Error(`第 ${lineNumber} 行内层载荷必须为 JSON 对象`);
  }

  return { lineNumber, raw: rawLine, header, body: bodyParsed };
}

/** 将一条 V3 记录序列化为规范行（末尾带 `|`；`body === null` 生成 `|||` 墓碑行） */
export function serializeV3LogRecord(
  header: V3RecordHeader,
  body: Readonly<Record<string, unknown>> | null
): string {
  const headObj: Record<string, unknown> = { type: header.type };
  if (header.ticket !== undefined) {
    headObj["ticket"] = header.ticket;
  }
  if (header.id !== undefined) {
    headObj["id"] = header.id;
  }
  const headJson = JSON.stringify(headObj);
  if (body === null) {
    return `${headJson}|||`;
  }
  return `${headJson}||${JSON.stringify(body)}|`;
}

function finalizeDocumentBlock(
  docIndex: number,
  headLine: V3LogLine,
  lines: readonly V3LogLine[],
  startLineIdx: number,
  endLineIdx: number
): V3DocumentBlock {
  const headBody = headLine.body ?? {};
  const docType = typeof headBody["docType"] === "string" ? headBody["docType"] : "UNKNOWN";
  const uuid = typeof headBody["uuid"] === "string" ? headBody["uuid"] : "";

  const activeMap = new Map<string, V3MaterializedRecord>();
  const orderKeys: string[] = [];
  let maxTicket = headLine.header.ticket ?? 0;

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.header.ticket !== undefined && line.header.ticket > maxTicket) {
      maxTicket = line.header.ticket;
    }

    const recordId = line.header.id ?? `__anon_${line.lineNumber}`;
    if (line.body === null) {
      activeMap.delete(recordId);
      continue;
    }

    const existing = activeMap.get(recordId);
    if (existing) {
      // 日志重放：同 id 后续记录浅合并更新已有字段
      activeMap.set(recordId, {
        id: recordId,
        type: line.header.type,
        ticket: line.header.ticket ?? existing.ticket,
        body: { ...existing.body, ...line.body }
      });
    } else {
      orderKeys.push(recordId);
      activeMap.set(recordId, {
        id: recordId,
        type: line.header.type,
        ticket: line.header.ticket ?? 0,
        body: { ...line.body }
      });
    }
  }

  const activeList: V3MaterializedRecord[] = [];
  for (const key of orderKeys) {
    const rec = activeMap.get(key);
    if (rec) {
      activeList.push(rec);
    }
  }

  return {
    docIndex,
    docType,
    uuid,
    headBody,
    startLineIdx,
    endLineIdx,
    lines,
    maxTicket,
    activeRecords: activeMap,
    activeList
  };
}

/** 解析整个 `.esch2` / `.epcb2` / `.epan2` V3 日志文件并按 DOCHEAD 切分为文档块 */
export function parseV3LogText(text: string): V3LogFile {
  const normalized = text.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  // 移除末尾纯空行以便精确追踪行索引
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const documents: V3DocumentBlock[] = [];
  let currentHead: V3LogLine | undefined;
  let currentLines: V3LogLine[] = [];
  let currentStartIdx = 0;
  let globalMaxTicket = 0;

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const raw = rawLines[idx]!;
    if (raw.trim() === "") {
      continue;
    }
    const parsed = parseV3LogLine(raw, idx + 1);
    if (parsed.header.ticket !== undefined && parsed.header.ticket > globalMaxTicket) {
      globalMaxTicket = parsed.header.ticket;
    }

    if (parsed.header.type === "DOCHEAD") {
      if (currentHead !== undefined) {
        documents.push(
          finalizeDocumentBlock(
            documents.length,
            currentHead,
            currentLines,
            currentStartIdx,
            idx - 1
          )
        );
      }
      currentHead = parsed;
      currentLines = [parsed];
      currentStartIdx = idx;
    } else {
      if (currentHead === undefined) {
        throw new Error(`第 ${idx + 1} 行在首个 DOCHEAD 之前出现记录 '${parsed.header.type}'`);
      }
      currentLines.push(parsed);
    }
  }

  if (currentHead !== undefined) {
    documents.push(
      finalizeDocumentBlock(
        documents.length,
        currentHead,
        currentLines,
        currentStartIdx,
        rawLines.length - 1
      )
    );
  }

  return { rawText: text, rawLines, documents, maxTicket: globalMaxTicket };
}

/**
 * 无损增量向指定文档块末尾追加新 V3 记录，保留文件其余全部原始行字节不变。
 */
export function appendRecordsToDocument(
  logFile: V3LogFile,
  docIndex: number,
  records: readonly {
    readonly type: string;
    readonly id?: string | undefined;
    readonly body: Readonly<Record<string, unknown>> | null;
  }[]
): string {
  const targetDoc = logFile.documents[docIndex];
  if (!targetDoc) {
    throw new Error(`目标文档块索引越界: ${docIndex}（共 ${logFile.documents.length} 个文档块）`);
  }

  let nextTicket = Math.max(logFile.maxTicket, targetDoc.maxTicket) + 1;
  const serializedNewLines = records.map((rec) => {
    const line = serializeV3LogRecord(
      {
        type: rec.type,
        ticket: nextTicket,
        ...(rec.id !== undefined ? { id: rec.id } : {})
      },
      rec.body
    );
    nextTicket += 1;
    return line;
  });

  if (serializedNewLines.length === 0) return logFile.rawText;
  const original = logFile.rawText;
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  let offset = 0;
  for (let line = 0; line <= targetDoc.endLineIdx; line += 1) {
    const eol = original.indexOf("\n", offset);
    offset = eol === -1 ? original.length : eol + 1;
  }
  const prefix = original.slice(0, offset);
  return `${prefix}${prefix.endsWith("\n") ? "" : newline}${serializedNewLines.join(newline)}${newline}${original.slice(offset)}`;
}
