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

import type {
  BoundingBox2D,
  DesignPadSpec,
  DesignPinSpec,
  EdaLibraryBatchResolveEntry,
  EdaLibraryBatchSearchEntry,
  EdaLibraryDeviceGeometry,
  EdaLibraryDeviceItem,
  EdaLibrarySearchOptions,
  EdaLibraryService,
  JlcCliService
} from "../../contracts/services/eda.ts";
import { roundCoord } from "../eprj3/units.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStr(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === "string" && val.trim() !== "" ? val.trim() : undefined;
}

function readNum(obj: Record<string, unknown>, key: string, fallback = 0): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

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

function normalizeDeviceItem(raw: unknown): EdaLibraryDeviceItem | null {
  if (!isRecord(raw)) return null;
  const uuid = readStr(raw, "uuid");
  const name = readStr(raw, "name");
  if (!uuid || !name) return null;

  const libraryUuid = readStr(raw, "libraryUuid") ?? "system";
  const other = isRecord(raw["otherProperty"]) ? raw["otherProperty"] : undefined;
  const symbolObj = isRecord(raw["symbol"]) ? raw["symbol"] : undefined;
  const fpObj = isRecord(raw["footprint"]) ? raw["footprint"] : undefined;

  const supplierId =
    readStr(raw, "supplierId") ??
    (other ? readStr(other, "Supplier Part") : undefined);
  const designatorPrefix =
    readStr(raw, "designator") ??
    (other ? readStr(other, "Designator") : undefined);
  const symbolUuid = readStr(raw, "symbolUuid") ?? (symbolObj ? readStr(symbolObj, "uuid") : undefined);
  const symbolName = readStr(raw, "symbolName") ?? (symbolObj ? readStr(symbolObj, "name") : undefined);
  const footprintUuid = readStr(raw, "footprintUuid") ?? (fpObj ? readStr(fpObj, "uuid") : undefined);
  const footprintName = readStr(raw, "footprintName") ?? (fpObj ? readStr(fpObj, "name") : undefined);
  const description = readStr(raw, "description");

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
    ...(description ? { description } : {})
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
`;

const SEARCH_DEVICE_SCRIPT = `
${LIB_WARMUP_HELPER}
const sys = await waitSystemLib();
const { lcsc, query, limit, page } = __CLI__.args;
let items = [];
if (lcsc) {
  items = await tryWait(() => eda.lib_Device.searchByProperties({ supplierId: lcsc }, sys, undefined, undefined, limit, page), 5, 600);
}
if ((!items || !items.length) && query) {
  items = await fuzzySearch(query, sys, limit, page);
}
return (items || []).map((d) => ({
  uuid: d.uuid,
  libraryUuid: sys,
  name: d.name,
  supplierId: (d.otherProperty && d.otherProperty['Supplier Part']) || d.supplierId || null,
  designator: (d.otherProperty && d.otherProperty.Designator) || null,
  symbolUuid: (d.symbol && d.symbol.uuid) || d.symbolUuid || null,
  symbolName: d.symbolName || (d.symbol && d.symbol.name) || null,
  footprintUuid: (d.footprint && d.footprint.uuid) || d.footprintUuid || null,
  footprintName: d.footprintName || (d.footprint && d.footprint.name) || null,
  description: d.description || null
}));
`;

const BATCH_SEARCH_DEVICE_SCRIPT = `
${LIB_WARMUP_HELPER}
const sys = await waitSystemLib();
const queries = Array.isArray(__CLI__.args && __CLI__.args.searchQueries) ? __CLI__.args.searchQueries : [];
const mapItem = (d) => ({
  uuid: d.uuid,
  libraryUuid: sys,
  name: d.name,
  supplierId: (d.otherProperty && d.otherProperty['Supplier Part']) || d.supplierId || null,
  designator: (d.otherProperty && d.otherProperty.Designator) || null,
  symbolUuid: (d.symbol && d.symbol.uuid) || d.symbolUuid || null,
  symbolName: d.symbolName || (d.symbol && d.symbol.name) || null,
  footprintUuid: (d.footprint && d.footprint.uuid) || d.footprintUuid || null,
  footprintName: d.footprintName || (d.footprint && d.footprint.name) || null,
  description: d.description || null
});
const out = [];
for (const q of queries) {
  const { lcsc, query, limit, page } = q || {};
  try {
    let items = [];
    if (lcsc) {
      items = await tryWait(() => eda.lib_Device.searchByProperties({ supplierId: lcsc }, sys, undefined, undefined, limit || 6, page || 1), 5, 600);
    }
    if ((!items || !items.length) && query) {
      items = await fuzzySearch(query, sys, limit || 6, page || 1);
    }
    out.push((items || []).map(mapItem));
  } catch (e) {
    out.push([]);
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
  items = await tryWait(() => eda.lib_Device.searchByProperties({ supplierId: lcsc }, sys, undefined, undefined, 5, 1), 5, 600);
}
if ((!items || !items.length) && name) {
  items = await fuzzySearch(name, sys, 10, 1);
}
const exact = (items || []).find((x) => name && String(x.name || '').toLowerCase() === String(name).toLowerCase());
const d = exact || (items && items[0]) || null;
if (!d) {
  return { notFound: true };
}
const symUuid = (d.symbol && d.symbol.uuid) || d.symbolUuid;
const fpUuid = (d.footprint && d.footprint.uuid) || d.footprintUuid;
const sym = symUuid ? await tryWait(() => eda.lib_Symbol.getGeometry(symUuid, sys, subPartName), 4, 500) : null;
const fp = fpUuid ? await tryWait(() => eda.lib_Footprint.getGeometry(fpUuid, sys), 4, 500) : null;
return {
  device: {
    uuid: d.uuid,
    libraryUuid: sys,
    name: d.name,
    supplierId: (d.otherProperty && d.otherProperty['Supplier Part']) || d.supplierId || null,
    designator: (d.otherProperty && d.otherProperty.Designator) || null,
    symbolUuid: symUuid || null,
    symbolName: d.symbolName || (d.symbol && d.symbol.name) || null,
    footprintUuid: fpUuid || null,
    footprintName: d.footprintName || (d.footprint && d.footprint.name) || null,
    description: d.description || null
  },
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
      items = await try2(() => eda.lib_Device.searchByProperties({ supplierId: lcsc }, sys, undefined, undefined, 5, 1));
    }
    if ((!items || !items.length) && name) {
      items = await fuzzySearch(name, sys, 10, 1);
    }
    const exact = (items || []).find((x) => name && String(x.name || '').toLowerCase() === String(name).toLowerCase());
    const d = exact || (items && items[0]) || null;
    if (!d) {
      out.push({ notFound: true });
      continue;
    }
    const symUuid = (d.symbol && d.symbol.uuid) || d.symbolUuid;
    const fpUuid = (d.footprint && d.footprint.uuid) || d.footprintUuid;
    const sym = symUuid ? await try2(() => eda.lib_Symbol.getGeometry(symUuid, sys, subPartName)) : null;
    const fp = fpUuid ? await try2(() => eda.lib_Footprint.getGeometry(fpUuid, sys)) : null;
    out.push({
      device: {
        uuid: d.uuid,
        libraryUuid: sys,
        name: d.name,
        supplierId: (d.otherProperty && d.otherProperty['Supplier Part']) || d.supplierId || null,
        designator: (d.otherProperty && d.otherProperty.Designator) || null,
        symbolUuid: symUuid || null,
        symbolName: d.symbolName || (d.symbol && d.symbol.name) || null,
        footprintUuid: fpUuid || null,
        footprintName: d.footprintName || (d.footprint && d.footprint.name) || null,
        description: d.description || null
      },
      symbol: sym,
      footprint: fp
    });
  } catch (err) {
    out.push({ error: err && err.message ? String(err.message) : String(err) });
  }
}
return out;
`;

export function createEdaLibraryService(cli: JlcCliService): EdaLibraryService {
  const geometryCache = new Map<string, EdaLibraryDeviceGeometry>();
  const searchCache = new Map<string, readonly EdaLibraryDeviceItem[]>();

  const makeSearchCacheKey = (
    lcsc: string | undefined,
    query: string | undefined,
    limit: number,
    page: number
  ): string => `${lcsc ?? ""}|${(query ?? "").toLowerCase()}|${limit}|${page}`;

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

    const pins = normalizeSymbolPins(raw["symbol"]);
    const pads = normalizeFootprintPads(raw["footprint"]);
    const symbolBBox = isRecord(raw["symbol"]) ? parseBBox(raw["symbol"]["bbox"]) : undefined;
    const footprintBBox = isRecord(raw["footprint"]) ? parseBBox(raw["footprint"]["bbox"]) : undefined;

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
      const limit = options.limit ?? 10;
      const page = options.page ?? 1;
      const sKey = makeSearchCacheKey(inferredLcsc, query, limit, page);
      const cached = searchCache.get(sKey);
      if (cached) {
        return cached;
      }

      const raw = await cli.withHeadlessSession(undefined, async (session) => {
        const res = await cli.invokeSession(session.sessionId, SEARCH_DEVICE_SCRIPT, {
          args: {
            ...(inferredLcsc ? { lcsc: inferredLcsc } : {}),
            ...(query ? { query } : {}),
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
      searchCache.set(sKey, items);
      return items;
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
        limit: number;
        page: number;
        cacheKey: string;
      }> = [];

      for (let i = 0; i < queries.length; i += 1) {
        const q = queries[i]!;
        const lcsc = q.lcsc?.trim();
        const query = q.query?.trim();
        const limit = q.limit ?? 6;
        const page = q.page ?? 1;
        if (!lcsc && !query) {
          results[i] = { query: q, items: [], fromCache: false };
          continue;
        }
        const inferredLcsc =
          !lcsc && query && /^C\d{3,}$/i.test(query) ? query.toUpperCase() : lcsc?.toUpperCase();
        const cacheKey = makeSearchCacheKey(inferredLcsc, query, limit, page);
        const cached = searchCache.get(cacheKey);
        if (cached) {
          results[i] = { query: q, items: cached, fromCache: true };
          continue;
        }
        pending.push({ index: i, queryOpt: q, lcsc: inferredLcsc, query, limit, page, cacheKey });
      }

      if (pending.length > 0) {
        // 仅开启 1 个无头会话 + 1 次按需预热，批量完成全套 BOM 器件检索，消除串行冷启动 10s/次叠加耗时
        const rawList = await cli.withHeadlessSession(undefined, async (session) => {
          const res = await cli.invokeSession(session.sessionId, BATCH_SEARCH_DEVICE_SCRIPT, {
            args: {
              searchQueries: pending.map((p) => ({
                ...(p.lcsc ? { lcsc: p.lcsc } : {}),
                ...(p.query ? { query: p.query } : {}),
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
          searchCache.set(p.cacheKey, normalizedItems);
          results[p.index] = {
            query: p.queryOpt,
            items: normalizedItems,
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
      const subPartName = options.subPartName?.trim() ?? "";
      const candidates: string[] = [];
      if (lcsc) {
        candidates.push(`${lcsc}||${subPartName}`);
        if (name) {
          candidates.push(`${lcsc}|${name}|${subPartName}`);
        }
      }
      if (name) {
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

    clearCache(): void {
      geometryCache.clear();
      searchCache.clear();
    }
  };
}
