/**
 * LinEDA - 嘉立创官方系统器件库检索与几何解析插件 (eda-library)
 *
 * 强依赖 `JlcCliServiceKey`，提供 `EdaLibraryServiceKey`，并注册 4 个只读工具：
 * - `eda_lib_search`：按关键字或 LCSC C 编号搜索官方系统库器件（紧凑输出，默认 6 条）；
 * - `eda_lib_resolve`：一次解析单颗或批量（最多 8 颗）器件的真实符号引脚与封装焊盘几何（推荐，大幅节省工具轮次与 Token）；
 * - `eda_lib_pins`：获取官方符号真实引脚表与包围盒（布局连线前消除引脚幻觉）；
 * - `eda_lib_footprint`：获取官方封装真实焊盘表与包围盒（可直接注入 DesignSpec.customPads）。
 */

import { resolve } from "node:path";
import { referenceQuery } from "../shared/role-query.ts";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition
} from "lincode/sdk";
import {
  EdaLibraryServiceKey,
  JlcCliServiceKey,
  type BoundingBox2D,
  type DesignPadSpec,
  type EdaLibraryDeviceItem
} from "../contracts/eda.ts";
import { createEdaLibraryService, isOfficialLcscId } from "../cli/library.ts";

import { aabbGap, padBounds, pcbPoint, roundCoord } from "../eprj3/units.ts";

/** 库阶段还没有网络分配，只提示固定焊盘几何，不能据此放宽工艺规则。 */
export function padGapHint(pads: readonly DesignPadSpec[]) {
  const boxes = pads.map((p) => padBounds(pcbPoint(p.x, p.y), p.width, p.height, p.padAngleDeg ?? 0));
  let min = Infinity;
  let pair: string[] = [];
  for (const [i, a] of pads.entries()) {
    for (let j = i + 1; j < pads.length; j++) {
      const b = pads[j]!;
      if (a.number === b.number || a.layerId !== b.layerId || a.holeDiameter || b.holeDiameter) continue;
      const gap = aabbGap(boxes[i]!, boxes[j]!);
      if (gap < min) {
        min = gap;
        pair = [a.number, b.number];
      }
    }
  }
  return min < Infinity ? { minPadBoxGapMil: roundCoord(min, 3), padPair: pair } : {};
}

function summarizeDevice(device: EdaLibraryDeviceItem, compact = false): Record<string, unknown> {
  const desc = device.description?.trim();
  const clippedDesc = desc && desc.length > 160 ? `${desc.slice(0, 157)}...` : desc;
  return {
    name: device.name,
    ...(device.supplierId && !isOfficialLcscId(device.supplierId) ? { warning: "未确认商城编号，请核实后再选用" } : {}),
    ...(device.supplierId ? { supplierId: device.supplierId } : {}),
    ...(!compact && device.designatorPrefix ? { designatorPrefix: device.designatorPrefix } : {}),
    ...(!compact && device.symbolName ? { symbolName: device.symbolName } : {}),
    ...(device.footprintName ? { footprintName: device.footprintName } : {}),
    ...(!compact && device.has3DModel !== undefined ? { has3DModel: device.has3DModel } : {}),
    ...(!compact && device.model3dName ? { model3dName: device.model3dName } : {}),
    ...(device.isBasic !== undefined ? { isBasic: device.isBasic } : {}),
    ...(device.manufacturer ? { manufacturer: device.manufacturer } : {}),
    ...(clippedDesc ? { description: clippedDesc } : {})
  };
}

function bboxSizeMm(bbox?: BoundingBox2D): readonly [number, number] | undefined {
  if (!bbox) return undefined;
  const wMm = Math.round((bbox.maxX - bbox.minX) * 0.0254 * 100) / 100;
  const hMm = Math.round((bbox.maxY - bbox.minY) * 0.0254 * 100) / 100;
  if (!Number.isFinite(wMm) || !Number.isFinite(hMm) || wMm <= 0 || hMm <= 0) return undefined;
  return [wMm, hMm];
}

function passiveSearchHint(query: string): string | undefined {
  const isPassive = /\b\d+(?:\.\d+)?\s*(?:uf|nf|pf|ohm|k|m|ω)\b/i.test(query);
  if (!isPassive) return undefined;
  const value = /\b\d+(?:\.\d+)?\s*(?:uf|nf|pf|ohm|k|m|ω)\b/i.exec(query)?.[0]?.replace(/\s+/g, "");
  const footprint = /\b(0201|0402|0603|0805|1206|1210)\b/i.exec(query)?.[1];
  if (value && footprint) return `${value} ${footprint} 未匹配，不要反复改写单位重搜。核实料号，或在任务允许时改用相邻标准值并复算；不要凭记忆猜测 C 编号。`;
  return `被动器件请用简短关键词'${value ?? "<值>"} ${footprint ?? "<封装>"}'（如 '100nF 0603'），或换用已核实的料号；不要凭记忆猜测 C 编号。`;
}

export interface EdaLibraryPluginConfig {
  readonly cacheFilePath?: string | false | undefined;
}

export function createEdaLibraryPlugin(): PluginDefinition<EdaLibraryPluginConfig> {
  return definePlugin<EdaLibraryPluginConfig>({
    id: "eda-library",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [JlcCliServiceKey],
    provides: [EdaLibraryServiceKey],
    optionalRequires: [ToolRegistryKey],

    validateConfig(raw: unknown): EdaLibraryPluginConfig {
      if (raw === undefined || raw === null) return {};
      if (typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("eda-library 配置必须是对象");
      }
      const rec = raw as Record<string, unknown>;
      const cf = rec["cacheFilePath"];
      if (cf !== undefined && cf !== false && typeof cf !== "string") {
        throw new Error("eda-library.cacheFilePath 必须是字符串或 false");
      }
      return { ...(cf !== undefined ? { cacheFilePath: cf } : {}) };
    },

    activate(ctx, config) {
      const cli = ctx.get(JlcCliServiceKey);
      const isNodeTest = process.env["NODE_TEST_CONTEXT"] !== undefined;
      const cacheFilePath =
        config.cacheFilePath === false
          ? undefined
          : typeof config.cacheFilePath === "string" && config.cacheFilePath.trim() !== ""
            ? resolve(config.cacheFilePath.trim())
            : isNodeTest
              ? undefined
              : resolve(process.cwd(), ".lineda", "cache", "lcsc-geometry-cache.json");
      const library = createEdaLibraryService(cli, { ...(cacheFilePath ? { cacheFilePath } : {}) });
      ctx.provide(EdaLibraryServiceKey, library);

      ctx.onDispose(() => {
        library.clearCache();
      });

      const tools = ctx.getOptional(ToolRegistryKey);
      if (!tools) {
        return;
      }

      const seenSearchCounts = new Map<string, number>();
      const trackRepeatSearch = (signature: string): string | undefined => {
        const prev = seenSearchCounts.get(signature) ?? 0;
        seenSearchCounts.set(signature, prev + 1);
        return prev >= 1
          ? `本次查询与本会话此前调用完全相同（第 ${prev + 1} 次）且结果已缓存，请勿重复相同关键词；请更换更精确的原厂型号前缀或从已有候选中选型。`
          : undefined;
      };

      const disposers = [
        tools.register({
          name: "eda_lib_search",
          metadata: referenceQuery,
          description:
            "在嘉立创EDA官方系统库与立创商城中按型号/关键字或 LCSC 编号（如 C191884）检索真实器件（只读，带缓存与相关性质量排序，默认优先有立创 C 编号与完整封装的器件）。强烈推荐通过 queries 一次性批量检索全套 BOM（最多 16 项），共用单次无头会话。",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "单次检索：器件型号或关键字，例如 TPS54202 / AMS1117-3.3" },
              lcsc: { type: "string", description: "单次检索：立创商城 C 编号，例如 C191884" },
              queries: {
                type: "array",
                description: "【推荐】批量检索关键字或 LCSC C 编号数组（最多 16 项），共用单次无头会话完成检索",
                items: { type: "string" }
              },
              preferredFootprint: {
                type: "string",
                description: "可选：封装名（宽松模式用于排序；严格模式需填完整官方名，如 R0805、C0805 或 SOT-23-6，单填 0805 不会匹配 R0805/C0805）"
              },
              requireFootprintMatch: {
                type: "boolean",
                description: "可选严格模式：必须同时提供 preferredFootprint；要求其与官方封装名完全匹配（忽略大小写和标点），否则该查询返回 noMatch=true"
              },
              requireLcsc: {
                type: "boolean",
                description: "仅返回有立创商城 C 编号的器件，排除社区编号（默认 true）。如需检索社区库设为 false"
              },
              preferBasic: {
                type: "boolean",
                description: "是否优先检索立创 SMT 基础库（basic / 基础）器件，免贴片换料费且常备现货（默认 false）"
              },
              limit: { type: "number", description: "每项候选数，批量默认 2、单查默认 4；仅缺少匹配时增加" },
              page: { type: "number", description: "页码（默认 1）" }
            },
            additionalProperties: false
          },
          execute: async (args) => {
            const limit =
              typeof args["limit"] === "number" && args["limit"] > 0
                ? Math.min(12, Math.floor(args["limit"]))
                : Array.isArray(args["queries"]) ? 2 : 4;
            const page = typeof args["page"] === "number" ? args["page"] : undefined;
            const preferredFootprint =
              typeof args["preferredFootprint"] === "string" && args["preferredFootprint"].trim() !== ""
                ? args["preferredFootprint"].trim()
                : undefined;
            const requireLcsc = typeof args["requireLcsc"] === "boolean" ? args["requireLcsc"] : true;
            const requireFootprintMatch = args["requireFootprintMatch"] === true;
            if (requireFootprintMatch && !preferredFootprint) {
              throw new Error("requireFootprintMatch=true 时必须同时提供 preferredFootprint 完整封装名");
            }
            const preferBasic = args["preferBasic"] === true;

            const rawQueries = Array.isArray(args["queries"]) ? args["queries"] : undefined;
            if (rawQueries && rawQueries.length > 0) {
              const capped = rawQueries
                .filter((x): x is string => typeof x === "string" && x.trim() !== "")
                .slice(0, 16);
              const searchOpts = capped.map((q) => {
                const trimmed = q.trim();
                return /^C\d{3,}$/i.test(trimmed)
                  ? {
                      lcsc: trimmed.toUpperCase(),
                      ...(preferredFootprint ? { preferredFootprint } : {}),
                      ...(requireFootprintMatch ? { requireFootprintMatch } : {}),
                      requireLcsc,
                      preferBasic,
                      limit,
                      ...(page !== undefined ? { page } : {})
                    }
                  : {
                      query: trimmed,
                      ...(preferredFootprint ? { preferredFootprint } : {}),
                      ...(requireFootprintMatch ? { requireFootprintMatch } : {}),
                      requireLcsc,
                      preferBasic,
                      limit,
                      ...(page !== undefined ? { page } : {})
                    };
              });
              const batchRes = library.searchDevicesBatch
                ? await library.searchDevicesBatch(searchOpts)
                : await Promise.all(
                    searchOpts.map(async (opt) => ({
                      query: opt,
                      items: await library.searchDevices(opt),
                      fromCache: false
                    }))
                  );
              const repeatWarning = trackRepeatSearch(JSON.stringify(["batch", capped, preferredFootprint ?? "", requireFootprintMatch, requireLcsc, preferBasic, limit, page ?? 1]));
              return JSON.stringify({
                count: batchRes.length,
                truncated: rawQueries.length > 16,
                ...(repeatWarning ? { repeatWarning } : {}),
                results: batchRes.map((entry, idx) => ({
                  query: capped[idx],
                  count: entry.items.length,
                  noMatch: entry.items.length === 0,
                  ...(entry.items.length === 0 && capped[idx] ? { hint: passiveSearchHint(capped[idx]) } : {}),
                  fromCache: entry.fromCache,
                  items: entry.items.map((item) => summarizeDevice(item, true))
                }))
              });
            }

            const query = typeof args["query"] === "string" ? args["query"] : undefined;
            const lcsc = typeof args["lcsc"] === "string" ? args["lcsc"] : undefined;
            const items = await library.searchDevices({
              ...(query ? { query } : {}),
              ...(lcsc ? { lcsc } : {}),
              ...(preferredFootprint ? { preferredFootprint } : {}),
              ...(requireFootprintMatch ? { requireFootprintMatch } : {}),
              requireLcsc,
              preferBasic,
              limit,
              ...(page !== undefined ? { page } : {})
            });
            const repeatWarning = trackRepeatSearch(JSON.stringify(["single", query ?? "", lcsc ?? "", preferredFootprint ?? "", requireFootprintMatch, requireLcsc, preferBasic, limit, page ?? 1]));
            return JSON.stringify({
              count: items.length,
              noMatch: items.length === 0,
              ...(repeatWarning ? { repeatWarning } : {}),
              ...(items.length === 0 && query ? { hint: passiveSearchHint(query) } : {}),
              items: items.map((item) => summarizeDevice(item))
            });
          }
        }),

        tools.register({
          name: "eda_lib_resolve",
          metadata: referenceQuery,
          description:
            "【推荐】一次性拉取单颗或批量（items 最多 16 颗）立创官方器件的符号引脚和封装焊盘几何（只读，带缓存）。默认返回器件摘要和每颗器件的引脚号/名称表（pinMap），minPadBoxGapMil 是不同编号同层贴片焊盘包围盒最小间距，选择布线规则前核对，不是工艺许可。整板 BOM 用 items 一次批量核对即可；只有需要引脚/焊盘坐标时才设置 includeGeometry=true 展开 pins/pads。",
          parameters: {
            type: "object",
            properties: {
              lcsc: { type: "string", description: "单颗解析：立创商城 C 编号，例如 C191884" },
              name: { type: "string", description: "单颗解析：器件型号名，例如 TPS54202DDCR" },
              subPartName: { type: "string", description: "多部件符号子部件名（可选）" },
              items: {
                type: "array",
                description: "批量解析列表（最多 16 颗），每项包含 lcsc 或 name，整板 BOM 建议一次批量解析",
                items: {
                  type: "object",
                  properties: {
                    lcsc: { type: "string" },
                    name: { type: "string" },
                    subPartName: { type: "string" }
                  },
                  additionalProperties: false
                }
              },
              bypassCache: { type: "boolean", description: "是否跳过缓存强制重查（默认 false）" },
              includeGeometry: {
                type: "boolean",
                description: "默认 false，返回器件摘要、引脚/焊盘数量、pinMap（引脚号与名称）和 cacheRef；需要引脚/焊盘坐标时设 true。也可改用 eda_lib_pins / eda_lib_footprint 按需查询坐标。"
              }
            },
            additionalProperties: false
          },
          execute: async (args) => {
            const bypassCache = args["bypassCache"] === true;
            const includeGeometry = args["includeGeometry"] === true;
            const rawItems = Array.isArray(args["items"]) ? args["items"] : undefined;
            if (rawItems && rawItems.length > 0) {
              const capped = rawItems.slice(0, 16);
              const normalizedQueries = capped
                .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
                .map((rec) => ({
                  ...(typeof rec["lcsc"] === "string" ? { lcsc: rec["lcsc"] } : {}),
                  ...(typeof rec["name"] === "string" ? { name: rec["name"] } : {}),
                  ...(typeof rec["subPartName"] === "string" ? { subPartName: rec["subPartName"] } : {})
                }));

              const batchEntries = library.resolveDeviceGeometries
                ? await library.resolveDeviceGeometries(normalizedQueries, { bypassCache })
                : await Promise.all(
                    normalizedQueries.map(async (q) => {
                      try {
                        const geometry = await library.resolveDeviceGeometry({ ...q, bypassCache });
                        return { ok: true, query: q, geometry };
                      } catch (err: unknown) {
                        return {
                          ok: false,
                          query: q,
                          error: err instanceof Error ? err.message : String(err)
                        };
                      }
                    })
                  );

              const results = batchEntries.map((entry) => {
                if (!entry.ok || !entry.geometry) {
                  return {
                    ok: false,
                    query: entry.query,
                    error: entry.error ?? "解析失败"
                  };
                }
                const sizeMm = bboxSizeMm(entry.geometry.footprintBBox);
                const cacheRef = {
                  ...(entry.query.lcsc ? { lcsc: entry.query.lcsc } : {}),
                  ...(entry.query.name ? { name: entry.query.name } : {}),
                  ...(entry.query.subPartName ? { subPartName: entry.query.subPartName } : {})
                };
                return {
                  ok: true,
                  device: summarizeDevice(entry.geometry.device, !includeGeometry),
                  pinCount: entry.geometry.pins.length,
                  padCount: entry.geometry.pads.length,
                  ...(sizeMm ? { footprintSizeMm: sizeMm } : {}),
                  ...padGapHint(entry.geometry.pads),
                  fromCache: entry.geometry.fromCache,
                  cacheRef,
                  ...(includeGeometry ? {
                    pins: entry.geometry.pins.map((p) => ({
                      n: p.number,
                      name: p.name,
                      x: p.x,
                      y: p.y,
                      ...(p.rotation !== undefined ? { r: p.rotation } : {})
                    })),
                    pads: entry.geometry.pads.map((p) => ({
                      n: p.number,
                      x: p.x,
                      y: p.y,
                      w: p.width,
                      h: p.height,
                      ...(p.holeDiameter ? { d: p.holeDiameter } : {})
                    }))
                  } : { pinMap: entry.geometry.pins.map((p) => ({ n: p.number, name: p.name })) })
                };
              });
              return JSON.stringify({
                count: results.length,
                truncated: rawItems.length > 16,
                results
              });
            }

            const lcsc = typeof args["lcsc"] === "string" ? args["lcsc"] : undefined;
            const name = typeof args["name"] === "string" ? args["name"] : undefined;
            const subPartName = typeof args["subPartName"] === "string" ? args["subPartName"] : undefined;
            const geom = await library.resolveDeviceGeometry({
              ...(lcsc ? { lcsc } : {}),
              ...(name ? { name } : {}),
              ...(subPartName ? { subPartName } : {}),
              bypassCache
            });
            const sizeMm = bboxSizeMm(geom.footprintBBox);
            const cacheRef = {
              ...(lcsc ? { lcsc } : {}),
              ...(name ? { name } : {}),
              ...(subPartName ? { subPartName } : {})
            };
            return JSON.stringify({
              device: summarizeDevice(geom.device),
              pinCount: geom.pins.length,
              padCount: geom.pads.length,
              ...padGapHint(geom.pads),
              ...(sizeMm ? { footprintSizeMm: sizeMm } : {}),
              fromCache: geom.fromCache,
              cacheRef,
              ...(includeGeometry ? {
                pins: geom.pins,
                pads: geom.pads,
                ...(geom.symbolBBox ? { symbolBBox: geom.symbolBBox } : {}),
                ...(geom.footprintBBox ? { footprintBBox: geom.footprintBBox } : {})
              } : { pinMap: geom.pins.map((p) => ({ n: p.number, name: p.name })) })
            });
          }
        }),

        tools.register({
          name: "eda_lib_pins",
          metadata: referenceQuery,
          description:
            "从嘉立创官方系统库拉取指定器件的真实符号引脚表（编号、名称、局部 10mil 坐标、旋转与长度），布局连线前优先调用以杜绝脚位幻觉（只读，带缓存）。",
          parameters: {
            type: "object",
            properties: {
              lcsc: { type: "string", description: "立创商城 C 编号，例如 C6186" },
              name: { type: "string", description: "器件型号名，例如 AMS1117-3.3" },
              subPartName: { type: "string", description: "多部件符号子部件名（可选）" },
              bypassCache: { type: "boolean", description: "是否跳过缓存强制重查（默认 false）" }
            },
            additionalProperties: false
          },
          execute: async (args) => {
            const lcsc = typeof args["lcsc"] === "string" ? args["lcsc"] : undefined;
            const name = typeof args["name"] === "string" ? args["name"] : undefined;
            const subPartName = typeof args["subPartName"] === "string" ? args["subPartName"] : undefined;
            const bypassCache = args["bypassCache"] === true;
            const geom = await library.resolveDeviceGeometry({
              ...(lcsc ? { lcsc } : {}),
              ...(name ? { name } : {}),
              ...(subPartName ? { subPartName } : {}),
              bypassCache
            });
            return JSON.stringify(
              {
                device: summarizeDevice(geom.device),
                pins: geom.pins,
                ...(geom.symbolBBox ? { symbolBBox: geom.symbolBBox } : {}),
                fromCache: geom.fromCache
              },
              null,
              2
            );
          }
        }),

        tools.register({
          name: "eda_lib_footprint",
          metadata: referenceQuery,
          description:
            "从嘉立创官方系统库拉取指定器件的真实封装焊盘几何（编号、mil 坐标、尺寸、钻孔与包围盒），可直接作为 DesignSpec.customPads 使用（只读，带缓存）。",
          parameters: {
            type: "object",
            properties: {
              lcsc: { type: "string", description: "立创商城 C 编号，例如 C165948" },
              name: { type: "string", description: "器件型号名，例如 TYPE-C-31-M-12" },
              bypassCache: { type: "boolean", description: "是否跳过缓存强制重查（默认 false）" }
            },
            additionalProperties: false
          },
          execute: async (args) => {
            const lcsc = typeof args["lcsc"] === "string" ? args["lcsc"] : undefined;
            const name = typeof args["name"] === "string" ? args["name"] : undefined;
            const bypassCache = args["bypassCache"] === true;
            const geom = await library.resolveDeviceGeometry({
              ...(lcsc ? { lcsc } : {}),
              ...(name ? { name } : {}),
              bypassCache
            });
            const sizeMm = bboxSizeMm(geom.footprintBBox);
            return JSON.stringify(
              {
                device: summarizeDevice(geom.device),
                pads: geom.pads,
                ...padGapHint(geom.pads),
                ...(sizeMm ? { footprintSizeMm: sizeMm } : {}),
                ...(geom.footprintBBox ? { footprintBBox: geom.footprintBBox } : {}),
                fromCache: geom.fromCache
              },
              null,
              2
            );
          }
        }),

        tools.register({
          name: "eda_lib_cbb",
          metadata: referenceQuery,
          description:
            "检索或查询嘉立创官方复用电路模块库（LIB_Cbb：经验证的成熟电源/MCU/接口参考子电路，只读）。",
          parameters: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["search", "get"],
                description: "search=按关键字搜索复用模块（默认），get=按 cbbUuid 读取详情"
              },
              query: { type: "string", description: "搜索关键字（可传空串列出热门模块）" },
              cbbUuid: { type: "string", description: "action='get' 时的复用模块 UUID" },
              libraryUuid: { type: "string", description: "可选：所属库 UUID" },
              limit: { type: "number", description: "返回条数上限（默认 15）" },
              page: { type: "number", description: "页码（默认 1）" }
            },
            additionalProperties: false
          },
          execute: async (args) => {
            const action = args["action"] === "get" ? "get" : "search";
            if (action === "get") {
              if (!library.getCbb) throw new Error("当前库服务不支持 getCbb");
              const cbbUuid = typeof args["cbbUuid"] === "string" ? args["cbbUuid"].trim() : "";
              if (!cbbUuid) throw new Error("action='get' 时必须提供 cbbUuid");
              const libUuid = typeof args["libraryUuid"] === "string" ? args["libraryUuid"].trim() : undefined;
              const item = await library.getCbb(cbbUuid, libUuid);
              return JSON.stringify({ ok: Boolean(item), item: item ?? null }, null, 2);
            }
            if (!library.searchCbb) throw new Error("当前库服务不支持 searchCbb");
            const query = typeof args["query"] === "string" ? args["query"] : "";
            const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
            const page = typeof args["page"] === "number" ? args["page"] : undefined;
            const items = await library.searchCbb({
              query,
              ...(limit !== undefined ? { limit } : {}),
              ...(page !== undefined ? { page } : {})
            });
            return JSON.stringify({ count: items.length, items }, null, 2);
          }
        })
      ];

      ctx.onDispose(() => {
        for (const dispose of disposers) {
          dispose();
        }
      });
    }
  });
}

/** 公开子路径入口默认导出：独立 LinCode 宿主经 `packageName` + `subpath` 装配。 */
export default createEdaLibraryPlugin();
