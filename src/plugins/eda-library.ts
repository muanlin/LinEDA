/**
 * LinEDA - 嘉立创官方系统器件库检索与几何解析插件 (eda-library)
 *
 * 强依赖 `JlcCliServiceKey`，提供 `EdaLibraryServiceKey`，并注册 4 个只读工具：
 * - `eda_lib_search`：按关键字或 LCSC C 编号搜索官方系统库器件（紧凑输出，默认 6 条）；
 * - `eda_lib_resolve`：一次解析单颗或批量（最多 8 颗）器件的真实符号引脚与封装焊盘几何（推荐，大幅节省工具轮次与 Token）；
 * - `eda_lib_pins`：获取官方符号真实引脚表与包围盒（布局连线前消除引脚幻觉）；
 * - `eda_lib_footprint`：获取官方封装真实焊盘表与包围盒（可直接注入 DesignSpec.customPads）。
 */

import {
  definePlugin,
  EdaLibraryServiceKey,
  JlcCliServiceKey,
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type EdaLibraryDeviceItem,
  type PluginDefinition
} from "../sdk.ts";
import { createEdaLibraryService } from "../eda/cli/library.ts";

function summarizeDevice(device: EdaLibraryDeviceItem): Record<string, unknown> {
  const desc = device.description?.trim();
  const clippedDesc = desc && desc.length > 240 ? `${desc.slice(0, 237)}...` : desc;
  return {
    name: device.name,
    ...(device.supplierId ? { supplierId: device.supplierId } : {}),
    ...(device.designatorPrefix ? { designatorPrefix: device.designatorPrefix } : {}),
    ...(device.symbolName ? { symbolName: device.symbolName } : {}),
    ...(device.footprintName ? { footprintName: device.footprintName } : {}),
    ...(clippedDesc ? { description: clippedDesc } : {}),
    uuid: device.uuid
  };
}

export function createEdaLibraryPlugin(): PluginDefinition {
  return definePlugin({
    id: "eda-library",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [JlcCliServiceKey],
    provides: [EdaLibraryServiceKey],
    optionalRequires: [ToolRegistryKey],

    activate(ctx) {
      const cli = ctx.get(JlcCliServiceKey);
      const library = createEdaLibraryService(cli);
      ctx.provide(EdaLibraryServiceKey, library);

      ctx.onDispose(() => {
        library.clearCache();
      });

      const tools = ctx.getOptional(ToolRegistryKey);
      if (!tools) {
        return;
      }

      const disposers = [
        tools.register({
          name: "eda_lib_search",
          description:
            "在嘉立创EDA官方系统库中按型号关键字或立创商城 LCSC 编号（如 C6186 / C165948）检索真实器件（只读，带缓存）。强烈推荐通过 queries 一次性批量检索全套 BOM 器件（最多 12 项），共用单次无头会话大幅提速。",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "单次检索：器件型号或关键字，例如 AMS1117-3.3 / LM358" },
              lcsc: { type: "string", description: "单次检索：立创商城 C 编号，例如 C6186" },
              queries: {
                type: "array",
                description: "【推荐】批量检索关键字或 LCSC C 编号数组（最多 12 项），共用单次无头会话完成检索",
                items: { type: "string" }
              },
              limit: { type: "number", description: "每项返回数量（默认 6，建议不超过 10）" },
              page: { type: "number", description: "页码（默认 1）" }
            },
            additionalProperties: false
          },
          execute: async (args) => {
            const limit =
              typeof args["limit"] === "number" && args["limit"] > 0
                ? Math.min(20, Math.floor(args["limit"]))
                : 6;
            const page = typeof args["page"] === "number" ? args["page"] : undefined;

            const rawQueries = Array.isArray(args["queries"]) ? args["queries"] : undefined;
            if (rawQueries && rawQueries.length > 0) {
              const capped = rawQueries
                .filter((x): x is string => typeof x === "string" && x.trim() !== "")
                .slice(0, 12);
              const searchOpts = capped.map((q) => {
                const trimmed = q.trim();
                return /^C\d{3,}$/i.test(trimmed)
                  ? { lcsc: trimmed.toUpperCase(), limit, ...(page !== undefined ? { page } : {}) }
                  : { query: trimmed, limit, ...(page !== undefined ? { page } : {}) };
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
              return JSON.stringify({
                count: batchRes.length,
                truncated: rawQueries.length > 12,
                results: batchRes.map((entry, idx) => ({
                  query: capped[idx],
                  count: entry.items.length,
                  fromCache: entry.fromCache,
                  items: entry.items.map(summarizeDevice)
                }))
              });
            }

            const query = typeof args["query"] === "string" ? args["query"] : undefined;
            const lcsc = typeof args["lcsc"] === "string" ? args["lcsc"] : undefined;
            const items = await library.searchDevices({
              ...(query ? { query } : {}),
              ...(lcsc ? { lcsc } : {}),
              limit,
              ...(page !== undefined ? { page } : {})
            });
            return JSON.stringify({
              count: items.length,
              items: items.map(summarizeDevice)
            });
          }
        }),

        tools.register({
          name: "eda_lib_resolve",
          description:
            "【推荐】一次性拉取单颗或批量（items 最多 8 颗）官方器件的真实符号引脚（10mil）与封装焊盘（mil）几何，替代分拆调用 eda_lib_pins + eda_lib_footprint，大幅节省轮次与上下文（只读，带缓存）。",
          parameters: {
            type: "object",
            properties: {
              lcsc: { type: "string", description: "单颗解析：立创商城 C 编号，例如 C206125" },
              name: { type: "string", description: "单颗解析：器件型号名，例如 LMR14030SDDA" },
              subPartName: { type: "string", description: "多部件符号子部件名（可选）" },
              items: {
                type: "array",
                description: "批量解析列表（最多 8 颗），每项包含 lcsc 或 name",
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
              bypassCache: { type: "boolean", description: "是否跳过缓存强制重查（默认 false）" }
            },
            additionalProperties: false
          },
          execute: async (args) => {
            const bypassCache = args["bypassCache"] === true;
            const rawItems = Array.isArray(args["items"]) ? args["items"] : undefined;
            if (rawItems && rawItems.length > 0) {
              const capped = rawItems.slice(0, 8);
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

              const results = batchEntries.map((entry) =>
                entry.ok && entry.geometry
                  ? {
                      ok: true,
                      device: summarizeDevice(entry.geometry.device),
                      pins: entry.geometry.pins,
                      pads: entry.geometry.pads,
                      ...(entry.geometry.symbolBBox ? { symbolBBox: entry.geometry.symbolBBox } : {}),
                      ...(entry.geometry.footprintBBox
                        ? { footprintBBox: entry.geometry.footprintBBox }
                        : {}),
                      fromCache: entry.geometry.fromCache
                    }
                  : {
                      ok: false,
                      query: entry.query,
                      error: entry.error ?? "解析失败"
                    }
              );
              return JSON.stringify({
                count: results.length,
                truncated: rawItems.length > 8,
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
            return JSON.stringify({
              device: summarizeDevice(geom.device),
              pins: geom.pins,
              pads: geom.pads,
              ...(geom.symbolBBox ? { symbolBBox: geom.symbolBBox } : {}),
              ...(geom.footprintBBox ? { footprintBBox: geom.footprintBBox } : {}),
              fromCache: geom.fromCache
            });
          }
        }),

        tools.register({
          name: "eda_lib_pins",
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
            return JSON.stringify(
              {
                device: summarizeDevice(geom.device),
                pads: geom.pads,
                ...(geom.footprintBBox ? { footprintBBox: geom.footprintBBox } : {}),
                fromCache: geom.fromCache
              },
              null,
              2
            );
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
