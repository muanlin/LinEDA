# LinEDA

LinEDA 通过 LinCode 调度原理图设计、PCB 布局布线和独立审核。离线引擎负责预检、逐脚网表比对和几何试算。嘉立创EDA专业版 CLI 负责写入原生 `.eprj3` 工程、复核和导出。

当前版本 **1.4.1**。参见[回归基准](docs/benchmarks/README.md)、[Type-C LDO 样板](examples/08-typec-ldo-benchmark/design.spec.json)和[布线与保存复核](docs/ROUTING_RECOVERY.md)。

## 环境要求与验证命令

- **Node.js**：`>= 24.0.0`
- **嘉立创EDA专业版桌面客户端**（写入及客户端复核需要）：`>= V4.1.94`（支持 `lceda-pro` / `easyeda-pro` CLI 与 `.eprj3`）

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

桌面和 TUI 的 Flash、Pro 预设均使用 LinCode 的 `model-manager`，可在模型面板选择提供商和型号。工作流角色显式请求最多 32,768 个输出 Token，并受模型输出上限和上下文窗口四分之一的限制。主会话沿用模型管理器的输出配置。独立 `model-bailian` 适配器的默认值不控制这些交互预设。主会话历史压缩预算为 500,000 tokens，80% 触发（400K），Flash 保留最近 6 组、Pro 保留最近 3 组。主会话单次请求的历史筛选另受 85,000 字符限制。可用 `LINEDA_DEFAULT_PROFILE=mock|bailian-flash|bailian-pro` 指定预设，或用 `--config` 指定单次配置。

## 单模型分阶段设计

主模型可用 `consult` 交办开放问题。独立顾问按需组合回执中 `queries` 列出的查询，最多 12 步、16 次工具调用。工具须声明可委派的资料或当前工程查询范围。调查结果和调用清单通过 `investigation` 返回主模型，不推进阶段、不进入独立审核对话。主模型选择下一步，并用 `direction` 交接已核实的事实。

局部事务无法完成的布局变更，可用 `replan_layout` 委派设计者拟案，或由主模型提交 `patch` 组合修改板框、位置及自动布局参数。候选基于最新回读，`patch.release` 只能从 `releasable` 选择设计者自主落点。用户、机械、来源不明的固定位置及板边、线宽和邻近约束均保留。收到 `preview` 后，主模型可用 `revise` 放弃候选或 `apply` 按预检结果另建，重新执行布线、验证和独立审核。

整板任务的未结审核项和验收状态保存在运行目录的 `acceptance.json`。独立复审按编号提交复核依据。设计阶段通过后才能导出，工程变更会使旧版审核失效。仅同版交付报告确认离线校验、客户端 DRC、零飞线、原生截图和制造文件后才可完成计划。`review-pending` 仍需人工投产放行。

在 Build 模式使用 `/eda-new <需求>`，或请求新建完整板卡。主模型首次调用 `eda_design_workflow` 获取计划，再按返回的 `runId`、`revision`、`actions` 选择一个动作并填写 `direction`。每次派工执行一个角色任务，主模型读取报告并决定继续、退回或暂停。原理图设计通过预检和独立审核后才能进入布局。布局预检通过后才新建工程，保留已有工程。工作流插件配置 `legacyWorkflow: true` 可恢复单次调用模式。

主模型可在审核派工时用 `reviewFocus` 指定核查数据，例如 `["engineFacts","changes"]`。审核者收到当前设计、引擎事实、证据和本版差异，不接收派工理由或其他角色对话。未建板时，设计者可用 `patch` 修改已有位号、网络或布局约束，宿主合并后重新预检。原理图阶段推迟的接口板边约束会成为布局必验项。审核连续三轮设计数据不变且问题数未减少时，主模型需换策略或暂停。

在 `eda-workflow` 的 config 中可用 `roleEffort` 按角色名指定 `low`、`high` 或 `max`。设计者默认继承模型设置，审核者默认请求 `low`。模型管理器仅在提供商支持对应推理档位且未关闭思考时覆盖本次请求。缓存命中由服务端报告，未报告不能视为零。

每次运行的交接文件保存在工程工作区的 `.lineda/role-design/<runId>/`。其中 `design-final.json` 保存物化后的原理图、器件、网表与设计决策，`layout-intent-N.json` 保存各版布局约束，`layout-result-N.json` 保存板上几何回读和检查数据。通过最终审核才生成 `layout-final.json`。每次角色请求循环最多 100 步、160 次查询，最后一步或查询额度用尽时由原角色停止查库并收尾。四个设计与审核角色各自独立，按 400,000 tokens 和预留输出后可用输入的 80% 两者中较小值触发压缩，优先移除已被替代的旧轮次、缩短长工具回执。成功和失败均在 `usage.json` 记录步数、查询次数、压缩请求数、输出上限、截断次数和已报告用量。

遇到 `finish_reason=length`，由同一角色续写或重新提交完整 JSON。残缺工具参数不执行，连续 3 次截断或总步数耗尽时停止。桌面 Agents 面板显示本轮累计 Token、当前请求输入与窗口、按输入 Token 加权的缓存命中率、压缩和截断次数。请求发出前的估算值带 ≈，返回后以服务端用量为准。支持流式输出的模型按数据到达刷新空闲计时。等待期间每 5 秒更新耗时和已接收字符数，只有完整响应能触发工具。请求或流式空闲超时后，原角色仅重试当前请求一次，计入步数，在 usage.json 中记录超时次数。

原理图预检失败后保留草稿，便于下一轮局部修正。工程发布受阻且明确保留暂存成果时，宿主尝试另存一次，后续检查使用返回的新目录。

审核者拒绝却没有给出本阶段阻断项时，由审核者重新核对证据并明确结论。设计工作流的 `completed` 回执包含 `evidence`，列出逐脚网表、离线校验、客户端飞线数和 PCB DRC 错误数。视觉审查、制造文件和投产放行需单独核验。

双层板布局由宿主开启试布。试布与正式布线共用地平面选择和走线整理规则。`plannedPlaneNet` 仅表示计划铺铜，最终仍须确认填充与飞线。预检失败时，布局角色可从 `placementTrials` 查看各候选的 DRC 错误和未布通网络。布线保存待确认时，宿主只读回查一次，确认后继续验收。首次送审和返工复审前均运行开启 `checkRouted` 的 `eda_verify_all`。若布线验收仅剩客户端 Import Changes 提示，宿主在逐脚网表、飞线与布线约束通过后最多原地同步一次。同步前的 `layout-before-sync-N.json` 可与同步后的 `layout-result-N.json` 对照。等价角度、记录重排和线段反向不触发阻断。几何、铺铜定义或填充有无发生变化时暂停并报告差异字段。填充记录不能证明没有孤岛，仍需客户端复核。

原理图和 PCB 允许多轮返工。审核退回时由原设计角色继续修改，复审使用独立上下文。诊断连续重复三次、两组诊断反复交替或布局角色在写入前报告无法局部修正时，返回 `needs_decision`，主模型可改派或暂停。当前工程只接受局部事务，整板重排另建副本。若发现电路错误或必需的机械依据缺失，`reopen_schematic` 冻结旧运行，从电路定稿生成新草稿并重新审核。权限拒绝、落盘未知或关键校验未通过时不得盲目重写或交付。

主布线流程在部分落盘、磁盘断网与客户端飞线相互印证时，最多按原计划增量补线一次。最终仍为 `pending` 时停止写入。已确认保存后若仍有飞线，宿主可按单网试算候选，布局角色用 `useCandidate: true` 选择本轮候选。正式提交前仍需事务预检并核对 PCB 快照。只有画布和磁盘均确认回滚，事务失败才允许重新派工。

同会话可用当前版本继续派工。进程重启后不能恢复内存中的角色对话。可将旧运行编号作为 `draftId` 重新预检和审核草稿，或使用 `/eda-layout <runId>`（`resumeId`）从已审核电路另起布局。已有写入先核实工程状态。交接目录中的 `decision-N.json`、`checkpoint-N.json` 和 `timeline-N.json` 分别记录派工、阶段结果和角色活动摘要。

构建先逐页确认原理图保存，再导入、定位并保存 PCB。关窗后会从磁盘核对各图页的器件位号和 PCB 封装落点。发布前的客户端保存失败会保留错误和预检方案。仅当 `actions` 包含 `retry_build`，且已核实保存故障排除时，可用当前 `runId`、`revision` 重试一次，仍需通过工程校验和独立审核。预检令牌过期时停止写入，发布失败且保留了 `stageDir` 时只处理暂存成果。原理图和 PCB 文件标题最多保留 64 个 UTF-16 代码单元，图页名须保持简短且不重名。

构建前，布局角色按 `currentBoard` 工作。需求允许调整尺寸时，可用 `patch.board` 修改 `widthMm`、`heightMm`，后续布局沿用新尺寸。层数、原点、圆角和电路定稿保持不变。

桌面端 Overview 合计当前会话主模型和各轮子代理的 Token 与工具次数。Agents 展示各角色轮次、耗时、步数和用量。详情显示派工、工具调用与返回摘要、阶段报告。活动记录经过脱敏和截断，仅保留最近 200 条，每条最多 1200 字符。未报告的用量显示为未知，部分统计用 ≥ 标识。中止当前角色会结束本次工作流。

四个角色使用同一段公共指令和原始需求，分别加载本专业规则。原理图设计者可查器件和资料，审核及布局模型只读取调度器提供的数据。它们都不能直接调用文件、命令行或工程写入工具。交接目录不保存私有推理，活动摘要不注入其他角色的上下文。布线和写入由宿主策略逐项授权。当前 PCB 审核依据结构化几何与验证数据，不包含自动截图视觉审查。

## 工程、预检和交付

原厂资料可用 `eda_research` 按 URL 和关键词读取，搜索结果带内容摘要，直连取得的 PDF 由内置引擎提取。参考电路、拓扑接法等公开资料用 `web_search` 检索、用 `web_fetch` 阅读；两者由 LinCode 的 tool-web 提供。原厂检索 eda_research 在有独立 DEEPSEEK_API_KEY 时使用 DeepSeek Search/Fetch，否则走已有公共检索。工作区已有的 PDF 可用 `read_document`，传入工作区相对路径。扫描版手册的图像需要另行识读。

模型通过 `eda_project_build` 调用嘉立创EDA专业版 CLI 绘制原理图和 PCB。两类文档在暂存工程内保存成功并回读后才发布。工具结果包含 `outcome.status`、摘要与可执行下一步；发布失败且暂存成果已验证时应调用 `eda_project_retry_publish`，不要重建。PCB 命令组回滚后分别核对画布与磁盘；任一状态不一致时标记未确认并要求客户端复核。已有工程只能显式 `overwrite=true` 重建，局部改动通过原理图和 PCB 客户端工具完成。模型可使用离线只读预检、校验与预览。`eda_delivery_report` 显示已执行的离线检查、客户端复核状态和最近一次制造导出的缺项。投产前仍需在客户端核对真实 DRC、铺铜和制造资料。

新建设计时可省略 `projectDir`，LinEDA 会在工作区的 `output/<工程名>/` 建立原生 `.eprj3` 工程。同名时依次加 `_2`、`_3`，后续操作使用构建返回的 `projectDir`。指定修改已有工程时沿用原目录。

在副本上测试时，先保存工程，再在 Build 模式调用 `eda_project_copy({"projectDir":"output/demo","targetDir":"output/demo_retest"})`。工具复制整个工程目录并保留离线草稿标记，只允许新建 `output/` 的直接子目录，拒绝覆盖已有目录、复制链接或敏感文件。测试只使用返回的 `projectDir`，原工程不变。

省略截图或制造工具的 `outDir` 时，原理图 PDF、SVG 和截图归档到 `sch/exports/`，PCB 截图、Gerber、贴片坐标及 3D 文件归档到 `pcb/exports/`，物料表归档到 `bom/`。对存放在其他目录的工程，导出仍默认归到工作区 `output/<工程目录名>/`。显式传入工作区内的 `outDir` 可集中写入指定目录。交付报告可用 `eda_delivery_report(saveReport=true)` 或 `/eda-deliver <projectDir> --save` 保存为 `reports/delivery.md`，工具允许用 `reportOutDir` 指定其他报告目录。

`output/` 由 Git 忽略，发布包也不包含它。整包更新与框架依赖更新均保留已有工程输出。

模型工具默认要求 PCB 布局，只有明确只画原理图时才用 `design.schematicOnly=true` 并省略 `pcb`。预检支持通过 `patch.ncPins` 按位号更新顶层悬空列表。PRE018 表示布局或焊盘缺失，PRE019 表示两端阻容被同网旁路。锁定板边件的对照试布仅作提示，不会自动更改机械位置。

`eda_verify_erc` 可单独传入 `ncPins: {"U3":["4"]}` 声明有意悬空的引脚，工具会核对位号、引脚号和实际连接状态。

工程预检要求已解析的引脚在 `nets` 中声明网络，或在对应器件的 `ncPins` 中声明有意悬空。`ncPins` 必须使用引脚编号字符串（如 `"ncPins": ["6"]`，不能用引脚名），也支持顶层 `design.ncPins: {"U2":["6"]}` 语法糖，校验时自动合并进组件级；声明不匹配任何引脚编号时预检报 PRE012 并给出编号建议。预检还包含极性/语义启发式预警：LED 的 A/K 与网络语义或电源拓扑冲突（PRE013）、NPN 集电极直接接地而发射极未接地（PRE014）、用共享 "NC" 网络模拟悬空造成真实短接（PRE015）。常用标称值写法 `5K1`、`5k1` 和 `5.1k` 均解析为 5100 Ω。

`eda_design_plan` 成功后，给 `eda_project_build` 传入返回的 `planId` 即可复用已预检的设计。预检返回结构化错误时，使用最近一次返回的 `draftId` 和 `patch` 修正局部设计。草稿不能用于构建，插件实例仅保留最近一版，重启后需重新预检。构建仍执行客户端构建门禁，也支持直接传入 `design`。

例如，修订一个网络时，下一次 `eda_design_plan` 可以只传 `{"draftId":"上次返回的标识","patch":{"nets":{"CC1":["J1.A5","R1.1"]}}}`。示例引脚仅说明格式。网络按名称替换整组引脚，传 `null` 删除该网。器件按 `ref` 替换完整对象，`sch` 和 `pcb` 按子字段替换，数组整体更新。

原理图定稿前，`PRE023` 用声明网表校验 `intent`，工程写入后再按实测引脚网络复核。去耦按每个芯片分别声明 `ldo_decoupling`，例如 `refs: ["U1","C1","C2"]`。限流按每个 LED 及其直接串联电阻声明 `led_current_limit`。偏置和滤波说明放在 `decisions`。原理图角色可用 `patch.intent` 提交完整的修订规则数组并重新预检。冻结后发现意图错误，主模型可用 `reopen_schematic` 退回原理图复核。

### 板边约束与布局

有侧插要求时，选型角色交接机械图依据。布局角色用 `pcb.edgeAccess` 声明目标板边、口面中心相对未旋转封装原点的偏移、局部方向及最大内缩量。启用 `autoPlace` 后，省略该件的 `place` 即可让宿主计算顶层旋转、核算封装外框与铜边距、沿目标边选位并锁定。此路径不依赖料号。用户指定的位置或层必须显式保留并锁定。必需的尺寸缺失时，布局角色返回 `needsMechanicalEvidence`，主模型用 `reopen_schematic` 派回选型角色查证。

卧式接口可按单排触点和同侧成对固定脚推断开口方向。数字固定脚还需核对 NC 声明、尺寸和跨距。无硬性机械要求且有外廓估算时，布局角色可简写 `{ref,edge}`，实际口面和允许内缩仍待机械复核。预检与回读均检查方向，增大内缩不能消除方向冲突。

已建板的锁定接口不能通过局部事务移位。独立审核指出自动落位接口的机械问题后，若允许另建布局，主模型可用 `replan_layout` 修订该接口，保留原工程，重新试布和审核。显式固定的接口不开放此操作。

板框返工由主模型选择 `resize_layout`，保留原工程与布局约束，重新预检、另建、布线和审核。可用 `board: {widthMm, heightMm}` 指定目标尺寸。尺寸可调且 `resize.canCompact` 为真时，省略 `board` 会从电路交接尺寸逐档试排，选首个预检通过的较小尺寸。审核参考 `boardTrials` 实测记录，采样不保证全局最小。

以封装未旋转时的 +X 为 0°，逆时针为正。上、右、下、左板边分别对应 90°、0°、270°、180°。例如顶层接口局部开口朝 −Y，放上边时保留 `outwardAngle=270`，器件旋转 180°。成对的 `pin` 与 `nearPin` 可在 `pcb.autoPlace.proximity` 中按焊盘中心约束距离。

- `sch.autoPlaceGroups` 按功能划分器件，`sch.groupTitles` 为各组提供对应的简短标题。自动排版采用 10 mil 单位，优先整组分页。显式绘制的 `sch.groups` 优先于自动方框，手动放置部分器件的组不自动绘框。
- 自动连线优先组内短线，跨组使用标签或端口。PCB 自动布局沿用功能组，优先让去耦电容靠近对应电源脚。接口方向应先从封装确定，再旋转到目标板边，不能按目标板边反填封装朝向。
- PCB 按实际焊盘位置和朝向放置下拉电阻、设定电阻及去耦电容。串联 R + LED、R + C 以及同一 IC 引脚上的 RC 滤波对优先成组放置，保留锁定和显式距离约束。布线时优先给同层正对的短双端阻容网络留出直连路径。最终间距取决于封装、器件间隙和可用空间。
- `pcb.autoPlace.emitterArrayStyle` 可选 `row` 或 `ring`。主灯具备独立串联电阻时，6 颗起默认环形，4 颗起可显式选择环形。空间或锁定约束不允许时回退普通布局。布线器按实际焊盘位置识别双环，任一环无法满足净距时整组交给通用布线。
- `board.cornerRadiusMm` 设置圆角半径，默认 2 mm，显式 0 保留直角。新建板优先排布顶层位号，有空位时添加 `pcbTitle` 和可识别的接口功能文字。客户端仍须复核板框、口面、丝印与 DRC。
- 新双层板启用 `pcb.autoPlace.trialRoute=true` 时须同时提供 `trackRules` 和 `routeClearanceMil`，器件间距 `clearanceMil` 单独设置。预检用库几何初筛至多三个布局。正式布线传构建返回的完整 `projectDir` 即可复用规则。PCB 坐标和间距使用 mil。
- 同时启用 `sch.autoWire` 和 `pcb.autoPlace.trialRoute` 时，只有一个不同引脚的网络会触发 PRE022。核对电路功能后用 `patch.nets` 补齐端点，合并网名时同步更新线宽规则。仅在器件资料确认允许悬空时使用 `ncPins`。

### 写入与验收

客户端工程发布使用单独的副本，避免 Windows 上的文件句柄阻止移动客户端写出的目录。若发布失败，修复目标占用后，将错误返回的 `stageDir` 交给 `eda_project_retry_publish`。原地重试检查暂存摘要和原目标快照。若目标仍被占用，可带上 `asNew=true`，在 output 下另存验证过的独立副本。保留原工程和暂存目录，后续工具只使用返回的新 projectDir。

要局部修改已有工程，给 `eda_sch_replace_component`、`eda_pcb_transaction` 或 `eda_cli_invoke` 传入原工程的 `projectDir`。嘉立创 CLI 打开原工程，并可把修改保存回原文件。新建和整板重建才走暂存发布。官方库按名称放置失败时，构建可用同一器件的 UUID 继续尝试放置，并在客户端保留器件属性和位号。

PCB 事务的每项操作用 `op` 指明类型，例如 `add_via` 的外径字段为 `diameterMil`。整批参数通过校验后才打开工程。带 `projectDir` 的 `eda_cli_invoke` 会等待工程就绪，可指定 `document: "pcb"` 或 `document: "schematic"` 等待唯一的对应图页就绪，多文档工程由脚本按 UUID 打开目标图页。官方异步布线超时时会请求取消作业并回滚命令组，保存结果以工具返回的 `saved` 为准。

- 首次布线以回读的实际孔槽为准。圆孔旁的贴片焊盘可在本层沿 45° 切线引出，提交前复核孔槽净距。新建矩形双层空板出现拥堵时，`eda_route_design` 可在内存试算至多三个局部平移候选，单独提交一个通过离线检查的候选并确认落盘，再重新布线。排除显式放置、锁定、连接器、带槽孔以及有板边或邻近约束的器件。已有铺铜、走线或过孔时不自动移件。仍需客户端核对机械适配、网表和 DRC。详见[布线与保存复核](docs/ROUTING_RECOVERY.md)。
- 布线返回 `persistence=pending` 时先用 `verifyOnly=true` 回读。只有明确提示允许续跑时才使用 `resumePending=true`。查询飞线时可给 `eda_pcb_ratlines` 传单个 `net` 和 `planRepair=true`，检查候选与实际版本、规则后再提交。铺铜后用 `eda_delivery_report(runClientChecks=true)` 复核全板飞线与 DRC。

选型以立创商城料号核对规格和引脚。对已有校验器覆盖的充电器，必须用 `batteryCharging` 填写充电器位号、电芯允许的电压/电流和 USB 输入预算。缺少声明、型号不明确或超出预算时预检阻止构建。其他型号仍需按原厂数据独立复核。

交付报告分别展示客户端 DRC、当前工程版本的制造文件，以及仍待复核的投产事项。默认只向模型开放原理图和 PCB DRC。若客户端支持制造检查，可在 `eda-manufacture` 插件的 `config` 中设置 `enableClientDfm: true`，再显式调用 `eda_client_drc(doc='dfm')`。选择 `all` 仍只执行两项 DRC。投产前仍需复核可制造性。

规则驱动布线写入、原生清线重布和 PCB 批量事务需要客户端提供命令组的开启、提交与回滚 API。工具会在 API 不可用时返回明确的失败信息。

## 实时观战模式（Live Watch）

如需在嘉立创EDA专业版客户端中实时观看模型画原理图、摆 PCB 封装、45° 自动布线、双层铺铜与 DRC 检查，无需手动新建空工程：

1. 启动嘉立创EDA专业版客户端（`>= V4.1.94`）与 LinEDA；
2. 在 LinEDA 对话框发送 `/eda-watch on`（或启动前设置环境变量 `EDA_LIVE_WATCH=1`），发送 `/eda-watch status` 可查看状态；
3. 直接发送电路需求即可。构建阶段会在可见窗口中实时展示原理图符号/连线与 PCB 导入摆件，发布后自动保持最终工程窗口打开，后续布线、铺铜、过孔、丝印调整与 DRC 均直接附着该窗口实时执行。

## 按需启用 LinCode 能力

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

维护内置预设时，只改 [scripts/sync-configs.mjs](scripts/sync-configs.mjs)，然后运行 `npm run configs:sync`。七个 YAML 仍可原样用于 `--config`；构建会检查它们与源文件是否同步。自定义预设请另存为新文件，不要编辑生成的 YAML。

百炼 Pro 预设使用 `model-manager` 的 `thinkingLevel: high`。各预设通过 `agent-loop.initialTools` 控制首轮工具，使用 `eda_tool_search(names)` 或 `discover_tools` 按需加载本轮专项工具，原有审批规则仍生效。基准预设只使用 `discover_tools`。自定义配置若不用 LinCode tool-web，可单独设置 eda-workflow.standaloneWeb=true，两种实现不可同时注册。

## 开发与维护

- [代码结构与开发约束](GEMINI.md) · [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [MIT 许可](LICENSE)
