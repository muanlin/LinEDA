/**
 * LinEDA - 多角色硬件子代理工作流与交付报告插件 (eda-workflow)
 *
 * 提供 `EdaWorkflowServiceKey`，注册：
 * - 工具：`eda_delivery_report`（生成含双栏透明边界的 Markdown + JSON 交付报告）
 * - 斜杠命令：`/eda-new`、`/eda-verify`、`/eda-review`、`/eda-deliver`
 */

import {
  AgentInstructionRegistryKey,
  CommandRegistryKey,
  definePlugin,
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition
} from "lincode/sdk";
import {
  EdaManufactureServiceKey,
  EdaVerifyServiceKey,
  EdaWorkflowServiceKey,
  Eprj3EngineServiceKey,
  type EdaPcbTrackRuleSpec
} from "../contracts/eda.ts";
import { createEdaWorkflowService, routeAndReviewDesign } from "../workflow/orchestrator.ts";
import { formatDesignRules, type EdaDesignRuleDomain } from "../workflow/design-rules.ts";
import { readEdaSource, searchEdaSources } from "../workflow/research.ts";

const DESIGN_STAGES = {
  research: "先判断目标工况和拓扑。用 eda_research 查原厂资料，记录影响选型的工况、依据、原始 URL 和章节；用 eda_lib_search / eda_lib_resolve 批量核对型号、引脚和封装。搜索服务无法返回正文时，先从器件库获取候选型号，再用 eda_research(sourceUrl) 打开已知的原厂产品页或 PDF（如 TI 的 https://www.ti.com/product/<型号>）。型号或数据不足时保留具体待验证项。",
  schematic: "根据选型证据给出逐脚网表、外围取值与功能分组。把关键证据写入 DesignSpec.evidence（位号、网址、章节、适用工况）。用 sch.autoPlaceGroups 表达顺序并启用 sch.autoWire，只有必要位置才提供 10 mil 坐标。先用 eda_design_plan 预检，再以 mode='client' 构建实机工程。",
  pcb: "先表达接口锚点与器件相对位置，用 pcb.autoPlace.proximity 给关键器件提供最大原点距离（mil）。用 eda_route_design 下发网络类线宽与工艺间距并布线。根据实际失败网络和位置决定局部调整；需要铺铜时明确网络、层和连接方式。",
  review: "核对逐脚网表、关键位距和线宽、原理图及 PCB 客户端 DRC。用客户端截图确认可读性，按用户目标导出并记录实际文件。要求制造资料时给 eda_delivery_report 传 requireManufacturingArtifacts=true。"
} as const;

/**
 * 硬件设计工作流系统指令（原 agent-loop 内嵌 EDA 提示词迁至此处）。
 * 经宿主动态上下文接口按轮注入；旧入口的 agent-loop 不消费该接口，不会重复注入。
 */
const EDA_WORKFLOW_INSTRUCTION =
  "在可用 EDA 工具完成板卡设计时，使用 eda_workflow_stage 查看当前阶段的决策与工具。" +
  "从用户需求与原厂资料判断拓扑和器件，表达网表及关键布局规则，由工具生成图纸。" +
  "按实际工具反馈修正设计；遇到工程限制时定位具体对象、工况与取舍。";

function parseTrackRules(raw: unknown): EdaPcbTrackRuleSpec[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("trackRules 需要非空数组");
  const used = new Set<string>();
  const ruleNames = new Set<string>();
  return raw.map((entry: unknown) => {
    if (typeof entry !== "object" || !entry || Array.isArray(entry)) throw new Error("线宽规则必须是对象");
    const { name, nets, minMil, defaultMil } = entry as Record<string, unknown>;
    if (typeof name !== "string" || !name.trim() || !Array.isArray(nets) || !nets.length ||
        typeof minMil !== "number" || !Number.isFinite(minMil) || minMil <= 0 ||
        typeof defaultMil !== "number" || !Number.isFinite(defaultMil) || defaultMil < minMil) {
      throw new Error("每条线宽规则需 name、nets 和 0 < minMil ≤ defaultMil");
    }
    const key = name.trim().toUpperCase();
    if (ruleNames.has(key)) throw new Error(`线宽规则名重复：${name}`);
    ruleNames.add(key);
    const validatedNets = nets.map((net: unknown) => {
      if (typeof net !== "string" || !net.trim()) throw new Error("线宽规则需非空网络名");
      const canonical = net.trim().toUpperCase();
      if (used.has(canonical)) throw new Error(`网络 ${net} 已属于另一条线宽规则`);
      used.add(canonical);
      return net.trim();
    });
    return { name: name.trim(), nets: validatedNets, minMil, defaultMil };
  });
}

export function createEdaWorkflowPlugin(): PluginDefinition {
  return definePlugin({
    id: "eda-workflow",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [Eprj3EngineServiceKey, EdaVerifyServiceKey],
    optionalRequires: [EdaManufactureServiceKey, ToolRegistryKey, CommandRegistryKey, AgentInstructionRegistryKey],
    provides: [EdaWorkflowServiceKey],

    activate(ctx) {
      const eprj3 = ctx.get(Eprj3EngineServiceKey);
      const verify = ctx.get(EdaVerifyServiceKey);
      const manufacture = ctx.getOptional(EdaManufactureServiceKey);
      const workflow = createEdaWorkflowService({ eprj3, verify, manufacture });
      ctx.provide(EdaWorkflowServiceKey, workflow);

      const disposers: (() => void)[] = [];

      // 硬件工作流提示词经宿主 AgentInstructionRegistry 动态注入（Plan/Build 均适用）
      const instructions = ctx.getOptional(AgentInstructionRegistryKey);
      if (instructions) {
        disposers.push(
          instructions.register({
            id: "eda-workflow",
            contribute() {
              return [EDA_WORKFLOW_INSTRUCTION];
            }
          })
        );
      }

      const tools = ctx.getOptional(ToolRegistryKey);
      if (tools) {
        disposers.push(
          tools.register({
            name: "eda_workflow_stage",
            description: "查看当前设计阶段需要的工程判断、输入和下一步工具。",
            metadata: { readOnly: true },
            parameters: {
              type: "object",
              properties: { stage: { type: "string", enum: Object.keys(DESIGN_STAGES) } },
              required: ["stage"], additionalProperties: false
            },
            async execute(args) {
              const stage = args["stage"];
              if (typeof stage !== "string" || !Object.hasOwn(DESIGN_STAGES, stage)) throw new Error("未知设计阶段");
              return DESIGN_STAGES[stage as keyof typeof DESIGN_STAGES];
            }
          }),
          tools.register({
            name: "eda_research",
            description: "联网检索原厂网页与手册（有 DEEPSEEK_API_KEY 时优先 DeepSeek 官方 Search API，Bing/DuckDuckGo 兜底），或按关键词阅读指定来源（DeepSeek Fetch 优先，直连原厂 PDF 由内置引擎解析，Jina Reader 兜底）。已在工作区内的 PDF 用 read_document。query 支持自由文本需求描述（如“同步升降压控制器 3-12V 输入 5V 2A”），无需事先提供型号或网址。",
            metadata: { readOnly: true },
            parameters: {
              type: "object",
              properties: {
                query: { type: "string", description: "型号或自由文本器件需求描述，可用 site: 限定厂商" },
                sourceUrl: { type: "string", description: "原厂产品页或手册 HTTPS 地址（与 query 二选一）" },
                terms: { type: "array", items: { type: "string" }, description: "阅读时最多四个英文关键词或短语" }
              },
              additionalProperties: false
            },
            async execute(args, signal = ctx.signal) {
              const query = typeof args["query"] === "string" ? args["query"].trim() : "";
              const url = typeof args["sourceUrl"] === "string" ? args["sourceUrl"].trim() : "";
              if (Boolean(query) === Boolean(url)) throw new Error("query 与 sourceUrl 必须恰好提供一个：query 用于联网检索，sourceUrl 用于阅读指定资料");
              if (query.length > 400) throw new Error("query 超过 400 字符，请精简为核心型号或需求描述");
              const terms = Array.isArray(args["terms"])
                ? args["terms"].filter((term): term is string => typeof term === "string" && term.trim().length > 0)
                  .slice(0, 4).map((term) => term.trim())
                : [];
              try {
                if (query) return JSON.stringify(await searchEdaSources(query, signal));
                return JSON.stringify(await readEdaSource(url, terms, signal));
              } catch (err: unknown) {
                const cause = err instanceof Error
                  ? (err.cause instanceof Error ? err.cause.message : err.message)
                  : String(err);
                return JSON.stringify({
                  degraded: true,
                  networkUnavailable: true,
                  cause,
                  results: [],
                  excerpts: [],
                  guidance: "未取得可读的联网资料。已有本地 PDF 时用 read_document；否则用 eda_lib_search 核验真实料号，并以 eda_skill_guide 与本地 docs 核对参数。"
                });
              }
            }
          }),
          ...(manufacture ? [tools.register({
            name: "eda_route_design",
            description: "在已有单 PCB 工程设置关键网络线宽、执行规则驱动布线并回读最窄线宽与客户端 PCB DRC。保留已有走线，需重新布线时通过现有 PCB 工具定位受影响区域。",
            parameters: {
              type: "object",
              properties: {
                projectDir: { type: "string" },
                clearanceMil: { type: "number", description: "可选的异网络铜线间距（mil），由目标工艺约束确定" },
                trackRules: {
                  type: "array",
                  items: { type: "object", properties: {
                    name: { type: "string" }, nets: { type: "array", items: { type: "string" } },
                    minMil: { type: "number" }, defaultMil: { type: "number" }
                  }, required: ["name", "nets", "minMil", "defaultMil"], additionalProperties: false }
                }
              },
              required: ["projectDir", "trackRules"], additionalProperties: false
            },
            async execute(args) {
              const projectDir = args["projectDir"];
              if (typeof projectDir !== "string" || !projectDir.trim()) throw new Error("projectDir 必须是非空字符串");
              const trackRules = parseTrackRules(args["trackRules"]);
              const clearanceMil = args["clearanceMil"];
              if (clearanceMil !== undefined && (typeof clearanceMil !== "number" || !Number.isFinite(clearanceMil) || clearanceMil <= 0)) {
                throw new Error("clearanceMil 必须大于零");
              }
              return JSON.stringify(await routeAndReviewDesign(eprj3, manufacture, projectDir.trim(), trackRules, clearanceMil));
            }
          })] : []),
          tools.register({
            name: "eda_delivery_report",
            description:
              "汇总离线六级校验结果、可选客户端 DRC 与画布截图，生成包含「本地已证明 / 客户端已复核 / 必须客户端人工复核 / 已知限制」的透明硬件交付报告（只读）。若本会话刚通过 eda_project_build 构建过该工程，请省略 designSpec 自动复用缓存。",
            parameters: {
              type: "object",
              properties: {
                projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
                designSpec: { type: "object", description: "可选：仅在未通过本会话 eda_project_build 构建时提供，否则请省略以自动复用缓存" },
                runClientChecks: { type: "boolean", description: "是否同时运行客户端原理图与 PCB DRC（需客户端就绪）" },
                requireManufacturingArtifacts: { type: "boolean", description: "要求当前版本的原生 Gerber、BOM 和 CPL 都能回读校验" },
                screenshotOutDir: { type: "string", description: "可选：同时导出原理图/PCB PNG 截图的目录" }
              },
              required: ["projectDir"],
              additionalProperties: false
            },
            execute: async (args) => {
              const projectDir = args["projectDir"];
              if (typeof projectDir !== "string" || projectDir.trim() === "") {
                throw new Error("projectDir 必须是非空字符串");
              }
              const trimmedDir = projectDir.trim();
              const effectiveSpec =
                args["designSpec"] !== undefined
                  ? args["designSpec"]
                  : eprj3.getCachedDesignSpec?.(trimmedDir);
              const report = await workflow.generateDeliveryReport(trimmedDir, {
                ...(effectiveSpec !== undefined ? { designSpec: effectiveSpec } : {}),
                ...(args["runClientChecks"] === true ? { runClientChecks: true } : {}),
                ...(args["requireManufacturingArtifacts"] === true ? { requireManufacturingArtifacts: true } : {}),
                ...(typeof args["screenshotOutDir"] === "string" && args["screenshotOutDir"].trim() !== ""
                  ? { screenshotOutDir: args["screenshotOutDir"].trim() }
                  : {})
              });
              return report.markdown;
            }
          }),

          tools.register({
            name: "eda_design_rules",
            description:
              "按需查询 LinEDA 内置硬件工程规范清单（原理图可读性、Buck/Boost/LDO 电源类、MCU/USB/I2C/SPI/晶振信号类、以及布线与铺铜规则管理器直连/发散选型准则，只读）。",
            parameters: {
              type: "object",
              properties: {
                domain: {
                  type: "string",
                  enum: ["all", "schematic", "power", "signal", "pour_and_rules"],
                  description: "查询领域（默认 all）"
                }
              },
              additionalProperties: false
            },
            execute: async (args) => {
              const raw = args["domain"];
              const domain: EdaDesignRuleDomain =
                raw === "schematic" || raw === "power" || raw === "signal" || raw === "pour_and_rules"
                  ? raw
                  : "all";
              return formatDesignRules(domain);
            }
          })
        );
      }

      const commands = ctx.getOptional(CommandRegistryKey);
      if (commands) {
        disposers.push(
          commands.register({
            name: "/eda-new",
            description: "启动新硬件设计，从资料与选型开始推进到 PCB 实测",
            usage: "/eda-new <需求描述>",
            execute: (cmdCtx) => {
              const brief = cmdCtx.rawArgs.trim() || "请先询问我的目标电路功能、电源规格、接口、板框尺寸与工艺要求。";
              return {
                action: "prompt",
                prompt: `用户新板卡需求：${brief}\n请使用 eda_workflow_stage 从 research 开始，按资料和工具实际结果推进至交付。`
              };
            }
          }),

          commands.register({
            name: "/eda-verify",
            description: "对指定 .eprj3 工程目录执行全量五级离线校验并打印分级摘要",
            usage: "/eda-verify <projectDir>",
            execute: async (cmdCtx) => {
              const projectDir = cmdCtx.args[0]?.trim();
              if (!projectDir) {
                cmdCtx.io.warn("用法: /eda-verify <projectDir>");
                return;
              }
              const report = await verify.verifyProject(projectDir);
              if (report.ok) {
                cmdCtx.io.info(
                  `[EDA Verify] PASS — ${report.projectName}: 0 errors, ${report.warningCount} warnings`
                );
              } else {
                cmdCtx.io.warn(
                  `[EDA Verify] FAIL — ${report.projectName}: ${report.errorCount} errors, ${report.warningCount} warnings`
                );
                for (const f of report.findings.slice(0, 12)) {
                  cmdCtx.io.raw(`  [${f.severity.toUpperCase()}][${f.code}] ${f.message} | 建议: ${f.fixHint}`);
                }
              }
            }
          }),

          commands.register({
            name: "/eda-review",
            description: "以独立只读硬件评审员角色对指定 .eprj3 工程执行深度规则与视觉评审",
            usage: "/eda-review <projectDir>",
            execute: (cmdCtx) => {
              const projectDir = cmdCtx.args[0]?.trim() || ".";
              return {
                action: "prompt",
                prompt: workflow.buildRolePrompt(
                  "hardware-reviewer",
                  `请评审工程目录 '${projectDir}'：运行 eda_verify_all 与 eda_geometry_query，如有条件调用 eda_render_screenshot 进行带坐标锚点的视觉审图，输出独立评审结论。`
                )
              };
            }
          }),

          commands.register({
            name: "/eda-deliver",
            description: "生成指定 .eprj3 工程的透明交付报告（区分本地已证明与客户端必须复核项）",
            usage: "/eda-deliver <projectDir> [--client]",
            execute: async (cmdCtx) => {
              const projectDir = cmdCtx.args.find((a) => !a.startsWith("--"));
              if (!projectDir) {
                cmdCtx.io.warn("用法: /eda-deliver <projectDir> [--client]");
                return;
              }
              const runClientChecks = cmdCtx.args.includes("--client");
              const report = await workflow.generateDeliveryReport(projectDir, { runClientChecks });
              cmdCtx.io.raw(report.markdown);
            }
          })
        );
      }

      ctx.onDispose(() => {
        for (const dispose of disposers) {
          dispose();
        }
      });
    }
  });
}

/** 公开子路径入口默认导出：独立 LinCode 宿主经 `packageName` + `subpath` 装配。 */
export default createEdaWorkflowPlugin();
