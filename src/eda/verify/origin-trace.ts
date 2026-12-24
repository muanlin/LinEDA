/**
 * LinEDA - `.esch2` 原生缓存短 ID 库来源溯源与正交导线等效几何归并 (origin-trace)
 *
 * 解决嘉立创EDA专业版保存工程后的两类核心回读核验问题：
 * 1. 客户端会将 32 位官方库 UUID 替换为 16 位本地缓存短 ID；本模块解析 `.esch2` 嵌入的
 *    `DEVICE`/`SYMBOL`/`FOOTPRINT` 子文档 `META.source`（`<32位UUID>|<32位库UUID>`），
 *    核对器件、符号、封装的真实官方库来源及 `Supplier Part` / 生命周期一致性；
 * 2. 客户端保存重开后常合并或拆段正交导线；`canonicalizeOrthogonalWires` 将线段归并为
 *    规范的水平/竖直区间集，对拆段与反向保持等价不变，同时严格检出重叠、斜线或断点差异。
 */

import type { LoadedSheetFile } from "../eprj3/project-loader.ts";
import { buildAttrIndex, classifySchComponent, getAttrString } from "../eprj3/project-loader.ts";
import { classifyPartLifecycle } from "../cli/library.ts";

const UUID32_RE = /^[0-9a-f]{32}$/i;
const SHORT16_RE = /^[0-9a-f]{16}$/i;
const META_SOURCE_RE = /^([0-9a-f]{32})\|([0-9a-f]{32})$/i;

export interface OrthogonalInterval {
  readonly axis: "H" | "V";
  readonly fixed: number;
  readonly start: number;
  readonly end: number;
}

export interface CanonicalWireResult {
  readonly ok: boolean;
  readonly intervals: readonly OrthogonalInterval[];
  readonly overlaps: readonly string[];
  readonly diagonalCount: number;
  readonly segmentCount: number;
}

export interface OriginTraceMismatch {
  readonly ref: string;
  readonly kind: "Device" | "Symbol" | "Footprint" | "SupplierPart";
  readonly message: string;
}

export interface OriginLifecycleWarning {
  readonly ref: string;
  readonly lcsc?: string | undefined;
  readonly partName: string;
}

export interface SheetOriginTraceReport {
  readonly ok: boolean;
  readonly sheetRelPath: string;
  readonly tracedCount: number;
  readonly untracedShortIds: readonly string[];
  readonly mismatches: readonly OriginTraceMismatch[];
  readonly lifecycleWarnings: readonly OriginLifecycleWarning[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readMetaBody(sheet: LoadedSheetFile, uuid: string): Readonly<Record<string, unknown>> | undefined {
  const doc = sheet.embeddedDocsByUuid.get(uuid);
  if (!doc) return undefined;
  const meta = doc.activeRecords.get("META") ?? doc.activeList.find((r) => r.type === "META");
  return meta?.body;
}

function readStr(obj: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {
  if (!obj) return undefined;
  const v = obj[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function roundCoordHalf(n: number): number {
  return Math.round(n * 2) / 2;
}

/**
 * 将一组正交导线线段归并为规范化水平/竖直区间（保留拐点与断隙，忽略拆段顺序与方向），
 * 并检测同一线岛内的重叠线段或非正交斜线。
 */
export function canonicalizeOrthogonalWires(
  segments: readonly {
    readonly start: { readonly x: number; readonly y: number };
    readonly end: { readonly x: number; readonly y: number };
  }[]
): CanonicalWireResult {
  const runs = new Map<string, Array<readonly [number, number]>>();
  const overlaps: string[] = [];
  let diagonalCount = 0;
  let segmentCount = 0;

  for (const seg of segments) {
    const x1 = roundCoordHalf(seg.start.x);
    const y1 = roundCoordHalf(seg.start.y);
    const x2 = roundCoordHalf(seg.end.x);
    const y2 = roundCoordHalf(seg.end.y);
    const sameX = Math.abs(x1 - x2) < 1e-4;
    const sameY = Math.abs(y1 - y2) < 1e-4;
    if (sameX === sameY) {
      diagonalCount += 1;
      continue;
    }
    segmentCount += 1;
    const axis: "H" | "V" = sameX ? "V" : "H";
    const fixed = sameX ? x1 : y1;
    const a = sameX ? Math.min(y1, y2) : Math.min(x1, x2);
    const b = sameX ? Math.max(y1, y2) : Math.max(x1, x2);
    const key = `${axis}|${fixed}`;
    const list = runs.get(key) ?? [];
    list.push([a, b]);
    runs.set(key, list);
  }

  const intervals: OrthogonalInterval[] = [];
  const sortedKeys = [...runs.keys()].sort();
  for (const key of sortedKeys) {
    const [axisRaw, fixedRaw] = key.split("|");
    const axis = axisRaw === "V" ? "V" : "H";
    const fixed = Number(fixedRaw);
    const spans = [...runs.get(key)!].sort((u, v) => u[0] - v[0] || u[1] - v[1]);
    const merged: Array<[number, number]> = [];
    for (const [a, b] of spans) {
      const prev = merged[merged.length - 1];
      if (prev && a < prev[1] - 1e-4) {
        overlaps.push(`${axis}@${fixed}: [${prev[0]},${prev[1]}] 与 [${a},${b}] 重叠`);
        if (b > prev[1]) prev[1] = b;
      } else if (prev && Math.abs(a - prev[1]) <= 1e-4) {
        prev[1] = Math.max(prev[1], b);
      } else {
        merged.push([a, b]);
      }
    }
    for (const [start, end] of merged) {
      intervals.push({ axis, fixed, start, end });
    }
  }

  return {
    ok: diagonalCount === 0 && overlaps.length === 0 && intervals.length > 0,
    intervals,
    overlaps,
    diagonalCount,
    segmentCount
  };
}

/** 判定两组正交导线是否在几何覆盖上完全等价（对拆段与方向不敏感） */
export function wireGeometriesEquivalent(
  expected: readonly { readonly start: { readonly x: number; readonly y: number }; readonly end: { readonly x: number; readonly y: number } }[],
  actual: readonly { readonly start: { readonly x: number; readonly y: number }; readonly end: { readonly x: number; readonly y: number } }[]
): boolean {
  const a = canonicalizeOrthogonalWires(expected);
  const b = canonicalizeOrthogonalWires(actual);
  if (!a.ok || !b.ok || a.intervals.length !== b.intervals.length) return false;
  for (let i = 0; i < a.intervals.length; i += 1) {
    const ia = a.intervals[i]!;
    const ib = b.intervals[i]!;
    if (
      ia.axis !== ib.axis ||
      Math.abs(ia.fixed - ib.fixed) > 1e-4 ||
      Math.abs(ia.start - ib.start) > 1e-4 ||
      Math.abs(ia.end - ib.end) > 1e-4
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 追溯单张 `.esch2` 图页中所有常规器件的嵌入 `DEVICE`/`SYMBOL`/`FOOTPRINT` 库来源（`META.source`），
 * 校验缓存短 ID 来源格式、跨库一致性和物料料号/生命周期属性。
 */
export function traceSheetLibraryOrigins(sheet: LoadedSheetFile): SheetOriginTraceReport {
  const attrIndex = buildAttrIndex(sheet.mainDoc);
  let tracedCount = 0;
  const untracedShortIds: string[] = [];
  const mismatches: OriginTraceMismatch[] = [];
  const lifecycleWarnings: OriginLifecycleWarning[] = [];

  for (const rec of sheet.mainDoc.activeList) {
    if (rec.type !== "COMPONENT") continue;
    const role = classifySchComponent(rec, attrIndex, sheet.embeddedDocsByUuid);
    if (role !== "component") continue;

    const ref = getAttrString(attrIndex, rec.id, "Designator") ?? rec.id;
    const compLcsc = getAttrString(attrIndex, rec.id, "Supplier Part");
    const deviceUuid = getAttrString(attrIndex, rec.id, "Device");
    const symbolUuid = getAttrString(attrIndex, rec.id, "Symbol");
    const footprintUuid = getAttrString(attrIndex, rec.id, "Footprint");

    let deviceLibUuid: string | undefined;

    const inspectRef = (kind: "Device" | "Symbol" | "Footprint", uid: string | undefined): string | undefined => {
      if (!uid) return undefined;
      if (UUID32_RE.test(uid)) {
        tracedCount += 1;
        return undefined;
      }
      const meta = readMetaBody(sheet, uid);
      const source = readStr(meta, "source");
      if (source) {
        const m = META_SOURCE_RE.exec(source);
        if (!m?.[1] || !m[2]) {
          mismatches.push({
            ref,
            kind,
            message: `${ref} 的嵌入 ${kind} (${uid}) META.source 格式非法：'${source}'`
          });
          return undefined;
        }
        tracedCount += 1;
        return m[2];
      }
      if (SHORT16_RE.test(uid)) {
        untracedShortIds.push(`${ref}.${kind}:${uid}`);
      }
      return undefined;
    };

    deviceLibUuid = inspectRef("Device", deviceUuid);
    const symbolLibUuid = inspectRef("Symbol", symbolUuid);
    const footprintLibUuid = inspectRef("Footprint", footprintUuid);

    if (deviceLibUuid && symbolLibUuid && deviceLibUuid.toLowerCase() !== symbolLibUuid.toLowerCase()) {
      mismatches.push({
        ref,
        kind: "Symbol",
        message: `${ref} 的嵌入 Symbol 所属库 (${symbolLibUuid}) 与 Device 所属库 (${deviceLibUuid}) 不一致`
      });
    }
    if (deviceLibUuid && footprintLibUuid && deviceLibUuid.toLowerCase() !== footprintLibUuid.toLowerCase()) {
      mismatches.push({
        ref,
        kind: "Footprint",
        message: `${ref} 的嵌入 Footprint 所属库 (${footprintLibUuid}) 与 Device 所属库 (${deviceLibUuid}) 不一致`
      });
    }

    if (deviceUuid) {
      const devMeta = readMetaBody(sheet, deviceUuid);
      const attrs = isRecord(devMeta?.["attributes"]) ? devMeta["attributes"] : undefined;
      const metaLcsc = readStr(attrs, "Supplier Part");
      if (compLcsc && metaLcsc && compLcsc.toUpperCase() !== metaLcsc.toUpperCase()) {
        mismatches.push({
          ref,
          kind: "SupplierPart",
          message: `${ref} 组件立创料号 '${compLcsc}' 与嵌入 DEVICE 属性 '${metaLcsc}' 不一致`
        });
      }
      const partName = readStr(attrs, "LCSC Part Name");
      if (partName && classifyPartLifecycle(partName) === "flagged") {
        lifecycleWarnings.push({
          ref,
          ...(compLcsc || metaLcsc ? { lcsc: compLcsc ?? metaLcsc } : {}),
          partName
        });
      }
    }
  }

  return {
    ok: mismatches.length === 0,
    sheetRelPath: sheet.relPath,
    tracedCount,
    untracedShortIds,
    mismatches,
    lifecycleWarnings
  };
}
