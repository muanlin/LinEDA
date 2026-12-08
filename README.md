# LinEDA

基于 **LinCode**「牢固的基础框架 + 可插拔的业务插件」理念构建的本地 TypeScript **AI EDA Agent**，面向 **嘉立创EDA专业版 CLI（`lceda-pro` / `easyeda-pro`）** 与 **`.eprj3` 文件夹工程格式**，覆盖原理图设计、PCB 布局布线、多级电气与规则校验、多模态视觉自检与制造文件导出全流程。

> **当前阶段**：Phase 0–6 全部规划能力已落地并通过全量自动化验证（LinCode v1.4.1 微内核底座 + `.eprj3` 离线工程引擎 + 嘉立创EDA CLI 无头桥接与器件库 + 五级离线规则校验 + 客户端制造交付与视觉闭环工作流 + Web UI EDA 专属面板 + Type-C 5V→3.3V LDO 样板基准）。

## 核心设计理念

1. **承接 LinCode 微内核与零运行依赖**：沿用 Node.js >= 24、严格 TypeScript（零 `any`）、零第三方运行时依赖优先、四层单向依赖边界与 `PluginScope` 时空可组合生命周期管理。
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
| [src/contracts](src/contracts) / [src/runtime](src/runtime) / [src/sdk.ts](src/sdk.ts) | 微内核、插件作用域、事件总线、依赖拓扑与公共 SDK（`lineda/sdk`） | 已完成（Phase 1） |
| [src/model](src/model) / [src/tools](src/tools) / [src/plugins](src/plugins) / [src/web](src/web) | 多模型/多模态、工具审批、会话压缩、子代理、TUI & Web UI 与内置插件 | 已完成（Phase 1） |
| [bin/lineda.ts](bin/lineda.ts) / [configs](configs) | `lineda` CLI 入口与多套开箱配置（Mock/DeepSeek/Anthropic/GLM/Xfyun） | 已完成（Phase 1） |
| [src/eda/eprj3](src/eda/eprj3) / [src/eda/design](src/eda/design) / [src/plugins/eda-eprj3.ts](src/plugins/eda-eprj3.ts) | `.eprj3` V3 日志无损引擎、双尺度坐标、写盘前连通性门禁、增量 Patch 与 5 个 EDA 工具 | 已完成（Phase 2） |
| [src/eda/cli](src/eda/cli) / [src/plugins/eda-cli.ts](src/plugins/eda-cli.ts) / [src/plugins/eda-library.ts](src/plugins/eda-library.ts) | 嘉立创 CLI 探测与无头托管会话、官方器件库搜索与真实引脚/封装几何缓存 | 已完成（Phase 3） |
| [src/eda/verify](src/eda/verify) / [src/plugins/eda-verify.ts](src/plugins/eda-verify.ts) | 五级离线规则引擎（Format/ERC/Lint/Intent/Netlist/AABB DRC）与双栏透明边界报告 | 已完成（Phase 4） |
| [src/eda/manufacture](src/eda/manufacture) / [src/eda/workflow](src/eda/workflow) / [src/plugins/eda-manufacture.ts](src/plugins/eda-manufacture.ts) / [src/plugins/eda-workflow.ts](src/plugins/eda-workflow.ts) | 客户端网表/双端 DRC（含 PCB `checkDetailed`）、设计规则管理器（`eda_pcb_rules`）、增强铺铜（直连/发散）、规则驱动双层布线、多模态 PNG 截图、制造导出与权威硬件设计规范（`eda_design_rules`） | 已完成（Phase 5） |
| [src/eda/skill](src/eda/skill) / [src/plugins/eda-jlc-skill.ts](src/plugins/eda-jlc-skill.ts) / [vendor/easyeda-eprj3-skill](vendor/easyeda-eprj3-skill) | 嘉立创官方 `easyeda-eprj3-skill` 原版同步与插件化适配（`eda_skill_guide` / `eda_skill_check` / `eda_skill_run` / `/eda-skill`） | 已完成 |
| [src/plugins/eda-web-panel.ts](src/plugins/eda-web-panel.ts) / [examples/08-typec-ldo-benchmark/design.spec.json](examples/08-typec-ldo-benchmark/design.spec.json) | Web UI EDA 控制面板（工程/BOM/校验/截图）与 Type-C 5V→3.3V LDO 样板基准 | 已完成（Phase 6） |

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

## 文档导航

- 总体方案与实施计划：[docs/DESIGN_PROPOSAL.md](docs/DESIGN_PROPOSAL.md)
- 开发、多 Agent 协作与贡献规范：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全策略：[SECURITY.md](SECURITY.md)

## License

[MIT](LICENSE)
