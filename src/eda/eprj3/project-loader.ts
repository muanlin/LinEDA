/**
 * LinEDA - `.eprj3` 文件夹工程加载器 (project-loader)
 *
 * 通过 `path-guard` 安全加载 `.eprj3` 工程目录、工程索引 JSON、
 * 全部原理图页（`sch/<name>/*.esch2`）与 PCB 源码（`pcb/*.epcb2`）。
 */

import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { resolveSafeExistingPath } from "lincode/workspace";
import type {
  Eprj3PcbSummary,
  Eprj3ProjectSummary,
  Eprj3SheetSummary
} from "../contracts/eda.ts";
import {
  parseV3LogText,
  type V3DocumentBlock,
  type V3LogFile,
  type V3MaterializedRecord
} from "./log-codec.ts";

export interface LoadedSheetFile {
  readonly schematicName: string;
  readonly sheetName: string;
  readonly relPath: string;
  readonly absPath: string;
  readonly logFile: V3LogFile;
  readonly mainDoc: V3DocumentBlock;
  readonly embeddedDocsByUuid: ReadonlyMap<string, V3DocumentBlock>;
}

export interface LoadedPcbFile {
  readonly pcbName: string;
  readonly relPath: string;
  readonly absPath: string;
  readonly logFile: V3LogFile;
  readonly mainDoc: V3DocumentBlock;
  readonly embeddedDocsByUuid: ReadonlyMap<string, V3DocumentBlock>;
}

export interface LoadedEprj3Project {
  readonly projectName: string;
  readonly projectDir: string;
  readonly manifestPath: string;
  readonly format: string;
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly sheets: readonly LoadedSheetFile[];
  readonly pcbs: readonly LoadedPcbFile[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function indexEmbeddedDocs(logFile: V3LogFile): ReadonlyMap<string, V3DocumentBlock> {
  const map = new Map<string, V3DocumentBlock>();
  for (const doc of logFile.documents) {
    if (doc.uuid !== "") {
      map.set(doc.uuid, doc);
    }
  }
  return map;
}

/** 按 parentId 归组 ATTR 记录，返回 `parentId -> Map<key, value>` */
export function buildAttrIndex(
  doc: V3DocumentBlock
): ReadonlyMap<string, ReadonlyMap<string, V3MaterializedRecord>> {
  const byParent = new Map<string, Map<string, V3MaterializedRecord>>();
  for (const rec of doc.activeList) {
    if (rec.type !== "ATTR") continue;
    const parentId = rec.body["parentId"];
    const key = rec.body["key"];
    if (typeof parentId !== "string" || typeof key !== "string") continue;
    let map = byParent.get(parentId);
    if (!map) {
      map = new Map<string, V3MaterializedRecord>();
      byParent.set(parentId, map);
    }
    map.set(key, rec);
  }
  return byParent;
}

export function getAttrString(
  attrIndex: ReadonlyMap<string, ReadonlyMap<string, V3MaterializedRecord>>,
  parentId: string,
  key: string
): string | undefined {
  const rec = attrIndex.get(parentId)?.get(key);
  if (!rec) return undefined;
  const val = rec.body["value"];
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed !== "" ? trimmed : undefined;
}

function parseUuidFromJsonField(record: unknown, field: string): string | undefined {
  if (!isPlainRecord(record)) return undefined;
  const raw = nonEmptyString(record[field]);
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isPlainRecord(parsed)) {
      return nonEmptyString(parsed["uuid"]);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function deviceAttributes(
  comp: V3MaterializedRecord,
  attrIndex: ReadonlyMap<string, ReadonlyMap<string, V3MaterializedRecord>>,
  embeddedDocsByUuid: ReadonlyMap<string, V3DocumentBlock>
): Readonly<Record<string, unknown>> | undefined {
  const uuid = nonEmptyString(getAttrString(attrIndex, comp.id, "Device")) ??
    parseUuidFromJsonField(comp.body["attrs"], "DeviceName");
  const attrs = uuid ? embeddedDocsByUuid.get(uuid)?.activeRecords.get("META")?.body["attributes"] : undefined;
  return isPlainRecord(attrs) ? attrs : undefined;
}

// 原生实例上的 null 表示继承 DEVICE 属性。只解析单字段绑定，不执行表达式。
export function componentDisplayName(
  name: string | undefined, value: string | undefined, attrs: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  const template = nonEmptyString(name) ?? nonEmptyString(attrs?.["Name"]);
  const key = template?.match(/^=\{([^{}]+)\}$/)?.[1];
  if (!key) return template ?? nonEmptyString(value) ?? nonEmptyString(attrs?.["Value"]);
  return (key === "Value" ? nonEmptyString(value) : undefined) ?? nonEmptyString(attrs?.[key]);
}

export function shouldInheritValue(
  name: string, value: string | undefined, attrs: Readonly<Record<string, unknown>> | undefined
): boolean {
  const nominal = nonEmptyString(attrs?.["Value"]);
  return !!nominal && attrs?.["Name"] === "={Value}" && !!name && name === attrs["Manufacturer Part"] &&
    !!nonEmptyString(attrs["Supplier Part"]) && (!value || value === nominal);
}

function resolveComponentLinkedDocUuid(
  comp: V3MaterializedRecord,
  attrIndex: ReadonlyMap<string, ReadonlyMap<string, V3MaterializedRecord>>,
  embeddedDocsByUuid: ReadonlyMap<string, V3DocumentBlock>,
  attrKey: "Symbol" | "Footprint",
  jsonKey: "SymbolName" | "FootprintName"
): string {
  const direct =
    nonEmptyString(getAttrString(attrIndex, comp.id, attrKey)) ??
    parseUuidFromJsonField(comp.body["attrs"], jsonKey);
  if (direct !== undefined) return direct;

  // 嘉立创EDA V3 格式中，部分官方库器件（如 AO3401A_P / C15127）在 COMPONENT 上仅挂 Device UUID，
  // 其 Symbol/Footprint UUID 继承自嵌入式 DEVICE 文档的 META.attributes。
  const metaAttrs = deviceAttributes(comp, attrIndex, embeddedDocsByUuid);
  if (!metaAttrs) return "";

  return nonEmptyString(metaAttrs[attrKey]) ?? parseUuidFromJsonField(metaAttrs, jsonKey) ?? "";
}

/** 解析原理图 COMPONENT 的嵌入式符号 UUID（支持直接 ATTR、SymbolName JSON 与 DEVICE 文档继承） */
export function resolveComponentSymbolUuid(
  comp: V3MaterializedRecord,
  attrIndex: ReadonlyMap<string, ReadonlyMap<string, V3MaterializedRecord>>,
  embeddedDocsByUuid: ReadonlyMap<string, V3DocumentBlock>
): string {
  return resolveComponentLinkedDocUuid(comp, attrIndex, embeddedDocsByUuid, "Symbol", "SymbolName");
}

/** 解析 PCB COMPONENT 的嵌入式封装 UUID（支持直接 ATTR、FootprintName JSON 与 DEVICE 文档继承） */
export function resolveComponentFootprintUuid(
  comp: V3MaterializedRecord,
  attrIndex: ReadonlyMap<string, ReadonlyMap<string, V3MaterializedRecord>>,
  embeddedDocsByUuid: ReadonlyMap<string, V3DocumentBlock>
): string {
  return resolveComponentLinkedDocUuid(comp, attrIndex, embeddedDocsByUuid, "Footprint", "FootprintName");
}

/** 判断原理图 COMPONENT 的角色（普通器件 / 电源符号 docType=18 / 网络端口 docType=19 / 图框） */
export function classifySchComponent(
  comp: V3MaterializedRecord,
  attrIndex: ReadonlyMap<string, ReadonlyMap<string, V3MaterializedRecord>>,
  embeddedDocsByUuid: ReadonlyMap<string, V3DocumentBlock>
): "component" | "power" | "port" | "frame" {
  const attrs = isPlainRecord(comp.body["attrs"]) ? comp.body["attrs"] : undefined;
  const deviceNameRaw = attrs?.["DeviceName"];
  const symbolUuid = resolveComponentSymbolUuid(comp, attrIndex, embeddedDocsByUuid);
  const symbolDoc = symbolUuid !== "" ? embeddedDocsByUuid.get(symbolUuid) : undefined;
  const symbolMeta = symbolDoc?.activeRecords.get("META")?.body;
  const symbolDocType = symbolMeta?.["docType"];

  if (symbolDocType === 18) return "power";
  if (symbolDocType === 19) return "port";
  if (symbolDocType === 20) return "frame";

  if (typeof deviceNameRaw === "string" && deviceNameRaw.includes("Drawing-Symbol_")) {
    return "frame";
  }

  const globalNet = getAttrString(attrIndex, comp.id, "Global Net Name");
  if (deviceNameRaw === null && globalNet !== undefined) {
    const symTitle = typeof symbolMeta?.["title"] === "string" ? symbolMeta["title"] : "";
    if (symTitle.startsWith("Port-") || symTitle.startsWith("PORT_")) {
      return "port";
    }
    return "power";
  }

  return "component";
}

async function locateManifestFile(projectDirAbs: string): Promise<string> {
  const entries = await readdir(projectDirAbs, { withFileTypes: true });
  const manifests = entries
    .filter((e) => e.isFile() && e.name.endsWith(".eprj3"))
    .map((e) => e.name)
    .sort();
  if (manifests.length === 0) {
    throw new Error(`目录 '${projectDirAbs}' 下未找到 .eprj3 工程索引文件`);
  }
  return join(projectDirAbs, manifests[0]!);
}

/** 安全加载 `.eprj3` 工程目录（需位于 workspaceRoot 边界内） */
export async function loadEprj3Project(
  workspaceRoot: string,
  projectDirInput: string
): Promise<LoadedEprj3Project> {
  const safeProjectDir = await resolveSafeExistingPath(workspaceRoot, projectDirInput);
  const manifestPath = await locateManifestFile(safeProjectDir);
  const manifestRawText = await readFile(manifestPath, "utf-8");

  let manifestParsed: unknown;
  try {
    manifestParsed = JSON.parse(manifestRawText);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`工程索引 '${manifestPath}' JSON 解析失败: ${msg}`);
  }
  if (!isPlainRecord(manifestParsed)) {
    throw new Error(`工程索引 '${manifestPath}' 根结构必须为 JSON 对象`);
  }

  const projectName =
    typeof manifestParsed["name"] === "string" && manifestParsed["name"].trim() !== ""
      ? manifestParsed["name"].trim()
      : basename(manifestPath, ".eprj3");
  const format =
    typeof manifestParsed["format"] === "string" ? manifestParsed["format"] : "folder";

  // 加载 sch/<SchematicName>/*.esch2
  const sheets: LoadedSheetFile[] = [];
  const schRoot = resolve(safeProjectDir, "sch");
  let schDirs: readonly string[] = [];
  try {
    const entries = await readdir(schRoot, { withFileTypes: true });
    schDirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    schDirs = [];
  }

  for (const schName of schDirs) {
    const schDirAbs = join(schRoot, schName);
    const files = (await readdir(schDirAbs, { withFileTypes: true }))
      .filter((e) => e.isFile() && e.name.endsWith(".esch2"))
      .map((e) => e.name)
      .sort();

    for (const fileName of files) {
      const absPath = join(schDirAbs, fileName);
      const raw = await readFile(absPath, "utf-8");
      const logFile = parseV3LogText(raw);
      const mainDoc = logFile.documents.find((d) => d.docType === "SCH_PAGE") ?? logFile.documents[0];
      if (!mainDoc) {
        throw new Error(`原理图文件 '${absPath}' 不包含有效的 SCH_PAGE 文档块`);
      }
      sheets.push({
        schematicName: schName,
        sheetName: basename(fileName, ".esch2"),
        relPath: relative(safeProjectDir, absPath).replace(/\\/g, "/"),
        absPath,
        logFile,
        mainDoc,
        embeddedDocsByUuid: indexEmbeddedDocs(logFile)
      });
    }
  }

  // 加载 pcb/*.epcb2
  const pcbs: LoadedPcbFile[] = [];
  const pcbRoot = resolve(safeProjectDir, "pcb");
  let pcbFiles: readonly string[] = [];
  try {
    const entries = await readdir(pcbRoot, { withFileTypes: true });
    pcbFiles = entries
      .filter((e) => e.isFile() && e.name.endsWith(".epcb2"))
      .map((e) => e.name)
      .sort();
  } catch {
    pcbFiles = [];
  }

  for (const fileName of pcbFiles) {
    const absPath = join(pcbRoot, fileName);
    const raw = await readFile(absPath, "utf-8");
    const logFile = parseV3LogText(raw);
    const mainDoc = logFile.documents.find((d) => d.docType === "PCB") ?? logFile.documents[0];
    if (!mainDoc) {
      throw new Error(`PCB 文件 '${absPath}' 不包含有效的 PCB 文档块`);
    }
    pcbs.push({
      pcbName: basename(fileName, ".epcb2"),
      relPath: relative(safeProjectDir, absPath).replace(/\\/g, "/"),
      absPath,
      logFile,
      mainDoc,
      embeddedDocsByUuid: indexEmbeddedDocs(logFile)
    });
  }

  return {
    projectName,
    projectDir: safeProjectDir,
    manifestPath,
    format,
    manifest: manifestParsed,
    sheets,
    pcbs
  };
}

/** 汇总已加载工程的结构摘要 */
export function summarizeLoadedProject(project: LoadedEprj3Project): Eprj3ProjectSummary {
  const sheetSummaries: Eprj3SheetSummary[] = project.sheets.map((sheet) => {
    const attrIndex = buildAttrIndex(sheet.mainDoc);
    let componentCount = 0;
    let powerCount = 0;
    let portCount = 0;
    let wireCount = 0;

    for (const rec of sheet.mainDoc.activeList) {
      if (rec.type === "COMPONENT") {
        const kind = classifySchComponent(rec, attrIndex, sheet.embeddedDocsByUuid);
        if (kind === "component") componentCount += 1;
        else if (kind === "power") powerCount += 1;
        else if (kind === "port") portCount += 1;
      } else if (rec.type === "WIRE") {
        wireCount += 1;
      }
    }

    return {
      schematicName: sheet.schematicName,
      sheetName: sheet.sheetName,
      relPath: sheet.relPath,
      componentCount,
      wireCount,
      powerCount,
      portCount
    };
  });

  const pcbSummaries: Eprj3PcbSummary[] = project.pcbs.map((pcb) => {
    let componentCount = 0;
    let trackCount = 0;
    let viaCount = 0;
    let pourCount = 0;
    let hasBoardOutline = false;
    let hasBottomLayerComponents = false;

    for (const rec of pcb.mainDoc.activeList) {
      if (rec.type === "COMPONENT") {
        componentCount += 1;
        if (rec.body["layerId"] === 2) {
          hasBottomLayerComponents = true;
        }
      } else if (rec.type === "LINE") {
        const layerId = rec.body["layerId"];
        if (layerId === 1 || layerId === 2) {
          trackCount += 1;
        }
      } else if (rec.type === "VIA") {
        viaCount += 1;
      } else if (rec.type === "POUR") {
        pourCount += 1;
      } else if (
        rec.type === "POLY" &&
        (rec.body["polyType"] === "BOARD_OUTLINE" || rec.body["layerId"] === 11)
      ) {
        hasBoardOutline = true;
      }
    }

    return {
      pcbName: pcb.pcbName,
      relPath: pcb.relPath,
      componentCount,
      trackCount,
      viaCount,
      pourCount,
      hasBoardOutline,
      hasBottomLayerComponents
    };
  });

  return {
    projectName: project.projectName,
    projectDir: project.projectDir,
    manifestPath: project.manifestPath,
    format: project.format,
    sheets: sheetSummaries,
    pcbs: pcbSummaries
  };
}
