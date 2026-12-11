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
  SubagentServiceKey,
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
import { createDecisionLedger, type DecisionSource } from "../workflow/decision-ledger.ts";
import { trackRepeatedSignature } from "../shared/convergence.ts";
import { withEdaOutcome } from "../shared/outcome.ts";

const NEW_PROJECT_INSTRUCTION =
  "用户要求新建、从零设计，或提出板卡设计需求但未指定修改已有工程时，调用 eda_project_build 省略 projectDir，工具会在 output/<工程名> 新建，同名自动加编号。后续使用构建返回的 projectDir。无需扫描、复用已有工程或再次确认是否新建。";

const DESIGN_STAGES = {
  research: `${NEW_PROJECT_INSTRUCTION}用 eda_research 联网查原厂资料，用 eda_lib_search 和 eda_lib_resolve 核对料号、引脚和封装，独立查询可批量执行。批量需要逐脚核对时对 eda_lib_resolve 设置 includeGeometry=true（默认仅返回数量摘要）；单颗只需脚表时用 eda_lib_pins。记录影响选型的工况、原始 URL 和章节；对每项关键规格标注“用户明确”“暂定假设”或“资料已核实”，假设须列明依据与待确认项。资料有冲突时记录待复核项，勿用通用系列名掩盖不同电压后缀。若设计涉及电池充电，核对电芯电压、电流、输入预算及原厂资料中的温控和 PROG 参数。只在缺少会改变安全性或可行性的关键规格时，用 question 工具一次性汇总询问。完成所需检索后整理 DesignSpec，再转入预检阶段。未指定项按 eda_design_rules(domain='defaults') 取值；调研结束时用 eda_decision_log(action='record') 记录选型、封装、电源方案与工艺约束，再进入预检。检索常用阻容/连接器时设 preferBasic=true 优先立创基础库（免贴片换料费、常备现货）；关键字检索可能按子串误匹配（如“TYPE-C 16PIN”命中无关料号），返回项只是候选，必须核对型号/封装/引脚与需求一致后才可采用，优先用完整原厂料号精确检索。不得凭记忆猜测立创 C 编号；按 C 编号查询后，必须核对返回的容值/阻值/封装/器件类型与需求一致，不一致即视为未命中。eda_research 单次返回 not_found 或 failed 只说明该次查询没有结果，不代表网络不可用，也不禁止后续检索。通用拓扑（如 555 振荡、线性充电）直接采用所选器件手册中的典型应用电路；手册不可得时只选一个方案，记为 assumption 并继续推进，不要在多个拓扑之间反复比较。`,
  schematic: "根据已核实的选型证据给出逐脚网表、外围取值与功能分组；用户明确给出的数值规格不可擅自改动，器件/公式与之不符时先报告并询问。Q/D/J 等分立器件的引脚编号一律以 eda_lib_pins/eda_lib_resolve 返回为准，禁止按惯例假设 1=阳极或 2=C；预检报错中括号内的引脚名是权威数据，与假设冲突时先修正假设再复检。调用预检前逐项检查每个网络成员均为 REF.PIN、每个引脚只属于一个网络、未连接脚按引脚编号明确列入 ncPins（如 ncPins: ['6']，不能用引脚名，禁止造共享 'NC' 网络模拟悬空），且网络间没有误短；不得把网络名当作引脚，也不得在修正时重写已核实的无关网络。把关键证据写入 DesignSpec.evidence（位号、网址、章节、适用工况）。用 sch.autoPlaceGroups 表达顺序并启用 sch.autoWire，只有必要位置才提供 10 mil 坐标。先用 eda_design_plan 预检；每次按结构化错误只修正明确指出的字段并复检。格式修正后新暴露的电气错误，只要错误定位到具体网络/字段且有证据支持，就继续做最小修正；相同错误反复出现、无进展或原因不明时停止并报告。预检未通过时禁止构建；通过后再以 mode='client' 构建实机工程。",
  pcb: "先用 eda_decision_log(action='list') 读取已冻结的工艺与线宽决策，trackRules/clearanceMil 直接取自其中。插接器先用 pcb.edgeAccess 约束插口朝向和板边距离，并锁定落点；预检返回约束错误时先核对工具定义中的插口面/坐标语义，不得盲猜坐标。关键去耦用 pcb.autoPlace.proximity 的 pin/nearPin 约束焊盘距离。优先调用 eda_route_design 设置网络类规则并执行一次保留现有铜线的布线。路由失败后先查错误、几何和飞线，只有找到明确根因才允许做一次局部修正并重试；相同结果、无进展或原因不明时停止，不得清空整板走线、切换多个引擎或依据飞线端点猜坐标继续试。clearExisting=true 会删除已有走线/过孔，仅在用户明确要求整板重布且确认可丢弃铜线时使用。铺铜创建成功不等于网络已连通，必须由飞线/连通性与 DRC 结果证明。",
  review: "逐脚校验并复核同一版原理图与 PCB 的客户端 DRC、DFM、丝印及机械可达性。出现 Import Changes 时查看差异，再用 CLI 同步、保存和回读后复跑，不因本地网表通过就忽略。交付时用 eda_export_mfg 导出当前工程，省略 outDir 按工程归档。用 eda_delivery_report 设置 saveReport=true 保存交付报告，requireManufacturingArtifacts=true 核验产物，投产仍需人工检查与实测。"
} as const;

type EdaDecisionProfile = "general" | "deepseek-v4-pro";

interface EdaWorkflowConfig {
  readonly decisionProfile: EdaDecisionProfile;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readWorkflowConfig(raw: unknown): EdaWorkflowConfig {
  if (raw === undefined) return { decisionProfile: "general" };
  if (!isRecord(raw)) throw new Error("eda-workflow 配置必须是对象");
  const decisionProfile = raw["decisionProfile"] ?? "general";
  if (decisionProfile !== "general" && decisionProfile !== "deepseek-v4-pro") {
    throw new Error("eda-workflow.decisionProfile 必须是 general 或 deepseek-v4-pro");
  }
  return { decisionProfile };
}

/**
 * 硬件设计工作流系统指令（原 agent-loop 内嵌 EDA 提示词迁至此处）。
 * 经宿主动态上下文接口按轮注入；旧入口的 agent-loop 不消费该接口，不会重复注入。
 */
const EDA_WORKFLOW_INSTRUCTION = [
  "【按需查阅】开始或切换阶段时只查 eda_workflow_stage(stage)；默认值查 eda_design_rules(domain='defaults')，具体规则只查 schematic、power、signal 或 pour_and_rules 中相关项。嘉立创工具步骤不确定时查 eda_skill_guide；不要一次读取全部手册。",
  "【决策】未指定值采用单一默认值并用 eda_decision_log 记录。每项决策最多做两次定向查证，随后选择满足硬约束的可行方案、记录依据并推进；仅新增相反证据、用户要求或安全/可行性阻断时才 reopen。每轮只做一个下一步并立即调用工具；多阶段任务用 update_plan 记录里程碑。",
  NEW_PROJECT_INSTRUCTION,
  "修改已有工程时只操作目标工程并优先增量修改；未经用户明确授权不得覆盖或整板重建。原理图/PCB 修改只能经嘉立创EDA CLI；按工具 outcome 与回读确认成功。预检未通过禁止构建；工具返回 convergence-stop 时停止并报告。",
  "不得猜测立创料号、引脚或坐标：原理图坐标单位为 10 mil，PCB 为 mil。未经用户明确要求且确认可丢弃铜线，不得清空已有走线。只有会改变安全性、可行性或成本量级的关键缺项才用 question 工具一次汇总询问。",
  "不要向用户逐段输出内部推演；报告决定、依据、假设、剩余不确定性，并区分离线校验与客户端复核。"
].join("\n");

const DEEPSEEK_V4_PRO_DECISION_INSTRUCTION =
  "【DeepSeek V4 Pro 执行补充】不要反复推翻已选方案或在内部继续扩展候选；每个决策最多两次有目标的工具查证，随后选定满足约束的一项，用 eda_decision_log 冻结并进入下一阶段。只有新证据、用户变更或安全/可行性阻断才重新打开决策。遗忘规则时只取当前阶段或当前工具所需章节，不要重读整套手册。";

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

const REVIEW_TOOLS = [
  "eda_project_inspect", "eda_geometry_query", "eda_verify_all", "eda_verify_erc",
  "eda_verify_netlist", "eda_verify_drc", "eda_client_drc", "eda_client_netlist",
  "eda_pcb_ratlines", "eda_render_screenshot", "eda_design_rules"
] as const;

export function createEdaWorkflowPlugin(): PluginDefinition {
  return definePlugin({
    id: "eda-workflow",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [Eprj3EngineServiceKey, EdaVerifyServiceKey],
    optionalRequires: [EdaManufactureServiceKey, ToolRegistryKey, CommandRegistryKey, AgentInstructionRegistryKey, SubagentServiceKey],
    provides: [EdaWorkflowServiceKey],
    validateConfig: readWorkflowConfig,

    activate(ctx, config) {
      const eprj3 = ctx.get(Eprj3EngineServiceKey);
      const verify = ctx.get(EdaVerifyServiceKey);
      const manufacture = ctx.getOptional(EdaManufactureServiceKey);
      const workflow = createEdaWorkflowService({ eprj3, verify, manufacture });
      ctx.provide(EdaWorkflowServiceKey, workflow);
      const ledger = createDecisionLedger();
      const routeFailures = new Map<string, string[]>();
      const reviewCalls = new Map<string, number>();
      const subagents = ctx.getOptional(SubagentServiceKey);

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
              return [
                EDA_WORKFLOW_INSTRUCTION,
                ...(config.decisionProfile === "deepseek-v4-pro" ? [DEEPSEEK_V4_PRO_DECISION_INSTRUCTION] : []),
                ...(ledger.list().length ? [ledger.render(2000)] : [])
              ];
            }
          })
        );
      }

      const tools = ctx.getOptional(ToolRegistryKey);
      if (tools) {
        disposers.push(
          tools.register({
            name: "eda_workflow_stage",
            description: "按需读取一个设计阶段的判断准则、当前阶段输入和下一步工具；不要在开始时读取所有阶段。",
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
            name: "eda_independent_review",
            description: "启动隔离只读硬件评审子代理，最多执行评审修复复审两轮。",
            metadata: { readOnly: true },
            parameters: {
              type: "object",
              properties: {
                projectDir: { type: "string" },
                focus: { type: "string" }
              },
              required: ["projectDir"],
              additionalProperties: false
            },
            async execute(args, signal) {
              const projectDir = typeof args["projectDir"] === "string" ? args["projectDir"].trim() : "";
              if (!projectDir) throw new Error("projectDir 必须是非空字符串");
              const count = (reviewCalls.get(projectDir) ?? 0) + 1;
              if (count >= 3) {
                reviewCalls.set(projectDir, count);
                return JSON.stringify(withEdaOutcome(
                  { projectDir, reviewRound: count, stopped: true },
                  {
                    status: "failed",
                    summary: "独立评审已达到最多两轮复审上限。",
                    nextStep: "停止评审修复循环；报告剩余问题并等待用户决定。",
                    code: "convergence-stop"
                  }
                ));
              }
              if (!subagents) {
                return JSON.stringify(withEdaOutcome(
                  { projectDir, reviewRound: count },
                  {
                    status: "failed",
                    summary: "SubagentService 不可用。",
                    nextStep: "改用 /eda-review 获取主上下文评审。",
                    code: "subagent-unavailable"
                  }
                ));
              }
              reviewCalls.set(projectDir, count);
              const focus = typeof args["focus"] === "string" ? args["focus"].trim() : "";
              const task = `评审工程目录 '${projectDir}'${focus ? `，重点关注：${focus}` : ""}。\n只读运行允许的工具；禁止修改工程。\n最后必须固定输出：结论: PASS|FAIL；问题清单逐条为 [严重度][代码] 位置 — 最小修复；以及「仍须客户端人工复核」列表。`;
              const record = await subagents.spawn({
                task,
                role: "hardware-reviewer",
                mode: "isolated",
                systemPrompt: "你是独立只读硬件评审员。不得修改工程，只能使用只读工具，并区分本地离线结论与仍需嘉立创EDA客户端人工复核的项目。",
                allowedTools: [...REVIEW_TOOLS],
                budget: { maxSteps: 20, maxToolCalls: 30 }
              }, signal);
              const status = record.status === "completed" ? "succeeded" : "failed";
              return JSON.stringify(withEdaOutcome(
                { projectDir, reviewRound: count, reply: record.reply ?? "", steps: record.steps, toolCallsExecuted: record.toolCallsExecuted, subagentStatus: record.status },
                {
                  status,
                  summary: record.status === "completed" ? "独立评审完成。" : `独立评审未完成：${record.error ?? record.status}`,
                  nextStep: record.status === "completed" ? "按明确问题修复后最多复审一次。" : "检查子代理错误并改用 /eda-review。",
                  ...(record.status !== "completed" ? { code: record.status } : {})
                }
              ));
            }
          }),
          tools.register({
            name: "eda_decision_log",
            description: "记录、列出或修改已冻结的 EDA 设计决策；record 冲突时拒绝覆盖，reopen 需要足够理由。",
            metadata: { readOnly: true },
            parameters: {
              type: "object",
              properties: {
                action: { type: "string", enum: ["record", "list", "reopen"] },
                items: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      key: { type: "string" },
                      value: { type: "string" },
                      source: { type: "string", enum: ["user", "evidence", "default", "assumption"] },
                      note: { type: "string" }
                    },
                    required: ["key", "value", "source"],
                    additionalProperties: false
                  }
                },
                key: { type: "string" },
                value: { type: "string" },
                reason: { type: "string" }
              },
              required: ["action"],
              additionalProperties: false
            },
            async execute(args) {
              const action = args["action"];
              if (action === "record") {
                if (!Array.isArray(args["items"])) throw new Error("record 需要 items 数组");
                const items: Array<{ key: string; value: string; source: DecisionSource; note?: string }> = args["items"].map((raw: unknown) => {
                  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("决策项必须是对象");
                  const item = raw as Record<string, unknown>;
                  const key = item["key"];
                  const value = item["value"];
                  const source = item["source"];
                  const note = item["note"];
                  if (typeof key !== "string" || typeof value !== "string") throw new Error("决策项 key/value 必须是字符串");
                  if (source !== "user" && source !== "evidence" && source !== "default" && source !== "assumption") {
                    throw new Error("决策 source 无效");
                  }
                  if (note !== undefined && typeof note !== "string") throw new Error("决策 note 必须是字符串");
                  return { key, value, source, ...(note !== undefined ? { note } : {}) };
                });
                const result = ledger.record(items);
                return JSON.stringify(withEdaOutcome(
                  { ...result, decisions: ledger.list() },
                  {
                    status: result.rejected.length ? "partial" : "succeeded",
                    summary: `已记录 ${result.recorded.length} 项决策，拒绝 ${result.rejected.length} 项冲突。`,
                    nextStep: result.rejected.length
                      ? "被拒决策保持原值；确需修改用 reopen 并说明工具错误或用户要求。"
                      : "决策已冻结，后续阶段不得重新评估。",
                    ...(result.rejected.length ? { code: "partial" } : {})
                  }
                ));
              }
              if (action === "reopen") {
                if (typeof args["key"] !== "string" || typeof args["value"] !== "string" || typeof args["reason"] !== "string") {
                  throw new Error("reopen 需要 key、value 和 reason");
                }
                const entry = ledger.reopen(args["key"], args["value"], args["reason"]);
                return JSON.stringify(withEdaOutcome(
                  { entry, decisions: ledger.list() },
                  {
                    status: "succeeded",
                    summary: `已重新冻结决策 ${entry.key}。`,
                    nextStep: "后续阶段沿用修改后的决策，不再重新评估。"
                  }
                ));
              }
              if (action === "list") {
                return JSON.stringify(withEdaOutcome(
                  { decisions: ledger.list(), rendered: ledger.render(2000) },
                  {
                    status: "succeeded",
                    summary: `当前已冻结 ${ledger.list().length} 项决策。`,
                    nextStep: "后续阶段直接读取并沿用已冻结决策。"
                  }
                ));
              }
              throw new Error("eda_decision_log action 无效");
            }
          }),
          tools.register({
            name: "eda_research",
            description: "联网检索原厂网页与手册。用于查找具体器件的原厂或嘉立创资料。query 优先写\"型号 datasheet\"（例如 \"TP4056 datasheet\"）；通用电路拓扑、原理讲解类查询通常无原厂结果，不要用本工具检索。可按 URL 和关键词阅读指定来源（DeepSeek Fetch 优先，直连原厂 PDF 由内置引擎解析，Jina Reader 兜底）；已在工作区内的 PDF 用 read_document。",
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
                  const search = await searchEdaSources(query, signal);
                  const attempts = search.attempts.map(({ engine, outcome, status, allowedCount }) => ({
                    engine, outcome,
                    ...(status !== undefined ? { status } : {}),
                    ...(allowedCount !== undefined ? { allowedCount } : {})
                  }));
                  return JSON.stringify(withEdaOutcome({ results: search.results, attempts }, {
                    status: search.results.length ? "succeeded" : "not_found",
                    summary: search.results.length
                      ? `检索到 ${search.results.length} 条允许域原厂资料。`
                      : "联网检索完成，但未找到允许域内的原厂资料。",
                    nextStep: search.results.length
                      ? "选择匹配实际型号与规格的原厂来源，再按需读取相关章节。"
                      : "联网正常，但没有原厂/嘉立创允许域结果。若查询的是具体器件，用「型号 datasheet」重试一次（例如 \"TLC555 datasheet\"）；通用电路拓扑不在本工具检索范围，请采用器件手册的典型应用电路，或按决策协议选定一个方案并记为 assumption。",
                    ...(!search.results.length ? { code: "no-results" } : {})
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
                const researchNextStep = code === "network-unavailable"
                  ? "所有检索入口在本次调用中都无法连接。可换一个查询再试 1 次；仍失败时改用工作区 PDF 和官方器件库，并把缺失的证据标记出来。这不代表后续调用一定失败，不要据此断言\"网络不可用\"。"
                  : nextStep;
                return JSON.stringify(withEdaOutcome({
                  degraded: true,
                  networkUnavailable: code === "network-unavailable",
                  failureKind: code,
                  cause,
                  ...(err instanceof EdaResearchError && err.attempts
                    ? {
                        attempts: err.attempts.map(({ engine, outcome, status, allowedCount }) => ({
                          engine, outcome,
                          ...(status !== undefined ? { status } : {}),
                          ...(allowedCount !== undefined ? { allowedCount } : {})
                        }))
                      }
                    : {}),
                  results: [],
                  excerpts: []
                }, {
                  status: "failed",
                  summary: cause,
                    nextStep: researchNextStep,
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
              if (result.ok) {
                routeFailures.delete(projectDir.trim());
              } else {
                const route = "route" in result ? result.route : undefined;
                const unrouted = route && Array.isArray(route.unroutedNets)
                  ? [...route.unroutedNets].map((net) => String(net)).sort()
                  : [];
                const signature = `${result.stage}|${unrouted.join(",")}`;
                const history = routeFailures.get(projectDir.trim()) ?? [];
                const tracked = trackRepeatedSignature(history, signature, 2);
                routeFailures.set(projectDir.trim(), history);
                if (tracked.stop || tracked.attempt >= 3) {
                  return JSON.stringify(withEdaOutcome(
                    { ...result, convergence: { attempt: tracked.attempt, stop: true, reason: tracked.stop ? "相同布线失败签名连续出现" : "累计布线失败达到上限" } },
                    {
                      status: "failed",
                      summary: "规则布线未收敛，已停止自动重试。",
                      nextStep: "停止自动重试布线；报告未布通网络、DRC 与已做的局部修正，等待用户决定。",
                      code: "convergence-stop"
                    }
                  ));
                }
              }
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
              "按需查询单一领域的硬件规范。默认只返回通用默认值；需要时选择 schematic、power、signal 或 pour_and_rules，不要无必要读取 all。",
            parameters: {
              type: "object",
              properties: {
                domain: {
                  type: "string",
                  enum: ["all", "schematic", "power", "signal", "pour_and_rules", "defaults"],
                  description: "查询领域（默认 defaults；all 仅在明确需要完整清单时使用）"
                }
              },
              additionalProperties: false
            },
            execute: async (args) => {
              const raw = args["domain"];
              const domain: EdaDesignRuleDomain =
                raw === "all" || raw === "schematic" || raw === "power" || raw === "signal" ||
                raw === "pour_and_rules" || raw === "defaults"
                  ? raw
                  : "defaults";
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
              ledger.clear();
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
                prompt: `请调用 eda_independent_review(projectDir='${projectDir}') 获取独立评审结论，并按清单只修复明确问题，修复后最多复审一次。`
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
