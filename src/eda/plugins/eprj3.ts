/**
 * LinEDA Official Plugin - `.eprj3` 离线工程引擎插件 (eda-eprj3)
 *
 * 提供 `Eprj3EngineServiceKey`，并向 `ToolRegistryKey` 注册 5 个强类型工具：
 * - 只读工具（Plan/Build 均放行）：`eda_project_inspect`、`eda_geometry_query`、`eda_design_plan`
 * - 写入工具（需 Build 模式与审批治理）：`eda_project_build`、`eda_project_patch`
 *
 * 公开入口：`lineda/eda/plugins/eprj3`（默认导出插件定义，供独立 LinCode 宿主装配）。
 */

import { resolve } from "node:path";
import {
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition,
  type ToolDefinition
} from "lincode/sdk";
import {
  EdaLibraryServiceKey,
  Eprj3EngineServiceKey,
  JlcCliServiceKey,
  type EdaLibraryService,
  type Eprj3PatchOperation
} from "../contracts/eda.ts";
import { createEprj3EngineService } from "../eprj3/service.ts";

export interface EdaEprj3PluginConfig {
  readonly rootDir: string;
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePatchOperations(raw: unknown): readonly Eprj3PatchOperation[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("operations 必须是非空数组");
  }
  const ops: Eprj3PatchOperation[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObj(item) || typeof item["op"] !== "string") {
      throw new Error(`operations[${i}] 必须是包含 op 字段的对象`);
    }
    const op = item["op"];
    if (op === "move_pcb_component") {
      if (
        typeof item["ref"] !== "string" ||
        typeof item["xMil"] !== "number" ||
        typeof item["yMil"] !== "number"
      ) {
        throw new Error(`operations[${i}] move_pcb_component 缺少 ref/xMil/yMil`);
      }
      ops.push({
        op,
        ref: item["ref"],
        xMil: item["xMil"],
        yMil: item["yMil"],
        ...(typeof item["pcbName"] === "string" ? { pcbName: item["pcbName"] } : {}),
        ...(typeof item["angle"] === "number" ? { angle: item["angle"] } : {}),
        ...(typeof item["allowMoveLocked"] === "boolean"
          ? { allowMoveLocked: item["allowMoveLocked"] }
          : {})
      });
    } else if (op === "move_sch_component") {
      if (
        typeof item["ref"] !== "string" ||
        typeof item["x"] !== "number" ||
        typeof item["y"] !== "number"
      ) {
        throw new Error(`operations[${i}] move_sch_component 缺少 ref/x/y`);
      }
      ops.push({
        op,
        ref: item["ref"],
        x: item["x"],
        y: item["y"],
        ...(typeof item["sheetPath"] === "string" ? { sheetPath: item["sheetPath"] } : {}),
        ...(typeof item["rotation"] === "number" ? { rotation: item["rotation"] } : {})
      });
    } else if (op === "add_pcb_track") {
      if (
        typeof item["net"] !== "string" ||
        typeof item["layerId"] !== "number" ||
        typeof item["widthMil"] !== "number" ||
        typeof item["startXMil"] !== "number" ||
        typeof item["startYMil"] !== "number" ||
        typeof item["endXMil"] !== "number" ||
        typeof item["endYMil"] !== "number"
      ) {
        throw new Error(
          `operations[${i}] add_pcb_track 缺少必要字段（必填: net:string, layerId:number(1=Top|2=Bottom), widthMil:number, startXMil:number, startYMil:number, endXMil:number, endYMil:number）`
        );
      }
      ops.push({
        op,
        net: item["net"],
        layerId: item["layerId"],
        widthMil: item["widthMil"],
        startXMil: item["startXMil"],
        startYMil: item["startYMil"],
        endXMil: item["endXMil"],
        endYMil: item["endYMil"],
        ...(typeof item["pcbName"] === "string" ? { pcbName: item["pcbName"] } : {})
      });
    } else if (op === "add_pcb_via") {
      if (
        typeof item["net"] !== "string" ||
        typeof item["xMil"] !== "number" ||
        typeof item["yMil"] !== "number" ||
        typeof item["holeMil"] !== "number" ||
        typeof item["diameterMil"] !== "number"
      ) {
        throw new Error(
          `operations[${i}] add_pcb_via 缺少必要字段（必填: net:string, xMil:number, yMil:number, holeMil:number, diameterMil:number）`
        );
      }
      ops.push({
        op,
        net: item["net"],
        xMil: item["xMil"],
        yMil: item["yMil"],
        holeMil: item["holeMil"],
        diameterMil: item["diameterMil"],
        ...(typeof item["pcbName"] === "string" ? { pcbName: item["pcbName"] } : {})
      });
    } else if (op === "update_attr") {
      if (
        typeof item["fileRelPath"] !== "string" ||
        typeof item["ref"] !== "string" ||
        typeof item["key"] !== "string" ||
        typeof item["value"] !== "string"
      ) {
        throw new Error(`operations[${i}] update_attr 缺少 fileRelPath/ref/key/value`);
      }
      ops.push({
        op,
        fileRelPath: item["fileRelPath"],
        ref: item["ref"],
        key: item["key"],
        value: item["value"]
      });
    } else if (op === "delete_record") {
      if (
        typeof item["fileRelPath"] !== "string" ||
        typeof item["recordId"] !== "string" ||
        typeof item["recordType"] !== "string"
      ) {
        throw new Error(`operations[${i}] delete_record 缺少 fileRelPath/recordId/recordType`);
      }
      ops.push({
        op,
        fileRelPath: item["fileRelPath"],
        recordId: item["recordId"],
        recordType: item["recordType"]
      });
    } else {
      throw new Error(`operations[${i}] 不支持的操作类型 '${op}'`);
    }
  }
  return ops;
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
      (device ? library.getCachedGeometry?.({ name: device }) : undefined);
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
      (device ? library.getCachedGeometry?.({ name: device }) : undefined);
    if (!cached) return entry;

    const next: Record<string, unknown> = { ...entry };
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
    const declaredFp = typeof entry["footprint"] === "string" ? entry["footprint"].trim() : "";
    if (cached.device.footprintName && (!declaredFp || declaredFp !== cached.device.footprintName)) {
      const ref = typeof entry["ref"] === "string" ? entry["ref"] : "?";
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

export function createEdaEprj3Plugin(): PluginDefinition<EdaEprj3PluginConfig> {
  return {
    id: "eda-eprj3",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [EdaLibraryServiceKey, JlcCliServiceKey],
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
      ctx.provide(Eprj3EngineServiceKey, engine);

      const tools = ctx.get(ToolRegistryKey);

      const inspectTool: ToolDefinition = {
        name: "eda_project_inspect",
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
        description:
          "只读提取 `.eprj3` 工程几何信息。默认 detail='summary' 返回紧凑摘要（器件坐标/封装/板框/统计，节省 85%+ Token）；需要逐脚/逐焊盘坐标时传 detail='pins'，需要走线与过孔 recordId/坐标（供 eda_project_patch 局部删改）传 detail='routing'（可配合 net 过滤），全量原始几何传 detail='full'。",
        parameters: {
          type: "object",
          properties: {
            projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录路径" },
            detail: {
              type: "string",
              enum: ["summary", "pins", "routing", "full"],
              description: "输出粒度：summary（默认，紧凑摘要）、pins（含引脚/焊盘坐标）、routing（走线/过孔 recordId 与坐标，支持 net 过滤）、full（全量原始几何）"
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
            })),
            pcbs: report.pcbs.map((p) => ({
              pcbName: p.pcbName,
              outline: p.outline ? { bbox: p.outline.bbox, wMil: p.outline.widthMil, hMil: p.outline.heightMil } : null,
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
                  ? { pads: c.pads.map((pd) => ({ n: pd.number, at: pd.pcbAt, net: pd.netName })) }
                  : { padCount: c.pads.length })
              }))
            }))
          };
          return JSON.stringify(compact);
        }
      };

      const DESIGN_SPEC_SCHEMA_HINT =
        "结构化 DesignSpec 对象：{ projectName, schematicTitle?, pcbTitle?, sheets?, " +
        "board: { widthMm, heightMm, layers?: 2|4 }, " +
        "components: [{ ref, value, symbol, footprint, device?, lcsc, ncPins? }], " +
        "nets: { [netName]: ['U1.1','R1.2'] }, " +
        "evidence?: [{ ref, sourceUrl, locator, finding }], " +
        "sch: { autoWire: true, autoPlaceGroups?: [['J1','C1'],['U1','C2']], place?: [{ ref, sheet?, x, y, rotation? }], flags?, wires? }, " +
        "pcb?: { autoPlace?: boolean | { marginMil?, clearanceMil?, proximity?: [{ ref, nearRef, maxDistanceMil }] }, place?: [{ ref, xMil, yMil, angle?, layer?, locked? }], tracks?, vias? }, " +
        "intent?: [{ kind:'usb_c_cc'|'ldo_decoupling'|'voltage_divider'|'led_current_limit'|'diff_pair'|'buck_converter', description, refs, params? }] }。" +
        "铁律：① 所有器件必须先经 eda_lib_search + eda_lib_resolve 核验真实立创 C 编号与封装，填 lcsc 即可自动注入真实引脚/焊盘/封装外框；" +
        "② 设 sch.autoWire: true；以 autoPlaceGroups 按信号流提供位号分组，由工具生成默认落点，也可显式提供 10 mil 单位的落点；" +
        "③ pcb.autoPlace: true 已升级为连通性驱动短走线分区布局（左输入→中主控→右输出、热回路紧贴、SW/FB 隔离），也可显式提供 pcb.place 锁定关键器件；" +
        "④ 禁止在客户端在线时降级 mode='offline'。";

      const normalizeProjectDirArg = (rawDir: string): string => {
        const trimmed = rawDir.trim().replace(/[\\/]+$/, "");
        // 若调用方误将文件夹路径写成 foo/bar.eprj3，自动去掉多余的 .eprj3 后缀以免生成嵌套 .eprj3/.eprj3
        return trimmed.toLowerCase().endsWith(".eprj3") ? trimmed.slice(0, -6) : trimmed;
      };

      const planTool: ToolDefinition = {
        name: "eda_design_plan",
        description:
          "只读预检 DesignSpec：注入器件库几何、生成原理图和 PCB 落点并检查连通性、布局与器件距离。PCB 坐标及距离使用 mil。不会写盘。",
        parameters: {
          type: "object",
          properties: {
            design: { type: "object", description: DESIGN_SPEC_SCHEMA_HINT },
            includeGeometry: {
              type: "boolean",
              description: "是否返回全量 resolvedPins/resolvedPads 坐标明细（默认 false，零错误时仅返回计数摘要以大幅节省 Token）"
            }
          },
          required: ["design"],
          additionalProperties: false
        },
        async execute(args) {
          const library = ctx.getOptional(EdaLibraryServiceKey);
          const { design: hydrated, footprintNotes } = await hydrateDesignFromLibrary(args["design"], library);
          const report = engine.planDesign(hydrated);
          const includeGeometry = args["includeGeometry"] === true || !report.ok;
          const payload = includeGeometry
            ? { ...report, ...(footprintNotes.length ? { footprintNotes } : {}) }
            : {
                ok: report.ok,
                projectName: report.projectName,
                errors: report.errors,
                warnings: report.warnings,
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
          return JSON.stringify(payload);
        }
      };

      const buildTool: ToolDefinition = {
        name: "eda_project_build",
        description:
          "基于 DesignSpec 构建 `.eprj3` 工程。默认 mode='auto'：客户端在线时先核对官方器件并进行两阶段实例化，实例化失败时可按原覆盖权限回退为离线草稿。mode='client' 要求客户端实例化成功。",
        parameters: {
          type: "object",
          properties: {
            projectDir: {
              type: "string",
              description: "目标工程文件夹路径（相对于工程根目录，例如 '12V_to_5V_Buck'，勿加 .eprj3 后缀）"
            },
            design: { type: "object", description: DESIGN_SPEC_SCHEMA_HINT },
            planOnly: { type: "boolean", description: "true 时仅预检不落盘" },
            overwrite: { type: "boolean", description: "是否允许覆盖已有工程（默认 false）" },
            mode: {
              type: "string",
              enum: ["auto", "client", "offline"],
              description: "构建模式：auto（默认，客户端在线强制官方实例化）、client（强制客户端官方实例化）、offline（仅离线草稿）"
            },
            includeGeometry: {
              type: "boolean",
              description: "是否在返回值中包含 plan.resolvedPins/resolvedPads 全量坐标（默认 false，大幅节省 Token）"
            }
          },
          required: ["projectDir", "design"],
          additionalProperties: false
        },
        async execute(args) {
          const library = ctx.getOptional(EdaLibraryServiceKey);
          const { design: hydrated, footprintNotes } = await hydrateDesignFromLibrary(args["design"], library);
          const modeRaw = args["mode"];
          const mode =
            modeRaw === "auto" || modeRaw === "client" || modeRaw === "offline"
              ? modeRaw
              : undefined;
          const result = await engine.buildDesign(hydrated, {
            projectDir: normalizeProjectDirArg(String(args["projectDir"] ?? "")),
            ...(typeof args["planOnly"] === "boolean" ? { planOnly: args["planOnly"] } : {}),
            ...(typeof args["overwrite"] === "boolean" ? { overwrite: args["overwrite"] } : {}),
            ...(mode !== undefined ? { mode } : {})
          });
          if (result.written && result.summary) {
            await ctx.emit("eda:project:changed", {
              projectDir: result.projectDir,
              projectName: result.summary.projectName,
              action: "build",
              modifiedFiles: [
                `${result.summary.projectName}.eprj3`,
                ...result.summary.sheets.map((s) => s.relPath),
                ...result.summary.pcbs.map((p) => p.relPath)
              ]
            });
          }
          const includeGeometry = args["includeGeometry"] === true || !result.plan.ok;
          const compactPlan = includeGeometry
            ? result.plan
            : {
                ok: result.plan.ok,
                projectName: result.plan.projectName,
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
          const payload: Record<string, unknown> = {
            ...result,
            plan: compactPlan,
            ...(footprintNotes.length ? { footprintNotes } : {})
          };
          if (result.instantiationMode === "offline") {
            payload["offlineWarning"] =
              "当前工程为离线草稿。投产交付前请使用 mode='client' 完成嘉立创官方实例化并复核结果。";
          }
          return JSON.stringify(payload);
        }
      };

      const patchTool: ToolDefinition = {
        name: "eda_project_patch",
        description:
          "对已有 `.eprj3` 工程执行记录级无损增量 Patch，保留未修改行与手工成果。支持的操作及必填字段：" +
          "(1) move_pcb_component: {op, ref, xMil, yMil, angle?, pcbName?, allowMoveLocked?}; " +
          "(2) move_sch_component: {op, ref, x, y, rotation?, sheetPath?}; " +
          "(3) add_pcb_track: {op, net, layerId(1=Top|2=Bottom), widthMil, startXMil, startYMil, endXMil, endYMil, pcbName?}; " +
          "(4) add_pcb_via: {op, net, xMil, yMil, holeMil, diameterMil, pcbName?}; " +
          "(5) update_attr: {op, fileRelPath, ref, key, value}; " +
          "(6) delete_record: {op, fileRelPath, recordId, recordType}。",
        parameters: {
          type: "object",
          properties: {
            projectDir: { type: "string", description: "已有 .eprj3 工程目录路径（工作区内）" },
            operations: {
              type: "array",
              description: "增量操作列表（move_pcb_component / move_sch_component / add_pcb_track / add_pcb_via / update_attr / delete_record）",
              items: { type: "object" }
            },
            validateWithClient: {
              type: "boolean",
              description: "可选：落盘后是否自动调用官方 lceda-pro format validate 对改动文件做 Schema/引用完整性核验（默认 true，CLI 不可用时自动跳过）"
            }
          },
          required: ["projectDir", "operations"],
          additionalProperties: false
        },
        async execute(args) {
          const ops = parsePatchOperations(args["operations"]);
          const res = await engine.patchProject(String(args["projectDir"] ?? ""), ops);
          if (res.modifiedFiles.length > 0) {
            await ctx.emit("eda:project:changed", {
              projectDir: res.projectDir,
              projectName: res.summary.projectName,
              action: "patch",
              modifiedFiles: res.modifiedFiles
            });
          }
          const cli = ctx.getOptional(JlcCliServiceKey);
          const formatValidation = [];
          for (const rel of res.modifiedFiles) {
            if (!/\.(esch2|epcb2|epan2)$/i.test(rel)) continue;
            if (args["validateWithClient"] === false) {
              formatValidation.push({ file: rel, status: "skipped" });
            } else if (cli?.validateFormatFile) {
              try {
                const v = await cli.validateFormatFile(resolve(res.projectDir, rel), { lenient: true, maxProblems: 10 });
                formatValidation.push({
                  file: rel,
                  ok: v.ok,
                  status: v.status ?? (v.ok ? "passed" : "failed"),
                  errorCount: v.errorCount,
                  warningCount: v.warningCount,
                  message: v.message,
                  problems: v.problems.slice(0, 5)
                });
              } catch (err: unknown) {
                formatValidation.push({ file: rel, status: "unavailable", message: err instanceof Error ? err.message : String(err) });
              }
            } else {
              formatValidation.push({ file: rel, status: "unavailable", message: "未启用嘉立创原生格式校验" });
            }
          }
          return JSON.stringify({
            ...res,
            ok: res.ok && !formatValidation.some((check) => check.status === "failed"),
            written: res.modifiedFiles.length > 0,
            formatValidation
          });
        }
      };

      for (const tool of [inspectTool, geometryTool, planTool, buildTool, patchTool]) {
        ctx.onDispose(tools.register(tool));
      }
    }
  };
}

/** 公开子路径入口默认导出：独立 LinCode 宿主经 `packageName` + `subpath` 装配。 */
export default createEdaEprj3Plugin();
