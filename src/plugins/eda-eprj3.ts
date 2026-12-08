/**
 * LinEDA Official Plugin - `.eprj3` 离线工程引擎插件 (eda-eprj3)
 *
 * 提供 `Eprj3EngineServiceKey`，并向 `ToolRegistryKey` 注册 5 个强类型工具：
 * - 只读工具（Plan/Build 均放行）：`eda_project_inspect`、`eda_geometry_query`、`eda_design_plan`
 * - 写入工具（需 Build 模式与审批治理）：`eda_project_build`、`eda_project_patch`
 */

import { resolve } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  EdaLibraryServiceKey,
  Eprj3EngineServiceKey,
  JlcCliServiceKey,
  ToolRegistryKey,
  type EdaLibraryService,
  type Eprj3PatchOperation
} from "../contracts/services.ts";
import type { ToolDefinition } from "../contracts/tool.ts";
import { createEprj3EngineService } from "../eda/eprj3/service.ts";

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

function hydrateDesignFromLibraryCache(
  rawDesign: unknown,
  library: EdaLibraryService | undefined
): unknown {
  if (!library?.getCachedGeometry || !isPlainObj(rawDesign) || !Array.isArray(rawDesign["components"])) {
    return rawDesign;
  }
  let changed = false;
  const hydratedComponents = rawDesign["components"].map((entry) => {
    if (!isPlainObj(entry)) return entry;
    const hasCustomPins = Array.isArray(entry["customPins"]) && entry["customPins"].length > 0;
    const hasCustomPads = Array.isArray(entry["customPads"]) && entry["customPads"].length > 0;
    if (hasCustomPins && hasCustomPads) return entry;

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
    return next;
  });

  if (!changed) {
    return rawDesign;
  }
  return {
    ...rawDesign,
    components: hydratedComponents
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
          return JSON.stringify(summary, null, 2);
        }
      };

      const geometryTool: ToolDefinition = {
        name: "eda_geometry_query",
        description:
          "只读提取 `.eprj3` 工程中所有原理图引脚绝对坐标（10 mil, Y-up）与 PCB 焊盘绝对坐标（mil, CCW）、板框与走线几何。",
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
          const report = await engine.queryGeometry(projectDir);
          return JSON.stringify(report, null, 2);
        }
      };

      const DESIGN_SPEC_SCHEMA_HINT =
        "结构化 DesignSpec 对象，顶层字段：{ projectName: string, schematicTitle?: string, pcbTitle?: string, sheets?: string[], " +
        "board: { widthMm: number, heightMm: number, layers?: 2|4, originXMil?: number, originYMil?: number }, " +
        "components: [{ ref, value, symbol, footprint, device?, lcsc?, customPins?: [{number,name,x,y,rotation?,length?}], customPads?: [{number,x,y,width,height,layerId?,holeDiameter?,shape?}], ncPins?: string[] }], " +
        "nets: { [netName]: ['U1.1','R1.2'] }, " +
        "sch: { autoWire?: boolean, place: [{ ref, sheet?, x, y, rotation?, isMirror? }], flags?: [{ kind:'power'|'ground'|'port', net, sheet?, x, y, rotation? }], wires?: [{ sheet?, net?, points: [[x1,y1],[x2,y2],...] }] }, " +
        "pcb?: { autoPlace?: boolean | { marginMil?: number, clearanceMil?: number }, place?: [{ ref, xMil, yMil, angle?, layer?:'top'|'bottom', locked? }], tracks?: [{ net, layer:'top'|'bottom', widthMil, points:[[x1,y1],[x2,y2]] }], vias?: [{ net, xMil, yMil, holeMil, diameterMil }] }, " +
        "intent?: [{ kind:'usb_c_cc'|'ldo_decoupling'|'voltage_divider'|'led_current_limit'|'diff_pair'|'buck_converter', description, refs, params? }] }。" +
        "最佳实践：① 强烈推荐设置 sch.autoWire: true（可省略 wires，引擎自动生成零断路/零短路连线与电源/地/端口符号）；" +
        "② 已通过 eda_lib_resolve 解析的器件只需填写 lcsc 字段，引擎自动从缓存注入真实 customPins/customPads，无需重复粘贴大段焊盘 JSON；" +
        "③ 如需紧凑无重叠初始 PCB 布局可设置 pcb.autoPlace: true；" +
        "④ 原理图采用原生 A4 图框（宽 1170 × 高 825，单位 10mil，Y 向上），器件务必落在安全区 x∈[100, 1060], y∈[230, 740]（严格避开右下角标题栏 x>=460, y<=200）；并联去耦电容水平间距 >= 65（650 mil），主控 IC 与周围元件间距 >= 140，以免标注压字；PCB 单位 mil；客户端在线时始终使用 mode='auto'（禁止降级 mode='offline' 或用 shell 手改 .epcb2/.esch2）。";

      const normalizeProjectDirArg = (rawDir: string): string => {
        const trimmed = rawDir.trim().replace(/[\\/]+$/, "");
        // 若调用方误将文件夹路径写成 foo/bar.eprj3，自动去掉多余的 .eprj3 后缀以免生成嵌套 .eprj3/.eprj3
        return trimmed.toLowerCase().endsWith(".eprj3") ? trimmed.slice(0, -6) : trimmed;
      };

      const planTool: ToolDefinition = {
        name: "eda_design_plan",
        description:
          "只读预检 DesignSpec：自动注入已缓存库器件几何、执行 sch.autoWire/pcb.autoPlace、解析全部引脚与焊盘坐标，并执行写盘前连通性/短路/PCB物理布局门禁（PRE001–PRE007），不写入磁盘。",
        parameters: {
          type: "object",
          properties: {
            design: { type: "object", description: DESIGN_SPEC_SCHEMA_HINT }
          },
          required: ["design"],
          additionalProperties: false
        },
        async execute(args) {
          const library = ctx.getOptional(EdaLibraryServiceKey);
          const hydrated = hydrateDesignFromLibraryCache(args["design"], library);
          const report = engine.planDesign(hydrated);
          return JSON.stringify(report, null, 2);
        }
      };

      const buildTool: ToolDefinition = {
        name: "eda_project_build",
        description:
          "基于 DesignSpec 构建 `.eprj3` 文件夹工程（默认 mode='auto'：当嘉立创客户端在线且器件均绑定官方库/LCSC 时，自动执行官方两阶段客户端实例化——获得真实符号、丝印、位号、3D 模型与原生网表；离线环境自动回退带 A4 图框与矢量图形的离线构建；写盘前强制执行连通性与短路预检）。",
        parameters: {
          type: "object",
          properties: {
            projectDir: {
              type: "string",
              description: "目标工程文件夹路径（相对于工程根目录，例如 '12V_to_3V3_Buck'，勿加 .eprj3 后缀）"
            },
            design: { type: "object", description: DESIGN_SPEC_SCHEMA_HINT },
            planOnly: { type: "boolean", description: "true 时仅预检不落盘" },
            overwrite: { type: "boolean", description: "是否允许覆盖已有工程（默认 false）" },
            mode: {
              type: "string",
              enum: ["auto", "client", "offline"],
              description: "构建模式：auto（默认，客户端在线优先官方实例化）、client（强制客户端官方实例化）、offline（纯离线矢量构建）"
            }
          },
          required: ["projectDir", "design"],
          additionalProperties: false
        },
        async execute(args) {
          const library = ctx.getOptional(EdaLibraryServiceKey);
          const hydrated = hydrateDesignFromLibraryCache(args["design"], library);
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
          const cliSvc = ctx.getOptional(JlcCliServiceKey);
          const payload: Record<string, unknown> = { ...result };
          if (mode === "offline" && cliSvc) {
            payload["offlineWarning"] =
              "警告：当前以 offline 模式生成的是离线简化符号与合成封装（无真实 3D 模型、丝印与官方焊盘，且客户端 PCB DRC 可能不通过），切勿作为最终生产交付，请使用 mode='auto' 或 'client' 执行嘉立创官方实例化。";
          }
          return JSON.stringify(payload, null, 2);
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
            }
          },
          required: ["projectDir", "operations"],
          additionalProperties: false
        },
        async execute(args) {
          const ops = parsePatchOperations(args["operations"]);
          const res = await engine.patchProject(String(args["projectDir"] ?? ""), ops);
          await ctx.emit("eda:project:changed", {
            projectDir: res.projectDir,
            projectName: res.summary.projectName,
            action: "patch",
            modifiedFiles: res.modifiedFiles
          });
          return JSON.stringify(res, null, 2);
        }
      };

      for (const tool of [inspectTool, geometryTool, planTool, buildTool, patchTool]) {
        ctx.onDispose(tools.register(tool));
      }
    }
  };
}
