# LinEDA

`#ai-hardware-tool-ecosystem` `#嘉立创EDA AI生态热身赛`

基于 **LinCode**「牢固的基础框架 + 可插拔的业务插件」理念构建的本地 TypeScript **AI EDA Agent**，面向 **嘉立创EDA专业版 CLI（`lceda-pro` / `easyeda-pro`）** 与 **`.eprj3` 文件夹工程格式**，覆盖原理图设计、PCB 布局布线、多级电气与规则校验、多模态视觉自检与制造文件导出全流程。

> **当前版本：1.3.1**。LinEDA 以「应用包 + LinCode 运行时依赖」形态发布：唯一运行时依赖为 `lincode`，九个 EDA 插件经 `lineda/eda/plugins/*` 公开子路径由 LinCode 宿主装配。两套 TUI 配置通过 [LinEDA Logo 插件](src/tui/plugins/logo.ts) 加载欢迎页标志。已提供 `.eprj3` 离线引擎、嘉立创EDA CLI 桥接、六项离线校验、制造导出与 Web EDA 面板。可用样板见 [基准目录](docs/benchmarks/README.md) 与 [Type-C LDO 基准](examples/08-typec-ldo-benchmark/design.spec.json)，客户端和制造交付结果按每次运行的证据验收。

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
| [deps/](deps) / [src/sdk.ts](src/sdk.ts) | LinCode 运行时依赖（微内核、模型、工具、策略、TUI & Web UI）与公共 SDK 出口（`lineda/sdk` = `lincode/sdk` + EDA 契约） | 已完成 |
| [bin/lineda.ts](bin/lineda.ts) / [configs](configs) | `lineda` CLI 入口（`lincode/host` 薄启动器）与七套 EDA 配置（Mock TUI/Web、百炼 Flash TUI/Web、百炼 Pro TUI/Web、无人值守基准） | 已完成 |
| [src/eda/eprj3](src/eda/eprj3) / [src/eda/design](src/eda/design) / [src/eda/plugins/eprj3.ts](src/eda/plugins/eprj3.ts) | `.eprj3` V3 日志无损引擎、双尺度坐标、写盘前连通性门禁、增量 Patch 与 5 个 EDA 工具 | 已完成（Phase 2） |
| [src/eda/cli](src/eda/cli) / [src/eda/plugins/cli.ts](src/eda/plugins/cli.ts) / [src/eda/plugins/library.ts](src/eda/plugins/library.ts) | 嘉立创 CLI 探测与无头托管会话、官方器件库搜索与真实引脚/封装几何缓存 | 已完成（Phase 3） |
| [src/eda/verify](src/eda/verify) / [src/eda/plugins/verify.ts](src/eda/plugins/verify.ts) | 六项离线校验（Format/ERC/Lint/Intent/Netlist/AABB DRC），交付时启用走线及过孔布通检查 | 已实现（Phase 4） |
| [src/eda/manufacture](src/eda/manufacture) / [src/eda/workflow](src/eda/workflow) / [src/eda/plugins/manufacture.ts](src/eda/plugins/manufacture.ts) / [src/eda/plugins/workflow.ts](src/eda/plugins/workflow.ts) | 客户端网表/双端 DRC（含 PCB `checkDetailed`）、设计规则管理器（`eda_pcb_rules`）、增强铺铜（直连/发散）、规则驱动双层布线、多模态 PNG 截图、制造导出与权威硬件设计规范（`eda_design_rules`） | 已完成（Phase 5） |
| 新增决策收敛能力 | 默认决策表（`eda_design_rules(domain='defaults')`）、冻结决策账本（`eda_decision_log`）、预检/布线收敛守卫与只读独立评审（`eda_independent_review`） | 已完成 |
| 联网搜索与请求超时 | 通用网页搜索 `web_search` 与阅读 `web_fetch`（LinCode tool-web）、`eda_research` 结果带摘要；百炼适配器改为空闲超时，并支持可选的服务端联网工具与思考强度 | 已完成 |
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

百炼 Flash 配置默认使用 `deepseek-v4.1-flash-1214`，Pro 配置默认使用 `deepseek-v4-pro-0813`。模型清单与默认值由共享配置供启动器和 `model-bailian` 适配器共同读取；Pro 的 TUI 和 Web 配置默认关闭思考，Flash 配置保持开启。将对应 YAML 的 enableThinking 设为 true 可恢复 Pro 低强度思考。模型选择与思考设置独立，可在 `/models` 或 Web 模型列表中切换，切换后自动持久化至 `~/.lineda/model-preference.json`（下次启动继续生效，`/models initial` 可重置，亦可用 `LINEDA_MODEL_PREF_PATH` 覆写或设为 `off` 关闭）。适配器按 [DeepSeek 官方模型规格](https://api-docs.deepseek.com/quick_start/pricing) 声明 1M 上下文与 384K 最大输出，并支持 `contextWindow`、`maxOutputTokens` 配置覆盖，以匹配百炼业务空间实际限制；当前 Pro 配置将应用侧压缩预算保守设为 262,144 tokens、15% 触发（约 39K），保留最近 3 个完整交互组以控制长上下文延迟。Pro EDA 提示保留本轮工程路径、布线待核对状态和 100 万 token 用量提醒（非硬上限）；阶段规则通过 `eda_workflow_stage`、`eda_design_rules` 和 `eda_skill_guide` 按需读取。设置用户环境变量 `BAILIAN_API_KEY` 可让全局 `lineda`（包括 `lineda --web`）自动使用百炼 Flash；没有凭据时继续使用 Mock。百炼只读取 `BAILIAN_API_KEY`。以前将百炼密钥填在 `DEEPSEEK_API_KEY` 的安装需要更正变量名。可用 `LINEDA_DEFAULT_PROFILE=mock|bailian-flash|bailian-pro` 显式覆盖默认选择，也可用 `BAILIAN_BASE_URL` 指定业务空间地址；显式 `--config` 仍可为单次启动选择其他配置。

### 按需启用 LinCode 能力

LinEDA 沿用当前 LinCode 运行时的内置插件目录和权限系统，不复制一套工具实现。安装框架不等于启用全部插件；七套预设不默认开放通用写入、删除或 Shell。只想复制已有 EDA 工程，用 `eda_project_copy`，不需要额外开关。

```powershell
lineda --framework-files                 # 本次启动启用通用复制、移动、建目录
lineda --framework-files --dump-config   # 只打印合并后的配置和补丁路径，不启动模型
lineda --patch .\my-framework.json       # 自选插件及规则；路径相对启动目录
```

`--framework-files` 只给内置默认预设叠加 [framework-files.json](configs/framework-files.json)，不能同时指定 `--config` 或 `--patch`。支持 `copy_file` / `move_file` 的 `{"items":[{"path":"in/a.txt","targetPath":"out/a.txt"},{"path":"in/photos","targetPath":"out/photos"}]}` 和 `create_directory` 的 `{"paths":["out/a","out/b"]}`。移动仍受先读后改及审批限制。补丁保护源码、状态目录、`output/` 和原生工程文件。需要调整时，复制补丁到工作区外，保留路径保护，只改 `enabledTools` 或添加其他插件，然后用 `--patch` 加载。不要把通用文件工具当作原理图或 PCB 编辑工具。

例如，将下面内容另存为 `my-framework.json`，给现有预设增加计算器、启用 LinCode 工程规则，关闭子目录规则。可按插件 ID 增删条目；`enabled:false` 用于关闭可选插件。替换模型、会话存储等单例服务时，不能同时装配两个提供者，需要完整替换时使用 `--config`。

```json
{
  "plugins": [
    { "id": "tool-calculator", "enabled": true },
    { "id": "agent-loop", "config": { "workspaceRules": true, "inheritLinCodeRules": true } },
    { "id": "context-nested-rules", "enabled": false }
  ]
}
```

- `workspaceRules` 默认开启，依次读取工作区的 `LINCODE.md`、`.lineda/LINCODE.md`、`AGENTS.md`、`.lineda/rules/*.md`。在可信工作区显式开启 `inheritLinCodeRules` 后，再按剩余预算读取同一工作区的 `.lincode/LINCODE.md` 和 `.lincode/rules/*.md`，不扫描用户主目录。关闭 `workspaceRules` 将跳过以上规则，不会关闭 EDA 工作流指令或安全策略。子目录规则由 `context-nested-rules` 独立控制。
- 生效顺序：基础预设 → 可信工作区的 `.lineda/config.yaml`、`config.yml` 或 `config.json`（取第一个）→ 显式 `--patch`。同 ID 插件配置按字段合并，数组替换而非追加。工作区配置不能启用受保护的写入、Shell 或策略插件，显式补丁也不能放宽模式和权限档位。只加载自己检查过的补丁。`--no-local-config` 跳过工作区配置，不关闭规则文件。去掉启动参数即可恢复预设和原工作区配置。

### TUI 更新命令

| 命令 | 操作 |
| --- | --- |
| `/update` | 从私有仓库安装具备 Windows 和 Linux 兼容验收记录的 LinEDA 整包，仅适用于已安装的稳定版 |
| `/update rely` | 下载 LinCode 正式发布的运行包，校验 SHA-256 后更新框架。源码模式同步依赖包、依赖声明和锁文件，全局模式替换安装包内的框架 |

输入 `/up` 可从补全菜单选择任一命令。私有整包渠道使用 `LINEDA_UPDATE_TOKEN`，需要对 LinEDA 仓库的 GitHub Contents 读取权限。框架升级需要 Git 和 npm，并在应用当前版本的隔离副本上验收。两条路径都使用离线 Mock，替换后验收失败时恢复旧状态。百炼配置继续有效。

`/update rely` 优先通过 GitHub 的 LinCode 公开发布页读取最新正式版本，发布页查询不可用时再查 Releases API。安装时下载同版本的 `.tgz` 和 `.tgz.sha256`，校验包名与摘要，无需 Git 克隆或本地构建上游。源码模式允许 `deps/` 下带后缀的本地包；依赖声明、锁文件与实际安装版本一致即可升级，不要求先把旧包改名。

更新期间，界面会显示当前阶段及转动指示。按 `Esc` 可以隐藏进度，更新会继续。准备完成后 LinEDA 退出，后台完成离线验收和安装，终端会留下结果日志的位置。

阿里云百炼 Anthropic Messages 接口是另一种协议端点，本配置不使用它；如需切换协议，须同时改用 `model-anthropic` provider。

维护内置预设时，只改 [scripts/sync-configs.mjs](scripts/sync-configs.mjs)，然后运行 `npm run configs:sync`。七个 YAML 仍可原样用于 `--config`；构建会检查它们与源文件是否同步。自定义预设请另存为新文件，不要编辑生成的 YAML。

百炼 Pro 预设使用 `model-manager` 的 `thinkingLevel: high`。各预设通过 `agent-loop.initialTools` 控制首轮工具，使用 `eda_tool_search(names)` 或 `discover_tools` 按需加载本轮专项工具，原有审批规则仍生效。基准预设只使用 `discover_tools`。自定义配置若不用 LinCode tool-web，可单独设置 eda-workflow.standaloneWeb=true，两种实现不可同时注册。

工程和制造产物放在 output。会话原始记录放在 .lineda/sessions，默认导出路径为 .lineda/exports。/export md 导出当前会话为 Markdown，手动指定导出路径优先。

原厂资料可用 `eda_research` 按 URL 和关键词读取，搜索结果带内容摘要，直连取得的 PDF 由内置引擎提取。参考电路、拓扑接法等公开资料用 `web_search` 检索、用 `web_fetch` 阅读；两者由 LinCode 的 tool-web 提供。原厂检索 eda_research 在有独立 DEEPSEEK_API_KEY 时使用 DeepSeek Search/Fetch，否则走已有公共检索。工作区已有的 PDF 可用 `read_document`，传入工作区相对路径。扫描版手册的图像需要另行识读。

模型通过 `eda_project_build` 调用嘉立创EDA专业版 CLI 绘制原理图和 PCB。两类文档在暂存工程内保存成功并回读后才发布。工具结果包含 `outcome.status`、摘要与可执行下一步；发布失败且暂存成果已验证时应调用 `eda_project_retry_publish`，不要重建。PCB 命令组回滚后分别核对画布与磁盘；任一状态不一致时标记未确认并要求客户端复核。已有工程只能显式 `overwrite=true` 重建，局部改动通过原理图和 PCB 客户端工具完成。模型可使用离线只读预检、校验与预览。`eda_delivery_report` 显示已执行的离线检查、客户端复核状态和最近一次制造导出的缺项。投产前仍需在客户端核对真实 DRC、铺铜和制造资料。

新建设计时可省略 `projectDir`，LinEDA 会在工作区的 `output/<工程名>/` 建立原生 `.eprj3` 工程。同名时依次加 `_2`、`_3`，后续操作使用构建返回的 `projectDir`。指定修改已有工程时沿用原目录。

在副本上测试时，先保存工程，再在 Build 模式调用 `eda_project_copy({"projectDir":"output/demo","targetDir":"output/demo_retest"})`。工具复制整个工程目录并保留离线草稿标记，只允许新建 `output/` 的直接子目录，拒绝覆盖已有目录、复制链接或敏感文件。测试只使用返回的 `projectDir`，原工程不变。

省略截图或制造工具的 `outDir` 时，原理图 PDF、SVG 和截图归档到 `sch/exports/`，PCB 截图、Gerber、贴片坐标及 3D 文件归档到 `pcb/exports/`，物料表归档到 `bom/`。对存放在其他目录的工程，导出仍默认归到工作区 `output/<工程目录名>/`。显式传入工作区内的 `outDir` 可集中写入指定目录。交付报告可用 `eda_delivery_report(saveReport=true)` 或 `/eda-deliver <projectDir> --save` 保存为 `reports/delivery.md`，工具允许用 `reportOutDir` 指定其他报告目录。

`output/` 由 Git 忽略，发布包也不包含它。整包更新与框架依赖更新均保留已有工程输出。

模型工具默认要求 PCB 布局，只有明确只画原理图时才用 `design.schematicOnly=true` 并省略 `pcb`。预检支持通过 `patch.ncPins` 按位号更新顶层悬空列表。PRE018 表示布局或焊盘缺失，PRE019 表示两端阻容被同网旁路。锁定板边件的对照试布仅作提示，不会自动更改机械位置。

客户端工程发布使用单独的副本，避免 Windows 上的文件句柄阻止移动客户端写出的目录。若发布失败，修复目标占用后，将错误返回的 `stageDir` 交给 `eda_project_retry_publish`。原地重试检查暂存摘要和原目标快照。若目标仍被占用，可带上 `asNew=true`，在 output 下另存验证过的独立副本。保留原工程和暂存目录，后续工具只使用返回的新 projectDir。

要局部修改已有工程，给 `eda_sch_replace_component`、`eda_pcb_transaction` 或 `eda_cli_invoke` 传入原工程的 `projectDir`。嘉立创 CLI 打开原工程，并可把修改保存回原文件。新建和整板重建才走暂存发布。官方库按名称放置失败时，构建可用同一器件的 UUID 继续尝试放置，并在客户端保留器件属性和位号。

PCB 事务的每项操作用 `op` 指明类型，例如 `add_via` 的外径字段为 `diameterMil`。整批参数通过校验后才打开工程。带 `projectDir` 的 `eda_cli_invoke` 会等待工程就绪，可指定 `document: "pcb"` 或 `document: "schematic"` 等待唯一的对应图页就绪，多文档工程由脚本按 UUID 打开目标图页。官方异步布线超时时会请求取消作业并回滚命令组，保存结果以工具返回的 `saved` 为准。

规则布线在写入前拆分同层同网的正交交点与过孔接入点，先放过孔再接走线。客户端命令组可能只保存部分图元，保存后还须按走线覆盖和过孔位置回读磁盘。若客户端提供 `waitForPersistReady`，工具会检查工程 UUID 和落盘回执。返回 `pending` 时禁止重发原始写入。自动布线和事务都避让板上及封装内可解析的机械开槽，最终间距仍由客户端 DRC 复核。

`eda_verify_erc` 可单独传入 `ncPins: {"U3":["4"]}` 声明有意悬空的引脚，工具会核对位号、引脚号和实际连接状态。

工程预检要求已解析的引脚在 `nets` 中声明网络，或在对应器件的 `ncPins` 中声明有意悬空。`ncPins` 必须使用引脚编号字符串（如 `"ncPins": ["6"]`，不能用引脚名），也支持顶层 `design.ncPins: {"U2":["6"]}` 语法糖，校验时自动合并进组件级；声明不匹配任何引脚编号时预检报 PRE012 并给出编号建议。预检还包含极性/语义启发式预警：LED 的 A/K 与网络语义或电源拓扑冲突（PRE013）、NPN 集电极直接接地而发射极未接地（PRE014）、用共享 "NC" 网络模拟悬空造成真实短接（PRE015）。常用标称值写法 `5K1`、`5k1` 和 `5.1k` 均解析为 5100 Ω。

`eda_design_plan` 成功后，给 `eda_project_build` 传入返回的 `planId` 即可复用已预检的设计。预检返回结构化错误时，使用最近一次返回的 `draftId` 和 `patch` 修正局部设计。草稿不能用于构建，插件实例仅保留最近一版，重启后需重新预检。构建仍执行客户端构建门禁，也支持直接传入 `design`。

例如，修订一个网络时，下一次 `eda_design_plan` 可以只传 `{"draftId":"上次返回的标识","patch":{"nets":{"CC1":["J1.A5","R1.1"]}}}`。示例引脚仅说明格式。网络按名称替换整组引脚，传 `null` 删除该网。器件按 `ref` 替换完整对象，`sch` 和 `pcb` 按子字段替换，数组整体更新。

- `sch.autoPlaceGroups` 按功能划分器件，`sch.groupTitles` 为各组提供对应的简短标题。自动排版采用 10 mil 单位，优先整组分页。显式绘制的 `sch.groups` 优先于自动方框，手动放置部分器件的组不自动绘框。
- 自动连线优先组内短线，跨组使用标签或端口。PCB 自动布局沿用功能组，优先让去耦电容靠近对应电源脚。接口方向应先从封装确定，再旋转到目标板边，不能按目标板边反填封装朝向。参见 [555 布局回放](docs/benchmarks/555-repair.md#布局回放)。
- 新双层板启用 `pcb.autoPlace.trialRoute=true` 时须同时提供 `trackRules` 和 `routeClearanceMil`，器件间距 `clearanceMil` 单独设置。预检用库几何初筛至多三个布局。正式布线传构建返回的完整 `projectDir` 即可复用规则。PCB 坐标和间距使用 mil。
- 同时启用 `sch.autoWire` 和 `pcb.autoPlace.trialRoute` 时，只有一个不同引脚的网络会触发 PRE022。核对电路功能后用 `patch.nets` 补齐端点，合并网名时同步更新线宽规则。仅在器件资料确认允许悬空时使用 `ncPins`。
- 首次布线以回读的实际孔槽为准。圆孔旁的贴片焊盘可在本层沿 45° 切线引出，提交前复核孔槽净距。新建矩形双层空板出现拥堵时，`eda_route_design` 可在内存试算至多三个局部平移候选，单独提交一个通过离线检查的候选并确认落盘，再重新布线。排除显式放置、锁定、连接器、带槽孔以及有板边或邻近约束的器件。已有铺铜、走线或过孔时不自动移件。仍需客户端核对机械适配、网表和 DRC。详见[修复方案](docs/ROUTING_RECOVERY.md)。
- 布线返回 `persistence=pending` 时先用 `verifyOnly=true` 回读。只有明确提示允许续跑时才使用 `resumePending=true`。查询飞线时可给 `eda_pcb_ratlines` 传单个 `net` 和 `planRepair=true`，检查候选与实际版本、规则后再提交。铺铜后用 `eda_delivery_report(runClientChecks=true)` 复核全板飞线与 DRC。详见[离线验收记录](docs/benchmarks/555-repair.md)。

选型以立创商城料号核对规格和引脚。对已有校验器覆盖的充电器，必须用 `batteryCharging` 填写充电器位号、电芯允许的电压/电流和 USB 输入预算。缺少声明、型号不明确或超出预算时预检阻止构建。其他型号仍需按原厂数据独立复核。

设置 `pcb.edgeAccess` 可校验已锁定接口的插口面位置和朝向。`mouthXMil/mouthYMil` 与 `outwardAngle` 为封装本地坐标：出线角 0=+X、逆时针为正，随器件 `angle` 旋转；旋转后板坐标系中的目标方向为 top 90°、right 0°、bottom 270°、left 180°。例如本地开口朝 −Y 的插座放在上边时，保持 `outwardAngle=270`，器件取 `angle=180`。约束未满足时 PRE009 报出具体失败条件（未锁定、出线朝向实测与期望、插口距板边实测与阈值）。`pcb.autoPlace.proximity` 可用成对的 `pin` 与 `nearPin` 按焊盘中心约束距离。连接器（位号 J/CN/P+数字，或符号/封装含 USB/CONN/PH/HDR 等接口关键词）会被 autoPlace 自动锚定到左/右板边，未知封装仍须核对开口方向，电池接口（BAT 网络）同样按输入接口靠板边放置；预检对远离板边的连接器给出 PRE016 预警。PCB 事务在打开客户端前拦截新增走线与异网过孔的间距冲突。本地 DRC 报告此类问题为 D017。

交付报告分别展示客户端 DRC、DFM、当前工程版本的制造文件，以及仍待复核的投产事项。

规则驱动布线写入、原生清线重布和 PCB 批量事务需要客户端提供命令组的开启、提交与回滚 API。工具会在 API 不可用时返回明确的失败信息。

## 实时观战模式（Live Watch）

如需在嘉立创EDA专业版客户端中实时观看模型画原理图、摆 PCB 封装、45° 自动布线、双层铺铜与 DRC 检查，无需手动新建空工程：

1. 启动嘉立创EDA专业版客户端（`>= V4.1.94`）与 LinEDA；
2. 在 LinEDA 对话框发送 `/eda-watch on`（或启动前设置环境变量 `EDA_LIVE_WATCH=1`），发送 `/eda-watch status` 可查看状态；
3. 直接发送电路需求即可。构建阶段会在可见窗口中实时展示原理图符号/连线与 PCB 导入摆件，发布后自动保持最终工程窗口打开，后续布线、铺铜、过孔、丝印调整与 DRC 均直接附着该窗口实时执行。

## 目标验收表（嘉立创 AI 硬件工具生态热身赛）

| 验收维度 | 输入与执行环节 | 自动化校验与工具 | 验收标准（本地离线 vs 客户端实机） |
| :--- | :--- | :--- | :--- |
| **真实器件库绑定** | 自然语言需求 → 选型与料号核验 | `eda_lib_search`、`eda_lib_resolve`、`eda_circuit_blocks` | 100% 绑定嘉立创官方真实符号/封装/3D 模型，零伪造空壳占位件 |
| **设计预检门禁** | `DesignSpec` 逐脚网表与参数 | `eda_design_plan`（PRE001–PRE022） | 0 预检错误，充电/电源拓扑、LED 极性、NC 引脚与接口朝向全部核验通过 |
| **原理图可读性** | PMARS/Sugiyama 拓扑排序 + 三档单页自适应排版 | `eda_verify_all`（ERC/Lint/Intent）、`eda_sch_polish` | 单页紧凑分区、左入右出信号流、0 ERC 错误、文字无重叠压线 |
| **PCB 布局与规则布线** | 连通性驱动短走线布局 + 45° 倒角双层规则布线 | `eda_route_design`、`eda_pcb_pour`、`eda_pcb_ratlines` | 连接器自动贴板边且开口朝外、去耦电容紧贴电源脚、同网重影走线自动去重、**0 飞线** |
| **客户端真实 DRC 与丝印** | 嘉立创EDA专业版实机核验 | `eda_client_drc`、`eda_quality_audit`、`eda_render_screenshot` | 客户端原理图 & PCB 真实 **DRC 0 Error**；位号丝印防 `(0,0)` 堆积且避让焊盘/过孔 |
| **可制造交付物** | 一键归档制造与交付报告 | `eda_export_mfg`、`eda_delivery_report(saveReport=true)` | 完整输出 Gerber、钻孔、BOM、贴片坐标、原理图 PDF 与交付报告（投产前仍需人工复核） |

## 参赛可复现测试案例模板

建议按以下 3 个跨领域梯度案例复现验证（覆盖基础电源、模拟+锂电充电、数字/接口系统，验证底层引擎与提示词的通用性）：

| 编号 | 测试案例 | 参考提示词（可直接复制到 LinEDA 执行） | 覆盖能力与验收重点 | 演示视频 / 产物位置 |
| :--- | :--- | :--- | :--- | :--- |
| **Case 1** | **Type-C 5V→3.3V LDO 稳压电源板**（基础电源基准） | `设计一块 USB Type-C 5V 输入转 3.3V 稳压电源板，带 CC1/CC2 独立 5.1k 下拉电阻、输入输出滤波电容和 3.3V 电源指示灯，完成布局布线、双层铺铜、DRC 检查并导出制造文件。` | USB-C 受电规范（I001 门禁）、LDO 最小电源回路、基准参考见 [examples/08-typec-ldo-benchmark/design.spec.json](examples/08-typec-ldo-benchmark/design.spec.json) | `output/<projectDir>/`（待填入视频链接） |
| **Case 2** | **锂电池供电 Type-C 充电 555 呼吸灯板**（模拟 + 充放电） | `做一块锂电池供电的 555 呼吸灯板，支持 Type-C 充电（TP4056 + 充电指示）、充电与电池供电切换，主呼吸灯突出展示，完成原理图、PCB 布线铺铜、DRC 0 错误并导出制造文件。` | 多模块单页紧凑排版、电池充放电安全门禁、主功能区视觉布局、45° 倒角布线与丝印防重 | `output/<projectDir>/`（待填入视频链接） |
| **Case 3** | **USB-C 转串口 / MCU 最小系统板**（数字 + 接口通用性） | `设计一块基于 CH340N（或 STM32/ESP32）的 USB-C 转 TTL 串口调试模块，包含 Type-C 5.1k 下拉、3.3V LDO、收发指示灯与 4P 排针输出，完成布局布线、双层铺铜、DRC 校验并导出制造文件。` | 跨领域数字/接口通用性、多电源域与信号总线、排针板边朝向与制造文件归档 | `output/<projectDir>/`（待填入视频链接） |

> **录屏复现小贴士**：演示时建议采用「左侧 LinEDA 桌面端 + 右侧嘉立创EDA专业版客户端」左右分屏，开场先输入 `/eda-watch on`，再发送上方任意一条提示词；视频标题与简介带上 `#ai-hardware-tool-ecosystem` `#嘉立创EDA AI生态热身赛`。

## 文档导航

- 总体方案与实施计划：[docs/DESIGN_PROPOSAL.md](docs/DESIGN_PROPOSAL.md)
- 开发、多 Agent 协作与贡献规范：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全策略：[SECURITY.md](SECURITY.md)

## License

`#ai-hardware-tool-ecosystem` `#嘉立创EDA AI生态热身赛`

[MIT](LICENSE)
