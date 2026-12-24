# LinEDA 项目上下文

[启动器](bin/lineda.ts) 通过 `lincode/host` 装配应用插件。运行时以 [package.json](package.json) 和锁文件为准，发布时随包携带。

## 非标准命令与项目约束

- **命令与入口**：Windows PowerShell 下使用 `npm.cmd run typecheck`、`npm.cmd run build`、`npm.cmd test`、`npm.cmd run dev:tui`、`npm.cmd run dev:web` 及 `lineda` 全局入口（`bin/lineda.ts`，`lincode/host` 薄启动器；无百炼凭据时默认 Mock，有凭据时默认百炼 Flash，可用 `LINEDA_DEFAULT_PROFILE` 覆盖）。打包安装验收：`node scripts/verify-pack.mjs`（可加 `--lincode-tgz` 做跨运行时版本验证）；应用包插件清单校验：`npm.cmd run plugin:check`。
- **版本号单一来源**：当前包版本为 `1.4.1`，[src/version.ts](src/version.ts) 从 [package.json](package.json) 读取。同步 `package-lock.json` 和受影响文档。
- **产品默认与品牌化**：交互六套配置（Mock TUI/Web、百炼 Flash TUI/Web、百炼 Pro TUI/Web）默认 `defaultMode: build`、`defaultPermission: auto-safe`（自动审批；高危命令、保护路径与 Plan 门禁仍拦截），基准配置 `build + allow-all`。百炼两个模型均使用应用包 `model-bailian` 插件，启用 `enable_thinking`，并通过 OpenAI 兼容协议传递图像附件与工具定义。两套 TUI 配置经应用子路径 `lineda/tui/plugins/logo` 装配旧版半块字形 Logo，由 LinCode 的公开 `TuiLogoKey` 服务加载。`cli-tui` 配置保留 `productName: LinEDA` 与同步到包版本的 `productVersion`。Logo 源码随应用维护，框架依赖更新无需改动字模。[tests/integration/eda-configs.test.ts](tests/integration/eda-configs.test.ts) 断言品牌版本同步防漂移。
- **预设维护**：七个运行配置由 [scripts/sync-configs.mjs](scripts/sync-configs.mjs) 统一维护；执行 `npm.cmd run configs:sync` 同步 YAML，构建会检查有无漂移。PCB 布线、回读与本地 DRC 共用 `src/eda/shared/pcb-geometry.ts`；`.eprj3` 草稿标记和设计快照集中于 `src/eda/eprj3/project-metadata.ts`。
- **百炼共享设置**：模型清单、Flash/Pro 默认模型、API 地址与环境变量名集中于 `src/eda/shared/bailian-config.ts`，启动器和模型适配器共同读取。百炼使用 `BAILIAN_API_KEY`，原厂搜索使用独立的 `DEEPSEEK_API_KEY`。LinCode `tool-web` 提供通用搜索，`eda_research` 用于原厂资料。会话存入 `.lineda/sessions`，导出到 `.lineda/exports`。
- **插件隔离边界**：业务协作仅通过 `ServiceKey` 与 SDK 完成，严禁插件之间互相导入内部实现，并由 [tests/contracts/architecture-boundaries.test.ts](tests/contracts/architecture-boundaries.test.ts) 自动化强制守卫（`src/eda/**` 相对导入必须留在 `eda/` 内，裸导入仅允许 `node:*` 与 `lincode/*`）。EDA 契约正典位于 `src/eda/contracts/`（服务键经 `lincode/sdk` 的 `defineServiceKey` 声明）；`src/sdk.ts` 只做 `lincode/sdk` 与 EDA 契约的再导出。
- **改动与代码风格**：严格遵守 `tsconfig.json`（`strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`verbatimModuleSyntax`），源码保持零 `any`；边界输入（JSON / YAML / `.eprj3` 日志记录 / CLI JSON 响应 / Tool 参数）一律按 `unknown` 做运行时校验。唯一运行时依赖为 `lincode`（宿主框架）；EDA 域代码不得引入其他第三方运行时依赖，路径守卫与 PDF 解析复用宿主公开入口 `lincode/workspace`、`lincode/documents`。
- **EDA 工程与校验红线**：
  - 坐标单位严格区分：原理图（`SCH_PAGE` / `SYMBOL`）为 `10 mil`（`0.01 inch`），PCB（`PCB` / `FOOTPRINT`）为 `mil`，旋转角度逆时针为正；
  - 客户端会话生命周期受 `PluginScope` 托管，所有无头会话必须在任务结束或异常退出时关闭释放；
  - 客户端工程保存并回读后从独立副本发布。目标占用时恢复原工程项并保留已验证暂存成果，可用 `eda_project_retry_publish` 按原覆盖权限重试。发布 rename 对 Windows 句柄锁 EPERM/EBUSY/EACCES 指数退避，回滚异常时保留备份路径。增量 Patch 保留写入前备份，客户端 PCB 命令组记录提交、保存与回滚结果；
  - 预检、构建、布线、发布重试和联网研究工具返回 `outcome` 下一步；PCB 回滚须同时由画布与磁盘回读确认，截图以多模态图像内容按需传给模型；
  - 模型工程绘制与修改使用嘉立创EDA CLI。客户端断连、绘制或保存失败时终止发布。SDK 显式 `mode='offline'` 仅用于开发和离线校验，生成的草稿带 `.lineda-offline-draft.json`，客户端无头会话、观战和预览拒绝打开该草稿；
  - 明确区分「本地离线校验已证明」与「客户端必须复核（真实 DRC、铺铜填充、叠层阻抗、SI/PI、3D 干涉）」。

## 按需阅读

| 任务 | 入口 |
| --- | --- |
| 开发与验证 | [CONTRIBUTING.md](CONTRIBUTING.md)、[回归基准](docs/benchmarks/README.md) |
| 宿主、装配和打包 | [README.md](README.md)、`src/eda/contracts/`、`src/eda/plugins/`、`scripts/verify-pack.mjs` |
| 工程读写与离线校验 | `src/eda/eprj3/`、`src/eda/verify/`、`src/eda/design/` |
| 客户端、布线及制造 | [布线与保存复核](docs/ROUTING_RECOVERY.md)、`src/eda/cli/`、`src/eda/manufacture/` |
| 角色调度、工具及面板 | [分阶段设计](README.md#单模型分阶段设计)、`src/eda/workflow/`、`src/eda/skill/`、`src/eda/plugins/` |
