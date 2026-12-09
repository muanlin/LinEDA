# LinEDA

基于 **LinCode**「牢固的基础框架 + 可插拔的业务插件」理念构建的本地 TypeScript **AI EDA Agent**，面向 **嘉立创EDA专业版 CLI（`lceda-pro` / `easyeda-pro`）** 与 **`.eprj3` 文件夹工程格式**，覆盖原理图设计、PCB 布局布线、多级电气与规则校验、多模态视觉自检与制造文件导出全流程。

> **当前版本：1.2.1**。LinEDA 以「应用包 + LinCode 运行时依赖」形态发布：唯一运行时依赖为 `lincode`，八个 EDA 插件经 `lineda/eda/plugins/*` 公开子路径由 LinCode 宿主装配。已提供 `.eprj3` 离线引擎、嘉立创EDA CLI 桥接、六项离线校验、制造导出与 Web EDA 面板。可用样板见 [基准目录](docs/benchmarks/README.md) 与 [Type-C LDO 基准](examples/08-typec-ldo-benchmark/design.spec.json)，客户端和制造交付结果按每次运行的证据验收。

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
| [deps/lincode-1.4.6.tgz](deps) / [src/sdk.ts](src/sdk.ts) | LinCode 运行时依赖（微内核、模型、工具、策略、TUI & Web UI）与公共 SDK 出口（`lineda/sdk` = `lincode/sdk` + EDA 契约） | 已完成 |
| [bin/lineda.ts](bin/lineda.ts) / [configs](configs) | `lineda` CLI 入口（`lincode/host` 薄启动器）与五套 EDA 配置（Mock TUI/Web、DeepSeek TUI/Web、无人值守基准） | 已完成 |
| [src/eda/eprj3](src/eda/eprj3) / [src/eda/design](src/eda/design) / [src/eda/plugins/eprj3.ts](src/eda/plugins/eprj3.ts) | `.eprj3` V3 日志无损引擎、双尺度坐标、写盘前连通性门禁、增量 Patch 与 5 个 EDA 工具 | 已完成（Phase 2） |
| [src/eda/cli](src/eda/cli) / [src/eda/plugins/cli.ts](src/eda/plugins/cli.ts) / [src/eda/plugins/library.ts](src/eda/plugins/library.ts) | 嘉立创 CLI 探测与无头托管会话、官方器件库搜索与真实引脚/封装几何缓存 | 已完成（Phase 3） |
| [src/eda/verify](src/eda/verify) / [src/eda/plugins/verify.ts](src/eda/plugins/verify.ts) | 六项离线校验（Format/ERC/Lint/Intent/Netlist/AABB DRC），交付时启用走线及过孔布通检查 | 已实现（Phase 4） |
| [src/eda/manufacture](src/eda/manufacture) / [src/eda/workflow](src/eda/workflow) / [src/eda/plugins/manufacture.ts](src/eda/plugins/manufacture.ts) / [src/eda/plugins/workflow.ts](src/eda/plugins/workflow.ts) | 客户端网表/双端 DRC（含 PCB `checkDetailed`）、设计规则管理器（`eda_pcb_rules`）、增强铺铜（直连/发散）、规则驱动双层布线、多模态 PNG 截图、制造导出与权威硬件设计规范（`eda_design_rules`） | 已完成（Phase 5） |
| [src/eda/skill](src/eda/skill) / [src/eda/plugins/jlc-skill.ts](src/eda/plugins/jlc-skill.ts) / [vendor/easyeda-eprj3-skill](vendor/easyeda-eprj3-skill) | 嘉立创官方 `easyeda-eprj3-skill` 原版同步与插件化适配（`eda_skill_guide` / `eda_skill_check` / `eda_skill_run` / `/eda-skill`） | 已完成 |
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

`dev:tui` 和 `dev:web` 启动 EDA Mock 工作台（`configs/eda-mock-tui.yaml` / `configs/eda-web.yaml`）。也可直接指定其他 EDA 配置：

```powershell
node bin/lineda.ts --config configs/eda-deepseek-tui.yaml
node bin/lineda.ts --config configs/eda-deepseek-web.yaml
```

原厂资料可用 `eda_research` 按 URL 和关键词读取，直连取得的 PDF 由内置引擎提取。工作区已有的 PDF 可用 `read_document`，传入工作区相对路径。扫描版手册的图像需要另行识读。

构建先在暂存目录生成和回读工程，再发布到目标目录。已有工程只能显式 `overwrite=true` 重建，局部改动使用 `eda_project_patch`。`eda_delivery_report` 显示已执行的离线检查、客户端复核状态和最近一次制造导出的缺项。投产前仍需在客户端核对真实 DRC、铺铜和制造资料。

规则驱动布线写入、原生清线重布和 PCB 批量事务需要客户端提供命令组的开启、提交与回滚 API。工具会在 API 不可用时返回明确的失败信息。

## 文档导航

- 总体方案与实施计划：[docs/DESIGN_PROPOSAL.md](docs/DESIGN_PROPOSAL.md)
- 开发、多 Agent 协作与贡献规范：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全策略：[SECURITY.md](SECURITY.md)

## License

[MIT](LICENSE)
