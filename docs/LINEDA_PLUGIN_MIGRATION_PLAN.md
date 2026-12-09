# LinEDA 改动方案：将 EDA 能力迁为独立应用插件

## 开工条件与交付目标

先完成 [LinCode 宿主改动方案](LINCODE_HOST_MIGRATION_PLAN.md)。收到 LinCode 的 commit SHA、可安装版本或 `.tgz` 后，以新源码和打包产物确认真实导出、参数和插件 API。若交付合同与下文建议命名有差异，在 LinEDA 实现之前对照修正。

目标安装形态为**一个 LinEDA 应用包和一份 LinCode 运行时依赖**。保持 `lineda` 命令、现有 EDA 工具名、工程格式和工作区。LinEDA 管理器件资料、EDA 规则、工作流和嘉立创 CLI。LinCode 管理模型、Agent 循环、插件运行时、会话、审批、TUI 和 Web 宿主。升级 LinCode 时从其正式包或经核对的构建包更新依赖与锁文件。

## LE-1：先建立并行入口，跑通最小链路

1. 在当前工作树留住旧入口和所有暂存、未暂存的功能改动。将收到的 LinCode 包固定到确切版本，开发时可暂用交付的 `.tgz`。同一进程仅解析一份 LinCode 运行时。
2. 单独验证候选入口的启动选项。应用根指向 LinEDA 安装位置，工作区取用户启动目录。状态目录设为 `.lineda`，显式保留各配置的已有会话路径。候选入口先用 Mock 配置，不更改用户默认启动方式。
3. 先迁入 `eda-eprj3`、`eda-verify` 所需契约和离线组件，通过独立宿主加载。复用 Type-C LDO 样板，检验构建、解析、逐脚网表与离线校验。核对原理图坐标 10 mil/单位、PCB 坐标 1 mil/单位。
4. 在另一个临时工程目录启动打包后的候选入口，验证从 LinEDA 安装位置加载 EDA 插件与 Skill，从工程目录读取和写入工程。记录旧入口与候选入口同一案例的结果。

## LE-2：迁出 EDA 领域代码和框架内注册

建议将实现收口到 `src/eda/`，新增公开契约文件与插件入口。插件 ID 不变，仍由宿主按依赖拓扑装配。

| 现有位置 | 迁移目标与要求 |
| --- | --- |
| `src/contracts/services/eda.ts`、`src/contracts/events.ts` 中的 EDA 事件 | 迁入 `src/eda/contracts/`。使用 `lincode/sdk` 的 `defineServiceKey`。保留七个 EDA 服务 ID 与 `eda:*` 事件名称和事件数据。通过 LinEDA 自己的 SDK 提供 EDA 类型与事件，给现有 `lineda/sdk` 消费者保留兼容出口。 |
| `src/plugins/eda-*.ts` | 迁入 `src/eda/plugins/`，保留 `eda-eprj3`、`eda-cli`、`eda-library`、`eda-verify`、`eda-manufacture`、`eda-workflow`、`eda-web-panel` 和 `eda-jlc-skill` 八个 ID。插件源码、资产和发布包的 JS 与声明文件一起构建。 |
| `src/catalog.ts` 中的 EDA 注册 | 改为 LinEDA 应用基础配置中显式的 `packageName` / `subpath` 条目。用 LinEDA 包导出的插件子路径，打包后由应用根解析。同一包的八个入口以各自 ID 声明。 |
| `src/runtime/dsh-compat.ts`、`src/plugins/plugin-builder-templates.ts` 中的 EDA 项 | 让 EDA 插件及示例消费 LinEDA 契约，DSH 优先使用规范服务 ID（例如 `eda.eprj3`）。对现有别名先检索使用方，有使用方就提供迁移或兼容入口。确认外部插件与示例可以使用新 SDK 后，再移除宿主中的 EDA 映射。 |
| `src/eda/**` 对框架内部文件的引用 | 宿主服务与类型只经其公开 SDK。路径校验使用经过验证的公开入口，PDF 联网读取复用公开解析器。以 LinEDA 自身模块 URL 定位官方 Skill 资产。工具元数据、事件和资源清理由现有 `PluginScope` 持续负责。 |

`packages` 工作区或单包子路径都可以实现隔离。首版优先保留一个 LinEDA 发布包，用公开子路径承载插件入口，减少额外包的发布工作。构建时确保 `lincode` 作为外部依赖装载，避免打包器再内嵌一份框架。

## LE-3：迁移规则、权限和运行配置

- 将 LinEDA 现有 Agent Loop 中的硬件工作流入口提示移到 EDA 工作流插件。首次装配可从可信 EDA 配置注入简短静态说明；宿主上下文贡献接口就绪后，注册简短、按阶段变化的指引。继续使用 `eda_workflow_stage` 和 `eda_design_rules` 查询详细规则。确认 TUI、Web、Headless 以相同规则工作，恢复历史会话后能得到当期提示。
- 将现有 `policy-mode` 内的 EDA 名单按行为迁到 LinEDA 应用配置。架构契约中的 `readOnly` 与真实副作用一致。重点审查 `eda_delivery_report` 的可选截图输出和调用原生操作的工具，按参数确认是否写盘，保留当前功能所需的审批。沿用宿主对工作区外路径、自有源码、Shell 和外部插件的限制。
- 迁移 `eda-mock-tui`、`eda-web`、`eda-deepseek-tui`、`eda-deepseek-web`、`eda-benchmark` 五套配置。记录原工具可见性和模式默认值。官方 Skill、真实 PDF 阅读、库查找、发布重试、离线草稿保护和可见预览均随原 EDA 插件继续工作。
- Web 面板保持使用宿主的注册接口。只把产品专属 UI 放在 EDA 面板或 LinEDA 自有资源中。已有运行数据通过 `.lineda` 兼容路径读取，切换时不自动重命名会话或工程文件。

## LE-4：切换产品入口与框架更新方式

1. 等并行入口和旧入口的验收齐备后，将 `bin/lineda.ts` 切换为调用 `lincode/host` 的薄启动器。应用继续从 LinEDA 自己的 `package.json` 读取产品版本并提供默认配置。构建后的安装包要能从任意工程目录运行。
2. 把 LinCode 源码子集的旧 `--update` 流程与新依赖更新流程分开。依赖模式下默认只检查候选版本，实际更新固定依赖和 npm 锁文件，安装候选版本并跑验收后才采用。若保留 `lineda --update` 的名称，先改其路由与帮助文字，确保它不能进入旧的源码覆盖流程。现有源码子集锁和回滚快照按原位置保留到切换验收结束。
3. 在两个明确的 LinCode 版本上运行**同一份 LinEDA 插件产物**。先从来源验证版本与兼容 API，再运行同一套测试。日常更新只改 LinCode 依赖和锁文件。若新版本升级失败，恢复上一版依赖与锁文件，用原有工程重跑。
4. 双版本通过后再清理 LinEDA 内的框架副本。先列出拟移除的确切文件，检查它们在已发布的宿主包中有对应能力且无 LinEDA 专有改动。迁移和清理分阶段审核。已有业务改动、未跟踪资料、工程产物及用户会话保留，提交行为遵循项目规则与用户授权。

## 验收矩阵

| 场景 | 通过条件 |
| --- | --- |
| 装配与权限 | 独立包安装后，用包含完整插件集的 EDA 配置装配八个 EDA 插件及 `read_document`。其他预设按各自配置加载。Plan 允许资料查询和离线读取，Build 写操作走正常审批。停用 EDA 插件后，独立 LinCode 的普通工具照常使用。 |
| 离线设计 | Type-C LDO 样板通过已使用的离线校验。网表、工程格式、PCB 布通和电气约束结果与本地基线对齐。离线草稿仍无法送客户端复核。 |
| 跨版本更新 | 在两个已取得的 LinCode 版本上装配同一个插件构建，分别跑 Mock、PDF、LDO、Web 面板和权限用例。升级前后对照 EDA 源码、配置及指定工程文件的哈希。 |
| 发布与入口 | 编译、现有测试和发行包安装测试通过。在项目目录外启动 `lineda`，装配正确的配置与静态资源。能读回已有 `.lineda` 会话及恢复正确的权限边界。 |
| 客户端实机 | 由用户在嘉立创EDA专业版确认工程可编辑、原理图及 PCB DRC、铺铜、Gerber/BOM/CPL 和会话释放。记录客户端版本与产物。实机结论与离线结果分别记录。 |

首次实施以新 LinCode 的源码和实际包为准。先完成 LE-1 并展示可运行证据，再迁移正式入口。若收到的 LinCode 版本只完成公开宿主、尚未提供动态上下文接口，先交付静态提示词加 `eda_workflow_stage` 的兼容路径，保留后续切换位置。
