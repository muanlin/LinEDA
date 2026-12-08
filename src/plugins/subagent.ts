/**
 * LinEDA - P15-1 子代理编排插件 (subagent)
 *
 * 提供 SubagentServiceKey：支持隔离上下文、独立历史分叉、共享预算、
 * 并行限流、父子级联取消与可插拔后端（内置 + P15-2 外部 CLI 后端）。
 */

import { randomUUID } from "node:crypto";
import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  ContextBuilderKey,
  DialogServiceKey,
  ModeServiceKey,
  ModelProviderKey,
  SessionServiceKey,
  SubagentServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type SlashCommandContextData,
  type SubagentBackend,
  type SubagentBackendInfo,
  type SubagentContextMode,
  type SubagentRunRecord,
  type SubagentService,
  type SubagentSpawnRequest
} from "../contracts/services.ts";
import type { ChatMessage, ModelProvider } from "../contracts/model.ts";
import { buildForkSlice } from "../storage/fork-helper.ts";
import { JsonlSessionStore } from "../storage/jsonl-store.ts";
import { ConcurrencyLimiter, SharedBudgetTracker } from "../subagent/budget.ts";
import { runIsolatedSubagentTurn } from "../subagent/runner.ts";

export interface SubagentPluginConfig {
  maxConcurrency: number;
  maxDepth: number;
  defaultMaxSteps: number;
  defaultMaxToolCalls: number;
  defaultTimeoutMs: number;
  maxSharedStepsPerTurn: number;
  maxSharedToolCallsPerTurn: number;
  persistForkedSessions: boolean;
  readOnlyTools: string[];
}

const DEFAULT_READ_ONLY_TOOLS = [
  "calculator",
  "list_files",
  "read_file",
  "glob",
  "grep",
  "update_plan",
  "inspect_plugin_contracts",
  "validate_plugin",
  "session_fork",
  "list_subagents",
  "cancel_subagent"
];

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

function positiveInt(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function nonNegativeInt(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : fallback;
}

function parseSpawnRequest(raw: Record<string, unknown>): SubagentSpawnRequest {
  const task = raw["task"];
  if (typeof task !== "string" || task.trim() === "") {
    throw new Error("spawn_subagent 参数 task 必须是非空字符串");
  }
  const modeRaw = raw["mode"];
  const mode: SubagentContextMode | undefined =
    modeRaw === "isolated" || modeRaw === "fork" ? modeRaw : undefined;

  const allowedTools = Array.isArray(raw["allowedTools"])
    ? raw["allowedTools"].filter((item): item is string => typeof item === "string")
    : undefined;
  const deniedTools = Array.isArray(raw["deniedTools"])
    ? raw["deniedTools"].filter((item): item is string => typeof item === "string")
    : undefined;

  const budgetRaw =
    typeof raw["budget"] === "object" && raw["budget"] !== null
      ? (raw["budget"] as Record<string, unknown>)
      : undefined;

  return {
    task: task.trim(),
    role: typeof raw["role"] === "string" ? raw["role"] : undefined,
    mode,
    forkUpToIndex: typeof raw["forkUpToIndex"] === "number" ? raw["forkUpToIndex"] : undefined,
    backend: typeof raw["backend"] === "string" ? raw["backend"] : undefined,
    systemPrompt: typeof raw["systemPrompt"] === "string" ? raw["systemPrompt"] : undefined,
    allowedTools,
    deniedTools,
    allowNestedSpawn: raw["allowNestedSpawn"] === true,
    budget: budgetRaw
      ? {
          maxSteps: typeof budgetRaw["maxSteps"] === "number" ? budgetRaw["maxSteps"] : undefined,
          maxToolCalls:
            typeof budgetRaw["maxToolCalls"] === "number" ? budgetRaw["maxToolCalls"] : undefined,
          timeoutMs: typeof budgetRaw["timeoutMs"] === "number" ? budgetRaw["timeoutMs"] : undefined
        }
      : undefined,
    parentRunId: typeof raw["parentRunId"] === "string" ? raw["parentRunId"] : undefined,
    sessionId: typeof raw["sessionId"] === "string" ? raw["sessionId"] : undefined,
    cwd: typeof raw["cwd"] === "string" ? raw["cwd"] : undefined
  };
}

export function createSubagentPlugin(): PluginDefinition<SubagentPluginConfig> {
  return {
    id: "subagent",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [
      ModelProviderKey,
      ToolRegistryKey,
      ToolExecutorKey,
      SessionServiceKey,
      ContextBuilderKey
    ],
    optionalRequires: [ModeServiceKey, CommandRegistryKey, DialogServiceKey],
    provides: [SubagentServiceKey],

    validateConfig(raw: unknown): SubagentPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const readOnlyTools =
        Array.isArray(r["readOnlyTools"]) && r["readOnlyTools"].every((t) => typeof t === "string")
          ? [...(r["readOnlyTools"] as string[])]
          : [...DEFAULT_READ_ONLY_TOOLS];
      return {
        maxConcurrency: positiveInt(r["maxConcurrency"], 3),
        maxDepth: nonNegativeInt(r["maxDepth"], 2),
        defaultMaxSteps: positiveInt(r["defaultMaxSteps"], 6),
        defaultMaxToolCalls: positiveInt(r["defaultMaxToolCalls"], 12),
        defaultTimeoutMs: positiveInt(r["defaultTimeoutMs"], 60_000),
        maxSharedStepsPerTurn: positiveInt(r["maxSharedStepsPerTurn"], 24),
        maxSharedToolCallsPerTurn: positiveInt(r["maxSharedToolCallsPerTurn"], 48),
        persistForkedSessions: r["persistForkedSessions"] !== false,
        readOnlyTools
      };
    },

    activate(ctx, config) {
      let model: ModelProvider = ctx.get(ModelProviderKey);
      const registry = ctx.get(ToolRegistryKey);
      const executor = ctx.get(ToolExecutorKey);
      const session = ctx.get(SessionServiceKey);
      const contextBuilder = ctx.get(ContextBuilderKey);
      const modeService = ctx.getOptional(ModeServiceKey);
      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);

      const readOnlySet = new Set(config.readOnlyTools);
      const limiter = new ConcurrencyLimiter(config.maxConcurrency);
      const backends = new Map<string, SubagentBackend>();
      const runs = new Map<string, SubagentRunRecord>();
      const activeControllers = new Map<string, AbortController>();
      const childRunIds = new Map<string, Set<string>>();

      const createBudgetTracker = (): SharedBudgetTracker =>
        new SharedBudgetTracker({
          maxTotalSteps: config.maxSharedStepsPerTurn,
          maxTotalToolCalls: config.maxSharedToolCallsPerTurn,
          maxDepth: config.maxDepth,
          defaultTimeoutMs: config.defaultTimeoutMs
        });

      let currentTurnBudget = createBudgetTracker();

      ctx.on<{ provider?: ModelProvider }>("model:switched", (ev) => {
        if (ev.provider) {
          model = ev.provider;
        }
      });

      ctx.on("agent:turn:start", () => {
        currentTurnBudget = createBudgetTracker();
      });

      const cancelAllActive = (): number => {
        let count = 0;
        for (const controller of activeControllers.values()) {
          if (!controller.signal.aborted) {
            controller.abort();
            count += 1;
          }
        }
        return count;
      };

      ctx.on("agent:turn:end", () => {
        cancelAllActive();
      });
      ctx.on("session:active-deleted", () => {
        cancelAllActive();
      });

      const registerBackend = (backend: SubagentBackend): Disposer => {
        const id = backend.info.id;
        if (backends.has(id)) {
          throw new Error(`子代理后端 '${id}' 已注册，禁止重复注册`);
        }
        backends.set(id, backend);
        void ctx.emit("subagent:backend:registered", {
          id,
          readOnly: backend.info.readOnly
        });
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          if (backends.get(id) === backend) {
            backends.delete(id);
            void ctx.emit("subagent:backend:unregistered", { id });
          }
        };
      };

      const builtinBackend: SubagentBackend = {
        info: {
          id: "builtin",
          displayName: "LinEDA 内置子代理",
          kind: "builtin",
          readOnly: false,
          description: "使用当前模型与隔离/分叉上下文执行子任务"
        },
        async execute(request, context) {
          const mode: SubagentContextMode = request.mode ?? "isolated";
          let initialMessages: ChatMessage[];
          if (mode === "fork") {
            const slice = buildForkSlice(session.getHistory(), request.forkUpToIndex);
            initialMessages = [...slice.messages];
            if (request.systemPrompt && request.systemPrompt.trim() !== "") {
              initialMessages.unshift({ role: "system", content: request.systemPrompt.trim() });
            }
          } else {
            initialMessages = [];
            if (request.systemPrompt && request.systemPrompt.trim() !== "") {
              initialMessages.push({ role: "system", content: request.systemPrompt.trim() });
            }
          }
          initialMessages.push({ role: "user", content: request.task });

          let persistStore: JsonlSessionStore | undefined;
          const storageDir = session.getStorageDir?.();
          if (mode === "fork" && config.persistForkedSessions && storageDir) {
            persistStore = new JsonlSessionStore(storageDir, context.sessionId);
          }

          const localMaxSteps = positiveInt(request.budget?.maxSteps, config.defaultMaxSteps);
          const localMaxToolCalls = positiveInt(
            request.budget?.maxToolCalls,
            config.defaultMaxToolCalls
          );
          const isPlanMode = modeService?.getMode() === "plan";

          return await runIsolatedSubagentTurn({
            model,
            registry,
            executor,
            contextBuilder,
            initialMessages,
            request,
            effectiveBudget: {
              maxSteps: localMaxSteps,
              maxToolCalls: localMaxToolCalls
            },
            sharedBudget: currentTurnBudget,
            restrictToReadOnlyTools: isPlanMode ? readOnlySet : undefined,
            signal: context.signal,
            persistStore,
            onProgress: context.onProgress
          });
        }
      };

      ctx.onDispose(registerBackend(builtinBackend));

      const cancelRunTree = (runId: string): boolean => {
        let abortedAny = false;
        const controller = activeControllers.get(runId);
        if (controller && !controller.signal.aborted) {
          controller.abort();
          abortedAny = true;
        }
        const children = childRunIds.get(runId);
        if (children) {
          for (const childId of children) {
            if (cancelRunTree(childId)) {
              abortedAny = true;
            }
          }
        }
        return abortedAny;
      };

      const spawn = async (
        request: SubagentSpawnRequest,
        signal?: AbortSignal
      ): Promise<SubagentRunRecord> => {
        const backendId = request.backend?.trim() || "builtin";
        const backend = backends.get(backendId);
        if (!backend) {
          throw new Error(`未找到子代理后端 '${backendId}'`);
        }

        const parentRun = request.parentRunId ? runs.get(request.parentRunId) : undefined;
        const depth = parentRun ? parentRun.depth + 1 : 1;
        currentTurnBudget.assertDepthAllowed(depth);

        const runId = `sub-${randomUUID().slice(0, 8)}`;
        const mode: SubagentContextMode = request.mode ?? "isolated";
        const role = request.role?.trim() || backendId;
        const childSessionId =
          request.sessionId && SESSION_ID_PATTERN.test(request.sessionId)
            ? request.sessionId
            : runId;

        // 限制历史运行记录上限，优先淘汰最早已结束的记录以防长驻会话内存增长
        if (runs.size >= 200) {
          for (const [oldId, oldRec] of runs.entries()) {
            if (oldRec.status !== "running" && oldRec.status !== "queued") {
              runs.delete(oldId);
              childRunIds.delete(oldId);
              if (runs.size < 200) break;
            }
          }
        }

        const record: SubagentRunRecord = {
          runId,
          parentRunId: request.parentRunId,
          backend: backendId,
          role,
          mode,
          depth,
          sessionId: childSessionId,
          task: request.task,
          status: "queued",
          startedAt: new Date().toISOString(),
          steps: 0,
          toolCallsExecuted: 0
        };
        runs.set(runId, record);

        if (request.parentRunId) {
          let set = childRunIds.get(request.parentRunId);
          if (!set) {
            set = new Set<string>();
            childRunIds.set(request.parentRunId, set);
          }
          set.add(runId);
        }

        const runController = new AbortController();
        activeControllers.set(runId, runController);

        const timeoutMs = positiveInt(request.budget?.timeoutMs, config.defaultTimeoutMs);
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signals = [ctx.signal, runController.signal, timeoutSignal];
        if (signal) {
          signals.push(signal);
        }
        const combinedSignal = AbortSignal.any(signals);

        let release: (() => void) | undefined;
        try {
          await ctx.emit("subagent:spawned", { runId, role, backend: backendId, mode, depth });
          release = await limiter.acquire(combinedSignal);

          record.status = "running";
          const outcome = await backend.execute(request, {
            runId,
            sessionId: childSessionId,
            depth,
            signal: combinedSignal,
            onProgress: (message, metrics) => {
              record.lastProgress = message;
              if (typeof metrics?.steps === "number") {
                record.steps = metrics.steps;
              }
              if (typeof metrics?.toolCallsExecuted === "number") {
                record.toolCallsExecuted = metrics.toolCallsExecuted;
              }
              void ctx.emit("subagent:progress", {
                runId,
                role,
                backend: backendId,
                message,
                steps: record.steps,
                toolCallsExecuted: record.toolCallsExecuted,
                budget: service.getBudgetSnapshot?.()
              });
            }
          });

          record.status = outcome.status;
          record.reply = outcome.reply;
          record.steps = outcome.steps;
          record.toolCallsExecuted = outcome.toolCallsExecuted;
          record.usage = outcome.usage;
          record.error = outcome.error;
          record.finishedAt = new Date().toISOString();

          const eventName =
            outcome.status === "cancelled"
              ? "subagent:cancelled"
              : outcome.status === "failed"
                ? "subagent:failed"
                : "subagent:completed";
          await ctx.emit(eventName, {
            runId,
            role,
            status: outcome.status,
            steps: outcome.steps,
            toolCallsExecuted: outcome.toolCallsExecuted
          });

          return { ...record };
        } catch (err: unknown) {
          const cancelled = combinedSignal.aborted;
          const msg = err instanceof Error ? err.message : String(err);
          record.status = cancelled ? "cancelled" : "failed";
          record.error = cancelled ? "子代理执行已取消" : msg;
          record.finishedAt = new Date().toISOString();
          await ctx.emit(cancelled ? "subagent:cancelled" : "subagent:failed", {
            runId,
            role,
            status: record.status,
            error: record.error
          });
          return { ...record };
        } finally {
          release?.();
          activeControllers.delete(runId);
        }
      };

      const service: SubagentService = {
        spawn,
        async spawnParallel(requests, signal) {
          return await Promise.all(requests.map((req) => spawn(req, signal)));
        },
        listRuns() {
          return Array.from(runs.values()).map((r) => ({ ...r }));
        },
        getRun(runId) {
          const found = runs.get(runId);
          return found ? { ...found } : undefined;
        },
        cancelRun: cancelRunTree,
        cancelAll: cancelAllActive,
        getBudgetSnapshot() {
          const snap = currentTurnBudget.getSnapshot();
          let activeRuns = 0;
          let queuedRuns = 0;
          for (const r of runs.values()) {
            if (r.status === "running") activeRuns += 1;
            else if (r.status === "queued") queuedRuns += 1;
          }
          return {
            ...snap,
            maxDepth: currentTurnBudget.maxDepth,
            activeRuns,
            queuedRuns,
            totalRuns: runs.size
          };
        },
        registerBackend,
        listBackends() {
          return Array.from(backends.values()).map((b): SubagentBackendInfo => ({ ...b.info }));
        }
      };

      ctx.provide(SubagentServiceKey, service);

      ctx.onDispose(() => {
        cancelAllActive();
      });

      ctx.onDispose(
        registry.register({
          name: "spawn_subagent",
          description:
            "派生一个隔离上下文或分叉历史的子代理执行独立子任务，等待其返回结构化结果。",
          parameters: {
            type: "object",
            properties: {
              task: { type: "string", description: "子代理要执行的明确任务指令" },
              role: { type: "string", description: "可选角色标识，如 code-reviewer" },
              mode: {
                type: "string",
                enum: ["isolated", "fork"],
                description: "上下文模式：isolated 或 fork"
              },
              forkUpToIndex: { type: "number", description: "fork 模式截断索引（0-based）" },
              backend: { type: "string", description: "后端 ID，默认 builtin" },
              systemPrompt: { type: "string", description: "可选系统提示词" },
              allowedTools: { type: "array", items: { type: "string" }, description: "允许工具白名单" },
              deniedTools: { type: "array", items: { type: "string" }, description: "禁止工具黑名单" },
              cwd: { type: "string", description: "可选相对工作目录" }
            },
            required: ["task"],
            additionalProperties: true
          },
          async execute(args, signal) {
            const req = parseSpawnRequest(args);
            const res = await service.spawn(req, signal);
            return JSON.stringify(res, null, 2);
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "run_subagents_parallel",
          description: "并发调度多个子代理执行独立子任务（受 maxConcurrency 与共享预算控制）。",
          parameters: {
            type: "object",
            properties: {
              tasks: {
                type: "array",
                description: "子代理任务列表（最多 5 个）",
                items: { type: "object", properties: {}, required: [] }
              }
            },
            required: ["tasks"],
            additionalProperties: false
          },
          async execute(args, signal) {
            const rawTasks = args["tasks"];
            if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
              throw new Error("run_subagents_parallel 参数 tasks 必须是非空数组");
            }
            if (rawTasks.length > 5) {
              throw new Error("run_subagents_parallel 单次最多支持并发 5 个子任务");
            }
            const parsed = rawTasks.map((item) => {
              if (typeof item !== "object" || item === null) {
                throw new Error("tasks 中的每一项必须是对象");
              }
              return parseSpawnRequest(item as Record<string, unknown>);
            });
            const results = await service.spawnParallel(parsed, signal);
            return JSON.stringify(results, null, 2);
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "list_subagents",
          description: "列出当前已记录的子代理运行状态、步数、工具调用数与可用后端。",
          parameters: {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false
          },
          async execute() {
            return JSON.stringify(
              {
                runs: service.listRuns(),
                backends: service.listBackends(),
                budget: service.getBudgetSnapshot?.()
              },
              null,
              2
            );
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "cancel_subagent",
          description: "按 runId 取消运行中的子代理，或设置 all=true 取消全部活跃子代理。",
          parameters: {
            type: "object",
            properties: {
              runId: { type: "string", description: "要取消的子代理 runId" },
              all: { type: "boolean", description: "是否取消全部活跃子代理" }
            },
            required: [],
            additionalProperties: false
          },
          async execute(args) {
            if (args["all"] === true) {
              const count = service.cancelAll();
              return `已请求取消 ${count} 个活跃子代理。`;
            }
            const runId = args["runId"];
            if (typeof runId !== "string" || runId.trim() === "") {
              throw new Error("cancel_subagent 需要提供 runId 或设置 all=true");
            }
            const ok = service.cancelRun(runId.trim());
            return ok
              ? `已请求取消子代理 '${runId.trim()}'。`
              : `未找到活跃的子代理 '${runId.trim()}'。`;
          }
        })
      );

      if (commands) {
        const handleAgentsCommand = async (cmdCtx: SlashCommandContextData): Promise<void> => {
          const { args: parts, io } = cmdCtx;
          const sub = parts[0]?.toLowerCase();

          if (sub === "backends") {
            const list = service.listBackends();
            for (const b of list) {
              io.info(`[${b.kind}] ${b.id} (${b.displayName}) - ${b.description}`);
            }
            return;
          }

          if (sub === "cancel") {
            const target = parts[1];
            if (!target || target === "all") {
              const count = service.cancelAll();
              io.info(`已取消 ${count} 个活跃子代理`);
              return;
            }
            const ok = service.cancelRun(target);
            io.info(ok ? `已取消子代理 ${target}` : `未找到活跃子代理 ${target}`);
            return;
          }

          const allRuns = service.listRuns();
          if (allRuns.length === 0) {
            io.info("当前暂无子代理运行记录。");
            return;
          }

          if (dialog) {
            const buildAgentsModalSpec = (statusMessage?: string) => {
              const latestRuns = service.listRuns();
              const budget = service.getBudgetSnapshot?.();
              const subtitle = budget
                ? `活跃 ${budget.activeRuns} · 排队 ${budget.queuedRuns} · 共享步数 ${budget.usedSteps}/${budget.maxTotalSteps} · 工具 ${budget.usedToolCalls}/${budget.maxTotalToolCalls}`
                : `共 ${latestRuns.length} 条记录`;

              return {
                title: "子代理实时观测 (/agents)",
                subtitle,
                searchable: true,
                statusMessage,
                items: latestRuns.map((r) => ({
                  id: r.runId,
                  label: `${r.role} (${r.backend})`,
                  badge: r.status,
                  description: `d=${r.depth} steps=${r.steps} tools=${r.toolCallsExecuted}${r.lastProgress ? ` · ${r.lastProgress.slice(0, 36)}` : ""} · ${r.task.slice(0, 42)}`
                })),
                actions: [
                  { key: "c", label: "取消任务" },
                  { key: "x", label: "全部取消" }
                ],
                footerHint: "↑/↓ 选择 · Enter 查看详情 · c 取消 · x 全部取消 · Esc 关闭",
                onAction(actionKey: string, item: { id: string }) {
                  if (actionKey === "x") {
                    const count = service.cancelAll();
                    refreshModal(`已请求取消 ${count} 个活跃子代理`);
                    return;
                  }
                  if (actionKey === "c") {
                    const ok = service.cancelRun(item.id);
                    refreshModal(
                      ok ? `已取消子代理 ${item.id}` : `子代理 ${item.id} 当前不在运行状态`
                    );
                  }
                },
                onSelect(option: { id: string }) {
                  const rec = service.getRun(option.id);
                  if (!rec) return;
                  const push = dialog.pushModal ?? dialog.openModal;
                  push({
                    title: `子代理详情: ${rec.role}`,
                    subtitle: `${rec.runId} · ${rec.status} · ${rec.backend}`,
                    lines: [
                      `Run ID: ${rec.runId}`,
                      ...(rec.parentRunId ? [`Parent Run: ${rec.parentRunId}`] : []),
                      `状态: ${rec.status} (depth=${rec.depth}, mode=${rec.mode})`,
                      `统计: steps=${rec.steps}, tools=${rec.toolCallsExecuted}`,
                      ...(rec.lastProgress ? [`最新进度: ${rec.lastProgress}`] : []),
                      `任务: ${rec.task}`,
                      "",
                      ...(rec.reply ?? rec.error ?? "(暂无输出)").split(/\r?\n/)
                    ]
                  });
                }
              };
            };
            const refreshModal = (statusMessage?: string): void => {
              const spec = buildAgentsModalSpec(statusMessage);
              if (dialog.isModalOpen()) {
                dialog.updateModal(spec);
              } else {
                dialog.openModal(spec);
              }
            };
            dialog.openModal(buildAgentsModalSpec());
            return;
          }

          for (const r of allRuns) {
            io.info(
              `${r.runId} | ${r.status} | ${r.role} (${r.backend}) | steps=${r.steps} | ${r.task.slice(0, 60)}`
            );
          }
        };

        ctx.onDispose(
          commands.register({
            name: "/agents",
            aliases: ["/subagents"],
            description: "管理与查看子代理",
            usage: "/agents [子命令]",
            execute: handleAgentsCommand
          })
        );
      }
    }
  };
}
