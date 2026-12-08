/**
 * LinEDA - P11-3 结构化任务规划与文件变更追踪插件 (task-plan)
 *
 * 1. 提供 TaskPlanServiceKey：维护当前会话的任务拆解步骤、进度状态与预览摘要；
 * 2. 维护本会话文件变更 Diff 汇总记录，供 TUI 右侧边栏等观察者订阅；
 * 3. 注册只读协同工具 `update_plan`（Plan / Build 模式均可使用）与 `/tasks` 命令。
 */

import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  TaskPlanServiceKey,
  ToolRegistryKey,
  type FileChangeDiffRecord,
  type TaskPlanService,
  type TaskPlanSnapshot,
  type TaskStepItem,
  type TaskStepStatus
} from "../contracts/services.ts";

const VALID_STEP_STATUSES = new Set<TaskStepStatus>([
  "pending",
  "in_progress",
  "done",
  "skipped",
  "failed"
]);

function isStepStatus(value: unknown): value is TaskStepStatus {
  return typeof value === "string" && VALID_STEP_STATUSES.has(value as TaskStepStatus);
}

function clonePlan(plan: TaskPlanSnapshot): TaskPlanSnapshot {
  return {
    goal: plan.goal,
    steps: plan.steps.map((s) => ({ ...s })),
    updatedAt: plan.updatedAt
  };
}

function cloneFileChanges(changes: readonly FileChangeDiffRecord[]): FileChangeDiffRecord[] {
  return changes.map((c) => ({ ...c, diffLines: [...c.diffLines] }));
}

export function createTaskPlanPlugin(): PluginDefinition {
  return {
    id: "task-plan",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    optionalRequires: [ToolRegistryKey, CommandRegistryKey],
    provides: [TaskPlanServiceKey],

    activate(ctx) {
      let currentPlan: TaskPlanSnapshot = {
        steps: [],
        updatedAt: new Date().toISOString()
      };
      const fileChangesMap = new Map<string, FileChangeDiffRecord>();
      const createdPathsSet = new Set<string>();
      const restored = ctx.getRestoredState?.<{
        plan?: TaskPlanSnapshot;
        fileChanges?: FileChangeDiffRecord[];
        createdPaths?: string[];
      }>();
      if (restored?.plan) {
        currentPlan = clonePlan(restored.plan);
      }
      for (const ch of restored?.fileChanges ?? []) {
        fileChangesMap.set(ch.path, { ...ch, diffLines: [...ch.diffLines] });
      }
      for (const p of restored?.createdPaths ?? []) {
        createdPathsSet.add(p);
      }
      ctx.onSaveState?.(() => ({
        plan: clonePlan(currentPlan),
        fileChanges: cloneFileChanges([...fileChangesMap.values()]),
        createdPaths: [...createdPathsSet]
      }));
      const planListeners = new Set<(plan: TaskPlanSnapshot) => void>();
      const fileListeners = new Set<(changes: readonly FileChangeDiffRecord[]) => void>();

      const normalizeRel = (p: string): string =>
        p
          .replace(/\\/g, "/")
          .replace(/^\.\//, "")
          .replace(/\/+$/, "");

      const emitPlan = (): void => {
        const snapshot = clonePlan(currentPlan);
        for (const listener of [...planListeners]) {
          try {
            listener(snapshot);
          } catch {
            // 观察者异常不阻断状态传播
          }
        }
        void ctx.emit("task:plan:updated", snapshot).catch(() => {});
      };

      const emitFileChanges = (): void => {
        const list = cloneFileChanges([...fileChangesMap.values()]);
        for (const listener of [...fileListeners]) {
          try {
            listener(list);
          } catch {
            // 观察者异常不阻断状态传播
          }
        }
        void ctx.emit("task:files:updated", list).catch(() => {});
      };

      const emitCreatedPaths = (): void => {
        void ctx.emit<readonly string[]>("task:created-paths:updated", [...createdPathsSet]).catch(() => {});
      };

      const service: TaskPlanService = {
        getPlan(): TaskPlanSnapshot {
          return clonePlan(currentPlan);
        },

        setPlan(goal: string | undefined, steps: readonly TaskStepItem[]): TaskPlanSnapshot {
          currentPlan = {
            goal: goal?.trim() ? goal.trim() : undefined,
            steps: steps.map((s, idx) => ({
              id: s.id.trim() || `step-${idx + 1}`,
              title: s.title.trim(),
              status: s.status,
              preview: s.preview?.trim() ? s.preview.trim() : undefined
            })),
            updatedAt: new Date().toISOString()
          };
          emitPlan();
          return clonePlan(currentPlan);
        },

        clearPlan(): void {
          currentPlan = {
            steps: [],
            updatedAt: new Date().toISOString()
          };
          emitPlan();
        },

        onPlanChange(listener: (plan: TaskPlanSnapshot) => void): Disposer {
          planListeners.add(listener);
          return () => {
            planListeners.delete(listener);
          };
        },

        getFileChanges(): readonly FileChangeDiffRecord[] {
          return cloneFileChanges([...fileChangesMap.values()]);
        },

        recordFileChange(record: Omit<FileChangeDiffRecord, "updatedAt">): FileChangeDiffRecord {
          const normalizedPath = normalizeRel(record.path);
          let createdChanged = false;
          if (record.kind === "create" && normalizedPath !== "" && !createdPathsSet.has(normalizedPath)) {
            createdPathsSet.add(normalizedPath);
            createdChanged = true;
          } else if (record.kind === "delete" && normalizedPath !== "" && createdPathsSet.delete(normalizedPath)) {
            createdChanged = true;
          }
          const entry: FileChangeDiffRecord = {
            ...record,
            path: normalizedPath,
            diffLines: [...record.diffLines],
            updatedAt: new Date().toISOString()
          };
          // 保持最近变更文件靠前/更新位置
          if (fileChangesMap.has(normalizedPath)) {
            fileChangesMap.delete(normalizedPath);
          }
          fileChangesMap.set(normalizedPath, entry);
          emitFileChanges();
          if (createdChanged) {
            emitCreatedPaths();
          }
          return { ...entry, diffLines: [...entry.diffLines] };
        },

        clearFileChanges(): void {
          const hadCreated = createdPathsSet.size > 0;
          createdPathsSet.clear();
          if (hadCreated) {
            emitCreatedPaths();
          }
          if (fileChangesMap.size === 0) {
            return;
          }
          fileChangesMap.clear();
          emitFileChanges();
        },

        getCreatedPaths(): readonly string[] {
          return [...createdPathsSet];
        },

        recordCreatedPath(path: string): void {
          const norm = normalizeRel(path);
          if (norm !== "" && !createdPathsSet.has(norm)) {
            createdPathsSet.add(norm);
            emitCreatedPaths();
          }
        },

        removeCreatedPath(path: string): void {
          const norm = normalizeRel(path);
          if (norm !== "" && createdPathsSet.delete(norm)) {
            emitCreatedPaths();
          }
        },

        onFileChanges(listener: (changes: readonly FileChangeDiffRecord[]) => void): Disposer {
          fileListeners.add(listener);
          return () => {
            fileListeners.delete(listener);
          };
        }
      };

      ctx.provide(TaskPlanServiceKey, service);

      ctx.on("session:switched", () => {
        service.clearPlan();
        service.clearFileChanges();
      });
      ctx.on("session:cleared", () => {
        service.clearPlan();
        service.clearFileChanges();
      });
      ctx.on("session:active-deleted", () => {
        service.clearPlan();
        service.clearFileChanges();
      });

      ctx.onDispose(() => {
        planListeners.clear();
        fileListeners.clear();
        fileChangesMap.clear();
        createdPathsSet.clear();
      });

      const tools = ctx.getOptional(ToolRegistryKey);
      if (tools) {
        ctx.onDispose(
          tools.register({
            name: "update_plan",
            description:
              "更新当前任务拆解步骤、执行进度与预览摘要（Plan 与 Build 模式均可用，用于同步展示到侧边栏）。",
            parameters: {
              type: "object",
              properties: {
                goal: { type: "string", description: "可选，当前总目标摘要" },
                steps: {
                  type: "array",
                  description: "有序任务步骤列表（1-20 项）",
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string", description: "可选步骤 ID" },
                      title: { type: "string", description: "步骤标题（简明祈使句）" },
                      status: {
                        type: "string",
                        enum: ["pending", "in_progress", "done", "skipped", "failed"],
                        description: "步骤当前状态"
                      },
                      preview: { type: "string", description: "可选步骤说明或产物预览" }
                    },
                    required: ["title", "status"],
                    additionalProperties: false
                  }
                }
              },
              required: ["steps"],
              additionalProperties: false
            },

            async execute(args: Record<string, unknown>): Promise<string> {
              for (const key of Object.keys(args)) {
                if (key !== "goal" && key !== "steps") {
                  throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
                }
              }

              const goal = args["goal"];
              if (goal !== undefined && typeof goal !== "string") {
                throw new Error("参数校验失败: goal 必须是字符串");
              }

              const rawSteps = args["steps"];
              if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > 20) {
                throw new Error("参数校验失败: steps 必须是包含 1-20 项的非空数组");
              }

              const normalized: TaskStepItem[] = [];
              for (let i = 0; i < rawSteps.length; i++) {
                const item = rawSteps[i];
                if (typeof item !== "object" || item === null) {
                  throw new Error(`参数校验失败: steps[${i}] 必须是对象`);
                }
                const r = item as Record<string, unknown>;
                for (const key of Object.keys(r)) {
                  if (key !== "id" && key !== "title" && key !== "status" && key !== "preview") {
                    throw new Error(`参数校验失败: steps[${i}] 存在未知字段 '${key}'`);
                  }
                }
                if (typeof r["title"] !== "string" || r["title"].trim() === "") {
                  throw new Error(`参数校验失败: steps[${i}].title 必须是非空字符串`);
                }
                if (!isStepStatus(r["status"])) {
                  throw new Error(`参数校验失败: steps[${i}].status 非法`);
                }
                if (r["id"] !== undefined && typeof r["id"] !== "string") {
                  throw new Error(`参数校验失败: steps[${i}].id 必须是字符串`);
                }
                if (r["preview"] !== undefined && typeof r["preview"] !== "string") {
                  throw new Error(`参数校验失败: steps[${i}].preview 必须是字符串`);
                }
                normalized.push({
                  id: (r["id"] as string | undefined) ?? `step-${i + 1}`,
                  title: r["title"],
                  status: r["status"],
                  preview: r["preview"] as string | undefined
                });
              }

              const updated = service.setPlan(goal, normalized);
              const doneCount = updated.steps.filter((s) => s.status === "done").length;
              const active = updated.steps.find((s) => s.status === "in_progress");
              const activeNote = active ? `，当前进行中: ${active.title}` : "";
              return `已更新任务规划 (${doneCount}/${updated.steps.length} 完成)${activeNote}`;
            }
          })
        );
      }

      const commands = ctx.getOptional(CommandRegistryKey);
      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/tasks",
            aliases: ["/plan-status"],
            description: "查看任务进度与文件变更",
            usage: "/tasks",
            execute(cmdCtx) {
              const plan = service.getPlan();
              const changes = service.getFileChanges();
              if (plan.steps.length === 0 && changes.length === 0) {
                cmdCtx.io.info("当前会话暂无任务规划或文件变更记录。");
                return;
              }
              if (plan.steps.length > 0) {
                cmdCtx.io.info(
                  `任务规划${plan.goal ? ` (${plan.goal})` : ""}: ${plan.steps.filter((s) => s.status === "done").length}/${plan.steps.length} 完成`
                );
                for (const s of plan.steps) {
                  cmdCtx.io.raw(
                    `  [${s.status}] ${s.title}${s.preview ? ` — ${s.preview}` : ""}`
                  );
                }
              }
              if (changes.length > 0) {
                cmdCtx.io.info(`文件变更 (${changes.length} 个文件):`);
                for (const c of changes) {
                  cmdCtx.io.raw(`  ${c.path} (+${c.addedLines} / -${c.removedLines})`);
                }
              }
            }
          })
        );
      }
    }
  };
}
