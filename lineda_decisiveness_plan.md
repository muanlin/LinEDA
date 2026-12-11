# LinEDA 决策收敛优化方案（供执行 Agent 严格执行）

> 对照文章《我用AI设计了6套PCB后，终于总结出1个实战方法》与 LinEDA 当前代码（v1.2.5 工作树）得出。
> 目标：解决模型「反复推敲、拿不定主意」，把「靠模型自觉」改为「默认值 + 冻结 + 工具判定」。

---

## 0. 诊断结论（均已读源码核实）

| # | 根因 | 证据 | 影响 |
|---|---|---|---|
| D1 | **百炼适配器在工具续轮中丢弃 `reasoning_content`** | [model-bailian.ts#L269-L287](file:///e:/LinEDA/src/plugins/model-bailian.ts#L269-L287) `serializeMessages` 只序列化 `role/content/tool_calls/tool_call_id`；而 agent-loop 已把 `reasoningContent` 存进历史，LinCode 自带的 `openai-compatible-provider.js` 明确注释「DeepSeek 官方规范：工具多步续接需回传上一轮 reasoning_content，否则思考链断裂」。百炼/DeepSeek 文档：请求带 `tools` 时历史 `reasoning_content` 必须回传 | **每次工具调用后模型都要重新推理一遍**，这是「反复推敲」最直接的技术原因 |
| D2 | 系统指令是大量「只有…才…/不得/停止」的条件句，缺少**默认值**与**决策规则** | [workflow.ts#L45-L60](file:///e:/LinEDA/src/eda/plugins/workflow.ts#L45-L60) | 模型每一步都在评估条件是否成立，没有「不确定时取什么」 |
| D3 | 设计规范多为**区间**（8–10 mil、16–20 mil、1.5–2×、24–36 mil…），没有单一默认值 | [design-rules.ts#L11-L42](file:///e:/LinEDA/src/eda/workflow/design-rules.ts#L11-L42) | 区间 = 让模型自己选 = 犹豫 |
| D4 | **提示词互相矛盾**：主指令要求「用 autoPlaceGroups，只在必要位置给坐标」，原理图角色提示词却要求所有元件放在固定坐标范围 `x∈[100,1060]` 等 | [orchestrator.ts#L118](file:///e:/LinEDA/src/eda/workflow/orchestrator.ts#L118) vs [workflow.ts#L36](file:///e:/LinEDA/src/eda/plugins/workflow.ts#L36) | 两份指令打架，模型来回权衡 |
| D5 | 已实现的收敛守卫 `evaluateRepairConvergence` **没有任何工具调用它**，「停止」全靠模型自觉 | [orchestrator.ts#L164-L205](file:///e:/LinEDA/src/eda/workflow/orchestrator.ts#L164-L205)，全仓只在单测中引用 | 模型自己判断「算不算无进展」，越想越多 |
| D6 | 没有**决策冻结**机制：选型/封装/规则确认后，后续阶段可被重新讨论；压缩后决策还可能丢失 | 全仓无决策记录 | 布线阶段回头怀疑选型 |
| D7 | 「独立评审」并不独立：`/eda-review` 只是把评审员提示词塞进主上下文 | [workflow.ts#L390-L403](file:///e:/LinEDA/src/eda/plugins/workflow.ts#L390-L403)；宿主已提供 `SubagentServiceKey` | 生成者自我反思，最容易陷入反复推敲 |
| D8 | 同一职责有多个工具/引擎（`eda_route_design`/`eda_pcb_autoroute` 四种策略、自研/官方 auto_layout、import_exchange） | [manufacture.ts#L716-L725](file:///e:/LinEDA/src/eda/plugins/manufacture.ts#L716-L725) 等 | 工具选择困难 |
| D9 | 上下文过长：`compaction-basic.maxContextTokens: 1000000`，75% 才压缩 | [eda-bailian-pro-tui.yaml](file:///e:/LinEDA/configs/eda-bailian-pro-tui.yaml) | 长上下文降低决断力 |

---

## 1. 执行约束（执行 Agent 必须遵守）

1. 开始前运行 `git status --short`。当前工作树已有归属于用户的未提交改动（版本号 1.2.5 同步、`deps/lincode-1.4.10.tgz`），**不得覆盖或回退**。
2. **未经用户明确授权，不得执行 `git add / commit / push`**；不得修改 `package.json` 版本号。
3. 严格遵守 `tsconfig.json`（零 `any`、`exactOptionalPropertyTypes`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`）；边界输入按 `unknown` 校验。
4. 插件隔离：`src/eda/**` 只能相对导入 `eda/` 内模块，裸导入只能是 `node:*`、`lincode/*`；插件之间不得互相导入内部实现（[architecture-boundaries.test.ts](file:///e:/LinEDA/tests/contracts/architecture-boundaries.test.ts)）。
5. 按 P0 → P1 → P2 顺序执行，**每个任务完成后停下**，列出改动文件与待运行命令；编译/测试是否由执行 Agent 运行，以用户授权为准（默认交给用户运行 `npm.cmd run typecheck` 与 `npm.cmd test`）。
6. 不得声称「已验证」任何未实际运行的检查；真实百炼 API 联调与嘉立创客户端操作由用户复核。
7. 只改本方案列出的范围；遇到与本方案冲突的现有测试断言，先报告，不要擅自删测试。

---

## P0-1 修复：工具续轮回传 `reasoning_content`（最高优先级）

**文件**：[src/plugins/model-bailian.ts](file:///e:/LinEDA/src/plugins/model-bailian.ts)

**改动**：在 `serializeMessages` 中，对 `role === "assistant"` 且 `toolCalls.length > 0` 的消息，若 `message.reasoningContent` 为非空字符串，则加入 `out["reasoning_content"] = message.reasoningContent`。
- 只对带工具调用的 assistant 消息回传（与 LinCode `openai-compatible-provider.js` 行为一致）；普通 assistant 消息不回传。
- `normalizeHistoryToolCalls` 已用展开运算保留其他字段，无需改动；执行时确认 `reasoningContent` 未被丢弃。

**测试**（追加到 [tests/unit/model-bailian.test.ts](file:///e:/LinEDA/tests/unit/model-bailian.test.ts)，沿用该文件现有的 fetch mock 写法）：
1. 历史含 `{ role:"assistant", content:"", reasoningContent:"R1", toolCalls:[...] }` + 对应 tool 结果 → 断言发送的 payload 中该 assistant 消息带 `reasoning_content === "R1"`。
2. 历史含不带 toolCalls 的 assistant 消息（有 reasoningContent）→ 断言 payload 中**没有** `reasoning_content`。
3. 流式与非流式各覆盖一次（两者共用 `send`，至少覆盖一种并在注释说明）。

**验收**：
- 本地：单测通过。
- **用户实机**：百炼 Pro 跑一次多步工具任务，确认没有 HTTP 400；对比修复前后每步 `reasoning` 长度与总步数（TUI 或 `.lineda/sessions` 中 `usage.completionTokens`）。

---

## P0-2 重写系统指令为「决策协议」，并消除矛盾

### (a) 替换 `EDA_WORKFLOW_INSTRUCTION`

**文件**：[src/eda/plugins/workflow.ts](file:///e:/LinEDA/src/eda/plugins/workflow.ts#L45-L60)

把第 45–60 行的数组与拼接字符串整体替换为下列内容（保留 `NEW_PROJECT_INSTRUCTION` 常量本身不变）。文本须原样使用；为保持测试兼容，必须保留字符串 `eda_workflow_stage` 与 `不要向用户逐段输出内部推演`：

```ts
const EDA_WORKFLOW_INSTRUCTION = [
  "【决策协议】",
  "1. 默认优先：用户未指定的规格一律采用 eda_design_rules(domain='defaults') 中的单一默认值，用 eda_decision_log 记为 source=default；不要列举或比较备选方案。",
  "2. 一次确认：新设计调研结束后，只有会改变安全性、可行性或成本量级的暂定假设，才用 question 工具一次性汇总询问，每项附推荐默认值；否则直接实施。同类问题不重复询问。",
  "3. 冻结：eda_decision_log 中的决策视为已冻结。只有工具错误直接指向该决策，或用户要求变更时，才用 action='reopen' 写明原因后修改；后续阶段不得重新评估已冻结的选型、封装与规则。",
  "4. 工具判定：阶段是否完成以工具 outcome 为准（预检 ok、构建 saved 且回读、布线/连通性/DRC 结果），不用主观推演替代工具结果。outcome.code 为 convergence-stop 时立即停止修改，向用户报告错误、已做修正和所需信息。",
  "5. 单一下一步：每轮只确定一个下一步动作并立即调用工具；同一决策最多比较两个方案。需要阶段指导时查 eda_workflow_stage。",
  "",
  "【流程】",
  NEW_PROJECT_INSTRUCTION,
  "修改已有工程：只检查目标工程并优先增量修改，沿用原 projectDir；器件改动用 eda_sch_replace_component，PCB 局部改动用 eda_pcb_transaction，其他原生操作用 eda_cli_invoke。未经用户明确授权不得覆盖或整板重建。",
  "新设计按 research → schematic → pcb → review 推进；若 update_plan 可用则建立对应里程碑。用 eda_research 查原厂资料，批量用 eda_lib_search / eda_lib_resolve 核对器件（批量逐脚核对时设 includeGeometry=true）。用户明确的数值与选择必须原样落实。",
  "调用 eda_design_plan 前自检网表：成员均为 REF.PIN；每个引脚只属于一个网络；未连接脚列入 ncPins；无跨网重复或误短。预检失败只修正错误指明的字段并复检，不得为通过检查而改网名、并网或重写已核实网表。预检失败绝不构建；通过后把 planId 交给 eda_project_build 并省略 design，设计改动后重新预检。",
  "仅在紧凑错误不足以定位时才设 includeGeometry=true。",
  "PCB 先用 eda_route_design 做一次保留现有铜线的规则布线；失败时读取错误、几何与飞线，只有证据指向具体根因才做一次局部修正后重试。不切换多个引擎、不按飞线端点猜坐标、不设 clearExisting=true。铺铜成功不代表 GND 已连通，须由连通性/飞线与 DRC 证明。",
  "",
  "【写入与安全】",
  "原理图与 PCB 的绘制及修改只能通过嘉立创EDA专业版 CLI 工具执行；CLI 断连或保存失败时报告具体错误并停止生成工程。",
  "按工具返回的 ok、saved 与磁盘回读判断写入是否成功。事务返回 saved=false、回滚未确认或部分提交时，先只读回读确认实际状态，不得直接重复写入。布线 persistence=pending 时先用 verifyOnly=true 回读，确认已提交但只部分落盘后用 resumePending=true 增量补线。飞线 hasMore=true 时网络列表只覆盖当前返回部分。",
  "",
  "【汇报】不要向用户逐段输出内部推演或重复候选方案；简要报告假设、决定、证据、剩余不确定性与下一步，并区分公式估算、软件校验与实测结果。"
].join("\n");
```

> 注：上文引用的 `domain='defaults'`、`eda_decision_log`、`convergence-stop` 在 P1 中实现。**P0-2 与 P1-1/P1-2/P1-3 必须在同一批改动中落地**，否则提示词会引用不存在的能力。

### (b) 消除原理图角色提示词矛盾

**文件**：[src/eda/workflow/orchestrator.ts](file:///e:/LinEDA/src/eda/workflow/orchestrator.ts#L118)

把 `schematic-engineer` 的第 2 条整句替换为：

```
"2. 启用 sch.autoWire: true，用 sch.autoPlaceGroups 表达功能分组与左→右信号顺序（输入/滤波 → 主控 IC → 功率电感/输出滤波/反馈分压 → 输出端子），只在必要位置提供 10 mil 坐标；通过 eda_project_build(mode='client') 两阶段实例化。功率电感水平、去耦电容与分压电阻竖直；value 写简洁工程值（如 10uH/3A、100k、100nF）。",
```

执行前先 `rg -n "A4 安全区|1060" tests`，若有测试断言旧文本，报告后再改。

### (c) 阶段指导补默认值与冻结

**文件**：[workflow.ts `DESIGN_STAGES`](file:///e:/LinEDA/src/eda/plugins/workflow.ts#L34-L39)
- `research` 末尾追加：`未指定项按 eda_design_rules(domain='defaults') 取值；调研结束时用 eda_decision_log(action='record') 记录选型、封装、电源方案与工艺约束，再进入预检。`
- `pcb` 开头追加：`先用 eda_decision_log(action='list') 读取已冻结的工艺与线宽决策，trackRules/clearanceMil 直接取自其中。`
- 保持 `nextWhen` 中含 `DesignSpec`（测试断言）。

---

## P1-1 新增「默认决策表」（文章中「默认 0603、好焊封装、国产成熟方案」的工程化）

**新文件**：`src/eda/workflow/design-defaults.ts`

```ts
/** 未被用户指定时使用的单一默认值；区间型规范仅用于核算，不作为选择空间。 */
export const EDA_DESIGN_DEFAULTS: readonly { readonly key: string; readonly value: string }[] = [ ... ];
export function formatDesignDefaults(): string { ... } // Markdown 列表，标题「### 默认决策（未指定时直接采用）」
```

初版默认值（**单一值，需用户审阅后可调**）：

| key | value |
|---|---|
| passive.package | 电阻/电容/LED 默认 0603；≥10 µF MLCC 用 0805 |
| parts.source | 优先嘉立创基础库 + 现货 + 成熟国产方案；用 eda_lib_search 的结果中选库存最多的一项 |
| ic.package | 优先 SOP/SOT/QFP 等带引脚封装；QFN/BGA 仅在无等效引脚封装时使用，并记为 assumption |
| mlcc.voltage | 额定电压 ≥ 2× 工作电压 |
| decoupling | 每个 VDD 脚 100 nF + 每条电源轨 10 µF |
| pcb.stackup | 2 层、1.6 mm、1 oz 外层铜 |
| pcb.process | 嘉立创标准工艺：最小线宽/间距 6/6 mil，过孔 0.3 mm 钻孔 / 0.6 mm 焊盘 |
| track.signal | 10 mil |
| track.power | ≤1 A 20 mil；≤2 A 30 mil；≤3 A 50 mil |
| clearance | 8 mil |
| pour | padConnection=spoke（spokeWidthMil=12）+ multiLayerPadConnection=direct，clearanceMil=10，preserveSilos=false |
| usb_c.sink | CC1/CC2 各 5.1 kΩ 下拉，VBUS 入口加 ESD/TVS |
| connector.placement | 连接器贴板边，插口朝外 |

**接入**：
1. [design-rules.ts](file:///e:/LinEDA/src/eda/workflow/design-rules.ts)：`EdaDesignRuleDomain` 增加 `"defaults"`；`formatDesignRules("defaults")` 返回 `formatDesignDefaults()`；`"all"` 时把 defaults 放在**最前**，并在其后加一行：`以下区间仅用于核算与校验；未指定时一律取上方默认值。`
2. [workflow.ts `eda_design_rules`](file:///e:/LinEDA/src/eda/plugins/workflow.ts#L321-L344)：`enum` 加 `"defaults"`，解析分支同步。
3. 单测：`formatDesignRules("defaults")` 含 `0603`；`formatDesignRules("all")` 以默认决策节开头。

---

## P1-2 新增「决策冻结账本」`eda_decision_log`

**新文件**：`src/eda/workflow/decision-ledger.ts`（纯逻辑，无 I/O）

```ts
export type DecisionSource = "user" | "evidence" | "default" | "assumption";
export interface DecisionEntry { readonly key: string; readonly value: string; readonly source: DecisionSource;
  readonly note?: string | undefined; readonly reopened?: readonly { readonly from: string; readonly reason: string }[] | undefined; }
export interface DecisionLedger {
  record(items: readonly { key: string; value: string; source: DecisionSource; note?: string }[]):
    { readonly recorded: string[]; readonly rejected: { key: string; reason: string }[] };
  reopen(key: string, value: string, reason: string): DecisionEntry; // reason.trim().length < 8 时抛错
  list(): readonly DecisionEntry[];
  clear(): void;
  render(maxChars: number): string; // 「【已冻结决策】」+ 每行 key=value (source)；超长截断并注明
}
export function createDecisionLedger(): DecisionLedger;
```

规则：
- key 先 trim 再转小写；空 key/value 拒绝。
- `record` 遇到已存在 key：值相同则视为幂等成功；值不同则放入 `rejected`，原因 `已冻结，需 reopen 并说明原因`。
- `reopen` 只能用于已存在的 key，并在 `reopened` 中保留历史。

**工具**（在 [workflow.ts](file:///e:/LinEDA/src/eda/plugins/workflow.ts) 的 `activate` 中，插件作用域内创建一个账本实例）：
- 名称 `eda_decision_log`，`metadata: { readOnly: true }`（只写内存，不写盘）。
- 参数：`action: "record"|"list"|"reopen"`（必填）、`items`（record 用，数组，元素含 key/value/source/note）、`key`/`value`/`reason`（reopen 用）。全部按 `unknown` 运行时校验。
- 返回 `withEdaOutcome(...)`；record 有 rejected 时 `status:"partial"`，`nextStep` 写明「被拒决策保持原值；确需修改用 reopen 并说明工具错误或用户要求」。

**指令注入**：`instructions.register` 的 `contribute()` 改为返回 `[EDA_WORKFLOW_INSTRUCTION, ...(ledger.list().length ? [ledger.render(2000)] : [])]`，使已冻结决策在每轮注入，即使上下文被压缩也不会丢失。

**清空**：`/eda-new` 的 `execute` 开头调用 `ledger.clear()`。

**配置与测试名单同步**：
- 7 份 `configs/eda-*.yaml` 中凡存在 `additionalReadOnlyTools` 的，追加 `eda_decision_log`（注意 `configs/` 被 `protectedSourceDirs` 保护，这是正常的源码编辑）。
- [tests/helpers/eda-runtime.ts](file:///e:/LinEDA/tests/helpers/eda-runtime.ts) `EDA_READ_ONLY_TOOLS` 追加 `eda_decision_log`。
- 新单测：record/重复/冲突拒绝/reopen 原因过短报错/render 截断；集成测试：记录决策后 `AgentInstructionRegistry.collect` 结果中含 `【已冻结决策】`。

---

## P1-3 把「停止条件」从提示词改成工具强制（启用已有收敛守卫）

### (a) 抽出共享收敛模块
- 新文件 `src/eda/shared/convergence.ts`：迁入 `evaluateRepairConvergence`（原样），并新增：
  ```ts
  export function trackRepeatedSignature(history: string[], signature: string, limit: number): { readonly attempt: number; readonly stop: boolean };
  ```
  该函数把 signature 追加到 history，并在**末尾连续相同** signature 数 ≥ limit 时返回 `stop: true`。
- [orchestrator.ts](file:///e:/LinEDA/src/eda/workflow/orchestrator.ts) 改为从 `../shared/convergence.ts` 导入并**原名再导出** `evaluateRepairConvergence`（`tests/unit/eda-phase5.test.ts` 依赖原导入路径）。

### (b) `eda_design_plan` 守卫
**文件**：[src/eda/plugins/eprj3.ts#L347-L406](file:///e:/LinEDA/src/eda/plugins/eprj3.ts#L347-L406)
- 插件作用域：`const planAttempts = new Map<string, string[]>()`，以 `report.projectName` 为 key。
- `report.ok` 时删除该 key。
- 失败时用首个错误生成 signature：`${code}|${fieldPath ?? ""}`。满足以下任一条件即停止：同一 signature 连续 3 次；或该工程累计失败 ≥ 8 次。
  - **不要**使用「错误数未下降」规则：现有指令明确说明，格式修正后暴露出新的电气错误属于正常推进。
- 停止时 payload 追加 `convergence: { attempt, stop: true, reason }`，并设置 outcome `status:"failed"`、`code:"convergence-stop"`、`nextStep:"停止修改 DesignSpec；向用户报告该错误、已尝试的修正与需要用户提供的信息。"`。错误详情照常返回。
- 单测：mock 一个必然失败的 design 连续调用 3 次 → 第 3 次 `outcome.code === "convergence-stop"`；成功一次后计数清零。

### (c) `eda_route_design` 守卫
**文件**：[workflow.ts#L230-L273](file:///e:/LinEDA/src/eda/plugins/workflow.ts#L230-L273)
- 插件作用域：`const routeFailures = new Map<string, string[]>()`，key 为 `projectDir.trim()`。
- 失败 signature：`${stage}|${排序后的 route.unroutedNets（若有）.join(",")}`。
- 同一 signature 连续出现 2 次，或累计失败 ≥ 3 次 → outcome `code:"convergence-stop"`，`nextStep:"停止自动重试布线；报告未布通网络、DRC 与已做的局部修正，等待用户决定。"`。成功时清零。
- 单测用现有 manufacture mock 写法覆盖。

---

## P2-1 真正独立的评审子代理 `eda_independent_review`

**文件**：[workflow.ts](file:///e:/LinEDA/src/eda/plugins/workflow.ts)
- `optionalRequires` 追加 `SubagentServiceKey`（从 `lincode/sdk` 导入，符合边界规则）。
- 新工具 `eda_independent_review`，参数 `projectDir`（必填）、`focus?`；`metadata: { readOnly: true }`。
- 实现：`subagents.spawn({ task, role: "hardware-reviewer", mode: "isolated", systemPrompt: buildHardwareRolePrompt("hardware-reviewer", task), allowedTools: REVIEW_TOOLS, budget: { maxSteps: 20, maxToolCalls: 30 } }, signal)`。
  - `REVIEW_TOOLS = ["eda_project_inspect","eda_geometry_query","eda_verify_all","eda_verify_erc","eda_verify_netlist","eda_verify_drc","eda_client_drc","eda_client_netlist","eda_pcb_ratlines","eda_render_screenshot","eda_design_rules"]`（全部为只读工具）。
  - `task` 要求子代理最后输出固定结构：`结论: PASS|FAIL`；问题清单逐条为 `[严重度][代码] 位置 — 最小修复`；以及「仍须客户端人工复核」列表。
- 返回 `withEdaOutcome({ status, reply, steps, toolCallsExecuted })`。`SubagentServiceKey` 不可用时返回 `code:"subagent-unavailable"`，`nextStep` 提示改用 `/eda-review`。
- 评审上限：同一 `projectDir` 第 3 次调用返回 `convergence-stop`（评审 → 修复 → 复审，最多 2 轮）。
- `/eda-review` 命令的 prompt 改为：`请调用 eda_independent_review(projectDir='${projectDir}') 获取独立评审结论，并按清单只修复明确问题，修复后最多复审一次。`
- **执行前必读** `node_modules/lincode/dist/src/plugins/subagent.js` 第 80–130 行，确认 `allowedTools` 与插件 `readOnlyTools` 配置的交集语义。若 EDA 只读工具会被过滤掉，则在 7 份配置的 `subagent` 插件下补 `config.readOnlyTools`（内容同 `REVIEW_TOOLS`），并报告该决定。
- 名单同步：`additionalReadOnlyTools`（7 份配置）与 `EDA_READ_ONLY_TOOLS` 追加 `eda_independent_review`。
- 单测：mock `SubagentService.spawn` 断言 `mode/allowedTools/systemPrompt` 参数正确；无服务时返回降级 outcome。

## P2-2 标注备选工具，减少选择分歧

只改工具 `description` 的**开头前缀**，不改行为：
- [manufacture.ts](file:///e:/LinEDA/src/eda/plugins/manufacture.ts) `eda_sch_auto_layout`、`eda_pcb_auto_layout`、`eda_pcb_import_exchange` 的描述前加：`【备选】仅在用户明确要求或主流程工具无法满足时使用。`
- `eda_pcb_autoroute` 描述前加：`【底层】新设计布线优先用 eda_route_design；本工具用于 verifyOnly/resumePending 回读补线或用户指定引擎。`
- 先 `rg` 检查测试是否对这些描述做完整字符串断言。

## P2-3 上下文长度调优

- 在两份百炼 Pro 配置（`eda-bailian-pro-tui.yaml`、`eda-bailian-pro-web.yaml`）中，把 `compaction-basic.maxContextTokens` 从 `1000000` 改为 `262144`（`thresholdRatio` 保持 0.75）。其余配置先不动。
- 依据：决策账本（P1-2）每轮注入，压缩不会丢失已冻结决策，因此可以安全缩短上下文。
- 先 `rg -n "maxContextTokens" tests`；若有断言，报告后再改。
- **用户实机**观察：压缩后是否丢失关键上下文。若有，回调到 `524288`。

---

## P3（可选，P0–P2 实测后仍过度思考时再做）思考预算

- `model-bailian` 配置新增可选 `thinkingBudget?: number`（正整数），**仅在配置了该项时**写入 payload 的 `thinking_budget`；不设默认值，现有配置也不添加。
- **风险**：尚未核实百炼上的 DeepSeek V4 是否接受 `thinking_budget`，参数不被支持时可能返回 HTTP 400。必须先由用户用真实 API 验证，再写进配置。
- 单测：未配置时 payload 不含该字段；配置后包含。

---

## 3. 交付检查单（执行 Agent 完成后逐项报告）

- [ ] P0-1 `reasoning_content` 回传 + 单测
- [ ] P0-2 指令重写 / 角色提示词去矛盾 / 阶段指导补充（与 P1-1~P1-3 同批）
- [ ] P1-1 默认决策表 + `domain='defaults'` + 单测
- [ ] P1-2 `eda_decision_log` + 每轮注入 + `/eda-new` 清空 + 配置/测试名单同步 + 单测
- [ ] P1-3 共享收敛模块 + `eda_design_plan` / `eda_route_design` 守卫 + 单测
- [ ] P2-1 `eda_independent_review` + `/eda-review` 改造 + 单测
- [ ] P2-2 备选工具描述前缀
- [ ] P2-3 Pro 配置上下文调优
- [ ] 只同步受影响文档：`docs/DESIGN_PROPOSAL.md` 的工作流章节简述新工具与决策协议；README 若列出工具清单则同步。
- [ ] 列出待用户运行的命令：`npm.cmd run typecheck`、`npm.cmd test`、`npm.cmd run plugin:check`
- [ ] 明确标注边界：**本地离线已证明** = 单测/类型检查；**必须由用户实机复核** = 百炼真实多步工具调用无 400、思考长度下降、实际设计流程的收敛表现

## 4. 效果评估建议（用户执行）

用同一个需求（例如文章里的「STM32F103 + 5 轴键盘 + Type-C」）在改动前后各跑一次，记录：
1. 总步数与总工具调用数；
2. `eda_design_plan` 调用次数；
3. 每步平均 `completionTokens`（主要反映思考长度）；
4. 是否出现「回头重新选型/改封装」；
5. 最终离线校验与客户端 DRC 结果。
