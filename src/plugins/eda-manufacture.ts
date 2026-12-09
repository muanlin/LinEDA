/**
 * LinEDA - 客户端复核、铺铜、截图与制造文件导出插件 (eda-manufacture)
 *
 * 依赖 `JlcCliServiceKey` 与 `Eprj3EngineServiceKey`，提供 `EdaManufactureServiceKey`，
 * 注册 6 个工具：
 * - 只读/观测：`eda_client_netlist`、`eda_client_drc`、`eda_render_screenshot`（返回原生多模态 image 产物）
 * - 写入/交付（需 Build 模式）：`eda_pcb_pour`、`eda_pcb_autoroute`、`eda_export_mfg`
 */

import { basename, resolve } from "node:path";
import {
  definePlugin,
  defineRichTool,
  EdaManufactureServiceKey,
  Eprj3EngineServiceKey,
  JlcCliServiceKey,
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type EdaCopperConnectMode,
  type EdaPcbCopperZoneRuleSpec,
  type EdaPcbTrackRuleSpec,
  type EdaPcbViaRuleSpec,
  type PluginDefinition,
  type ToolArtifact
} from "../sdk.ts";
import { createEdaManufactureService } from "../eda/manufacture/service.ts";

export interface EdaManufacturePluginConfig {
  readonly rootDir: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateConfig(raw: unknown): EdaManufacturePluginConfig {
  const defaultRoot = process.env["EDA_PROJECTS_DIR"]?.trim() || process.cwd();
  if (raw === undefined || raw === null) {
    return { rootDir: resolve(defaultRoot) };
  }
  if (!isRecord(raw)) {
    throw new Error("eda-manufacture 配置必须是对象");
  }
  const rootDirRaw = raw["rootDir"];
  if (rootDirRaw !== undefined && typeof rootDirRaw !== "string") {
    throw new Error("eda-manufacture.rootDir 必须是字符串");
  }
  return {
    rootDir: resolve(rootDirRaw && rootDirRaw.trim() !== "" ? rootDirRaw : defaultRoot)
  };
}

function reqStr(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || v.trim() === "") {
    throw new Error(`参数 '${key}' 必须是非空字符串`);
  }
  return v.trim();
}

export function createEdaManufacturePlugin(): PluginDefinition<EdaManufacturePluginConfig> {
  return definePlugin<EdaManufacturePluginConfig>({
    id: "eda-manufacture",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [JlcCliServiceKey, Eprj3EngineServiceKey],
    provides: [EdaManufactureServiceKey],
    optionalRequires: [ToolRegistryKey],
    validateConfig,

    activate(ctx, config) {
      const cli = ctx.get(JlcCliServiceKey);
      const eprj3 = ctx.get(Eprj3EngineServiceKey);
      const mfg = createEdaManufactureService(config.rootDir, cli, eprj3);
      ctx.provide(EdaManufactureServiceKey, mfg);

      const tools = ctx.getOptional(ToolRegistryKey);
      if (!tools) {
        return;
      }

      const disposers = [
        tools.register({
          name: "eda_client_netlist",
          description: "通过嘉立创EDA专业版无头会话导出客户端原生原理图网表（只读）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const res = await mfg.exportClientNetlist(reqStr(args, "projectDir"));
            return JSON.stringify(res);
          }
        }),

        tools.register({
          name: "eda_client_drc",
          description:
            "通过嘉立创EDA专业版无头会话同时运行客户端原生原理图 DRC（sch_Drc.check）与 PCB DRC 详细检查（pcb_Drc.checkDetailed，含精准坐标与间距明细，只读）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const res = await mfg.runClientSchDrc(reqStr(args, "projectDir"));
            return JSON.stringify(res);
          }
        }),

        tools.register({
          name: "eda_pcb_rules",
          description:
            "读写嘉立创EDA专业版 PCB 设计规则管理器（网络类线宽 Track、安全间距 Safe Spacing、过孔 Via Size、铺铜连接方式 Copper Zone 直连 direct vs 发散花焊盘 spoke）；配置后会自动同步到 eda_pcb_autoroute 规则布线器（需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              action: {
                type: "string",
                enum: ["get", "configure"],
                description: "get=读取当前规则与网络类摘要，configure=创建/更新线宽、间距、过孔与铺铜连接规则"
              },
              clearanceMil: { type: "number", description: "通用异网走线/焊盘安全间距（mil，常规 6.5–8）" },
              copperClearanceMil: { type: "number", description: "铺铜对异网铜皮安全间距（mil，常规 10–12，大功率 12–20）" },
              boardEdgeClearanceMil: { type: "number", description: "铜元素距板边安全距离（mil，常规 12–15）" },
              trackRules: {
                type: "array",
                description:
                  "按网络类配置走线宽度规则（例如 Power: minMil=8–10 允许细间距 IC 引脚缩颈、defaultMil=24–36 主干加粗；Signal: minMil=6、defaultMil=10）",
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                    nets: { type: "array", items: { type: "string" } },
                    minMil: { type: "number" },
                    defaultMil: { type: "number" },
                    maxMil: { type: "number" }
                  },
                  required: ["name", "nets", "minMil", "defaultMil"],
                  additionalProperties: false
                }
              },
              copperZoneRules: {
                type: "array",
                description: "配置铺铜与焊盘的连接方式：spoke=发散花焊盘（常规SMD防立碑虚焊），direct=全连接直连（大电流/散热低阻抗），none=无连接",
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                    nets: { type: "array", items: { type: "string" } },
                    padConnection: { type: "string", enum: ["spoke", "direct", "none"] },
                    multiLayerPadConnection: { type: "string", enum: ["spoke", "direct", "none"] },
                    spokeWidthMil: { type: "number" },
                    clearanceMil: { type: "number" },
                    spokeAngleDeg: { type: "number", enum: [90, 45] },
                    trackConnection: { type: "string", enum: ["direct", "spoke"] }
                  },
                  required: ["padConnection"],
                  additionalProperties: false
                }
              },
              viaRule: {
                type: "object",
                properties: {
                  holeMinMil: { type: "number" },
                  holeDefaultMil: { type: "number" },
                  outerMinMil: { type: "number" },
                  outerDefaultMil: { type: "number" }
                },
                additionalProperties: false
              }
            },
            required: ["projectDir", "action"],
            additionalProperties: false
          },
          execute: async (args) => {
            const projectDir = reqStr(args, "projectDir");
            const action = args["action"] === "get" ? "get" : "configure";
            const parseConnect = (v: unknown): EdaCopperConnectMode | undefined =>
              v === "spoke" || v === "direct" || v === "none" ? v : undefined;

            const trackRules: EdaPcbTrackRuleSpec[] = [];
            if (Array.isArray(args["trackRules"])) {
              for (const item of args["trackRules"]) {
                if (!isRecord(item)) continue;
                const name = typeof item["name"] === "string" ? item["name"].trim() : "";
                const nets = Array.isArray(item["nets"])
                  ? item["nets"].filter((x): x is string => typeof x === "string" && x.trim() !== "")
                  : [];
                const minMil = typeof item["minMil"] === "number" ? item["minMil"] : 6;
                const defaultMil = typeof item["defaultMil"] === "number" ? item["defaultMil"] : 10;
                const maxMil = typeof item["maxMil"] === "number" ? item["maxMil"] : undefined;
                if (name && nets.length > 0) {
                  trackRules.push({
                    name,
                    nets,
                    minMil,
                    defaultMil,
                    ...(maxMil !== undefined ? { maxMil } : {})
                  });
                }
              }
            }

            const copperZoneRules: EdaPcbCopperZoneRuleSpec[] = [];
            if (Array.isArray(args["copperZoneRules"])) {
              for (const item of args["copperZoneRules"]) {
                if (!isRecord(item)) continue;
                const padConnection = parseConnect(item["padConnection"]);
                if (!padConnection) continue;
                const multi = parseConnect(item["multiLayerPadConnection"]);
                const nets = Array.isArray(item["nets"])
                  ? item["nets"].filter((x): x is string => typeof x === "string" && x.trim() !== "")
                  : undefined;
                const angle = item["spokeAngleDeg"] === 45 ? 45 : item["spokeAngleDeg"] === 90 ? 90 : undefined;
                const trkConn =
                  item["trackConnection"] === "spoke"
                    ? "spoke"
                    : item["trackConnection"] === "direct"
                      ? "direct"
                      : undefined;
                copperZoneRules.push({
                  ...(typeof item["name"] === "string" && item["name"].trim() !== "" ? { name: item["name"].trim() } : {}),
                  ...(nets && nets.length > 0 ? { nets } : {}),
                  padConnection,
                  ...(multi ? { multiLayerPadConnection: multi } : {}),
                  ...(typeof item["spokeWidthMil"] === "number" ? { spokeWidthMil: item["spokeWidthMil"] } : {}),
                  ...(typeof item["clearanceMil"] === "number" ? { clearanceMil: item["clearanceMil"] } : {}),
                  ...(angle ? { spokeAngleDeg: angle } : {}),
                  ...(trkConn ? { trackConnection: trkConn } : {})
                });
              }
            }

            let viaRule: EdaPcbViaRuleSpec | undefined;
            if (isRecord(args["viaRule"])) {
              const v = args["viaRule"];
              viaRule = {
                ...(typeof v["holeMinMil"] === "number" ? { holeMinMil: v["holeMinMil"] } : {}),
                ...(typeof v["holeDefaultMil"] === "number" ? { holeDefaultMil: v["holeDefaultMil"] } : {}),
                ...(typeof v["outerMinMil"] === "number" ? { outerMinMil: v["outerMinMil"] } : {}),
                ...(typeof v["outerDefaultMil"] === "number" ? { outerDefaultMil: v["outerDefaultMil"] } : {})
              };
            }

            const res = await mfg.managePcbRules(projectDir, {
              action,
              ...(trackRules.length > 0 ? { trackRules } : {}),
              ...(copperZoneRules.length > 0 ? { copperZoneRules } : {}),
              ...(typeof args["clearanceMil"] === "number" ? { clearanceMil: args["clearanceMil"] } : {}),
              ...(typeof args["copperClearanceMil"] === "number" ? { copperClearanceMil: args["copperClearanceMil"] } : {}),
              ...(typeof args["boardEdgeClearanceMil"] === "number" ? { boardEdgeClearanceMil: args["boardEdgeClearanceMil"] } : {}),
              ...(viaRule ? { viaRule } : {})
            });
            return JSON.stringify(res);
          }
        }),

        tools.register({
          name: "eda_pcb_pour",
          description:
            "在嘉立创EDA专业版铺铜管理器中创建指定网络铺铜并重建铜皮填充，支持选择填充方式（solid/45grid/90grid）、焊盘连接方式（发散花焊盘 spoke vs 全连接直连 direct）、通孔/过孔连接方式、花焊盘桥宽、铺铜间距与移除孤岛（需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              net: { type: "string", description: "铺铜归属网络名，例如 GND" },
              layers: {
                type: "array",
                items: { type: "number" },
                description: "目标铜层号列表，例如 [1, 2]"
              },
              outlineMil: {
                type: "array",
                items: { type: "number" },
                description: "可选：[minX, minY, maxX, maxY]（PCB mil 单位），省略时默认按板框内缩 15 mil"
              },
              fillMethod: {
                type: "string",
                enum: ["solid", "45grid", "90grid"],
                description: "覆铜填充方式：solid（实心，默认）、45grid（45°网格）、90grid（90°网格）"
              },
              padConnection: {
                type: "string",
                enum: ["spoke", "direct", "none"],
                description: "SMD 焊盘连接方式：spoke（发散/花焊盘，防立碑虚焊，推荐常规器件）| direct（全连接/直连，大电流散热）| none"
              },
              multiLayerPadConnection: {
                type: "string",
                enum: ["spoke", "direct", "none"],
                description: "通孔焊盘/过孔连接方式（默认同 padConnection；大电流电源板推荐 SMD=spoke + multiLayer=direct）"
              },
              spokeWidthMil: { type: "number", description: "花焊盘发散桥宽（mil，默认 10，大电流建议 12–16）" },
              spokeAngleDeg: { type: "number", enum: [90, 45], description: "花焊盘发散角度（90 或 45，默认 90）" },
              clearanceMil: { type: "number", description: "铺铜对异网安全间距（mil，默认 10，大功率建议 12–15）" },
              preserveSilos: { type: "boolean", description: "是否保留孤岛/死铜（默认 false，建议清除孤岛）" },
              priority: { type: "number", description: "同层铺铜优先级（0 最先，默认 5）" },
              lineWidthMil: { type: "number", description: "覆铜边框/网格线宽（mil，默认 10）" },
              replaceExisting: {
                type: "boolean",
                description: "铺铜前是否先删除目标层上同网络的既有旧铺铜（默认 true，防止重复调用叠加铺铜导致旧铜皮与新走线产生 0 mil DRC 违例）"
              }
            },
            required: ["projectDir", "net", "layers"],
            additionalProperties: false
          },
          execute: async (args) => {
            const projectDir = reqStr(args, "projectDir");
            const net = reqStr(args, "net");
            const layersRaw = args["layers"];
            if (!Array.isArray(layersRaw) || layersRaw.length === 0 || !layersRaw.every((x) => typeof x === "number")) {
              throw new Error("layers 必须是非空数字数组");
            }
            const outlineRaw = args["outlineMil"];
            let outlineMil: readonly [number, number, number, number] | undefined;
            if (outlineRaw !== undefined) {
              if (
                !Array.isArray(outlineRaw) ||
                outlineRaw.length !== 4 ||
                !outlineRaw.every((x) => typeof x === "number")
              ) {
                throw new Error("outlineMil 必须是 4 元数字数组 [minX, minY, maxX, maxY]");
              }
              outlineMil = [outlineRaw[0]!, outlineRaw[1]!, outlineRaw[2]!, outlineRaw[3]!];
            }
            const fillMethod =
              args["fillMethod"] === "45grid" || args["fillMethod"] === "90grid" || args["fillMethod"] === "solid"
                ? args["fillMethod"]
                : undefined;
            const padConnection: EdaCopperConnectMode | undefined =
              args["padConnection"] === "spoke" || args["padConnection"] === "direct" || args["padConnection"] === "none"
                ? args["padConnection"]
                : undefined;
            const multiLayerPadConnection: EdaCopperConnectMode | undefined =
              args["multiLayerPadConnection"] === "spoke" ||
              args["multiLayerPadConnection"] === "direct" ||
              args["multiLayerPadConnection"] === "none"
                ? args["multiLayerPadConnection"]
                : undefined;
            const spokeAngleDeg = args["spokeAngleDeg"] === 45 ? 45 : args["spokeAngleDeg"] === 90 ? 90 : undefined;

            const res = await mfg.createAndRebuildPour(projectDir, {
              net,
              layers: layersRaw as number[],
              ...(outlineMil ? { outlineMil } : {}),
              ...(fillMethod ? { fillMethod } : {}),
              ...(padConnection ? { padConnection } : {}),
              ...(multiLayerPadConnection ? { multiLayerPadConnection } : {}),
              ...(typeof args["spokeWidthMil"] === "number" ? { spokeWidthMil: args["spokeWidthMil"] } : {}),
              ...(spokeAngleDeg ? { spokeAngleDeg } : {}),
              ...(typeof args["clearanceMil"] === "number" ? { clearanceMil: args["clearanceMil"] } : {}),
              ...(typeof args["preserveSilos"] === "boolean" ? { preserveSilos: args["preserveSilos"] } : {}),
              ...(typeof args["priority"] === "number" ? { priority: args["priority"] } : {}),
              ...(typeof args["lineWidthMil"] === "number" ? { lineWidthMil: args["lineWidthMil"] } : {}),
              ...(typeof args["replaceExisting"] === "boolean"
                ? { replaceExisting: args["replaceExisting"] }
                : {})
            });
            return JSON.stringify(res);
          }
        }),

        tools.register({
          name: "eda_pcb_autoroute",
          description:
            "执行 PCB 规则驱动双层布线并原生写入嘉立创客户端保存（支持 clearExisting=true 清空旧线防重复叠加、fanoutFinePitch=true 调用客户端原生细间距扇出，以及 strategy='client_ultrafast' 驱动嘉立创 V4.1 极速自动布线作业引擎；默认 strategy='netclass_astar' 按网络类功率加粗 + 敏感信号避让 SW）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              strategy: {
                type: "string",
                enum: ["netclass_astar", "client_ultrafast", "auto", "client"],
                description:
                  "布线策略：netclass_astar（默认，规则驱动双层正交布线并原生写入）、client_ultrafast（嘉立创 V4.1 极速自动布线异步作业引擎 + 网络类映射）、auto（本地优先并在未产出时回退客户端极速引擎）、client（客户端常规自动布线）"
              },
              clearExisting: {
                type: "boolean",
                description: "布线前是否先调用客户端 pcb_Document.clearRouting 清空已有旧走线（重布时强烈建议设为 true，防止重复叠加走线）"
              },
              fanoutFinePitch: {
                type: "boolean",
                description: "是否在客户端布线前对多脚细间距 IC（如 QFN/TSSOP/BGA）执行原生 pcb_Document.fanout 批量扇出（默认 false，配合 client_ultrafast/client 推荐开启）"
              },
              save: { type: "boolean", description: "布线后是否自动保存（默认 true）" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const save = typeof args["save"] === "boolean" ? args["save"] : true;
            const stratRaw = args["strategy"];
            const strategy =
              stratRaw === "netclass_astar" ||
              stratRaw === "client_ultrafast" ||
              stratRaw === "auto" ||
              stratRaw === "client"
                ? stratRaw
                : undefined;
            const res = await mfg.runClientAutoRoute(reqStr(args, "projectDir"), {
              save,
              ...(strategy ? { strategy } : {}),
              ...(typeof args["clearExisting"] === "boolean" ? { clearExisting: args["clearExisting"] } : {}),
              ...(typeof args["fanoutFinePitch"] === "boolean"
                ? { fanoutFinePitch: args["fanoutFinePitch"] }
                : {})
            });
            return JSON.stringify(res);
          }
        }),

        tools.register(
          defineRichTool({
            name: "eda_render_screenshot",
            description:
              "导出原理图与/或 PCB 高清 PNG 截图并附带结构化坐标锚点摘要，同时返回多模态图像产物供视觉自检（只读）。",
            parameters: {
              type: "object",
              properties: {
                projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
                outDir: { type: "string", description: "工作区内截图输出目录相对路径" },
                doc: {
                  type: "string",
                  enum: ["sch", "pcb", "both"],
                  description: "截图目标文档类型（默认 both）"
                }
              },
              required: ["projectDir", "outDir"],
              additionalProperties: false
            },
            execute: async (args) => {
              const projectDir = reqStr(args, "projectDir");
              const outDir = reqStr(args, "outDir");
              const docRaw = args["doc"];
              const doc = docRaw === "sch" || docRaw === "pcb" || docRaw === "both" ? docRaw : "both";
              const res = await mfg.captureScreenshots(projectDir, { outDir, doc });
              await ctx.emit("eda:render:captured", {
                projectDir,
                outDir: res.outDir,
                imagePaths: res.images.map((img) => img.filePath)
              });
              const artifacts: ToolArtifact[] = res.images.map((img, idx) => ({
                id: `eda-shot-${idx + 1}`,
                kind: "image",
                path: img.filePath,
                mimeType: "image/png",
                title: `${img.kind.toUpperCase()} - ${basename(img.filePath)}`
              }));
              return {
                output: JSON.stringify(res),
                artifacts
              };
            }
          })
        ),

        tools.register({
          name: "eda_export_mfg",
          description:
            "导出嘉立创原生制造与图纸交付包（离线审核 BOM CSV + 客户端原生 Gerber / BOM / 坐标文件 CPL，及可选原理图 PDF/SVG、PCB 矢量 PDF、3D STEP 模型与交互式 iBOM，需 Build 模式与人工审批）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              outDir: { type: "string", description: "工作区内制造文件输出目录相对路径" },
              includeGerber: { type: "boolean", description: "导出原生制板 Gerber 压缩包（默认 true）" },
              includeBom: { type: "boolean", description: "导出原生 BOM + 离线审核 BOM（默认 true）" },
              includeCpl: { type: "boolean", description: "导出原生 SMT 坐标文件 CPL（默认 true）" },
              includeSchPdf: { type: "boolean", description: "导出原生原理图 PDF 文档（默认 false）" },
              includeSchSvg: { type: "boolean", description: "导出原生原理图矢量 SVG（默认 false）" },
              includePcbPdf: { type: "boolean", description: "导出原生 PCB 矢量/装配图 PDF（默认 false）" },
              includeStep3d: { type: "boolean", description: "导出原生 PCB 3D STEP 模型文件（默认 false）" },
              includeIbom: { type: "boolean", description: "导出原生交互式 BOM (iBOM)（默认 false）" }
            },
            required: ["projectDir", "outDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const res = await mfg.exportManufacturingPackage(reqStr(args, "projectDir"), {
              outDir: reqStr(args, "outDir"),
              ...(typeof args["includeGerber"] === "boolean" ? { includeGerber: args["includeGerber"] } : {}),
              ...(typeof args["includeBom"] === "boolean" ? { includeBom: args["includeBom"] } : {}),
              ...(typeof args["includeCpl"] === "boolean" ? { includeCpl: args["includeCpl"] } : {}),
              ...(typeof args["includeSchPdf"] === "boolean" ? { includeSchPdf: args["includeSchPdf"] } : {}),
              ...(typeof args["includeSchSvg"] === "boolean" ? { includeSchSvg: args["includeSchSvg"] } : {}),
              ...(typeof args["includePcbPdf"] === "boolean" ? { includePcbPdf: args["includePcbPdf"] } : {}),
              ...(typeof args["includeStep3d"] === "boolean" ? { includeStep3d: args["includeStep3d"] } : {}),
              ...(typeof args["includeIbom"] === "boolean" ? { includeIbom: args["includeIbom"] } : {})
            });
            return JSON.stringify(res);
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
