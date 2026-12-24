/**
 * LinEDA - 嘉立创EDA专业版 CLI 桥接插件 (eda-cli)
 *
 * 提供 `JlcCliServiceKey`，受 `PluginScope` 托管全部无头会话生命周期（卸载/停机/热重载自动回收），
 * 并注册以下工具与命令：
 * - 只读工具：`eda_cli_doctor`、`eda_cli_doc_api`
 * - 写入/控制工具（需 Build 模式与审批治理）：`eda_cli_open_preview`、`eda_cli_invoke`
 * - 斜杠命令：`/eda-doctor`
 */

import { dirname, resolve } from "node:path";
import { resolveSafeExistingPath } from "lincode/workspace";
import { withProjectWrite } from "../eprj3/project-write.ts";
import {
  CommandRegistryKey,
  definePlugin,
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition
} from "lincode/sdk";
import { JlcCliServiceKey, type JlcCliApiDocResult, type JlcCliService } from "../contracts/eda.ts";
import { createJlcCliService } from "../cli/session-pool.ts";
import { readSavedLiveWatch, saveLiveWatchConfig, type CliProcessRunner } from "../cli/locator.ts";
import { loadEprj3Project } from "../eprj3/project-loader.ts";
import { isRecord } from "../shared/guards.ts";

export interface EdaCliPluginConfig {
  readonly rootDir: string;
  readonly cliPath?: string | undefined;
  readonly cliPrefixArgs?: readonly string[] | undefined;
  readonly minVersion?: string | undefined;
  readonly autoBootBridge?: boolean | undefined;
  readonly liveWatch?: boolean | undefined;
  readonly bridgePollAttempts?: number | undefined;
  readonly bridgePollIntervalMs?: number | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly runner?: CliProcessRunner | undefined;
}

/** 官方 doc search 为字面匹配，中英文混排或多词查询常返回空；空结果时补上可直接查询的类名，避免逐个猜类名。 */
const DOC_SEARCH_CLASSES: readonly (readonly [pattern: RegExp, label: string, className: string])[] = [
  [/走线|布线|直线|track|trace|route|wire/i, "走线/直线", "PCB_PrimitiveLine"],
  [/过孔|via/i, "过孔", "PCB_PrimitiveVia"],
  [/网络|net/i, "网络", "PCB_Net"],
  [/器件|元件|封装|component/i, "器件", "PCB_PrimitiveComponent"],
  [/DRC|设计规则检查/i, "DRC", "PCB_Drc"],
  [/文档|document/i, "PCB 文档", "PCB_Document"]
];

export function withDocSearchHint(
  res: JlcCliApiDocResult,
  search: string
): JlcCliApiDocResult {
  if (!res.ok) return res;
  let total: unknown;
  try {
    total = (JSON.parse(res.content) as { readonly total?: unknown }).total;
  } catch {
    return res;
  }
  if (total !== 0) return res;
  const related = DOC_SEARCH_CLASSES.filter(([pattern]) => pattern.test(search));
  const hint = related.length
    ? `search 只按字面匹配，“${search}”没有命中条目。可直接用 className 查询相关类：${related
        .map(([, label, className]) => `${label} → ${className}`)
        .join("；")}。`
    : `search 只按字面匹配，“${search}”没有命中条目。请缩短为单个类名词（如 'Line'、'Via'、'Net'）后再查，或直接用 className 查询。`;
  return { ...res, hint };
}

function validateEdaCliConfig(raw: unknown): EdaCliPluginConfig {
  const defaultRoot = process.env["EDA_PROJECTS_DIR"]?.trim() || process.cwd();
  const envLiveWatch = process.env["EDA_LIVE_WATCH"]?.trim().toLowerCase();
  const defaultLiveWatch =
    envLiveWatch === "true" || envLiveWatch === "1"
      ? true
      : envLiveWatch === "false" || envLiveWatch === "0"
        ? false
        : readSavedLiveWatch();
  if (raw === undefined || raw === null) {
    return {
      rootDir: resolve(defaultRoot),
      ...(defaultLiveWatch !== undefined ? { liveWatch: defaultLiveWatch } : {})
    };
  }
  if (!isRecord(raw)) {
    throw new Error("eda-cli 配置必须是对象");
  }
  const rootDirRaw = raw["rootDir"];
  if (rootDirRaw !== undefined && typeof rootDirRaw !== "string") {
    throw new Error("eda-cli.rootDir 必须是字符串");
  }
  const cliPath = typeof raw["cliPath"] === "string" && raw["cliPath"].trim() !== ""
    ? raw["cliPath"].trim()
    : undefined;
  const minVersion = typeof raw["minVersion"] === "string" && raw["minVersion"].trim() !== ""
    ? raw["minVersion"].trim()
    : undefined;
  const autoBootBridge =
    typeof raw["autoBootBridge"] === "boolean" ? raw["autoBootBridge"] : undefined;
  const liveWatch =
    typeof raw["liveWatch"] === "boolean"
      ? raw["liveWatch"]
      : defaultLiveWatch;
  const bridgePollAttempts =
    typeof raw["bridgePollAttempts"] === "number" ? raw["bridgePollAttempts"] : undefined;
  const bridgePollIntervalMs =
    typeof raw["bridgePollIntervalMs"] === "number" ? raw["bridgePollIntervalMs"] : undefined;
  const defaultTimeoutMs =
    typeof raw["defaultTimeoutMs"] === "number" ? raw["defaultTimeoutMs"] : undefined;
  const cliPrefixArgs =
    Array.isArray(raw["cliPrefixArgs"]) && raw["cliPrefixArgs"].every((x) => typeof x === "string")
      ? (raw["cliPrefixArgs"] as string[])
      : undefined;
  const runner =
    isRecord(raw["runner"]) &&
    typeof raw["runner"]["exec"] === "function" &&
    typeof raw["runner"]["spawnDetached"] === "function"
      ? (raw["runner"] as unknown as CliProcessRunner)
      : undefined;

  return {
    rootDir: resolve(rootDirRaw && rootDirRaw.trim() !== "" ? rootDirRaw : defaultRoot),
    ...(cliPath ? { cliPath } : {}),
    ...(cliPrefixArgs ? { cliPrefixArgs } : {}),
    ...(minVersion ? { minVersion } : {}),
    ...(autoBootBridge !== undefined ? { autoBootBridge } : {}),
    ...(liveWatch !== undefined ? { liveWatch } : {}),
    ...(bridgePollAttempts !== undefined ? { bridgePollAttempts } : {}),
    ...(bridgePollIntervalMs !== undefined ? { bridgePollIntervalMs } : {}),
    ...(defaultTimeoutMs !== undefined ? { defaultTimeoutMs } : {}),
    ...(runner ? { runner } : {})
  };
}

export function createEdaCliPlugin(): PluginDefinition<EdaCliPluginConfig> {
  let activeCli: JlcCliService | undefined;

  return definePlugin<EdaCliPluginConfig>({
    id: "eda-cli",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [JlcCliServiceKey],
    optionalRequires: [ToolRegistryKey, CommandRegistryKey],
    validateConfig: validateEdaCliConfig,

    activate(ctx, config) {
      const cli = createJlcCliService({
        workspaceRoot: config.rootDir,
        cliPath: config.cliPath,
        cliPrefixArgs: config.cliPrefixArgs,
        minVersion: config.minVersion,
        autoBootBridge: config.autoBootBridge,
        liveWatch: config.liveWatch,
        bridgePollAttempts: config.bridgePollAttempts,
        bridgePollIntervalMs: config.bridgePollIntervalMs,
        defaultTimeoutMs: config.defaultTimeoutMs,
        runner: config.runner,
        onSessionOpened: async (info) => {
          await ctx.emit("eda:cli:session:opened", {
            sessionId: info.sessionId,
            ...(info.projectDir ? { projectDir: info.projectDir } : {}),
            headless: info.headless
          });
        },
        onSessionClosed: async (sessionId, reason) => {
          await ctx.emit("eda:cli:session:closed", { sessionId, reason });
        }
      });

      const guards = new Set<(path?: string) => void>();
      cli.registerInvokeGuard = (guard) => {
        guards.add(guard);
        return () => { guards.delete(guard); };
      };
      activeCli = cli;
      ctx.provide(JlcCliServiceKey, cli);

      // 兜底守卫：即便激活中途失败未走到 stop()，Scope 销毁时仍确保无头会话零泄漏
      ctx.onDispose(async () => {
        if (activeCli === cli) {
          activeCli = undefined;
        }
        await cli.closeAllSessions();
      });

      const tools = ctx.getOptional(ToolRegistryKey);
      if (tools) {
        const toolDisposers = [
          tools.register({
            name: "eda_cli_doctor",
            metadata: { readOnly: true },
            description:
              "诊断本机嘉立创EDA专业版 CLI（lceda-pro / easyeda-pro）安装路径、版本号门禁 (>=4.1.94) 与本地桥接连通状态（只读）。",
            parameters: {
              type: "object",
              properties: {
                bootIfDisconnected: {
                  type: "boolean",
                  description: "桥接未连接时是否尝试以隐藏模式 (--owner) 后台拉起（默认 false）"
                },
                cleanupOrphans: {
                  type: "boolean",
                  description: "可选：诊断通过后是否顺带清理远端残留的未托管僵尸无头会话（默认 false）"
                }
              },
              additionalProperties: false
            },
            execute: async (args) => {
              const boot = args["bootIfDisconnected"] === true;
              const report = await cli.doctor({ bootIfDisconnected: boot });
              let cleanedOrphans = 0;
              if (report.ok && args["cleanupOrphans"] === true && cli.cleanupOrphanHeadlessSessions) {
                cleanedOrphans = await cli.cleanupOrphanHeadlessSessions();
              }
              let runMode: string | undefined;
              if (report.ok && cli.queryMode) {
                const modeRes = await cli.queryMode().catch(() => undefined);
                if (modeRes?.ok && modeRes.mode) {
                  runMode = modeRes.mode;
                }
              }
              return JSON.stringify(
                {
                  ...report,
                  ...(runMode ? { runMode } : {}),
                  ...(cleanedOrphans > 0 ? { cleanedOrphans } : {})
                },
                null,
                2
              );
            }
          }),

          tools.register({
            name: "eda_cli_doc_api",
            metadata: { readOnly: true },
            description:
              "通过 lceda-pro doc api / doc format / doc external 渐进式查询嘉立创EDA专业版官方 Extension API、.eprj3 格式规范或已安装插件注入的外部接口文档（只读）。",
            parameters: {
              type: "object",
              properties: {
                namespace: {
                  type: "string",
                  enum: ["api", "format", "external"],
                  description: "查询命名空间：api（默认，eda.*）、format（.eprj3 格式规范）或 external（外部插件注入 API）"
                },
                className: {
                  type: "string",
                  description: "目标类名、外部扩展分组名或格式类型名"
                },
                methodName: {
                  type: "string",
                  description: "可选：进一步查询单个方法/接口签名与示例"
                },
                search: {
                  type: "string",
                  description: "可选：按关键词模糊检索（仅 api/format，与 className 互斥）"
                }
              },
              additionalProperties: false
            },
            execute: async (args) => {
              const namespace =
                args["namespace"] === "format"
                  ? "format"
                  : args["namespace"] === "external"
                    ? "external"
                    : "api";
              const className =
                typeof args["className"] === "string" && args["className"].trim() !== ""
                  ? args["className"].trim()
                  : undefined;
              const methodName =
                typeof args["methodName"] === "string" && args["methodName"].trim() !== ""
                  ? args["methodName"].trim()
                  : undefined;
              const search =
                typeof args["search"] === "string" && args["search"].trim() !== ""
                  ? args["search"].trim()
                  : undefined;
              if (cli.queryDoc) {
                const res = await cli.queryDoc({
                  namespace,
                  ...(className ? { className } : {}),
                  ...(methodName ? { methodName } : {}),
                  ...(search ? { search } : {})
                });
                return JSON.stringify(search ? withDocSearchHint(res, search) : res, null, 2);
              }
              if (!className) {
                throw new Error("className 必须是非空字符串");
              }
              const fallbackRes = await cli.queryApiDoc(className);
              return JSON.stringify(fallbackRes, null, 2);
            }
          }),

          tools.register({
            name: "eda_cli_mode",
            description:
              "查询或热切换嘉立创EDA专业版运行模式（OFFLINE / HALF_OFFLINE）。切换为 half_offline 可立即开启立创商城在线选型且不重启窗口。",
            parameters: {
              type: "object",
              properties: {
                action: {
                  type: "string",
                  enum: ["query", "switch"],
                  description: "操作：query 查询当前模式（默认）或 switch 切换模式"
                },
                target: {
                  type: "string",
                  enum: ["offline", "half_offline"],
                  description: "action='switch' 时的目标模式（half_offline 开启立创商城在线库）"
                }
              },
              additionalProperties: false
            },
            execute: async (args) => {
              const action = args["action"] === "switch" ? "switch" : "query";
              if (action === "switch") {
                const target = args["target"];
                if (target !== "offline" && target !== "half_offline") {
                  throw new Error("action='switch' 时必须提供 target='offline' 或 'half_offline'");
                }
                if (!cli.switchMode) {
                  throw new Error("当前 CLI 服务不支持 mode switch");
                }
                return JSON.stringify(await cli.switchMode(target), null, 2);
              }
              if (!cli.queryMode) {
                throw new Error("当前 CLI 服务不支持 mode query");
              }
              return JSON.stringify(await cli.queryMode(), null, 2);
            }
          }),

          tools.register({
            name: "eda_cli_functions",
            metadata: { readOnly: true },
            description:
              "调用 lceda-pro functions 列出当前客户端会话中全部已注册扩展及其命令空间索引（只读）。",
            parameters: {
              type: "object",
              properties: {
                projectDir: { type: "string", description: "可选：指定工程目录上下文" }
              },
              additionalProperties: false
            },
            execute: async (args) => {
              if (!cli.listSessionFunctions) {
                throw new Error("当前 CLI 服务不支持 listSessionFunctions");
              }
              const projectDir =
                typeof args["projectDir"] === "string" && args["projectDir"].trim() !== ""
                  ? args["projectDir"].trim()
                  : undefined;
              return JSON.stringify(await cli.listSessionFunctions(projectDir), null, 2);
            }
          }),

          tools.register({
            name: "eda_cli_server",
            description:
              "控制嘉立创EDA专业版桌面端与后台桥接服务：activate 唤起主窗口前置聚焦，stop 优雅关闭本地桥接服务（需 Build 模式）。",
            parameters: {
              type: "object",
              properties: {
                action: {
                  type: "string",
                  enum: ["activate", "stop"],
                  description: "activate=唤起主窗口，stop=优雅关闭本地服务"
                }
              },
              required: ["action"],
              additionalProperties: false
            },
            execute: async (args) => {
              if (!cli.controlServer) {
                throw new Error("当前 CLI 服务不支持 controlServer");
              }
              const action = args["action"] === "stop" ? "stop" : "activate";
              if (action === "stop") for (const guard of guards) guard();
              return JSON.stringify(await cli.controlServer(action), null, 2);
            }
          }),

          tools.register({
            name: "eda_cli_format_validate",
            metadata: { readOnly: true },
            description:
              "调用官方内置 lceda-pro format validate 逐行校验 .esch2 / .epcb2 / .epan2 文件的 JSON Schema、文档头与跨原子引用完整性（只读，打开编辑器前先验盘）。",
            parameters: {
              type: "object",
              properties: {
                filePath: {
                  type: "string",
                  description: "待校验的 .esch2 / .epcb2 / .epan2 文件相对路径"
                },
                lenient: {
                  type: "boolean",
                  description: "可选：将缺失必填字段降级为警告（默认 false）"
                },
                maxProblems: {
                  type: "number",
                  description: "可选：最多返回的问题条数（默认 30）"
                }
              },
              required: ["filePath"],
              additionalProperties: false
            },
            execute: async (args) => {
              const filePath = args["filePath"];
              if (typeof filePath !== "string" || filePath.trim() === "") {
                throw new Error("filePath 必须是非空字符串");
              }
              if (!cli.validateFormatFile) {
                throw new Error("当前 CLI 服务不支持 format validate");
              }
              const maxProblems =
                typeof args["maxProblems"] === "number" && Number.isFinite(args["maxProblems"])
                  ? args["maxProblems"]
                  : 30;
              const res = await cli.validateFormatFile(filePath.trim(), {
                lenient: args["lenient"] === true,
                maxProblems
              });
              return JSON.stringify(res, null, 2);
            }
          }),

          tools.register({
            name: "eda_cli_sessions",
            metadata: { readOnly: true },
            description:
              "列出当前嘉立创EDA专业版桌面端与 CLI 的全部活跃窗口会话（含可见窗口 sessionId、工程路径与 Live Watch 开关状态；可选 cleanupOrphans=true 一键回收泄漏的无头僵尸会话）。",
            parameters: {
              type: "object",
              properties: {
                cleanupOrphans: {
                  type: "boolean",
                  description: "可选：是否回收远端残留的未托管无头 CLI 会话（origin=cli 且 headless=true，绝不影响用户可见窗口）"
                }
              },
              additionalProperties: false
            },
            execute: async (args) => {
              let cleanedOrphans = 0;
              if (args["cleanupOrphans"] === true && cli.cleanupOrphanHeadlessSessions) {
                cleanedOrphans = await cli.cleanupOrphanHeadlessSessions();
              }
              const remote = await cli.listRemoteSessions();
              return JSON.stringify(
                {
                  liveWatch: cli.isLiveWatchEnabled(),
                  ...(args["cleanupOrphans"] === true ? { cleanedOrphans } : {}),
                  remoteSessions: remote,
                  managedSessions: cli.listActiveSessions()
                },
                null,
                2
              );
            }
          }),

          tools.register({
            name: "eda_cli_open_preview",
            description:
              "在嘉立创EDA专业版桌面客户端中以可见窗口打开指定 .eprj3 工程供人工预览与客户端 DRC 复核（需 Build 模式）。",
            parameters: {
              type: "object",
              properties: {
                projectDir: {
                  type: "string",
                  description: "工作区内的 .eprj3 工程目录或 .eprj3 清单相对路径"
                }
              },
              required: ["projectDir"],
              additionalProperties: false
            },
            execute: async (args) => {
              const projectDir = args["projectDir"];
              if (typeof projectDir !== "string" || projectDir.trim() === "") {
                throw new Error("projectDir 必须是非空字符串");
              }
              const res = await cli.openVisiblePreview(projectDir);
              return JSON.stringify(res, null, 2);
            }
          }),

          tools.register({
            name: "eda_cli_invoke",
            description:
              "在受托管的无头会话中向嘉立创EDA专业版执行受控异步 JavaScript 扩展脚本（执行完毕自动关闭销毁会话，需 Build 模式与审批）。",
            parameters: {
              type: "object",
              properties: {
                projectDir: {
                  type: "string",
                  description: "可选：要打开的 .eprj3 工程目录；省略时打开空无头会话"
                },
                document: {
                  type: "string",
                  enum: ["pcb", "schematic"],
                  description: "可选：运行脚本前打开并等待唯一的 PCB 或原理图图页。需指定 projectDir。多文档工程请在脚本中按 UUID 打开目标图页"
                },
                code: {
                  type: "string",
                  description: "要在客户端命令空间执行的异步 JS 脚本主体（可直接访问 eda.* 与 __CLI__.args）"
                },
                args: {
                  type: "object",
                  description: "可选：通过 __CLI__.args 传入的 JSON 参数对象"
                },
                timeoutMs: {
                  type: "number",
                  description: "可选：超时毫秒数"
                }
              },
              required: ["code"],
              additionalProperties: false
            },
            execute: async (args, signal) => {
              const code = args["code"];
              if (typeof code !== "string" || code.trim() === "") {
                throw new Error("code 必须是非空字符串");
              }
              const projectDir =
                typeof args["projectDir"] === "string" && args["projectDir"].trim() !== ""
                  ? args["projectDir"].trim()
                  : undefined;
              const invokeArgs = isRecord(args["args"]) ? args["args"] : undefined;
              const document = args["document"];
              if (document !== undefined && document !== "pcb" && document !== "schematic") {
                throw new Error("document 必须是 pcb 或 schematic");
              }
              if (document && !projectDir) throw new Error("document 需要指定 projectDir");
              const timeoutMs =
                typeof args["timeoutMs"] === "number" && Number.isFinite(args["timeoutMs"])
                  ? args["timeoutMs"]
                  : undefined;

              signal?.throwIfAborted();
              const invoke = () => cli.withHeadlessSession(projectDir, async (session) => {
                signal?.throwIfAborted();
                for (const guard of guards) guard(session.projectDir ? dirname(session.projectDir) : undefined);
                const target = session.projectDir
                  ? await loadEprj3Project(config.rootDir, dirname(session.projectDir))
                  : undefined;
                const targetIds = [
                  ...(target?.pcbs.map((pcb) => pcb.mainDoc.uuid) ?? []),
                  ...(target?.sheets.map((page) => page.mainDoc.uuid) ?? [])
                ].filter(Boolean);
                const projectPrelude = projectDir ? `{
  const project = eda.dmt_Project;
  const targetIds = ${JSON.stringify(targetIds)};
  const deadline = Date.now() + 12000;
  let ready = false;
  do {
    const current = await project.getCurrentProjectInfo?.().catch(() => undefined);
    const waitOk = await project.waitForReady(current?.uuid, 1000).catch(() => false);
    if (targetIds.length === 0) {
      ready = waitOk;
    } else {
      const [pcbs, pages] = await Promise.all([
        eda.dmt_Pcb?.getAllPcbsInfo().catch(() => []),
        eda.dmt_Schematic?.getAllSchematicPagesInfo().catch(() => [])
      ]);
      const activeIds = new Set([...(pcbs ?? []), ...(pages ?? [])].map((doc) => doc.uuid));
      ready = targetIds.every((uuid) => activeIds.has(uuid));
    }
    if (!ready) await new Promise((resume) => setTimeout(resume, 200));
  } while (!ready && Date.now() < deadline);
  if (!ready) {
    throw new Error("目标工程未就绪或当前会话文档 UUID 不匹配，脚本未执行");
  }
}` : "";
                const documentPrelude = document ? `{
  const docs = await ${document === "pcb"
    ? "eda.dmt_Pcb.getAllPcbsInfo()" : "eda.dmt_Schematic.getAllSchematicPagesInfo()"};
  if (docs?.length !== 1 || !docs[0].uuid) {
    throw new Error("需要唯一的目标文档。请在脚本中按 UUID 打开指定文档");
  }
  const allowed = ${JSON.stringify(targetIds)};
  if (allowed.length && !allowed.includes(docs[0].uuid)) {
    throw new Error("当前文档 UUID 与目标工程不匹配，脚本未执行");
  }
  const editor = eda.dmt_EditorControl;
  let tabId = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    tabId = await editor.openDocument(docs[0].uuid).catch(() => null);
    if (tabId && await editor.waitForDocumentReady(tabId, 15000).catch(() => false)) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!tabId) {
    throw new Error("目标文档多次打开仍未就绪，脚本未执行；请确认客户端已打开该工程图页后重试");
  }
}` : "";
                return cli.invokeSession(session.sessionId, `${projectPrelude}\n${documentPrelude}\n${code}`, {
                  ...(invokeArgs ? { args: invokeArgs } : {}),
                  ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                  ...(signal ? { signal } : {})
                });
              });
              const path = projectDir ? await resolveSafeExistingPath(config.rootDir, projectDir) : undefined;
              const result = path ? await withProjectWrite(path.endsWith(".eprj3") ? dirname(path) : path, invoke) : await invoke();
              return JSON.stringify(result, null, 2);
            }
          })
        ];

        ctx.onDispose(() => {
          for (const dispose of toolDisposers) {
            dispose();
          }
        });
      }

      const commands = ctx.getOptional(CommandRegistryKey);
      if (commands) {
        const disposeDoctorCmd = commands.register({
          name: "/eda-doctor",
          description: "检查嘉立创EDA专业版 CLI（lceda-pro）安装状态、版本门禁与桥接连通性",
          usage: "/eda-doctor [--boot]",
          execute: async (cmdCtx) => {
            const boot = cmdCtx.args.includes("--boot");
            const report = await cli.doctor({ bootIfDisconnected: boot });
            if (report.ok) {
              cmdCtx.io.info(`[EDA Doctor] OK — ${report.message}`);
            } else {
              cmdCtx.io.warn(`[EDA Doctor] 未就绪 — ${report.message}`);
            }
            if (report.cliPath) {
              cmdCtx.io.info(`  CLI 路径: ${report.cliPath}`);
            }
            cmdCtx.io.info(
              `  版本: ${report.editorVersion ?? report.bridgeVersion ?? "unknown"} (要求 >= ${report.minRequiredVersion}) | 桥接连接: ${report.connected ? "已连接" : "未连接"}`
            );
            cmdCtx.io.info(
              `  实时观战模式 (Live Watch): ${cli.isLiveWatchEnabled() ? "已开启" : "已关闭"} | 当前活跃托管会话数: ${cli.listActiveSessions().length}`
            );
          }
        });

        const disposeWatchCmd = commands.register({
          name: "/eda-watch",
          description: "开启、关闭或查看嘉立创EDA桌面可见窗口实时观战模式（Live Watch）",
          usage: "/eda-watch [on|off|status]",
          execute: async (cmdCtx) => {
            const sub = (cmdCtx.args[0] ?? "status").trim().toLowerCase();
            if (sub === "on" || sub === "true" || sub === "1") {
              cli.setLiveWatch(true);
              const saved = saveLiveWatchConfig(true);
              cmdCtx.io.info(
                `[EDA Watch] 已开启实时观战模式${saved.persisted ? "（已持久保存，下次启动继续生效）" : ""}：工程构建（原理图放件连线、PCB 导入摆件）与后续布线/铺铜/DRC 均将在桌面可见窗口中实时展示，发布后自动保持最终工程窗口打开。`
              );
            } else if (sub === "off" || sub === "false" || sub === "0") {
              cli.setLiveWatch(false);
              const saved = saveLiveWatchConfig(false);
              cmdCtx.io.info(
                `[EDA Watch] 已关闭实时观战模式${saved.persisted ? "（已持久保存）" : ""}：恢复后台无头会话执行并在结束后自动销毁。`
              );
            } else {
              const remote = await cli.listRemoteSessions();
              cmdCtx.io.info(
                `[EDA Watch] 当前状态: ${cli.isLiveWatchEnabled() ? "开启" : "关闭"} | 检测到桌面/CLI 会话数: ${remote.length}`
              );
              for (const s of remote) {
                cmdCtx.io.raw(
                  `  - ${s.sessionId} [${s.origin}${s.headless ? ", headless" : ", visible"}] ${s.projectPath ?? s.title ?? "(无工程)"}`
                );
              }
            }
          }
        });

        const disposeCliConfigCmd = commands.register({
          name: "/eda-cli",
          description: "查看、自动探测或配置嘉立创EDA专业版 CLI（lceda-pro）安装路径",
          usage: "/eda-cli [status|detect|set <路径>|clear]",
          execute: async (cmdCtx) => {
            const sub = (cmdCtx.args[0] ?? "status").trim().toLowerCase();
            if (sub === "detect") {
              const candidates = (await cli.detectCliCandidates?.()) ?? [];
              if (candidates.length === 0) {
                cmdCtx.io.warn(
                  "[EDA CLI] 未探测到嘉立创EDA专业版 CLI。请确认已安装 >= V4.1.94 客户端，或使用 /eda-cli set <lceda-pro.exe 完整路径> 手动配置。"
                );
                return;
              }
              cmdCtx.io.info(`[EDA CLI] 共发现 ${candidates.length} 个候选路径:`);
              for (const c of candidates) {
                cmdCtx.io.raw(`  - ${c.path} (${c.source})`);
              }
              const first = candidates[0]!;
              if (cli.setCliPath) {
                const res = await cli.setCliPath(first.path);
                if (res.ok) {
                  cmdCtx.io.info(`[EDA CLI] 已自动配置并验证通过: ${first.path} (${res.report.message})`);
                } else {
                  cmdCtx.io.warn(`[EDA CLI] 已保存候选路径 ${first.path}，但自检未通过: ${res.report.message}`);
                }
                if (res.warning) cmdCtx.io.warn(`[EDA CLI] ${res.warning}`);
              }
              return;
            }
            if (sub === "set") {
              const rawPath = cmdCtx.rawArgs.replace(/^\s*set\s+/i, "").trim().replace(/^["']|["']$/g, "");
              if (!rawPath) {
                cmdCtx.io.warn("[EDA CLI] 用法: /eda-cli set <lceda-pro.exe 完整路径>");
                return;
              }
              if (!cli.setCliPath) {
                cmdCtx.io.warn("[EDA CLI] 当前 CLI 服务不支持运行期配置路径。");
                return;
              }
              const res = await cli.setCliPath(rawPath);
              if (res.ok) {
                cmdCtx.io.info(`[EDA CLI] 配置已生效: ${rawPath} (${res.report.message})`);
              } else {
                cmdCtx.io.warn(`[EDA CLI] 已记录路径 ${rawPath}，但校验未通过: ${res.report.message}`);
              }
              if (res.warning) cmdCtx.io.warn(`[EDA CLI] ${res.warning}`);
              return;
            }
            if (sub === "clear") {
              if (!cli.setCliPath) return;
              const res = await cli.setCliPath(null);
              cmdCtx.io.info(`[EDA CLI] 已清除自定义路径并恢复自动探测: ${res.report.message}`);
              return;
            }
            const cfg = await cli.getCliConfig?.();
            const report = await cli.doctor({ bootIfDisconnected: false });
            cmdCtx.io.info(`[EDA CLI] 状态: ${report.ok ? "已就绪" : "未就绪"} — ${report.message}`);
            if (cfg) {
              cmdCtx.io.info(`  当前生效路径: ${cfg.effectivePath ?? "(未找到)"} (来源: ${cfg.source})`);
              if (cfg.configuredPath) cmdCtx.io.info(`  已保存路径: ${cfg.configuredPath}`);
              if (cfg.envPath) cmdCtx.io.info(`  环境变量路径: ${cfg.envPath}`);
              cmdCtx.io.info(`  配置文件: ${cfg.configFilePath}`);
            }
          }
        });

        ctx.onDispose(() => {
          disposeDoctorCmd();
          disposeWatchCmd();
          disposeCliConfigCmd();
        });
      }
    },

    async stop() {
      // 在 PluginScope 关闭前优先回收活跃无头会话，确保 eda:cli:session:closed 生命周期事件完整派发
      await activeCli?.closeAllSessions();
    }
  });
}

/** 公开子路径入口默认导出：独立 LinCode 宿主经 `packageName` + `subpath` 装配。 */
export default createEdaCliPlugin();
