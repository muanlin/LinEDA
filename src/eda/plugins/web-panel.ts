/**
 * LinEDA - Web UI EDA 专属控制面板插件 (eda-web-panel)
 *
 * 通过 `WebServerServiceKey` 的受控扩展点（自动继承 Bearer Token + Host/Origin 安全鉴权）
 * 挂载 3 个 EDA 面板与 4 个只读 REST API：
 * - `GET /api/plugins/eda-web-panel/status`：当前工程、最近校验摘要、最新截图与 CLI 活跃会话状态
 * - `GET /api/plugins/eda-web-panel/summary?projectDir=<dir>`：`.eprj3` 工程树与 BOM 清单
 * - `GET /api/plugins/eda-web-panel/geometry?projectDir=<dir>`：双尺度几何快照（板框、元件、走线、过孔）
 * - `GET /api/plugins/eda-web-panel/verify?projectDir=<dir>&routed=true|false`：五级离线规则校验报告
 */

import {
  definePlugin,
  PLUGIN_API_VERSION,
  WebServerServiceKey,
  type PluginDefinition
} from "lincode/sdk";
import {
  EdaVerifyServiceKey,
  Eprj3EngineServiceKey,
  JlcCliServiceKey
} from "../contracts/eda.ts";
import type { EdaEventMap } from "../contracts/events.ts";

interface CachedEdaPanelState {
  lastProjectDir?: string | undefined;
  lastProjectName?: string | undefined;
  lastVerifySummary?: {
    readonly ok: boolean;
    readonly errorCount: number;
    readonly warningCount: number;
    readonly gatesExecuted: readonly string[];
  } | undefined;
  lastScreenshots: readonly string[];
}

export function createEdaWebPanelPlugin(): PluginDefinition {
  return definePlugin({
    id: "eda-web-panel",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [WebServerServiceKey, Eprj3EngineServiceKey, EdaVerifyServiceKey],
    optionalRequires: [JlcCliServiceKey],

    activate(ctx) {
      const web = ctx.get(WebServerServiceKey);
      const eprj3 = ctx.get(Eprj3EngineServiceKey);
      const verify = ctx.get(EdaVerifyServiceKey);
      const cli = ctx.getOptional(JlcCliServiceKey);

      const state: CachedEdaPanelState = {
        lastScreenshots: []
      };

      const disposers: (() => void)[] = [];

      // 监听 EDA 领域事件实时刷新控制面缓存状态
      disposers.push(
        ctx.on<EdaEventMap["eda:project:loaded"]>("eda:project:loaded", (p) => {
          state.lastProjectDir = p.projectDir;
          state.lastProjectName = p.projectName;
        }),
        ctx.on<EdaEventMap["eda:project:changed"]>("eda:project:changed", (p) => {
          state.lastProjectDir = p.projectDir;
          state.lastProjectName = p.projectName;
        }),
        ctx.on<EdaEventMap["eda:verify:completed"]>("eda:verify:completed", (p) => {
          state.lastProjectDir = p.projectDir;
          state.lastProjectName = p.projectName;
          state.lastVerifySummary = {
            ok: p.ok,
            errorCount: p.errorCount,
            warningCount: p.warningCount,
            gatesExecuted: p.gatesExecuted
          };
        }),
        ctx.on<EdaEventMap["eda:render:captured"]>("eda:render:captured", (p) => {
          state.lastScreenshots = p.imagePaths;
        })
      );

      // 注册 3 个 Web 工作台面板描述
      if (web.registerPanel) {
        disposers.push(
          web.registerPanel({
            id: "eda-overview",
            pluginId: "eda-web-panel",
            title: "EDA 工程与 BOM",
            description: "查看当前 .eprj3 原理图页、PCB 统计与器件 BOM 清单",
            apiPath: "/api/plugins/eda-web-panel/summary"
          }),
          web.registerPanel({
            id: "eda-verify",
            pluginId: "eda-web-panel",
            title: "ERC / DRC 五级校验",
            description: "展示五级离线规则校验分级问题、修复线索与客户端复核边界",
            apiPath: "/api/plugins/eda-web-panel/verify"
          }),
          web.registerPanel({
            id: "eda-preview",
            pluginId: "eda-web-panel",
            title: "原理图 / PCB 画布预览",
            description: "查看客户端导出的高清原理图与 PCB 截图及结构化坐标锚点",
            artifactKinds: ["image"],
            apiPath: "/api/plugins/eda-web-panel/status"
          })
        );
      }

      // 注册「嘉立创 EDA」设置分区（引导用户配置或自动探测嘉立创EDA CLI 路径）
      if (cli && web.registerSettingsSection) {
        disposers.push(
          web.registerSettingsSection({
            id: "eda-cli",
            pluginId: "eda-web-panel",
            navLabel: "嘉立创 EDA",
            title: "嘉立创EDA专业版 CLI 配置",
            description: "配置或自动探测本地嘉立创EDA专业版 CLI（lceda-pro / easyeda-pro）路径，保存后立即对当前会话生效，无需重启。",
            statusApiPath: "/api/plugins/eda-web-panel/cli-config",
            saveApiPath: "/api/plugins/eda-web-panel/cli-config",
            saveLabel: "测试并保存",
            fields: [
              {
                key: "cliPath",
                label: "嘉立创EDA CLI 可执行文件路径",
                description: "填写 lceda-pro.exe（Windows）或 lceda-pro（macOS/Linux）完整路径；留空后保存可恢复自动探测。",
                type: "path",
                placeholder: "例如：D:\\Program Files\\lceda-pro\\lceda-pro.exe"
              }
            ],
            actions: [
              {
                id: "detect",
                label: "自动探测并配置",
                variant: "primary",
                apiPath: "/api/plugins/eda-web-panel/cli-config/detect",
                method: "POST"
              },
              {
                id: "clear",
                label: "恢复自动探测",
                variant: "default",
                apiPath: "/api/plugins/eda-web-panel/cli-config/clear",
                method: "POST"
              }
            ]
          })
        );
      }

      // 注册 4 个受鉴权保护的只读 REST 路由 + CLI 配置读写路由
      if (web.registerRoute) {
        const buildCliSettingsState = async (
          explicitCandidates?: readonly { readonly path: string; readonly source: string }[]
        ) => {
          if (!cli) {
            return {
              ok: false,
              statusLevel: "error",
              statusBadge: "插件未启用",
              statusText: "eda-cli 插件未加载",
              detail: "请确认当前运行配置已挂载 eda-cli 插件。",
              values: { cliPath: "" },
              candidates: [],
              guide: []
            };
          }
          const [cfg, report] = await Promise.all([
            cli.getCliConfig ? cli.getCliConfig() : Promise.resolve(undefined),
            cli.doctor({ bootIfDisconnected: false })
          ]);
          const sourceMap: Record<string, string> = {
            configured: "用户配置",
            env: "环境变量",
            detected: "自动探测",
            none: "未检测到"
          };
          const effectivePath = report.cliPath ?? cfg?.effectivePath;
          const versionStr = report.editorVersion ?? report.bridgeVersion;
          const statusLevel = report.ok
            ? "ok"
            : effectivePath
              ? "warn"
              : "error";
          const statusBadge = report.ok
            ? (versionStr ? `已就绪 · v${versionStr}` : "已就绪")
            : effectivePath
              ? "需检查"
              : "未配置";
          const detailParts: string[] = [];
          if (effectivePath) {
            detailParts.push(`当前生效路径：${effectivePath}（来源：${sourceMap[cfg?.source ?? "none"] ?? "未知"}）`);
          }
          if (cfg?.configFilePath) {
            detailParts.push(`配置文件：${cfg.configFilePath}`);
          }
          if (!report.ok && report.message) {
            detailParts.push(`诊断信息：${report.message}`);
          }
          const guide = report.ok
            ? [
                "嘉立创EDA CLI 已就绪，模型可直接调用画图、DRC、截图与制造导出工具。",
                "如需在桌面窗口中实时观战绘制过程，可在对话中输入 /eda-watch on。"
              ]
            : [
                "1. 点击下方「自动探测并配置」，自动扫描本机多盘符安装目录、Windows 注册表与系统 PATH。",
                "2. 若安装在自定义目录，请粘贴 lceda-pro.exe（或 easyeda-pro.exe）完整路径后点击「测试并保存」。",
                "3. 若尚未安装客户端，请先安装嘉立创EDA专业版桌面客户端（要求版本 >= V4.1.94）。"
              ];
          const candidates = (explicitCandidates ?? []).map((c) => ({
            path: c.path,
            source: c.source,
            active: Boolean(effectivePath && effectivePath.toLowerCase() === c.path.toLowerCase())
          }));
          return {
            ok: report.ok,
            statusLevel,
            statusBadge,
            statusText: report.ok
              ? `嘉立创EDA专业版 CLI 已就绪${report.connected ? "（桥接已连接）" : "（按需自动拉起桥接）"}`
              : effectivePath
                ? "已找到 CLI 路径，但自检未通过"
                : "未检测到嘉立创EDA专业版 CLI",
            detail: detailParts.join(" · "),
            values: {
              cliPath: cfg?.configuredPath ?? effectivePath ?? ""
            },
            candidates,
            guide
          };
        };

        const resolveProjectDir = (query: URLSearchParams): string | undefined => {
          const explicit = query.get("projectDir")?.trim();
          return explicit && explicit !== "" ? explicit : state.lastProjectDir;
        };

        disposers.push(
          web.registerRoute({
            pluginId: "eda-web-panel",
            method: "GET",
            subpath: "status",
            handler: () => ({
              status: 200,
              body: {
                ok: true,
                lastProjectDir: state.lastProjectDir ?? null,
                lastProjectName: state.lastProjectName ?? null,
                lastVerifySummary: state.lastVerifySummary ?? null,
                lastScreenshots: state.lastScreenshots,
                activeCliSessions: cli ? cli.listActiveSessions().length : 0
              }
            })
          }),

          web.registerRoute({
            pluginId: "eda-web-panel",
            method: "GET",
            subpath: "summary",
            handler: async (req) => {
              const projectDir = resolveProjectDir(req.query);
              if (!projectDir) {
                return { status: 400, body: { ok: false, error: "缺少 projectDir 参数" } };
              }
              try {
                const [summary, geometry] = await Promise.all([
                  eprj3.inspectProject(projectDir),
                  eprj3.queryGeometry(projectDir)
                ]);
                const bom = (geometry.pcbs[0]?.components ?? []).map((c) => ({
                  designator: c.designator,
                  value: c.value,
                  footprint: c.footprintName,
                  layer: c.layerId === 2 ? "Bottom" : "Top",
                  locked: c.locked,
                  xMil: c.origin.x,
                  yMil: c.origin.y
                }));
                return { status: 200, body: { ok: true, summary, bom } };
              } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                const status = message.includes("权限拒绝") ? 403 : 400;
                return { status, body: { ok: false, error: message } };
              }
            }
          }),

          web.registerRoute({
            pluginId: "eda-web-panel",
            method: "GET",
            subpath: "geometry",
            handler: async (req) => {
              const projectDir = resolveProjectDir(req.query);
              if (!projectDir) {
                return { status: 400, body: { ok: false, error: "缺少 projectDir 参数" } };
              }
              try {
                const geometry = await eprj3.queryGeometry(projectDir);
                return { status: 200, body: { ok: true, geometry } };
              } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                const status = message.includes("权限拒绝") ? 403 : 400;
                return { status, body: { ok: false, error: message } };
              }
            }
          }),

          web.registerRoute({
            pluginId: "eda-web-panel",
            method: "GET",
            subpath: "verify",
            handler: async (req) => {
              const projectDir = resolveProjectDir(req.query);
              if (!projectDir) {
                return { status: 400, body: { ok: false, error: "缺少 projectDir 参数" } };
              }
              const checkRouted = req.query.get("routed") === "true";
              try {
                const report = await verify.verifyProject(projectDir, {
                  drcRules: { checkRouted }
                });
                return { status: 200, body: { ok: true, report } };
              } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                const status = message.includes("权限拒绝") ? 403 : 400;
                return { status, body: { ok: false, error: message } };
              }
            }
          }),

          web.registerRoute({
            pluginId: "eda-web-panel",
            method: "GET",
            subpath: "cli-config",
            handler: async () => ({
              status: 200,
              body: await buildCliSettingsState()
            })
          }),

          web.registerRoute({
            pluginId: "eda-web-panel",
            method: "POST",
            subpath: "cli-config",
            handler: async (req) => {
              if (!cli?.setCliPath) {
                return { status: 400, body: { ok: false, message: "eda-cli 插件不支持运行期路径配置" } };
              }
              const bodyObj =
                typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
                  ? (req.body as Record<string, unknown>)
                  : {};
              const valuesObj =
                typeof bodyObj["values"] === "object" && bodyObj["values"] !== null && !Array.isArray(bodyObj["values"])
                  ? (bodyObj["values"] as Record<string, unknown>)
                  : bodyObj;
              const rawPath = typeof valuesObj["cliPath"] === "string"
                ? valuesObj["cliPath"].trim().replace(/^["']|["']$/g, "")
                : "";
              const result = await cli.setCliPath(rawPath !== "" ? rawPath : null);
              const nextState = await buildCliSettingsState();
              const message = result.ok
                ? (result.warning ? `CLI 已就绪（${result.warning}）` : `CLI 配置已保存并验证通过`)
                : `路径已记录，但自检未通过：${result.report.message}`;
              return {
                status: 200,
                body: { ok: result.ok, message, state: nextState }
              };
            }
          }),

          web.registerRoute({
            pluginId: "eda-web-panel",
            method: "POST",
            subpath: "cli-config/detect",
            handler: async () => {
              if (!cli?.detectCliCandidates || !cli.setCliPath) {
                return { status: 400, body: { ok: false, message: "eda-cli 插件不支持自动探测" } };
              }
              const candidates = await cli.detectCliCandidates();
              if (candidates.length === 0) {
                const nextState = await buildCliSettingsState([]);
                return {
                  status: 200,
                  body: {
                    ok: false,
                    message: "未自动探测到嘉立创EDA CLI，请手动填写 lceda-pro.exe 完整路径",
                    state: nextState
                  }
                };
              }
              const first = candidates[0]!;
              const result = await cli.setCliPath(first.path);
              const nextState = await buildCliSettingsState(candidates);
              return {
                status: 200,
                body: {
                  ok: result.ok,
                  message: result.ok
                    ? `已自动探测并配置：${first.path}`
                    : `探测到 ${candidates.length} 个候选路径，但首项自检未通过：${result.report.message}`,
                  state: nextState
                }
              };
            }
          }),

          web.registerRoute({
            pluginId: "eda-web-panel",
            method: "POST",
            subpath: "cli-config/clear",
            handler: async () => {
              if (!cli?.setCliPath) {
                return { status: 400, body: { ok: false, message: "eda-cli 插件不支持清除路径" } };
              }
              const result = await cli.setCliPath(null);
              const nextState = await buildCliSettingsState();
              return {
                status: 200,
                body: {
                  ok: true,
                  message: result.ok ? "已恢复自动探测，当前 CLI 已就绪" : "已清除自定义路径并恢复自动探测",
                  state: nextState
                }
              };
            }
          })
        );
      }

      ctx.onDispose(() => {
        for (const dispose of disposers) {
          dispose();
        }
      });
    }
  });
}

/** 公开子路径入口默认导出：独立 LinCode 宿主经 `packageName` + `subpath` 装配。 */
export default createEdaWebPanelPlugin();
