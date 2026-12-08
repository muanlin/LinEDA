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
            return JSON.stringify(res, null, 2);
          }
        }),

        tools.register({
          name: "eda_client_drc",
          description: "通过嘉立创EDA专业版无头会话运行客户端原生原理图 DRC（sch_Drc.check，只读）。",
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
            return JSON.stringify(res, null, 2);
          }
        }),

        tools.register({
          name: "eda_pcb_pour",
          description:
            "在嘉立创EDA专业版中创建指定网络的铺铜边界并重建铜皮填充（需 Build 模式；孤岛与散热焊盘仍需客户端复核）。",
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
            const res = await mfg.createAndRebuildPour(projectDir, {
              net,
              layers: layersRaw as number[],
              ...(outlineMil ? { outlineMil } : {})
            });
            return JSON.stringify(res, null, 2);
          }
        }),

        tools.register({
          name: "eda_pcb_autoroute",
          description:
            "调用嘉立创EDA专业版客户端原生自动布线并保存（需 Build 模式；完成后务必运行 eda_verify_drc 复核）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              save: { type: "boolean", description: "布线后是否自动保存（默认 true）" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const save = typeof args["save"] === "boolean" ? args["save"] : true;
            const res = await mfg.runClientAutoRoute(reqStr(args, "projectDir"), { save });
            return JSON.stringify(res, null, 2);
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
                output: JSON.stringify(res, null, 2),
                artifacts
              };
            }
          })
        ),

        tools.register({
          name: "eda_export_mfg",
          description:
            "导出制造交付包（离线审核 BOM CSV + 客户端原生 Gerber / BOM / 坐标文件 CPL，需 Build 模式与人工审批）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              outDir: { type: "string", description: "工作区内制造文件输出目录相对路径" },
              includeGerber: { type: "boolean" },
              includeBom: { type: "boolean" },
              includeCpl: { type: "boolean" }
            },
            required: ["projectDir", "outDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const res = await mfg.exportManufacturingPackage(reqStr(args, "projectDir"), {
              outDir: reqStr(args, "outDir"),
              ...(typeof args["includeGerber"] === "boolean" ? { includeGerber: args["includeGerber"] } : {}),
              ...(typeof args["includeBom"] === "boolean" ? { includeBom: args["includeBom"] } : {}),
              ...(typeof args["includeCpl"] === "boolean" ? { includeCpl: args["includeCpl"] } : {})
            });
            return JSON.stringify(res, null, 2);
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
