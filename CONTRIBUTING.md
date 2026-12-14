# 开发、多 Agent 协作与贡献约定

本文件汇总 LinEDA 的开发节奏、验证分工、架构红线、EDA 领域边界与多 Agent 协作规则（与 [AGENTS.md](AGENTS.md)、[GEMINI.md](GEMINI.md) 及上游框架 LinCode 保持完全一致），供人类开发者与各类编码 Agent 共同遵守。

## 1. 一次任务的节奏

1. 先运行 `git status --short` 检查当前工作树，不覆盖归属不明或无关的未提交修改。
2. 按任务范围核对实现、契约和调用方，必要时查阅 [GEMINI.md](GEMINI.md) 的板块路由。
3. 先完成一个可验证的纵向闭环，再按需抽象复用；不为了抽象引入无消费者的接口或占位文件。
4. 按影响范围验证并修复本次修改引入的问题。文档改动核对内容和引用，代码改动执行相关测试，类型变更执行 `npm.cmd run typecheck`。公共契约、构建链变更及正式交付验收保留 `npm.cmd run typecheck`、`npm.cmd run build` 和 `npm.cmd test`。遵守用户的验证授权范围，保留 CI 和提交模板要求。真实 API 密钥联调、嘉立创EDA客户端实机操作与人工交互验收交由用户确认。

## 2. 验证与实事求是原则

- **事实依据**：报告中提及的文件路径、符号名、实现行为与测试结果，必须来自本次会话实际读取或工具输出；未执行的检查不得描述为已通过，也不得把规划中的功能写成已实现。
- **确定性测试**：单测、契约测试与集成测试默认不联网、不付费、不依赖本地已安装嘉立创EDA客户端、不修改工程真实数据；涉及磁盘写入的测试使用 `os.tmpdir()` 下的 `mkdtemp` 临时目录并在 `finally` 中清理。
- **EDA 验证边界透明**：
  - 本地离线引擎可证明：`.eprj3` 语法/引用完整性、基础 ERC、设计意图规则、原理图↔PCB 逐脚网表比对、AABB 近似本地 DRC；
  - 必须交由嘉立创EDA客户端复核：客户端真实 DRC、铺铜实际填充与孤岛检测、叠层/阻抗/差分对等长、SI/PI/EMC、3D 结构干涉与可制造性（DFM）。

## 3. 代码、契约与插件规范

- **严格 TypeScript**：遵守 `tsconfig.json` 的 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`verbatimModuleSyntax`；边界输入（JSON / YAML / `.eprj3` 日志行 / CLI JSON 响应 / Tool 参数 / 外部配置）一律使用 `unknown` 并做运行时校验，禁用 `any` 与不安全类型断言。
- **插件隔离边界**：业务协作仅通过 `lincode/sdk`（经 `src/sdk.ts` 再导出）与 `src/eda/contracts/` 的 `ServiceKey` 完成，严禁插件之间互相导入内部实现。
- **时空可组合生命周期**：所有工具、命令、事件监听、定时器、子进程与嘉立创EDA无头会话在取得时立即通过 `ctx.onDispose`、`ctx.effect`、`ctx.inject` 或 `ctx.plugin` 纳入 `PluginScope`，保证卸载、休眠与事务性热重载（`reload`）时精确回收。
- **安全边界**：
  - 所有文件与 `.eprj3` 目录读写必须经过 `lincode/workspace` 公开路径守卫，阻断越界路径与符号链接逃逸；
  - 嘉立创EDA CLI 调用必须使用参数数组（`spawn` / `execFile`，禁止拼接 shell 字符串），所有写盘、脚本执行（`invoke`）与制造导出动作均受 `PolicyServiceKey` 与审批策略管控。
- **唯一运行时依赖**：基座能力一律来自 `lincode` 公开入口（`lincode/sdk`、`lincode/host`、`lincode/workspace`、`lincode/documents`）；其余优先使用 Node.js >= 24 内置能力（`node:fs`、`node:child_process`、`node:test`、`node:zlib`、`fetch` 等），不得引入其他第三方运行时依赖。

## 4. 文档同步与版本管理

- **版本号单一来源**：[src/version.ts](src/version.ts) 运行时直接读取 [package.json](package.json) 的 `version`；升级版本时同步更新 `package.json` 与受影响的文档（如 [README.md](README.md)）。
- **按需同步文档**：每次功能或契约变更同步更新受影响的架构、契约、配置与指南文档，记录实际已验证结果与已知限制。

## 5. Git 与提交规范

- **提交边界**：未经用户明确授权，不执行 `git add`、`git commit`、`git push` 等提交或推送操作。
- **提交信息格式**：与 LinCode 完全一致；当用户明确要求生成提交信息时，依据 `git status --short`、`git diff` 与最近提交基线生成版本化提交信息：
  - 第 1 行为语义化版本号（如 `0.1.0`），第 2 行留空，第 3 行起按 `1.`、`2.` 编号简述改动；
  - 每条说明对应文件、修改内容、实现机制与改动原因；不单列常规编译/测试通过流水账，不引用外部参考项目名称。

## 6. 排错与协作建议

- 设计评审与排错需明确：数据由谁拥有、生命周期由谁创建与释放（特别是 `.eprj3` 文件所有权与 `lceda-pro` 会话所有权）、失败路径如何触发并回滚。
- 提交问题或协作排查时提供：复现命令、相关文件、完整报错、嘉立创EDA客户端版本与预期/实际结果；注意脱敏，勿粘贴真实 API 密钥或私密工程数据。
