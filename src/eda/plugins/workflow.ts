/**
 * LinEDA - 多角色硬件子代理工作流与交付报告插件 (eda-workflow)
 *
 * 提供 `EdaWorkflowServiceKey`，注册：
 * - 工具：`eda_delivery_report`（生成含双栏透明边界的 Markdown + JSON 交付报告）
 * - 斜杠命令：`/eda-new`、`/eda-verify`、`/eda-review`、`/eda-deliver`
 */

import { mkdir, writeFile } from "node:fs/promises";
import { resolveSafeWritePath } from "lincode/workspace";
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
import { EdaResearchError, readEdaSource, searchEdaSources } from "../workflow/research.ts";
import { withEdaOutcome } from "../shared/outcome.ts";

const NEW_PROJECT_INSTRUCTION =
  "用户要求新建、从零设计，或提出板卡设计需求但未指定修改已有工程时，调用 eda_project_build 省略 projectDir，工具会在 output/<工程名> 新建，同名自动加编号。后续使用构建返回的 projectDir。无需扫描、复用已有工程或再次确认是否新建。";

const DESIGN_STAGES = {
  research: `${NEW_PROJECT_INSTRUCTION}用 eda_research 联网查原厂资料，用 eda_lib_search 和 eda_lib_resolve 核对料号、引脚和封装，独立查询可批量执行。批量需要逐脚核对时对 eda_lib_resolve 设置 includeGeometry=true（默认仅返回数量摘要）；单颗只需脚表时用 eda_lib_pins。记录影响选型的工况、原始 URL 和章节；对每项关键规格标注“用户明确”“暂定假设”或“资料已核实”，假设须列明依据与待确认项。资料有冲突时记录待复核项，勿用通用系列名掩盖不同电压后缀。若设计涉及电池充电，核对电芯电压、电流、输入预算及原厂资料中的温控和 PROG 参数。只在缺少会改变安全性或可行性的关键规格时，用 question 工具一次性汇总询问。完成所需检索后整理 DesignSpec，再转入预检阶段。`,
  schematic: "根据已核实的选型证据给出逐脚网表、外围取值与功能分组；用户明确给出的数值规格不可擅自改动，器件/公式与之不符时先报告并询问。调用预检前逐项检查每个网络成员均为 REF.PIN、每个引脚只属于一个网络、未连接脚明确列入 ncPins，且网络间没有误短；不得把网络名当作引脚，也不得在修正时重写已核实的无关网络。把关键证据写入 DesignSpec.evidence（位号、网址、章节、适用工况）。用 sch.autoPlaceGroups 表达顺序并启用 sch.autoWire，只有必要位置才提供 10 mil 坐标。先用 eda_design_plan 预检；每次按结构化错误只修正明确指出的字段并复检。格式修正后新暴露的电气错误，只要错误定位到具体网络/字段且有证据支持，就继续做最小修正；相同错误反复出现、无进展或原因不明时停止并报告。预检未通过时禁止构建；通过后再以 mode='client' 构建实机工程。",
  pcb: "插接器先用 pcb.edgeAccess 约束插口朝向和板边距离，并锁定落点；预检返回约束错误时先核对工具定义中的插口面/坐标语义，不得盲猜坐标。关键去耦用 pcb.autoPlace.proximity 的 pin/nearPin 约束焊盘距离。优先调用 eda_route_design 设置网络类规则并执行一次保留现有铜线的布线。路由失败后先查错误、几何和飞线，只有找到明确根因才允许做一次局部修正并重试；相同结果、无进展或原因不明时停止，不得清空整板走线、切换多个引擎或依据飞线端点猜坐标继续试。clearExisting=true 会删除已有走线/过孔，仅在用户明确要求整板重布且确认可丢弃铜线时使用。铺铜创建成功不等于网络已连通，必须由飞线/连通性与 DRC 结果证明。",
  review: "逐脚校验并复核同一版原理图与 PCB 的客户端 DRC、DFM、丝印及机械可达性。出现 Import Changes 时查看差异，再用 CLI 同步、保存和回读后复跑，不因本地网表通过就忽略。交付时用 eda_export_mfg 导出当前工程，省略 outDir 按工程归档。用 eda_delivery_report 设置 saveReport=true 保存交付报告，requireManufacturingArtifacts=true 核验产物，投产仍需人工检查与实测。"
} as const;

/**
 * 硬件设计工作流系统指令（原 agent-loop 内嵌 EDA 提示词迁至此处）。
 * 经宿主动态上下文接口按轮注入；旧入口的 agent-loop 不消费该接口，不会重复注入。
 */
const EDA_WORKFLOW_INSTRUCTION = [
  NEW_PROJECT_INSTRUCTION,
  "用户指定修改已有工程时，只检查目标工程并优先增量修改。未经用户明确授权不得覆盖或整板重建已有工程。只有关键安全规格或设计范围仍无法确定时，才用 question 工具一次性询问。",
  "围绕用户需求直接推进。已有任务计划时沿用并更新；若 update_plan 工具可用，且这是多阶段的新设计，则建立 research、plan、build、verify 里程碑并随完成情况更新状态。用 eda_research 查原厂资料，批量使用 eda_lib_search 和 eda_lib_resolve 核对器件；批量逐脚核对时在 resolve 中设置 includeGeometry=true，默认仅有数量摘要。再依次预检、构建、布线和校验。需要阶段指导时查 eda_workflow_stage。区分用户明确的规格、暂定假设和资料核实结果；用户明确的数值和选择必须原样落实。仅当关键安全或可行性规格缺失且会改变方案时一次性询问；资料足以支持一个方案时直接实施。",
  "构造 DesignSpec 后、调用 eda_design_plan 前，先自检网表：所有成员必须是 REF.PIN；每个引脚只能属于一个网络，未连接脚必须列入 ncPins；检查任何跨网重复引脚或电气短接。预检返回格式/电气错误时只修正指明字段，禁止为了让检查通过而改网名、任意并网或重写已核实的网表。",
  "先运行 eda_design_plan。失败时按结构化错误逐项修正明确指出的字段并复检；格式问题修正后新出现的可定位电气错误不是停止条件，应根据具体网络和字段继续修正。只有同一错误反复出现、无进展、缺少证据或原因不明时才停止并报告阻塞。预检失败时绝不调用 eda_project_build；警告只按其明确的机械/电气条件处理，不得因警告盲猜坐标。",
  "仅在需要定位问题且紧凑错误信息不足时，才对 eda_design_plan 或 eda_project_build 设置 includeGeometry=true；默认不要请求或复述全量坐标。",
  "预检成功后，将返回的 planId 交给 eda_project_build，省略 design。仅在用户指定目标目录或要求重建已有工程时传 projectDir。设计有改动时先重新预检并使用新的 planId。",
  "PCB 先用 eda_route_design 进行一次保留现有铜线的规则布线。失败时先读取返回的错误和当前几何/飞线；只有证据指向具体根因时才做一次局部修正后重试。没有进展、再次失败或无法看清截图时停止；不要重复整板自动布线、切换多个引擎、手工猜测飞线坐标或设置 clearExisting=true。铺铜成功不证明 GND 已连通，须由连通性/飞线和 DRC 证据确认。",
  "对每个新证据支持且可局部修正的问题继续推进；同一错误重复出现或连续修正没有进展时停止，避免猜测和死循环。事务返回 saved=false、回滚未确认或部分提交等不确定状态时，先只读回读确认实际工程状态，不得直接重复写入。",
  "不要向用户逐段输出内部推演或重复候选方案；简要报告假设、决定、证据、剩余不确定性和下一步。"
].join("") +
  "原理图和 PCB 的绘制及工程修改只能通过嘉立创EDA专业版 CLI 工具执行。CLI 断连或保存失败时报告具体错误，停止生成工程并等待恢复。" +
  "修改已有工程时沿用原 projectDir，由 CLI 打开并保存同一个项目。器件改动用 eda_sch_replace_component，PCB 局部改动用 eda_pcb_transaction，其他原生操作可用 eda_cli_invoke。只有新建或用户要求整板重建时才调用 eda_project_build。" +
  "按工具返回里的 ok、saved 和磁盘回读结果判断写入是否成功。布线 persistence=pending 时先用 verifyOnly=true 回读，确认已提交但只部分落盘后用 resumePending=true 从磁盘增量补线。飞线结果 hasMore=true 时，网络列表仅覆盖当前返回的飞线。" +
  "按实际工具反馈修正设计，并区分公式估算、软件校验和实测结果。";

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

      const saveDeliveryReport = async (projectDir: string, markdown: string, outDir?: string) => {
        const dir = await eprj3.resolveReportOutputDir?.(projectDir, outDir);
        if (!dir) throw new Error("当前工程服务不支持交付报告落盘");
        await mkdir(dir, { recursive: true });
        const path = await resolveSafeWritePath(dir, "delivery.md");
        await writeFile(path, markdown, "utf8");
        return path;
      };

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
              const nextTool = stage === "research" ? "eda_research" :
                stage === "schematic" ? "eda_design_plan" :
                  stage === "pcb" ? "eda_route_design" : "eda_delivery_report";
              const nextStage = stage === "research" ? "schematic" :
                stage === "schematic" ? "pcb" : stage === "pcb" ? "review" : null;
              const nextWhen = stage === "research" ? "原厂证据和器件几何足以填写 DesignSpec，影响安全或可行性的规格已确认，其余假设已记录" :
                stage === "schematic" ? "eda_design_plan 通过且构建已保存、回读" :
                  stage === "pcb" ? "路由与连通性结果已取得，待客户端 DRC 和交付复核" : "交付证据已汇总";
              return JSON.stringify({
                stage,
                guidance: DESIGN_STAGES[stage as keyof typeof DESIGN_STAGES],
                nextTool,
                nextStage,
                nextWhen
              });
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
                if (query) {
                  const results = await searchEdaSources(query, signal);
                  return JSON.stringify(withEdaOutcome({ results }, {
                    status: results.length ? "succeeded" : "not_found",
                    summary: results.length
                      ? `检索到 ${results.length} 条允许域原厂资料。`
                      : "联网检索完成，但未找到允许域内的原厂资料。",
                    nextStep: results.length
                      ? "选择匹配实际型号与规格的原厂来源，再按需读取相关章节。"
                      : "改用完整型号或厂商关键词重试一次；仍无结果时通过官方器件库和本地手册核对，不要猜测参数。",
                    ...(!results.length ? { code: "no-results" } : {})
                  }));
                }
                const document = await readEdaSource(url, terms, signal);
                return JSON.stringify(withEdaOutcome(document, {
                  status: "succeeded",
                  summary: `已读取 ${document.excerpts.length} 段原厂资料。`,
                  nextStep: document.missingTerms?.length
                    ? `正文未命中 ${document.missingTerms.join(", ")}；读取相关章节或换用更精确的官方资料链接。`
                    : "仅将原厂正文支持的参数用于选型，并在 DesignSpec.evidence 记录网址与章节。"
                }));
              } catch (err: unknown) {
                const cause = err instanceof Error
                  ? (err.cause instanceof Error ? err.cause.message : err.message)
                  : String(err);
                const code = err instanceof EdaResearchError ? err.code : "network-unavailable";
                const nextStep = code === "url-rejected"
                  ? "改用器件原厂或嘉立创官网允许域内的 HTTPS 页面；不要尝试绕过网址白名单。"
                  : code === "body-not-found"
                    ? "页面已访问但没有可读正文；换用原厂 HTML/PDF 页面或工作区已有 PDF，并用 read_document 读取。"
                    : "联网入口不可用；停止重复联网请求，改用工作区已有 PDF、官方器件库和缓存继续，并标记缺失证据。";
                return JSON.stringify(withEdaOutcome({
                  degraded: true,
                  networkUnavailable: code === "network-unavailable",
                  failureKind: code,
                  cause,
                  results: [],
                  excerpts: []
                }, {
                  status: "failed",
                  summary: cause,
                  nextStep,
                  code
                }));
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
            async execute(args, signal) {
              const projectDir = args["projectDir"];
              if (typeof projectDir !== "string" || !projectDir.trim()) throw new Error("projectDir 必须是非空字符串");
              const trackRules = parseTrackRules(args["trackRules"]);
              const clearanceMil = args["clearanceMil"];
              if (clearanceMil !== undefined && (typeof clearanceMil !== "number" || !Number.isFinite(clearanceMil) || clearanceMil <= 0)) {
                throw new Error("clearanceMil 必须大于零");
              }
              const result = await routeAndReviewDesign(
                eprj3, manufacture, projectDir.trim(), trackRules, clearanceMil, signal
              );
              const summary = "message" in result && typeof result.message === "string"
                ? result.message
                : result.ok ? "规则布线与后续复核完成。" : "规则布线或复核未通过。";
              const nextStep = "next" in result && typeof result.next === "string"
                ? result.next
                : result.ok
                  ? "继续执行客户端 DRC、铺铜复核和截图检查。"
                  : "查看返回的 stage、unknown、rules 或 route 详情，修复明确指出的问题后再决定是否重试。";
              return JSON.stringify(withEdaOutcome({ ...result }, {
                status: result.ok ? "succeeded" : "failed",
                summary,
                nextStep
              }));
            }
          })] : []),
          tools.register({
            name: "eda_delivery_report",
            description:
              "汇总离线六级校验结果、可选客户端 DRC 与画布截图，生成硬件交付报告。默认返回报告内容，saveReport=true 时同时归档。若本会话刚构建过该工程，请省略 designSpec 自动复用缓存。",
            parameters: {
              type: "object",
              properties: {
                projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
                designSpec: { type: "object", description: "可选：仅在未通过本会话 eda_project_build 构建时提供，否则请省略以自动复用缓存" },
                runClientChecks: { type: "boolean", description: "同时运行客户端原理图/PCB DRC 和 DFM；DFM 不可用时列为待复核" },
                requireManufacturingArtifacts: { type: "boolean", description: "要求当前版本的原生 Gerber、BOM 和 CPL 都能回读校验" },
                includeScreenshots: { type: "boolean", description: "同时导出原理图和 PCB 截图，默认分别归档" },
                screenshotOutDir: { type: "string", description: "可选：同时导出截图并集中写入指定目录" },
                saveReport: { type: "boolean", description: "将 Markdown 报告保存到 output/<工程名>/reports/delivery.md" },
                reportOutDir: { type: "string", description: "可选：保存 Markdown 报告到指定的工作区内目录" }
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
                includeScreenshots: args["includeScreenshots"] === true,
                ...(typeof args["screenshotOutDir"] === "string" && args["screenshotOutDir"].trim() !== ""
                  ? { screenshotOutDir: args["screenshotOutDir"].trim() }
                  : {})
              });
              const outDir = typeof args["reportOutDir"] === "string" ? args["reportOutDir"].trim() : undefined;
              if (args["saveReport"] === true || outDir) {
                const path = await saveDeliveryReport(report.projectDir, report.markdown, outDir || undefined);
                return `${report.markdown}\n\n报告文件 \`${path}\``;
              }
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
              const brief = cmdCtx.rawArgs.trim() || "请先询问我要设计的电路功能。";
              return {
                action: "prompt",
                prompt: `用户新板卡需求：${brief}\n${NEW_PROJECT_INSTRUCTION}使用联网研究、官方器件库和 EDA 工具推进至交付。只有关键安全规格或设计范围仍无法确定时，才用 question 工具一次性询问。`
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
            usage: "/eda-deliver <projectDir> [--client] [--save]",
            execute: async (cmdCtx) => {
              const projectDir = cmdCtx.args.find((a) => !a.startsWith("--"));
              if (!projectDir) {
                cmdCtx.io.warn("用法: /eda-deliver <projectDir> [--client] [--save]");
                return;
              }
              const runClientChecks = cmdCtx.args.includes("--client");
              const report = await workflow.generateDeliveryReport(projectDir, { runClientChecks });
              cmdCtx.io.raw(report.markdown);
              if (cmdCtx.args.includes("--save")) {
                cmdCtx.io.raw(await saveDeliveryReport(report.projectDir, report.markdown));
              }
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
