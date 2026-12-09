# LinCode 改动方案：为独立应用提供可嵌入的宿主

## 交付目标

让第三方应用通过公开 API 启动 LinCode，装配自己的工具、服务和规则，并用自己指定的工作区和应用目录。LinCode 原生 CLI、TUI、Web 和 Headless 入口继续工作。以当前可读取的 LinCode 1.4.4 源码为起点，本轮先交付下游可以安装和测试的宿主包。

独立 LinCode 已实测支持通过 `modulePath` 加载外部插件、注册自定义 `ServiceKey` 和执行插件工具。需要新增的是稳定的宿主入口、应用插件的解析根以及应用级上下文扩展。参照 `src/bootstrap.ts`、`src/runtime/package-loader.ts`、`src/contracts/plugin.ts` 和 `package.json`。

## LC-1：公开宿主入口与启动路径

| 文件 | 改动 |
| --- | --- |
| `src/host.ts`（新增）、`package.json` | 发布 `lincode/host`，导出 `startFromAppConfig`、`resolveBootstrapAppConfig`、`runBootstrap` 及关联的公开选项类型。构建输出 JS 和声明文件。 |
| `src/bootstrap.ts`、`bin/lincode.ts` | 复用现有组合根。保留 `runBootstrap(defaultConfigPath?: string)` 调用方式，增加接受宿主选项的调用方式。默认参数与现有 CLI 一致。导入 `lincode/host` 时保持无启动副作用。 |
| `src/config/workspace-config.ts`、相关启动和会话入口 | 统一同一应用的工作区配置与状态目录，使读取配置、自动发现、恢复会话、导出和插件启停使用一致的定位规则。 |

建议固定以下跨项目参数名。现有 `startFromAppConfig` 的 `rootDir` 保留，对应启动选项中的 `workspaceDir`。

```ts
interface ApplicationHostOptions {
  /** 用户工程根，用于工程 I/O 及工作区插件。默认 process.cwd()。 */
  workspaceDir?: string;
  /** 应用安装根，用于应用自带的配置与 npm 插件解析。由启动器传入。 */
  applicationRootDir?: string;
  /** 应用状态目录名，相对于工作区，默认 .lincode。 */
  workspaceStateDir?: string;
  /** 下游应用随包发布的基础配置路径。 */
  defaultConfigPath?: string;
  /** 默认 process.argv.slice(2)，支持随调用覆盖。 */
  argv?: readonly string[];
}
```

- `workspaceStateDir` 限定为单个相对目录名。LinEDA 传入 `.lineda`，现有会话、插件状态、配置和规则应从既有位置读取。允许显式存储配置继续覆盖会话目录。框架更新器的 `.lincode/framework-lock.json` 仍是源码子集更新元数据。
- 基础配置中的应用自带 npm 插件从 `applicationRootDir` 解析。工作区声明或动态挂载的插件继续按工作区解析。保留原有 API 版本、包白名单、权限等级、路径和符号链接检查。工作区配置无法修改应用解析根或将自己的插件提升为应用自带插件。
- npm 插件维持现有 `packageName` + `subpath` 装配方式。验证同一个包可用不同子路径导出多组插件，工具归属和启停状态按插件 ID 记录。单插件包已有的 `lincode.pluginId` 校验继续生效，多入口包可省略该包级字段，以条目 ID 与实际定义 ID 进行核对。
- 根目录与状态目录沿宿主启动、配置读取和实际消费者逐层传递。用不同于 `process.cwd()` 的临时目录测试，避免仅在同目录启动时才正确。若本轮先不移植整套品牌配置，CLI 保留框架名称即可，LinEDA 自己处理产品名与版本输出。

## LC-2：现有策略配置支持应用工具

在 `src/plugins/policy-mode.ts` 继续支持原有 `readOnlyTools`、`buildTools`，新增可叠加名单 `additionalReadOnlyTools`、`additionalBuildTools`，供可信基础配置添加应用工具。保留现有字段的覆盖语义，旧配置继续得到相同结果。

- 显式配置的只读工具仍按现有的只读权限运行。应用工具的写入、命令、客户端调用继续受 Build 和审批约束。外部插件仅自声明 `readOnly` 时，权限不提升。
- 如需保留 LinEDA 现有源码目录保护，把已存在的下游通用实现按原语义迁入上游，公开 `protectedSourceDirs`。应用必须能指定工程生成目录，同时保护自己的源码、脚本和配置。
- 保留 `tool-document`、工具审批、工具执行前后 hook 和 Web 面板/路由现有入口。本次无需增加硬件专用权限或在 LinCode 内维护 EDA 工具名。

## LC-3：提供通用的模型上下文贡献接口

最小装配可以先用已有的会话 `systemPrompt` 做静态配置。正式迁移建议将以下通用接口放在宿主公共契约中，使插件载入、重载及旧会话恢复时都能获得当期规则。

- 在 `src/contracts/services/` 声明 `AgentInstructionRegistryKey`，通过 `lincode/sdk` 导出。接口形状采用 `register(contributor): Disposer`。贡献者按顺序返回零到多条文本，最小输入为会话 ID、模式和用户当前输入。工作阶段等领域状态由贡献插件自己维护。
- 在 `agent-loop` 组装每步请求时，从贡献器读取文本并放入本轮系统上下文。贡献内容不写进会话历史，停用插件后下次请求不再出现。保持既有核心系统约束、工具权限、上下文预算和取消行为，单个贡献者异常时记录来源并继续执行可用部分。
- registry 由独立宿主服务提供，贡献插件只依赖 registry，避免形成贡献插件与 AgentRunner 相互依赖的装配环。具体设计规则、资料引用和工具选择仍由应用插件维护。现有 `agent:prompt:built` 继续用于观察构造结果。
- 公共 SDK 提供保守的共享工具导出。LinEDA 目前用到工作区路径解析和 PDF 字节解析，可提供独立 `lincode/workspace` 和 `lincode/documents` 公开入口，或在 SDK 中明确导出相同能力。包装既有实现并测试兼容即可。

## LC-4：通用能力对齐与交付验收

将 LinEDA 的实现与 LinCode **实际待发版本**逐项比对。优先对齐已有下游依赖的 DeepSeek 思考内容回传及活动流超时、空输出耗尽时的续跑、上下文老化与压缩、等待正在执行的会话与工具任务。只迁入经回归证明仍缺少的通用能力。硬件提示词、嘉立创 CLI、工程文件规则和制造操作留在 LinEDA。

| 验收 | 通过条件 |
| --- | --- |
| 包产物 | `npm.cmd run typecheck`、构建和现有测试通过。打出实际 `.tgz` 后，在仓库外的临时工作区安装，验证公开入口和声明文件可用。 |
| 宿主解析 | 从目录 B 启动安装在目录 A 的示例应用。应用插件从 A 装配，文件工具只处理 B 内被允许的目标，状态目录遵循应用设置。根与插件名冲突、越界及权限拦截有回归覆盖。 |
| 应用插件 | 两个外部插件通过自定义键协作。只读查询通过；写入工具在 Plan 拒绝，在 Build 按配置审批；不接受自声明绕过。 |
| 上下文 | 在同一会话挂载、卸载贡献者，捕获实际模型请求，验证注入立即变化且与另一应用隔离。旧会话文件没有被写入重复规则。 |
| 原生入口 | LinCode 自己的 TUI、Web、Headless 和原有更新器仍按默认配置启动。检查无参数 CLI，以及原来的 `runBootstrap(defaultConfigPath)` 调用。 |

## 交给 LinEDA 的材料

交付已验证的 commit SHA、准确的 LinCode 包版本、可安装的 `.tgz` 路径或已发布的版本来源、公开入口和最终参数名，以及通过的测试命令。说明支持的插件 API 版本和 `applicationRootDir` 解析规则。LinEDA 阶段优先从这个明确版本开始，后续再验证相邻版本升级。
