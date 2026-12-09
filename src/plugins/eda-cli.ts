/**
 * LinEDA - 嘉立创EDA专业版 CLI 桥接插件 (eda-cli)
 *
 * 提供 `JlcCliServiceKey`，受 `PluginScope` 托管全部无头会话生命周期（卸载/停机/热重载自动回收），
 * 并注册以下工具与命令：
 * - 只读工具：`eda_cli_doctor`、`eda_cli_doc_api`
 * - 写入/控制工具（需 Build 模式与审批治理）：`eda_cli_open_preview`、`eda_cli_invoke`
 * - 斜杠命令：`/eda-doctor`
 */

import { resolve } from "node:path";
import {
  CommandRegistryKey,
  definePlugin,
  JlcCliServiceKey,
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type JlcCliService,
  type PluginDefinition
} from "../sdk.ts";
import { createJlcCliService } from "../eda/cli/session-pool.ts";
import type { CliProcessRunner } from "../eda/cli/locator.ts";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateEdaCliConfig(raw: unknown): EdaCliPluginConfig {
  const defaultRoot = process.env["EDA_PROJECTS_DIR"]?.trim() || process.cwd();
  const envLiveWatch = process.env["EDA_LIVE_WATCH"]?.trim().toLowerCase();
  const defaultLiveWatch =
    envLiveWatch === "true" || envLiveWatch === "1" ? true : undefined;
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
              return JSON.stringify(
                cleanedOrphans > 0 ? { ...report, cleanedOrphans } : report,
                null,
                2
              );
            }
          }),

          tools.register({
            name: "eda_cli_doc_api",
            description:
              "通过 lceda-pro doc api 查询嘉立创EDA专业版官方 Extension API 类与方法文档（只读），避免编写脚本时猜测接口。",
            parameters: {
              type: "object",
              properties: {
                className: {
                  type: "string",
                  description: "目标 API 类名，例如 EPCB_LayerId、lib_Device、pcb_PrimitiveLine"
                }
              },
              required: ["className"],
              additionalProperties: false
            },
            execute: async (args) => {
              const className = args["className"];
              if (typeof className !== "string" || className.trim() === "") {
                throw new Error("className 必须是非空字符串");
              }
              const res = await cli.queryApiDoc(className);
              return JSON.stringify(res, null, 2);
            }
          }),

          tools.register({
            name: "eda_cli_sessions",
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
              const timeoutMs =
                typeof args["timeoutMs"] === "number" && Number.isFinite(args["timeoutMs"])
                  ? args["timeoutMs"]
                  : undefined;

              const result = await cli.withHeadlessSession(projectDir, (session) =>
                cli.invokeSession(session.sessionId, code, {
                  ...(invokeArgs ? { args: invokeArgs } : {}),
                  ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                  ...(signal ? { signal } : {})
                })
              );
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
              cmdCtx.io.info(
                "[EDA Watch] 已开启实时观战模式：后续工程操作将自动附着你桌面打开的可见窗口（或以可见窗口打开），任务结束时保留窗口不关闭。"
              );
            } else if (sub === "off" || sub === "false" || sub === "0") {
              cli.setLiveWatch(false);
              cmdCtx.io.info("[EDA Watch] 已关闭实时观战模式：恢复后台无头会话执行并在结束后自动销毁。");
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

        ctx.onDispose(() => {
          disposeDoctorCmd();
          disposeWatchCmd();
        });
      }
    },

    async stop() {
      // 在 PluginScope 关闭前优先回收活跃无头会话，确保 eda:cli:session:closed 生命周期事件完整派发
      await activeCli?.closeAllSessions();
    }
  });
}
