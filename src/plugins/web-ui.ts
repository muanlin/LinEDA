/**
 * LinEDA - P16 本地 Web UI 插件 (web-ui)
 *
 * 薄插件层：仅依赖 ServiceKey 契约与运行时事件总线，不导入任何其他插件实现。
 * 生命周期约束：
 * - activate() 只注册服务与事件订阅，绝不 listen（由 startDeferred 触发 start()）。
 * - stop()/onDispose 幂等关闭全部 SSE 长连接、拒绝挂起审批并关闭 HTTP Server，
 *   保证 runtime.stop() 不因活跃 TCP 连接挂起。
 */

import { createServer, type Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  CompactionServiceKey,
  HookServiceKey,
  ModeServiceKey,
  ModelSwitcherKey,
  PermissionServiceKey,
  PluginManagerKey,
  RagServiceKey,
  SessionManagerKey,
  SessionServiceKey,
  SubagentServiceKey,
  TaskPlanServiceKey,
  ToolRegistryKey,
  TrajectoryServiceKey,
  WebServerServiceKey,
  type ApprovalUiEvent,
  type QuestionUiEvent,
  type WebPanelSpec,
  type WebPluginRoute,
  type WebServerService
} from "../contracts/services.ts";
import { createWebApiHandler } from "../web/api-router.ts";
import { WebApprovalBridge } from "../web/approval-bridge.ts";
import { WebQuestionBridge } from "../web/question-bridge.ts";
import { generateAuthToken, SseTicketStore } from "../web/security.ts";
import { SseHub } from "../web/sse-hub.ts";

export interface WebUiPluginConfig {
  host: string;
  port: number;
  allowRemote: boolean;
  authToken: string | undefined;
  approvalTimeoutMs: number;
  maxBodyBytes: number;
  heartbeatIntervalMs: number;
  cwd?: string | undefined;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** 原样转发的运行时事件（载荷本身不含敏感信息） */
const FORWARDED_EVENTS: readonly string[] = [
  "agent:turn:start",
  "agent:step:start",
  "agent:text:delta",
  "agent:step:end",
  "agent:tool:start",
  "agent:tool:end",
  "agent:artifact:created",
  "agent:question:answered",
  "agent:turn:end",
  "context:compacted",
  "task:plan:updated",
  "task:files:updated",
  "policy:decision",
  "runtime:mode:changed",
  "runtime:permission:changed",
  "session:switched",
  "session:forked",
  "session:deleted",
  "session:cleared",
  "session:active-deleted",
  "plugins:changed",
  "subagent:spawned",
  "subagent:progress",
  "subagent:completed",
  "subagent:failed",
  "subagent:cancelled",
  "updater:available",
  "updater:updated"
];

function readPositiveInt(raw: unknown, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`web-ui 配置 '${name}' 必须是 ${min}–${max} 的整数`);
  }
  return raw;
}

export function createWebUiPlugin(): PluginDefinition<WebUiPluginConfig> {
  // start/stop 钩子无 ctx 参数：用工厂闭包在 activate 与生命周期钩子间传递实现，
  // 每次 createWebUiPlugin() 拥有独立闭包，多实例互不串扰。
  let startImpl: (() => Promise<void>) | undefined;
  let stopImpl: (() => Promise<void>) | undefined;

  return {
    id: "web-ui",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [AgentRunnerKey, SessionServiceKey],
    optionalRequires: [
      SessionManagerKey,
      ModeServiceKey,
      PermissionServiceKey,
      TaskPlanServiceKey,
      ModelSwitcherKey,
      TrajectoryServiceKey,
      PluginManagerKey,
      SubagentServiceKey,
      CompactionServiceKey,
      RagServiceKey,
      HookServiceKey,
      CommandRegistryKey,
      ToolRegistryKey
    ],
    provides: [WebServerServiceKey],

    validateConfig(raw: unknown): WebUiPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};

      const host = typeof r["host"] === "string" && r["host"].trim() !== "" ? r["host"].trim() : "127.0.0.1";
      const allowRemote = r["allowRemote"] === true;

      let port = 3847;
      if (r["port"] !== undefined) {
        const p = r["port"];
        if (typeof p !== "number" || !Number.isInteger(p) || (p !== 0 && (p < 1024 || p > 65535))) {
          throw new Error("web-ui 配置 'port' 必须为 0（系统随机端口）或 1024–65535 的整数");
        }
        port = p;
      }

      let authToken: string | undefined;
      if (r["authToken"] !== undefined) {
        if (typeof r["authToken"] !== "string" || r["authToken"].trim() === "") {
          throw new Error("web-ui 配置 'authToken' 必须是非空字符串");
        }
        authToken = r["authToken"];
      } else {
        const envToken = process.env["LINEDA_WEB_TOKEN"];
        if (typeof envToken === "string" && envToken.trim() !== "") {
          authToken = envToken;
        }
      }

      // 非回环绑定必须显式声明 allowRemote 并提供足够强度的固定令牌
      if (!LOOPBACK_HOSTS.has(host)) {
        if (!allowRemote) {
          throw new Error(
            `web-ui 拒绝绑定非回环地址 '${host}'：如确需远程访问，请显式设置 allowRemote: true 并提供长度 >= 32 的 authToken（或环境变量 LINEDA_WEB_TOKEN）`
          );
        }
        if (typeof authToken !== "string" || authToken.length < 32) {
          throw new Error(
            "web-ui 远程模式必须提供长度 >= 32 的 authToken（显式配置或环境变量 LINEDA_WEB_TOKEN）"
          );
        }
      }

      const rawCwd =
        typeof r["cwd"] === "string" && r["cwd"].trim() !== ""
          ? r["cwd"].trim()
          : typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
            ? r["rootDir"].trim()
            : undefined;

      return {
        host,
        port,
        allowRemote,
        authToken,
        approvalTimeoutMs: readPositiveInt(r["approvalTimeoutMs"], 120_000, 1000, 600_000, "approvalTimeoutMs"),
        maxBodyBytes: readPositiveInt(r["maxBodyBytes"], 262_144, 1024, 64 * 1024 * 1024, "maxBodyBytes"),
        heartbeatIntervalMs: readPositiveInt(r["heartbeatIntervalMs"], 15_000, 1000, 300_000, "heartbeatIntervalMs"),
        ...(rawCwd ? { cwd: resolve(rawCwd) } : {})
      };
    },

    activate(ctx, config) {
      const authToken = config.authToken ?? generateAuthToken();
      const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "web", "public");

      const sseHub = new SseHub({ heartbeatIntervalMs: config.heartbeatIntervalMs });
      const ticketStore = new SseTicketStore();
      const approvalBridge = new WebApprovalBridge({
        timeoutMs: config.approvalTimeoutMs,
        onPending: (item) => {
          sseHub.broadcast("approval:pending", item);
        },
        onResolved: (ev) => {
          sseHub.broadcast("approval:resolved", ev);
        }
      });
      const questionBridge = new WebQuestionBridge({
        timeoutMs: config.approvalTimeoutMs,
        onPending: (item) => {
          sseHub.broadcast("question:pending", item);
        },
        onResolved: (ev) => {
          sseHub.broadcast("question:resolved", ev);
        }
      });

      // start() 前端口可能为 0（动态分配），listen 后回填实际端口
      const hostCheck = { host: config.host, port: config.port, allowRemote: config.allowRemote };
      let server: Server | undefined;
      let actualPort = config.port;
      let running = false;
      let activeTurnController: AbortController | undefined;
      let cleanedUp = false;
      const pluginRoutes = new Map<string, WebPluginRoute>();
      const pluginPanels = new Map<string, WebPanelSpec>();

      const normalizeSubpath = (raw: string): string =>
        raw.trim().replace(/^\/+/, "").replace(/\/+$/, "");

      const handler = createWebApiHandler({
        agentRunner: ctx.get(AgentRunnerKey),
        sessionService: ctx.get(SessionServiceKey),
        sessionManager: ctx.getOptional(SessionManagerKey),
        modeService: ctx.getOptional(ModeServiceKey),
        permissionService: ctx.getOptional(PermissionServiceKey),
        taskPlanService: ctx.getOptional(TaskPlanServiceKey),
        modelSwitcher: ctx.getOptional(ModelSwitcherKey),
        trajectoryService: ctx.getOptional(TrajectoryServiceKey),
        pluginManager: ctx.getOptional(PluginManagerKey),
        subagentService: ctx.getOptional(SubagentServiceKey),
        compactionService: ctx.getOptional(CompactionServiceKey),
        ragService: ctx.getOptional(RagServiceKey),
        hookService: ctx.getOptional(HookServiceKey),
        commandRegistry: ctx.getOptional(CommandRegistryKey),
        toolRegistry: ctx.getOptional(ToolRegistryKey),
        pluginRoutes,
        pluginPanels,
        sseHub,
        approvalBridge,
        questionBridge,
        ticketStore,
        authToken,
        maxBodyBytes: config.maxBodyBytes,
        publicDir,
        cwd: config.cwd ?? process.cwd(),
        hostCheck,
        onTurnError: (message) => {
          ctx.logger.error(`对话回合执行失败: ${message}`);
          sseHub.broadcast("web:turn:error", { error: message });
        },
        onTurnController: (controller) => {
          activeTurnController = controller;
        }
      });

      // 运行时事件 → SSE 广播（ctx.on 随 PluginScope 自动回收）
      for (const eventName of FORWARDED_EVENTS) {
        ctx.on<unknown>(eventName, (payload) => {
          sseHub.broadcast(eventName, payload);
        });
      }

      // model:switched 载荷携带 provider 实例（可能含 API Key 字段），必须脱敏后再广播
      ctx.on<{ name?: unknown; presetId?: unknown }>("model:switched", (ev) => {
        sseHub.broadcast("model:switched", { name: ev.name, presetId: ev.presetId });
      });

      // 关键契约：返回挂起的 Promise，直到 Web 端决策/超时/中止/卸载才 respond 并 resolve
      ctx.on<ApprovalUiEvent>("ui:approval:request", (ev) => approvalBridge.handleApprovalEvent(ev));
      ctx.on<QuestionUiEvent>("ui:question:request", (ev) => questionBridge.handleQuestionEvent(ev));

      for (const sessionResetEvent of ["session:switched", "session:cleared", "session:active-deleted"]) {
        ctx.on<unknown>(sessionResetEvent, () => {
          approvalBridge.clearSessionMemory();
        });
      }

      const webService: WebServerService = {
        getInfo() {
          const displayHost = config.host === "::1" ? "[::1]" : config.host;
          return {
            host: config.host,
            port: actualPort,
            url: `http://${displayHost}:${actualPort}/`,
            running,
            connectedClients: sseHub.clientCount
          };
        },
        getAuthToken() {
          return authToken;
        },
        registerRoute(route: WebPluginRoute) {
          const pluginId = route.pluginId.trim();
          const sub = normalizeSubpath(route.subpath);
          if (!/^[a-zA-Z0-9._-]+$/.test(pluginId)) {
            throw new Error(`非法插件路由命名空间 pluginId: '${route.pluginId}'`);
          }
          if (!sub || sub.includes("..")) {
            throw new Error(`非法插件路由 subpath: '${route.subpath}'`);
          }
          const key = `${route.method} /api/plugins/${pluginId}/${sub}`;
          if (pluginRoutes.has(key)) {
            throw new Error(`插件路由冲突: '${key}' 已被注册`);
          }
          pluginRoutes.set(key, route);
          return () => {
            if (pluginRoutes.get(key) === route) {
              pluginRoutes.delete(key);
            }
          };
        },
        registerPanel(panel: WebPanelSpec) {
          const panelId = panel.id.trim();
          if (!panelId) {
            throw new Error("WebPanelSpec.id 不能为空");
          }
          if (pluginPanels.has(panelId)) {
            throw new Error(`Web 面板 ID 冲突: '${panelId}' 已被注册`);
          }
          pluginPanels.set(panelId, panel);
          return () => {
            if (pluginPanels.get(panelId) === panel) {
              pluginPanels.delete(panelId);
            }
          };
        },
        listPanels() {
          return Array.from(pluginPanels.values());
        }
      };

      ctx.provide(WebServerServiceKey, webService);

      /** 幂等清理：stop() 与 onDispose 共用，绝不留下悬空句柄或挂起审批 */
      const cleanup = async (): Promise<void> => {
        if (cleanedUp) {
          return;
        }
        cleanedUp = true;
        activeTurnController?.abort();
        approvalBridge.dispose();
        questionBridge.dispose();
        sseHub.closeAll();
        ticketStore.clear();
        pluginRoutes.clear();
        pluginPanels.clear();
        running = false;
        if (server) {
          const closing = server;
          server = undefined;
          await new Promise<void>((resolveClose) => {
            closing.close(() => {
              resolveClose();
            });
            // 强制断开 keep-alive 与 SSE 残留连接，确保 close 回调及时触发
            closing.closeAllConnections?.();
          });
        }
      };

      ctx.onDispose(cleanup);

      // 生命周期钩子通过闭包共享：start 在 startDeferred 阶段执行
      startImpl = async (): Promise<void> => {
        if (running || cleanedUp) {
          return;
        }
        const created = createServer((req, res) => {
          void handler(req, res);
        });
        server = created;
        await new Promise<void>((resolveListen, rejectListen) => {
          created.once("error", rejectListen);
          created.listen(config.port, config.host, () => {
            created.removeListener("error", rejectListen);
            resolveListen();
          });
        });
        const address = created.address();
        if (address !== null && typeof address === "object") {
          actualPort = address.port;
          hostCheck.port = actualPort;
        }
        running = true;
        const displayHost = config.host === "::1" ? "[::1]" : config.host;
        // 启动横幅仅输出一次；令牌通过 URL hash 传递，前端读取后立即抹除地址栏
        ctx.logger.info(`[web-ui] 服务已启动: http://${displayHost}:${actualPort}/#token=${authToken}`);
      };

      stopImpl = cleanup;
    },

    start() {
      return startImpl?.();
    },

    stop() {
      return stopImpl?.();
    }
  };
}