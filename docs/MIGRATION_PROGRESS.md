# LinEDA 插件化迁移进度与验收记录

对应方案：[LINEDA_PLUGIN_MIGRATION_PLAN.md](LINEDA_PLUGIN_MIGRATION_PLAN.md)（宿主侧：[LINCODE_HOST_MIGRATION_PLAN.md](LINCODE_HOST_MIGRATION_PLAN.md)）。
本文件只记录实际执行过的验证；「本地离线已证明」与「嘉立创EDA客户端必须复核」严格分开。

## 宿主依赖基线（已核实）

- LinCode 仓库：`https://github.com/muanlin/LinCode`，本地 `E:\LinCode` 的 `master` 与 `origin/master` 一致。
- 版本：**1.4.5**，commit `57e065d91088b0cacddcccc8269b241be423e45b`。
- 公开入口（已核对源码与打包产物）：`lincode/host`（`startFromAppConfig` / `resolveBootstrapAppConfig` / `runBootstrap` / `ApplicationHostOptions`）、`lincode/sdk`（含 `defineServiceKey` / `definePlugin` / `AgentInstructionRegistryKey`）、`lincode/workspace`（`resolveSafeExistingPath` / `resolveSafeWritePath` 等）、`lincode/documents`（`extractPdfTextFromBuffer`）。
- `lincode/workspace`、`lincode/documents` 的实现与 LinEDA 工作树 `src/core/shared/path-guard.ts`、`pdf-text.ts` 逐字节一致（SHA256 对比），可安全替换引用。
- 宿主侧验证：`npm run typecheck` 通过；`tests/integration/application-host.test.ts` + `tests/integration/packaging-and-npm-plugin.test.ts` 共 4/4 通过。
- 交付包：`deps/lincode-1.4.5.tgz`（npm shasum `e2bada44d371b0899ae93160f4cfc3eec7fc85e5`），LinEDA 以 `file:deps/lincode-1.4.5.tgz` 固定。

## LE-1 并行候选入口（已完成，2026-12-10）

### 改动

- `package.json`：新增唯一运行时依赖 `lincode`（固定 tgz）；发布形态用 `bundleDependencies: ["lincode"]` 随包携带运行时（npm 对发布包内 `file:` tarball 依赖解析不可靠，实测 ENOENT；LinCode 正式发布到 registry 后应改为精确版本号并移除 bundle）。新增插件子路径导出 `./eda/plugins/eprj3`、`./eda/plugins/verify` 与包级 `lincode` 清单字段（apiVersion 1.0，permissionTier workspace-write，多入口包省略 pluginId）。
- EDA 契约正典迁至 `src/eda/contracts/eda.ts`（服务键经 `lincode/sdk` 的 `defineServiceKey` 声明，7 个服务 ID 不变）；`src/eda/contracts/events.ts` 承载 6 个 `eda:*` 事件。`src/contracts/services/eda.ts` 与 `src/contracts/events.ts` 保留过渡期兼容出口（架构边界测试中登记为显式豁免，LE-4 移除）。
- `src/eda/**` 27 个文件改引用：EDA 契约 → `../contracts/eda.ts`；路径守卫 → `lincode/workspace`；PDF 解析 → `lincode/documents`。
- `eda-eprj3`、`eda-verify` 实现迁至 `src/eda/plugins/eprj3.ts`、`verify.ts`（框架类型/服务键经 `lincode/sdk`，默认导出插件定义）；旧路径 `src/plugins/eda-*.ts` 保留再导出 shim，旧组合根与既有测试不受影响。
- 新增候选入口 `bin/lineda-next.ts`（`lincode/host` 薄启动器：applicationRootDir=LinEDA 安装位置、workspaceStateDir=`.lineda`、默认配置 `configs/eda-next-mock-tui.yaml`、工作区取启动目录）；旧入口 `bin/lineda.ts` 未改动。
- 新增 `configs/eda-next-mock-tui.yaml`：Mock 模型 + LinCode 内置插件 + 两个 EDA 插件子路径条目；EDA 工具名单经 `policy-mode` 的 `additionalReadOnlyTools` / `additionalBuildTools` 显式声明。
- 新增 `tests/integration/eda-next-host.test.ts`（已加入 `npm test`）与 `scripts/verify-next-pack.mjs`（打包安装验收，可复用于 LE-4 跨版本）。

### 已验证结果（本地离线）

| 验证 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck`（Node v24.22.1） | 通过 |
| 构建 | `npm run build` | 通过 |
| 既有完整测试套件 | `npm test` | 408/408 通过（test-output/le1-full-test.log） |
| 双宿主同案例对比 | `node --test tests/integration/eda-next-host.test.ts` | 通过：独立 LinCode 宿主经 `packageName`+`subpath` 从 LinEDA 包 dist 装配 eprj3/verify；Type-C LDO 样板 预检→离线构建→解析→几何→全量校验 与旧入口逐字段一致；Plan 放行 EDA 只读、拒绝写入；原理图 J1=(100,400)（10 mil 单位）、PCB J1=(260,580)（mil）、板框 45×30mm 折算 mil |
| 打包安装验收 | `node scripts/verify-next-pack.mjs` | 通过：仓库外临时目录安装 lineda-1.1.0.tgz（lincode 运行时嵌套携带）；从独立工程目录 headless 冒烟（Mock 回复正常，退出码 0）；9 个 EDA 工具装配；LDO 离线构建+六级门禁 0 错 0 警；工程与 `.lineda-offline-draft.json` 落在启动目录，应用安装位置无写入 |

### 边界与已知限制

- 以上均为本地离线证明；客户端真实 DRC、铺铜填充、叠层阻抗、SI/PI、3D 干涉仍必须由用户在嘉立创EDA专业版复核（本阶段未涉及客户端调用）。
- 候选入口尚未迁移 `eda-cli` / `eda-library` / `eda-manufacture` / `eda-workflow` / `eda-web-panel` / `eda-jlc-skill`（LE-2），硬件工作流提示词与五套正式配置未迁（LE-3），`lineda` 正式入口与 `--update` 未切换（LE-4）。
- 应用 npm 插件的工作区根按产品约定取启动目录（宿主仅对内置插件注入 rootDir）；`workspaceDir` 与 cwd 不一致的嵌入式调用需显式传 `config.rootDir`。
- 开发机验证使用系统 Node v24.22.1（`C:\Program Files\nodejs`）；会话内置 shell 默认 Node 22 不满足 engines，命令需显式前置系统 node 路径。

## LE-2 EDA 领域代码与插件注册（已完成，2026-12-10）

### 改动

- 八个 EDA 插件实现全部迁至 `src/eda/plugins/`：`eprj3.ts`、`verify.ts`、`cli.ts`、`library.ts`、`manufacture.ts`、`workflow.ts`、`web-panel.ts`、`jlc-skill.ts`。框架类型与服务键（`definePlugin`/`ToolRegistryKey`/`CommandRegistryKey`/`WebServerServiceKey`/`defineRichTool` 等）一律经 `lincode/sdk`；EDA 键与类型经 `../contracts/eda.ts`；每个文件默认导出插件定义供宿主 `packageName`+`subpath` 装配。
- 旧路径 `src/plugins/eda-*.ts` 全部改为再导出 shim，旧组合根 catalog 与既有 17 个 EDA 测试文件零改动继续工作。
- `package.json` 新增全部 8 个插件子路径导出及 `./eda/contracts`、`./eda/contracts/events`。
- `src/sdk.ts` 的 EDA 键/类型改为从正典 `./eda/contracts/eda.ts` 导出（`export *`），并新增 `EdaEventMap`/`EdaEventName` 类型出口；`lineda/sdk` 既有消费者引用相等性不变（架构测试 6 继续通过）。
- 官方 Skill 资产定位改用 EDA 域自有 `src/eda/shared/package-root.ts`（不再依赖框架 `core/shared`）；`src/eda/**` 对框架内部文件的相对引用已清零（路径守卫/PDF 解析在 LE-1 已切到 `lincode/workspace`、`lincode/documents`）。
- DSH 别名核查：examples/tests 中未发现 camelCase EDA 别名（`edaEprj3` 等）使用方；规范 ID（如 `eda.eprj3`）在新旧宿主均可经 `resolveDshServiceKey` 解析（LinCode 对未知 ID 回退 `defineServiceKey(id)`）。旧宿主 `dsh-compat`/`plugin-builder-templates` 的 EDA 映射过渡期保留，LE-4 清理时随框架副本移除。
- 构建脚本无需改动：`tsc` 直编译不内嵌框架，`lincode` 保持外部依赖（dist 插件以裸导入 `lincode/sdk` 解析到安装位置的运行时）。

### 已验证结果（本地离线）

- `npm run typecheck`、`npm run build` 通过。
- `tests/integration/eda-next-host.test.ts` 扩展为完整插件集：7 个 EDA 插件（mock-tui 配置）+ Skill 资产从包内 vendor 解析 + `read_document` 内置工具 + 候选/旧入口 EDA 工具集合逐一对齐 + LDO 链路双宿主一致。
- 完整套件 414/414 通过（test-output/le3-full-test.log，含 LE-3 新增测试）。

## LE-3 规则、权限与运行配置（已完成，2026-12-10）

### 改动

- 硬件工作流提示词从旧 `agent-loop` 内嵌文本迁至 `src/eda/plugins/workflow.ts`，经宿主 `AgentInstructionRegistryKey` 动态注入（Plan/Build 均适用）。旧入口 agent-loop 不消费该接口且旧配置未装配 agent-instructions，不会重复注入；旧 agent-loop 内嵌文本过渡期保留，LE-4 清理时随框架副本移除。
- 五套候选配置就位：`configs/eda-next-{mock-tui,web,deepseek-tui,deepseek-web,benchmark}.yaml`。EDA 工具名单（28 只读 + 19 写入，与旧 policy-mode 内置名单一致）经 `additionalReadOnlyTools`/`additionalBuildTools` 显式声明；`protectedSourceDirs`、`defaultPermission: ask`（deepseek 两套）、`defaultMode`/`defaultPermission: allow-all`（benchmark）按原值保留。
- 会话路径兼容：宿主 `storage-jsonl` 默认目录是 `.lincode/sessions`，候选 web/deepseek 配置显式写回 `.lineda/sessions`，benchmark 显式 `.lineda/benchmark-sessions`；状态目录统一 `.lineda`。
- Web 面板经宿主公开 `WebServerServiceKey.registerPanel/registerApi` 注册（类型检查证明接口一致），`eda:render:captured` 等事件经 `EdaEventMap` 显式类型化订阅。
- deepseek 候选配置暂不装配 `updater`（LinCode 自更新不适用应用包形态）；依赖更新检查由 LE-4 产品入口实现。

### 审查记录：按参数写盘的工具

- `eda_delivery_report`：默认调用纯只读（inspect + 离线校验 + 读缓存制造产物）；传 `screenshotOutDir` 时经 manufacture 服务在工程目录内写 PNG（客户端原生截图），传 `runClientChecks=true` 时调用客户端 DRC。工具自身未声明 `metadata.readOnly`，只读放行来自策略名单（与旧入口一致，保持功能不变）；截图/客户端路径受 path-guard 与客户端可用性护栏约束。`eda_render_screenshot` 同理（只读名单中的写盘工具，旧行为保留）。**风险记录**：Plan 模式允许这两类工具按参数写截图/调客户端，属既有产品行为；若后续要求 Plan 绝对只读，需将其移入 Build 名单（行为变更，需用户确认）。
- 权限档位默认值核查：新旧 `mode-manager` 未配置时均为 `allow-all`，交互 TUI 由用户切换档位；deepseek 配置显式 `ask`。候选配置与旧配置默认值一致。

### 已验证结果（本地离线）

- `tests/integration/eda-next-configs.test.ts`：五套配置独立宿主装配、EDA 插件数量（7/8/7/8/6）与包来源、模式/权限默认值、Plan 放行只读/拒绝写入、benchmark build+allow-all 放行、`.lineda` 会话路径、`eda_workflow_stage` 动态指令注入，全部通过。
- Build 审批链路：`eda-next-host.test.ts` 显式切 `ask` 档位后写入工具经审批拒绝（headless approval-tui 安全回退），只读仍放行。
- DeepSeek 配置装配用占位密钥离线验证（激活不发网络请求）；真实模型联调交由用户。

## LE-4 产品入口与框架更新方式（已完成，2026-12-10）

### 改动

- `bin/lineda.ts` 改为 `lincode/host` 薄启动器：applicationRootDir=LinEDA 安装位置、workspaceStateDir=`.lineda`、默认配置 `configs/eda-next-mock-tui.yaml`；产品级 `--version`/`--help` 输出 LinEDA 品牌与运行时版本；`--update`/`--check-update` 路由为 LinCode 依赖更新检查（报告依赖声明/安装版本，registry 可达时比对最新版，离线优雅降级，输出升级指引，不自动改动依赖）；`--init-framework-lock`/`--rollback-update`（源码子集锁与回滚快照）及其余选项委托宿主保留。启动期自动更新在应用形态由宿主禁用（applicationRootDir 存在即跳过）。
- `bin/lineda-next.ts` 候选别名保留（与正式入口行为一致）；旧框架入口 `node src/bootstrap.ts` 保留可用。（二者已在清理阶段移除，见下文。）
- `scripts/verify-next-pack.mjs` 升级：验证正式入口 `dist/bin/lineda.js`（冒烟 + `--version`），新增 `--lincode-tgz` 选项替换嵌套运行时做跨版本验证。（清理阶段重命名为 `scripts/verify-pack.mjs`。）

### 双版本验收（本地离线）

| 运行时版本 | 命令 | 结果 |
| --- | --- | --- |
| lincode 1.4.5（随包 bundle） | `node scripts/verify-next-pack.mjs` | 通过：安装→冒烟→`LinEDA v1.1.0 (LinCode runtime v1.4.5)`→9 工具装配→LDO 六级门禁 0 错 0 警→单位红线→落点 |
| lincode 1.4.6-local.0（替换嵌套依赖） | `node scripts/verify-next-pack.mjs --lincode-tgz <B包>` | 通过：同一 LinEDA 插件产物在替换运行时后全链路一致，版本输出随运行时更新 |

**诚实边界**：版本 B 由 1.4.5 交付包仅改版本号重打（`npm pack --ignore-scripts`），两版本源码相同；验证证明的是「插件产物不耦合特定框架副本、依赖可整体替换」，真实跨 API 漂移验证需待 LinCode 后续正式发布版本再跑同一脚本。

- 正式入口 `--check-update` 实测：正确报告 `file:deps/lincode-1.4.5.tgz` 声明与安装版本，registry 未发布时优雅降级并给出升级指引。
- 旧入口兼容冒烟：`node src/bootstrap.ts --config configs/eda-mock-tui.yaml --print` 正常回复；`--version` 输出 `LinEDA v1.1.0`。
- 最终完整套件：见 test-output/le4-full-test.log（入口切换后复跑）。

### 框架副本清理（已执行，2026-12-10，用户批准）

按上述清单完成清理，仓库仅保留 LinEDA 正式版（应用包形态）：

1. **已删除框架源码副本**：`src/bootstrap.ts`、`src/catalog.ts` 与 `src/{cli,config,context,contracts,core,diagnostics,model,plugins,rag,runtime,storage,subagent,tools,ui,updater,web}/` 全部 16 个目录（含 8 个 EDA shim、契约过渡 shim 与未提交的框架新增文件）。`src/` 仅余 `eda/`、`sdk.ts`、`version.ts`。
2. **已删除旧入口与旧配置**：`bin/lineda-next.ts`；`configs/` 下 20 个旧配置（含旧 `eda-*.yaml`）。`eda-next-*.yaml` 五套重命名为正式名 `eda-{mock-tui,web,deepseek-tui,deepseek-web,benchmark}.yaml`，`bin/lineda.ts` 默认配置、`scripts/verify-pack.mjs`、集成测试与配置头注释同步更新。
3. **已删除框架测试与示例**：`tests/` 中 55 个框架测试（含 `plugin-runtime.test.ts`）；`examples/{05-mock-mcp-server,06-mock-external-agent,07-sample-npm-plugin}` 框架演示。保留 17 个 EDA 测试 + `version.test.ts` + 架构边界测试 + 新增 `tests/helpers/eda-runtime.ts`；`eda-next-host/configs` 重命名为 `eda-host/configs`。根目录 `vendor_tmp_*` 临时研究产物与过期分析文档 `framework-update-analysis-and-plan.md` 一并移除。
4. **保留测试的装配改写**：框架内部（`PluginRuntime`、内置插件工厂、`OpenAICompatibleProvider`）无 lincode 公开出口，EDA 测试改为经 `lincode/host` `startFromAppConfig` 装配内置插件（配置条目）+ 源码态 EDA 插件定义动态 `mount`（`tests/helpers/eda-runtime.ts`，自动注入与产品配置一致的 EDA 只读/写入工具名单，适配宿主 `policy-mode` `trustToolMetadata:false`）。`eda-p0-p1-fixes` 中 SSE 空闲超时与 agent-loop max_tokens 扩容两个纯框架行为用例移除（由 lincode 上游测试覆盖）；`eda-host` 测试移除旧入口对比半边，改为确定性基线断言；`eda-phase12-hardening` 保护路径拒绝断言适配宿主文案「受宿主保护」。
5. **配套改写**：`src/sdk.ts` = `export * from "lincode/sdk"` + EDA 正典出口 + 历史品牌兼容别名（`LinEdaError`/`LINEDA_PLUGIN_BRAND`/`LinEdaEventMap` 等）；`src/version.ts` 改用 `src/eda/shared/package-root.ts`；架构边界测试改写为应用包六条规则（eda 内聚、插件隔离、sdk 纯再导出、服务键同步、零 any、bin 依赖白名单）；`scripts/verify-plugin-pkg.mjs` 适配 `lincode` 清单字段与多入口 exports 子路径校验；`package.json` start/dev/test 脚本指向正式入口与 19 个保留测试；README/GEMINI/CONTRIBUTING 同步。

### 清理后验收（本地离线，版本 1.2.0）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | 通过（0 错误） |
| 构建 | `node scripts/build.mjs` | 通过 |
| 完整测试套件 | `npm test` | **105/105 通过**（19 个测试文件，含正式入口/五套配置/Web 面板集成测试），见 test-output/cleanup-full-test.log |
| 应用包插件校验 | `node scripts/verify-plugin-pkg.mjs .` | 通过：lineda@1.2.0，8 个插件子路径全部导出合法 PluginDefinition |
| 打包安装验收 | `node scripts/verify-pack.mjs` | 通过：仓库外安装→headless 冒烟→`LinEDA v1.2.0 (LinCode runtime v1.4.5)`→LDO 离线链路六级门禁 0 错→单位红线→落点，见 test-output/cleanup-verify-pack.log |

### 遗留与边界

- 客户端实机验收（真实 DRC、铺铜、叠层阻抗、SI/PI、3D 干涉、制造导出回读）始终交由用户在嘉立创EDA专业版复核，本次迁移未涉及客户端调用。
- `deps/lincode-1.4.5.tgz` 为开发期固定包；LinCode 发布到 registry 后应切换为精确版本依赖并更新锁文件。
- 跨运行时版本验证（`--lincode-tgz`）在 LE-4 已用同源码改版本包证明依赖可整体替换；真实跨 API 漂移验证待 LinCode 后续正式版。
- 本次清理与版本 1.2.0 连同工作树既有功能改动一并提交推送（用户已明确授权）。

---

## 1.2.0 发布后增量：产品默认策略与 TUI 品牌化（LinCode 1.4.6）

### 改动

1. **默认策略**：交互四套配置 `eda-{mock-tui,web,deepseek-tui,deepseek-web}.yaml` 由 `defaultMode: plan` / `defaultPermission: ask|缺省` 改为 `defaultMode: build`、`defaultPermission: auto-safe`（自动审批）；基准配置保持 `build + allow-all`。auto-safe 档位下写入类工具自动放行，高危命令、保护路径与 Plan 门禁仍拦截（policy-mode 语义核实）；配置头注释同步。
2. **TUI 产品品牌化**：logo/标题/版本原硬编码于 LinCode cli-tui。上游 LinCode 新增公开品牌配置 `TuiBrand`（`productName`/`productVersion`/`logoLines`，缺省保持 LinCode 自身品牌）并发布 **1.4.6**；LinEDA 两套 TUI 配置经 cli-tui config 注入 `productName: LinEDA`、`productVersion`（与包版本同步，本次提交为 1.2.1）与 4 行自定义半块字形 logo。品牌覆盖欢迎页 logo、副标题/底栏版本、终端标题、非 TTY 横幅与 /help、/keys、/exit 文案；/about 与 doctor 同时显示产品版本与 LinCode 运行时版本。
3. **依赖替换**：`deps/lincode-1.4.5.tgz` → `deps/lincode-1.4.6.tgz`（npm shasum `fe148a816173a7f31b515ebd20fb6e6bc73cc47a`），`dependencies.lincode` 与锁文件同步。
4. **防漂移**：`tests/integration/eda-configs.test.ts` 新增断言 TUI 配置 `productName=LinEDA`、`productVersion=APP_VERSION`、logo 4 行；默认值断言改 build+auto-safe 并保留 Plan 门禁回归；`eda-host.test.ts` 同步。

### 框架更新后的保持边界

- 品牌与默认策略全部落在 **LinEDA 应用配置**（品牌值）与**上游公开配置契约**（品牌能力）；替换框架依赖（新 tgz 或 registry 版本）不会覆盖二者。上游只要保留 cli-tui `TuiBrand` 公开配置（已写入 LinCode `docs/CONFIGURATION.md`），框架更新后品牌继续生效。
- LinCode 侧改动：cli-tui `index/renderer/renderer-types/render-transcript/commands` + `tests/unit/cli-tui.test.ts`（新增 4 个品牌用例）+ `docs/CONFIGURATION.md` + 版本 1.4.6；typecheck 0 错、cli-tui 45/45、宿主/e2e/打包集成 5/5。

### 验收（本地离线）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | 通过（0 错误） |
| 完整测试套件 | `npm test` | **105/105 通过** |
| 打包安装验收 | `node scripts/verify-pack.mjs` | 通过：`LinEDA v1.2.1 (LinCode runtime v1.4.6)`→LDO 离线链路门禁 0 错 |
| 应用包插件校验 | `node scripts/verify-plugin-pkg.mjs .` | 通过 |
| 品牌实证（非 TTY） | `"/exit" \| node bin/lineda.ts --config configs/eda-mock-tui.yaml` | 横幅 `◆ LinEDA v1.2.1 · Interactive CLI`、退出文案 `正在关闭 LinEDA...` |
| 版本横幅 | `node bin/lineda.ts --version` | `LinEDA v1.2.1 (LinCode runtime v1.4.6)` |

本增量经用户确认以 **1.2.1** 提交推送（LinCode 侧以 1.4.6 提交推送）；版本号同步覆盖 package.json/锁文件/两套 TUI 配置 productVersion/README/GEMINI/DESIGN_PROPOSAL。

## TUI Logo 插件化

- `lineda/tui/plugins/logo` 提供 1.0.4、1.1.1 的四行半块字模与配色。Mock 和 DeepSeek 的 TUI 配置均加载此插件，产品名称与版本仍由 `cli-tui` 配置提供。
- LinEDA 固定依赖本地打包的 LinCode 1.4.7。宿主通过公开 SDK 的 `TuiLogoKey` 读取欢迎页 Logo。默认取插件提供的非空行集，其次取原有 `logoLines` 配置，最后使用 LinCode 默认图形。后续升级宿主只需保留该服务契约，字模和配色继续由 LinEDA 插件维护。
- 本地验证已逐字节对比两个历史版本的彩色和无色输出。LinEDA 的 105 项测试和打包安装验收通过，安装后的包可装配 Logo 插件。LinCode 的 TUI、服务契约、DSH 兼容层和应用宿主测试共 62 项通过。TUI 渲染由模拟终端测试覆盖，真实终端观感留待人工确认。打包脚本的 Type-C LDO 结果来自离线链路，嘉立创EDA客户端实机校验仍需复核。
- LinCode 全量测试在当前 Windows 沙箱中通过 347 项，失败 11 项，失败涉及链接和文件权限、Git 更新模式检测及 PDF 子进程超时。
