/**
 * LinEDA - 嘉立创官方系统器件库检索与几何解析服务 (library)
 *
 * 通过 `JlcCliService` 无头会话调用官方 Extension API：
 * - `eda.lib_Device.searchByProperties({ supplierId })`（按立创商城 C 编号精确查找）
 * - `eda.lib_Device.search(query)`（按器件名/型号模糊查找）
 * - `eda.lib_Symbol.getGeometry` / `eda.lib_Footprint.getGeometry`（提取官方真实引脚与焊盘坐标）
 *
 * 内置内存级只读缓存，避免同一设计轮次重复拉起客户端检索同一器件；
 * 返回的 `pins` / `pads` 直接兼容 Phase 2 `DesignComponentSpec.customPins` / `customPads`。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  BoundingBox2D,
  DesignPadSpec,
  DesignPinSpec,
  EdaLibraryBatchResolveEntry,
  EdaLibraryBatchSearchEntry,
  EdaLibraryCbbItem,
  EdaLibraryDeviceGeometry,
  EdaLibraryDeviceItem,
  EdaLibrarySearchOptions,
  EdaLibraryService,
  JlcCliService
} from "../contracts/eda.ts";
import { roundCoord } from "../eprj3/units.ts";
import { parseEngineeringValue } from "../design/spec-validator.ts";
import { isRecord, readNum, readStr } from "../shared/guards.ts";
import { classifyPartLifecycle, isOfficialLcscId, PSEUDO_LCSC_RE } from "../shared/part-classification.ts";

export { classifyPartLifecycle, isOfficialLcscId };

function parseBBox(raw: unknown): BoundingBox2D | undefined {
  if (!isRecord(raw)) return undefined;
  const minX = raw["minX"] ?? raw["x1"];
  const minY = raw["minY"] ?? raw["y1"];
  const maxX = raw["maxX"] ?? raw["x2"];
  const maxY = raw["maxY"] ?? raw["y2"];
  if (
    typeof minX === "number" &&
    typeof minY === "number" &&
    typeof maxX === "number" &&
    typeof maxY === "number"
  ) {
    return {
      minX: roundCoord(minX),
      minY: roundCoord(minY),
      maxX: roundCoord(maxX),
      maxY: roundCoord(maxY)
    };
  }
  return undefined;
}

const RATING_ATTR_KEYS = [
  "Tolerance",
  "Voltage Rating",
  "Power(Watts)",
  "Temperature Coefficient",
  "Voltage - Supply",
  "Current Rating",
  "Charge Current - Max",
  "Charging Saturation Voltage",
  "DC Resistance(DCR)",
  "Operating Temperature"
] as const;

function normalizeDeviceItem(raw: unknown): EdaLibraryDeviceItem | null {
  if (!isRecord(raw)) return null;
  const uuid = readStr(raw, "uuid");
  const name = readStr(raw, "name") ?? readStr(raw, "displayTitle") ?? readStr(raw, "title");
  if (!uuid || !name) return null;

  const libraryUuid = readStr(raw, "libraryUuid") ?? "system";
  const other = isRecord(raw["otherProperty"])
    ? raw["otherProperty"]
    : isRecord(raw["attributes"])
      ? raw["attributes"]
      : undefined;
  const symbolObj = isRecord(raw["symbol"]) ? raw["symbol"] : undefined;
  const fpObj = isRecord(raw["footprint"]) ? raw["footprint"] : undefined;
  const model3dObj = isRecord(raw["model3D"])
    ? raw["model3D"]
    : isRecord(raw["model3d"])
      ? raw["model3d"]
      : undefined;

  const supplierId =
    readStr(raw, "supplierId") ??
    (other ? readStr(other, "Supplier Part") ?? readStr(other, "LCSC Part") : undefined);
  const designatorPrefix =
    readStr(raw, "designator") ??
    (other ? readStr(other, "Designator") : undefined);
  const symbolUuid = readStr(raw, "symbolUuid") ?? (symbolObj ? readStr(symbolObj, "uuid") : undefined);
  const symbolName =
    readStr(raw, "symbolName") ??
    (symbolObj ? readStr(symbolObj, "name") ?? readStr(symbolObj, "displayTitle") ?? readStr(symbolObj, "title") : undefined);
  const footprintUuid = readStr(raw, "footprintUuid") ?? (fpObj ? readStr(fpObj, "uuid") : undefined);
  const footprintName =
    readStr(raw, "footprintName") ??
    (fpObj ? readStr(fpObj, "name") ?? readStr(fpObj, "displayTitle") ?? readStr(fpObj, "title") : undefined);
  const model3dUuid = readStr(raw, "model3dUuid") ?? (model3dObj ? readStr(model3dObj, "uuid") : undefined);
  const model3dName =
    readStr(raw, "model3dName") ??
    (model3dObj ? readStr(model3dObj, "name") : undefined) ??
    (other ? readStr(other, "3D Model") ?? readStr(other, "3D Model Title") : undefined);
  const has3DModel =
    typeof raw["has3DModel"] === "boolean"
      ? raw["has3DModel"]
      : Boolean(model3dUuid || (model3dName && model3dName !== "-" && model3dName.toLowerCase() !== "none"));
  const partClass = other
    ? readStr(other, "JLCPCB Part Class") ?? readStr(other, "Part Class") ?? readStr(other, "SMT Type")
    : undefined;
  const isBasic =
    typeof raw["isBasic"] === "boolean"
      ? raw["isBasic"]
      : partClass
        ? /basic|基础/i.test(partClass)
        : undefined;
  const rawStock = raw["stock"] ?? (other ? other["LCSC Stock"] ?? other["Stock"] ?? other["库存"] : undefined);
  const parsedStock = typeof rawStock === "number" ? rawStock
    : typeof rawStock === "string" && rawStock.trim() !== "" ? Number(rawStock.replace(/,/g, "")) : NaN;
  const stock = Number.isFinite(parsedStock) && parsedStock >= 0 ? parsedStock : undefined;
  const manufacturer =
    readStr(raw, "manufacturer") ??
    (other ? readStr(other, "Manufacturer") : undefined);
  const manufacturerPart =
    readStr(raw, "manufacturerPart") ??
    (other ? readStr(other, "Manufacturer Part") : undefined);
  const description = readStr(raw, "description");
  const libraryValue =
    readStr(raw, "libraryValue") ??
    (other ? readStr(other, "Value") : undefined);
  const libraryPartName =
    readStr(raw, "libraryPartName") ??
    (other ? readStr(other, "LCSC Part Name") : undefined);
  const ratingsObj: Record<string, string> = {};
  if (other) {
    for (const key of RATING_ATTR_KEYS) {
      const val = readStr(other, key);
      if (val) ratingsObj[key] = val;
    }
  }
  const hasRatings = Object.keys(ratingsObj).length > 0;
  const lifecycle = classifyPartLifecycle(libraryPartName ?? description);

  return {
    uuid,
    libraryUuid,
    name,
    ...(supplierId ? { supplierId } : {}),
    ...(designatorPrefix ? { designatorPrefix } : {}),
    ...(symbolUuid ? { symbolUuid } : {}),
    ...(symbolName ? { symbolName } : {}),
    ...(footprintUuid ? { footprintUuid } : {}),
    ...(footprintName ? { footprintName } : {}),
    ...(has3DModel || typeof raw["has3DModel"] === "boolean" ? { has3DModel } : {}),
    ...(model3dName ? { model3dName } : {}),
    ...(model3dUuid ? { model3dUuid } : {}),
    ...(isBasic !== undefined ? { isBasic } : {}),
    ...(stock !== undefined ? { stock } : {}),
    ...(manufacturer ? { manufacturer } : {}),
    ...(manufacturerPart ? { manufacturerPart } : {}),
    ...(description ? { description } : {}),
    ...(libraryValue ? { libraryValue } : {}),
    ...(libraryPartName ? { libraryPartName } : {}),
    ...(lifecycle !== "unknown" ? { lifecycle } : {}),
    ...(hasRatings ? { ratings: ratingsObj } : {})
  };
}

function normalizeSymbolPins(rawSymbol: unknown): readonly DesignPinSpec[] {
  if (!isRecord(rawSymbol) || !Array.isArray(rawSymbol["pins"])) {
    return [];
  }
  const pins: DesignPinSpec[] = [];
  for (const item of rawSymbol["pins"]) {
    if (!isRecord(item)) continue;
    const numberVal = item["number"] ?? item["pinNumber"] ?? item["num"];
    const nameVal = item["name"] ?? item["pinName"] ?? numberVal;
    if (numberVal === undefined || numberVal === null) continue;
    const rotation = typeof item["rotation"] === "number" ? item["rotation"] : undefined;
    const length = typeof item["length"] === "number" ? item["length"] : undefined;
    pins.push({
      number: String(numberVal).trim(),
      name: String(nameVal ?? numberVal).trim(),
      x: roundCoord(readNum(item, "x")),
      y: roundCoord(readNum(item, "y")),
      ...(rotation !== undefined ? { rotation: roundCoord(rotation) } : {}),
      ...(length !== undefined ? { length: roundCoord(length) } : {})
    });
  }
  return pins;
}

function normalizeFootprintPads(rawFp: unknown): readonly DesignPadSpec[] {
  if (!isRecord(rawFp) || !Array.isArray(rawFp["pads"])) {
    return [];
  }
  const pads: DesignPadSpec[] = [];
  for (const item of rawFp["pads"]) {
    if (!isRecord(item)) continue;
    const numVal = item["number"] ?? item["num"] ?? item["padNumber"];
    if (numVal === undefined || numVal === null) continue;
    const x = typeof item["x"] === "number" ? item["x"] : readNum(item, "centerX");
    const y = typeof item["y"] === "number" ? item["y"] : readNum(item, "centerY");
    const width = readNum(item, "width", 20);
    const height = readNum(item, "height", 20);
    const rawAngle =
      typeof item["padAngle"] === "number" && Number.isFinite(item["padAngle"])
        ? item["padAngle"]
        : typeof item["rotation"] === "number" && Number.isFinite(item["rotation"])
          ? item["rotation"]
          : typeof item["relativeAngle"] === "number" && Number.isFinite(item["relativeAngle"])
            ? item["relativeAngle"]
            : 0;
    const padAngleDeg = ((rawAngle % 360) + 360) % 360;
    const layerId = typeof item["layerId"] === "number" ? item["layerId"] : undefined;
    const holeDiameter =
      typeof item["holeDiameter"] === "number" && item["holeDiameter"] > 0
        ? item["holeDiameter"]
        : undefined;
    const shapeRaw = readStr(item, "shape");
    const shape =
      shapeRaw === "RECT" || shapeRaw === "OVAL" || shapeRaw === "ELLIPSE" || shapeRaw === "POLYGON"
        ? shapeRaw
        : undefined;

    pads.push({
      number: String(numVal).trim(),
      x: roundCoord(x),
      y: roundCoord(y),
      width: roundCoord(width),
      height: roundCoord(height),
      ...(padAngleDeg !== 0 ? { padAngleDeg } : {}),
      ...(layerId !== undefined ? { layerId } : {}),
      ...(holeDiameter !== undefined ? { holeDiameter: roundCoord(holeDiameter) } : {}),
      ...(shape ? { shape } : {})
    });
  }
  return pads;
}

const LIB_WARMUP_HELPER = `
async function tryWait(fn, attempts = 8, delayMs = 600) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw last;
}
let __fuzzyWarmed = false;
async function waitSystemLib() {
  const sys = await tryWait(async () => {
    const u = await eda.lib_LibrariesList.getSystemLibraryUuid();
    if (!u) throw new Error("system library uuid not ready");
    return u;
  }, 10, 600);
  await eda.lib_LibrariesList.getAllLibrariesList().catch(() => {});
  return sys;
}
async function ensureFuzzyWarm(sys) {
  if (__fuzzyWarmed) return;
  __fuzzyWarmed = true;
  await tryWait(
    () => eda.lib_Device.searchByProperties({ supplierId: 'C7950' }, sys, undefined, undefined, 1, 1),
    4,
    500
  ).catch(() => {});
}
async function fuzzySearch(query, sys, limit, page) {
  try {
    return await eda.lib_Device.search(query, sys, undefined, undefined, limit, page);
  } catch (e) {
    await ensureFuzzyWarm(sys);
    return await tryWait(() => eda.lib_Device.search(query, sys, undefined, undefined, limit, page), 5, 600);
  }
}
function mapDeviceSummary(d, sys, fpMeta) {
  if (!d) return null;
  const attrs = d.otherProperty || d.attributes || {};
  const partClass = String(attrs['JLCPCB Part Class'] || attrs['Part Class'] || attrs['SMT Type'] || '');
  const m3d = (fpMeta && fpMeta.model3D) || d.model3D || null;
  const m3dAttr = attrs['3D Model'] || attrs['3D Model Title'] || null;
  const model3dName = (m3d && m3d.name) || (typeof m3dAttr === 'string' && m3dAttr.trim() && m3dAttr !== '-' ? m3dAttr.trim() : null);
  const model3dUuid = (m3d && m3d.uuid) || null;
  return {
    uuid: d.uuid,
    libraryUuid: sys,
    name: d.name || d.displayTitle || d.title,
    supplierId: attrs['Supplier Part'] || attrs['LCSC Part'] || d.supplierId || null,
    designator: attrs.Designator || d.designator || null,
    symbolUuid: (d.symbol && d.symbol.uuid) || d.symbolUuid || null,
    symbolName: d.symbolName || (d.symbol && (d.symbol.name || d.symbol.displayTitle || d.symbol.title)) || null,
    footprintUuid: (d.footprint && d.footprint.uuid) || d.footprintUuid || null,
    footprintName: d.footprintName || (d.footprint && (d.footprint.name || d.footprint.displayTitle || d.footprint.title)) || null,
    has3DModel: Boolean(model3dUuid || model3dName),
    model3dName: model3dName,
    model3dUuid: model3dUuid,
    isBasic: partClass ? /basic|基础/i.test(partClass) : undefined,
    stock: (() => {
      const s = attrs['LCSC Stock'] ?? attrs['Stock'] ?? attrs['Stock Number'] ?? attrs['库存'] ?? attrs['库存数量'] ?? d.stock ?? d.stockCount ?? d.lcscStock ?? d.inventory ?? d.lcscInventory;
      const n = s !== undefined && s !== null && String(s).trim() !== '' ? Number(String(s).replace(/,/g, '')) : NaN;
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    })(),
    manufacturer: attrs.Manufacturer || d.manufacturer || null,
    manufacturerPart: attrs['Manufacturer Part'] || d.manufacturerPart || null,
    description: d.description || null
  };
}
async function batchSearchLcscOfficial(wdEntries) {
  if (!wdEntries.length || !eda.lib_Device || typeof eda.lib_Device.batchSearchDevices !== 'function') {
    return null;
  }
  try {
    const groups = await eda.lib_Device.batchSearchDevices({
      uid: 'lcsc',
      queries: wdEntries.map((e) => ({ wd: e.wd, limit: e.limit, offset: e.offset || 0 }))
    });
    if (!Array.isArray(groups)) return null;
    const byWd = new Map();
    for (const g of groups) {
      if (g && typeof g.wd === 'string' && Array.isArray(g.devices)) {
        byWd.set(g.wd, g.devices);
      }
    }
    return byWd;
  } catch (e) {
    return null;
  }
}
`;

const SEARCH_DEVICE_SCRIPT = `
${LIB_WARMUP_HELPER}
const sys = await waitSystemLib();
const { lcsc, query, preferBasic, limit, page } = __CLI__.args;
const effLimit = Math.min(24, Math.max((limit || 6) * 3, 12));
const offset = Math.max(0, ((page || 1) - 1) * (limit || 6));
let items = [];
if (lcsc) {
  items = await tryWait(() => eda.lib_Device.searchByProperties({ supplierId: lcsc }, sys, undefined, undefined, limit, page), 5, 600).catch(() => []);
  if ((!items || !items.length) && typeof eda.lib_Device.getByLcscIds === 'function') {
    const byId = await tryWait(() => eda.lib_Device.getByLcscIds(lcsc, sys, true), 4, 500).catch(() => []);
    items = Array.isArray(byId) ? byId : (byId ? [byId] : []);
  }
}
if ((!items || !items.length) && query) {
  const wdPrimary = preferBasic && !/\\b(basic|基础)\\b/i.test(query) ? query + ' basic' : query;
  const wdList = wdPrimary !== query
    ? [{ wd: wdPrimary, limit: effLimit, offset }, { wd: query, limit: effLimit, offset }]
    : [{ wd: query, limit: effLimit, offset }];
  const byWd = await batchSearchLcscOfficial(wdList);
  if (byWd) {
    const primaryHits = byWd.get(wdPrimary) || [];
    const fallbackHits = wdPrimary !== query ? (byWd.get(query) || []) : [];
    const seen = new Set();
    items = [...primaryHits, ...fallbackHits].filter((d) => {
      const attrs = d.otherProperty || d.attributes || {};
      const key = d.uuid || String(attrs['Supplier Part'] || attrs['LCSC Part'] || d.supplierId || '') + '|' + String(d.name || d.displayTitle || d.title || '');
      if (!key || key === '|') return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  if (!items || !items.length) {
    const basicHits = wdPrimary !== query ? await fuzzySearch(wdPrimary, sys, effLimit, page || 1).catch(() => []) : [];
    const generalHits = basicHits.length < effLimit ? await fuzzySearch(query, sys, effLimit, page || 1) : [];
    const seen = new Set();
    items = [...(basicHits || []), ...(generalHits || [])].filter((d) => {
      const attrs = d.otherProperty || d.attributes || {};
      const key = d.uuid || String(attrs['Supplier Part'] || attrs['LCSC Part'] || d.supplierId || '') + '|' + String(d.name || d.displayTitle || d.title || '');
      if (!key || key === '|') return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!items.length) {
      const relaxed = String(query).replace(/(?:立创|现货|基础库|扩展库|立式贴片|立贴|卧贴|直插|贴片|针座|拨动开关)/g, ' ').replace(/\\s+/g, ' ').trim();
      if (relaxed && relaxed !== query && relaxed.length >= 3) {
        items = await fuzzySearch(relaxed, sys, effLimit, page || 1).catch(() => []);
      }
    }
  }
}
return (items || []).map((d) => mapDeviceSummary(d, sys, null)).filter(Boolean);
`;

const BATCH_SEARCH_DEVICE_SCRIPT = `
${LIB_WARMUP_HELPER}
const sys = await waitSystemLib();
const queries = Array.isArray(__CLI__.args && __CLI__.args.searchQueries) ? __CLI__.args.searchQueries : [];
const out = new Array(queries.length).fill(null).map(() => []);

// 1. 优先用 v4.1.103+ 官方 AI 批量选型接口 batchSearchDevices({ uid: 'lcsc' }) 一次并发查询全部关键字（锁死立创官方系统库）
const kwEntries = [];
const kwMeta = [];
for (let i = 0; i < queries.length; i += 1) {
  const q = queries[i] || {};
  if (q.lcsc || !q.query) continue;
  const fetchLimit = Math.min(24, Math.max((q.limit || 4) * 3, 12));
  const offset = Math.max(0, ((q.page || 1) - 1) * (q.limit || 4));
  const wdPrimary = q.preferBasic && !/\\b(basic|基础)\\b/i.test(q.query) ? q.query + ' basic' : q.query;
  kwEntries.push({ wd: wdPrimary, limit: fetchLimit, offset });
  if (wdPrimary !== q.query) {
    kwEntries.push({ wd: q.query, limit: fetchLimit, offset });
  }
  kwMeta.push({ index: i, wdPrimary, wdFallback: q.query, fetchLimit, page: q.page || 1 });
}
const batchMap = kwEntries.length > 0 ? await batchSearchLcscOfficial(kwEntries) : null;
if (batchMap) {
  for (const m of kwMeta) {
    const primaryHits = batchMap.get(m.wdPrimary) || [];
    const fallbackHits = m.wdPrimary !== m.wdFallback ? (batchMap.get(m.wdFallback) || []) : [];
    const seen = new Set();
    const chosen = [...primaryHits, ...fallbackHits].filter((d) => {
      const attrs = d.otherProperty || d.attributes || {};
      const key = d.uuid || String(attrs['Supplier Part'] || attrs['LCSC Part'] || d.supplierId || '') + '|' + String(d.name || d.displayTitle || d.title || '');
      if (!key || key === '|') return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (chosen.length > 0) {
      out[m.index] = chosen.map((d) => mapDeviceSummary(d, sys, null)).filter(Boolean);
    }
  }
}

// 2. 处理精确 LCSC C 编号查询，及对 batchSearchDevices 不可用或未命中的关键字做旧版回退
for (let i = 0; i < queries.length; i += 1) {
  if (out[i] && out[i].length > 0) continue;
  const q = queries[i] || {};
  const { lcsc, query, limit, page } = q;
  const fetchLimit = Math.min(24, Math.max((limit || 4) * 3, 12));
  try {
    let items = [];
    if (lcsc) {
      items = await tryWait(() => eda.lib_Device.searchByProperties({ supplierId: lcsc }, sys, undefined, undefined, limit || 4, page || 1), 5, 600).catch(() => []);
      if ((!items || !items.length) && typeof eda.lib_Device.getByLcscIds === 'function') {
        const byId = await tryWait(() => eda.lib_Device.getByLcscIds(lcsc, sys, true), 4, 500).catch(() => []);
        items = Array.isArray(byId) ? byId : (byId ? [byId] : []);
      }
    }
    if ((!items || !items.length) && query) {
      const wdPrimary = q.preferBasic && !/\\b(basic|基础)\\b/i.test(query) ? query + ' basic' : query;
      const basicHits = wdPrimary !== query ? await fuzzySearch(wdPrimary, sys, fetchLimit, page || 1).catch(() => []) : [];
      const generalHits = basicHits.length < fetchLimit ? await fuzzySearch(query, sys, fetchLimit, page || 1) : [];
      const seen = new Set();
      items = [...(basicHits || []), ...(generalHits || [])].filter((d) => {
        const attrs = d.otherProperty || d.attributes || {};
        const key = d.uuid || String(attrs['Supplier Part'] || attrs['LCSC Part'] || d.supplierId || '') + '|' + String(d.name || d.displayTitle || d.title || '');
        if (!key || key === '|') return true;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (!items.length) {
        const relaxed = String(query).replace(/(?:立创|现货|基础库|扩展库|立式贴片|立贴|卧贴|直插|贴片|针座|拨动开关)/g, ' ').replace(/\\s+/g, ' ').trim();
        if (relaxed && relaxed !== query && relaxed.length >= 3) {
          items = await fuzzySearch(relaxed, sys, fetchLimit, page || 1).catch(() => []);
        }
      }
    }
    out[i] = (items || []).map((d) => mapDeviceSummary(d, sys, null)).filter(Boolean);
  } catch (e) {
    out[i] = [];
  }
}
return out;
`;

const RESOLVE_GEOMETRY_SCRIPT = `
${LIB_WARMUP_HELPER}
const sys = await waitSystemLib();
const { lcsc, name, subPartName } = __CLI__.args;
let items = [];
if (lcsc) {
  items = await tryWait(() => eda.lib_Device.searchByProperties({ supplierId: lcsc }, sys, undefined, undefined, 5, 1), 5, 600).catch(() => []);
  if ((!items || !items.length) && typeof eda.lib_Device.getByLcscIds === 'function') {
    const byId = await tryWait(() => eda.lib_Device.getByLcscIds(lcsc, sys, true), 4, 500).catch(() => []);
    items = Array.isArray(byId) ? byId : (byId ? [byId] : []);
  }
}
if ((!items || !items.length) && name) {
  const byWd = await batchSearchLcscOfficial([{ wd: name, limit: 10, offset: 0 }]);
  if (byWd && byWd.get(name) && byWd.get(name).length > 0) {
    items = byWd.get(name);
  } else {
    items = await fuzzySearch(name, sys, 10, 1);
  }
}
const exact = (items || []).find((x) => name && String(x.name || x.displayTitle || x.title || '').toLowerCase() === String(name).toLowerCase());
const d = exact || (items && items[0]) || null;
if (!d) {
  return { notFound: true };
}
const symUuid = (d.symbol && d.symbol.uuid) || d.symbolUuid;
const fpUuid = (d.footprint && d.footprint.uuid) || d.footprintUuid;
const sym = symUuid ? await tryWait(() => eda.lib_Symbol.getGeometry(symUuid, sys, subPartName), 4, 500) : null;
const fp = fpUuid ? await tryWait(() => eda.lib_Footprint.getGeometry(fpUuid, sys), 4, 500) : null;
const fpMeta = fpUuid && eda.lib_Footprint && typeof eda.lib_Footprint.get === 'function'
  ? await eda.lib_Footprint.get(fpUuid, sys).catch(() => null)
  : null;
return {
  device: mapDeviceSummary(d, sys, fpMeta),
  symbol: sym,
  footprint: fp
};
`;

const BATCH_RESOLVE_GEOMETRY_SCRIPT = `
${LIB_WARMUP_HELPER}
const sys = await waitSystemLib();
const queries = Array.isArray(__CLI__.args && __CLI__.args.queries) ? __CLI__.args.queries : [];
const out = [];
for (const q of queries) {
  const try2 = (fn) => tryWait(fn, 5, 500);
  const { lcsc, name, subPartName } = q || {};
  try {
    let items = [];
    if (lcsc) {
      items = await try2(() => eda.lib_Device.searchByProperties({ supplierId: lcsc }, sys, undefined, undefined, 5, 1)).catch(() => []);
      if ((!items || !items.length) && typeof eda.lib_Device.getByLcscIds === 'function') {
        const byId = await try2(() => eda.lib_Device.getByLcscIds(lcsc, sys, true)).catch(() => []);
        items = Array.isArray(byId) ? byId : (byId ? [byId] : []);
      }
    }
    if ((!items || !items.length) && name) {
      const byWd = await batchSearchLcscOfficial([{ wd: name, limit: 10, offset: 0 }]);
      if (byWd && byWd.get(name) && byWd.get(name).length > 0) {
        items = byWd.get(name);
      } else {
        items = await fuzzySearch(name, sys, 10, 1);
      }
    }
    const exact = (items || []).find((x) => name && String(x.name || x.displayTitle || x.title || '').toLowerCase() === String(name).toLowerCase());
    const d = exact || (items && items[0]) || null;
    if (!d) {
      out.push({ notFound: true });
      continue;
    }
    const symUuid = (d.symbol && d.symbol.uuid) || d.symbolUuid;
    const fpUuid = (d.footprint && d.footprint.uuid) || d.footprintUuid;
    const sym = symUuid ? await try2(() => eda.lib_Symbol.getGeometry(symUuid, sys, subPartName)) : null;
    const fp = fpUuid ? await try2(() => eda.lib_Footprint.getGeometry(fpUuid, sys)) : null;
    const fpMeta = fpUuid && eda.lib_Footprint && typeof eda.lib_Footprint.get === 'function'
      ? await eda.lib_Footprint.get(fpUuid, sys).catch(() => null)
      : null;
    out.push({
      device: mapDeviceSummary(d, sys, fpMeta),
      symbol: sym,
      footprint: fp
    });
  } catch (err) {
    out.push({ error: err && err.message ? String(err.message) : String(err) });
  }
}
return out;
`;

const passivePair = /^(\d+(?:\.\d+)?)\s*([kKMm]?(?:Ω|ohms?)?|[Rr]|[uµμnp]F)\s+(0201|0402|0603|0805|1206|1210)(?:\s+(电阻|电容))?$/i;
const passiveSizeRe = /\b(0201|0402|0603|0805|1206|1210)\b/;
const passiveValueRe = /\b\d+(?:\.\d+)?\s*(?:[uµμnp]f|[km]?\s*(?:ohms?|Ω)|[kmr])(?=$|\s|%|v\b)/i;
const passiveNameError = "阻容值与封装不是唯一型号。请用 eda_lib_search 检索并核对实际值和封装，再以 lcsc 解析。";

function isPassiveLikeQuery(query: string): boolean {
  return passivePair.test(query) || (passiveSizeRe.test(query) && passiveValueRe.test(query));
}

const ENGLISH_LED_COLOR_MAP: readonly (readonly [RegExp, string])[] = [
  [/\bred\b/i, "红光"],
  [/\bgreen\b/i, "绿光"],
  [/\b(?:yellow|amber)\b/i, "黄光"],
  [/\bblue\b/i, "蓝光"],
  [/\bwhite\b/i, "白光"]
];

export function passiveSearchKeyword(query: string): string {
  const pair = passivePair.exec(query);
  if (pair) {
    const [, value, unit, size, kind] = pair;
    if (/f$/i.test(unit!)) {
      return kind === "电阻" ? query : `${value}${unit!.replace(/[µμU]/g, "u")} ${size}`;
    }
    if (kind === "电容") return query;
    const scale = unit!.replace(/Ω|ohms?$/i, "");
    if (scale === "M") return `CR${size} ${value}M`;
    return `${value}${scale || "R"} ${size}`;
  }
  // 英文贴片 LED 查询（如 "0603 red LED" / "LED 0603 yellow"）在立创中文库召回率低，规范为高召回中文关键词；已有中文色名保持原样
  const trimmed = query.trim();
  if (/\bled\b/i.test(trimmed) && !/[\u4e00-\u9fa5]/.test(trimmed)) {
    const smdSize = /\b(0402|0603|0805|1206)\b/.exec(trimmed)?.[1];
    const colorHit = ENGLISH_LED_COLOR_MAP.find(([re]) => re.test(trimmed))?.[1];
    if (smdSize && colorHit && !/^[A-Z]{2,5}[-_]\d/i.test(trimmed)) {
      return `发光二极管 ${smdSize} ${colorHit}`;
    }
  }
  return query;
}

/**
 * 对嘉立创系统库原始检索结果做工程质量与相关性排序：
 * - 优先保留有立创商城 C 编号（supplierId）、同时具备真实 symbol 与 footprint 的器件；
 * - 型号精确/前缀匹配、封装关键字匹配、带完整电气参数描述者高分前置；
 * - 有效避免模糊搜索时第 1 条冒出个人残缺器件或非目标衍生型号（如 TPS54202 -> TPS542021）。
 */
export function rankAndFilterLibraryItems(
  items: readonly EdaLibraryDeviceItem[],
  options: {
    readonly lcsc?: string | undefined;
    readonly query?: string | undefined;
    readonly preferredFootprint?: string | undefined;
    readonly requireFootprintMatch?: boolean | undefined;
    readonly requireLcsc?: boolean | undefined;
    readonly limit: number;
  }
): readonly EdaLibraryDeviceItem[] {
  const qLower = (options.query ?? "").trim().toLowerCase();
  const qTokens = qLower
    .split(/[\s,，/_]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const lcscUpper = options.lcsc?.trim().toUpperCase();
  const fpPref = options.preferredFootprint?.trim().toLowerCase();
  const queryFpTokens = qTokens.filter((t) =>
    /^(0402|0603|0805|1206|1210|sot-?23|sot-?223|sop-?\d+|soic-?\d+|qfn-?\d+|lqfp-?\d+|to-?252|sma|smb|smc|sod-?\d+)$/i.test(
      t
    )
  );
  const query = options.query?.trim() ?? "";
  const size = /\b(0201|0402|0603|0805|1206|1210)\b/.exec(query)?.[1];
  const valueQuery = query.replace(/\b(0201|0402|0603|0805|1206|1210)\b/, "").replace(/\s+电阻$/, "").trim();
  const cap = /\b\d+(?:\.\d+)?\s*[uµμnp]f\b/i.exec(valueQuery);
  const res = /\b\d+(?:\.\d+)?\s*(?:[km]\s*(?:ohms?|Ω)?|ohms?|Ω|r)(?=$|\s)/i.exec(valueQuery);
  const isCapQuery = !!cap;
  const isResQuery = !cap && (!!res || (!!size && /^\d+(?:\.\d+)?$/.test(valueQuery)));
  const isLedQuery = /(?:\bled\b|发光二极管|白光|红光|绿光|蓝光|黄光|黄色|红色|绿色|蓝色|\bLTST[-_])/i.test(query);
  const colors = [
    /白色?|白光|(?:^|[^a-z])white(?![a-z])/i,
    /绿色?|绿光|(?:^|[^a-z])green(?![a-z])/i,
    /红色?|红光|(?:^|[^a-z])red(?![a-z])/i,
    /黄色?|黄光|琥珀|(?:^|[^a-z])(?:yellow|amber)(?![a-z])/i,
    /蓝色?|蓝光|(?:^|[^a-z])blue(?![a-z])/i,
    /全彩|RGB/i
  ];
  const requestedColors = isLedQuery ? colors.filter((color) => color.test(query)) : [];
  const numeric = (s: string) => parseEngineeringValue(s.replace(/\s/g, "").replace(/[μµU]/g, "u").replace(/ω/gi, "Ω"));
  const requested = numeric(cap?.[0] ?? res?.[0] ?? valueQuery);

  // 去重（按 uuid 或 supplierId+name）
  const seen = new Set<string>();
  const deduped: EdaLibraryDeviceItem[] = [];
  for (const item of items) {
    const key = item.uuid || `${item.supplierId ?? ""}|${item.name}`;
    if (lcscUpper && item.supplierId?.trim().toUpperCase() !== lcscUpper) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  const pool = options.requireLcsc === true
    ? deduped.filter((it) => isOfficialLcscId(it.supplierId))
    : deduped;

  const scoreItem = (it: EdaLibraryDeviceItem): number => {
    let score = 0;
    const nameLower = it.name.toLowerCase();
    const fpLower = (it.footprintName ?? "").toLowerCase();
    const descLower = (it.description ?? "").toLowerCase();
    const sid = it.supplierId?.trim().toUpperCase() ?? "";

    // 1. 立创商城真实 C 编号（剔除 C99xxxxxxx 社区伪编号）、基础库与完整符号/封装/3D模型绑定
    if (isOfficialLcscId(sid)) {
      score += 40;
      if (lcscUpper && sid === lcscUpper) score += 200;
    } else if (PSEUDO_LCSC_RE.test(sid)) {
      score -= 90;
    } else {
      score -= 30;
    }
    if (it.isBasic === true) score += 120;
    // 0 库存强降权必须压过 isBasic(+120)，避免 0 库存基础库（如 C96446/C23182）排在现货扩展库之前
    if (it.stock === 0) score -= 260;
    else if (typeof it.stock === "number" && it.stock > 0) score += it.stock >= 100 ? 25 : 10;
    if (it.has3DModel === true) score += 18;
    if (it.symbolUuid || it.symbolName) score += 15;
    else score -= 40;
    if (it.footprintUuid || it.footprintName) score += 20;
    else score -= 50;
    if (it.description && it.description.trim().length > 6) score += 8;

    // 2. 型号名称精确/边界匹配（防止 TPS54202 被 TPS542021 抢占第 1 位）
    if (qLower) {
      if (nameLower === qLower) {
        score += 120;
      } else if (nameLower.startsWith(qLower)) {
        const nextChar = nameLower[qLower.length] ?? "";
        // 后接字母（如 TPS54202DDCR）优于后接数字（如 TPS542021DDCR 属于不同衍生芯片）
        score += /\d/.test(nextChar) ? 20 : 85;
      } else if (nameLower.includes(qLower)) {
        score += 45;
      }
      for (const tok of qTokens) {
        if (nameLower.includes(tok)) score += 14;
        else if (descLower.includes(tok) || fpLower.includes(tok)) score += 10;
      }
    }

    // 3. 封装偏好匹配
    if (fpPref) {
      const fpNorm = fpPref.replace(/[^a-z0-9]/g, "");
      const itFpNorm = fpLower.replace(/[^a-z0-9]/g, "");
      if (itFpNorm === fpNorm) score += 65;
      else if (itFpNorm.includes(fpNorm) || fpLower.includes(fpPref)) score += 45;
      else score -= 15;
    }
    for (const qfp of queryFpTokens) {
      const n = qfp.replace(/[^a-z0-9]/g, "");
      if (fpLower.replace(/[^a-z0-9]/g, "").includes(n)) score += 35;
    }

    // 3.5 通用贴片阻容搜索降噪：查询包含 0402/0603/0805/1206 与容值/阻值时，优先标准 MLCC/贴片电阻，抑制电解电容与 U? 异常前缀
    const smdChipMatch = /\b(0402|0603|0805|1206)\b/i.exec(qLower);
    if (smdChipMatch) {
      const code = smdChipMatch[1]!.toLowerCase();
      if (fpLower === `c${code}` || fpLower === `r${code}` || fpLower.includes(code)) {
        score += 45;
      } else if (/cap-smd_bd|cap-th|elec|radial/i.test(fpLower)) {
        score -= 80;
      }
    }
    if (isCapQuery && it.designatorPrefix) {
      const pref = it.designatorPrefix.trim().toUpperCase();
      if (pref.startsWith("C")) score += 20;
      else if (pref.startsWith("U")) score -= 45;
    }
    if (isResQuery && it.designatorPrefix) {
      const pref = it.designatorPrefix.trim().toUpperCase();
      if (pref.startsWith("R")) score += 20;
      else if (pref.startsWith("U")) score -= 45;
    }

    // 4. 惩罚停产/不推荐新设计描述、未显式要求时的车规/旧版冷门后缀（如 TLC555QDRG4），优先商用常备编带后缀（如 IDR/CDR/DR）
    if (/(?:停产|不推荐新设计|\bnrnd\b|\bobsolete\b|\bdiscontinued\b|\bend of life\b)/i.test(descLower)) {
      score -= 120;
    }
    const wantsAutomotiveOrLegacy = /(?:车规|automotive|[-_\s]q1\b|qdr|qdg|g4\b|e4\b)/i.test(qLower);
    const partId = (it.manufacturerPart ?? it.name).trim();
    if (!wantsAutomotiveOrLegacy && partId.length >= 5) {
      if (/(?:qdr|qdg|qdbv|qpw)g?4?$|[-_]q1\b|(?:dr|dg|pw|dbv)[ge]4$/i.test(partId)) {
        score -= 35;
      } else if (!/q(?:dr|dg|d|sr|tr)$/i.test(partId) && /(?:idr|cdr|dr|sr|tr)$/i.test(partId)) {
        score += 12;
      }
    }

    // 5. 惩罚超长非规范中文拼接名称（多为非标个人库条目）
    if (it.name.length > 42) score -= 15;
    return score;
  };

  const passiveRelevant = (item: EdaLibraryDeviceItem): boolean => {
    const prefix = item.designatorPrefix?.trim().toUpperCase() ?? "";
    const footprint = (item.footprintName ?? "").trim();
    if (size && footprint && !footprint.includes(size)) return false;
    if (isLedQuery) {
      const label = [item.name, footprint, item.symbolName, item.description].join(" ");
      if (requestedColors.length === 1) {
        const colorLabel = /发光颜色[:：]\s*([^,，;；\s]+)/.exec(item.description ?? "")?.[1] ??
          [item.name, footprint, item.symbolName, item.model3dName].join(" ");
        if (!requestedColors[0]!.test(colorLabel) && colors.some((color) => color.test(colorLabel))) return false;
      }
      return /LED|发光二极管/i.test(label) && !/^(?:C|R)\d{4}|^CONN[-_]/i.test(footprint);
    }
    const declared = (isCapQuery ? /容值[:：]\s*([\d.]+\s*[uµμnp]F)/i :
      /阻值[:：]\s*([\d.]+\s*[kM]?\s*(?:Ω|ohms?))/i).exec(item.description ?? "");
    const actual = declared ? numeric(declared[1]!) : undefined;
    if (requested !== undefined && actual !== undefined &&
        Math.abs(actual - requested) > Math.abs(requested) * 1e-6) return false;
    if (isCapQuery) {
      return prefix.startsWith("C") || /^c(0201|0402|0603|0805|1206|1210)/i.test(footprint);
    }
    if (isResQuery) {
      return prefix.startsWith("R") || /^r\d{4}/i.test(footprint);
    }
    return true;
  };
  const relevantPool = (isCapQuery || isResQuery || isLedQuery) ? pool.filter(passiveRelevant) : pool;
  const footprintMatched = options.requireFootprintMatch && fpPref
    ? relevantPool.filter((item) => (item.footprintName ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "") === fpPref.replace(/[^a-z0-9]/g, ""))
    : relevantPool;
  return [...footprintMatched]
    .map((item, idx) => ({ item, idx, score: scoreItem(item) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
    .slice(0, Math.max(1, options.limit))
    .map((x) => x.item);
}

export interface EdaLibraryServiceOptions {
  /** 可选：LCSC 器件几何持久化磁盘缓存路径（跨会话/断点续跑复用，免去重复拉起客户端或重填 customPins/customPads） */
  readonly cacheFilePath?: string | undefined;
}

function isValidCachedGeometry(raw: unknown): raw is EdaLibraryDeviceGeometry {
  if (!isRecord(raw)) return false;
  if (!isRecord(raw["device"])) return false;
  if (typeof raw["device"]["uuid"] !== "string" || typeof raw["device"]["name"] !== "string") {
    return false;
  }
  return Array.isArray(raw["pins"]) && Array.isArray(raw["pads"]);
}

export function createEdaLibraryService(
  cli: JlcCliService,
  options?: EdaLibraryServiceOptions
): EdaLibraryService {
  const geometryCache = new Map<string, EdaLibraryDeviceGeometry>();
  const searchCache = new Map<string, readonly EdaLibraryDeviceItem[]>();
  const cacheFilePath = options?.cacheFilePath?.trim() || undefined;

  // 启动时按需加载持久化 LCSC 几何缓存（version: 2 含 stock/lifecycle/libraryValue；自动淘汰旧版缺库存字段的 v1 缓存）
  const BOM_ZERO_STOCK_TTL_MS = 24 * 60 * 60 * 1000;
  if (cacheFilePath && existsSync(cacheFilePath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(cacheFilePath, "utf-8"));
      if (isRecord(parsed) && parsed["version"] === 2 && isRecord(parsed["entries"])) {
        const now = Date.now();
        for (const [k, v] of Object.entries(parsed["entries"])) {
          const requested = k.split("|", 1)[0];
          if (isValidCachedGeometry(v) && (!requested || v.device.supplierId?.toUpperCase() === requested)) {
            const rawUpdatedAt = isRecord(v) && typeof v["stockUpdatedAt"] === "number" ? v["stockUpdatedAt"] : undefined;
            const staleZeroStock = v.device.stock === 0 && rawUpdatedAt !== undefined && now - rawUpdatedAt > BOM_ZERO_STOCK_TTL_MS;
            if (staleZeroStock) {
              const { stock: _expiredStock, ...deviceRest } = v.device;
              geometryCache.set(k, { ...v, device: deviceRest, fromCache: true });
            } else {
              geometryCache.set(k, { ...v, fromCache: true });
            }
          }
        }
      }
    } catch {
      // 忽略损坏缓存文件，后续正常重新解析并覆写
    }
  }

  const persistGeometryCache = (): void => {
    if (!cacheFilePath) return;
    try {
      mkdirSync(dirname(cacheFilePath), { recursive: true });
      const entries: Record<string, EdaLibraryDeviceGeometry> = {};
      for (const [k, v] of geometryCache.entries()) {
        entries[k] = { ...v, fromCache: true };
      }
      writeFileSync(
        cacheFilePath,
        `${JSON.stringify({ version: 2, updatedAt: new Date().toISOString(), entries }, null, 2)}\n`,
        "utf-8"
      );
    } catch {
      // 磁盘缓存写失败不阻断主流程
    }
  };

  const makeSearchCacheKey = (
    lcsc: string | undefined,
    query: string | undefined,
    preferredFootprint: string | undefined,
    requireLcsc: boolean,
    preferBasic: boolean,
    requireFootprintMatch: boolean,
    limit: number,
    page: number
  ): string =>
    `${lcsc ?? ""}|${query ?? ""}|${(preferredFootprint ?? "").toLowerCase()}|${requireFootprintMatch ? "1" : "0"}|${requireLcsc ? "1" : "0"}|${preferBasic ? "1" : "0"}|${limit}|${page}`;

  const parseRawGeometry = (
    raw: unknown,
    cacheKey: string,
    subPartName: string | undefined,
    fallbackLabel: string
  ): EdaLibraryDeviceGeometry => {
    if (!isRecord(raw) || raw["notFound"] === true) {
      throw new Error(`在嘉立创官方系统库中未找到器件 '${fallbackLabel}'`);
    }
    if (typeof raw["error"] === "string" && raw["error"].trim() !== "") {
      throw new Error(raw["error"]);
    }
    const device = normalizeDeviceItem(raw["device"]);
    if (!device) {
      throw new Error("官方系统库返回了无效的器件元数据");
    }

    const requested = cacheKey.split("|", 1)[0];
    if (requested && device.supplierId?.trim().toUpperCase() !== requested) {
      throw new Error(`请求料号 ${requested}，官方库回传 ${device.supplierId ?? "无料号"}，未使用或缓存该几何。请核对料号。`);
    }
    const pins = normalizeSymbolPins(raw["symbol"]);
    const pads = normalizeFootprintPads(raw["footprint"]);
    const symbolBBox = isRecord(raw["symbol"])
      ? parseBBox(raw["symbol"]["bodyBBox"] ?? raw["symbol"]["fullBBox"] ?? raw["symbol"]["bbox"])
      : undefined;
    const footprintBBox = isRecord(raw["footprint"])
      ? parseBBox(raw["footprint"]["fullBBox"] ?? raw["footprint"]["bodyBBox"] ?? raw["footprint"]["bbox"])
      : undefined;

    const result: EdaLibraryDeviceGeometry = {
      device,
      pins,
      pads,
      ...(symbolBBox ? { symbolBBox } : {}),
      ...(footprintBBox ? { footprintBBox } : {}),
      fromCache: false
    };

    geometryCache.set(cacheKey, result);
    if (device.supplierId) {
      geometryCache.set(`${device.supplierId.toUpperCase()}||${subPartName ?? ""}`, result);
    }
    if (device.name) {
      geometryCache.set(`|${device.name.toLowerCase()}|${subPartName ?? ""}`, result);
    }
    persistGeometryCache();
    return result;
  };

  return {
    async searchDevices(options: EdaLibrarySearchOptions): Promise<readonly EdaLibraryDeviceItem[]> {
      const lcsc = options.lcsc?.trim();
      const query = options.query?.trim();
      if (!lcsc && !query) {
        throw new Error("searchDevices 必须提供 query 或 lcsc 参数");
      }
      const inferredLcsc = !lcsc && query && /^C\d{3,}$/i.test(query) ? query.toUpperCase() : lcsc?.toUpperCase();
      const preferredFootprint = options.preferredFootprint?.trim();
      const requireLcsc = options.requireLcsc !== false;
      const preferBasic = options.preferBasic !== undefined ? options.preferBasic === true : Boolean(query && isPassiveLikeQuery(query));
      const requireFootprintMatch = options.requireFootprintMatch === true;
      const limit = options.limit ?? 6;
      const page = options.page ?? 1;
      const sKey = makeSearchCacheKey(inferredLcsc, query, preferredFootprint, requireLcsc, preferBasic, requireFootprintMatch, limit, page);
      const cached = searchCache.get(sKey);
      if (cached) {
        return cached;
      }

      const raw = await cli.withHeadlessSession(undefined, async (session) => {
        const res = await cli.invokeSession(session.sessionId, SEARCH_DEVICE_SCRIPT, {
          args: {
            ...(inferredLcsc ? { lcsc: inferredLcsc } : {}),
            ...(query ? { query: passiveSearchKeyword(query) } : {}),
            preferBasic,
            limit,
            page
          },
          timeoutMs: 90_000
        });
        if (!res.ok) {
          throw new Error(`器件库检索失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      if (!Array.isArray(raw)) {
        return [];
      }
      const items: EdaLibraryDeviceItem[] = [];
      for (const entry of raw) {
        const normalized = normalizeDeviceItem(entry);
        if (normalized) {
          items.push(normalized);
        }
      }
      const ranked = rankAndFilterLibraryItems(items, {
        lcsc: inferredLcsc,
        query,
        preferredFootprint,
        requireFootprintMatch,
        requireLcsc,
        limit
      });
      searchCache.set(sKey, ranked);
      return ranked;
    },

    async searchDevicesBatch(
      queries: readonly EdaLibrarySearchOptions[]
    ): Promise<readonly EdaLibraryBatchSearchEntry[]> {
      const results: Array<EdaLibraryBatchSearchEntry | undefined> = new Array(queries.length);
      const pending: Array<{
        index: number;
        queryOpt: EdaLibrarySearchOptions;
        lcsc?: string | undefined;
        query?: string | undefined;
        preferredFootprint?: string | undefined;
        requireFootprintMatch: boolean;
        requireLcsc: boolean;
        preferBasic: boolean;
        limit: number;
        page: number;
        cacheKey: string;
      }> = [];

      for (let i = 0; i < queries.length; i += 1) {
        const q = queries[i]!;
        const lcsc = q.lcsc?.trim();
        const query = q.query?.trim();
        const preferredFootprint = q.preferredFootprint?.trim();
        const requireLcsc = q.requireLcsc !== false;
        const preferBasic = q.preferBasic !== undefined ? q.preferBasic === true : Boolean(query && isPassiveLikeQuery(query));
        const requireFootprintMatch = q.requireFootprintMatch === true;
        const limit = q.limit ?? 4;
        const page = q.page ?? 1;
        if (!lcsc && !query) {
          results[i] = { query: q, items: [], fromCache: false };
          continue;
        }
        const inferredLcsc =
          !lcsc && query && /^C\d{3,}$/i.test(query) ? query.toUpperCase() : lcsc?.toUpperCase();
        const cacheKey = makeSearchCacheKey(inferredLcsc, query, preferredFootprint, requireLcsc, preferBasic, requireFootprintMatch, limit, page);
        const cached = searchCache.get(cacheKey);
        if (cached) {
          results[i] = { query: q, items: cached, fromCache: true };
          continue;
        }
        pending.push({
          index: i,
          queryOpt: q,
          lcsc: inferredLcsc,
          query,
          preferredFootprint,
          requireFootprintMatch,
          requireLcsc,
          preferBasic,
          limit,
          page,
          cacheKey
        });
      }

      if (pending.length > 0) {
        // 仅开启 1 个无头会话 + 优先用官方 batchSearchDevices({ uid: 'lcsc' }) 一次并发完成全套 BOM 检索
        const rawList = await cli.withHeadlessSession(undefined, async (session) => {
          const res = await cli.invokeSession(session.sessionId, BATCH_SEARCH_DEVICE_SCRIPT, {
            args: {
              searchQueries: pending.map((p) => ({
                ...(p.lcsc ? { lcsc: p.lcsc } : {}),
                ...(p.query ? { query: passiveSearchKeyword(p.query) } : {}),
                preferBasic: p.preferBasic,
                limit: p.limit,
                page: p.page
              }))
            },
            timeoutMs: 120_000
          });
          if (!res.ok) {
            throw new Error(`批量器件库检索失败: ${res.error?.message ?? "未知错误"}`);
          }
          return Array.isArray(res.value) ? res.value : [];
        });

        for (let k = 0; k < pending.length; k += 1) {
          const p = pending[k]!;
          const rawItems = Array.isArray(rawList[k]) ? (rawList[k] as unknown[]) : [];
          const normalizedItems: EdaLibraryDeviceItem[] = [];
          for (const entry of rawItems) {
            const norm = normalizeDeviceItem(entry);
            if (norm) normalizedItems.push(norm);
          }
          const ranked = rankAndFilterLibraryItems(normalizedItems, {
            lcsc: p.lcsc,
            query: p.query,
            preferredFootprint: p.preferredFootprint,
            requireFootprintMatch: p.requireFootprintMatch,
            requireLcsc: p.requireLcsc,
            limit: p.limit
          });
          searchCache.set(p.cacheKey, ranked);
          results[p.index] = {
            query: p.queryOpt,
            items: ranked,
            fromCache: false
          };
        }
      }

      return results.map((r, idx) => r ?? { query: queries[idx]!, items: [], fromCache: false });
    },

    async resolveDeviceGeometry(options: {
      readonly lcsc?: string | undefined;
      readonly name?: string | undefined;
      readonly subPartName?: string | undefined;
      readonly bypassCache?: boolean | undefined;
    }): Promise<EdaLibraryDeviceGeometry> {
      const lcsc = options.lcsc?.trim().toUpperCase();
      const name = options.name?.trim();
      if (!lcsc && name && passivePair.test(name)) throw new Error(passiveNameError);
      const subPartName = options.subPartName?.trim();
      if (!lcsc && !name) {
        throw new Error("resolveDeviceGeometry 必须提供 lcsc 或 name 参数");
      }

      const cacheKey = `${lcsc ?? ""}|${(name ?? "").toLowerCase()}|${subPartName ?? ""}`;
      if (!options.bypassCache) {
        const cached = geometryCache.get(cacheKey);
        if (cached) {
          return { ...cached, fromCache: true };
        }
      }

      const raw = await cli.withHeadlessSession(undefined, async (session) => {
        const res = await cli.invokeSession(session.sessionId, RESOLVE_GEOMETRY_SCRIPT, {
          args: {
            ...(lcsc ? { lcsc } : {}),
            ...(name ? { name } : {}),
            ...(subPartName ? { subPartName } : {})
          },
          timeoutMs: 120_000
        });
        if (!res.ok) {
          throw new Error(`器件几何解析失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      return parseRawGeometry(raw, cacheKey, subPartName, lcsc ?? name ?? "");
    },

    async resolveDeviceGeometries(
      items: readonly {
        readonly lcsc?: string | undefined;
        readonly name?: string | undefined;
        readonly subPartName?: string | undefined;
      }[],
      options?: { readonly bypassCache?: boolean | undefined }
    ): Promise<readonly EdaLibraryBatchResolveEntry[]> {
      const bypassCache = options?.bypassCache === true;
      const results: Array<EdaLibraryBatchResolveEntry | undefined> = new Array(items.length);
      const pending: Array<{
        index: number;
        lcsc?: string | undefined;
        name?: string | undefined;
        subPartName?: string | undefined;
        cacheKey: string;
      }> = [];

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!;
        const lcsc = item.lcsc?.trim().toUpperCase();
        const name = item.name?.trim();
        const subPartName = item.subPartName?.trim();
        const queryObj = {
          ...(lcsc ? { lcsc } : {}),
          ...(name ? { name } : {}),
          ...(subPartName ? { subPartName } : {})
        };
        if (!lcsc && name && passivePair.test(name)) {
          results[i] = { ok: false, query: queryObj, error: passiveNameError };
          continue;
        }
        if (!lcsc && !name) {
          results[i] = { ok: false, query: queryObj, error: "必须提供 lcsc 或 name 参数" };
          continue;
        }
        const cacheKey = `${lcsc ?? ""}|${(name ?? "").toLowerCase()}|${subPartName ?? ""}`;
        if (!bypassCache) {
          const cached = geometryCache.get(cacheKey);
          if (cached) {
            results[i] = { ok: true, query: queryObj, geometry: { ...cached, fromCache: true } };
            continue;
          }
        }
        pending.push({ index: i, lcsc, name, subPartName, cacheKey });
      }

      if (pending.length > 0) {
        // 仅打开单个无头会话，在一次 invoke 中批量解析全部未命中缓存的器件，避免多会话冷启动叠加超时
        const rawList = await cli.withHeadlessSession(undefined, async (session) => {
          const res = await cli.invokeSession(session.sessionId, BATCH_RESOLVE_GEOMETRY_SCRIPT, {
            args: {
              queries: pending.map((p) => ({
                ...(p.lcsc ? { lcsc: p.lcsc } : {}),
                ...(p.name ? { name: p.name } : {}),
                ...(p.subPartName ? { subPartName: p.subPartName } : {})
              }))
            },
            timeoutMs: 120_000
          });
          if (!res.ok) {
            throw new Error(`批量器件几何解析失败: ${res.error?.message ?? "未知错误"}`);
          }
          return Array.isArray(res.value) ? res.value : [];
        });

        for (let k = 0; k < pending.length; k += 1) {
          const p = pending[k]!;
          const queryObj = {
            ...(p.lcsc ? { lcsc: p.lcsc } : {}),
            ...(p.name ? { name: p.name } : {}),
            ...(p.subPartName ? { subPartName: p.subPartName } : {})
          };
          try {
            const geom = parseRawGeometry(
              rawList[k],
              p.cacheKey,
              p.subPartName,
              p.lcsc ?? p.name ?? ""
            );
            results[p.index] = { ok: true, query: queryObj, geometry: geom };
          } catch (err: unknown) {
            results[p.index] = {
              ok: false,
              query: queryObj,
              error: err instanceof Error ? err.message : String(err)
            };
          }
        }
      }

      return results.map(
        (r) => r ?? { ok: false, query: {}, error: "批量解析未返回对应项" }
      );
    },

    getCachedGeometry(options: {
      readonly lcsc?: string | undefined;
      readonly name?: string | undefined;
      readonly subPartName?: string | undefined;
    }): EdaLibraryDeviceGeometry | undefined {
      const lcsc = options.lcsc?.trim().toUpperCase();
      const name = options.name?.trim().toLowerCase();
      if (!lcsc && name && passivePair.test(name)) return undefined;
      const subPartName = options.subPartName?.trim() ?? "";
      const candidates: string[] = [];
      if (lcsc) {
        candidates.push(`${lcsc}||${subPartName}`);
        if (name) {
          candidates.push(`${lcsc}|${name}|${subPartName}`);
        }
      }
      if (name && !lcsc) {
        candidates.push(`|${name}|${subPartName}`);
      }
      for (const key of candidates) {
        const hit = geometryCache.get(key);
        if (hit) {
          return { ...hit, fromCache: true };
        }
      }
      return undefined;
    },

    async searchCbb(options: {
      readonly query: string;
      readonly limit?: number | undefined;
      readonly page?: number | undefined;
    }): Promise<readonly EdaLibraryCbbItem[]> {
      const key = options.query.trim();
      const limit = Math.min(50, Math.max(1, options.limit ?? 15));
      const page = Math.max(1, options.page ?? 1);
      const raw = await cli.withHeadlessSession(undefined, async (session) => {
        const script = `
          const { key, limit, page } = __CLI__.args;
          if (!eda.lib_Cbb || typeof eda.lib_Cbb.search !== "function") {
            throw new Error("当前客户端未暴露 eda.lib_Cbb.search API");
          }
          let res = [];
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              const out = await eda.lib_Cbb.search(key, undefined, undefined, limit, page);
              res = Array.isArray(out) ? out : [];
              break;
            } catch (e) {
              if (attempt < 4 && String((e && e.message) || e).includes("DOCUMENT_NOT_READY")) {
                await new Promise((r) => setTimeout(r, 700));
                continue;
              }
              throw e;
            }
          }
          return res;
        `;
        const inv = await cli.invokeSession(session.sessionId, script, {
          args: { key, limit, page },
          timeoutMs: 45_000
        });
        if (!inv.ok) {
          throw new Error(`复用模块库搜索失败: ${inv.error?.message ?? "未知错误"}`);
        }
        return Array.isArray(inv.value) ? inv.value : [];
      });
      const out: EdaLibraryCbbItem[] = [];
      for (const item of raw) {
        if (!isRecord(item) || typeof item["uuid"] !== "string") continue;
        out.push({
          uuid: item["uuid"],
          ...(typeof item["libraryUuid"] === "string" ? { libraryUuid: item["libraryUuid"] } : {}),
          name: typeof item["name"] === "string" ? item["name"] : item["uuid"],
          ...(typeof item["description"] === "string" ? { description: item["description"] } : {}),
          ...(typeof item["classification"] === "string" ? { classification: item["classification"] } : {}),
          raw: item
        });
      }
      return out;
    },

    async getCbb(cbbUuid: string, libraryUuid?: string): Promise<EdaLibraryCbbItem | undefined> {
      const uuid = cbbUuid.trim();
      if (!uuid) return undefined;
      const raw = await cli.withHeadlessSession(undefined, async (session) => {
        const script = `
          const { uuid, libraryUuid } = __CLI__.args;
          if (!eda.lib_Cbb || typeof eda.lib_Cbb.get !== "function") {
            throw new Error("当前客户端未暴露 eda.lib_Cbb.get API");
          }
          return await eda.lib_Cbb.get(uuid, libraryUuid || undefined);
        `;
        const inv = await cli.invokeSession(session.sessionId, script, {
          args: { uuid, ...(libraryUuid ? { libraryUuid } : {}) },
          timeoutMs: 30_000
        });
        if (!inv.ok) {
          throw new Error(`获取复用模块详情失败: ${inv.error?.message ?? "未知错误"}`);
        }
        return inv.value;
      });
      if (!isRecord(raw) || typeof raw["uuid"] !== "string") return undefined;
      return {
        uuid: raw["uuid"],
        ...(typeof raw["libraryUuid"] === "string" ? { libraryUuid: raw["libraryUuid"] } : {}),
        name: typeof raw["name"] === "string" ? raw["name"] : raw["uuid"],
        ...(typeof raw["description"] === "string" ? { description: raw["description"] } : {}),
        raw
      };
    },

    clearCache(): void {
      geometryCache.clear();
      searchCache.clear();
    }
  };
}
