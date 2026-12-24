/**
 * LinEDA - 五级离线规则校验插件 (eda-verify)
 *
 * 提供 `EdaVerifyServiceKey`，并向 `ToolRegistryKey` 注册 4 个只读校验工具：
 * - `eda_verify_all`：运行完整五级离线门禁（Format / ERC / Layout Lint / Design Intent / Netlist / Local DRC）
 * - `eda_verify_erc`：运行 Format + ERC + Layout Lint 原理图专项校验
 * - `eda_verify_netlist`：运行 DesignSpec ↔ 原理图 ↔ PCB 逐脚网表审计与 Design Intent 校验
 * - `eda_verify_drc`：运行 PCB 本地 AABB DRC（含可选 routed 飞线检测）
 *
 * 公开入口：`lineda/eda/plugins/verify`（默认导出插件定义，供独立 LinCode 宿主装配）。
 */

import { resolve } from "node:path";
import { projectQuery } from "../shared/role-query.ts";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition
} from "lincode/sdk";
import {
  EdaVerifyServiceKey,
  Eprj3EngineServiceKey,
  type EdaDrcRules,
  type EdaVerifyGate,
  type EdaVerifyOptions
} from "../contracts/eda.ts";
import { createEdaVerifyService } from "../verify/service.ts";
import { runQualityAudit } from "../verify/quality-audit.ts";

export interface EdaVerifyPluginConfig {
  readonly rootDir: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateEdaVerifyConfig(raw: unknown): EdaVerifyPluginConfig {
  const defaultRoot = process.env["EDA_PROJECTS_DIR"]?.trim() || process.cwd();
  if (raw === undefined || raw === null) {
    return { rootDir: resolve(defaultRoot) };
  }
  if (!isRecord(raw)) {
    throw new Error("eda-verify 配置必须是对象");
  }
  const rootDirRaw = raw["rootDir"];
  if (rootDirRaw !== undefined && typeof rootDirRaw !== "string") {
    throw new Error("eda-verify.rootDir 必须是字符串");
  }
  return {
    rootDir: resolve(rootDirRaw && rootDirRaw.trim() !== "" ? rootDirRaw : defaultRoot)
  };
}

function parseDrcRules(raw: unknown): EdaDrcRules | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new Error("drcRules 必须是对象");
  }
  const num = (k: string): number | undefined =>
    typeof raw[k] === "number" && Number.isFinite(raw[k]) ? (raw[k] as number) : undefined;
  const minTrackWidthMil = num("minTrackWidthMil");
  const minClearanceMil = num("minClearanceMil");
  const minBoardEdgeClearanceMil = num("minBoardEdgeClearanceMil");
  const minViaHoleMil = num("minViaHoleMil");
  const minViaAnnularRingMil = num("minViaAnnularRingMil");
  const minTrackAngleDeg = num("minTrackAngleDeg");
  const checkRouted = typeof raw["checkRouted"] === "boolean" ? raw["checkRouted"] : undefined;
  return {
    ...(minTrackWidthMil !== undefined ? { minTrackWidthMil } : {}),
    ...(minClearanceMil !== undefined ? { minClearanceMil } : {}),
    ...(minBoardEdgeClearanceMil !== undefined ? { minBoardEdgeClearanceMil } : {}),
    ...(minViaHoleMil !== undefined ? { minViaHoleMil } : {}),
    ...(minViaAnnularRingMil !== undefined ? { minViaAnnularRingMil } : {}),
    ...(minTrackAngleDeg !== undefined ? { minTrackAngleDeg } : {}),
    ...(checkRouted !== undefined ? { checkRouted } : {})
  };
}

export function createEdaVerifyPlugin(): PluginDefinition<EdaVerifyPluginConfig> {
  return definePlugin<EdaVerifyPluginConfig>({
    id: "eda-verify",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [Eprj3EngineServiceKey],
    provides: [EdaVerifyServiceKey],
    optionalRequires: [ToolRegistryKey],
    validateConfig: validateEdaVerifyConfig,

    activate(ctx, config) {
      const verifyService = createEdaVerifyService(config.rootDir);
      const eprj3 = ctx.get(Eprj3EngineServiceKey);
      ctx.provide(EdaVerifyServiceKey, verifyService);

      const tools = ctx.getOptional(ToolRegistryKey);
      if (!tools) {
        return;
      }

      const runAndEmit = async (
        projectDir: string,
        gates?: readonly EdaVerifyGate[],
        designSpec?: unknown,
        drcRules?: EdaDrcRules,
        ncPins?: EdaVerifyOptions["ncPins"]
      ): Promise<string> => {
        // 若调用方未重复传 designSpec，自动复用本次会话 eda_project_build 缓存的 DesignSpec（省去数千 Token 且避免重复粘贴出错）
        const cachedSpec = eprj3.getCachedDesignSpec?.(projectDir);
        const effectiveSpec = designSpec !== undefined ? designSpec : cachedSpec;
        const report = await verifyService.verifyProject(projectDir, {
          ...(gates ? { gates } : {}),
          ...(effectiveSpec !== undefined ? { designSpec: effectiveSpec } : {}),
          ...(designSpec !== undefined && cachedSpec ? { baselineDesignSpec: cachedSpec } : {}),
          ...(ncPins !== undefined ? { ncPins } : {}),
          ...(drcRules ? { drcRules } : {})
        });
        await ctx.emit("eda:verify:completed", {
          projectDir: report.projectDir,
          projectName: report.projectName,
          ok: report.ok,
          errorCount: report.errorCount,
          warningCount: report.warningCount,
          gatesExecuted: report.gatesExecuted
        });
        // 紧凑输出：保留全部 findings 与核心计数，避免反复在每轮对话中重复拼接冗长样板说明
        const compactReport = {
          ok: report.ok,
          projectName: report.projectName,
          projectDir: report.projectDir,
          gatesExecuted: report.gatesExecuted,
          errorCount: report.errorCount,
          warningCount: report.warningCount,
          countsByGate: report.countsByGate,
          usedCachedDesignSpec: designSpec === undefined && effectiveSpec !== undefined,
          findings: report.findings,
          ...(report.errorCount === 0
            ? { mustVerifyInClient: report.mustVerifyInClient }
            : {})
        };
        return JSON.stringify(compactReport);
      };

      const disposers = [
        tools.register({
          name: "eda_verify_all",
          metadata: projectQuery,
          description:
            "对指定 .eprj3 工程执行全量六级离线校验（Format / ERC / Layout Lint / Design Intent / Netlist Audit / Local AABB DRC）。若本会话刚用 eda_project_build 构建过该工程，可省略 designSpec 参数自动复用缓存，大幅节省 Token（只读）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              designSpec: { type: "object", description: "可选：仅在未通过本会话 eda_project_build 构建时提供" },
              drcRules: { type: "object", description: "可选：DRC 线宽/间距/过孔/checkRouted 检查参数" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const projectDir = args["projectDir"];
            if (typeof projectDir !== "string" || projectDir.trim() === "") {
              throw new Error("projectDir 必须是非空字符串");
            }
            return runAndEmit(projectDir.trim(), undefined, args["designSpec"], parseDrcRules(args["drcRules"]));
          }
        }),

        tools.register({
          name: "eda_verify_erc",
          metadata: projectQuery,
          description:
            "执行原理图专项离线校验（Format + ERC E001–E006 + Layout Lint L001–L013），排查悬空脚、电源地短路、悬空导线、跨页端口缺失、文字重叠与符号朝向（只读）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              designSpec: { type: "object", description: "可选：完整 DesignSpec" },
              ncPins: { type: "object", description: '可选：按实际位号列出有意悬空的脚号，例如 {"U3":["4"]}，可单独传入' }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const projectDir = args["projectDir"];
            if (typeof projectDir !== "string" || projectDir.trim() === "") {
              throw new Error("projectDir 必须是非空字符串");
            }
            const raw = args["ncPins"];
            if (raw !== undefined && !isRecord(raw)) throw new Error("ncPins 必须是位号到引脚号数组的对象");
            const entries: Array<[string, string[]]> = [];
            for (const [ref, pins] of Object.entries(raw ?? {})) {
              if (!ref.trim() || !Array.isArray(pins) || !pins.length) {
                throw new Error(`ncPins.${ref} 需要非空位号与引脚号数组`);
              }
              const pinNumbers = pins.map((pin: unknown) => {
                if (typeof pin !== "string" || !pin.trim()) throw new Error(`ncPins.${ref} 的引脚号必须是非空字符串`);
                return pin.trim();
              });
              entries.push([ref.trim(), pinNumbers]);
            }
            return runAndEmit(projectDir.trim(), ["format", "erc", "lint"], args["designSpec"], undefined,
              raw === undefined ? undefined : Object.fromEntries(entries));
          }
        }),

        tools.register({
          name: "eda_verify_netlist",
          metadata: projectQuery,
          description:
            "执行逐脚网表审计（N001–N004：DesignSpec ↔ 原理图 ↔ PCB）与硬件暗知识设计意图校验（I001–I012：USB-C 独立 CC 5.1kΩ、LDO 去耦、LED 极性、分压比、差分对、Buck 拓扑、锂电充电与器件极性）（只读）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              designSpec: { type: "object", description: "可选：用于比对目标网表与 intent 规则的 DesignSpec" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const projectDir = args["projectDir"];
            if (typeof projectDir !== "string" || projectDir.trim() === "") {
              throw new Error("projectDir 必须是非空字符串");
            }
            return runAndEmit(projectDir.trim(), ["netlist", "intent"], args["designSpec"]);
          }
        }),

        tools.register({
          name: "eda_verify_drc",
          metadata: projectQuery,
          description:
            "执行 PCB 本地离线 AABB DRC（D001–D021：线宽、异网间距、板边距离、过孔钻孔/焊环、锐角<45°、器件重叠/出板框、铺铜孤岛、丝印重叠、同层冗余环路、异网钻孔冲突，以及可选 checkRouted 飞线检查）（只读）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
              drcRules: { type: "object", description: "可选：DRC 规则覆写（如 checkRouted: true）" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const projectDir = args["projectDir"];
            if (typeof projectDir !== "string" || projectDir.trim() === "") {
              throw new Error("projectDir 必须是非空字符串");
            }
            return runAndEmit(projectDir.trim(), ["drc"], undefined, parseDrcRules(args["drcRules"]));
          }
        }),

        tools.register({
          name: "eda_quality_audit",
          metadata: projectQuery,
          description:
            "执行工程品质与走线质量体检（只读）：在 0 error 后量化原理图 L007 排版瑕疵、PCB 逐网绕行比、冗余过孔、微短碎段与共线可合并段，输出 0–100 质量评分与 Top-N 可执行精修建议（指向 eda_sch_polish / eda_pcb_optimize）。",
          parameters: {
            type: "object",
            properties: {
              projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" }
            },
            required: ["projectDir"],
            additionalProperties: false
          },
          execute: async (args) => {
            const projectDir = args["projectDir"];
            if (typeof projectDir !== "string" || projectDir.trim() === "") {
              throw new Error("projectDir 必须是非空字符串");
            }
            const trimmed = projectDir.trim();
            const cachedSpec = eprj3.getCachedDesignSpec?.(trimmed);
            const [geometry, verifyReport] = await Promise.all([
              eprj3.queryGeometry(trimmed),
              verifyService.verifyProject(trimmed, {
                ...(cachedSpec ? { designSpec: cachedSpec } : {})
              })
            ]);
            const audit = runQualityAudit(geometry, verifyReport);
            return JSON.stringify(audit);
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
export default createEdaVerifyPlugin();
