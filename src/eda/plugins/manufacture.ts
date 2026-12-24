/**
 * LinEDA - 客户端复核、铺铜、截图与制造文件导出插件 (eda-manufacture)
 *
 * 依赖 `JlcCliServiceKey` 与 `Eprj3EngineServiceKey`，提供 `EdaManufactureServiceKey`，
 * 注册 6 个工具：
 * - 只读/观测：`eda_client_netlist`、`eda_client_drc`、`eda_render_screenshot`（返回原生多模态 image 产物）
 * - 写入/交付（需 Build 模式）：`eda_pcb_pour`、`eda_pcb_autoroute`、`eda_export_mfg`
 */

import { readFile } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { projectQuery } from "../shared/role-query.ts";
import {
  definePlugin,
  defineRichTool,
  PLUGIN_API_VERSION,
  TaskPlanServiceKey,
  ToolRegistryKey,
  type PluginDefinition,
  type ToolArtifact,
  type ContentPart
} from "lincode/sdk";
import {
  EdaManufactureServiceKey,
  Eprj3EngineServiceKey,
  JlcCliServiceKey,
  type EdaClientDrcResult,
  type EdaCopperConnectMode,
  type EdaPcbCopperZoneRuleSpec,
  type EdaPcbDiffPairSpec,
  type EdaPcbEqualLengthGroupSpec,
  type EdaPcbKeepoutRegionSpec,
  type EdaPcbTrackRuleSpec,
  type EdaPcbTransactionOp,
  type EdaPcbViaRuleSpec
} from "../contracts/eda.ts";
import { createEdaManufactureService } from "../manufacture/service.ts";
import { planPolishTracks, planRerouteNets } from "../design/pcb-optimize.ts";
import { edaToolOutput, withEdaOutcome } from "../shared/outcome.ts";

export interface EdaManufacturePluginConfig {
  readonly rootDir: string;
  readonly enableClientDfm?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 工具输出仅压缩重复网格项，服务层仍保留完整违规列表。 */
export function compactClientDrc(result: EdaClientDrcResult) {
  let gridCount = 0;
  const violations = result.violations.filter((violation) => {
    if (![violation.rule, violation.category].some((name) => name?.toUpperCase() === "NETOBJECTONGRID")) {
      return true;
    }
    gridCount += 1;
    return gridCount <= 3;
  });
  return gridCount > 3
    ? { ...result, violations, gridSummary: { rule: "NETOBJECTONGRID", count: gridCount, examples: 3 } }
    : result;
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
  if (raw["enableClientDfm"] !== undefined && typeof raw["enableClientDfm"] !== "boolean") {
    throw new Error("enableClientDfm 必须是布尔值");
  }
  return {
    enableClientDfm: raw["enableClientDfm"] === true,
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

export function parsePcbTransactionOp(raw: unknown, index: number): EdaPcbTransactionOp {
  const at = `operations[${index}]`;
  if (!isRecord(raw)) throw new Error(`${at} 必须是对象`);
  const op = raw["op"];
  const allow = (...keys: string[]) => {
    const unknown = Object.keys(raw).find((key) => key !== "op" && !keys.includes(key));
    if (unknown) throw new Error(`${at}.${unknown} 不受 ${String(op)} 支持。可用字段：op, ${keys.join(", ")}`);
  };
  const nonempty = (key: string): string => {
    const value = raw[key];
    if (typeof value !== "string" || !value.trim()) throw new Error(`${at}.${key} 必须是非空字符串`);
    return value.trim();
  };
  const number = (key: string): number => {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${at}.${key} 必须是有限数值`);
    return value;
  };
  const stringArray = (key: string): string[] => {
    const value = raw[key];
    if (!Array.isArray(value) || value.length === 0) throw new Error(`${at}.${key} 必须是非空字符串数组`);
    return value.map((item, i) => {
      if (typeof item !== "string" || !item.trim()) throw new Error(`${at}.${key}[${i}] 必须是非空字符串`);
      return item.trim();
    });
  };
  switch (op) {
    case "move_component": {
      allow("ref", "xMil", "yMil", "angle", "layer");
      const layer = raw["layer"];
      if (layer !== undefined && layer !== "top" && layer !== "bottom") {
        throw new Error(`${at}.layer 必须是 top 或 bottom`);
      }
      const ref = nonempty("ref");
      const xMil = raw["xMil"] === undefined ? undefined : number("xMil");
      const yMil = raw["yMil"] === undefined ? undefined : number("yMil");
      const angle = raw["angle"] === undefined ? undefined : number("angle");
      if (xMil === undefined && yMil === undefined && angle === undefined && layer === undefined) {
        throw new Error(`${at} 需要至少一个位置、角度或图层字段`);
      }
      return { op, ref, xMil, yMil, angle, layer };
    }
    case "add_track": {
      allow("net", "layerId", "startX", "startY", "endX", "endY", "widthMil");
      const layerId = number("layerId");
      const widthMil = number("widthMil");
      if (!Number.isInteger(layerId) || layerId <= 0 || widthMil <= 0) {
        throw new Error(`${at} 的 layerId 必须是正整数，widthMil 必须大于零`);
      }
      return {
        op, net: nonempty("net"), layerId, widthMil,
        startX: number("startX"), startY: number("startY"), endX: number("endX"), endY: number("endY")
      };
    }
    case "add_polyline": {
      allow("net", "layerId", "widthMil", "points");
      const layerId = number("layerId");
      const widthMil = number("widthMil");
      if (!Number.isInteger(layerId) || layerId <= 0 || widthMil <= 0) {
        throw new Error(`${at} 的 layerId 必须是正整数，widthMil 必须大于零`);
      }
      const rawPts = raw["points"];
      if (!Array.isArray(rawPts) || rawPts.length < 2) {
        throw new Error(`${at}.points 必须是至少包含 2 个坐标点的数组 [{x, y}, ...]`);
      }
      const points = rawPts.map((pt, pi) => {
        if (!isRecord(pt)) throw new Error(`${at}.points[${pi}] 必须是 {x, y} 对象`);
        const x = pt["x"];
        const y = pt["y"];
        if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
          throw new Error(`${at}.points[${pi}] 的 x/y 必须是有限数值`);
        }
        return { x, y };
      });
      return { op, net: nonempty("net"), layerId, widthMil, points };
    }
    case "add_via": {
      allow("net", "xMil", "yMil", "holeMil", "diameterMil");
      const holeMil = number("holeMil");
      const diameterMil = number("diameterMil");
      if (holeMil <= 0 || diameterMil <= holeMil) throw new Error(`${at} 需要 0 < holeMil < diameterMil`);
      return { op, net: nonempty("net"), xMil: number("xMil"), yMil: number("yMil"), holeMil, diameterMil };
    }
    case "delete_track":
      allow("ids");
      return { op, ids: stringArray("ids") };
    case "delete_via":
      allow("ids");
      return { op, ids: stringArray("ids") };
    case "delete_net_routing": {
      allow("nets", "net");
      if (raw["nets"] !== undefined) {
        return { op, nets: stringArray("nets") };
      }
      if (raw["net"] !== undefined) {
        return { op, nets: [nonempty("net")] };
      }
      throw new Error(`${at} 需要 nets (字符串数组) 或 net (字符串)`);
    }
    case "route_net": {
      allow("net", "widthMil", "minWidthMil");
      const widthMil = number("widthMil");
      if (widthMil <= 0) throw new Error(`${at}.widthMil 必须大于零`);
      const minWidthMil = raw["minWidthMil"] === undefined ? undefined : number("minWidthMil");
      if (minWidthMil !== undefined && (minWidthMil <= 0 || minWidthMil > widthMil)) {
        throw new Error(`${at}.minWidthMil 必须满足 0 < minWidthMil <= widthMil`);
      }
      return { op, net: nonempty("net"), widthMil, minWidthMil };
    }
    case "move_silkscreen": {
      allow("ref", "xMil", "yMil", "angle");
      const angle = raw["angle"] === undefined ? undefined : number("angle");
      return { op, ref: nonempty("ref"), xMil: number("xMil"), yMil: number("yMil"), angle };
    }
    case "clear_routing":
      allow();
      return { op };
    default:
      throw new Error(
        `${at}.op 必须是 move_component、add_track、add_polyline、add_via、route_net、delete_track、delete_via、delete_net_routing、move_silkscreen 或 clear_routing`
      );
  }
}

export function createEdaManufacturePlugin(): PluginDefinition<EdaManufacturePluginConfig> {
  return definePlugin<EdaManufacturePluginConfig>({
    id: "eda-manufacture",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [JlcCliServiceKey, Eprj3EngineServiceKey],
    provides: [EdaManufactureServiceKey],
    optionalRequires: [ToolRegistryKey, TaskPlanServiceKey],
    validateConfig,

    activate(ctx, config) {
      const cli = ctx.get(JlcCliServiceKey);
      const eprj3 = ctx.get(Eprj3EngineServiceKey);
      const mfg = createEdaManufactureService(config.rootDir, cli, eprj3);
      ctx.provide(EdaManufactureServiceKey, mfg);
      if (cli.registerInvokeGuard && mfg.assertScriptAllowed) {
        ctx.onDispose(cli.registerInvokeGuard(mfg.assertScriptAllowed));
      }

      const recordArtifactChange = (filePath: string, kind: "create" | "edit", summaryText: string): void => {
        const taskPlan = ctx.getOptional(TaskPlanServiceKey);
        if (!taskPlan || !filePath.trim()) return;
        const abs = isAbsolute(filePath) ? filePath : resolve(config.rootDir, filePath);
        const rel = relative(config.rootDir, abs).replace(/\\/g, "/");
        if (!rel || rel.startsWith("..")) return;
        taskPlan.recordFileChange({
          path: rel,
          kind,
          addedLines: 0,
          removedLines: 0,
          diffLines: [`[EDA 产物] ${summaryText}: ${rel}`]
        });
      };

      const tools = ctx.getOptional(ToolRegistryKey);
      if (!tools) {
        return;
      }

      const disposers = [
        tools.register({
          name: "eda_client_netlist",
          metadata: projectQuery,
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
          metadata: projectQuery,
          description:
            "只读检查原理图或 PCB 的客户端 DRC。nativeDistance、nativeClearance 是客户端原始值，禁止直接标为 mm 或 mil；用真实焊盘几何和规则核对。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              doc: {
                type: "string",
                enum: config.enableClientDfm ? ["sch", "pcb", "dfm", "all"] : ["sch", "pcb", "all"],
                description: "sch=原理图（默认），pcb=PCB，all=原理图和 PCB" +
                  (config.enableClientDfm ? "。仅用户明确要求制造检查时选 dfm。" : "")
              },
              ...(config.enableClientDfm ? { dfmRules: {
                type: "array",
                items: { type: "string" },
                description: "可选：仅在 doc='dfm' 时指定要运行的 DFM 规则名列表；省略则运行全部可用规则"
              } } : {})
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const projectDir = reqStr(args, "projectDir");
            const docRaw = args["doc"];
            const doc =
              docRaw === "pcb" || docRaw === "dfm" || docRaw === "all" || docRaw === "sch"
                ? docRaw
                : "sch";
            const dfmRules = Array.isArray(args["dfmRules"])
              ? args["dfmRules"].filter((x): x is string => typeof x === "string" && x.trim() !== "")
              : undefined;
            if (doc === "sch") {
              return JSON.stringify(compactClientDrc(await mfg.runClientSchDrc(projectDir)));
            }
            const drcDiagnosticNote = (res: { readonly violations?: readonly { readonly rule?: string | undefined; readonly category?: string | undefined; readonly message?: string | undefined }[] | undefined } | undefined): string | undefined => {
              const notes: string[] = [];
              const hasImportChanges = res?.violations?.some(
                (v) => v.rule === "Import Changes" || v.category === "Netlist Error"
              );
              if (hasImportChanges) {
                notes.push("检测到客户端 Import Changes / Netlist Error：请先用 eda_verify_netlist 核对逐脚网表并用 eda_pcb_ratlines 核对飞线；若确需同步原理图变更，请用 eda_pcb_import_changes 原地同步（保留已有走线与过孔）。注意按嘉立创 4.1.94+ 已知特性，已布线板卡即使网表完全一致也可能保留该徽章，严禁为此推倒重建工程。");
              }
              const hasCopperPourClearance = res?.violations?.some(
                (v) => /Copper Region|Pour/i.test(`${v.message ?? ""} ${v.rule ?? ""}`)
              );
              if (hasCopperPourClearance) {
                notes.push("检测到铺铜区（Copper Region）与走线/过孔间距违例：通常是修改走线或过孔后旧铺铜尚未重建导致，请立即调用 eda_pcb_pour 重建铺铜后再复核 DRC（不要去 grep 原始 .epcb2 文件）。");
              }
              return notes.length > 0 ? notes.join(" ") : undefined;
            };
            if (doc === "pcb") {
              if (!mfg.runClientPcbDrc) throw new Error("当前服务未启用 runClientPcbDrc");
              const pcb = await mfg.runClientPcbDrc(projectDir);
              const note = drcDiagnosticNote(pcb);
              const compact = compactClientDrc(pcb);
              return JSON.stringify(note ? { ...compact, note } : compact);
            }
            if (doc === "dfm") {
              if (!config.enableClientDfm) throw new Error("客户端 DFM 未启用，请勿重试。");
              if (!mfg.runClientDfm) throw new Error("当前服务未启用 runClientDfm");
              return JSON.stringify(
                await mfg.runClientDfm(projectDir, dfmRules ? { rules: dfmRules } : undefined)
              );
            }
            const sch = await mfg.runClientSchDrc(projectDir);
            const pcb = mfg.runClientPcbDrc ? await mfg.runClientPcbDrc(projectDir) : undefined;
            const note = drcDiagnosticNote(pcb);
            return JSON.stringify({
              ok: sch.ok && pcb?.ok === true,
              drcPassed: sch.ok && pcb?.ok === true,
              ...(note ? { note } : {}),
              sch: compactClientDrc(sch),
              ...(pcb ? { pcb: compactClientDrc(pcb) } : {}),
              dfmStatus: "not_requested"
            });
          }
        }),

        tools.register({
          name: "eda_pcb_stackup",
          description:
            "读取或配置嘉立创EDA专业版 PCB 物理叠层与铜箔层数（支持 2 / 4 / 6 / 8 / 10 / 12 层板，基于官方 PCB_Layer API，需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              action: {
                type: "string",
                enum: ["get", "configure"],
                description: "get=读取物理叠层与总板厚，configure=设置铜箔层数并保存"
              },
              copperLayers: {
                type: "number",
                enum: [2, 4, 6, 8, 10, 12],
                description: "action='configure' 时的目标铜箔层数（例如 4 层板或 6 层板）"
              }
            },
            required: ["projectDir", "action"],
            additionalProperties: false
          },
          execute: async (args) => {
            if (!mfg.managePcbStackup) throw new Error("当前服务未启用 managePcbStackup");
            const projectDir = reqStr(args, "projectDir");
            const action = args["action"] === "configure" ? "configure" : "get";
            const layersRaw = args["copperLayers"];
            const copperLayers =
              layersRaw === 2 ||
              layersRaw === 4 ||
              layersRaw === 6 ||
              layersRaw === 8 ||
              layersRaw === 10 ||
              layersRaw === 12
                ? layersRaw
                : undefined;
            if (action === "configure" && copperLayers === undefined) {
              throw new Error("action='configure' 时必须提供有效的 copperLayers (2/4/6/8/10/12)");
            }
            const res = await mfg.managePcbStackup(projectDir, {
              action,
              ...(copperLayers !== undefined ? { copperLayers } : {})
            });
            return JSON.stringify(res);
          }
        }),

        tools.register({
          name: "eda_pcb_fanout",
          description:
            "调用嘉立创EDA专业版官方 PCB_Document.fanout 对 BGA / QFN / 高密度多脚 IC 执行批量过孔扇出（需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              refs: {
                type: "array",
                items: { type: "string" },
                description: "可选：指定扇出的位号数组（如 ['U1']）；省略时自动扇出全部 >=8 引脚的多脚 IC"
              },
              bgaFanoutDirect: {
                type: "string",
                enum: ["45", "90"],
                description: "扇出角度：45（默认）或 90"
              },
              fanoutOuter2Rows: { type: "boolean", description: "仅扇出外侧两排焊盘（默认 false）" },
              trackWidthMil: { type: "number", description: "可选：自定义扇出短线宽度（mil）" },
              viaHoleMil: { type: "number", description: "可选：自定义扇出过孔内径（mil，如 12）" },
              viaOuterMil: { type: "number", description: "可选：自定义扇出过孔外径（mil，如 24）" },
              save: { type: "boolean", description: "扇出完成后是否自动保存（默认 true）" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            if (!mfg.runClientFanout) throw new Error("当前服务未启用 runClientFanout");
            const refs = Array.isArray(args["refs"])
              ? args["refs"].filter((x): x is string => typeof x === "string" && x.trim() !== "")
              : undefined;
            const bgaFanoutDirect =
              args["bgaFanoutDirect"] === "90"
                ? "90"
                : args["bgaFanoutDirect"] === "45"
                  ? "45"
                  : undefined;
            const res = await mfg.runClientFanout(reqStr(args, "projectDir"), {
              ...(refs && refs.length > 0 ? { refs } : {}),
              ...(bgaFanoutDirect ? { bgaFanoutDirect } : {}),
              ...(typeof args["fanoutOuter2Rows"] === "boolean" ? { fanoutOuter2Rows: args["fanoutOuter2Rows"] } : {}),
              ...(typeof args["trackWidthMil"] === "number" ? { trackWidthMil: args["trackWidthMil"] } : {}),
              ...(typeof args["viaHoleMil"] === "number" ? { viaHoleMil: args["viaHoleMil"] } : {}),
              ...(typeof args["viaOuterMil"] === "number" ? { viaOuterMil: args["viaOuterMil"] } : {}),
              ...(typeof args["save"] === "boolean" ? { save: args["save"] } : {})
            });
            return JSON.stringify(res);
          }
        }),

        tools.register({
          name: "eda_pcb_ratlines",
          metadata: projectQuery,
          description:
            "通过官方 PCB_Document.getRatlines 与 PCB_Net.getNetLength 查询客户端实时剩余未连飞线及关键网络走线长度（只读）。返回的 connections 标明每条飞线两端是哪个焊盘/过孔及所在层，指定 net 和 planRepair=true 才尝试按现有铜线寻路，operations 是待复核的单网候选。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              planRepair: { type: "boolean", description: "按 net 试算局部补线，不写入工程" },
              net: { type: "string", description: "可选：仅查询指定网络名的飞线与真实走线长度" },
              limit: { type: "number", description: "明细上限，默认展示 8 条样本。指定 net 可缩小范围。" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            if (!mfg.queryClientRatlines) throw new Error("当前服务未启用 queryClientRatlines");
            const net =
              typeof args["net"] === "string" && args["net"].trim() !== ""
                ? args["net"].trim()
                : undefined;
            const limit =
              typeof args["limit"] === "number" && Number.isFinite(args["limit"])
                ? Math.max(1, Math.floor(args["limit"]))
                : undefined;
            if (args["planRepair"] === true && !net) throw new Error("局部寻路需要指定 net");
            const res = await mfg.queryClientRatlines(reqStr(args, "projectDir"), {
              ...(args["planRepair"] === true ? { planRepair: true } : {}),
              ...(net ? { net } : {}),
              ...(limit !== undefined ? { limit } : {})
            });
            if (limit === undefined && !args["planRepair"] && res.items.length > 8) {
              return JSON.stringify({ ...res, items: res.items.slice(0, 8), hasMore: true,
                connections: res.connections?.slice(0, 8), message: res.message + " 明细只展示前 8 条，按 net 查询其余端点。" });
            }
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
              },
              differentialPairs: {
                type: "array",
                description: "可选：创建高速差分对（如 USB_DP/USB_DM、MIPI、ETH）",
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                    positiveNet: { type: "string" },
                    negativeNet: { type: "string" }
                  },
                  required: ["name", "positiveNet", "negativeNet"],
                  additionalProperties: false
                }
              },
              equalLengthGroups: {
                type: "array",
                description: "可选：创建等长网络组（如 DDR/SDIO/SPI 总线）",
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                    nets: { type: "array", items: { type: "string" } }
                  },
                  required: ["name", "nets"],
                  additionalProperties: false
                }
              },
              keepoutRegions: {
                type: "array",
                description: "可选：创建 PCB 禁布/挖空区（如功率电感下方禁止走线、板载天线净空区）",
                items: {
                  type: "object",
                  properties: {
                    layers: { type: "array", items: { type: "number" } },
                    kind: { type: "string", enum: ["track", "copper", "via", "all"] },
                    outlineMil: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4 }
                  },
                  required: ["layers", "kind", "outlineMil"],
                  additionalProperties: false
                }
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

            const differentialPairs: EdaPcbDiffPairSpec[] = [];
            if (Array.isArray(args["differentialPairs"])) {
              for (const item of args["differentialPairs"]) {
                if (!isRecord(item)) continue;
                const name = typeof item["name"] === "string" ? item["name"].trim() : "";
                const positiveNet = typeof item["positiveNet"] === "string" ? item["positiveNet"].trim() : "";
                const negativeNet = typeof item["negativeNet"] === "string" ? item["negativeNet"].trim() : "";
                if (name && positiveNet && negativeNet) {
                  differentialPairs.push({ name, positiveNet, negativeNet });
                }
              }
            }

            const equalLengthGroups: EdaPcbEqualLengthGroupSpec[] = [];
            if (Array.isArray(args["equalLengthGroups"])) {
              for (const item of args["equalLengthGroups"]) {
                if (!isRecord(item)) continue;
                const name = typeof item["name"] === "string" ? item["name"].trim() : "";
                const nets = Array.isArray(item["nets"])
                  ? item["nets"].filter((x): x is string => typeof x === "string" && x.trim() !== "")
                  : [];
                if (name && nets.length > 0) {
                  equalLengthGroups.push({ name, nets });
                }
              }
            }

            const keepoutRegions: EdaPcbKeepoutRegionSpec[] = [];
            if (Array.isArray(args["keepoutRegions"])) {
              for (const item of args["keepoutRegions"]) {
                if (!isRecord(item)) continue;
                const layers = Array.isArray(item["layers"])
                  ? item["layers"].filter((x): x is number => typeof x === "number" && Number.isFinite(x))
                  : [];
                const kindRaw = item["kind"];
                const kind =
                  kindRaw === "track" || kindRaw === "copper" || kindRaw === "via" || kindRaw === "all"
                    ? kindRaw
                    : undefined;
                const ol = item["outlineMil"];
                if (
                  layers.length > 0 &&
                  kind &&
                  Array.isArray(ol) &&
                  ol.length === 4 &&
                  ol.every((n) => typeof n === "number" && Number.isFinite(n))
                ) {
                  keepoutRegions.push({
                    layers,
                    kind,
                    outlineMil: [ol[0] as number, ol[1] as number, ol[2] as number, ol[3] as number]
                  });
                }
              }
            }

            const res = await mfg.managePcbRules(projectDir, {
              action,
              ...(trackRules.length > 0 ? { trackRules } : {}),
              ...(copperZoneRules.length > 0 ? { copperZoneRules } : {}),
              ...(typeof args["clearanceMil"] === "number" ? { clearanceMil: args["clearanceMil"] } : {}),
              ...(typeof args["copperClearanceMil"] === "number" ? { copperClearanceMil: args["copperClearanceMil"] } : {}),
              ...(typeof args["boardEdgeClearanceMil"] === "number" ? { boardEdgeClearanceMil: args["boardEdgeClearanceMil"] } : {}),
              ...(viaRule ? { viaRule } : {}),
              ...(differentialPairs.length > 0 ? { differentialPairs } : {}),
              ...(equalLengthGroups.length > 0 ? { equalLengthGroups } : {}),
              ...(keepoutRegions.length > 0 ? { keepoutRegions } : {})
            });
            return JSON.stringify(res);
          }
        }),

        tools.register(defineRichTool({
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
            return edaToolOutput(withEdaOutcome({ ...res }, {
              status: res.ok ? "succeeded" : "partial", summary: res.message,
              nextStep: "复核铺铜填充、飞线和客户端 DRC，未确认状态前不要重复创建铜皮。"
            }));
          }
        })),

        tools.register(defineRichTool({
          name: "eda_pcb_autoroute",
          description:
            "底层自动布线与 verifyOnly/resumePending 回读补线。新建工程优先用 eda_route_design，局部修补用 eda_pcb_transaction。clearExisting=true 会删除所有已有走线与过孔，仅在用户明确要求整板重布且确认可丢弃铜线时使用；失败后不得用它重试。返回 stalled=true 时停止写入。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              strategy: {
                type: "string",
                enum: ["netclass_astar", "auto", "client_ultrafast", "client"],
                description:
                  "布线策略：netclass_astar（默认，LinEDA 自研规则驱动双层正交 A* 功率加粗布线并原生写入）、auto（自研优先，未产出走线时自动回退官方 client_ultrafast）、client_ultrafast（可选：嘉立创 V4.1 极速异步自动布线）、client（可选：客户端常规自动布线）"
              },
              clearExisting: {
                type: "boolean",
                description: "破坏性操作：清空全部旧走线和过孔后整板重布（默认 false）。仅当用户明确要求整板重布并确认可丢弃现有铜线时才设 true；失败后不得以此重试"
              },
              verifyOnly: { type: "boolean", description: "只回读当前会话中待核对的布线批次，不执行布线或再次保存" },
              acknowledgePartial: {
                type: "boolean",
                description: "仅配合 verifyOnly=true 使用：当客户端已明确确认保存且磁盘可读时，由主模型确认接受部分落盘状态并解除 pending 锁，以便后续直接用 eda_pcb_transaction 局部补线与铺铜"
              },
              forceClearPending: {
                type: "boolean",
                description: "仅配合 verifyOnly=true 使用：当客户端异常断连导致未确认保存且用户已在客户端人工复核当前状态时，强制清理遗留 pending 锁（不重发整板布线）"
              },
              resumePending: {
                type: "boolean",
                description: "仅在上次结果明确允许、客户端确认保存且磁盘已部分落盘时增量重算一次。不能与 verifyOnly、clearExisting 或 save=false 同用"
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
          execute: async (args, signal) => {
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
              signal,
              verifyOnly: args["verifyOnly"] === true,
              acknowledgePartial: args["acknowledgePartial"] === true,
              forceClearPending: args["forceClearPending"] === true,
              resumePending: args["resumePending"] === true,
              ...(strategy ? { strategy } : {}),
              ...(typeof args["clearExisting"] === "boolean" ? { clearExisting: args["clearExisting"] } : {}),
              ...(typeof args["fanoutFinePitch"] === "boolean"
                ? { fanoutFinePitch: args["fanoutFinePitch"] }
                : {})
            });
            return edaToolOutput(withEdaOutcome({ ...res }, {
              status: res.ok ? "succeeded" : res.persistence === "pending" ? "partial" : "failed",
              summary: res.message,
              nextStep: res.nextStep ?? (!save ? "试布不作为已保存工程。" : res.saved || res.ok
                ? "查询 eda_pcb_ratlines，并核对网表、铺铜和客户端 DRC。"
                : "停止写入，核对客户端状态和缺失网络，不要切换引擎重发。"),
              ...(res.stalled ? { code: "repair-required" } : {})
            }));
          }
        })),

        tools.register(
          defineRichTool({
            name: "eda_render_screenshot",
            metadata: projectQuery,
            description:
              "导出原理图、PCB 画布、2D 仿真板图或 3D 多视角渲染高清 PNG 截图（支持局部区域 region 放大特写），并返回多模态图像产物供视觉自检（只读）。",
            parameters: {
              type: "object",
              properties: {
                projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
                outDir: { type: "string", description: "可选。省略时按工程归档到 output/<工程名>/sch/exports 或 pcb/exports" },
                doc: {
                  type: "string",
                  enum: ["sch", "pcb", "both", "pcb_2d", "pcb_3d", "all"],
                  description: "关键截图用 both（默认，原理图+PCB）。可单选 sch/pcb/pcb_2d/pcb_3d。仅明确要求全部视图时用 all，包含可能超时的 3D 渲染。"
                },
                region: {
                  type: "object",
                  description: "可选：局部区域放大坐标（原理图 10 mil / PCB mil）",
                  properties: {
                    minX: { type: "number" },
                    minY: { type: "number" },
                    maxX: { type: "number" },
                    maxY: { type: "number" }
                  },
                  required: ["minX", "minY", "maxX", "maxY"],
                  additionalProperties: false
                },
                views3d: {
                  type: "array",
                  items: { type: "string", enum: ["top", "bottom", "iso"] },
                  description: "可选：pcb_3d / all 模式下的 3D 视角列表（默认 ['top', 'iso']）"
                }
              },
              required: ["projectDir"],
              additionalProperties: false
            },
            execute: async (args) => {
              const projectDir = reqStr(args, "projectDir");
              const outDir = args["outDir"] === undefined ? undefined : reqStr(args, "outDir");
              const docRaw = args["doc"];
              const doc =
                docRaw === "sch" ||
                docRaw === "pcb" ||
                docRaw === "both" ||
                docRaw === "pcb_2d" ||
                docRaw === "pcb_3d" ||
                docRaw === "all"
                  ? docRaw
                  : "both";
              let region: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number } | undefined;
              if (isRecord(args["region"])) {
                const r = args["region"];
                if (
                  typeof r["minX"] === "number" &&
                  typeof r["minY"] === "number" &&
                  typeof r["maxX"] === "number" &&
                  typeof r["maxY"] === "number"
                ) {
                  region = { minX: r["minX"], minY: r["minY"], maxX: r["maxX"], maxY: r["maxY"] };
                }
              }
              const views3d = Array.isArray(args["views3d"])
                ? args["views3d"].filter(
                    (v): v is "top" | "bottom" | "iso" => v === "top" || v === "bottom" || v === "iso"
                  )
                : undefined;
              const res = await mfg.captureScreenshots(projectDir, {
                outDir,
                doc,
                ...(region ? { region } : {}),
                ...(views3d && views3d.length > 0 ? { views3d } : {})
              });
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
              const contentParts: ContentPart[] = await Promise.all(res.images.map(async (img) => ({
                type: "image" as const,
                source: {
                  type: "base64" as const,
                  mediaType: "image/png" as const,
                  data: (await readFile(img.filePath)).toString("base64")
                },
                alt: `${img.kind.toUpperCase()} screenshot of ${projectDir}`,
                detail: "high" as const
              })));
              const offline = res.images.filter(img => img.source !== "client").map(img => img.title);
              const native = res.ok && !offline.length && res.images.length > 0;
              return {
                ...edaToolOutput(withEdaOutcome({
                  ...res, native, offline,
                  hint: "PNG 已作为图像附件返回，文件位置见 images。具备视觉能力时审查所请求的图面，发现缺陷修复后再截图。若模型无法查看图像，请将文件路径交给用户人工复核，继续以网表、飞线和 DRC 检查电气结果。工程未变化时不要反复截图或用几何查询猜测画面。eda-shot-* 仅为附件标识，不能用 read_tool_output 或 read_file 读取。"
                }, {
                  status: native ? "succeeded" : "partial",
                  summary: native ? "已取得客户端画布" : "客户端截图未齐，离线预览不能替代原生截图",
                  nextStep: native ? "逐页复核截图。" : "核对 images 中的来源及失败原因，补齐客户端截图后重新验收。"
                })),
                artifacts,
                contentParts
              };
            }
          })
        ),

        tools.register(defineRichTool({
          name: "eda_export_mfg",
          description:
            "导出嘉立创原生制造与图纸交付包（离线审核 BOM CSV + 客户端原生 Gerber / BOM / 坐标文件 CPL，及可选原理图 PDF/SVG、PCB 矢量 PDF、3D STEP 与交互式 iBOM，需 Build 模式与人工审批）。常规投产交付默认只导出 gerber/bom/cpl（约 5 秒）；除非用户明确要求，不要启用 includePcbPdf（客户端矢量 PDF 渲染易超时）或 includeIbom（约 65 MB 离线 WASM 网页）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              outDir: { type: "string", description: "可选。省略时按工程和产物类型归档到 output/<工程名>，指定时集中写入该目录" },
              includeGerber: { type: "boolean", description: "导出原生制板 Gerber 压缩包（默认 true）" },
              includeBom: { type: "boolean", description: "导出原生 BOM + 离线审核 BOM（默认 true）" },
              includeCpl: { type: "boolean", description: "导出原生 SMT 坐标文件 CPL（默认 true）" },
              includeSchPdf: { type: "boolean", description: "导出原生原理图 PDF 文档（默认 false，仅用户明确要求时开启）" },
              includeSchSvg: { type: "boolean", description: "导出原生原理图矢量 SVG（默认 false）" },
              includePcbPdf: { type: "boolean", description: "导出原生 PCB 矢量/装配图 PDF（默认 false；部分客户端版本易 180s 超时且非制板必需，非用户明确要求勿开）" },
              includeStep3d: { type: "boolean", description: "导出原生 PCB 3D STEP 模型文件（默认 false）" },
              includeIbom: { type: "boolean", description: "导出原生交互式 BOM (iBOM)（默认 false；单文件约 65 MB，非用户明确要求勿开）" },
              includeDsn: { type: "boolean", description: "导出 Specctra DSN 自动布线交换文件（默认 false）" },
              includeOdb: { type: "boolean", description: "导出 ODB++ 制造数据包（默认 false）" },
              includeIpcD356A: { type: "boolean", description: "导出 IPC-D-356A 电气测试网表文件（默认 false）" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const res = await mfg.exportManufacturingPackage(reqStr(args, "projectDir"), {
              outDir: args["outDir"] === undefined ? undefined : reqStr(args, "outDir"),
              ...(typeof args["includeGerber"] === "boolean" ? { includeGerber: args["includeGerber"] } : {}),
              ...(typeof args["includeBom"] === "boolean" ? { includeBom: args["includeBom"] } : {}),
              ...(typeof args["includeCpl"] === "boolean" ? { includeCpl: args["includeCpl"] } : {}),
              ...(typeof args["includeSchPdf"] === "boolean" ? { includeSchPdf: args["includeSchPdf"] } : {}),
              ...(typeof args["includeSchSvg"] === "boolean" ? { includeSchSvg: args["includeSchSvg"] } : {}),
              ...(typeof args["includePcbPdf"] === "boolean" ? { includePcbPdf: args["includePcbPdf"] } : {}),
              ...(typeof args["includeStep3d"] === "boolean" ? { includeStep3d: args["includeStep3d"] } : {}),
              ...(typeof args["includeIbom"] === "boolean" ? { includeIbom: args["includeIbom"] } : {}),
              ...(typeof args["includeDsn"] === "boolean" ? { includeDsn: args["includeDsn"] } : {}),
              ...(typeof args["includeOdb"] === "boolean" ? { includeOdb: args["includeOdb"] } : {}),
              ...(typeof args["includeIpcD356A"] === "boolean" ? { includeIpcD356A: args["includeIpcD356A"] } : {})
            });
            for (const f of res.exportedFiles) {
              recordArtifactChange(f, "create", "制造/图纸导出");
            }
            const coreKinds = new Set(["gerber", "bom", "cpl"]);
            const missingCore = (res.missingArtifacts ?? []).filter((k) => coreKinds.has(k));
            const onlyOptionalMissing = !res.ok && missingCore.length === 0 && (res.missingArtifacts?.length ?? 0) > 0;
            return edaToolOutput(withEdaOutcome({ ...res }, {
              status: res.ok ? "succeeded" : "partial",
              summary: res.ok
                ? "制造文件已导出。"
                : onlyOptionalMissing
                  ? `核心制板产物已就绪，仅可选文档未生成（${(res.missingArtifacts ?? []).join(", ")}）。`
                  : res.warnings.join("；") || "制造产物未全部确认。",
              nextStep: res.ok
                ? "核对交付报告中的制造文件。"
                : onlyOptionalMissing
                  ? "核心 Gerber/BOM/CPL 已齐全且缓存保留，无需重复重试超时可选文档；直接调用 eda_delivery_report 生成交付报告并披露缺失的可选文档。"
                  : "检查 missingArtifacts 和 warnings，勿宣称已完成交付。"
            }));
          }
        })),

        tools.register({
          name: "eda_sch_replace_component",
          description:
            "通过官方 SCH_SourcePrimitiveComponent.replace / update 原地替换原理图器件料号（不丢坐标与连线）或平移/旋转/镜像/改位号（需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              action: {
                type: "string",
                enum: ["replace", "update"],
                description: "replace=原地替换官方库器件，update=移动/旋转/镜像/改位号"
              },
              designator: { type: "string", description: "目标原理图器件位号，例如 R1、U1" },
              pageName: { type: "string", description: "可选：原理图页名（默认首页 P1）" },
              lcsc: { type: "string", description: "action='replace' 时的目标立创 C 编号（优先精确匹配）" },
              deviceName: { type: "string", description: "action='replace' 时的目标库器件精确名称" },
              x: { type: "number", description: "action='update' 时的目标 X 坐标（原理图 10 mil）" },
              y: { type: "number", description: "action='update' 时的目标 Y 坐标（原理图 10 mil）" },
              rotation: { type: "number", description: "action='update' 时的旋转角度（逆时针度）" },
              mirror: { type: "boolean", description: "action='update' 时是否镜像" },
              newDesignator: { type: "string", description: "action='update' 时修改为的新位号" }
            },
            required: ["projectDir", "action", "designator"],
            additionalProperties: false
          },
          execute: async (args) => {
            if (!mfg.editSchComponent) throw new Error("当前服务未启用 editSchComponent");
            const action = args["action"] === "update" ? "update" : "replace";
            const res = await mfg.editSchComponent(reqStr(args, "projectDir"), {
              action,
              designator: reqStr(args, "designator"),
              ...(typeof args["pageName"] === "string" ? { pageName: args["pageName"] } : {}),
              ...(typeof args["lcsc"] === "string" ? { lcsc: args["lcsc"] } : {}),
              ...(typeof args["deviceName"] === "string" ? { deviceName: args["deviceName"] } : {}),
              ...(typeof args["x"] === "number" ? { x: args["x"] } : {}),
              ...(typeof args["y"] === "number" ? { y: args["y"] } : {}),
              ...(typeof args["rotation"] === "number" ? { rotation: args["rotation"] } : {}),
              ...(typeof args["mirror"] === "boolean" ? { mirror: args["mirror"] } : {}),
              ...(typeof args["newDesignator"] === "string" ? { newDesignator: args["newDesignator"] } : {})
            });
            return JSON.stringify(res);
          }
        }),

        tools.register({
          name: "eda_sch_mark_nc",
          description:
            "原地给已有工程的原理图引脚标注或取消 NC（无连接）标记（SCH_PrimitivePin.modify）并保存，可选顺带调用 importChanges 同步到 PCB（完整保留已有 PCB 走线与过孔）。发现漏标 NC 时直接用本工具原地修补，无需推倒重建工程（需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              items: {
                type: "array",
                minItems: 1,
                description: "要标注/取消 NC 的器件引脚列表（必须用引脚编号字符串）",
                items: {
                  type: "object",
                  properties: {
                    designator: { type: "string", description: "器件位号，如 J1、U1" },
                    pins: { type: "array", items: { type: "string" }, minItems: 1, description: "引脚编号数组，如 ['A6','A7']" },
                    noConnected: { type: "boolean", description: "true=标为 NC（默认），false=取消 NC" },
                    pageName: { type: "string", description: "可选：所在原理图页名（省略则自动全页定位）" }
                  },
                  required: ["designator", "pins"],
                  additionalProperties: false
                }
              },
              syncToPcb: { type: "boolean", description: "可选：标注后是否立即原地同步到 PCB（默认 false，同步会保留已有走线）" }
            },
            required: ["projectDir", "items"],
            additionalProperties: false
          },
          execute: async (args) => {
            if (!mfg.markSchNcPins) throw new Error("当前服务未启用 markSchNcPins");
            const rawItems = args["items"];
            if (!Array.isArray(rawItems) || rawItems.length === 0) {
              throw new Error("items 必须是非空数组");
            }
            const items = rawItems.map((entry, idx) => {
              if (!isRecord(entry) || typeof entry["designator"] !== "string" || !entry["designator"].trim()) {
                throw new Error(`items[${idx}].designator 必须是非空字符串`);
              }
              if (!Array.isArray(entry["pins"]) || entry["pins"].length === 0) {
                throw new Error(`items[${idx}].pins 必须是非空字符串数组`);
              }
              const pins = entry["pins"].map((p, pi) => {
                if (typeof p !== "string" && typeof p !== "number") {
                  throw new Error(`items[${idx}].pins[${pi}] 必须是引脚编号`);
                }
                return String(p).trim();
              });
              return {
                designator: entry["designator"].trim(),
                pins,
                ...(typeof entry["noConnected"] === "boolean" ? { noConnected: entry["noConnected"] } : {}),
                ...(typeof entry["pageName"] === "string" && entry["pageName"].trim() ? { pageName: entry["pageName"].trim() } : {})
              };
            });
            const syncToPcb = args["syncToPcb"] === true;
            return JSON.stringify(await mfg.markSchNcPins(reqStr(args, "projectDir"), items, { syncToPcb }));
          }
        }),

        tools.register({
          name: "eda_pcb_import_changes",
          description:
            "通过嘉立创EDA专业版原生 PCB_Document.importChanges 将原理图增量变更原地同步到 PCB 并保存，完整保留已有 PCB 走线、过孔与铺铜。当原理图做过原地微调或客户端 DRC 报 Import Changes 时优先使用本工具，无需推倒重建工程（需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              schematicName: { type: "string", description: "可选：目标原理图名称（默认使用首个原理图）" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            if (!mfg.syncSchematicToPcb) throw new Error("当前服务未启用 syncSchematicToPcb");
            const schematicName = typeof args["schematicName"] === "string" && args["schematicName"].trim()
              ? args["schematicName"].trim()
              : undefined;
            return JSON.stringify(await mfg.syncSchematicToPcb(
              reqStr(args, "projectDir"),
              schematicName ? { schematicName } : undefined
            ));
          }
        }),

        tools.register({
          name: "eda_sch_auto_layout",
          description:
            "【备选】仅在用户明确要求或主流程工具无法满足时使用。可选工具：调用官方原理图自动布局/自动布线与功能分组整体变换接口（SCH_Document.autoLayout / autoRouting 与 SCH_SourceDocument.getFunctionGroups / transformFunctionGroup）。原理图布局与连线默认优先使用 LinEDA 自研紧凑确定性 autoWire，本工具用于局部功能分组平移或显式对比官方排版（需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              action: {
                type: "string",
                enum: ["auto_layout", "auto_routing", "both", "list_groups", "transform_group"],
                description: "操作类型"
              },
              pageName: { type: "string", description: "可选：目标图页名" },
              groupId: { type: "string", description: "action='transform_group' 时的功能分组编号" },
              dx: { type: "number", description: "X 平移量（10 mil）" },
              dy: { type: "number", description: "Y 平移量（10 mil）" },
              rotation: { type: "number", description: "分组绕中心旋转角度" },
              save: { type: "boolean", description: "完成后是否保存（默认 true）" }
            },
            required: ["projectDir", "action"],
            additionalProperties: false
          },
          execute: async (args) => {
            if (!mfg.runSchAutoLayout) throw new Error("当前服务未启用 runSchAutoLayout");
            const rawAct = args["action"];
            const action =
              rawAct === "auto_layout" ||
              rawAct === "auto_routing" ||
              rawAct === "both" ||
              rawAct === "list_groups" ||
              rawAct === "transform_group"
                ? rawAct
                : "list_groups";
            const res = await mfg.runSchAutoLayout(reqStr(args, "projectDir"), {
              action,
              ...(typeof args["pageName"] === "string" ? { pageName: args["pageName"] } : {}),
              ...(typeof args["groupId"] === "string" ? { groupId: args["groupId"] } : {}),
              ...(typeof args["dx"] === "number" ? { dx: args["dx"] } : {}),
              ...(typeof args["dy"] === "number" ? { dy: args["dy"] } : {}),
              ...(typeof args["rotation"] === "number" ? { rotation: args["rotation"] } : {}),
              ...(typeof args["save"] === "boolean" ? { save: args["save"] } : {})
            });
            return JSON.stringify(res);
          }
        }),

        tools.register({
          name: "eda_pcb_auto_layout",
          description:
            "【备选】仅在用户明确要求或主流程工具无法满足时使用。可选工具：调用嘉立创EDA专业版官方 PCB 异步作业式自动布局引擎（PCB_Document.startAutoLayout + getAutoJobStatus 轮询）。PCB 布局默认优先使用 LinEDA 自研连通性功能分区 autoPlace，本工具按需显式调用对比（需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              save: { type: "boolean", description: "完成后是否自动保存（默认 true）" },
              timeoutMs: { type: "number", description: "可选：作业超时毫秒数（默认 120000）" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            if (!mfg.runPcbAutoLayout) throw new Error("当前服务未启用 runPcbAutoLayout");
            const res = await mfg.runPcbAutoLayout(reqStr(args, "projectDir"), {
              ...(typeof args["save"] === "boolean" ? { save: args["save"] } : {}),
              ...(typeof args["timeoutMs"] === "number" ? { timeoutMs: args["timeoutMs"] } : {})
            });
            return JSON.stringify(res);
          }
        }),

        tools.register(defineRichTool({
          name: "eda_pcb_transaction",
          description:
            "【PCB 局部修补】全板布线优先用 eda_route_design。用嘉立创命令组执行多段折线 add_polyline、单段走线 add_track、过孔 add_via、按网删线 delete_net_routing、按 ID 删线或过孔 delete_track/delete_via、微调器件 move_component、平移位号丝印 move_silkscreen 消除 D018。支持离线预检、撤销和重做，写入需 Build 模式。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              action: {
                type: "string",
                enum: ["execute", "undo", "redo"],
                description: "execute=执行原子批操作，undo=撤销最近命令组，redo=重做最近命令组"
              },
              name: { type: "string", description: "可选：事务命令组名称" },
              rollbackOnError: { type: "boolean", description: "任一步骤失败时是否原子回滚整组操作（默认 true）" },
              save: { type: "boolean", description: "提交后是否自动保存（默认 true）" },
              dryRun: { type: "boolean", description: "可选：仅在本地离线毫秒级试算本批操作是否引入 D002/D010/D012/D017 间距或锐角违例，不打开客户端也不写入画布；复杂拥挤区建议先 dryRun=true 试跑 1–3 条网络再正式提交" },
              operations: {
                type: "array",
                description:
                  "execute 时必填。add_polyline: net,layerId(1=顶层,2=底层),widthMil,points:[{x,y},...]（2–4 脚信号网推荐手画折线）；route_net: net,widthMil,minWidthMil?（按全部焊盘布整网，不计铜皮连通。已有铺铜的残余飞线请用 eda_pcb_ratlines 的 planRepair 候选）；add_track: net,layerId,startX,startY,endX,endY,widthMil；add_via: net,xMil,yMil,holeMil,diameterMil；delete_net_routing: nets:[...] 或 net:'...'（拆指定网络全部走线与过孔，保留其余网络）；delete_track: ids:[...]；delete_via: ids:[...]；move_component: ref,xMil?,yMil?,angle?,layer?；move_silkscreen: ref,xMil,yMil,angle?（平移器件顶层位号丝印消除 D018 压过孔/焊盘）；clear_routing 无其他字段。所有坐标以 mil 为单位。",
                items: {
                  type: "object",
                  properties: {
                    op: {
                      type: "string",
                      enum: [
                        "add_polyline",
                        "route_net",
                        "add_track",
                        "add_via",
                        "delete_net_routing",
                        "delete_track",
                        "delete_via",
                        "move_component",
                        "move_silkscreen",
                        "clear_routing"
                      ]
                    }
                  },
                  required: ["op"]
                }
              }
            },
            required: ["projectDir", "action"],
            additionalProperties: false
          },
          execute: async (args) => {
            if (!mfg.runPcbTransaction) throw new Error("当前服务未启用 runPcbTransaction");
            const rawAct = args["action"];
            const action = rawAct === "undo" || rawAct === "redo" ? rawAct : "execute";
            if (action === "execute" && (!Array.isArray(args["operations"]) || args["operations"].length === 0)) {
              throw new Error("execute 至少需要一项 PCB 操作");
            }
            const ops = action === "execute" && Array.isArray(args["operations"])
              ? args["operations"].map(parsePcbTransactionOp) : [];
            const res = await mfg.runPcbTransaction(reqStr(args, "projectDir"), {
              action,
              ...(typeof args["name"] === "string" ? { name: args["name"] } : {}),
              ...(ops.length > 0 ? { operations: ops } : {}),
              ...(typeof args["rollbackOnError"] === "boolean" ? { rollbackOnError: args["rollbackOnError"] } : {}),
              ...(typeof args["save"] === "boolean" ? { save: args["save"] } : {}),
              ...(typeof args["dryRun"] === "boolean" ? { dryRun: args["dryRun"] } : {})
            });
            return edaToolOutput(withEdaOutcome({ ...res }, {
              status: res.ok
                ? "succeeded"
                : res.dryRun
                  ? "failed"
                  : res.rolledBack && res.rollbackConfirmed && res.diskConfirmed
                    ? "failed"
                    : "partial",
              summary: res.message,
              nextStep: res.dryRun
                ? res.ok
                  ? "离线试算通过，去掉 dryRun=true 正式提交本批走线。"
                  : "按 drcNotices 中的具体坐标调整本批 1–3 条网络后重试，切勿在单轮内同时规划全板。"
                : res.ok
                  ? res.drcNotices?.length
                    ? "本批已写入，但 drcNotices 提示存在新增间距/锐角违例，请优先用 delete_net_routing + add_polyline 修正后再继续下一批 1–3 条网络。"
                    : "本批操作已落盘确认。核对飞线和 DRC，只修补剩余问题。信号布完后按设计要求铺铜并执行 eda_verify_all。"
                  : res.rolledBack && res.rollbackConfirmed && res.diskConfirmed
                    ? "事务已恢复至写入前，不要 undo。按 errors 核对操作和参数；若客户端报内部异常，先只读核对对应图元，不要仅换事务名或重复删除。"
                    : res.committed && res.saved
                      ? "其余操作已提交并保存，只有 errors 中列出的走线未能写入。调用 eda_pcb_ratlines 重新获取飞线，用 planRepair=true 对单网试算合法路径；同一条飞线两次未成功则切换修复方案或先处理其他网络，最终复核所有飞线。"
                      : "画布或磁盘状态未确认；隔离会话已关闭。先用 eda_geometry_query(detail='routing') 核对实际几何后再补缺段。"
            }));
          }
        })),

        tools.register({
          name: "eda_pcb_import_exchange",
          description:
            "【备选】仅在用户明确要求或主流程工具无法满足时使用。导入外部自动布线/布局交换文件至当前 PCB（支持 Specctra SES、JRouter Route JSON、AutoLayout JSON，配合 eda_export_mfg(includeDsn=true) 打通外部高级布线闭环，需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              format: {
                type: "string",
                enum: ["ses", "route_json", "layout_json"],
                description: "导入格式：ses=Specctra SES，route_json=自动布线 JSON，layout_json=自动布局 JSON"
              },
              filePath: { type: "string", description: "工作区内待导入文件的相对路径" },
              save: { type: "boolean", description: "导入后是否自动保存（默认 true）" }
            },
            required: ["projectDir", "format", "filePath"],
            additionalProperties: false
          },
          execute: async (args) => {
            if (!mfg.importPcbExchangeFile) throw new Error("当前服务未启用 importPcbExchangeFile");
            const fmtRaw = args["format"];
            const format =
              fmtRaw === "route_json" || fmtRaw === "layout_json" || fmtRaw === "ses" ? fmtRaw : "ses";
            const res = await mfg.importPcbExchangeFile(reqStr(args, "projectDir"), {
              format,
              filePath: reqStr(args, "filePath"),
              ...(typeof args["save"] === "boolean" ? { save: args["save"] } : {})
            });
            return JSON.stringify(res);
          }
        }),

        tools.register(defineRichTool({
          name: "eda_pcb_optimize",
          description:
            "PCB 走线精修与无回归局部优化：action='polish_tracks' 执行无损共线碎段合并与冗余过孔桥消除；action='reroute_nets' 仅拆除指定 1–4 条高绕行/多过孔网络并保留其余走线作为障碍局部重布。内置离线 DRC 与严格改善守卫，未变好自动放弃，变好后经官方事务原子提交并保存。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              action: {
                type: "string",
                enum: ["polish_tracks", "reroute_nets"],
                description: "精修动作：polish_tracks=全局共线合并与多余过孔消除；reroute_nets=局部拆线重布指定网络"
              },
              nets: {
                type: "array",
                items: { type: "string" },
                description: "action='reroute_nets' 时必填：待局部重布的 1–4 条网络名（建议取自 eda_quality_audit.topTargets）"
              },
              clearanceMil: { type: "number", description: "可选：异网走线安全间距（mil，默认 6.5）" },
              dryRun: { type: "boolean", description: "可选：仅试算精修前后指标不提交到客户端（默认 false）" }
            },
            required: ["projectDir", "action"],
            additionalProperties: false
          },
          execute: async (args) => {
            const projectDir = reqStr(args, "projectDir");
            const action = args["action"] === "reroute_nets" ? "reroute_nets" : "polish_tracks";
            const clearanceMil =
              typeof args["clearanceMil"] === "number" && Number.isFinite(args["clearanceMil"])
                ? args["clearanceMil"]
                : undefined;
            const dryRun = args["dryRun"] === true;
            const geom = await eprj3.queryGeometry(projectDir);
            const pcb = geom.pcbs[0];
            if (!pcb) throw new Error("工程中未找到 PCB 文档");

            const cachedSpec = eprj3.getCachedDesignSpec?.(projectDir);
            const autoPlaceRules =
              cachedSpec?.pcb?.autoPlace && typeof cachedSpec.pcb.autoPlace === "object"
                ? cachedSpec.pcb.autoPlace.trackRules
                : undefined;
            const netTrackWidthsMil = autoPlaceRules?.length
              ? Object.fromEntries(
                  autoPlaceRules.flatMap((rule) =>
                    rule.nets.map((n) => [n, { defaultMil: rule.defaultMil, minMil: rule.minMil }] as const)
                  )
                )
              : undefined;
            const rerouteOptions = {
              ...(clearanceMil !== undefined ? { clearanceMil } : {}),
              ...(netTrackWidthsMil ? { netTrackWidthsMil } : {})
            };

            const plan =
              action === "reroute_nets"
                ? planRerouteNets(
                    pcb,
                    Array.isArray(args["nets"])
                      ? args["nets"].filter((x): x is string => typeof x === "string" && x.trim() !== "")
                      : [],
                    Object.keys(rerouteOptions).length > 0 ? rerouteOptions : undefined
                  )
                : planPolishTracks(pcb, clearanceMil !== undefined ? { clearanceMil } : undefined);

            if (dryRun || !plan.improved) {
              return edaToolOutput(withEdaOutcome({
                ok: true,
                applied: false,
                dryRun,
                action: plan.action,
                improved: plan.improved,
                before: plan.before,
                after: plan.after,
                summary: plan.summary
              }, {
                status: "succeeded", summary: plan.summary,
                nextStep: plan.improved ? "仅试算，核对改善指标后决定是否提交。" : "候选无改善，保留原走线。不要重复精修同一网络。"
              }));
            }

            if (!mfg.runPcbTransaction) {
              throw new Error("当前制造服务未启用 runPcbTransaction，无法提交精修结果");
            }
            const tx = await mfg.runPcbTransaction(projectDir, {
              action: "execute",
              name: `eda_pcb_optimize:${action}`,
              operations: plan.operations,
              rollbackOnError: true,
              save: true
            });
            return edaToolOutput(withEdaOutcome({
              ok: tx.ok,
              applied: tx.ok,
              action: plan.action,
              improved: plan.improved,
              before: plan.before,
              after: plan.after,
              summary: tx.ok ? plan.summary : tx.message,
              transaction: tx
            }, {
              status: tx.ok ? "succeeded" : tx.rolledBack && tx.rollbackConfirmed && tx.diskConfirmed ? "failed" : "partial",
              summary: tx.ok ? plan.summary : tx.message,
              nextStep: tx.ok ? "复查飞线和客户端 DRC。" : "按事务回执核对回滚和磁盘状态，不要重复提交。"
            }));
          }
        }))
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
export default createEdaManufacturePlugin();
