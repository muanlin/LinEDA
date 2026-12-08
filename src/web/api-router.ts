/**
 * LinEDA - P16 REST 路由与静态资源分发 (api-router)
 *
 * 控制器风格纯函数路由：所有协作服务通过 WebApiDeps 依赖注入，
 * 不导入任何插件实现，便于独立单元测试。
 * 边界输入（Body / Query / 路径参数）一律以 unknown 接收并运行时收窄。
 */

import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join } from "node:path";
import type {
  AgentRunner,
  CommandRegistry,
  CompactionService,
  HookService,
  ManagedPluginRecord,
  ModeService,
  ModelSwitcherService,
  PermissionPolicyMode,
  PermissionService,
  PluginManagerService,
  RagSearchMode,
  RagService,
  RuntimeMode,
  SessionExportFormat,
  SessionManager,
  SessionService,
  SessionSummary,
  SlashCommandIo,
  SubagentService,
  TaskPlanService,
  ToolRegistry,
  TrajectoryService,
  WebPanelSpec,
  WebPluginRoute
} from "../contracts/services.ts";
import type { ChatMessage as ModelChatMessage, ContentPart, ThinkingLevel } from "../contracts/model.ts";
import { inferMimeTypeFromFilename, validateContentParts } from "../context/attachments.ts";
import { resolveSafeExistingPath } from "../core/shared/path-guard.ts";
import { listSafeWorkspaceFiles } from "../context/project-memory.ts";
import { APP_VERSION } from "../version.ts";
import type { ApprovalScope, WebApprovalBridge } from "./approval-bridge.ts";
import type { WebQuestionBridge } from "./question-bridge.ts";
import {
  HttpError,
  readJsonBody,
  validateOriginAndHost,
  verifyBearerToken,
  type SseTicketStore
} from "./security.ts";
import type { SseHub } from "./sse-hub.ts";

export interface WebApiDeps {
  agentRunner: AgentRunner;
  sessionService: SessionService;
  sessionManager?: SessionManager | undefined;
  modeService?: ModeService | undefined;
  permissionService?: PermissionService | undefined;
  taskPlanService?: TaskPlanService | undefined;
  modelSwitcher?: ModelSwitcherService | undefined;
  trajectoryService?: TrajectoryService | undefined;
  pluginManager?: PluginManagerService | undefined;
  subagentService?: SubagentService | undefined;
  compactionService?: CompactionService | undefined;
  ragService?: RagService | undefined;
  hookService?: HookService | undefined;
  commandRegistry?: CommandRegistry | undefined;
  toolRegistry?: ToolRegistry | undefined;
  pluginRoutes?: ReadonlyMap<string, WebPluginRoute> | undefined;
  pluginPanels?: ReadonlyMap<string, WebPanelSpec> | undefined;
  sseHub: SseHub;
  approvalBridge: WebApprovalBridge;
  questionBridge?: WebQuestionBridge | undefined;
  ticketStore: SseTicketStore;
  authToken: string;
  maxBodyBytes: number;
  publicDir: string;
  cwd?: string | undefined;
  hostCheck: { host: string; port: number; allowRemote: boolean };
  /** 异步 Turn 失败时的脱敏日志出口（不含令牌） */
  onTurnError?: ((message: string) => void) | undefined;
  /** Turn 控制器变化通知：插件停机时据此中止进行中的回合 */
  onTurnController?: ((controller: AbortController | undefined) => void) | undefined;
}

/** 与 storage 层会话 ID 规则保持一致的本地校验（避免导入存储实现） */
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

const SSE_TICKET_TTL_MS = 30_000;

/** 静态资源固定白名单：严禁拼接用户输入路径访问文件系统 */
const STATIC_FILES: Readonly<Record<string, { file: string; contentType: string }>> = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/styles.css": { file: "styles.css", contentType: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/formatters.js": { file: "formatters.js", contentType: "text/javascript; charset=utf-8" },
  "/markdown.js": { file: "markdown.js", contentType: "text/javascript; charset=utf-8" },
  "/modal-engine.js": { file: "modal-engine.js", contentType: "text/javascript; charset=utf-8" },
  "/modals.js": { file: "modals.js", contentType: "text/javascript; charset=utf-8" },
  "/prompt-dock.js": { file: "prompt-dock.js", contentType: "text/javascript; charset=utf-8" },
  "/state.js": { file: "state.js", contentType: "text/javascript; charset=utf-8" },
  "/transcript.js": { file: "transcript.js", contentType: "text/javascript; charset=utf-8" }
};

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function assertSessionId(raw: string): string {
  if (!SESSION_ID_PATTERN.test(raw)) {
    throw new HttpError(400, "非法的 sessionId，仅允许字母、数字、下划线与连字符");
  }
  return raw;
}

function isRuntimeMode(value: unknown): value is RuntimeMode {
  return value === "plan" || value === "build";
}

function isPermissionMode(value: unknown): value is PermissionPolicyMode {
  return value === "ask" || value === "auto-safe" || value === "allow-all" || value === "deny-all";
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return (
    value === "enabled" ||
    value === "disabled" ||
    value === "low" ||
    value === "medium" ||
    value === "high"
  );
}

function isRagSearchMode(value: unknown): value is RagSearchMode {
  return value === "hybrid" || value === "bm25" || value === "vector";
}

function isExportFormat(value: unknown): value is SessionExportFormat {
  return value === "md" || value === "json" || value === "jsonl";
}

function parseQuestionAnswers(raw: unknown): string[][] | null | undefined {
  if (raw === null) {
    return null;
  }
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const result: string[][] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.some((item) => typeof item !== "string")) {
      return undefined;
    }
    result.push([...row]);
  }
  return result;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY"
  });
  res.end(body);
}

export function createWebApiHandler(
  deps: WebApiDeps
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  // 单实例 Turn 控制器：防止并发 runTurn 污染同一会话
  let activeTurnController: AbortController | undefined;

  const isTurnRunning = (): boolean => activeTurnController !== undefined;

  const assertIdle = (): void => {
    if (isTurnRunning()) {
      throw new HttpError(409, "当前已有运行中的对话回合，请先等待完成或取消");
    }
  };

  const currentSessionId = (): string =>
    deps.sessionManager?.getCurrentSessionId() ?? deps.sessionService.getSessionId?.() ?? "";

  const requireService = <T>(service: T | undefined, name: string): T => {
    if (service === undefined) {
      throw new HttpError(501, `当前配置未装配 ${name} 服务`);
    }
    return service;
  };

  const handleChatTurn = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 支持携带图片或文件附件，单独放宽对话回合请求体上限至 8 MiB（仍受 Bearer + Origin + validateContentParts 约束）
    const chatMaxBytes = Math.max(deps.maxBodyBytes, 8 * 1024 * 1024);
    const body = asRecord(await readJsonBody(req, chatMaxBytes));
    const rawInput = body["input"];
    const input = typeof rawInput === "string" ? rawInput : "";
    let attachments: ContentPart[] | undefined;
    if (body["attachments"] !== undefined) {
      try {
        attachments = validateContentParts(body["attachments"]);
      } catch (err: unknown) {
        throw new HttpError(400, err instanceof Error ? err.message : "attachments 格式非法");
      }
    }
    if (input.trim() === "" && (!attachments || attachments.length === 0)) {
      throw new HttpError(400, "input 必须是非空字符串，或提供至少一个合法附件");
    }
    assertIdle();

    const controller = new AbortController();
    activeTurnController = controller;
    deps.onTurnController?.(controller);
    const sessionId = currentSessionId();
    sendJson(res, 202, { accepted: true, sessionId });

    // 异步执行 Turn，过程事件由 agent-loop 经 SSE 推送；此处只负责生命周期收尾
    void deps.agentRunner
      .runTurn(input, controller.signal, attachments ? { attachments } : undefined)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        deps.onTurnError?.(message);
      })
      .finally(() => {
        if (activeTurnController === controller) {
          activeTurnController = undefined;
          deps.onTurnController?.(undefined);
        }
      });
  };

  const handleSessionCreate = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const rawId = body["sessionId"];
    if (rawId !== undefined && typeof rawId !== "string") {
      throw new HttpError(400, "sessionId 必须是字符串");
    }
    assertIdle();
    const manager = deps.sessionManager;
    if (rawId !== undefined) {
      const sessionId = assertSessionId(rawId);
      const result = manager
        ? await manager.switchSession(sessionId)
        : await requireService(deps.sessionService.switchSession?.bind(deps.sessionService), "会话切换")(sessionId);
      sendJson(res, 200, { sessionId: result.sessionId, created: result.created });
      return;
    }
    const createSession = requireService(manager?.createSession?.bind(manager), "会话创建");
    const result = await createSession();
    sendJson(res, 200, { sessionId: result.sessionId, created: result.created });
  };

  const handleSessionFork = async (
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string
  ): Promise<void> => {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const upToIndex = body["upToIndex"];
    const newSessionId = body["newSessionId"];
    if (upToIndex !== undefined && (typeof upToIndex !== "number" || !Number.isInteger(upToIndex) || upToIndex < 0)) {
      throw new HttpError(400, "upToIndex 必须是非负整数");
    }
    if (newSessionId !== undefined) {
      if (typeof newSessionId !== "string") {
        throw new HttpError(400, "newSessionId 必须是字符串");
      }
      assertSessionId(newSessionId);
    }
    assertIdle();
    if (sessionId !== currentSessionId()) {
      throw new HttpError(400, "仅支持分叉当前活跃会话，请先切换到目标会话");
    }
    if (deps.sessionManager?.forkSession) {
      const result = await deps.sessionManager.forkSession({ upToIndex, newSessionId });
      sendJson(res, 200, result);
      return;
    }
    const fork = requireService(deps.sessionService.forkSession?.bind(deps.sessionService), "会话分叉");
    const result = await fork(
      typeof newSessionId === "string" ? newSessionId : `fork-${Date.now()}`,
      upToIndex
    );
    sendJson(res, 200, result);
  };

  const listSessionSummaries = async (): Promise<SessionSummary[]> => {
    if (deps.sessionManager) {
      return deps.sessionManager.listSessions();
    }
    // 未装配 SessionManager 时回退到 SessionService 的轻量列表
    const listIds = deps.sessionService.listSessionIds?.bind(deps.sessionService);
    if (!listIds) {
      return [];
    }
    const ids = await listIds();
    const active = currentSessionId();
    return ids.map((id) => ({
      sessionId: id,
      messageCount: 0,
      updatedAt: "",
      preview: "",
      active: id === active
    }));
  };

  const getSessionMessages = async (sessionId: string): Promise<ModelChatMessage[] | undefined> => {
    const getter = deps.sessionService.getSessionMessages?.bind(deps.sessionService);
    if (!getter) {
      return undefined;
    }
    return getter(sessionId);
  };

  const handleApi = async (
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string
  ): Promise<void> => {
    const method = req.method ?? "GET";

    // 免鉴权探活端点
    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, { ok: true, version: APP_VERSION });
      return;
    }

    // SSE 事件流：一次性票据认证（EventSource 无法携带 Authorization 头，
    // 因此该端点必须在 Bearer 校验之前分流）
    if (method === "GET" && pathname === "/api/events") {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const ticket = url.searchParams.get("ticket") ?? "";
      if (ticket === "" || !deps.ticketStore.consume(ticket)) {
        throw new HttpError(401, "SSE 票据无效或已过期");
      }
      deps.sseHub.addClient(res);
      return;
    }

    if (!verifyBearerToken(req.headers.authorization, deps.authToken)) {
      throw new HttpError(401, "缺少或非法的认证令牌");
    }

    if (method === "POST" && pathname === "/api/auth/sse-ticket") {
      const ticket = deps.ticketStore.issue(SSE_TICKET_TTL_MS);
      sendJson(res, 200, { ticket, expiresInMs: SSE_TICKET_TTL_MS });
      return;
    }

    if (method === "GET" && pathname === "/api/state") {
      const sid = currentSessionId();
      const currentModel = deps.modelSwitcher?.getCurrentModel();
      const entries = deps.modelSwitcher?.listEntries() ?? [];
      const activeEntry = entries.find((e) => e.active);
      const contextPressure = deps.compactionService
        ? deps.compactionService.evaluatePressure(deps.sessionService.getHistory(), sid || undefined)
        : null;
      sendJson(res, 200, {
        version: APP_VERSION,
        cwd: deps.cwd ?? process.cwd(),
        sessionId: sid,
        mode: deps.modeService?.getMode() ?? null,
        permissionMode: deps.permissionService?.getPermissionMode() ?? null,
        isRunning: isTurnRunning(),
        model: currentModel
          ? {
              name: currentModel.name,
              thinkingLevel: currentModel.thinkingLevel ?? null,
              supportedThinkingLevels: activeEntry?.thinkingLevels ?? []
            }
          : null,
        toolNames: deps.toolRegistry ? deps.toolRegistry.list().map((t) => t.name) : [],
        contextPressure,
        taskPlan: deps.taskPlanService?.getPlan() ?? null,
        fileDiffs: deps.taskPlanService?.getFileChanges() ?? [],
        pendingApprovals: deps.approvalBridge.listPending(),
        pendingQuestions: deps.questionBridge?.listPending() ?? [],
        subagents: deps.subagentService?.listRuns() ?? [],
        subagentBudget: deps.subagentService?.getBudgetSnapshot?.() ?? null,
        plugins: deps.pluginManager?.listPlugins() ?? [],
        panels: Array.from(deps.pluginPanels?.values() ?? [])
      });
      return;
    }

    if (method === "GET" && pathname === "/api/panels") {
      sendJson(res, 200, { panels: Array.from(deps.pluginPanels?.values() ?? []) });
      return;
    }

    // 业务插件通过 WebServerService.registerRoute 注册的扩展路由（已过 Bearer + Origin/Host 鉴权）
    const pluginRoute = deps.pluginRoutes?.get(`${method} ${pathname}`);
    if (pluginRoute) {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const reqBody = method === "POST" ? await readJsonBody(req, deps.maxBodyBytes) : undefined;
      const result = await pluginRoute.handler({
        method,
        pathname,
        query: parsedUrl.searchParams,
        ...(reqBody !== undefined ? { body: reqBody } : {})
      });
      const status = result.status ?? 200;
      if (result.contentType && (typeof result.body === "string" || Buffer.isBuffer(result.body))) {
        res.writeHead(status, {
          "Content-Type": result.contentType,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(result.body);
      } else {
        sendJson(res, status, result.body);
      }
      return;
    }

    if (method === "POST" && pathname === "/api/chat/turn") {
      await handleChatTurn(req, res);
      return;
    }

    if (method === "POST" && pathname === "/api/chat/cancel") {
      const controller = activeTurnController;
      if (controller) {
        controller.abort();
      }
      sendJson(res, 200, { cancelled: controller !== undefined });
      return;
    }

    if (method === "GET" && pathname === "/api/sessions") {
      sendJson(res, 200, {
        currentSessionId: currentSessionId(),
        sessions: await listSessionSummaries()
      });
      return;
    }

    if (method === "POST" && pathname === "/api/sessions") {
      await handleSessionCreate(req, res);
      return;
    }

    if (method === "GET" && pathname === "/api/trajectory") {
      sendJson(res, 200, { turns: deps.trajectoryService?.getTurns() ?? [] });
      return;
    }

    if (method === "POST" && pathname === "/api/mode") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const mode = body["mode"];
      if (!isRuntimeMode(mode)) {
        throw new HttpError(400, "mode 仅支持 'plan' 或 'build'");
      }
      requireService(deps.modeService, "运行模式").setMode(mode);
      sendJson(res, 200, { mode });
      return;
    }

    if (method === "POST" && pathname === "/api/permission") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const permissionMode = body["permissionMode"];
      if (!isPermissionMode(permissionMode)) {
        throw new HttpError(400, "permissionMode 仅支持 ask | auto-safe | allow-all | deny-all");
      }
      requireService(deps.permissionService, "权限档位").setPermissionMode(permissionMode);
      sendJson(res, 200, { permissionMode });
      return;
    }

    if (method === "GET" && pathname === "/api/models") {
      const switcher = deps.modelSwitcher;
      const current = switcher?.getCurrentModel();
      const presets = (switcher?.listEntries() ?? []).map((entry) => {
        const primaryEnv = entry.envNames[0];
        const maskedKey = primaryEnv ? switcher?.getMaskedApiKey?.(primaryEnv) : undefined;
        return {
          ...entry,
          ...(maskedKey ? { maskedKey } : {})
        };
      });
      const activeEntry = presets.find((e) => e.active);
      sendJson(res, 200, {
        current: current
          ? {
              name: current.name,
              thinkingLevel: current.thinkingLevel ?? null,
              supportedThinkingLevels: activeEntry?.thinkingLevels ?? []
            }
          : null,
        presets
      });
      return;
    }

    if (method === "POST" && pathname === "/api/models/switch") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const presetId = body["presetId"];
      if (typeof presetId !== "string" || presetId.trim() === "") {
        throw new HttpError(400, "presetId 必须是非空字符串");
      }
      assertIdle();
      const switcher = requireService(deps.modelSwitcher, "模型切换");
      try {
        const result = switcher.switchModel(presetId);
        sendJson(res, 200, {
          switched: true,
          current: {
            name: result.provider.name,
            thinkingLevel: result.provider.thinkingLevel ?? null,
            entry: result.entry
          }
        });
      } catch (err: unknown) {
        throw new HttpError(400, err instanceof Error ? err.message : "模型切换失败");
      }
      return;
    }

    if (method === "POST" && pathname === "/api/models/key") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const envName = body["envName"];
      const apiKey = body["apiKey"];
      if (typeof envName !== "string" || envName.trim() === "") {
        throw new HttpError(400, "envName 必须是非空字符串");
      }
      if (typeof apiKey !== "string" || apiKey.trim() === "") {
        throw new HttpError(400, "apiKey 必须是非空字符串");
      }
      const switcher = requireService(deps.modelSwitcher, "模型切换");
      const allowedEnvNames = new Set(switcher.listEntries().flatMap((e) => e.envNames));
      if (!allowedEnvNames.has(envName)) {
        throw new HttpError(400, `未知或不允许配置的环境变量 '${envName}'`);
      }
      const setKey = requireService(switcher.setApiKey?.bind(switcher), "API Key 配置");
      try {
        const result = setKey(envName, apiKey.trim());
        sendJson(res, 200, {
          updatedEnvName: result.updatedEnvName,
          reloadedActive: result.reloadedActive,
          maskedKey: switcher.getMaskedApiKey?.(result.updatedEnvName) ?? null
        });
      } catch (err: unknown) {
        throw new HttpError(400, err instanceof Error ? err.message : "API Key 配置失败");
      }
      return;
    }

    if (method === "POST" && pathname === "/api/models/thinking") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const rawLevel = body["level"];
      if (rawLevel !== undefined && rawLevel !== null && !isThinkingLevel(rawLevel)) {
        throw new HttpError(400, "level 仅支持 null | enabled | disabled | low | medium | high");
      }
      assertIdle();
      const switcher = requireService(deps.modelSwitcher, "模型切换");
      const active = switcher.listEntries().find((e) => e.active);
      if (!active) {
        throw new HttpError(400, "当前未找到活跃模型预设");
      }
      try {
        const resSwitch = switcher.switchModel(active.id, rawLevel ?? null);
        sendJson(res, 200, {
          thinkingLevel: resSwitch.provider.thinkingLevel ?? null,
          current: { name: resSwitch.provider.name }
        });
      } catch (err: unknown) {
        throw new HttpError(400, err instanceof Error ? err.message : "思考强度切换失败");
      }
      return;
    }

    if (method === "POST" && pathname === "/api/compact") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const instructions = typeof body["instructions"] === "string" ? body["instructions"] : undefined;
      const force = typeof body["force"] === "boolean" ? body["force"] : true;
      assertIdle();
      const compaction = requireService(deps.compactionService, "上下文压缩");
      const result = await compaction.compact({
        sessionId: currentSessionId() || undefined,
        force,
        instructions
      });
      const pressure = compaction.evaluatePressure(
        deps.sessionService.getHistory(),
        currentSessionId() || undefined
      );
      sendJson(res, 200, { ...result, contextPressure: pressure });
      return;
    }

    if (method === "GET" && pathname === "/api/rag/stats") {
      const rag = requireService(deps.ragService, "代码检索 (RAG)");
      sendJson(res, 200, { stats: rag.getStats() });
      return;
    }

    if (method === "POST" && pathname === "/api/rag/search") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const query = body["query"];
      if (typeof query !== "string" || query.trim() === "") {
        throw new HttpError(400, "query 必须是非空字符串");
      }
      const topK =
        typeof body["topK"] === "number" && Number.isInteger(body["topK"]) && body["topK"] > 0
          ? Math.min(20, body["topK"])
          : undefined;
      const mode = body["mode"] !== undefined ? body["mode"] : undefined;
      if (mode !== undefined && !isRagSearchMode(mode)) {
        throw new HttpError(400, "mode 仅支持 hybrid | bm25 | vector");
      }
      const rag = requireService(deps.ragService, "代码检索 (RAG)");
      const hits = await rag.search(query.trim(), { topK, mode });
      sendJson(res, 200, { hits, stats: rag.getStats() });
      return;
    }

    if (method === "POST" && pathname === "/api/rag/reindex") {
      const rag = requireService(deps.ragService, "代码检索 (RAG)");
      const stats = await rag.reindex();
      sendJson(res, 200, { stats });
      return;
    }

    if (method === "GET" && pathname === "/api/commands") {
      const list = deps.commandRegistry
        ? deps.commandRegistry.list().map((c) => ({
            name: c.name,
            aliases: c.aliases ?? [],
            description: c.description,
            usage: c.usage ?? c.name
          }))
        : [];
      sendJson(res, 200, { commands: list });
      return;
    }

    if (method === "POST" && pathname === "/api/commands/execute") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const line = body["line"];
      if (typeof line !== "string" || !line.trim().startsWith("/")) {
        throw new HttpError(400, "line 必须是以 '/' 开头的非空命令");
      }
      const registry = requireService(deps.commandRegistry, "命令管理器");
      const lines: Array<{ kind: "info" | "warn" | "error" | "raw"; text: string }> = [];
      const io: SlashCommandIo = {
        info: (msg) => lines.push({ kind: "info", text: msg }),
        warn: (msg) => lines.push({ kind: "warn", text: msg }),
        error: (msg) => lines.push({ kind: "error", text: msg }),
        raw: (msg) => lines.push({ kind: "raw", text: msg })
      };
      const result = await registry.executeWithResult(line.trim(), deps.cwd ?? process.cwd(), io);
      sendJson(res, 200, {
        handled: result.handled,
        action: result.action,
        ...(result.prompt !== undefined ? { prompt: result.prompt } : {}),
        lines
      });
      return;
    }

    if (method === "GET" && pathname === "/api/files") {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const q = url.searchParams.get("q") ?? "";
      const rawLimit = Number(url.searchParams.get("limit") ?? "20");
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : 20;
      const files = await listSafeWorkspaceFiles(deps.cwd ?? process.cwd(), q, limit);
      sendJson(res, 200, { files });
      return;
    }

    if (method === "GET" && pathname === "/api/files/download") {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const relPath = (url.searchParams.get("path") ?? "").trim();
      if (!relPath) {
        throw new HttpError(400, "缺少 path 查询参数");
      }
      let safeAbs: string;
      try {
        safeAbs = await resolveSafeExistingPath(deps.cwd ?? process.cwd(), relPath);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("权限拒绝:") || msg.startsWith("路径非法:")) {
          throw new HttpError(403, msg);
        }
        throw new HttpError(404, msg);
      }
      const st = await stat(safeAbs);
      if (!st.isFile()) {
        throw new HttpError(400, "目标路径不是普通文件");
      }
      const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
      if (st.size > MAX_DOWNLOAD_BYTES) {
        throw new HttpError(413, `文件体积 (${st.size} 字节) 超出下载上限 (${MAX_DOWNLOAD_BYTES} 字节)`);
      }
      const content = await readFile(safeAbs);
      const filename = basename(safeAbs);
      const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
      const encodedName = encodeURIComponent(filename);
      res.writeHead(200, {
        "Content-Type": inferMimeTypeFromFilename(filename),
        "Content-Length": String(content.length),
        "Content-Disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(content);
      return;
    }

    if (method === "GET" && pathname === "/api/tools") {
      const tools = deps.toolRegistry
        ? deps.toolRegistry.list().map((t) => ({
            name: t.name,
            description: t.description,
            interactive: t.interactive === true
          }))
        : [];
      sendJson(res, 200, { tools });
      return;
    }

    if (method === "GET" && pathname === "/api/plugins") {
      const plugins: readonly ManagedPluginRecord[] = deps.pluginManager?.listPlugins() ?? [];
      sendJson(res, 200, { plugins });
      return;
    }

    if (method === "GET" && pathname === "/api/hooks") {
      sendJson(res, 200, { hooks: deps.hookService?.listHooks() ?? [] });
      return;
    }

    if (method === "GET" && pathname === "/api/subagents") {
      sendJson(res, 200, {
        runs: deps.subagentService?.listRuns() ?? [],
        backends: deps.subagentService?.listBackends() ?? [],
        budget: deps.subagentService?.getBudgetSnapshot?.() ?? null
      });
      return;
    }

    if (method === "POST" && pathname === "/api/subagents/cancel-all") {
      const cancelledCount = deps.subagentService?.cancelAll() ?? 0;
      sendJson(res, 200, { cancelledCount });
      return;
    }

    // 参数化路由：/api/approvals/:id/decision、/api/sessions/:id[/action]、
    // /api/plugins/:id/action、/api/subagents/:id/cancel
    const segments = pathname.split("/").filter((s) => s !== "");
    if (segments[0] === "api" && segments.length >= 3) {
      const [, resource, rawId, action] = segments;

      if (method === "POST" && resource === "approvals" && action === "decision" && segments.length === 4) {
        const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
        const approved = body["approved"];
        const rawScope = body["scope"];
        if (typeof approved !== "boolean") {
          throw new HttpError(400, "approved 必须是布尔值");
        }
        if (rawScope !== undefined && rawScope !== "once" && rawScope !== "session") {
          throw new HttpError(400, "scope 仅支持 'once' 或 'session'");
        }
        const scope: ApprovalScope = rawScope === "session" ? "session" : "once";
        const approvalId = rawId!;
        if (!deps.approvalBridge.resolve(approvalId, approved, scope)) {
          throw new HttpError(404, "审批不存在或已过期");
        }
        sendJson(res, 200, { ok: true, approvalId, approved, scope });
        return;
      }

      if (method === "POST" && resource === "questions" && action === "answer" && segments.length === 4) {
        const bridge = requireService(deps.questionBridge, "交互提问桥接");
        const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
        const answers = parseQuestionAnswers(body["answers"]);
        if (answers === undefined) {
          throw new HttpError(400, "answers 必须是 string[][] 或 null");
        }
        const questionId = rawId!;
        if (!bridge.resolve(questionId, answers)) {
          throw new HttpError(404, "提问不存在或已过期");
        }
        sendJson(res, 200, { ok: true, questionId, answered: answers !== null });
        return;
      }

      if (resource === "sessions") {
        const sessionId = assertSessionId(rawId!);
        if (method === "GET" && action === "export" && segments.length === 4) {
          const manager = requireService(deps.sessionManager, "会话导出");
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          const rawFmt = url.searchParams.get("format") ?? "md";
          if (!isExportFormat(rawFmt)) {
            throw new HttpError(400, "format 仅支持 md | json | jsonl");
          }
          const exported = await manager.exportSession({ sessionId, format: rawFmt });
          sendJson(res, 200, {
            sessionId: exported.sessionId,
            format: exported.format,
            content: exported.content
          });
          return;
        }
        if (method === "GET" && action === "messages" && segments.length === 4) {
          const messages = await getSessionMessages(sessionId);
          if (messages === undefined) {
            throw new HttpError(404, `会话 '${sessionId}' 不存在或存储未装配`);
          }
          sendJson(res, 200, { sessionId, messages });
          return;
        }
        if (method === "POST" && action === "switch" && segments.length === 4) {
          assertIdle();
          const manager = deps.sessionManager;
          const result = manager
            ? await manager.switchSession(sessionId)
            : await requireService(
                deps.sessionService.switchSession?.bind(deps.sessionService),
                "会话切换"
              )(sessionId);
          sendJson(res, 200, { sessionId: result.sessionId, messages: result.messages });
          return;
        }
        if (method === "POST" && action === "fork" && segments.length === 4) {
          await handleSessionFork(req, res, sessionId);
          return;
        }
        if (method === "DELETE" && action === undefined && segments.length === 3) {
          if (deps.sessionManager) {
            if (sessionId === currentSessionId() && deps.sessionManager.deleteActiveSession) {
              assertIdle();
              const switched = await deps.sessionManager.deleteActiveSession();
              sendJson(res, 200, {
                deleted: true,
                activeReset: true,
                sessionId: switched.sessionId
              });
              return;
            }
            await deps.sessionManager.deleteSession(sessionId);
            sendJson(res, 200, { deleted: true });
            return;
          }
          const deleter = deps.sessionService.deleteSession?.bind(deps.sessionService);
          const deleted = deleter ? await deleter(sessionId) : false;
          sendJson(res, 200, { deleted });
          return;
        }
      }

      if (resource === "plugins" && segments.length === 4 && method === "POST") {
        const pluginId = rawId!;
        const manager = requireService(deps.pluginManager, "插件管理");
        if (action === "toggle") {
          const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
          const enabled = body["enabled"];
          if (typeof enabled !== "boolean") {
            throw new HttpError(400, "enabled 必须是布尔值");
          }
          try {
            if (enabled) {
              await manager.enablePlugin(pluginId);
            } else {
              await manager.disablePlugin(pluginId);
            }
          } catch (err: unknown) {
            throw new HttpError(400, err instanceof Error ? err.message : "插件开关操作失败");
          }
          sendJson(res, 200, { ok: true, pluginId, enabled });
          return;
        }
        if (action === "reload") {
          try {
            await manager.reloadPlugin(pluginId);
          } catch (err: unknown) {
            throw new HttpError(400, err instanceof Error ? err.message : "插件热重载失败");
          }
          sendJson(res, 200, { ok: true, pluginId });
          return;
        }
      }

      if (method === "POST" && resource === "subagents" && action === "cancel" && segments.length === 4) {
        const cancelled = deps.subagentService?.cancelRun(rawId!) ?? false;
        sendJson(res, 200, { cancelled });
        return;
      }
    }

    throw new HttpError(404, `未知 API 端点: ${method} ${pathname}`);
  };

  const serveStatic = async (res: ServerResponse, pathname: string): Promise<void> => {
    const entry = STATIC_FILES[pathname];
    if (!entry) {
      throw new HttpError(404, "资源不存在");
    }
    // 固定白名单文件名，绝不拼接用户输入路径
    const content = await readFile(join(deps.publicDir, entry.file));
    res.writeHead(200, {
      "Content-Type": entry.contentType,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'"
    });
    res.end(content);
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const check = validateOriginAndHost(req, deps.hostCheck);
      if (!check.ok) {
        throw new HttpError(403, check.reason ?? "来源校验失败");
      }

      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname.startsWith("/api/")) {
        await handleApi(req, res, pathname);
        return;
      }
      await serveStatic(res, pathname);
    } catch (err: unknown) {
      if (res.headersSent) {
        // SSE 等已提交响应头的连接无法再改写状态码，只能销毁
        try {
          res.destroy();
        } catch {
          // 忽略销毁异常
        }
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      // 未知错误统一 500 并脱敏，不泄露内部路径或令牌
      sendJson(res, 500, { error: "服务器内部错误" });
    }
  };
}