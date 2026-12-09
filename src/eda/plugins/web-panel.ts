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

      // 注册 4 个受鉴权保护的只读 REST 路由
      if (web.registerRoute) {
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
