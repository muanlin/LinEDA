# LinEDA 项目上下文

基于 **LinCode**「牢固的基础框架 + 可插拔的业务插件」理念构建的本地 TypeScript **AI EDA Agent**（Node.js >= 24），面向嘉立创EDA专业版 CLI（`lceda-pro` / `easyeda-pro`）与 `.eprj3` 工程格式，覆盖原理图设计、PCB 布局布线、多级电气/规则校验、视觉自检与制造文件导出全流程。所有功能判断均以实际代码、工作树与自动化契约测试为准。

## 非标准命令与项目约束

- **命令与入口**：Windows PowerShell 下使用 `npm.cmd run typecheck`、`npm.cmd run build`、`npm.cmd test`、`npm.cmd run dev:tui`、`npm.cmd run dev:web` 及 `lineda` 全局入口（`bin/lineda.ts`）。
- **版本号单一来源**：当前包版本为 `1.1.0`，[src/version.ts](src/version.ts) 从 [package.json](package.json) 读取。同步 `package-lock.json` 和受影响文档。
- **插件隔离边界**：沿用 LinCode 四层单向依赖约束——业务协作仅通过 `src/contracts/` 中的 `ServiceKey` 与 `src/sdk.ts` 完成，严禁插件之间互相导入内部实现，并由 [tests/contracts/architecture-boundaries.test.ts](tests/contracts/architecture-boundaries.test.ts) 自动化强制守卫（同时强制 `src/eda/**` 仅允许依赖 `eda/`、`contracts/`、`core/`）。
- **改动与代码风格**：严格遵守 `tsconfig.json`（`strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`verbatimModuleSyntax`），源码保持零 `any`；边界输入（JSON / YAML / `.eprj3` 日志记录 / CLI JSON 响应 / Tool 参数）一律按 `unknown` 做运行时校验，零第三方运行时依赖优先。
- **EDA 工程与校验红线**：
  - 坐标单位严格区分：原理图（`SCH_PAGE` / `SYMBOL`）为 `10 mil`（`0.01 inch`），PCB（`PCB` / `FOOTPRINT`）为 `mil`，旋转角度逆时针为正；
  - 客户端会话生命周期受 `PluginScope` 托管，所有无头会话必须在任务结束或异常退出时关闭释放；
  - 工程构建在暂存目录回读后发布，增量 Patch 保留写入前备份以供回滚。明确记录客户端 PCB 命令组的提交、保存与回滚结果；
  - 明确区分「本地离线校验已证明」与「客户端必须复核（真实 DRC、铺铜填充、叠层阻抗、SI/PI、3D 干涉）」。

## 按需阅读路由（板块隔离，避免通读全仓）

| 文档 / 板块 | 适用任务范围 | 必读文档 | 源码范围（规划与现状） |
| :--- | :--- | :--- | :--- |
| **总体架构与实施路线** | 方案评审、底座选型、阶段拆解与验收门禁 | [docs/DESIGN_PROPOSAL.md](docs/DESIGN_PROPOSAL.md) | 架构总览与 Phase 0–6 规划 |
| **开发规范与协作边界** | 编码风格、严格 TS、验证分工、版本化提交信息 | [CONTRIBUTING.md](CONTRIBUTING.md) | 全仓通用约束 |
| **基础工具与版本入口** | 包根定位、版本号读取、构建脚本 | [README.md](README.md) | `src/core/shared/package-root.ts`, `src/version.ts`, `scripts/build.mjs` |
| **LinCode 内核与底座** | （Phase 1 已接入）微内核、插件管理、模型、工具、策略、TUI/Web UI | [docs/DESIGN_PROPOSAL.md](docs/DESIGN_PROPOSAL.md) | `src/contracts/*`, `src/runtime/*`, `src/model/*`, `src/plugins/*`, `bin/lineda.ts` |
| **`.eprj3` 离线引擎与校验** | （Phase 2 & 4 已实施）V3 日志格式解析/构建、几何提取、连通性预检、增量 Patch、五级离线校验 | [docs/DESIGN_PROPOSAL.md](docs/DESIGN_PROPOSAL.md) | `src/eda/eprj3/*`, `src/eda/design/*`, `src/eda/verify/*`, `src/plugins/eda-eprj3.ts`, `src/plugins/eda-verify.ts` |
| **嘉立创EDA CLI 桥接与交付** | （Phase 3 & 5 已实施）CLI 自动探测、无头会话、器件库、铺铜/布线、截图与制造导出 | [docs/DESIGN_PROPOSAL.md](docs/DESIGN_PROPOSAL.md) | `src/eda/cli/*`, `src/eda/manufacture/*`, `src/plugins/eda-cli.ts`, `src/plugins/eda-library.ts`, `src/plugins/eda-manufacture.ts` |
| **EDA 工作流与 Web 面板** | （Phase 5 & 6 已实施）多角色子代理评审、视觉自检闭环、Web 画布/网表/DRC 面板 | [docs/DESIGN_PROPOSAL.md](docs/DESIGN_PROPOSAL.md) | `src/eda/workflow/*`, `src/plugins/eda-workflow.ts`, `src/plugins/eda-web-panel.ts` |
