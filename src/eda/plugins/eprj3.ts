/**
 * LinEDA Official Plugin - `.eprj3` 离线工程引擎插件 (eda-eprj3)
 *
 * 提供 `Eprj3EngineServiceKey`，并向 `ToolRegistryKey` 注册 6 个强类型工具：
 * - 只读工具（Plan/Build 均放行）：`eda_project_inspect`、`eda_geometry_query`、`eda_design_plan`
 * - 写入工具（需 Build 模式与审批治理）：`eda_project_build`、`eda_project_copy`、`eda_project_retry_publish`
 *
 * 公开入口：`lineda/eda/plugins/eprj3`（默认导出插件定义，供独立 LinCode 宿主装配）。
 */

import { randomUUID } from "node:crypto";
import { projectQuery } from "../shared/role-query.ts";
import { ClientDocumentSaveError } from "../cli/instantiator.ts";
import { materializeDesignSpec } from "../design/project-builder.ts";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  defineRichTool,
  PLUGIN_API_VERSION,
  TaskPlanServiceKey,
  ToolRegistryKey,
  type PluginDefinition,
  type ToolDefinition
} from "lincode/sdk";
import {
  EdaLibraryServiceKey,
  Eprj3EngineServiceKey,
  JlcCliServiceKey,
  type ConnectivityIssue,
  type EdaLibraryService,
  type Eprj3BuildResult,
  type Eprj3ProjectSummary
} from "../contracts/eda.ts";
import { createEprj3EngineService } from "../eprj3/service.ts";
import { padBounds, roundCoord } from "../eprj3/units.ts";
import { polishSchematicLabelsInPlace } from "../design/sch-polish.ts";
import { isGroundNet, isPowerNetName } from "../shared/net-semantics.ts";
import { edaToolOutput, withEdaOutcome } from "../shared/outcome.ts";
import { trackRepeatedSignature } from "../shared/convergence.ts";

export interface EdaEprj3PluginConfig {
  readonly rootDir: string;
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function missingPcbLayout(design: Record<string, unknown>): ConnectivityIssue | undefined {
  const pcb = design["pcb"];
  if (design["schematicOnly"] === true && pcb === undefined) return;
  if (isPlainObj(pcb) && (pcb["autoPlace"] || (Array.isArray(pcb["place"]) && pcb["place"].length))) return;
  return {
    code: "PRE018" as const, severity: "error" as const, fieldPath: "pcb",
    message: "未提供 PCB 布局，构建会产生空板。",
    fixHint: "用 patch.pcb 补齐 autoPlace 或完整 place。双层试布同时设 trialRoute、routeClearanceMil 和 trackRules。仅用户明确只需原理图时省略 pcb 并设 schematicOnly=true。"
  };
}

async function hydrateDesignFromLibrary(
  rawDesign: unknown,
  library: EdaLibraryService | undefined
): Promise<{ readonly design: unknown; readonly footprintNotes: readonly string[] }> {
  if (!library || !isPlainObj(rawDesign) || !Array.isArray(rawDesign["components"])) {
    return { design: rawDesign, footprintNotes: [] };
  }

  // 第一阶段：收集命中内存/磁盘缓存或缺失缓存需按 lcsc/device 自动回源解析的器件，
  // 彻底避免跨会话/断点续跑时报错“未知符号预设”并迫使模型手贴 50+ 组 customPins/customPads
  const pendingQueries: { readonly lcsc?: string; readonly name?: string }[] = [];
  const seenPending = new Set<string>();
  for (const entry of rawDesign["components"]) {
    if (!isPlainObj(entry)) continue;
    const hasCustomPins = Array.isArray(entry["customPins"]) && entry["customPins"].length > 0;
    const hasCustomPads = Array.isArray(entry["customPads"]) && entry["customPads"].length > 0;
    if (hasCustomPins && hasCustomPads) continue;
    const lcsc = typeof entry["lcsc"] === "string" ? entry["lcsc"].trim().toUpperCase() : undefined;
    const device = typeof entry["device"] === "string" ? entry["device"].trim() : undefined;
    const symbol = typeof entry["symbol"] === "string" ? entry["symbol"].trim() : undefined;
    if (!lcsc && !device) continue;
    const hit =
      library.getCachedGeometry?.({ ...(lcsc ? { lcsc } : {}), ...(device ?? symbol ? { name: device ?? symbol } : {}) }) ??
      (lcsc ? library.getCachedGeometry?.({ lcsc }) : undefined) ??
      (!lcsc && device ? library.getCachedGeometry?.({ name: device }) : undefined);
    if (!hit) {
      const key = `${lcsc ?? ""}::${device ?? ""}`;
      if (!seenPending.has(key)) {
        seenPending.add(key);
        pendingQueries.push({ ...(lcsc ? { lcsc } : {}), ...(device ? { name: device } : {}) });
      }
    }
  }

  if (pendingQueries.length > 0) {
    try {
      if (library.resolveDeviceGeometries) {
        for (let i = 0; i < pendingQueries.length; i += 16) {
          await library.resolveDeviceGeometries(pendingQueries.slice(i, i + 16));
        }
      } else {
        for (const q of pendingQueries) {
          await library.resolveDeviceGeometry(q).catch(() => {});
        }
      }
    } catch {
      // 回源失败时交由后续校验门禁输出明确提示
    }
  }

  let changed = false;
  const footprintNotes: string[] = [];
  const missingGeometry: string[] = [];
  const hydratedComponents = rawDesign["components"].map((entry) => {
    if (!isPlainObj(entry)) return entry;
    const hasCustomPins = Array.isArray(entry["customPins"]) && entry["customPins"].length > 0;
    const hasCustomPads = Array.isArray(entry["customPads"]) && entry["customPads"].length > 0;
    const hasFpBBox = isPlainObj(entry["footprintBBox"]);

    const lcsc = typeof entry["lcsc"] === "string" ? entry["lcsc"].trim() : undefined;
    const device = typeof entry["device"] === "string" ? entry["device"].trim() : undefined;
    const symbol = typeof entry["symbol"] === "string" ? entry["symbol"].trim() : undefined;
    if (!lcsc && !device) return entry;

    const cached =
      library.getCachedGeometry?.({ lcsc, name: device ?? symbol }) ??
      (lcsc ? library.getCachedGeometry?.({ lcsc }) : undefined) ??
      (!lcsc && device ? library.getCachedGeometry?.({ name: device }) : undefined);
    if (!cached) {
      if (!symbol || !entry["footprint"] || (lcsc && !(hasCustomPins && hasCustomPads))) {
        missingGeometry.push(`${String(entry["ref"])}（${lcsc ?? device}）`);
      }
      return entry;
    }

    const next: Record<string, unknown> = { ...entry };
    if (entry["symbolBBox"] === undefined && cached.symbolBBox) {
      next["symbolBBox"] = cached.symbolBBox;
      changed = true;
    }
    if (!hasCustomPins && cached.pins.length > 0) {
      next["customPins"] = cached.pins;
      changed = true;
    }
    if (!hasCustomPads && cached.pads.length > 0) {
      next["customPads"] = cached.pads;
      changed = true;
    }
    if (!hasFpBBox && cached.footprintBBox) {
      next["footprintBBox"] = cached.footprintBBox;
      changed = true;
    }
    if ((!symbol || symbol === "") && cached.device.symbolName) {
      next["symbol"] = cached.device.symbolName;
      changed = true;
    }
    if (!device && cached.device.name) {
      next["device"] = cached.device.name;
      changed = true;
    }
    const libVal =
      cached.device.libraryValue ??
      (cached.device.description
        ? /(?:阻值|容值|电感值)[:：]\s*([^;；,，\s]+)/.exec(cached.device.description)?.[1]?.trim()
        : undefined);
    if (entry["libraryValue"] === undefined && libVal) {
      next["libraryValue"] = libVal;
      changed = true;
    }
    const libVoltage =
      cached.device.ratings?.["Voltage Rating"] ??
      cached.device.ratings?.["Rated Voltage"] ??
      cached.device.ratings?.["耐压"] ??
      cached.device.ratings?.["额定电压"] ??
      (cached.device.description
        ? /(?:耐压|额定电压|Voltage Rating)[:：]\s*([^;；,，\s]+)/i.exec(cached.device.description)?.[1]?.trim()
        : undefined);
    if (entry["voltageRating"] === undefined && libVoltage) {
      next["voltageRating"] = libVoltage;
      changed = true;
    }
    if (entry["lifecycle"] === undefined && cached.device.lifecycle) {
      next["lifecycle"] = cached.device.lifecycle;
      changed = true;
    }
    if (entry["stock"] === undefined && typeof cached.device.stock === "number" && cached.device.stock >= 0) {
      next["stock"] = cached.device.stock;
      changed = true;
    }
    const ref = typeof entry["ref"] === "string" ? entry["ref"] : "?";
    const declaredFp = typeof entry["footprint"] === "string" ? entry["footprint"].trim() : "";
    if (cached.device.footprintName && (!declaredFp || declaredFp !== cached.device.footprintName)) {
      if (declaredFp) {
        footprintNotes.push(
          `${ref}: 声明封装 '${declaredFp}' 已自动对齐为立创官方库真实封装 '${cached.device.footprintName}'`
        );
      }
      next["footprint"] = cached.device.footprintName;
      changed = true;
    }
    return next;
  });

  if (missingGeometry.length) {
    throw new Error(`器件 ${missingGeometry.join("、")} 未取得库几何。请用 eda_lib_resolve 批量核对料号及封装，不要猜测 symbol 或 footprint。`);
  }
  if (!changed) {
    return { design: rawDesign, footprintNotes };
  }
  return {
    design: {
      ...rawDesign,
      components: hydratedComponents
    },
    footprintNotes
  };
}

function removeRefsFromDesign(result: Record<string, unknown>, removed: ReadonlySet<string>): void {
  if (!removed.size) return;
  if (Array.isArray(result["components"])) {
    result["components"] = result["components"].filter(
      (item) => !(isPlainObj(item) && typeof item["ref"] === "string" && removed.has(item["ref"]))
    );
  }
  if (isPlainObj(result["ncPins"])) {
    const nextNc = { ...result["ncPins"] };
    for (const ref of removed) delete nextNc[ref];
    result["ncPins"] = nextNc;
  }
  if (isPlainObj(result["sch"])) {
    const nextSch = { ...result["sch"] };
    if (Array.isArray(nextSch["place"])) {
      nextSch["place"] = nextSch["place"].filter(
        (item) => !(isPlainObj(item) && typeof item["ref"] === "string" && removed.has(item["ref"]))
      );
    }
    if (Array.isArray(nextSch["autoPlaceGroups"])) {
      nextSch["autoPlaceGroups"] = nextSch["autoPlaceGroups"]
        .map((group) => (Array.isArray(group) ? group.filter((ref) => typeof ref !== "string" || !removed.has(ref)) : group))
        .filter((group) => !Array.isArray(group) || group.length > 0);
    }
    result["sch"] = nextSch;
  }
  if (isPlainObj(result["pcb"])) {
    const nextPcb = { ...result["pcb"] };
    if (Array.isArray(nextPcb["place"])) {
      nextPcb["place"] = nextPcb["place"].filter(
        (item) => !(isPlainObj(item) && typeof item["ref"] === "string" && removed.has(item["ref"]))
      );
    }
    if (Array.isArray(nextPcb["edgeAccess"])) {
      nextPcb["edgeAccess"] = nextPcb["edgeAccess"].filter(
        (item) => !(isPlainObj(item) && typeof item["ref"] === "string" && removed.has(item["ref"]))
      );
    }
    result["pcb"] = nextPcb;
  }
}

/** 仅在原始输入上修订，避免换料后继续使用上轮自动注入的引脚与焊盘。 */
function reviseDesign(base: Record<string, unknown>, patch: unknown): Record<string, unknown> {
  if (!isPlainObj(patch) || !Object.keys(patch).length) throw new Error("patch 必须包含要修改的字段");
  const result = { ...base };
  const removedRefs = new Set<string>();
  for (const [field, value] of Object.entries(patch)) {
    if (field === "removeComponents") {
      if (!Array.isArray(value) || value.some((r) => typeof r !== "string" || !r.trim())) {
        throw new Error("patch.removeComponents 必须是位号字符串数组");
      }
      for (const ref of value) removedRefs.add(ref.trim());
    } else if (field === "components") {
      if (!Array.isArray(value) || !Array.isArray(base[field])) throw new Error("patch.components 需要位号数组");
      const parts: unknown[] = [...base[field]];
      const seen = new Set<string>();
      for (const part of value) {
        if (!isPlainObj(part) || typeof part["ref"] !== "string") throw new Error("修订器件缺少 ref");
        const ref = part["ref"];
        if (seen.has(ref)) throw new Error(`修订器件重复：${ref}`);
        seen.add(ref);
        if (part["remove"] === true) {
          removedRefs.add(ref);
          continue;
        }
        const index = parts.findIndex((item) => isPlainObj(item) && item["ref"] === ref);
        if (index < 0) throw new Error(`修订器件未知或重复：${ref}`);
        parts[index] = part;
      }
      result[field] = parts;
    } else if (field === "board" || field === "nets" || field === "ncPins" || field === "sch" || field === "pcb" || field === "batteryCharging") {
      if (!isPlainObj(value)) throw new Error(`patch.${field} 必须是对象`);
      const original = base[field];
      const section = { ...(isPlainObj(original) ? original : {}), ...value };
      if (field === "pcb" && isPlainObj(original)) {
        if (isPlainObj(original["autoPlace"]) && isPlainObj(value["autoPlace"])) {
          section["autoPlace"] = { ...original["autoPlace"], ...value["autoPlace"] };
        } else if (isPlainObj(original["autoPlace"]) && value["autoPlace"] === true) {
          section["autoPlace"] = original["autoPlace"];
        }
        if (Array.isArray(value["place"]) && Array.isArray(original["place"])) {
          if (value["place"].length === 0) {
            section["place"] = [];
          } else if (value["place"].every((item) => isPlainObj(item) && typeof item["ref"] === "string")) {
            const merged: unknown[] = [...original["place"]];
            for (const entry of value["place"] as Array<Record<string, unknown>>) {
              const ref = entry["ref"] as string;
              const idx = merged.findIndex((item) => isPlainObj(item) && item["ref"] === ref);
              if (entry["remove"] === true || entry["unlock"] === true) {
                if (idx >= 0) merged.splice(idx, 1);
                continue;
              }
              if (idx >= 0) merged[idx] = entry;
              else merged.push(entry);
            }
            section["place"] = merged;
          }
        }
      }
      if (field === "sch" && value["place"] === null) {
        delete section["place"];
      }
      if (field === "nets" || field === "ncPins") {
        for (const [net, pins] of Object.entries(value)) if (pins === null) delete section[net];
      }
      result[field] = section;
    } else if (field === "intent" && Array.isArray(value) && value.length) {
      result[field] = value;
    } else if (field === "schematicOnly" && typeof value === "boolean") {
      result[field] = value;
    } else {
      throw new Error(`不支持 patch.${field}，请传完整 design`);
    }
  }
  removeRefsFromDesign(result, removedRefs);
  return result;
}

export function createEdaEprj3Plugin(): PluginDefinition<EdaEprj3PluginConfig> {
  return {
    id: "eda-eprj3",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [EdaLibraryServiceKey, JlcCliServiceKey, TaskPlanServiceKey],
    provides: [Eprj3EngineServiceKey],
    validateConfig(raw: unknown): EdaEprj3PluginConfig {
      const defaultRoot = process.env["EDA_PROJECTS_DIR"]?.trim() || process.cwd();
      if (raw === undefined || raw === null) {
        return { rootDir: resolve(defaultRoot) };
      }
      if (!isPlainObj(raw)) {
        throw new Error("eda-eprj3 配置必须是对象");
      }
      const rootDirRaw = raw["rootDir"];
      if (rootDirRaw !== undefined && typeof rootDirRaw !== "string") {
        throw new Error("eda-eprj3.rootDir 必须是字符串");
      }
      return {
        rootDir: resolve(rootDirRaw && rootDirRaw.trim() !== "" ? rootDirRaw : defaultRoot)
      };
    },
    activate(ctx, config) {
      const engine = createEprj3EngineService(config.rootDir, {
        getCli: () => ctx.getOptional(JlcCliServiceKey),
        getLibrary: () => ctx.getOptional(EdaLibraryServiceKey)
      });
      const MAX_PLAN_CACHE = 16;
      type DraftSlot = { id: string; design: Record<string, unknown>; noOpCount?: number; lastSummary?: string };
      type PlanSlot = {
        readonly id: string;
        readonly raw: Record<string, unknown>;
        readonly input: Awaited<ReturnType<typeof hydrateDesignFromLibrary>>;
      };
      const drafts = new Map<string, DraftSlot>();
      const plans = new Map<string, PlanSlot>();
      const rememberLru = <T>(cache: Map<string, T>, id: string, value: T): void => {
        cache.delete(id);
        cache.set(id, value);
        while (cache.size > MAX_PLAN_CACHE) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
      };

      ctx.provide(Eprj3EngineServiceKey, { ...engine,
        plannedSchematic(planId: string) {
          const entry = plans.get(planId);
          if (!entry || entry.raw["schematicOnly"] !== true) {
            throw new Error("原理图预检已失效，请重新预检");
          }
          return materializeDesignSpec(entry.input.design);
        }
      });

      const tools = ctx.get(ToolRegistryKey);

      const inspectTool: ToolDefinition = {
        name: "eda_project_inspect",
        metadata: projectQuery,
        description:
          "只读检查指定 `.eprj3` 工程目录结构，返回原理图页、PCB、器件、导线、走线与过孔摘要。",
        parameters: {
          type: "object",
          properties: {
            projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录路径" }
          },
          required: ["projectDir"],
          additionalProperties: false
        },
        async execute(args) {
          const projectDir = String(args["projectDir"] ?? "");
          const summary = await engine.inspectProject(projectDir);
          await ctx.emit("eda:project:loaded", {
            projectDir: summary.projectDir,
            projectName: summary.projectName,
            sheetCount: summary.sheets.length,
            pcbCount: summary.pcbs.length
          });
          return JSON.stringify(summary);
        }
      };

      const geometryTool: ToolDefinition = {
        name: "eda_geometry_query",
        metadata: projectQuery,
        description:
          "只读提取 `.eprj3` 工程几何信息。默认 detail='summary' 返回紧凑摘要（器件坐标/封装/板框/统计，节省 85%+ Token）；需要逐脚/逐焊盘精确坐标与焊盘宽高（w/h，已按器件旋转换算）时传 detail='pins'（手动 PCB 布线建议加 scope='pcb' 避免被原理图引脚截断），需要走线与过孔 recordId/坐标传 detail='routing'（可配合 net 过滤），全量原始几何传 detail='full'。",
        parameters: {
          type: "object",
          properties: {
            projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录路径" },
            detail: {
              type: "string",
              enum: ["summary", "pins", "routing", "full"],
              description: "输出粒度：summary（默认，紧凑摘要）、pins（含引脚/焊盘坐标与 PCB 焊盘宽高 w/h）、routing（走线/过孔 recordId 与坐标，支持 net 过滤）、full（全量原始几何）"
            },
            scope: {
              type: "string",
              enum: ["both", "pcb", "sch"],
              description: "可选（配合 summary/pins）：仅返回 pcb 或 sch 几何，默认 both；手动 PCB 走线时传 'pcb' 可一次拿到全部焊盘精确坐标与尺寸"
            },
            net: {
              type: "string",
              description: "可选（配合 detail='routing'）：仅返回指定网络名的走线与过孔明细，大幅节省 Token"
            }
          },
          required: ["projectDir"],
          additionalProperties: false
        },
        async execute(args) {
          const projectDir = String(args["projectDir"] ?? "");
          const detail =
            args["detail"] === "full" || args["detail"] === "pins" || args["detail"] === "routing"
              ? args["detail"]
              : "summary";
          const scope = args["scope"] === "pcb" || args["scope"] === "sch" ? args["scope"] : "both";
          const netFilter =
            typeof args["net"] === "string" && args["net"].trim() !== "" ? args["net"].trim() : undefined;
          const report = await engine.queryGeometry(projectDir);
          if (detail === "full") {
            return JSON.stringify(report);
          }
          if (detail === "routing") {
            const routingView = {
              projectName: report.projectName,
              projectDir: report.projectDir,
              detail,
              ...(netFilter ? { netFilter } : {}),
              pcbs: report.pcbs.map((p) => {
                const tracks = netFilter ? p.tracks.filter((t) => t.netName === netFilter) : p.tracks;
                const vias = netFilter ? p.vias.filter((v) => v.netName === netFilter) : p.vias;
                return {
                  pcbName: p.pcbName,
                  relPath: p.relPath,
                  trackCount: tracks.length,
                  viaCount: vias.length,
                  tracks: tracks.map((t) => ({
                    id: t.recordId,
                    net: t.netName,
                    layer: t.layerId,
                    w: t.width,
                    from: t.start,
                    to: t.end
                  })),
                  vias: vias.map((v) => ({
                    id: v.recordId,
                    net: v.netName,
                    at: v.center,
                    hole: v.holeDiameter,
                    dia: v.viaDiameter
                  }))
                };
              })
            };
            return JSON.stringify(routingView);
          }
          const compact = {
            projectName: report.projectName,
            projectDir: report.projectDir,
            detail,
            ...(scope !== "both" ? { scope } : {}),
            ...(scope !== "pcb"
              ? {
                  sheets: report.sheets.map((s) => ({
                    sheetName: s.sheetName,
                    wireCount: s.wires.length,
                    components: s.components
                      .filter((c) => c.kind === "component")
                      .map((c) => ({
                        ref: c.designator,
                        value: c.value,
                        origin: c.origin,
                        rot: c.rotation,
                        bbox: c.bbox,
                        ...(detail === "pins"
                          ? { pins: c.pins.map((p) => ({ n: p.number, name: p.name, at: p.sheetAt, net: p.netName })) }
                          : { pinCount: c.pins.length })
                      }))
                  }))
                }
              : {}),
            ...(scope !== "sch"
              ? {
                  pcbs: report.pcbs.map((p) => ({
                    pcbName: p.pcbName,
                    outline: p.outline ? { bbox: p.outline.bbox, wMil: p.outline.widthMil, hMil: p.outline.heightMil, cornerRadiusMil: p.outline.cornerRadiusMil } : null,
                    trackCount: p.tracks.length,
                    viaCount: p.vias.length,
                    components: p.components.map((c) => ({
                      ref: c.designator,
                      fp: c.footprintName,
                      origin: c.origin,
                      angle: c.angle,
                      layer: c.isBottomLayer ? "bottom" : "top",
                      bbox: c.bbox,
                      ...(detail === "pins"
                        ? {
                            pads: c.pads.map((pd) => {
                              const box = padBounds(pd.pcbAt, pd.width, pd.height, c.angle);
                              return {
                                n: pd.number,
                                at: pd.pcbAt,
                                w: roundCoord(box.maxX - box.minX, 1),
                                h: roundCoord(box.maxY - box.minY, 1),
                                net: pd.netName
                              };
                            })
                          }
                        : { padCount: c.pads.length })
                    }))
                  }))
                }
              : {})
          };
          return JSON.stringify(compact);
        }
      };

      const DESIGN_SPEC_SCHEMA_HINT =
        "结构化 DesignSpec 对象：{ projectName, schematicTitle?, pcbTitle?, sheets?（标题和页名用简短文件名，最长 64 字符，设计说明写入决策）, schematicOnly?（仅用户明确只要原理图时设 true，否则必须提供 pcb 布局）, " +
        "board: { widthMm, heightMm, cornerRadiusMm?: 圆角半径（默认2，0直角）, layers?: 2|4 }, " +
        "components: [{ ref, value, symbol, footprint, device?, lcsc, ncPins?: ['6'] }], " +
        "ncPins?: { [ref]: ['6'] }（顶层悬空声明语法糖，自动合并进组件级；两处都必须用引脚编号字符串，不能用引脚名如 'STDBY'）, " +
        "nets: { [netName]: ['U1.1','R1.2'] }（自动连线并试布时每网至少两个不同引脚，端口名不能代替实际连接）, " +
        "evidence?: [{ ref, sourceUrl, locator, finding }], " +
        "batteryCharging?: { chargerRef, cellMaxChargeVoltage, cellMaxChargeCurrentMa, usbInputLimitMa }（已覆盖的充电器必填，限值取自电芯与输入规格，不能为通过校验而抬高）, " +
        "sch: { autoWire: true, autoPlaceGroups?: [['J1','C1'],['U1','C2']], groupTitles?: ['输入','稳压'], place?: [{ ref, sheet?, x, y, rotation? }], flags?, wires? }, " +
        "pcb?: { autoPlace?: boolean | { marginMil?, clearanceMil?, compactBoard?, emitterArrayStyle?: row|ring, trialRoute?: boolean, routeClearanceMil?, trackRules?: [{ name, nets, minMil, defaultMil }], proximity?: [{ ref, nearRef, pin?, nearPin?, maxDistanceMil }] }, edgeAccess?: [{ ref, edge, mouthXMil, mouthYMil, outwardAngle, maxInsetMil }], place?: [{ ref, xMil, yMil, angle?, layer?, locked? }], tracks?, vias? }, " +
        "intent?: [{ kind:'usb_c_cc'|'ldo_decoupling'|'voltage_divider'|'led_current_limit'|'diff_pair'|'buck_converter', description, refs, params? }] }。ldo_decoupling 每芯片一条 [芯片,电容…]，led_current_limit 每灯一条 [LED,串联电阻]。patch.intent 整体替换非空规则数组。" +
        "铁律：① 所有器件必须先经 eda_lib_search + eda_lib_resolve 核验真实立创 C 编号与封装，填 lcsc 即可自动注入真实引脚/焊盘/封装外框；" +
        "② 设 sch.autoWire: true；以 autoPlaceGroups 按信号流（输入→充电/电源→主控→外围/定时→驱动/输出）均衡分组（中小板 4–6 组、每组尽量 3–8 颗，同组位号按输入→核心→输出排序），每个位号出现一次，接口和终端电阻、IC 和去耦/定时元件同组。发光器件、限流电阻与驱动管单独分区，避开高器件遮挡。PCB 同步参考这些分区。PH-2P 卧贴 C47647 本地朝 +Y，左边旋转 90°，右边 270°，不要仅凭旋转角判断插口方向。网络用功能名，避免用其他器件位号指代通道；" +
        "③ 未指定板边且缺机械图时优先交给 autoPlace，省略 edgeAccess 和整板手算落点；当自动布局触发 PRE009 距离超限或需微调局部摆放时，可用 pcb.place 传 [{ ref, xMil, yMil, angle?, locked: true }] 局部手动锁定问题器件坐标，其余未锁器件仍由 autoPlace 自动排布。已有约束必须保留，按机械图填写 edgeAccess，插口中心和 outwardAngle 是封装本地坐标（0=+X、逆时针），不能用焊脚边或目标板边替代。仅指定目标板边和机械数据时省略该件的 place，autoPlace 自动求解顶层角度和位置并锁定。手动指定的接口位置须保留 locked:true 并核算口面和铜边距。关键去耦同时给出 pin/nearPin；" +
        "④ trialRoute=true 时必须在 autoPlace 同时给出 routeClearanceMil（异网铜间距，含焊盘；勿混用铺铜间距或器件间距）和 trackRules。工程绘制与保存必须使用嘉立创EDA专业版 CLI；" +
        "⑤ Q/D/J 等分立器件的引脚编号一律以 eda_lib_pins/eda_lib_resolve 返回为准，禁止按惯例假设（如 1=阳极、2=C）；预检报错中括号内的引脚名是权威数据，与假设冲突时先修正假设；有意悬空用 ncPins，禁止造共享 'NC' 网络。";

      const normalizeProjectDirArg = (rawDir: string): string => {
        const trimmed = rawDir.trim().replace(/[\\/]+$/, "");
        // 若调用方误将文件夹路径写成 foo/bar.eprj3，自动去掉多余的 .eprj3 后缀以免生成嵌套 .eprj3/.eprj3
        return trimmed.toLowerCase().endsWith(".eprj3") ? trimmed.slice(0, -6) : trimmed;
      };

      const planAttempts = new Map<string, string[]>();

      const planTool = defineRichTool({
        name: "eda_design_plan",
        metadata: { readOnly: true },
        description:
          "只读预检 DesignSpec：注入器件库几何、生成原理图和 PCB 落点并检查连通性、布局与器件距离。PCB 坐标及距离使用 mil。不会写盘。成功时返回 planId，请直接交给 eda_project_build。失败后优先传 draftId 和 patch 局部修正，勿重写无关字段；只有明确需要绝对坐标时才设置 includeGeometry=true。",
        parameters: {
          type: "object",
          properties: {
            design: { type: "object", description: DESIGN_SPEC_SCHEMA_HINT },
            draftId: { type: "string", description: "最近一次预检返回的草稿标识。单独传 draftId 只读回原始 design（草稿在内存中，无需查文件），与 patch 同传则修订并重新预检" },
            patch: {
              type: "object",
              description: "nets 按网名、ncPins 按位号替换完整引脚数组，null 删除该项；components 按 ref 替换完整器件（传 {ref, remove:true} 或 removeComponents:[\"D2\"] 可移除多余器件并同步清理引用）；pcb.place 按 ref 增量合并（传 [{ref, xMil, yMil, angle?, locked:true}] 可局部手动锁定问题器件坐标且不覆盖其他锁定器件，传 {ref, unlock:true} 解除锁定，传 [] 清空手摆列表）；board、sch、pcb、pcb.autoPlace、batteryCharging 仅替换指定子字段（autoPlace:true 保留已有试布参数）。仅画原理图可设 schematicOnly=true。"
            },
            includeGeometry: {
              type: "boolean",
              description: "是否返回全量 resolvedPins/resolvedPads 坐标明细（默认 false；成功或失败均仅返回问题、警告和计数，确需坐标定位时才设 true）"
            }
          },
          additionalProperties: false
        },
        async execute(args) {
          let raw = args["design"];
          let removedEdges: string[] = [];
          let noOpPatch = false;
          let activeDraft: DraftSlot | undefined;
          if (args["draftId"] !== undefined || args["patch"] !== undefined) {
            if (raw !== undefined) throw new Error("design 与 draftId + patch 只能选一种");
            const requestedId = typeof args["draftId"] === "string" ? args["draftId"] : "";
            activeDraft = requestedId ? drafts.get(requestedId) : undefined;
            if (!activeDraft && requestedId) {
              const cachedPlan = plans.get(requestedId);
              if (cachedPlan) {
                activeDraft = { id: cachedPlan.id, design: structuredClone(cachedPlan.raw), noOpCount: 0, lastSummary: "" };
                rememberLru(drafts, activeDraft.id, activeDraft);
              }
            }
            if (!activeDraft) throw new Error("draftId 无效或已过期，请核对最近预检结果");
            if (args["patch"] === undefined) {
              return { output: JSON.stringify({ draftOnly: true, draftId: activeDraft.id, design: activeDraft.design,
                nextStep: "仅读回未通过的草稿。用相同 draftId + patch 修订后预检。" }) };
            }
            const revised = reviseDesign(activeDraft.design, args["patch"]);
            noOpPatch = JSON.stringify(revised) === JSON.stringify(activeDraft.design);
            if (noOpPatch) {
              const nextNoOp = (activeDraft.noOpCount ?? 0) + 1;
              activeDraft = { ...activeDraft, noOpCount: nextNoOp };
              const stop = nextNoOp >= 3;
              if (stop) {
                activeDraft = { ...activeDraft, noOpCount: 0 };
              }
              rememberLru(drafts, activeDraft.id, activeDraft);
              const projectName = typeof activeDraft.design["projectName"] === "string" ? activeDraft.design["projectName"] : "design";
              const msg = `已拒绝无效重复提交（第 ${nextNoOp} 次）：本次 patch 与当前草稿完全一致、产生了 0 改动！请勿原样复读上一次参数。`;
              return edaToolOutput(withEdaOutcome(
                {
                  ok: false,
                  rejected: "no-op-patch",
                  noOpPatch: true,
                  projectName,
                  draftId: activeDraft.id,
                  error: msg,
                  ...(activeDraft.lastSummary ? { previousErrorSummary: activeDraft.lastSummary } : {}),
                  ...(stop ? { convergence: { attempt: nextNoOp, stop: false, reason: "连续 3 次提交无改动的重复 patch" } } : {})
                },
                {
                  status: "failed",
                  summary: msg,
                  nextStep: stop
                    ? "不要重发相同 patch。核对草稿、引脚和报错字段，改用不同的局部修正，再运行预检。"
                    : "必须对报错项做实质修改（例如把缺失引脚追加进 patch.nets 目标网络，或降低细间距网络过高的 minMil，或用 patch.removeComponents 移除多余器件）；若不确定当前草稿内容，可只传 draftId（不传 patch）读回原草稿。",
                  code: stop ? "repair-required" : "NO_OP_PATCH"
                }
              ));
            }
            raw = revised;
            const edgeRefs = (pcb: unknown): string[] => isPlainObj(pcb) && Array.isArray(pcb["edgeAccess"])
              ? pcb["edgeAccess"].flatMap((item: unknown) => isPlainObj(item) && typeof item["ref"] === "string" ? [item["ref"]] : [])
              : [];
            const retained = new Set(edgeRefs(revised["pcb"]));
            removedEdges = edgeRefs(activeDraft.design["pcb"]).filter((ref) => !retained.has(ref));
          }
          if (!isPlainObj(raw)) throw new Error("需要 design 或 draftId + patch");
          let input: Awaited<ReturnType<typeof hydrateDesignFromLibrary>>;
          let checked: ReturnType<typeof engine.planDesign>;
          try {
            input = await hydrateDesignFromLibrary(raw, ctx.getOptional(EdaLibraryServiceKey));
            checked = engine.planDesign(input.design);
          } catch (error) {
            const failedDraft: DraftSlot = { id: randomUUID(), design: structuredClone(raw) };
            rememberLru(drafts, failedDraft.id, failedDraft);
            const message = error instanceof Error ? error.message : String(error);
            return edaToolOutput(withEdaOutcome({ ok: false, draftId: failedDraft.id, error: message }, {
              status: "failed", summary: message, nextStep: "按错误用 draftId + patch 局部修订。patch.components 按 ref 替换完整器件，分组和落点按完整数组替换，pcb.place 用 xMil/yMil，edgeAccess 须给 maxInsetMil。"
            }));
          }
          const { footprintNotes } = input;
          const missing = missingPcbLayout(raw);
          const report = missing ? { ...checked, ok: false, errors: [...checked.errors, missing] } : checked;
          const errSummary = report.errors.slice(0, 5).map((e) => `[${e.code}] ${e.message}`).join("；");
          if (report.ok) {
            planAttempts.delete(report.projectName);
          }
          const planId = report.ok ? randomUUID() : undefined;
          // 即使预检无 error，也保留草稿句柄（绑定到 planId），确保模型看到 PRE013 等 warning 时可直接用 draftId + patch 原地修正
          const savedDraft: DraftSlot = report.ok && planId !== undefined
            ? { id: planId, design: structuredClone(raw), noOpCount: 0, lastSummary: "" }
            : { id: randomUUID(), design: structuredClone(raw), noOpCount: 0, lastSummary: errSummary };
          if (planId !== undefined) {
            // 新预检成功时作废旧 planId 与旧草稿，防止误建或回修过期方案；失败的试探性预检不清空有效 planId
            plans.clear();
            drafts.clear();
            rememberLru(plans, planId, { id: planId, input, raw: structuredClone(raw) });
          }
          rememberLru(drafts, savedDraft.id, savedDraft);
          const includeGeometry = args["includeGeometry"] === true;
          const payload = includeGeometry
            ? { ...report, ...(footprintNotes.length ? { footprintNotes } : {}) }
            : {
                ok: report.ok,
                projectName: report.projectName,
                board: report.board,
                chargingEstimate: report.chargingEstimate,
                errors: report.errors,
                warnings: report.warnings,
                ...(report.placementTrials ? { placementTrials: report.placementTrials } : {}),
                resolvedComponentCount: Object.keys(report.resolvedPins).length,
                resolvedPinCount: Object.values(report.resolvedPins).reduce(
                  (acc, m) => acc + Object.keys(m).length,
                  0
                ),
                resolvedPadCount: Object.values(report.resolvedPads).reduce(
                  (acc, m) => acc + Object.keys(m).length,
                  0
                ),
                ...(footprintNotes.length ? { footprintNotes } : {})
              };
          // 优先突出网表声明冲突（PRE007）等根因错误，避免被派生的自动连线断路（PRE003）掩盖
          const firstIssue =
            report.errors.find((issue) => issue.code === "PRE007" && issue.fieldPath === "nets") ??
            report.errors[0];
          let convergence: { readonly attempt: number; readonly stop: boolean; readonly reason: string } | undefined;
          let repeatedSameError = false;
          if (!report.ok) {
            const signature = JSON.stringify(report.errors.map((issue) =>
              [issue.code, issue.fieldPath, issue.ref, issue.pin, issue.net, issue.message]
            ).sort());
            const history = planAttempts.get(report.projectName) ?? [];
            const prevSame = history.length > 0 && history[history.length - 1] === signature;
            const tracked = trackRepeatedSignature(history, signature, 3);
            planAttempts.set(report.projectName, history);
            repeatedSameError = prevSame && !tracked.stop;
            if (tracked.stop || tracked.attempt >= 8) {
              convergence = {
                attempt: tracked.attempt,
                stop: false,
                reason: tracked.stop ? "相同预检错误签名连续出现 3 次" : "该工程累计预检失败达到 8 次"
              };
              // 提醒切换修复方法后重新统计
              planAttempts.delete(report.projectName);
            }
          }
          // 为 PRE010 缺失引脚补充同器件其余引脚当前连接与电源/地网络现状，避免模型盲改或反复重发漏脚的 patch.nets
          const pre010Issues = report.errors.filter((issue) => issue.code === "PRE010" && issue.ref && issue.pin);
          let pre010Context:
            | {
                readonly missingPins: readonly string[];
                readonly siblingConnections: Readonly<Record<string, readonly string[]>>;
                readonly existingPowerAndGroundNets: Readonly<Record<string, readonly string[]>>;
              }
            | undefined;
          if (pre010Issues.length > 0 && isPlainObj(raw["nets"])) {
            const missingPins = pre010Issues.map((issue) => `${issue.ref}.${issue.pin}`);
            const missingRefs = new Set(pre010Issues.map((issue) => issue.ref!));
            const siblingConnections: Record<string, string[]> = {};
            const existingPowerAndGroundNets: Record<string, readonly string[]> = {};
            for (const [netName, members] of Object.entries(raw["nets"])) {
              if (!Array.isArray(members)) continue;
              const pins = members.filter((m): m is string => typeof m === "string");
              if (
                Object.keys(existingPowerAndGroundNets).length < 6 &&
                (isGroundNet(netName) || isPowerNetName(netName))
              ) {
                existingPowerAndGroundNets[netName] = pins;
              }
              for (const pin of pins) {
                const ref = pin.split(".")[0];
                if (ref && missingRefs.has(ref)) {
                  const list = siblingConnections[ref] ?? [];
                  list.push(`${pin}→${netName}`);
                  siblingConnections[ref] = list;
                }
              }
            }
            pre010Context = { missingPins, siblingConnections, existingPowerAndGroundNets };
          }
          // 保留多项修正提示，允许按依赖分组处理。
          const allFixes = report.errors
            .map((issue, index) => `${index + 1}) [${issue.ref ?? issue.net ?? issue.code}] ${issue.fixHint ?? issue.message}`)
            .slice(0, 8);
          const repeatWarn = noOpPatch
            ? `【无效重复提交】本次 patch 与当前草稿完全一致、未产生任何实质改动！${
                pre010Context
                  ? `缺失引脚 ${pre010Context.missingPins.join("、")} 仍未出现在任何网络中，请对照 pre010Context.existingPowerAndGroundNets 把它们显式追加进目标网络（或用 patch.removeComponents 移除），严禁原样重发上次 patch！`
                  : "请实质修改报错对应字段，严禁原样重发上次 patch！"
              }`
            : repeatedSameError
              ? "注意：本次预检错误与上一轮完全相同，请不要重复发送相同 patch，务必实质修改报错项（如把缺失引脚加入 patch.nets 目标网络、用 patch.removeComponents 移除未用器件，或用 patch.pcb.place 传入 [{ ref, xMil, yMil, angle, locked: true }] 手动锁定问题器件坐标）。"
              : "";
          const nextStep = report.ok
            ? raw["schematicOnly"] === true ? "仅原理图预检通过，构建后不要布线。"
              : report.warnings.length > 0 && planId !== undefined
                ? `预检无错误但存在 ${report.warnings.length} 项警告，请先核对警告并用 draftId=${planId} + patch 原地修正后再构建；确认无误后再将 planId 交给 eda_project_build。`
                : "将 planId 交给 eda_project_build；新建时省略 projectDir 和 overwrite，设计变更后重新预检。库试布只作初筛，机械孔槽以工程回读为准。"
            : convergence
              ? "切换修复方法，先核对错误根因，逐项修改并重新预检，禁止重发相同输入。"
              : firstIssue
              ? repeatWarn + (allFixes.length > 1
                ? `预检共有 ${report.errors.length} 项错误，可逐项或按关联分组修正，每次修改后重新运行 eda_design_plan（只改这些条目，不要重写其余设计，也不要改为自己手算坐标编写 sch.wires）：${allFixes.join(" ")}`
                : `按 ${firstIssue.fieldPath ?? "对应 DesignSpec 字段"} 修正：${firstIssue.fixHint}；然后重新运行 eda_design_plan。`)
              : "检查预检错误详情，修正 DesignSpec 后重新运行 eda_design_plan。";
          return edaToolOutput(withEdaOutcome(
            {
              ...payload,
              ...(noOpPatch ? { noOpPatch: true } : {}),
              ...(pre010Context ? { pre010Context } : {}),
              ...(removedEdges.length ? {
                edgeWarning: `本次数组整体替换已移除 ${removedEdges.join("、")} 的板边约束。若仍需，请恢复完整 edgeAccess 和 place。`
              } : {}),
              ...(!report.ok || report.warnings.length > 0 ? { draftId: savedDraft.id } : {}),
              ...(planId !== undefined ? { planId } : {}),
              ...(convergence ? { convergence } : {})
            },
            {
              status: !report.ok || convergence ? "failed" : "succeeded",
              summary: report.ok
                ? (report.warnings.length > 0 ? `离线写入预检通过（含 ${report.warnings.length} 项待核对警告）。` : "离线写入预检通过。")
                : `预检剩余 ${report.errors.length} 项错误。${firstIssue?.message ?? "请核对错误详情。"}`,
              nextStep: !report.ok ? "用本次 draftId + patch 局部修订。" + nextStep : nextStep,
              ...(convergence ? { code: "repair-required" } : (!report.ok && firstIssue ? { code: firstIssue.code } : {}))
            }
          ));
        }
      });

      const recordProjectFileChanges = (
        projectDir: string,
        relFiles: readonly string[],
        kind: "create" | "edit",
        label: string
      ): void => {
        const taskPlan = ctx.getOptional(TaskPlanServiceKey);
        if (!taskPlan) return;
        const projAbs = isAbsolute(projectDir) ? projectDir : resolve(config.rootDir, projectDir);
        for (const relFile of relFiles) {
          const fullAbs = resolve(projAbs, relFile);
          const relFromRoot = relative(config.rootDir, fullAbs).replace(/\\/g, "/");
          if (!relFromRoot || relFromRoot.startsWith("..")) continue;
          taskPlan.recordFileChange({
            path: relFromRoot,
            kind,
            addedLines: 0,
            removedLines: 0,
            diffLines: [`[EDA 产物] ${label}: ${relFromRoot}`]
          });
        }
      };

      const emitPublished = (summary: Eprj3ProjectSummary, action: "build" | "copy" = "build") => {
        const modifiedFiles = [
          basename(summary.manifestPath),
          ...summary.sheets.map((s) => s.relPath),
          ...summary.pcbs.map((p) => p.relPath)
        ];
        recordProjectFileChanges(
          summary.projectDir,
          modifiedFiles,
          action === "copy" ? "create" : "create",
          `${summary.projectName} (${action === "copy" ? "工程副本" : "工程构建"})`
        );
        return ctx.emit("eda:project:changed", {
          projectDir: summary.projectDir,
          projectName: summary.projectName,
          action,
          modifiedFiles
        });
      };

      const copyTool: ToolDefinition = {
        name: "eda_project_copy",
        description: "复制工程目录（.eprj3，仅限已保存到磁盘的内容），在 output/<副本名> 新建独立副本用于回归测试或备份。保留离线草稿标记，不覆盖或修改原工程。后续仅使用返回的 projectDir。",
        parameters: {
          type: "object",
          properties: {
            projectDir: { type: "string", description: "工作区内已保存的源工程目录" },
            targetDir: { type: "string", description: "尚不存在的目标目录，如 output/demo_retest" }
          },
          required: ["projectDir", "targetDir"],
          additionalProperties: false
        },
        async execute(args) {
          const { projectDir, targetDir } = args;
          if (typeof projectDir !== "string" || !projectDir.trim() || typeof targetDir !== "string" || !targetDir.trim()) {
            throw new Error("projectDir 和 targetDir 必须为非空目录路径");
          }
          const summary = await engine.copyProject(projectDir, targetDir);
          await emitPublished(summary, "copy");
          return JSON.stringify({ ok: true, written: true, projectDir: summary.projectDir, summary });
        }
      };

      const buildTool = defineRichTool({
        name: "eda_project_build",
        description:
          "通过嘉立创EDA专业版 CLI 构建并保存 `.eprj3` 工程。优先传入 eda_design_plan 最近成功返回的 planId，或直接传入 design，两者只能选一个。客户端断连、实例化或保存失败时停止。若发布错误返回暂存路径，使用 eda_project_retry_publish 重试。",
        parameters: {
          type: "object",
          properties: {
            projectDir: {
              type: "string",
              description: "可选。省略时在 output/<工程名> 新建，同名自动加编号。明确重建时传原工程目录。"
            },
            design: { type: "object", description: DESIGN_SPEC_SCHEMA_HINT },
            planId: { type: "string", description: "最近一次成功预检返回的 planId；传此字段时省略 design" },
            planOnly: { type: "boolean", description: "true 时仅预检不落盘" },
            overwrite: { type: "boolean", description: "仅用户明确要求原地重建并允许丢弃原工程时使用。补布局、修错或同名新建时省略此项和 projectDir。" },
            mode: {
              type: "string",
              enum: ["client", "auto"],
              description: "默认 client，兼容旧值 auto，两者均要求嘉立创EDA CLI 成功保存"
            },
            includeGeometry: {
              type: "boolean",
              description: "是否在返回值中包含 plan.resolvedPins/resolvedPads 全量坐标（默认 false；成功或失败均仅返回问题、警告和计数，确需坐标定位时才设 true）"
            }
          },
          additionalProperties: false
        },
        async execute(args) {
          const buildFailure = (message: string, nextStep: string, code?: string) =>
            edaToolOutput(withEdaOutcome(
              { ok: false, written: false, error: message },
              {
                status: "failed",
                summary: message,
                nextStep,
                ...(code ? { code } : {})
              }
            ));
          const mode = args["mode"];
          if (mode !== undefined && mode !== "client" && mode !== "auto") {
            return buildFailure(
              "工程构建仅支持嘉立创EDA CLI。",
              "使用 client 或 auto 模式；只需预检时调用 eda_design_plan。",
              "unsupported-build-mode"
            );
          }
          const design = args["design"];
          const planId = args["planId"];
          if ((planId === undefined) === (design === undefined)) {
            return buildFailure(
              "构建需要 planId 或 design，且只能传其中一个。",
              "提供最近一次成功预检的 planId，或直接提供 design；不可同时提供。"
            );
          }
          const cached = typeof planId === "string" ? plans.get(planId) : undefined;
          if (planId !== undefined && !cached) {
            return buildFailure(
              "planId 无效或已过期。",
              "重新调用 eda_design_plan 获取最新 planId，然后重试构建。",
              "expired-plan"
            );
          }
          let hydrated: unknown;
          let footprintNotes: readonly string[];
          try {
            const input = cached?.input ??
              await hydrateDesignFromLibrary(design, ctx.getOptional(EdaLibraryServiceKey));
            hydrated = input.design;
            footprintNotes = input.footprintNotes;
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return buildFailure(
              message,
              "检查器件库服务和缓存连接后重新预检；若错误指出具体器件，先修正器件标识或几何。",
              "library-hydration-failed"
            );
          }
          let result: Eprj3BuildResult;
          if (isPlainObj(hydrated)) {
            const missing = missingPcbLayout(hydrated);
            if (missing) {
              const missingDraft: DraftSlot = { id: randomUUID(), design: structuredClone(isPlainObj(design) ? design : hydrated) };
              rememberLru(drafts, missingDraft.id, missingDraft);
              return edaToolOutput(withEdaOutcome({
                ok: false, written: false, draftId: missingDraft.id, plan: { ok: false, errors: [missing], warnings: [] }
              }, { status: "failed", summary: missing.message, nextStep: missing.fixHint, code: missing.code }));
            }
          }
          try {
            result = await engine.buildDesign(hydrated, {
              ...(typeof args["projectDir"] === "string"
                ? { projectDir: normalizeProjectDirArg(args["projectDir"]) }
                : {}),
              ...(typeof args["planOnly"] === "boolean" ? { planOnly: args["planOnly"] } : {}),
              ...(typeof args["overwrite"] === "boolean" ? { overwrite: args["overwrite"] } : {}),
              mode: "client"
            });
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            const stageDir =
              typeof error === "object" && error !== null && "stageDir" in error &&
              typeof error.stageDir === "string"
                ? error.stageDir
                : undefined;
            return edaToolOutput(withEdaOutcome(
              { ok: false, written: false, error: message, ...(stageDir ? { stageDir } : {}) },
              {
                status: stageDir ? "partial" : "failed",
                summary: message,
                nextStep: stageDir
                  ? `已保留经客户端保存和回读验证的暂存成果。调用 eda_project_retry_publish，stageDir=${stageDir}，asNew=true 另存副本，不要重新构建。`
                  : "根据 error 修正明确指出的输入或恢复嘉立创EDA CLI 后重试；确认原因前不要重复写入。",
                ...(stageDir ? { code: "publish-pending" } : error instanceof ClientDocumentSaveError ? { code: "client-save-failed" } : {})
              }
            ));
          }
          if (result.written && result.summary) {
            await emitPublished(result.summary);
          }
          const includeGeometry = args["includeGeometry"] === true;
          const compactPlan = includeGeometry
            ? result.plan
            : {
                ok: result.plan.ok,
                projectName: result.plan.projectName,
                chargingEstimate: result.plan.chargingEstimate,
                errors: result.plan.errors,
                warnings: result.plan.warnings,
                resolvedPinCount: Object.values(result.plan.resolvedPins).reduce(
                  (acc, m) => acc + Object.keys(m).length,
                  0
                ),
                resolvedPadCount: Object.values(result.plan.resolvedPads).reduce(
                  (acc, m) => acc + Object.keys(m).length,
                  0
                )
              };
          const original = cached?.raw ?? design;
          const failedPlan = !result.plan.ok && !result.written && isPlainObj(original);
          let failedDraftId: string | undefined;
          if (failedPlan) {
            if (typeof planId === "string") plans.delete(planId);
            const failedDraft: DraftSlot = { id: randomUUID(), design: structuredClone(original) };
            rememberLru(drafts, failedDraft.id, failedDraft);
            failedDraftId = failedDraft.id;
          }
          const payload: Record<string, unknown> = {
            ...result,
            plan: compactPlan,
            ...(failedDraftId ? { draftId: failedDraftId } : {}),
            ...(result.written && isPlainObj(hydrated) && hydrated["schematicOnly"] !== true && isPlainObj(hydrated["nets"])
              ? { availableNets: Object.keys(hydrated["nets"]), routeHint: "优先直接调用 eda_route_design(projectDir) 一次性完成全板规则驱动 45° 倒角布线，检查返回的 pour、飞线与 DRC，已确认双面铺铜时不重复创建；仅在存在残留未布通网络、EP 散热过孔或 D018 丝印微调时再调用 eda_pcb_transaction。" }
              : {}),
            ...(footprintNotes.length ? { footprintNotes } : {})
          };
          const firstIssue = result.plan.errors[0];
          if (args["planOnly"] === true && result.ok && result.plan.ok) {
            return edaToolOutput(withEdaOutcome(payload, {
              status: "succeeded", summary: "构建预检通过，未写入工程。",
              nextStep: "确认设计后移除 planOnly 再构建。"
            }));
          }
          const success = result.ok && result.written;
          return edaToolOutput(withEdaOutcome(payload, {
            status: success ? "succeeded" : result.ok ? "partial" : "failed",
            summary: success ? "客户端构建、保存、回读与发布均已确认。" :
              firstIssue?.message ?? "工程尚未完成客户端保存和发布。",
            nextStep: success
              ? isPlainObj(hydrated) && hydrated["schematicOnly"] === true ? "仅构建了原理图，请复核 ERC。PCB 未放置器件，不可布线或交付制造。"
              : "开始 PCB 布线：优先直接调用 eda_route_design(projectDir) 一次性完成全板规则驱动 45° 倒角布线，检查返回的 pour、飞线与 DRC，已确认双面铺铜时不重复创建；若存在大功率 EP 焊盘散热过孔、个别残留飞线或 D018 丝印压焊盘，再用 eda_pcb_transaction 做针对性局部修补（无需逐网手算全板走线坐标）。完成后复核飞线、客户端 DRC 和截图。"
              : firstIssue
                ? `按 ${firstIssue.fieldPath ?? "对应 DesignSpec 字段"} 修正：${firstIssue.fixHint}；用 draftId + patch 重新预检。`
                : "检查 saved、written 和错误详情；若返回 stageDir，使用 eda_project_retry_publish，不要重新构建。",
            ...(!success && firstIssue ? { code: firstIssue.code } : {})
          }));
        }
      });

      const retryPublishTool = defineRichTool({
        name: "eda_project_retry_publish",
        description: "将嘉立创EDA CLI 已保存并经 LinEDA 回读验证的暂存工程重新发布到原目标。",
        parameters: {
          type: "object",
          properties: {
            asNew: { type: "boolean", description: "原目录占用时另存到 output 下自动分配的新目录，保留原工程和暂存" },
            stageDir: { type: "string", description: "eda_project_build 发布失败时返回的暂存目录" }
          },
          required: ["stageDir"],
          additionalProperties: false
        },
        async execute(args) {
          const stageDir = args["stageDir"];
          if (typeof stageDir !== "string" || !stageDir.trim()) throw new Error("stageDir 必须是非空路径");
          try {
            const summary = await engine.retryPublish(stageDir, args["asNew"] === true);
            await emitPublished(summary);
            return edaToolOutput(withEdaOutcome(
              { ok: true, written: true, projectDir: summary.projectDir, instantiationMode: "client", summary },
              {
                status: "succeeded",
                summary: "已将原暂存成果发布到目标工程。",
                nextStep: "只使用返回的 projectDir 核对布局、布线和客户端 DRC，无需重新构建。"
              }
            ));
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return edaToolOutput(withEdaOutcome(
              { ok: false, written: false, stageDir, error: message },
              {
                status: "partial",
                summary: message,
                nextStep: args["asNew"] === true ? "保留暂存目录，检查路径占用与权限，解决根因后再发布。" : "禁止反复重试原目标。用同一 stageDir 和 asNew=true 另存一次。",
                code: args["asNew"] === true ? "repair-required" : "publish-pending"
              }
            ));
          }
        }
      });

      const schPolishTool = defineRichTool({
        name: "eda_sch_polish",
        description:
          "原理图精修：平移器件位号和标称值，调整可见导线网络名的对齐方式，保留网络锚点和 PCB。调整后复查 L007。",
        parameters: {
          type: "object",
          properties: {
            projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录路径" },
            refs: {
              type: "array",
              items: { type: "string" },
              description: "可选：仅微调指定位号的文字属性（默认对全页存在碰撞的可见文字自动避让）"
            }
          },
          required: ["projectDir"],
          additionalProperties: false
        },
        async execute(args) {
          const projectDir = normalizeProjectDirArg(String(args["projectDir"] ?? ""));
          const refs = Array.isArray(args["refs"])
            ? args["refs"].filter((r): r is string => typeof r === "string" && r.trim() !== "")
            : undefined;
          const res = await polishSchematicLabelsInPlace(config.rootDir, projectDir, refs?.length ? { refs } : undefined);
          if (res.attrsMoved > 0) {
            recordProjectFileChanges(
              res.projectDir,
              [join("SHEET", "1.esch2")],
              "edit",
              `原理图文字精修 (${res.attrsMoved} 处)`
            );
          }
          return edaToolOutput(withEdaOutcome({ ...res }, {
            status: "succeeded",
            summary: res.message,
            nextStep: res.attrsMoved > 0
              ? "已原地微调原理图文字。建议复跑 eda_verify_all 或 eda_quality_audit 确认 L007 清零。"
              : "没有可自动调整的文字，若仍有 L007 请结合截图复核，勿反复精修。"
          }));
        }
      });

      for (const tool of [inspectTool, geometryTool, planTool, copyTool, buildTool, retryPublishTool, schPolishTool]) {
        ctx.onDispose(tools.register(tool));
      }
    }
  };
}

/** 公开子路径入口默认导出：独立 LinCode 宿主经 `packageName` + `subpath` 装配。 */
export default createEdaEprj3Plugin();
