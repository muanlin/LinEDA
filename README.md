# LinEDA

基于 **LinCode**「牢固的基础框架 + 可插拔的业务插件」理念构建的本地 TypeScript **AI EDA Agent**，面向 **嘉立创EDA专业版 CLI（`lceda-pro` / `easyeda-pro`）** 与 **`.eprj3` 文件夹工程格式**，覆盖原理图设计、PCB 布局布线、多级电气与规则校验、多模态视觉自检与制造文件导出全流程。

> **当前版本：1.2.5**。LinEDA 以「应用包 + LinCode 运行时依赖」形态发布：唯一运行时依赖为 `lincode`，八个 EDA 插件经 `lineda/eda/plugins/*` 公开子路径由 LinCode 宿主装配。两套 TUI 配置通过 [LinEDA Logo 插件](src/tui/plugins/logo.ts) 加载欢迎页标志。已提供 `.eprj3` 离线引擎、嘉立创EDA CLI 桥接、六项离线校验、制造导出与 Web EDA 面板。可用样板见 [基准目录](docs/benchmarks/README.md) 与 [Type-C LDO 基准](examples/08-typec-ldo-benchmark/design.spec.json)，客户端和制造交付结果按每次运行的证据验收。

## 核心设计理念

1. **LinCode 运行时 + EDA 应用插件**：基座（微内核、模型、工具、策略、TUI/Web UI）由 `lincode` 依赖提供；本仓库只保留 EDA 领域代码，沿用 Node.js >= 24、严格 TypeScript（零 `any`）、四层单向依赖边界与 `PluginScope` 时空可组合生命周期管理。
2. **AI 决策 + 离线确定性引擎 + 客户端原生执行**：
   - **AI** 以资深硬件与 PCB Layout 工程师角色负责功能分区、原理图拓扑与 PCB 布局布线规划；
   - **离线 `.eprj3` 引擎与校验引擎** 负责双尺度几何提取、规范化增量写盘、ERC、版面检查、设计意图核对、原理图↔PCB 逐脚网表审计与本地 AABB DRC；
   - **嘉立创EDA专业版 CLI（`>= V4.1.94`）** 负责官方器件库检索与几何解析、客户端网表/DRC 复核、铺铜重建、画布 PNG 截图（供多模态模型视觉自检）以及 Gerber / BOM / 坐标文件导出。
3. **验证边界透明**：任何结果均清晰区分「本地离线校验已证明」与「嘉立创EDA客户端必须复核（真实 DRC、铺铜孤岛、叠层阻抗、SI/PI、3D 干涉）」，绝不以本地检查替代投产放行。

## 目录规划与当前状态

| 路径 | 说明 | 当前状态 |
| :--- | :--- | :--- |
| [docs/DESIGN_PROPOSAL.md](docs/DESIGN_PROPOSAL.md) | 总体架构设计、LinCode 复用策略、EDA 契约与 Phase 0–6 实施路线 | 已确认 |
| [GEMINI.md](GEMINI.md) / [AGENTS.md](AGENTS.md) / [CONTRIBUTING.md](CONTRIBUTING.md) | 上下文路由、严格编码约束、验证分工与版本化提交规范 | 已完成 |
| [deps/lincode-1.4.7.tgz](deps) / [src/sdk.ts](src/sdk.ts) | LinCode 运行时依赖（微内核、模型、工具、策略、TUI & Web UI）与公共 SDK 出口（`lineda/sdk` = `lincode/sdk` + EDA 契约） | 已完成 |
| [bin/lineda.ts](bin/lineda.ts) / [configs](configs) | `lineda` CLI 入口（`lincode/host` 薄启动器）与七套 EDA 配置（Mock TUI/Web、百炼 Flash TUI/Web、百炼 Pro TUI/Web、无人值守基准） | 已完成 |
| [src/eda/eprj3](src/eda/eprj3) / [src/eda/design](src/eda/design) / [src/eda/plugins/eprj3.ts](src/eda/plugins/eprj3.ts) | `.eprj3` V3 日志无损引擎、双尺度坐标、写盘前连通性门禁、增量 Patch 与 5 个 EDA 工具 | 已完成（Phase 2） |
| [src/eda/cli](src/eda/cli) / [src/eda/plugins/cli.ts](src/eda/plugins/cli.ts) / [src/eda/plugins/library.ts](src/eda/plugins/library.ts) | 嘉立创 CLI 探测与无头托管会话、官方器件库搜索与真实引脚/封装几何缓存 | 已完成（Phase 3） |
| [src/eda/verify](src/eda/verify) / [src/eda/plugins/verify.ts](src/eda/plugins/verify.ts) | 六项离线校验（Format/ERC/Lint/Intent/Netlist/AABB DRC），交付时启用走线及过孔布通检查 | 已实现（Phase 4） |
| [src/eda/manufacture](src/eda/manufacture) / [src/eda/workflow](src/eda/workflow) / [src/eda/plugins/manufacture.ts](src/eda/plugins/manufacture.ts) / [src/eda/plugins/workflow.ts](src/eda/plugins/workflow.ts) | 客户端网表/双端 DRC（含 PCB `checkDetailed`）、设计规则管理器（`eda_pcb_rules`）、增强铺铜（直连/发散）、规则驱动双层布线、多模态 PNG 截图、制造导出与权威硬件设计规范（`eda_design_rules`） | 已完成（Phase 5） |
| 新增决策收敛能力 | 默认决策表（`eda_design_rules(domain='defaults')`）、冻结决策账本（`eda_decision_log`）、预检/布线收敛守卫与只读独立评审（`eda_independent_review`） | 已完成 |
| [src/eda/skill](src/eda/skill) / [src/eda/plugins/jlc-skill.ts](src/eda/plugins/jlc-skill.ts) / [vendor/easyeda-eprj3-skill](vendor/easyeda-eprj3-skill) | 嘉立创官方 `easyeda-eprj3-skill` 原版同步与插件化适配（`eda_skill_guide` / `eda_skill_check` / `/eda-skill`） | 已完成 |
| [src/eda/plugins/web-panel.ts](src/eda/plugins/web-panel.ts) / [examples/08-typec-ldo-benchmark/design.spec.json](examples/08-typec-ldo-benchmark/design.spec.json) | Web UI EDA 控制面板（工程/BOM/校验/截图）与 Type-C 5V→3.3V LDO 样板基准 | 已完成（Phase 6） |

## 环境要求与验证命令

- **Node.js**：`>= 24.0.0`
- **嘉立创EDA专业版桌面客户端**（Phase 3 实机联调及后续需要）：`>= V4.1.94`（支持 `lceda-pro` / `easyeda-pro` CLI 与 `.eprj3`）

在 Windows PowerShell 中执行：

```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
npm.cmd run dev:tui
npm.cmd run dev:web
```

在源码目录执行 `npm.cmd start` 可直接加载当前 TypeScript 源码和项目内的 LinCode 依赖。`dev:tui` 和 `dev:web` 使用源码启动 EDA Mock 工作台（`configs/eda-mock-tui.yaml` / `configs/eda-web.yaml`）。也可直接指定其他 EDA 配置：

```powershell
node --conditions=lineda-source bin/lineda.ts --config configs/eda-deepseek-tui.yaml
node --conditions=lineda-source bin/lineda.ts --config configs/eda-deepseek-web.yaml
node --conditions=lineda-source bin/lineda.ts --config configs/eda-bailian-pro-tui.yaml
node --conditions=lineda-source bin/lineda.ts --config configs/eda-bailian-pro-web.yaml
```

百炼 Flash 配置默认使用 `deepseek-v4.1-flash-1017`，Pro 配置默认使用 `deepseek-v4-pro-0813`。模型清单与默认值由共享配置供启动器和 `model-bailian` 适配器共同读取；两者均启用思考模式，并可在 `/models` 或 Web 模型列表中切换。适配器按 [DeepSeek 官方模型规格](https://api-docs.deepseek.com/quick_start/pricing) 声明 1M 上下文与 384K 最大输出，并支持 `contextWindow`、`maxOutputTokens` 配置覆盖，以匹配百炼业务空间实际限制；当前 Pro 配置将应用侧压缩预算保守设为 262,144 tokens、45% 触发（约 118K），保留最近 6 个完整交互组以控制长上下文延迟。Pro EDA 提示另有精简决策补充；阶段规则通过 `eda_workflow_stage`、`eda_design_rules` 和 `eda_skill_guide` 按需读取。设置用户环境变量 `BAILIAN_API_KEY` 可让全局 `lineda`（包括 `lineda --web`）自动使用百炼 Pro；没有凭据时继续使用 Mock。已有 `DEEPSEEK_API_KEY` 会在本进程映射为百炼凭据名，原 `.env` 或凭据文件不改写、不删除。可用 `LINEDA_DEFAULT_PROFILE=mock|bailian-flash|bailian-pro` 显式覆盖默认选择，也可用 `BAILIAN_BASE_URL` 指定业务空间地址；显式 `--config` 仍可为单次启动选择其他配置。

### TUI 更新命令

| 命令 | 操作 |
| --- | --- |
| `/update` | 从私有仓库安装具备 Windows 和 Linux 兼容验收记录的 LinEDA 整包，仅适用于已安装的稳定版 |
| `/update rely` | 只从 LinCode 上游正式发布构建并更新框架。源码模式同步依赖包、依赖声明和锁文件，全局模式替换安装包内的框架 |

输入 `/up` 可从补全菜单选择任一命令。私有整包渠道使用 `LINEDA_UPDATE_TOKEN`，需要对 LinEDA 仓库的 GitHub Contents 读取权限。框架升级需要 Git 和 npm，并在应用当前版本的隔离副本上验收。两条路径都使用离线 Mock，替换后验收失败时恢复旧状态。百炼配置继续有效。

`/update rely` 优先通过 GitHub 的 LinCode 公开发布页读取最新正式版本，发布页查询不可用时再查 Releases API。

更新期间，界面会显示当前阶段及转动指示。按 `Esc` 可以隐藏进度，更新会继续。准备完成后 LinEDA 退出，后台完成离线验收和安装，终端会留下结果日志的位置。

阿里云百炼 Anthropic Messages 接口是另一种协议端点，本配置不使用它；如需切换协议，须同时改用 `model-anthropic` provider。

原厂资料可用 `eda_research` 按 URL 和关键词读取，直连取得的 PDF 由内置引擎提取。工作区已有的 PDF 可用 `read_document`，传入工作区相对路径。扫描版手册的图像需要另行识读。

模型通过 `eda_project_build` 调用嘉立创EDA专业版 CLI 绘制原理图和 PCB。两类文档在暂存工程内保存成功并回读后才发布。工具结果包含 `outcome.status`、摘要与可执行下一步；发布失败且暂存成果已验证时应调用 `eda_project_retry_publish`，不要重建。PCB 命令组回滚后分别核对画布与磁盘；任一状态不一致时标记未确认并要求客户端复核。已有工程只能显式 `overwrite=true` 重建，局部改动通过原理图和 PCB 客户端工具完成。模型可使用离线只读预检、校验与预览。`eda_delivery_report` 显示已执行的离线检查、客户端复核状态和最近一次制造导出的缺项。投产前仍需在客户端核对真实 DRC、铺铜和制造资料。

新建设计时可省略 `projectDir`，LinEDA 会在工作区的 `output/<工程名>/` 建立原生 `.eprj3` 工程。同名时依次加 `_2`、`_3`，后续操作使用构建返回的 `projectDir`。指定修改已有工程时沿用原目录。

省略截图或制造工具的 `outDir` 时，原理图 PDF、SVG 和截图归档到 `sch/exports/`，PCB 截图、Gerber、贴片坐标及 3D 文件归档到 `pcb/exports/`，物料表归档到 `bom/`。对存放在其他目录的工程，导出仍默认归到工作区 `output/<工程目录名>/`。显式传入工作区内的 `outDir` 可集中写入指定目录。交付报告可用 `eda_delivery_report(saveReport=true)` 或 `/eda-deliver <projectDir> --save` 保存为 `reports/delivery.md`，工具允许用 `reportOutDir` 指定其他报告目录。

`output/` 由 Git 忽略，发布包也不包含它。整包更新与框架依赖更新均保留已有工程输出。

客户端工程发布使用单独的副本，避免 Windows 上的文件句柄阻止移动客户端写出的目录。若发布失败，修复目标占用后，将错误返回的 `stageDir` 交给 `eda_project_retry_publish`。重试仅发布已验证的成果，并检查暂存内容和目标工程是否发生改动。

要局部修改已有工程，给 `eda_sch_replace_component`、`eda_pcb_transaction` 或 `eda_cli_invoke` 传入原工程的 `projectDir`。嘉立创 CLI 打开原工程，并可把修改保存回原文件。新建和整板重建才走暂存发布。官方库按名称放置失败时，构建可用同一器件的 UUID 继续尝试放置，并在客户端保留器件属性和位号。

PCB 事务的每项操作用 `op` 指明类型，例如 `add_via` 的外径字段为 `diameterMil`。整批参数通过校验后才打开工程。带 `projectDir` 的 `eda_cli_invoke` 会等待工程就绪，可指定 `document: "pcb"` 或 `document: "schematic"` 等待唯一的对应图页就绪，多文档工程由脚本按 UUID 打开目标图页。官方异步布线超时时会请求取消作业并回滚命令组，保存结果以工具返回的 `saved` 为准。

规则布线和 PCB 事务在客户端确认图元后才提交。保存后按走线覆盖和过孔位置回读磁盘。提交前回读对缺失图元按其网络飞线判定：若该网络已无剩余飞线（如短走线被铺铜吸收/合并），视为电气连通而不判失败；无法查询飞线时保持严格图元回读。`autoRoutePcbGeometry` 支持 `skipNets` 跳过已铺铜连通的网络。规则布线返回 `persistence: "pending"` 时，可在同一会话传 `verifyOnly: true` 回读。已提交但仅部分落盘时，传 `resumePending: true` 可基于当前铜线和过孔重新规划缺口。自动布线和事务都避让板上及封装内可解析的机械开槽，最终间距仍由客户端 DRC 复核。

`eda_verify_erc` 可单独传入 `ncPins: {"U3":["4"]}` 声明有意悬空的引脚，工具会核对位号、引脚号和实际连接状态。

工程预检要求已解析的引脚在 `nets` 中声明网络，或在对应器件的 `ncPins` 中声明有意悬空。`ncPins` 必须使用引脚编号字符串（如 `"ncPins": ["6"]`，不能用引脚名），也支持顶层 `design.ncPins: {"U2":["6"]}` 语法糖，校验时自动合并进组件级；声明不匹配任何引脚编号时预检报 PRE012 并给出编号建议。预检还包含极性/语义启发式预警：LED 的 A/K 与网络语义或电源拓扑冲突（PRE013）、NPN 集电极直接接地而发射极未接地（PRE014）、用共享 "NC" 网络模拟悬空造成真实短接（PRE015）。常用标称值写法 `5K1`、`5k1` 和 `5.1k` 均解析为 5100 Ω。

`eda_design_plan` 成功后，给 `eda_project_build` 传入返回的 `planId` 即可复用已预检的设计。插件实例仅保留最近一次成功预检的设计，重启后需重新预检。构建仍执行客户端构建门禁，也支持直接传入 `design`。

选型以立创商城料号核对规格和引脚，支持同规格替代。可用 `batteryCharging` 填写充电器位号、电芯允许的电压/电流和 USB 输入预算。已覆盖的充电器若存在型号、恒压或电流差异，会在预检与交付报告中提示复核。

设置 `pcb.edgeAccess` 可校验已锁定接口的插口面位置和朝向。`mouthXMil/mouthYMil` 与 `outwardAngle` 为封装本地坐标：出线角 0=+X、逆时针为正，随器件 `angle` 旋转；器件 `angle=0` 时 top 边填 90、right 填 0、bottom 填 270、left 填 180。约束未满足时 PRE009 报出具体失败条件（未锁定、出线朝向实测与期望、插口距板边实测与阈值）。`pcb.autoPlace.proximity` 可用成对的 `pin` 与 `nearPin` 按焊盘中心约束距离。连接器（位号 J/CN/P+数字，或符号/封装含 USB/CONN/PH/HDR 等接口关键词）会被 autoPlace 自动锚定到左/右板边并使插口朝板外，电池接口（BAT 网络）同样按输入接口靠板边放置；预检对远离板边的连接器给出 PRE016 预警。PCB 事务在打开客户端前拦截新增走线与异网过孔的间距冲突。本地 DRC 报告此类问题为 D017。

交付报告分别展示客户端 DRC、DFM、当前工程版本的制造文件，以及仍待复核的投产事项。

规则驱动布线写入、原生清线重布和 PCB 批量事务需要客户端提供命令组的开启、提交与回滚 API。工具会在 API 不可用时返回明确的失败信息。

## 文档导航

- 总体方案与实施计划：[docs/DESIGN_PROPOSAL.md](docs/DESIGN_PROPOSAL.md)
- 开发、多 Agent 协作与贡献规范：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全策略：[SECURITY.md](SECURITY.md)

## License

[MIT](LICENSE)
