# LinEDA 总体架构与分阶段实施方案

> **实现基线**：LinEDA `1.2.6`（应用包形态：基座由 `lincode` 运行时依赖提供，仓库内仅保留 EDA 领域代码与插件）。本文保留 Phase 0–6 的设计路线与验收目标。实际入口与当前实现见 [README](../README.md) 与 [docs/MIGRATION_PROGRESS.md](MIGRATION_PROGRESS.md)，客户端能力按实机结果验收。
> **基线参考**：
> - 上游框架：[muanlin/LinCode](https://github.com/muanlin/LinCode)（v1.4.1 初始基线，文档工具同步自 v1.4.4）
> - 工程格式：嘉立创EDA专业版 `.eprj3` 文件夹工程与 V3 日志记录规范（`easyeda-eprj3-format`）
> - 客户端桥接：嘉立创EDA专业版 / EasyEDA Pro 桌面客户端 CLI（`lceda-pro` / `easyeda-pro`，要求 `>= V4.1.94`）

---

## 1. 项目定位与核心工程原则

**LinEDA** 是基于 **LinCode** 微内核底座构建的本地 TypeScript **AI EDA Agent**，面向硬件设计全流程：从需求澄清、选型查库、原理图设计、PCB 布局布线、多级电气/规则/视觉自检，直至输出可交付给嘉立创EDA专业版复核与投产的 `.eprj3` 工程与制造文件。

### 1.1 四个核心工程原则

1. **牢固的基础框架 + 可插拔业务插件（LinCode 架构信条）**
   - 保持零第三方运行时依赖（仅依赖 Node.js `>= 24` 内置能力；开发期仅使用 `typescript` 与 `@types/node`）。
   - 严格执行四层单向依赖架构与零 `any` 静态/运行时边界校验，并由 `tests/contracts/architecture-boundaries.test.ts` 在 CI 中永久守卫。
   - 所有 EDA 外部资源（尤其是嘉立创EDA无头会话、子进程、临时目录、事件监听）均纳入 `PluginScope` 生命周期托管，确保异常退出、插件卸载与事务性热重载（`reload`）时零泄漏。

2. **职责三分：AI 做工程决策，离线引擎做确定性读写校验，客户端做原生执行**
   - **AI（硬件/Layout 工程师角色）**：负责架构拆解、器件选型、原理图功能分区与显式连线、PCB 分区/去耦/回流与关键走线规划、以及根据视觉截图和规则反馈迭代优化。
   - **离线 `.eprj3` 与校验引擎（确定性 TypeScript 代码）**：负责解析/构建 `.eprj3` 目录与 V3 日志记录、提供精确的引脚/焊盘几何查询、执行不依赖客户端的快速多级静态检查（格式/ERC/版面/意图/网表比对/本地 AABB DRC）。
   - **嘉立创EDA专业版 CLI（原生桌面引擎）**：负责官方系统库检索与真实封装/符号几何解析、网表与客户端 DRC 复核、铜皮区域填充与重建、画布高清 PNG 截图（输入给多模态模型视觉审查）、客户端自动布线/受控脚本执行、以及制造资料导出。

3. **增量编辑优先，严禁破坏已有手工成果**
   - 对已有 `.eprj3` 工程进行局部修改时，优先通过记录级（record-level）增量 patch 操作保留未授权修改的器件位置、板框与手工走线，不粗暴重建清空整板铜线。

4. **验证边界绝对透明**
   - 任何设计交付报告必须明确区分「本地离线引擎已证明」「客户端 CLI 已复核」与「仍需在嘉立创EDA桌面端人工复核」三类结论，禁止把本地 AABB 近似检查伪装为可投产放行。

### 1.2 吸收业界 AI-EDA 实战与学术失效分析的 7 条硬约束

对照开源 AI-EDA 生态（`easyeda-eprj3-skill`、`easyeda-agent`、`Konnect-EDA`、`atopile`、`tscircuit`）与 *PCB-Bench* / *PCBSchemaGen* 失效研究，本方案在 Phase 2–5 强制落入以下设计约束：

1. **官方库几何先行（根治引脚/极性/封装幻觉）**：凡真实 IC、连接器与极性器件（如 `USB-C` 合并焊盘、`SOT-223` 散热 tab、`LED0603`/`SMA` 极性差异），一律经 `eda-library` 拉取官方 `lib_Symbol.getGeometry` / `lib_Footprint.getGeometry` 并通过 `eda_geometry_query` 输出绝对坐标（`sheetAt`/`pcbAt`），禁止 AI 靠记忆猜引脚号或封装尺寸。
2. **写盘前连通性预检（根治静默断路）**：在 `eda-eprj3` 写盘前执行强制连通性门禁——每条导线端点必须精确落位引脚/节点/电源/端口，跨页同名网络每页必须存在显式端口，违例一次性带精确坐标报出。
3. **结构化修复线索 + 防震荡预算（填平 DRC 反馈粒度鸿沟）**：`eda-verify` 每条告警均输出结构化对象定位（规则码、冲突对象 A/B 的 ID/网络/坐标/包围盒、实测值 vs 阈值、最小安全偏移建议）；`eda-workflow` 对自动修复设置最大迭代上限与震荡检测（连续两轮错误不降即暂停汇报，禁止清空重写或放宽规则伪装通过）。
4. **视觉自检「规则为锚、VLM 为辅」（规避空间幻觉）**：全部硬性电气/几何规则 100% 由离线确定性引擎与客户端 DRC 判定；多模态 PNG 审图仅负责审查模块分块、文字遮挡、布局观感等高层可读性，并随截图附带精简结构化坐标摘要作为锚点。
5. **硬件暗知识显式化（Recipes + Design Intent）**：在 `.lineda/rules/` 与 `src/eda/design/` 沉淀典型硬件设计清单（如 Type-C `CC1`/`CC2` 必须各自独立 `5.1kΩ` 下拉、LDO 去耦容值与散热过孔、LED 限流校核），并在 `DesignSpec.intent` 显式建模由 Gate 4 自动检查。
6. **分层约束布局 + 写入后回读校验**：先锁定机械件/板框/安装孔/板边连接器 → 再排核心芯片与近端去耦 → 最后排外围件；每次写入后按旋转后的真实焊盘与轮廓回读校验出板框、器件重叠与同封装异网焊盘短路，且客户端操作严禁静默覆写 `locked` 器件。
7. **嘉立创EDA CLI 实机避坑规范**：冷启动必须先拉起 `lceda-pro --owner`（隐藏托盘模式）并配合桥接就绪指数退避重试；编辑器版本动态读取自 `doctor`/API；NC 引脚在客户端侧写入真实非连接叉，且对原理图→PCB 导入执行 0 封装空导入检测。

---

## 2. LinCode 底座选型与复用策略

### 2.1 集成方式对比（需用户确认）

| 维度 | 方案 A：同源移植 LinCode 内核至本仓（推荐） | 方案 B：将 `lincode` 作为 npm 依赖引入，本仓仅写插件包 |
| :--- | :--- | :--- |
| **零运行依赖约束** | 完全保持 `dependencies` 为空，与 LinCode 一致 | 需依赖 npm 发布或本地 `file:`/`workspace:` 链接 |
| **品牌与入口独立性** | 原生提供 `lineda` CLI、`.lineda/` 工作区目录、独立 `lineda/sdk` | CLI 名称、默认配置与帮助信息受上游宿主管控 |
| **Web UI 与核心契约扩展** | 可直接扩展 Web UI 侧边画布/网表/DRC 面板与 `src/contracts/services/eda.ts` | Web UI 扩展点受限于上游当前暴露的插槽 |
| **架构守卫一致性** | 本仓直接运行 `architecture-boundaries.test.ts` 守卫全仓四层边界 | 仅能校验插件包自身边界 |
| **上游同步成本** | 内核层（`src/runtime/*`、`src/core/*`、`src/model/*`）保持高内聚，可按模块 cherry-pick 同步上游演进 | 随 npm 版本升级自动同步 |

> **推荐结论**：采用 **方案 A（同源移植 LinCode 底座 + 保持核心层低耦合）**。在 Phase 1 将 LinCode 的微内核、模型层、工具治理层、存储上下文层、子代理与 TUI/Web UI 底座按需精简移植到 LinEDA，同时通过清晰的目录边界隔离 `src/eda/*` 与 `src/plugins/eda-*.ts`，确保未来向 LinCode 上游回流或从上游拉取内核更新都清晰可控。

### 2.2 拟复用的 LinCode 核心模块映射

| LinCode 板块 | 复用到 LinEDA 的核心价值 | 裁剪/适配说明 |
| :--- | :--- | :--- |
| **01 微内核与运行时** (`src/runtime/*`, `src/contracts/*`, `src/sdk.ts`) | `PluginRuntime`、`PluginScope`、DAG 拓扑装配、事务性 `reload`、事件总线 | 新增 `src/contracts/services/eda.ts` 与 EDA 领域事件 |
| **02 配置解析与 CLI** (`src/config/*`, `src/cli/headless.ts`) | YAML/JSON 配置合并、CLI 参数解析、Headless 批处理模式（适合自动化评审与 CI） | 默认配置切换为 `configs/eda-*.yaml`，支持 `.lineda/` |
| **04 多模型与多模态** (`src/model/*`) | DeepSeek / Anthropic / GLM / Xfyun / OpenAI 兼容端点流式输出 + **多模态图像输入** | **直接复用多模态附件通道**，把原理图/PCB PNG 截图喂给视觉模型做版面与布线自检 |
| **05 循环、上下文与轨迹** (`src/context/*`, `src/storage/trajectory-recorder.ts`) | Agent Loop、自动摘要压缩、项目记忆、执行轨迹记录 | 注入硬件设计规范记忆（板框/工艺/电源/规则约束） |
| **06 工具、策略与审批** (`src/tools/*`, `policy-*`, `approval-*`, `hooks`) | Schema 参数校验、`path-guard` 路径防逃逸、Readonly/Plan/Build 分级审批、Pre/Post Hook | 为 `.eprj3` 写盘、`lceda-pro invoke` 自定义脚本与制造导出配置强制审批级别 |
| **08 会话与存储** (`src/storage/*`, `session-manager`) | JSONL 持久化、会话分叉（Fork，适合对比多种布局/选型方案） | 支持按方案分叉对比不同 PCB 布局或器件选型 |
| **09–11 TUI / 子代理 / Web UI** (`cli-tui`, `subagent`, `web`) | 终端交互、多角色子代理并发预算、零构建静态 Web UI + SSE 实时流 | 扩展 Web UI 侧边 EDA 工程/截图/网表/DRC 面板；按需接入文档工具等框架插件 |

---

## 3. 总体分层架构与 EDA 契约设计

沿用 LinCode 四层单向依赖约束，将全部 EDA 领域算法收口至可复用领域库 `src/eda/*`，将所有工具、斜杠命令、会话托管与事件联动收口至可插拔业务插件 `src/eda/plugins/*`。

> **形态说明（1.2.0 起）**：下图为设计期的仓库内分层布局。迁移完成后，第 1/2 层与通用底座库、底座插件均由 `lincode` 运行时依赖提供（公开入口 `lincode/sdk`、`lincode/host`、`lincode/workspace`、`lincode/documents`），仓库内不再保留框架副本；EDA 插件经 `lineda/eda/plugins/*` 包子路径由宿主装配。分层约束本身不变。

```mermaid
flowchart TD
  subgraph Core["1. Core / Harness 基础内核层（零业务依赖）"]
    Shared["src/core/shared/*<br/>package-root / path-guard / yaml-parser"]
    Contracts["src/contracts/*<br/>plugin / model / tool / events / services/core + eda"]
    Runtime["src/runtime/*<br/>PluginRuntime / PluginScope / EventBus / DependencyGraph"]
    SDK["src/sdk.ts<br/>唯一面向插件的公共出口"]
  end

  subgraph App["2. 组合根与应用装配层"]
    Bootstrap["src/bootstrap.ts + src/catalog.ts<br/>配置合并 / 内置插件目录 / lineda CLI"]
    Config["src/config/* + src/diagnostics/doctor.ts"]
  end

  subgraph Domain["3. 可复用领域能力库（按职责拆解）"]
    BaseLibs["通用底座库<br/>src/model/* · src/tools/* · src/storage/*<br/>src/context/* · src/subagent/* · src/web/*"]
    EdaLibs["EDA 领域能力库<br/>src/eda/eprj3/* · src/eda/design/*<br/>src/eda/verify/* · src/eda/cli/*"]
  end

  subgraph Plugins["4. 可插拔业务插件层（严格禁止跨插件直接导入）"]
    BasePlugins["通用底座插件<br/>model-* · agent-loop · tools · policy-*<br/>session-* · subagent · cli-tui · web-ui"]
    EdaPlugins["EDA 领域插件<br/>eda-eprj3 · eda-verify · eda-cli<br/>eda-library · eda-manufacture · eda-workflow · eda-web-panel"]
  end

  Runtime --> Contracts
  Runtime --> Shared
  SDK --> Contracts
  SDK --> Runtime
  Bootstrap --> Runtime
  Bootstrap --> Config
  Bootstrap --> BasePlugins
  Bootstrap --> EdaPlugins
  BasePlugins --> SDK
  BasePlugins --> BaseLibs
  EdaPlugins --> SDK
  EdaPlugins --> EdaLibs
  EdaLibs --> Contracts
  EdaLibs --> Shared
  BaseLibs --> Contracts
  BaseLibs --> Shared
```

### 3.1 强制架构不变量（Phase 1 起由测试自动守卫）

1. `src/contracts/**` 严禁依赖契约层外部模块；
2. `src/core/**` 严禁依赖业务实现；
3. `src/runtime/**` 仅允许依赖 `runtime/`、`contracts/`、`core/`；
4. `src/eda/**` 仅允许依赖 `eda/`、`contracts/`、`core/`，严禁反向依赖 `plugins/` 或 `runtime/`；
5. `src/plugins/<A>` 严禁直接导入 `src/plugins/<B>`，插件间协作只能经 `src/contracts/services/eda.ts` 中的 `ServiceKey` 与 `EventBus` 完成；
6. `src/**` 全仓保持 `0` 处 `any`。

### 3.2 新增 EDA 核心 `ServiceKey`（`src/contracts/services/eda.ts`）

```mermaid
flowchart LR
  subgraph EdaFoundation["EDA 基础服务层"]
    Eprj3["Eprj3EngineServiceKey<br/>(eda-eprj3)"]
    Cli["JlcCliServiceKey<br/>(eda-cli)"]
  end

  subgraph EdaCapability["EDA 领域能力层"]
    Verify["EdaVerifyServiceKey<br/>(eda-verify)"]
    Lib["EdaLibraryServiceKey<br/>(eda-library)"]
    Mfg["EdaManufactureServiceKey<br/>(eda-manufacture)"]
  end

  subgraph EdaExperience["EDA 编排与交互层"]
    Workflow["EdaWorkflowServiceKey<br/>(eda-workflow)"]
    Panel["EdaWebPanel<br/>(eda-web-panel)"]
  end

  Verify --> Eprj3
  Lib --> Cli
  Mfg --> Cli
  Mfg --> Eprj3
  Workflow --> Eprj3
  Workflow --> Verify
  Workflow -.-> Cli
  Workflow -.-> Lib
  Workflow -.-> Mfg
  Panel -.-> Eprj3
  Panel -.-> Verify
  Panel -.-> Cli
```

| ServiceKey | 提供插件 | 核心契约能力 |
| :--- | :--- | :--- |
| `Eprj3EngineServiceKey` | `eda-eprj3` | 解析 `.eprj3` 目录与文档树、提取原理图/PCB 几何坐标与网表结构、基于 `DesignSpec` 执行 `--plan` 预检与构建、对已有工程执行记录级增量 patch |
| `EdaVerifyServiceKey` | `eda-verify` | 执行 Format / ERC / Layout Lint / Design Intent / Netlist Audit / Local DRC 五级离线检查，输出统一结构化问题清单（规则码、严重度、定位坐标、修复提示） |
| `JlcCliServiceKey` | `eda-cli` | 探测 `lceda-pro` / `easyeda-pro` 与版本门禁（`>= 4.1.94`）、拉起隐藏桥接（`--owner`）、管理受 `PluginScope` 托管的无头会话（`open --headless true` / `invoke` / `session.close`） |
| `EdaLibraryServiceKey` | `eda-library` | 按关键词或 LCSC 料号检索系统库器件、获取官方符号引脚表与封装焊盘几何、提供工作区级本地只读缓存避免重复查询 |
| `EdaManufactureServiceKey` | `eda-manufacture` | 调度客户端网表提取、客户端 `sch_Drc.check`、铜皮铺铜创建与填充重建、原理图/PCB PNG 截图渲染、Gerber/BOM/坐标文件导出与交付报告汇总 |
| `EdaWorkflowServiceKey` | `eda-workflow` | 编排「需求结构化 → 选型查脚 → 原理图布局连线 → 预检修复 → PCB 布局布线 → 视觉与 DRC 复核 → 交付报告」状态机与多角色子代理协同 |

### 3.3 新增 EDA 领域事件（`src/contracts/events.ts`）

- `eda:project:loaded` / `eda:project:changed`：工程加载或写入完成，携带工程路径、受影响文档列表与修订摘要；
- `eda:verify:completed`：离线或客户端规则检查完成，携带分级计数与问题摘要，供 TUI 状态栏与 Web 面板实时刷新；
- `eda:cli:session:opened` / `eda:cli:session:closed`：嘉立创EDA无头会话生命周期观测事件；
- `eda:render:captured`：原理图或 PCB 高清 PNG 截图生成完成，可自动附加为多模态审图产物。

---

## 4. `.eprj3` 离线工程引擎设计（`src/eda/eprj3/*` & `src/eda/design/*`）

### 4.0 行业 AI-EDA 实战经验吸收（贯穿 Phase 2–6 硬性约束）

综合调研 `easyeda-eprj3-skill`、`easyeda-agent`、`kicad-mcp-pro`/`Konnect-EDA`、`atopile`/`tscircuit` 与学术界 *PCB-Bench*/*PCBSchemaGen* 失效分析，将以下 7 条实战经验固化为 LinEDA 的硬性设计约束：

1. **官方库几何先行（杜绝引脚/极性/封装幻觉）**：凡真实 IC、连接器、极性器件（如 USB-C 合并焊盘、SOT-223 散热 tab、LED/SMA 二极管阴极方向），优先由 `eda-library` 拉取官方 `lib_Symbol.getGeometry` / `lib_Footprint.getGeometry`，并在布局/连线前强制经 `eda_geometry_query` 读取真实引脚/焊盘绝对坐标，严禁凭记忆猜脚位。
2. **写盘前连通性预检（根治静默断路）**：在写入 `.eprj3` 前强校验每条导线端点精确吸附引脚/节点/电源/端口、跨页同名网络每页均存在显式端口，违例一次性带精确坐标报出，避免生成“能打开但悄悄断路”的工程。
3. **结构化修复线索 + 防震荡预算（填平 DRC 反馈粒度鸿沟）**：`eda-verify` 每条问题输出结构化 JSON（规则码、冲突双方 ID/网络/坐标/包围盒、实测值 vs 阈值、最小位移/修改建议）；`eda-workflow` 内置迭代上限与震荡检测，连续两轮违规未收敛时立即中止并汇报阻塞原因。
4. **规则为锚、VLM 审图为辅（规避视觉空间幻觉）**：硬性电气/几何指标 100% 由离线确定性引擎与客户端 DRC 裁决；多模态 PNG 审图专注版面分块、文字遮挡与布局观感，并附带结构化坐标摘要作为锚点。
5. **硬件暗知识（Dark Knowledge）显式化**：通过 `DesignSpec.intent` 与 `.lineda/rules/` 电路配方固化隐性数据手册规则（如 USB-C 的 CC1/CC2 必须各自独立 5.1kΩ 下拉到 GND、LDO 去耦电容紧贴与散热焊盘处理、LED 限流校核）。
6. **分层约束布局 + 写入后回读校验**：先锁定硬约束件（板框、安装孔、板边连接器）→ 核心芯片与近端去耦 → 外围件；写入后按旋转后真实轮廓回读检查出板框（`D014`）、重叠（`D013`）与同封装异网短路，且严禁客户端自动布局静默覆写 `locked` 器件。
7. **嘉立创EDA CLI 实机避坑规范**：冷启动必须先拉起 `lceda-pro --owner` 隐藏托盘并带桥接就绪指数退避重试；版本号一律动态取自 `doctor`/API；NC 引脚在客户端写入真实非连接标记（`sch_PrimitivePin.modify`），并对原理图→PCB 导入做 0 封装空导入诊断。

### 4.1 真实目录结构与 V3 日志格式解析

`.eprj3` 文件夹工程采用明文 JSON + 行式日志记录格式，天然适合 Git Diff 与程序化增量编辑：

```text
MyBoard/                          # 工程根目录
├── MyBoard.eprj3                 # 工程索引与元数据
├── sch/                          # 原理图目录
│   └── <SchematicTitle>/
│       ├── <SheetTitle>.esch2    # 原理图图页源码（含嵌入 SYMBOL/DEVICE 文档）
│       ├── <SchematicTitle>.ecfg # 原理图设计规则与配置
│       └── <SchematicTitle>.evar # 装配变量数据
├── pcb/
│   └── <PcbTitle>.epcb2          # PCB 源码（含嵌入 FOOTPRINT 文档、板框、走线、过孔、铺铜）
└── panel/
    └── <PanelTitle>.epan2        # 拼板源码（可选）
```

源码文件（`.esch2` / `.epcb2` / `.epan2`）由若干条记录组成，每条记录采用双段 JSON 格式：

```text
{"type":"DOCHEAD","ticket":534}||{"docType":"SCH_PAGE",...}|
{"type":"META","ticket":536,"id":"META"}||{"title":"P1",...}|
{"type":"COMPONENT","ticket":110,"id":"e6fdad57320a09f7"}||{"x":300,"y":-440,"rotation":90,...}|
{"type":"ATTR","ticket":111,"id":"attr-1"}||{"key":"Designator","value":"R1","parentId":"e6fdad57320a09f7",...}|
{"type":"WIRE","ticket":1858,"id":"e3715"}||{"line":[[300,-440],[420,-440]],...}|
```

引擎解析器（`src/eda/eprj3/log-codec.ts`）需严格做到：
1. **无损往返（Round-trip Safe）**：保留未修改记录的原始字段、顺序与 `ticket` 编号，仅对新增/变更记录分配单调递增的 `ticket`，确保对已有工程做增量 patch 时不引入无关 Diff。
2. **多文档切片模型**：单文件内按 `DOCHEAD` 切分主文档（`SCH_PAGE` / `PCB`）与嵌入式子文档（`SYMBOL` / `DEVICE` / `FOOTPRINT`），建立 `docUuid -> DocumentAst` 与 `recordId -> RecordNode` 双索引。
3. **特殊器件一等公民建模**：
   - 电源符号（`docType: 18`）：`DeviceName: null`，通过 `Name` + `Global Net Name` 绑定全局网络，方向严格遵循 Y-up 约定（VCC 朝上、GND 朝下）；
   - 网络端口（`docType: 19`）：非独立 `PORT` 记录，而是特殊 `COMPONENT` 块，朝向随出线 stub 旋转，文字标签置于 port 实体外侧避免压脚。

### 4.2 双尺度坐标系与强类型单位守卫

为彻底杜绝 AI 或代码混用原理图与 PCB 尺度，在 `src/eda/eprj3/units.ts` 中使用 TypeScript Branded Types 强约束单位：

| 作用域 | 类型标识 | 坐标系与单位 | 旋转约定 | 典型参考 |
| :--- | :--- | :--- | :--- | :--- |
| 原理图图页与符号 (`SCH_PAGE` / `SYMBOL`) | `SheetUnit` | Y 轴向上，`1 unit = 10 mil`（`0.01 inch`） | 逆时针（CCW）为正（度） | A4 图框 `1170 × 825` units（`11700 × 8250 mil`） |
| PCB 与封装 (`PCB` / `FOOTPRINT`) | `PcbMil` | 物理 `mil`（提供 `mmToMil` / `milToMm` 显式换算） | 逆时针（CCW）为正（度） | 常见走线 `6–10 mil`、板框按 `mm` 输入自动转 `mil` |

- 任何坐标变换（`symbolPinToSheet`、`footprintPadToPcb`）仅接受匹配单位的品牌类型，编译期即拦截尺度混用错误。
- **已知物理边界显式标记**：底层贴装器件的焊盘镜像坐标若未经过客户端完整变换，离线校验报告中显式标记「存在底层器件，以客户端真实 DRC 为准」。

### 4.3 结构化中间表示（`DesignSpec`）与增量编辑

在工程目录下支持可选的声明式设计规范文件（例如 `design.spec.json`），将 AI 的设计决策沉淀为可审计、可版本化的结构化数据：

1. **电路逻辑层（`circuit`）**：电源轨定义、功能模块清单、器件清单（`ref` / `value` / `lcsc` / `device` / `footprint`）、目标网表、设计意图声明（分压比+参考电压、差分对、关键去耦电容、禁布区、制造能力约束）。
2. **原理图几何层（`sch`）**：分图页布局、符号显式坐标与旋转、显式正交导线、电源/地符号落点、跨页端口落点。
3. **PCB 物理层（`pcb`）**：板框、层数、安装孔/锁定结构件坐标、器件显式摆放坐标、铺铜区域规划、以及**三选一布线策略**：
   - **路径 ①（首选，可复现）**：在 `pcb.tracks` / `pcb.vias` 中显式声明每段走线的层、线宽、折点与过孔；
   - **路径 ②（客户端自动布线）**：经 `eda-cli` 调用 `pcb_Document.autoRouting` 并保存；
   - **路径 ③（受控脚本布线）**：由 AI 编写只读焊盘查询 + 创建走线/过孔的受控 JS 脚本，经 `PolicyService` 审批后在客户端会话执行。
   - 无论采用哪条路径，完成后均强制执行统一本地 DRC（routed 模式）+ 网表审计，且若使用 ②/③ 需明确提示用户同步状态以免重建覆写。

工程构建先暂存并回读，再替换 `.eprj3` 清单和工程目录项。`overwrite=false` 时目标已有工程会直接返回冲突，`auto` 和 `client` 均要求客户端绘制和保存成功方可发布。SDK 的增量 Patch 发布前核对原文档内容，失败时尝试恢复已替换的文件。若回滚遇到冲突，错误包含恢复文件所在位置。

客户端工程使用校验过内容摘要的独立副本发布。发布失败时保留已验证的客户端成果和发布凭据，`eda_project_retry_publish` 仅对原目标重试。若暂存内容或原目标已发生改动，拒绝覆盖。

---

## 5. 嘉立创EDA专业版 CLI 桥接与安全治理（`src/eda/cli/*`）

### 5.1 二进制探测与环境门禁

`src/eda/cli/locator.ts` 按以下优先级探测可执行文件：
1. 工具配置或 CLI 参数显式指定的路径；
2. 环境变量 `LCEDA_PRO_CLI` / `EASYEDA_PRO_CLI`；
3. 系统 `PATH` 中的 `lceda-pro` / `easyeda-pro`；
4. 平台标准安装目录（Windows `Program Files` / `AppData\Local`，macOS `/Applications`，Linux `/opt`）。

启动前强制执行 `doctor` 健康检查与版本门禁：
- 低于 **V4.1.94** 或本地桥接不可用时，返回结构化诊断错误（含明确升级或排查指引），不静默降级或盲目注入脚本。
- 若客户端未运行，以隐藏模式（`--owner`）在后台拉起桥接服务，避免批处理生成阶段频繁弹出完整 GUI 窗口；仅在用户主动调用「在客户端打开预览」时打开可见窗口。

### 5.2 `PluginScope` 托管的无头会话池

```mermaid
sequenceDiagram
  participant Tool as EDA Tool / Workflow
  participant Policy as PolicyService + ApprovalPort
  participant Cli as JlcCliService (PluginScope)
  participant Proc as lceda-pro CLI Bridge

  Tool->>Policy: 校验操作权限 (open / invoke / export)
  Policy-->>Tool: allow / approved
  Tool->>Cli: withHeadlessSession(projectDir, fn)
  Cli->>Proc: execFile(cliBin, ["open", "--path", eprj3Path, "--headless", "true"])
  Proc-->>Cli: JSON { sessionId }
  Cli->>Cli: 注册至 activeSessions 与 scope.onDispose 兜底表
  Cli->>Proc: execFile(cliBin, ["invoke", "--session", sessionId, "--code", script])
  Proc-->>Cli: JSON result
  Note over Cli,Proc: finally 分支或 PluginScope 销毁 / AbortSignal 触发
  Cli->>Proc: execFile(cliBin, ["session.close", "--session", sessionId])
  Cli-->>Tool: 结构化结果或错误
```

**安全与可靠性硬约束**：
- **零 Shell 注入**：全程使用 `node:child_process` 的 `execFile` / `spawn`（`shell: false`）传递参数数组，绝不拼接命令行字符串。
- **路径守卫**：所有传入 CLI 的工程路径、脚本路径、导出目录一律经 `src/core/shared/path-guard.ts` 校验，阻断越界目录与符号链接逃逸。
- **API 查证防幻觉**：封装 `doc api --class-name <Name>` 查询工具，支持 AI 在编写扩展脚本前即时查询官方 Extension API 签名，杜绝凭空编造方法名。
- **分级审批治理**：
  - `Readonly`（免审批）：`doctor`、器件库检索、`doc api`、只读几何/网表查询、离线规则校验；
  - `Plan / Build`（按模式审批）：创建/修改 `.eprj3`、执行客户端铺铜/自动布线/截图渲染；
  - `High Risk`（默认强制人工确认）：通过 `invoke` 执行自定义脚本、覆写已有工程关键结构、导出制造投产文件（Gerber/BOM/CPL）。

### 5.3 核心客户端 API 映射清单

| LinEDA 能力 | 对应 `lceda-pro` CLI / Extension API | 归属服务 |
| :--- | :--- | :--- |
| 环境与版本诊断 | `doctor` | `JlcCliServiceKey` |
| API 文档即时查询 | `doc api --class-name <Name>` | `JlcCliServiceKey` |
| 器件关键字 / LCSC 料号搜索 | `lib_Device.search` / `lib_Device.searchByProperties` | `EdaLibraryServiceKey` |
| 官方符号引脚与封装焊盘几何 | `lib_Symbol.getGeometry` / `lib_Footprint.getGeometry` | `EdaLibraryServiceKey` |
| 原理图网表导出与客户端 DRC | `sch_ManufactureData.getNetlistFile` / `sch_Drc.check` | `EdaManufactureServiceKey` |
| 原理图与 PCB 画布高清截图 | `sch_ManufactureData.getPngFile` / `dmt_EditorControl.getCurrentRenderedAreaImage` | `EdaManufactureServiceKey` |
| 铺铜区域创建与填充重建 | `pcb_PrimitivePour.create` + `rebuildCopperRegion` | `EdaManufactureServiceKey` |
| 客户端自动布线与自定义布线 | `pcb_Document.autoRouting` / `pcb_PrimitivePad.getAll` + `pcb_PrimitiveLine.create` + `pcb_PrimitiveVia.create` | `EdaManufactureServiceKey` |
| 制造文件导出（Gerber/BOM/CPL） | 客户端原生导出 API（Phase 5 对齐目标客户端版本实测验证后固化） | `EdaManufactureServiceKey` |

---

## 6. 五级离线校验门禁与多模态视觉自检闭环

### 6.1 五级确定性离线校验引擎（`src/eda/verify/*`）

所有规则均在纯 TypeScript 离线环境中运行（无需启动客户端、毫秒级反馈、确定性可单测）：

| 门禁层级 | 规则码范围 | 核心校验内容 |
| :--- | :--- | :--- |
| **Gate 1：Format Gate** | `F001–F006` | `.eprj3` 工程索引合法性、日志记录双段 JSON 语法、UUID 引用闭环、图页/PCB 必填头记录 |
| **Gate 2：ERC（电气规则）** | `E001–E007` | 悬空引脚、单点网络、电源/地短路与命名冲突、跨页同名导线缺少端口、NC 引脚误连、引脚未落导线端点 |
| **Gate 3：Layout Lint（原理图版面）** | `L001–L010` | 符号外框重叠、导线穿越符号本体、文字标签压线/遮挡引脚、电源/地符号朝向反向、标号缺失或重复 |
| **Gate 4：Design Intent（设计意图）** | `I001–I008` | 有极性器件（电解电容/LED/二极管）方向核对、电源去耦电容与 IC 电源脚拓扑连通性、电阻分压比与参考电压验证、差分对成对存在性 |
| **Gate 5：Netlist Audit & Local DRC** | `N001–N004`, `D001–D014` | `DesignSpec` ↔ 原理图 ↔ PCB 逐脚全量网表比对；最小线宽、线间距、焊盘间距、板边安全距、过孔钻孔/环宽与跨层连通、丝印压焊盘、锐角走线（`< 45°`）、器件外框重叠与出板框（AABB 近似）、未布通飞线检测 |

### 6.2 多模态视觉自检与迭代修复闭环

结合 LinCode 原生支持的多模态附件通道，形成 **「结构化规则校验 + 视觉审图」双保险闭环**：

```mermaid
flowchart LR
  Design["AI 生成/修改 DesignSpec<br/>与显式几何"] --> Plan["离线预检与写盘<br/>eda-eprj3"]
  Plan --> OfflineGate["五级离线门禁<br/>Format/ERC/Lint/Intent/DRC"]
  OfflineGate -->|有错误| Fix1["返回结构化规则码与坐标<br/>AI 定点修复"]
  Fix1 --> Plan
  OfflineGate -->|离线全绿| ClientCheck["客户端无头复核<br/>网表 + sch_Drc + 铺铜 + PNG 截图"]
  ClientCheck --> Vision["多模态视觉自检<br/>审视拥塞/丝印遮挡/分区/美观度"]
  Vision -->|发现布局或视觉缺陷| Fix2["AI 输出局部增量调整建议"]
  Fix2 --> Plan
  Vision -->|审查通过| Deliver["输出透明验证报告<br/>与制造资料 / 可见打开预览"]
```

### 6.3 交付报告中的强制边界声明模板

每次完成设计或评审，系统自动汇总并随结果输出双栏边界表：
- **已验证（具工具证据）**：离线 Format / ERC / Layout Lint / Intent / 逐脚网表审计 / 本地 AABB DRC；客户端 `sch_Drc.check` / 客户端网表 / 铺铜重建结果 / 高清 PNG 视觉自检。
- **未验证（必须交由嘉立创EDA客户端与硬件工程师复核）**：客户端完整 PCB 制造 DRC（阻抗规则、差分规则、生产公差）、铺铜实际孤岛与散热焊盘连接细节、叠层参数与特征阻抗、SI/PI/EMC、热仿真、3D 结构干涉与底层器件精准镜像 DRC。

交付报告默认启用 D011，分别列出原理图和 PCB 的客户端 DRC 结果。离线几何 PNG 为预览，客户端截图按来源单独计数。最近一次制造导出仅代表当次请求，任一请求项缺失时报告列出缺项。分块数据通过长度校验后才发布文件。

---

## 7. EDA 插件矩阵、工具与交互面规划

### 7.1 7 个职责单一的 EDA 业务插件

| 插件 ID | 源码入口 | 注册工具 / 命令示例 | 依赖服务 | 审批级别 |
| :--- | :--- | :--- | :--- | :--- |
| `eda-eprj3` | `src/plugins/eda-eprj3.ts` | `eda_project_inspect`, `eda_geometry_query`, `eda_design_plan`, `eda_project_build`, `eda_project_copy` | `ToolRegistryKey`, `PolicyServiceKey` | 读：Readonly；写：Build |
| `eda-verify` | `src/plugins/eda-verify.ts` | `eda_verify_all`, `eda_verify_erc`, `eda_verify_netlist`, `eda_verify_drc` | `Eprj3EngineServiceKey`, `ToolRegistryKey` | Readonly |
| `eda-cli` | `src/plugins/eda-cli.ts` | `eda_cli_doctor`, `eda_cli_doc_api`, `eda_cli_open_preview`, `eda_cli_invoke`；命令 `/eda-doctor` | `ToolRegistryKey`, `PolicyServiceKey`, `CommandRegistryKey` | 诊断只读；`invoke` 需人工审批 |
| `eda-library` | `src/plugins/eda-library.ts` | `eda_lib_search`, `eda_lib_pins`, `eda_lib_footprint` | `JlcCliServiceKey`, `ToolRegistryKey` | Readonly |
| `eda-manufacture` | `src/plugins/eda-manufacture.ts` | `eda_client_netlist`, `eda_client_drc`, `eda_pcb_pour`, `eda_pcb_autoroute`, `eda_render_screenshot`, `eda_export_mfg` | `JlcCliServiceKey`, `Eprj3EngineServiceKey`, `ToolRegistryKey` | 截图/DRC：Plan；铺铜/布线/导出：Build/审批 |
| `eda-workflow` | `src/plugins/eda-workflow.ts` | `/eda-new`, `/eda-review`, `/eda-verify`, `/eda-deliver`；编排多角色子代理（原理图/PCB/评审） | `Eprj3EngineServiceKey`, `EdaVerifyServiceKey`, `SubagentServiceKey`（可选） | 按子步骤委派 |
| `eda-web-panel` | `src/plugins/eda-web-panel.ts` | 扩展 Web UI REST/SSE 端点与侧边面板（工程树、原理图/PCB 截图查看、BOM/网表、ERC/DRC 分级筛选） | `WebServerServiceKey`, `Eprj3EngineServiceKey`, `EdaVerifyServiceKey` | 只读展示 + 审批联动 |

### 7.2 多角色 Subagent 协作模式（复用 LinCode `subagent`）

复杂板卡设计时，主 Agent 可按职责编排隔离预算的子代理：
- **原理图工程师子代理**：只负责器件选型确认、符号引脚核对、原理图功能块布局连线与 ERC/Layout Lint 清零；
- **PCB Layout 工程师子代理**：基于锁定网表、机械边界与工艺规则，负责器件摆放、关键路径布线、铺铜规划与本地 DRC 清零；
- **硬件独立评审员子代理（只读权限）**：无法修改工程文件，仅运行全量离线校验 + 审阅客户端高清截图，输出独立审查意见清单与风险评级。

---

## 8. 分阶段实施路线图（Phase 0 – Phase 6）

每个阶段均遵循「先纵向闭环、再横向扩展」原则，必须通过全量 `typecheck`、`build`、`test` 与架构边界守卫后方可进入下一阶段：

| 阶段 | 目标与核心交付物 | 验收门禁 |
| :--- | :--- | :--- |
| **Phase 0** | 基础工程脚手架（`package.json`、`tsconfig*.json`、`scripts/build.mjs`、`src/version.ts`、`src/core/shared/package-root.ts`）、开发/协作/CI 规范与本方案文档 | 方案获用户确认；`typecheck` / `build` / `version.test.ts` 通过 |
| **Phase 1：LinCode 底座接入** | 移植 LinCode 微内核（`src/runtime/*`、`src/contracts/*`、`src/core/shared/*`、`src/sdk.ts`）、配置与 `lineda` CLI、多模型/多模态层、工具治理与审批、会话/上下文/子代理、TUI 与 Web UI 基础骨架；启用 `tests/contracts/architecture-boundaries.test.ts` 与 `plugin-runtime.test.ts` | `lineda --version` 可运行；Mock 配置下 TUI/Web/Headless 跑通；架构边界测试与零 `any` 守卫 100% 通过 |
| **Phase 2：`.eprj3` 离线引擎** | 实现 `src/eda/eprj3/*`（目录加载、V3 双段日志无损编解码、`SCH_PAGE`/`PCB`/`SYMBOL`/`FOOTPRINT` 模型、双尺度强类型坐标变换）、`src/eda/design/*`（`DesignSpec` 校验与构建器）、`eda-eprj3` 插件 | 基于合成 `.eprj3` 夹具的单测覆盖解析、无损回写、增量 patch、引脚/焊盘坐标提取与单位守卫 |
| **Phase 3：嘉立创EDA CLI 与器件库** | 实现 `src/eda/cli/*`（二进制探测、`doctor` 版本门禁 `>= 4.1.94`、`--owner` 后台桥接、`PluginScope` 托管无头会话、`invoke` 参数安全封装）、`eda-cli` 与 `eda-library` 插件（含本地缓存） | Mock CLI 进程单测覆盖超时/崩溃/热重载会话零泄漏与路径越界拦截；用户本机 `lceda-pro doctor` 与 LCSC 查件实机联调通过 |
| **Phase 4：五级离线校验引擎** | 实现 `src/eda/verify/*`（Format Gate、ERC `E001–E007`、Layout Lint `L001–L010`、Design Intent `I001–I008`、Netlist Audit、Local DRC `D001–D014`）与 `eda-verify` 插件 | 正反例合成夹具测试覆盖全部规则码，误报/漏报可控，返回精确坐标与修复提示 |
| **Phase 5：制造交付、视觉自检与工作流** | 实现 `eda-manufacture`（客户端网表/DRC、铺铜重建、PNG 截图、自动/脚本布线桥接、制造文件导出）与 `eda-workflow`（全流程状态机、默认决策表、冻结决策账本、预检/布线收敛守卫、隔离只读独立评审、多模态视觉自检闭环、三角色协同、双栏透明验证报告） | 端到端集成测试（Mock 模型 + Mock CLI）跑通完整闭环；用户实机完成典型小板（如 USB-C 电源/串口板）端到端生成并在嘉立创EDA中打开验证 |
| **Phase 6：Web UI EDA 面板与评测发布** | 实现 `eda-web-panel`（零构建原生 HTML/CSS/JS 工程树、截图缩放查看、网表/BOM 检索、ERC/DRC 分级高亮面板）、典型电路基准评测套件、完整文档体系（`docs/modules/*`）与打包发布检查 | Web UI 端到端测试与 XSS/Token 安全测试通过；`npm pack --dry-run` 干净；首版正式里程碑发布 |

---

## 9. 已确认的关键设计决策

以下 4 项核心决策已于 Phase 0 评审确认，将作为 Phase 1–6 的实施基线：

1. **LinCode 底座集成方式**：已选定 **方案 A** —— 同源移植 LinCode `v1.4.1` 核心底座至本仓，保持零第三方运行时依赖与完全独立的 `lineda` CLI / `lineda/sdk` / Web UI 扩展能力。
2. **框架接入范围**：移植微内核、多模型（含多模态）、工具治理/审批/Hook、基础文件/搜索/Shell 工具、MCP 客户端、会话/压缩/轨迹、子代理、TUI 与 Web UI。文档插件 `tool-document` 及其文档工具同步自 [LinCode v1.4.4](https://github.com/muanlin/LinCode/commit/df8e649f402eca4bc063fbff6c9ff43fa6df6743)。EDA 预设通过 `read_document` 读取本地 PDF，`eda_research` 直连得到 PDF 时复用框架内置解析器。
3. **本机嘉立创EDA专业版验证环境**：本机已安装支持 `lceda-pro` CLI 的嘉立创EDA专业版客户端，Phase 3/5 支持实机联调；同时全部自动化单测与集成测试保持纯离线 Mock 确定性。
4. **Phase 5 首个实机验收样板电路**：**Type-C 5V 转 3.3V LDO 电源模块**（双层板，涵盖 USB-C 接口、CC 下拉电阻、LDO 稳压、输入/输出去耦电容、电源指示 LED 与排针输出）。
