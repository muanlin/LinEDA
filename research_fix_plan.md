# 联网检索「网络不可用」误报：诊断与修复方案（供执行 Agent 严格执行）

> 依据：会话 `session-20261211-162400-c5cc` + 本机实测（2026-12-11 16:40，同一台机器，脚本见 [probe-research.mjs](file:///C:/Users/linmuan/.gemini/antigravity/brain/cc03b22c-c3b3-430f-a656-602b6dd03c49/scratch/probe-research.mjs)）。
> 结论：**网络是通的，「网络不可用」是误报**。实际问题有三类：错误分类、检索策略、器件库检索质量。

---

## 0. 证据

### 0.1 会话中发生了什么
- 两次 `eda_research` 并行执行：
  - 查询 A（`555 timer breathing light ...`）返回 `network-unavailable`，原因是 `Connect Timeout ... html.duckduckgo.com:443`。
  - 查询 B（`TP4056 Type-C ...`）**同时成功**，返回 lcsc.com 结果。
- 工具的 `nextStep` 写着「联网入口不可用；停止重复联网请求」，于是模型在**整个会话里都放弃了联网**：直接说「网络不可用，基于已有知识推进」，随后用约 130 行思考在多个 555 呼吸灯拓扑之间反复比较。
- 之后 5 次 `eda_lib_search` 中，被动器件查询多次返回无关结果，但 `noMatch:false`：
  - `100nF MLCC 0603 25V` 返回整流桥和功放，`1k resistor 0603` 返回 10 W 陶瓷电阻。
  - 模型开始**凭记忆猜 C 编号**，3 个全错：C15849 实际是 1 µF，C477679 是 0402 电阻，C7460 是 74AHC14。

### 0.2 本机实测（`DEEPSEEK_API_KEY` 未设置，`BAILIAN_API_KEY` 已设置）

| 查询 | cn.bing | www.bing | DuckDuckGo |
|---|---|---|---|
| 555 breathing light… | 200，9 条，**允许域 0**（结果是电影站） | 200，10 条，允许域 0（结果是"天使数字 555"） | 202（反爬页），0 条 |
| TP4056 Type-C… | 200，10 条，允许域 0（**首条是 item.szlcsc.com，但不在白名单**） | 200，允许域 1 | 202，0 条 |
| TP4056 datasheet | 同上，首条 item.szlcsc.com 被过滤 | 允许域 1 | 200，0 条 |
| TLC555 datasheet | 200，**允许域 3**（ti.com）；www.ti.com.cn 被过滤 | 200，允许域 0（结果是 ChatGPT 无关页） | 200，0 条 |

### 0.3 根因

| # | 根因 | 代码位置 |
|---|---|---|
| R-a | **错误分类错误**：Bing 正常返回 200，但允许域结果为 0 时**不记录任何信息**，继续尝试 DuckDuckGo；DuckDuckGo 超时后，这个错误成为 `lastError` 被抛出，再被工具层统一归类为 `network-unavailable` | [research.ts#L227-L242](file:///e:/LinEDA/src/eda/workflow/research.ts#L227-L242)、[workflow.ts eda_research catch 分支](file:///e:/LinEDA/src/eda/plugins/workflow.ts) |
| R-b | `network-unavailable` 的 `nextStep` 是「停止重复联网请求」，模型理解为整个会话禁用联网 | 同上 |
| R-c | DuckDuckGo 在国内要么连接超时，要么返回 202 反爬页；文件头注释也写明本机 CONNECT_TIMEOUT，但它仍留在引擎链中 | [research.ts#L222-L225](file:///e:/LinEDA/src/eda/workflow/research.ts#L222-L225) |
| R-d | 白名单缺少国内主力来源：`szlcsc.com`（立创商城中文站，cn.bing 的首条结果）、`ti.com.cn` | [research.ts#L20-L25](file:///e:/LinEDA/src/eda/workflow/research.ts#L20-L25) |
| R-e | 工具描述鼓励「自由文本需求描述」，但实测泛化查询在 Bing 上几乎全是无关结果；只有「型号 + datasheet」类查询有效 | [workflow.ts eda_research description](file:///e:/LinEDA/src/eda/plugins/workflow.ts) |
| L-a | 启用 `preferBasic` 时，批量检索同时发出 `query + " basic"` 和原始 `query`，但**只要带 basic 的结果非空就丢弃原始结果**，于是带 basic 的无关结果覆盖了原始查询的正确结果 | [cli/library.ts#L354-L370](file:///e:/LinEDA/src/eda/cli/library.ts#L354-L370) |
| L-b | 排序只能调整顺序，无法剔除无关项；被动器件查询没有一个候选是电容/电阻时仍返回 `noMatch:false` | [cli/library.ts#L504-L640](file:///e:/LinEDA/src/eda/cli/library.ts#L504-L640)、[plugins/library.ts#L195](file:///e:/LinEDA/src/eda/plugins/library.ts#L195) |
| L-c | 提示词没有禁止模型凭记忆猜 C 编号，也没有要求核对 lcsc 查询结果的描述与需求是否一致 | [workflow.ts DESIGN_STAGES.research](file:///e:/LinEDA/src/eda/plugins/workflow.ts) |

> 关于 DeepSeek 官方 Search API：只有设置**真正的 api.deepseek.com 密钥** `DEEPSEEK_API_KEY` 时才会启用，当前未启用。是否启用由用户决定（见 R6），不在本修复的必需范围内。

---

## 1. 执行约束

沿用 [lineda_decisiveness_plan.md](file:///C:/Users/linmuan/.gemini/antigravity/brain/cc03b22c-c3b3-430f-a656-602b6dd03c49/lineda_decisiveness_plan.md) 第 1 节的全部约束，并补充以下几点：
- 当前工作树中 `workflow.ts`、`library.ts` 等文件已有上一轮优化的未提交改动，**必须在现有改动基础上修改，不得回退**。
- **不得**为 DuckDuckGo 的 202 反爬页做任何绕过（例如伪造 cookie、换 UA 重试）。
- 单测一律使用注入的 `request: typeof fetch` mock，**不得在测试中访问真实网络**。

---

## R1 修正搜索链的错误分类（必做）

**文件**：[src/eda/workflow/research.ts](file:///e:/LinEDA/src/eda/workflow/research.ts)

1. 新增导出类型：
   ```ts
   export interface EdaSearchAttempt {
     readonly engine: string;              // 例如 "cn.bing.com" / "deepseek"
     readonly outcome: "hits" | "no-allowed-results" | "http-error" | "network-error";
     readonly status?: number | undefined;
     readonly rawCount?: number | undefined;     // 解析出的全部链接数
     readonly allowedCount?: number | undefined; // 白名单内链接数
     readonly error?: string | undefined;        // 截断到 160 字符
   }
   export interface EdaSearchResult {
     readonly results: readonly { title: string; url: string }[];
     readonly attempts: readonly EdaSearchAttempt[];
   }
   ```
2. `searchEdaSources` 的返回值改为 `Promise<EdaSearchResult>`。每个引擎都记录一条 attempt；解析器需同时返回原始链接数与允许域链接数（把 `parseBingResults` 拆成「解析全部链接」和「按白名单过滤」两步）。
3. 分类规则：
   - 任一引擎有允许域命中 → 立即返回结果。
   - **只要有一个引擎返回了 HTTP 响应**（任意状态码）→ 网络可达，返回 `{ results: [], attempts }`，**不抛错**。
   - 只有**全部引擎都是网络层错误**（连接超时、DNS 失败、连接重置、`AbortSignal` 超时）时，才抛 `EdaResearchError("network-unavailable", ...)`，并把 attempts 放进 `cause` 或附加字段。
4. 搜索请求单独使用 **8 s** 超时：给 `fetchText` 增加可选参数 `timeoutMs`，默认仍为 15 s，读取正文的超时保持不变。

**调用方**：[workflow.ts `eda_research`](file:///e:/LinEDA/src/eda/plugins/workflow.ts)
- 解构 `{ results, attempts }`，并在返回 JSON 中加入精简的 `attempts`（只保留 engine、outcome、status、allowedCount）。
- 结果为空（not_found）时，`nextStep` 改为：
  `联网正常，但没有原厂/嘉立创允许域结果。若查询的是具体器件，用「型号 datasheet」重试一次（例如 "TLC555 datasheet"）；通用电路拓扑不在本工具检索范围，请采用器件手册的典型应用电路，或按决策协议选定一个方案并记为 assumption。`
- `network-unavailable` 的 `nextStep` 改为：
  `所有检索入口在本次调用中都无法连接。可换一个查询再试 1 次；仍失败时改用工作区 PDF 和官方器件库，并把缺失的证据标记出来。这不代表后续调用一定失败，不要据此断言"网络不可用"。`

**单测**（新增或追加到 [tests/unit/eda-research-and-autoplace.test.ts](file:///e:/LinEDA/tests/unit/eda-research-and-autoplace.test.ts)）：
1. mock：Bing 返回 200 且只有非允许域链接，DuckDuckGo 抛连接超时 → **不抛错**，`results.length === 0`，attempts 中包含 `no-allowed-results` 和 `network-error`。
2. mock：所有引擎都抛连接错误 → 抛出 `EdaResearchError`，`code === "network-unavailable"`。
3. mock：cn.bing 命中允许域 → 返回结果，且 attempts 只有 1 条。

---

## R2 从默认引擎链中移除 DuckDuckGo（必做）

- `engines` 只保留 `cn.bing.com` → `www.bing.com`。
- 依据：本机实测 DuckDuckGo 要么连接超时，要么返回 202 反爬页，没有产出过任何结果；文件头注释也已记录它在本机不可达。
- 同步修改文件头注释，以及 `eda_research` 工具描述中的「Bing/DuckDuckGo 兜底」字样。
- 先 `rg -n "duckduckgo" tests src`；若有测试依赖它，按新行为更新断言并在报告中说明。

---

## R3 扩充来源白名单（必做）

**文件**：[research.ts `SOURCE_DOMAINS`](file:///e:/LinEDA/src/eda/workflow/research.ts#L20-L25)
- 追加 `"szlcsc.com"`（覆盖 item.szlcsc.com 产品页与 atta.szlcsc.com 手册附件）和 `"ti.com.cn"`。
- **不要**添加通用存储域名（例如 `*.aliyuncs.com`）或第三方 datasheet 站（例如 alldatasheet、datasheet4u）：它们不是原厂来源。
- 可选的扩展点：`createEdaWorkflowPlugin` 读取插件配置 `extraSourceDomains: string[]`，按 `unknown` 校验（只允许小写域名字符），再传给 research 模块。研究模块需要改为通过参数接收白名单，不能使用模块级可变全局变量。暂时不在任何配置中预填。
- 单测：`https://item.szlcsc.com/354934.html` 和 `https://www.ti.com.cn/product/zh-cn/TLC555` 应通过 `isSourceUrl`（必要时导出该函数或通过 `readEdaSource` 的拒绝行为间接断言）；`https://datasheet5.oss-cn-shanghai.aliyuncs.com/x.pdf` 仍被拒绝。

---

## R4 查询整形，并调整工具描述引导（必做）

**文件**：[research.ts](file:///e:/LinEDA/src/eda/workflow/research.ts)、[workflow.ts](file:///e:/LinEDA/src/eda/plugins/workflow.ts)
1. 在 `searchEdaSources` 内部，先用正则 `/\b[A-Z]{2,}[A-Z0-9-]*\d{2,}[A-Z0-9-]*\b/i` 提取第一个型号样式的 token：
   - 提取到且原查询不含 `datasheet|规格书|数据手册` → **先**搜索 `${token} datasheet`，无允许域结果时再搜原查询。
   - 未提取到型号 → 只搜原查询，并截断到 80 个字符。
   - 这一步会让请求次数翻倍，attempts 中要能区分两种查询（增加字段 `query`）。
2. 修改 `eda_research` 的 description：删去「query 支持自由文本需求描述…无需事先提供型号或网址」，改为：
   `用于查找具体器件的原厂或嘉立创资料。query 优先写"型号 datasheet"（例如 "TP4056 datasheet"）；通用电路拓扑、原理讲解类查询通常无原厂结果，不要用本工具检索。`
3. 单测：输入 `TP4056 Type-C lithium battery charger` 时，mock 收到的第一个请求 URL 的 `q` 参数为 `TP4056 datasheet`。

---

## R5 在提示词中约束研究阶段行为（必做）

**文件**：[workflow.ts `DESIGN_STAGES.research`](file:///e:/LinEDA/src/eda/plugins/workflow.ts)，在末尾追加：
```
eda_research 单次返回 not_found 或 failed 只说明该次查询没有结果，不代表网络不可用，也不禁止后续检索。通用拓扑（如 555 振荡、线性充电）直接采用所选器件手册中的典型应用电路；手册不可得时只选一个方案，记为 assumption 并继续推进，不要在多个拓扑之间反复比较。
```

---

## R6（可选，由用户决定）启用 DeepSeek 官方 Search

- 仅在用户拥有 **api.deepseek.com 官方密钥**时才有意义：同时设置 `BAILIAN_API_KEY`（模型使用）和 `DEEPSEEK_API_KEY`（搜索使用）。
- 注意：`resolveBailianApiKey` 优先使用 `BAILIAN_API_KEY`，两者同时存在时不会冲突；只设置 `DEEPSEEK_API_KEY` 时，它会被当作百炼密钥使用。
- 执行 Agent **只在 README 中补充一句说明**，不改代码。

---

## L1 修复 `preferBasic` 合并逻辑（必做）

**文件**：[src/eda/cli/library.ts#L362-L370](file:///e:/LinEDA/src/eda/cli/library.ts#L362-L370)（`BATCH_SEARCH_DEVICE_SCRIPT` 内的脚本字符串）
- 把 `const chosen = primaryHits.length > 0 ? primaryHits : fallbackHits;` 改为：合并 `primaryHits` 与 `fallbackHits`，按 `uuid`（没有时用 `supplierId|name`）去重，再交给后续排序。排序本身已给 `isBasic` 加 25 分，基础库件仍会靠前。
- 单条检索脚本（约 [L323](file:///e:/LinEDA/src/eda/cli/library.ts#L323) 附近的 `wdPrimary`）若有同样的「先 basic、非空即采用」逻辑，按相同方式修正。
- 注意：脚本运行在客户端环境，是字符串模板中的 JS，不能引用 TS 侧的函数；正则中的反斜杠须保持现有的双重转义写法。
- 单测：沿用 [tests/unit/eda-cli-library.test.ts](file:///e:/LinEDA/tests/unit/eda-cli-library.test.ts) 中 mock `batchSearchDevices` 的方式，让 `"100nF 0603 basic"` 返回一条二极管、`"100nF 0603"` 返回一条 C0603 电容 → 断言最终结果包含该电容且排在首位。

## L2 被动器件相关性闸门（必做）

**文件**：[cli/library.ts `rankAndFilterLibraryItems`](file:///e:/LinEDA/src/eda/cli/library.ts#L504-L640)
- 复用现有的 `isCapQuery`、`isResQuery` 判定，把它们提到 `scoreItem` 外部计算一次。
- 若 `isCapQuery` 为真：只保留 `designatorPrefix` 以 `C` 开头，或封装名匹配 `/^c(0201|0402|0603|0805|1206|1210)/i` 的项。`isResQuery` 同理，对应 `R` / `/^r\d{4}/i`。
- 过滤后为空时返回空数组，由插件层产出 `noMatch: true`。
- 插件层 [plugins/library.ts](file:///e:/LinEDA/src/eda/plugins/library.ts#L195)：被动器件查询的 `noMatch` 为真时，追加 `hint: "被动器件请用简短关键词'<值> <封装>'（如 '100nF 0603'），或换用已核实的料号；不要凭记忆猜测 C 编号。"`
- 注意 `isResQuery` 的正则 `\b\d+(?:\.\d+)?\s*(?:ohm|k|m|ω)\b` 会把 `5.1k` 判为电阻查询，但也可能误伤 `TP4056 1A`（不会匹配，`a` 不在列表中）、`3.3V`（不会匹配）。执行时补单测，覆盖 `"S8050 NPN SOT-23"`、`"AMS1117-3.3"` **不应**触发闸门。
- 单测：电容查询的候选全是二极管/功放 → 返回空且 `noMatch: true`；`10k resistor 0603` 的正常结果不受影响。

## L3 禁止凭记忆猜测 C 编号（必做）

**文件**：[workflow.ts `DESIGN_STAGES.research`](file:///e:/LinEDA/src/eda/plugins/workflow.ts)，以及 `EDA_WORKFLOW_INSTRUCTION` 的【流程】段，各追加一句：
```
不得凭记忆猜测立创 C 编号；按 C 编号查询后，必须核对返回的容值/阻值/封装/器件类型与需求一致，不一致即视为未命中。
```

---

## T1 待用户实测后再决定的项目

- **被动器件关键词格式**：`"100nF 0603"`、`"0603 100nF"`、`"贴片电容 100nF 0603"` 在嘉立创 `batchSearchDevices` 上的命中率尚未实测，需要嘉立创客户端在线。用户可在 TUI 中用 `eda_lib_search` 对这 3 种写法各查一次，把结果反馈后，再决定是否在 L2 中加入查询改写。
- **`item.szlcsc.com` 产品页能否直接取到正文**：需在 R3 后用 `eda_research(sourceUrl=...)` 实测一次。若返回空正文或反爬页，只保留其作为检索结果链接的用途，不做绕过。

---

## 交付检查单

- [ ] R1 分类修正 + attempts 诊断 + 两种 nextStep 文案 + 3 个单测
- [ ] R2 移除 DuckDuckGo + 注释/描述同步
- [ ] R3 白名单 + 单测（可选：`extraSourceDomains`）
- [ ] R4 型号 datasheet 优先 + 描述修改 + 单测
- [ ] R5、L3 提示词追加（保留现有测试断言的关键短语）
- [ ] L1 合并逻辑 + 单测
- [ ] L2 相关性闸门 + hint + 单测
- [ ] R6 README 说明
- [ ] 列出待用户运行的命令：`npm.cmd run typecheck`、`npm.cmd test`
- [ ] 标注边界：单测/类型检查属于**本地离线已证明**；真实 Bing 检索效果、嘉立创器件库命中率与 T1 两项属于**用户实机复核**

## 用户复测建议

用同一句需求「做一块锂电池供电的 555 呼吸灯板，要能 Type-C 充电」再跑一次，检查以下几点：
1. 是否还出现「网络不可用」；
2. `eda_research` 是否拿到 ti.com / szlcsc.com 的 TP4056、TLC555 资料；
3. 被动器件是否一次检索就命中，是否还有猜 C 编号的行为；
4. 研究阶段的思考长度与步数。
