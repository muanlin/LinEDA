/**
 * LinEDA Official Plugin (cli-tui)
 *
 * 官方第一个可交互命令行窗口插件：
 * - TTY 下自动进入 Alternate Screen Buffer，接管独立全屏视口与 Raw Mode 键盘输入
 * - 顶部状态栏 + 中部可滚动对话/工具卡片区 + 底部固定输入栏与状态栏
 * - 退出时自动恢复原 PowerShell 终端现场与光标状态
 */

import { createInterface, type Interface } from "node:readline/promises";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import type { ContentPart, ModelProvider, ModelUsage } from "../../contracts/model.ts";
import type { ToolArtifact } from "../../contracts/tool.ts";
import { formatAttachmentSummary } from "../../context/attachments.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../contracts/plugin.ts";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  CompactionServiceKey,
  DialogServiceKey,
  ModeServiceKey,
  ModelProviderKey,
  ModelSwitcherKey,
  PermissionServiceKey,
  SessionServiceKey,
  SubagentServiceKey,
  TaskPlanServiceKey,
  ToolRegistryKey,
  type ApprovalUiEvent,
  type DialogOption,
  type DialogService,
  type PermissionPolicyMode,
  type QuestionUiEvent,
  type RuntimeMode
} from "../../contracts/services.ts";
import { DialogSelectorController } from "../../ui/dialog-controller.ts";
import {
  getVisibleTools,
  handleSlashCommandAsync,
  openFileDiffDetailModal,
  openFileDiffListModal,
  openShortcutsModal,
  registerBuiltinSlashCommands
} from "./commands.ts";
import { TuiAutocompleteController } from "./autocomplete.ts";
import { listSafeWorkspaceFiles } from "../../context/project-memory.ts";
import { RawTuiInput, type SgrMouseEvent } from "./input.ts";
import {
  PERMISSION_MENU_OPTIONS,
  TuiRenderer,
  type TuiOutput
} from "./renderer.ts";

export interface CliTuiPluginOptions {
  onExit?: (() => Promise<void>) | undefined;
  input?: NodeJS.ReadStream | undefined;
  output?: TuiOutput | undefined;
  useColor?: boolean | undefined;
}

export function createCliTuiPlugin(options: CliTuiPluginOptions = {}): PluginDefinition {
  const tuiIn = options.input ?? defaultInput;
  let rl: Interface | undefined;
  let rawInput: RawTuiInput | undefined;
  let activeAutocomplete: TuiAutocompleteController | undefined;
  let resizeHandler: (() => void) | undefined;
  let running = false;
  let activeTurnController: AbortController | undefined;

  const tuiOut: TuiOutput = options.output ?? {
    get isTTY() {
      return Boolean(defaultOutput.isTTY);
    },
    get columns() {
      return defaultOutput.columns ?? 80;
    },
    get rows() {
      return defaultOutput.rows ?? 24;
    },
    write(text: string) {
      defaultOutput.write(text);
    }
  };

  return {
    id: "cli-tui",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [AgentRunnerKey, ModelProviderKey, ToolRegistryKey, SessionServiceKey],
    optionalRequires: [
      CommandRegistryKey,
      CompactionServiceKey,
      ModeServiceKey,
      ModelSwitcherKey,
      PermissionServiceKey,
      SubagentServiceKey,
      TaskPlanServiceKey,
      DialogServiceKey
    ],

    activate(ctx) {
      const runner = ctx.get(AgentRunnerKey);
      let model: ModelProvider = ctx.get(ModelProviderKey);
      const tools = ctx.get(ToolRegistryKey);
      const session = ctx.get(SessionServiceKey);
      const commands = ctx.getOptional(CommandRegistryKey);
      const compactionService = ctx.getOptional(CompactionServiceKey);
      const modeService = ctx.getOptional(ModeServiceKey);
      const modelSwitcher = ctx.getOptional(ModelSwitcherKey);
      const permissionService = ctx.getOptional(PermissionServiceKey);
      const taskPlanService = ctx.getOptional(TaskPlanServiceKey);
      const subagentService = ctx.getOptional(SubagentServiceKey);
      const externalDialog = ctx.getOptional(DialogServiceKey);
      const ownDialog = externalDialog ? undefined : new DialogSelectorController();
      const dialogService: DialogService = externalDialog ?? ownDialog!;
      const renderer = new TuiRenderer(tuiOut, options.useColor);
      const initialMaxCtx = compactionService?.evaluatePressure(session.getHistory()).maxContextTokens;
      if (initialMaxCtx && initialMaxCtx > 0) {
        renderer.onContextTokensUpdate(0, initialMaxCtx);
      }

      const syncDialogViewport = (): void => {
        dialogService.setViewportLimits?.({
          maxBodyRows: Math.max(4, (tuiOut.rows ?? 24) - 12),
          maxScroll: renderer.getModalMaxScroll()
        });
      };

      if (dialogService.onRenderChange) {
        let printingNonTtyModal = false;
        ctx.onDispose(
          dialogService.onRenderChange((state) => {
            if (!tuiOut.isTTY) {
              if (!state || printingNonTtyModal) {
                return;
              }
              printingNonTtyModal = true;
              try {
                renderer.renderInfoRaw("");
                renderer.renderInfoRaw(
                  state.subtitle ? `${state.title} · ${state.subtitle}` : state.title
                );
                if (state.lines && state.lines.length > 0) {
                  for (const line of state.lines) {
                    renderer.renderInfoRaw(`  ${line}`);
                  }
                } else if (state.items && state.items.length > 0) {
                  for (const item of state.items) {
                    const desc = item.description ? ` — ${item.description}` : "";
                    const badge = item.badge ? ` [${item.badge}]` : "";
                    renderer.renderInfoRaw(`  ${item.label}${badge}${desc}`);
                  }
                }
                renderer.renderInfoRaw("");
                dialogService.closeModal();
              } finally {
                printingNonTtyModal = false;
              }
              return;
            }
            renderer.setModalState(state);
            if (state?.lines && state.lines.length > 0) {
              dialogService.setViewportLimits?.({ maxScroll: renderer.getModalMaxScroll() });
            }
          })
        );
      }
      if (ownDialog) {
        ctx.onDispose(() => {
          ownDialog.dispose();
        });
      }
      let pendingMode: RuntimeMode | undefined;
      let activeTurnPromise: Promise<void> | undefined;
      let suppressTurnEndUi = false;
      const sessionAlwaysAllowed = new Set<string>();
      const sessionTokenTotals = new Map<string, number>();
      const stagedAttachments: ContentPart[] = [];
      const attachmentQueue = {
        list: (): readonly ContentPart[] => stagedAttachments,
        add: (part: ContentPart): void => {
          stagedAttachments.push(part);
        },
        clear: (): void => {
          stagedAttachments.length = 0;
        }
      };

      const activeSid = (): string => session.getSessionId?.() ?? "default";

      ctx.on<{ callId: string; toolName: string; artifacts: readonly ToolArtifact[] }>(
        "agent:artifact:created",
        (ev) => {
          for (const art of ev.artifacts) {
            const loc = art.path ? ` (${art.path})` : "";
            renderer.renderInfo(`✦ 产物已生成 [${ev.toolName}]: ${art.title}${loc}`);
          }
        }
      );

      ctx.on<{ provider?: ModelProvider; name?: string }>("model:switched", (ev) => {
        if (ev.provider) {
          model = ev.provider;
        }
        renderer.setModelName(ev.name ?? model.name, model.thinkingLevel);
      });

      const refreshVisibleTools = (): void => {
        renderer.setToolNames(getVisibleTools(tools).map((t) => t.name));
      };
      ctx.on("plugins:changed", refreshVisibleTools);
      ctx.on("runtime:plugin:activated", refreshVisibleTools);
      ctx.on("runtime:plugin:unmounted", refreshVisibleTools);
      ctx.on("runtime:plugin:dormant", refreshVisibleTools);

      if (commands) {
        const builtinDisposers = registerBuiltinSlashCommands(commands, () => ({
          renderer,
          model,
          tools,
          session,
          commands,
          dialog: tuiOut.isTTY ? dialogService : undefined,
          taskPlan: taskPlanService,
          attachments: attachmentQueue,
          mode: modeService?.getMode(),
          cwd: process.cwd()
        }));
        for (const disposeCmd of builtinDisposers) {
          ctx.onDispose(disposeCmd);
        }
      }

      if (modeService) {
        ctx.onDispose(
          modeService.onChange((nextMode) => {
            if (pendingMode === undefined) {
              renderer.setMode(nextMode);
            }
          })
        );
      }

      if (permissionService) {
        renderer.setPermissionMode(permissionService.getPermissionMode());
        ctx.onDispose(
          permissionService.onChange((nextPerm) => {
            renderer.setPermissionMode(nextPerm);
          })
        );
      }

      if (taskPlanService) {
        renderer.setTaskPlanData(taskPlanService.getPlan(), taskPlanService.getFileChanges());
        ctx.onDispose(
          taskPlanService.onPlanChange((nextPlan) => {
            renderer.setTaskPlanData(nextPlan, taskPlanService.getFileChanges());
          })
        );
        ctx.onDispose(
          taskPlanService.onFileChanges((nextChanges) => {
            renderer.setTaskPlanData(taskPlanService.getPlan(), nextChanges);
          })
        );
      }

      if (subagentService) {
        const syncSubagentSidebar = (): void => {
          const runs = subagentService.listRuns();
          if (runs.length === 0) {
            renderer.setSubagentSummary(undefined);
            return;
          }
          const budget = subagentService.getBudgetSnapshot?.();
          const activeCount = runs.filter((r) => r.status === "running").length;
          const queuedCount = runs.filter((r) => r.status === "queued").length;
          renderer.setSubagentSummary({
            activeCount,
            queuedCount,
            totalCount: runs.length,
            budgetText: budget
              ? `steps ${budget.usedSteps}/${budget.maxTotalSteps} · tools ${budget.usedToolCalls}/${budget.maxTotalToolCalls}`
              : undefined,
            recentRuns: runs
              .slice(-2)
              .reverse()
              .map((r) => ({
                runId: r.runId,
                role: r.role,
                status: r.status,
                progress: r.lastProgress
              }))
          });
        };
        syncSubagentSidebar();
        for (const evName of [
          "subagent:spawned",
          "subagent:progress",
          "subagent:completed",
          "subagent:failed",
          "subagent:cancelled"
        ] as const) {
          ctx.onDispose(ctx.on(evName, syncSubagentSidebar));
        }
      }

      let activePromptDock:
        | {
            handleKey(
              str: string | undefined,
              key: { name?: string | undefined; ctrl?: boolean | undefined; shift?: boolean | undefined }
            ): void;
            handleClick(index: number): void;
            dismiss(): void;
          }
        | undefined;

      ctx.on<ApprovalUiEvent>("ui:approval:request", (ev) => {
        if (!tuiOut.isTTY) {
          ev.respond(false);
          return;
        }
        if (!ev.request.requireExplicitConfirm && sessionAlwaysAllowed.has(ev.request.toolName)) {
          ev.respond(true);
          return;
        }
        return new Promise<void>((resolveDock) => {
          let done = false;
          const finish = (approved: boolean): void => {
            if (done) {
              return;
            }
            done = true;
            ev.signal?.removeEventListener("abort", onAbort);
            activePromptDock = undefined;
            renderer.setPromptDockState(undefined);
            ev.respond(approved);
            resolveDock();
          };
          const onAbort = (): void => {
            finish(false);
          };
          ev.signal?.addEventListener("abort", onAbort, { once: true });

          const detailLines = [
            `目标: ${ev.request.targetScope}  (${ev.request.summary})`,
            ...(ev.request.diffLines ?? [])
          ];
          const header =
            ev.request.kind === "escalation"
              ? "⚠ 提权授权审批 (Escalation)"
              : ev.request.kind === "delete"
                ? "⚠ 删除确认审批 (Delete)"
                : `Permission · ${ev.request.toolName}`;
          const prompt =
            ev.request.kind === "escalation"
              ? "检测到提权请求，是否授权继续？"
              : ev.request.kind === "delete"
                ? `确认删除 ${ev.request.targetScope}？`
                : `是否允许执行 ${ev.request.toolName}？`;

          const options = [{ id: "allow", label: "允许执行", description: "仅本次放行该操作" }];
          if (!ev.request.requireExplicitConfirm) {
            options.push({
              id: "allow_session",
              label: "本次会话始终允许",
              description: `本会话内自动放行 ${ev.request.toolName}`
            });
          }
          options.push({ id: "deny", label: "拒绝执行", description: "拦截本次工具调用" });

          let selectedIndex = 0;
          const syncDock = (): void => {
            renderer.setPromptDockState({
              kind: "approval",
              header,
              prompt,
              detailLines,
              options,
              selectedIndex,
              footerHint: "↑↓ select  1-3 quick  enter submit  esc dismiss"
            });
          };
          const confirmIdx = (idx: number): void => {
            const opt = options[idx];
            if (!opt) {
              return;
            }
            if (opt.id === "allow_session") {
              sessionAlwaysAllowed.add(ev.request.toolName);
              finish(true);
              return;
            }
            finish(opt.id === "allow");
          };

          activePromptDock = {
            handleClick(index: number) {
              if (index >= 0 && index < options.length) {
                selectedIndex = index;
                confirmIdx(index);
              }
            },
            dismiss() {
              finish(false);
            },
            handleKey(str, key) {
              if (key.name === "up") {
                selectedIndex = (selectedIndex - 1 + options.length) % options.length;
                syncDock();
                return;
              }
              if (key.name === "down") {
                selectedIndex = (selectedIndex + 1) % options.length;
                syncDock();
                return;
              }
              if (key.name === "return" || key.name === "enter") {
                confirmIdx(selectedIndex);
                return;
              }
              if (key.name === "escape") {
                finish(false);
                return;
              }
              if (str && /^[1-9]$/.test(str)) {
                const numIdx = Number(str) - 1;
                if (numIdx >= 0 && numIdx < options.length) {
                  selectedIndex = numIdx;
                  confirmIdx(numIdx);
                }
              }
            }
          };

          syncDock();
        });
      });

      ctx.on<QuestionUiEvent>("ui:question:request", (ev) => {
        if (!tuiOut.isTTY || ev.request.questions.length === 0) {
          ev.respond(null);
          return;
        }
        return new Promise<void>((resolveDock) => {
          let done = false;
          const finish = (answers: string[][] | null): void => {
            if (done) {
              return;
            }
            done = true;
            ev.signal?.removeEventListener("abort", onAbort);
            activePromptDock = undefined;
            renderer.setPromptDockState(undefined);
            ev.respond(answers);
            resolveDock();
          };
          const onAbort = (): void => {
            finish(null);
          };
          ev.signal?.addEventListener("abort", onAbort, { once: true });

          const questions = ev.request.questions;
          interface QuestionDraft {
            selectedIndex: number;
            checkedIndices: Set<number>;
            isEditingCustom: boolean;
            customText: string;
            customCursor: number;
            answer?: string[] | undefined;
          }
          const drafts: QuestionDraft[] = questions.map(() => ({
            selectedIndex: 0,
            checkedIndices: new Set<number>(),
            isEditingCustom: false,
            customText: "",
            customCursor: 0
          }));
          let qIdx = 0;

          const buildOptions = () => {
            const q = questions[qIdx]!;
            const draft = drafts[qIdx]!;
            const opts = q.options.map((o, idx) => ({
              id: `opt-${idx}`,
              label: o.label,
              description: o.description,
              checked: draft.checkedIndices.has(idx),
              isCustom: false
            }));
            if (q.allowCustom !== false) {
              opts.push({
                id: "__custom__",
                label: "Type your own answer",
                description: undefined,
                checked: false,
                isCustom: true
              });
            }
            return opts;
          };

          const syncDock = (): void => {
            const q = questions[qIdx]!;
            const draft = drafts[qIdx]!;
            const opts = buildOptions();
            const tabs =
              questions.length > 1
                ? "  " +
                  questions
                    .map((item, idx) => {
                      const title = item.header || `Q${idx + 1}`;
                      const doneMark = drafts[idx]!.answer ? "✓" : "";
                      return idx === qIdx
                        ? `[${idx + 1}. ${title}${doneMark}]`
                        : `${idx + 1}. ${title}${doneMark}`;
                    })
                    .join(" · ")
                : "";
            const headerLabel = `Questions${tabs}`;
            const navHint = questions.length > 1 ? "←→/tab switch  " : "";
            renderer.setPromptDockState({
              kind: "question",
              header: headerLabel,
              prompt: q.question,
              options: opts,
              selectedIndex: draft.selectedIndex,
              multiple: q.multiple,
              isEditingCustom: draft.isEditingCustom,
              customText: draft.customText,
              customCursor: draft.customCursor,
              footerHint: draft.isEditingCustom
                ? "enter submit  esc back"
                : q.multiple
                  ? `${navHint}↑↓ select  space toggle  enter submit  esc dismiss`
                  : `${navHint}↑↓ select  enter submit  esc dismiss`
            });
          };

          const collectMultipleAnswers = (
            q: (typeof questions)[number],
            draft: QuestionDraft,
            fallbackLabel?: string
          ): string[] => {
            const chosen = [...draft.checkedIndices]
              .sort((a, b) => a - b)
              .map((i) => q.options[i]?.label)
              .filter((x): x is string => Boolean(x));
            const trimmedCustom = draft.customText.trim();
            if (trimmedCustom !== "" && !chosen.includes(trimmedCustom)) {
              chosen.push(trimmedCustom);
            }
            if (chosen.length === 0 && fallbackLabel) {
              chosen.push(fallbackLabel);
            }
            return chosen;
          };

          const advanceWith = (answerList: string[]): void => {
            const draft = drafts[qIdx]!;
            draft.answer = answerList;
            draft.isEditingCustom = false;
            if (qIdx + 1 < questions.length) {
              qIdx += 1;
              syncDock();
              return;
            }
            if (drafts.every((d) => d.answer && d.answer.length > 0)) {
              finish(drafts.map((d) => d.answer!));
              return;
            }
            const nextUnanswered = drafts.findIndex((d) => !d.answer || d.answer.length === 0);
            if (nextUnanswered !== -1) {
              qIdx = nextUnanswered;
              syncDock();
            }
          };

          const activateOption = (idx: number): void => {
            const q = questions[qIdx]!;
            const draft = drafts[qIdx]!;
            const opts = buildOptions();
            const opt = opts[idx];
            if (!opt) {
              return;
            }
            if (opt.isCustom) {
              if (!draft.isEditingCustom) {
                draft.isEditingCustom = true;
                draft.customCursor = draft.customText.length;
                syncDock();
                return;
              }
              const trimmedCustom = draft.customText.trim();
              if (q.multiple) {
                const merged = collectMultipleAnswers(q, draft);
                if (merged.length > 0) {
                  advanceWith(merged);
                }
                return;
              }
              if (trimmedCustom !== "") {
                advanceWith([trimmedCustom]);
              }
              return;
            }
            if (q.multiple) {
              advanceWith(collectMultipleAnswers(q, draft, opt.label));
              return;
            }
            advanceWith([opt.label]);
          };

          activePromptDock = {
            handleClick(index: number) {
              const draft = drafts[qIdx]!;
              const opts = buildOptions();
              if (index >= 0 && index < opts.length) {
                draft.selectedIndex = index;
                activateOption(index);
              }
            },
            dismiss() {
              finish(null);
            },
            handleKey(str, key) {
              const q = questions[qIdx]!;
              const draft = drafts[qIdx]!;
              const opts = buildOptions();

              if (draft.isEditingCustom) {
                if (key.name === "escape") {
                  draft.isEditingCustom = false;
                  syncDock();
                  return;
                }
                if (key.name === "return" || key.name === "enter") {
                  activateOption(draft.selectedIndex);
                  return;
                }
                if (key.name === "left") {
                  draft.customCursor = Math.max(0, draft.customCursor - 1);
                  syncDock();
                  return;
                }
                if (key.name === "right") {
                  draft.customCursor = Math.min(draft.customText.length, draft.customCursor + 1);
                  syncDock();
                  return;
                }
                if (key.name === "home") {
                  draft.customCursor = 0;
                  syncDock();
                  return;
                }
                if (key.name === "end") {
                  draft.customCursor = draft.customText.length;
                  syncDock();
                  return;
                }
                if (key.ctrl && key.name === "u") {
                  draft.customText = "";
                  draft.customCursor = 0;
                  syncDock();
                  return;
                }
                if (key.name === "backspace") {
                  if (draft.customCursor > 0) {
                    const before = [...draft.customText.slice(0, draft.customCursor)];
                    before.pop();
                    const nextBefore = before.join("");
                    draft.customText = nextBefore + draft.customText.slice(draft.customCursor);
                    draft.customCursor = nextBefore.length;
                    syncDock();
                  }
                  return;
                }
                if (key.name === "delete") {
                  if (draft.customCursor < draft.customText.length) {
                    const after = [...draft.customText.slice(draft.customCursor)];
                    after.shift();
                    draft.customText = draft.customText.slice(0, draft.customCursor) + after.join("");
                    syncDock();
                  }
                  return;
                }
                if (str && !key.ctrl) {
                  const clean = str.replace(/[\x00-\x1f\x7f]/g, "");
                  if (clean.length > 0) {
                    draft.customText =
                      draft.customText.slice(0, draft.customCursor) +
                      clean +
                      draft.customText.slice(draft.customCursor);
                    draft.customCursor += clean.length;
                    syncDock();
                  }
                }
                return;
              }

              if (questions.length > 1) {
                if (key.name === "left" || (key.name === "tab" && key.shift)) {
                  qIdx = (qIdx - 1 + questions.length) % questions.length;
                  syncDock();
                  return;
                }
                if (key.name === "right" || key.name === "tab") {
                  qIdx = (qIdx + 1) % questions.length;
                  syncDock();
                  return;
                }
              }

              if (key.name === "up") {
                draft.selectedIndex = (draft.selectedIndex - 1 + opts.length) % opts.length;
                syncDock();
                return;
              }
              if (key.name === "down") {
                draft.selectedIndex = (draft.selectedIndex + 1) % opts.length;
                syncDock();
                return;
              }
              if (key.name === "space" && q.multiple && !opts[draft.selectedIndex]?.isCustom) {
                if (draft.checkedIndices.has(draft.selectedIndex)) {
                  draft.checkedIndices.delete(draft.selectedIndex);
                } else {
                  draft.checkedIndices.add(draft.selectedIndex);
                }
                syncDock();
                return;
              }
              if (key.name === "return" || key.name === "enter") {
                activateOption(draft.selectedIndex);
                return;
              }
              if (key.name === "escape") {
                finish(null);
                return;
              }
              if (str && /^[1-9]$/.test(str)) {
                const numIdx = Number(str) - 1;
                if (numIdx >= 0 && numIdx < opts.length) {
                  draft.selectedIndex = numIdx;
                  if (q.multiple && !opts[numIdx]?.isCustom) {
                    if (draft.checkedIndices.has(numIdx)) {
                      draft.checkedIndices.delete(numIdx);
                    } else {
                      draft.checkedIndices.add(numIdx);
                    }
                    syncDock();
                  } else {
                    activateOption(numIdx);
                  }
                }
              }
            }
          };

          syncDock();
        });
      });

      let permPopupOpen = false;
      let permPopupSelectedIdx = 0;

      const closePermPopup = (): void => {
        if (!permPopupOpen) {
          return;
        }
        permPopupOpen = false;
        renderer.setPermissionPopupState(false);
      };

      const togglePermissionPopover = (): void => {
        if (!permissionService) {
          renderer.renderWarning("当前配置未启用 PermissionService。");
          return;
        }
        if (permPopupOpen) {
          closePermPopup();
          return;
        }
        const current = permissionService.getPermissionMode();
        const foundIdx = PERMISSION_MENU_OPTIONS.findIndex((o) => o.mode === current);
        permPopupSelectedIdx = foundIdx >= 0 ? foundIdx : 0;
        permPopupOpen = true;
        renderer.setPermissionPopupState(true, permPopupSelectedIdx);
      };

      ctx.on<{ sessionId: string; created?: boolean }>("session:switched", (ev) => {
        sessionAlwaysAllowed.clear();
        closePermPopup();
        const history = session.getHistory();
        const hasVisibleHistory = history.some(
          (m) => m.role === "user" || (m.role === "assistant" && (m.content.trim() !== "" || (m.toolCalls?.length ?? 0) > 0))
        );
        if (!hasVisibleHistory) {
          rawInput?.setText("");
          renderer.clearScreen();
          renderer.renderBanner({
            modelName: model.name,
            thinkingLevel: model.thinkingLevel,
            cwd: process.cwd(),
            toolNames: getVisibleTools(tools).map((t) => t.name),
            sessionCount: 0,
            mode: modeService?.getMode(),
            permissionMode: permissionService?.getPermissionMode()
          });
          if (!tuiOut.isTTY) {
            renderer.renderInfo(
              ev.created
                ? `已新建并切换到会话 '${ev.sessionId}'，可直接开始对话。`
                : `已切换到空会话 '${ev.sessionId}'，可直接开始对话。`
            );
          }
          return;
        }
        const restoredTokens = sessionTokenTotals.get(ev.sessionId) ?? 0;
        renderer.loadSessionMessages(history, ev.sessionId, restoredTokens);
      });

      // 删除活跃会话前：若模型正在输出，强制打断并等待收敛（带短暂超时防工具自调用死锁）
      ctx.on("session:active-delete:before", async () => {
        if (activeTurnController) {
          suppressTurnEndUi = true;
          if (!activeTurnController.signal.aborted) {
            activeTurnController.abort();
          }
          if (activeTurnPromise) {
            await Promise.race([
              activeTurnPromise.catch(() => {}),
              new Promise<void>((resolveWait) => setTimeout(resolveWait, 250))
            ]);
          }
        }
      });

      // 活跃会话被删除后：清空所有运行时状态，重新渲染欢迎页
      ctx.on<{ oldSessionId: string; newSessionId: string }>("session:active-deleted", (ev) => {
        // 清空会话级缓存与输入框草稿
        rawInput?.setText("");
        sessionAlwaysAllowed.clear();
        sessionTokenTotals.delete(ev.oldSessionId);
        pendingMode = undefined;
        closePermPopup();
        // 渲染器恢复到初始欢迎状态（TTY 下保持 entries 为空以展示居中欢迎页）
        renderer.clearScreen();
        renderer.renderBanner({
          modelName: model.name,
          thinkingLevel: model.thinkingLevel,
          cwd: process.cwd(),
          toolNames: getVisibleTools(tools).map((t) => t.name),
          sessionCount: 0,
          mode: modeService?.getMode(),
          permissionMode: permissionService?.getPermissionMode()
        });
        if (!tuiOut.isTTY) {
          renderer.renderInfo(
            `已删除活跃会话 '${ev.oldSessionId}'，已自动切换到全新会话 '${ev.newSessionId}'。`
          );
        }
      });

      const cleanup = (): void => {
        running = false;
        activeTurnController?.abort();
        activeAutocomplete?.dispose();
        activeAutocomplete = undefined;
        if (resizeHandler) {
          defaultOutput.off("resize", resizeHandler);
          resizeHandler = undefined;
        }
        rawInput?.stop();
        rawInput = undefined;
        rl?.close();
        rl = undefined;
        renderer.dispose();
      };

      ctx.on<{ step: number }>("agent:step:start", (ev) => {
        if (suppressTurnEndUi) {
          return;
        }
        renderer.startThinking(ev.step);
      });

      ctx.on<{ delta: string; step: number }>("agent:text:delta", (ev) => {
        if (suppressTurnEndUi) {
          return;
        }
        renderer.onTextDelta(ev.delta);
      });

      ctx.on<{ callId: string; name: string; rawArguments?: string }>(
        "agent:tool:start",
        (ev) => {
          if (suppressTurnEndUi) {
            return;
          }
          renderer.onToolStart(ev.callId, ev.name, ev.rawArguments);
        }
      );

      ctx.on<{
        callId: string;
        name: string;
        ok: boolean;
        outputPreview?: string;
        fullOutput?: string;
      }>("agent:tool:end", (ev) => {
        if (suppressTurnEndUi) {
          return;
        }
        renderer.onToolEnd(ev.callId, ev.name, ev.ok, ev.outputPreview, ev.fullOutput);
      });

      ctx.on<{ content: string }>("agent:question:answered", (ev) => {
        if (suppressTurnEndUi) {
          return;
        }
        renderer.appendUserMessage(ev.content);
      });

      ctx.on<{ step: number; usage?: ModelUsage }>("agent:step:end", (ev) => {
        if (suppressTurnEndUi) {
          return;
        }
        if (ev.usage?.totalTokens) {
          const maxCtx = compactionService?.evaluatePressure(session.getHistory()).maxContextTokens;
          renderer.onContextTokensUpdate(ev.usage.totalTokens, maxCtx);
        }
      });

      ctx.on<{
        beforeTokens?: number;
        afterTokens?: number;
        compactedMessages?: number;
      }>("context:compacted", (ev) => {
        if (typeof ev.afterTokens === "number") {
          const maxCtx = compactionService?.evaluatePressure(session.getHistory()).maxContextTokens;
          renderer.onContextTokensUpdate(ev.afterTokens, maxCtx);
        }
        if (!suppressTurnEndUi && typeof ev.compactedMessages === "number" && ev.compactedMessages > 0) {
          renderer.renderInfo(
            `[自动压缩] 已归档 ${ev.compactedMessages} 条早期消息（上下文 ${ev.beforeTokens ?? "?"} → ${ev.afterTokens ?? "?"} tokens）`
          );
        }
      });

      ctx.on<{
        status: "completed" | "budget_exhausted" | "cancelled";
        steps: number;
        toolCallsExecuted: number;
        usage?: ModelUsage;
        contextTokens?: number;
        endReason?: string;
      }>("agent:turn:end", (ev) => {
        if (suppressTurnEndUi) {
          return;
        }
        renderer.onTurnEnd({
          ...ev,
          mode: modeService?.getMode()
        });
        const sid = session.getSessionId?.() ?? "default";
        sessionTokenTotals.set(sid, renderer.getLastTokens());
      });

      ctx.onDispose(() => {
        cleanup();
      });

      const executeUserInput = async (rawLine: string): Promise<"continue" | "exit"> => {
        const trimmed = rawLine.trim();
        if (trimmed === "") {
          return "continue";
        }

        let turnPrompt = trimmed;
        if (trimmed.startsWith("/")) {
          let customPrompt: string | undefined;
          const outcome = await handleSlashCommandAsync(
            trimmed,
            {
              renderer,
              model,
              tools,
              session,
              commands,
              dialog: tuiOut.isTTY ? dialogService : undefined,
              taskPlan: taskPlanService,
              attachments: attachmentQueue,
              mode: modeService?.getMode(),
              cwd: process.cwd()
            },
            {
              onClear: () => {
                const sid = activeSid();
                sessionAlwaysAllowed.clear();
                sessionTokenTotals.delete(sid);
                void ctx.emit("session:cleared", {}).catch(() => {});
              },
              onPrompt: (prompt) => {
                customPrompt = prompt;
              }
            }
          );
          if (outcome === "exit") {
            return "exit";
          }
          if (!customPrompt) {
            return "continue";
          }
          turnPrompt = customPrompt;
        }

        const outgoingAttachments = stagedAttachments.splice(0, stagedAttachments.length);
        const displayUserLine =
          outgoingAttachments.length > 0
            ? `${trimmed} ${formatAttachmentSummary(outgoingAttachments)}`
            : trimmed;
        renderer.appendUserMessage(displayUserLine);

        const turnController = new AbortController();
        activeTurnController = turnController;
        suppressTurnEndUi = false;
        const onStop = (): void => turnController.abort();
        ctx.signal.addEventListener("abort", onStop, { once: true });

        renderer.beginTurn();
        const runPromise = (async () => {
          try {
            await runner.runTurn(
              turnPrompt,
              turnController.signal,
              outgoingAttachments.length > 0 ? { attachments: outgoingAttachments } : undefined
            );
          } catch (err: unknown) {
            if (!suppressTurnEndUi) {
              const msg = err instanceof Error ? err.message : String(err);
              if (turnController.signal.aborted) {
                renderer.renderWarning("已取消当前生成。");
              } else {
                renderer.renderError(msg);
              }
            }
          } finally {
            activeTurnController = undefined;
            activeTurnPromise = undefined;
            suppressTurnEndUi = false;
            ctx.signal.removeEventListener("abort", onStop);
            if (pendingMode !== undefined && modeService) {
              const target = pendingMode;
              pendingMode = undefined;
              if (target !== modeService.getMode()) {
                modeService.setMode(target);
              }
            }
          }
        })();
        activeTurnPromise = runPromise;
        await runPromise;
        return "continue";
      };

      this.start = () => {
        running = true;

        // 真实 TTY 模式：进入独立 Alternate Screen Buffer + Raw Mode
        if (tuiOut.isTTY && tuiIn.isTTY && (Boolean(options.input) || !options.output)) {
          renderer.enterAltScreen();
          const initialHistory = session.getHistory();
          const initialNonSystem = initialHistory.filter((m) => m.role !== "system");
          const initialSessionId = session.getSessionId?.() ?? "default";
          renderer.renderBanner({
            modelName: model.name,
            thinkingLevel: model.thinkingLevel,
            cwd: process.cwd(),
            toolNames: getVisibleTools(tools).map((t) => t.name),
            sessionCount: initialHistory.length,
            mode: modeService?.getMode(),
            permissionMode: permissionService?.getPermissionMode()
          });
          if (initialNonSystem.length > 0) {
            renderer.loadSessionMessages(
              initialHistory,
              initialSessionId,
              sessionTokenTotals.get(initialSessionId) ?? 0
            );
            renderer.renderInfo(
              `已恢复历史会话 '${initialSessionId}'（${initialNonSystem.length} 条记录），如需全新空白会话请输入 /new。`
            );
          }

          resizeHandler = (): void => {
            renderer.renderViewport();
          };
          defaultOutput.on("resize", resizeHandler);

          const shutdownGracefully = async (): Promise<void> => {
            cleanup();
            if (options.onExit) {
              await options.onExit();
            }
          };

          const autocomplete = new TuiAutocompleteController({
            commands,
            listWorkspaceFiles: (query) => listSafeWorkspaceFiles(process.cwd(), query, 12),
            onRender: (items, selectedIdx) => {
              renderer.setPopupState([...items], selectedIdx);
            }
          });
          activeAutocomplete = autocomplete;

          const closePopup = (): void => {
            autocomplete.close();
          };

          const syncPopup = (text: string, cursor: number): void => {
            autocomplete.sync(text, cursor);
          };

          const submitLine = (line: string): void => {
            void (async () => {
              const next = await executeUserInput(line);
              if (next === "exit" || !running || ctx.signal.aborted) {
                await shutdownGracefully();
              }
            })();
          };

          const applyPopupSelection = (mode: "tab" | "enter"): boolean => {
            const outcome = autocomplete.confirm(mode);
            if (outcome.type === "replace") {
              rawInput?.setText(outcome.text, outcome.cursor);
              return true;
            }
            if (outcome.type === "submit") {
              rawInput?.setText("");
              submitLine(outcome.line);
              return true;
            }
            return false;
          };

          rawInput = new RawTuiInput(tuiIn, {
            isBusy: () => activeTurnController !== undefined,
            onChange: (text, cursor) => {
              renderer.setInputState(text, cursor);
              syncPopup(text, cursor);
            },
            onScroll: (deltaLines) => {
              renderer.scrollBy(deltaLines);
            },
            onClear: () => {
              closePopup();
              renderer.clearScreen();
            },
            onInterrupt: () => {
              if (activeTurnController && !activeTurnController.signal.aborted) {
                activeTurnController.abort();
                return;
              }
              autocomplete.dispose();
              void shutdownGracefully();
            },
            onSubmit: (line) => {
              closePopup();
              submitLine(line);
            },
            isPopupOpen: () => autocomplete.isOpen(),
            onPopupNavigate: (delta) => {
              autocomplete.navigate(delta);
            },
            onPopupConfirm: (mode) => applyPopupSelection(mode),
            onPopupDismiss: () => {
              autocomplete.dismiss();
            },
            onModeToggle: () => {
              if (!modeService) {
                return;
              }
              if (activeTurnController !== undefined) {
                const currentVisual = pendingMode ?? modeService.getMode();
                const nextVisual: RuntimeMode = currentVisual === "plan" ? "build" : "plan";
                pendingMode = nextVisual === modeService.getMode() ? undefined : nextVisual;
                renderer.setMode(nextVisual);
                return;
              }
              pendingMode = undefined;
              modeService.toggleMode();
            },
            onToggleToolOutputs: () => {
              renderer.toggleToolOutputs();
            },
            onToggleToolGroups: () => {
              renderer.toggleToolGroups();
            },
            onToggleSidebar: () => {
              renderer.toggleSidebar();
            },
            onOpenDiffViewer: () => {
              if (!tuiOut.isTTY) {
                return;
              }
              closePopup();
              closePermPopup();
              const selected = renderer.getSelectedFileChange();
              const changes = taskPlanService?.getFileChanges() ?? [];
              if (changes.length <= 1 && selected) {
                openFileDiffDetailModal(dialogService, selected, false);
              } else {
                openFileDiffListModal(dialogService, changes);
              }
            },
            onOpenShortcuts: () => {
              if (tuiOut.isTTY) {
                openShortcutsModal(dialogService, false);
              }
            },
            onOpenPermissionPicker: () => {
              if (tuiOut.isTTY) {
                closePopup();
                togglePermissionPopover();
              }
            },
            onCyclePermission: () => {
              permissionService?.cyclePermissionMode();
            },
            isPermPopupOpen: () => permPopupOpen,
            onPermPopupKey: (_str, key) => {
              const total = PERMISSION_MENU_OPTIONS.length;
              if (key.name === "escape" || (key.ctrl && key.name === "p")) {
                closePermPopup();
                return;
              }
              if (key.name === "up") {
                permPopupSelectedIdx = (permPopupSelectedIdx - 1 + total) % total;
                renderer.setPermissionPopupState(true, permPopupSelectedIdx);
                return;
              }
              if (key.name === "down") {
                permPopupSelectedIdx = (permPopupSelectedIdx + 1) % total;
                renderer.setPermissionPopupState(true, permPopupSelectedIdx);
                return;
              }
              if (key.shift && key.name === "tab") {
                const next = permissionService?.cyclePermissionMode();
                if (next) {
                  const idx = PERMISSION_MENU_OPTIONS.findIndex((o) => o.mode === next);
                  permPopupSelectedIdx = idx >= 0 ? idx : 0;
                  renderer.setPermissionPopupState(true, permPopupSelectedIdx);
                }
                return;
              }
              if (key.name === "return" || key.name === "enter" || key.name === "space") {
                const opt = PERMISSION_MENU_OPTIONS[permPopupSelectedIdx];
                if (opt && permissionService) {
                  permissionService.setPermissionMode(opt.mode);
                }
                closePermPopup();
              }
            },
            isModalOpen: () => dialogService.isModalOpen(),
            onModalKey: (str, key) => {
              syncDialogViewport();
              dialogService.handleKey?.(str ?? "", key);
            },
            isPromptDockOpen: () => Boolean(activePromptDock),
            onPromptDockKey: (str, key) => {
              activePromptDock?.handleKey(str, key);
            },
            onMouse: (ev: SgrMouseEvent) => {
              const hit = renderer.hitTest(ev.x, ev.y);
              if (dialogService.isModalOpen()) {
                syncDialogViewport();
                if (ev.kind === "wheel") {
                  const delta = ev.button === "wheelUp" ? -1 : 1;
                  dialogService.handleScroll?.(delta);
                  return;
                }
                if (ev.kind === "press" && ev.button === "left") {
                  if (hit.target === "modal_back") {
                    dialogService.popModal?.();
                  } else if (hit.target === "modal_close" || hit.target === "outside") {
                    dialogService.closeModal();
                  } else if (hit.target === "modal_item") {
                    dialogService.handleSelectItem?.(hit.index, hit.item);
                  } else if (hit.target === "modal_action") {
                    dialogService.handleAction?.(hit.key);
                  }
                }
                return;
              }
              if (ev.kind === "wheel") {
                if (permPopupOpen && (hit.target === "perm_item" || hit.target === "perm_box")) {
                  const delta = ev.button === "wheelUp" ? -1 : 1;
                  const total = PERMISSION_MENU_OPTIONS.length;
                  permPopupSelectedIdx = (permPopupSelectedIdx + delta + total) % total;
                  renderer.setPermissionPopupState(true, permPopupSelectedIdx);
                  return;
                }
                if (
                  autocomplete.isOpen() &&
                  (hit.target === "popup_item" || hit.target === "popup_box")
                ) {
                  const delta = ev.button === "wheelUp" ? -1 : 1;
                  autocomplete.navigate(delta);
                } else {
                  renderer.scrollBy(ev.button === "wheelUp" ? 3 : -3);
                }
                return;
              }

              if (ev.kind === "press" && ev.button === "left" && activePromptDock) {
                if (hit.target === "prompt_dock_item") {
                  activePromptDock.handleClick(hit.index);
                }
                return;
              }

              if (ev.kind === "press" && ev.button === "left" && !activeTurnController) {
                if (permPopupOpen) {
                  if (hit.target === "perm_item") {
                    permissionService?.setPermissionMode(hit.mode);
                    closePermPopup();
                  } else if (hit.target === "input_permission") {
                    closePermPopup();
                  } else if (hit.target !== "perm_box") {
                    closePermPopup();
                  }
                  return;
                }
                if (hit.target === "popup_item") {
                  autocomplete.setSelectedIndex(hit.index);
                  applyPopupSelection("enter");
                } else if (hit.target === "sidebar_file") {
                  if (hit.index !== renderer.getSelectedFileIndex()) {
                    renderer.selectSidebarFile(hit.index);
                  } else {
                    const selected = renderer.getSelectedFileChange();
                    if (selected) {
                      openFileDiffDetailModal(dialogService, selected, false);
                    }
                  }
                } else if (hit.target === "sidebar_diff") {
                  const selected = renderer.getSelectedFileChange();
                  if (selected) {
                    openFileDiffDetailModal(dialogService, selected, false);
                  }
                } else if (hit.target === "input_permission") {
                  closePopup();
                  togglePermissionPopover();
                } else if (hit.target === "input_thinking") {
                  closePopup();
                  const supported = modelSwitcher?.getSupportedThinkingLevels?.() ?? [];
                  if (supported.length > 0 && modelSwitcher?.setThinkingLevel) {
                    const cycle: Array<typeof model.thinkingLevel> = [undefined, ...supported];
                    const idx = cycle.indexOf(model.thinkingLevel);
                    const next = cycle[(idx + 1) % cycle.length];
                    try {
                      modelSwitcher.setThinkingLevel(next);
                    } catch {
                      // 忽略不可切换模型的点击
                    }
                  }
                } else if (hit.target === "transcript_tool_group") {
                  renderer.toggleToolGroupById(hit.groupId);
                } else if (hit.target === "transcript_tool") {
                  renderer.toggleToolOutputById(hit.callId);
                } else if (hit.target === "jump_latest") {
                  renderer.scrollToLatest();
                } else if (hit.target === "input") {
                  rawInput?.setCursor(hit.cursorIndex);
                } else if (hit.target === "outside" && autocomplete.isOpen()) {
                  autocomplete.dismiss();
                }
              }
            }
          });
          rawInput.start();
          return;
        }

        // 非 TTY 降级模式：使用 readline 线性输出（仅当自定义 output 实现 WritableStream 时透传）
        const isWritable = (out: unknown): out is NodeJS.WritableStream =>
          typeof out === "object" &&
          out !== null &&
          typeof (out as { write?: unknown }).write === "function" &&
          typeof (out as { end?: unknown }).end === "function" &&
          typeof (out as { on?: unknown }).on === "function";
        rl = createInterface({
          input: tuiIn,
          output: isWritable(tuiOut) ? tuiOut : defaultOutput,
          terminal: false
        });

        rl.on("SIGINT", () => {
          if (activeTurnController && !activeTurnController.signal.aborted) {
            activeTurnController.abort();
            return;
          }
          running = false;
          renderer.renderInfo("正在退出 LinEDA...");
          rl?.close();
        });

        renderer.renderBanner({
          modelName: model.name,
          thinkingLevel: model.thinkingLevel,
          cwd: process.cwd(),
          toolNames: getVisibleTools(tools).map((t) => t.name),
          sessionCount: session.getHistory().length,
          mode: modeService?.getMode(),
          permissionMode: permissionService?.getPermissionMode()
        });

        void (async () => {
          try {
            // 使用异步迭代完整消费管道/非 TTY 多行缓冲输入，避免 EOF 提前关闭导致后续命令丢失
            const promptLine = (): void => {
              renderer.renderPromptHeader();
              tuiOut.write(renderer.getPromptPrefix());
            };
            promptLine();
            for await (const line of rl) {
              if (!running || ctx.signal.aborted) {
                break;
              }
              const next = await executeUserInput(line);
              if (next === "exit" || !running || ctx.signal.aborted) {
                break;
              }
              promptLine();
            }
          } catch {
            // readline 被关闭或信号中断时正常退出循环
          } finally {
            cleanup();
            if (options.onExit) {
              await options.onExit();
            }
          }
        })();
      };
    },

    stop() {
      running = false;
      activeTurnController?.abort();
      rawInput?.stop();
      rl?.close();
    }
  };
}
