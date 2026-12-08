/**
 * LinEDA - 独立执行轨迹插件 (trajectory)
 *
 * 订阅 Agent 循环与权限策略事件流，维护每会话执行轨迹（Prompt / 工具 / 审批），
 * 提供 TrajectoryServiceKey 服务并向 CommandRegistry 注册 `/trajectory` (`/trace`) 命令。
 */

import type { ModelUsage } from "../contracts/model.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  SessionServiceKey,
  TrajectoryServiceKey,
  type DialogOption,
  type DialogService,
  type SlashCommandIo,
  type TrajectoryService,
  type TrajectoryStepView,
  type TrajectoryTurnView
} from "../contracts/services.ts";
import {
  TrajectoryRecorder,
  truncateTrajectoryLine
} from "../storage/trajectory-recorder.ts";

function buildStepDetailLines(turn: TrajectoryTurnView, step: TrajectoryStepView): string[] {
  const lines: string[] = [
    `Turn #${turn.turnIndex} · Step ${step.step} (${turn.source === "live" ? "实时采集" : "历史回放"})`,
    `用户输入: ${truncateTrajectoryLine(turn.userInput, 96)}`,
    ""
  ];

  lines.push("── 提示词 (Prompt) ──────────────────────────");
  if (step.promptInfo) {
    lines.push(
      `上下文消息数: ${step.promptInfo.messageCount}  可用工具数: ${step.promptInfo.toolNames.length}`
    );
    for (let i = 0; i < step.promptInfo.systemPrompts.length; i += 1) {
      lines.push(
        `  [System #${i + 1}] ${truncateTrajectoryLine(step.promptInfo.systemPrompts[i]!, 86)}`
      );
    }
  } else {
    lines.push("  (无 Prompt 快照)");
  }
  lines.push("");

  lines.push("── 模型响应 (Model) ─────────────────────────");
  lines.push(
    `  输出摘要: ${step.replyPreview ? truncateTrajectoryLine(step.replyPreview, 86) : "(仅工具调用)"}`
  );
  if (step.usage) {
    lines.push(
      `  Tokens  : prompt=${step.usage.promptTokens}, completion=${step.usage.completionTokens}`
    );
  }
  lines.push("");

  lines.push(`── 工具调用与审批轨迹 (${step.tools.length}) ────────────────`);
  if (step.tools.length === 0) {
    lines.push("  (本步未调用工具)");
  } else {
    for (const tool of step.tools) {
      const status = tool.ok === undefined ? "pending" : tool.ok ? "ok" : "error";
      lines.push(
        `  • ${tool.name} [${status}]  args: ${truncateTrajectoryLine(tool.rawArguments, 64)}`
      );
      if (tool.policy) {
        const reasonText = tool.policy.reason
          ? ` — ${truncateTrajectoryLine(tool.policy.reason, 64)}`
          : "";
        lines.push(
          `    审批: ${tool.policy.decision} (${tool.policy.mode}/${tool.policy.permissionMode})${reasonText}`
        );
      }
      if (tool.outputPreview !== undefined) {
        lines.push(`    输出: ${truncateTrajectoryLine(tool.outputPreview, 72)}`);
      }
    }
  }

  return lines;
}

export function openTrajectoryModal(
  dialog: DialogService,
  sessionId: string,
  turns: readonly TrajectoryTurnView[]
): void {
  if (turns.length === 0) {
    dialog.openModal({
      title: "执行轨迹 (Trajectory)",
      subtitle: `会话: ${sessionId}`,
      lines: ["当前会话暂无执行轨迹记录。发送一条消息后再使用 /trajectory 查看。"],
      footerHint: "Esc 关闭"
    });
    return;
  }

  const itemMap = new Map<string, { turn: TrajectoryTurnView; step: TrajectoryStepView }>();
  const items: DialogOption[] = [];

  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const turn = turns[t]!;
    for (let s = turn.steps.length - 1; s >= 0; s -= 1) {
      const step = turn.steps[s]!;
      const id = `${turn.turnIndex}:${step.step}`;
      itemMap.set(id, { turn, step });
      const toolSummary =
        step.tools.length > 0
          ? step.tools.map((x) => `${x.name}${x.policy ? `(${x.policy.decision})` : ""}`).join(", ")
          : "无工具调用";
      items.push({
        id,
        label: `Turn #${turn.turnIndex} · Step ${step.step}`,
        description: `${truncateTrajectoryLine(turn.userInput, 28)} · ${truncateTrajectoryLine(toolSummary, 32)}`,
        badge: turn.status
      });
    }
  }

  if (items.length === 0) {
    dialog.openModal({
      title: "执行轨迹 (Trajectory)",
      subtitle: `会话: ${sessionId}`,
      lines: ["当前轮次尚未生成推理步骤。"],
      footerHint: "Esc 关闭"
    });
    return;
  }

  dialog.openModal({
    title: "执行轨迹 (Trajectory)",
    subtitle: `会话: ${sessionId} · 共 ${turns.length} 轮 / ${items.length} 步`,
    searchable: true,
    items,
    footerHint: "↑/↓ 选择步骤 · Enter 检视 Prompt/工具/审批详情 · Esc 关闭",
    onSelect: (selected) => {
      const entry = itemMap.get(selected.id);
      if (!entry) {
        return;
      }
      const openFn = dialog.pushModal ?? dialog.openModal;
      openFn({
        title: `轨迹详情 · Turn #${entry.turn.turnIndex} Step ${entry.step.step}`,
        lines: buildStepDetailLines(entry.turn, entry.step),
        footerHint: "Esc 返回步骤列表"
      });
    }
  });
}

export function renderTrajectoryToIo(
  io: SlashCommandIo,
  sessionId: string,
  turns: readonly TrajectoryTurnView[]
): void {
  if (turns.length === 0) {
    io.info(`会话 '${sessionId}' 暂无执行轨迹记录。`);
    return;
  }
  io.raw("");
  io.raw(`执行轨迹 [${sessionId}] (共 ${turns.length} 轮):`);
  for (const turn of turns) {
    io.raw(
      `  Turn #${turn.turnIndex} [${turn.status}] (${turn.source}): ${truncateTrajectoryLine(turn.userInput, 64)}`
    );
    for (const step of turn.steps) {
      const toolPart =
        step.tools.length > 0
          ? step.tools
              .map((t) => `${t.name}:${t.policy?.decision ?? (t.ok === false ? "err" : "ok")}`)
              .join(", ")
          : "无工具";
      const promptCount = step.promptInfo ? `msgs=${step.promptInfo.messageCount}` : "history";
      io.raw(`    Step ${step.step} (${promptCount}) -> [${toolPart}]`);
    }
  }
  io.raw("");
}

export function createTrajectoryPlugin(): PluginDefinition {
  return {
    id: "trajectory",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [SessionServiceKey],
    optionalRequires: [CommandRegistryKey, DialogServiceKey],
    provides: [TrajectoryServiceKey],

    activate(ctx) {
      const session = ctx.get(SessionServiceKey);
      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);
      const recorder = new TrajectoryRecorder();

      const activeSid = (): string => session.getSessionId?.() ?? "default";

      ctx.on<{ userInput: string }>("agent:turn:start", (ev) => {
        recorder.onTurnStart(activeSid(), ev.userInput);
      });
      ctx.on<{ step: number }>("agent:step:start", (ev) => {
        recorder.onStepStart(activeSid(), ev.step);
      });
      ctx.on<{
        step: number;
        messageCount: number;
        systemPrompts: readonly string[];
        toolNames: readonly string[];
      }>("agent:prompt:built", (ev) => {
        recorder.onPromptBuilt(activeSid(), ev);
      });
      ctx.on<{ step: number; replyPreview: string; usage?: ModelUsage }>("agent:step:end", (ev) => {
        recorder.onStepEnd(activeSid(), ev);
      });
      ctx.on<{ callId: string; name: string; rawArguments: string }>("agent:tool:start", (ev) => {
        recorder.onToolStart(activeSid(), ev);
      });
      ctx.on<{
        toolName: string;
        mode: string;
        permissionMode: string;
        decision: "allow" | "deny";
        reason?: string;
      }>("policy:decision", (ev) => {
        recorder.onPolicyDecision(activeSid(), ev);
      });
      ctx.on<{ callId: string; ok: boolean; outputPreview: string }>("agent:tool:end", (ev) => {
        recorder.onToolEnd(activeSid(), ev);
      });
      ctx.on<{ status: "completed" | "cancelled" | "budget_exhausted" | "error" }>(
        "agent:turn:end",
        (ev) => {
          recorder.onTurnEnd(activeSid(), ev.status);
        }
      );
      ctx.on<{ sourceSessionId: string; sessionId: string }>("session:forked", (ev) => {
        recorder.forkSession(ev.sourceSessionId, ev.sessionId);
      });
      ctx.on<{ oldSessionId: string }>("session:active-deleted", (ev) => {
        recorder.clearSession(ev.oldSessionId);
      });
      ctx.on("session:cleared", () => {
        recorder.clearSession(activeSid());
      });

      const service: TrajectoryService = {
        getTurns(sessionId = activeSid()) {
          const history = sessionId === activeSid() ? session.getHistory() : undefined;
          return recorder.getTurns(sessionId, history);
        },
        clearSession(sessionId = activeSid()) {
          recorder.clearSession(sessionId);
        }
      };

      ctx.provide(TrajectoryServiceKey, service);

      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/trajectory",
            aliases: ["/trace"],
            description: "查看执行轨迹详情",
            usage: "/trajectory",
            execute: ({ io }) => {
              const sid = activeSid();
              const turns = service.getTurns(sid);
              if (dialog) {
                openTrajectoryModal(dialog, sid, turns);
              } else {
                renderTrajectoryToIo(io, sid, turns);
              }
            }
          })
        );

        ctx.onDispose(
          commands.register({
            name: "/cost",
            description: "统计当前会话各回合 Token 与工具调用开销",
            usage: "/cost",
            execute: ({ io }) => {
              const sid = activeSid();
              const turns = service.getTurns(sid);
              let promptTokens = 0;
              let completionTokens = 0;
              let totalTokens = 0;
              let totalSteps = 0;
              let totalTools = 0;

              const lines: string[] = [`会话 ${sid} Token 与步数统计 (共 ${turns.length} 个回合):`, ""];
              for (const t of turns) {
                let turnPrompt = 0;
                let turnCompletion = 0;
                let turnTools = 0;
                for (const s of t.steps) {
                  turnTools += s.tools.length;
                  if (s.usage) {
                    turnPrompt += s.usage.promptTokens;
                    turnCompletion += s.usage.completionTokens;
                  }
                }
                const turnTotal = turnPrompt + turnCompletion;
                promptTokens += turnPrompt;
                completionTokens += turnCompletion;
                totalTokens += turnTotal;
                totalSteps += t.steps.length;
                totalTools += turnTools;
                lines.push(
                  `  Turn #${t.turnIndex} [${t.status}] · steps=${t.steps.length} · tools=${turnTools} · tokens=${turnTotal} (prompt=${turnPrompt}, completion=${turnCompletion})`
                );
              }
              lines.push("");
              lines.push(
                `累计合计: turns=${turns.length}, steps=${totalSteps}, tools=${totalTools}, promptTokens=${promptTokens}, completionTokens=${completionTokens}, totalTokens=${totalTokens}`
              );

              if (dialog) {
                dialog.openModal({
                  title: "会话 Token 与开销统计 (/cost)",
                  subtitle: `会话 ${sid} · 累计 ${totalTokens} tokens`,
                  size: "medium",
                  lines
                });
              } else {
                for (const line of lines) {
                  io.raw(line);
                }
              }
            }
          })
        );
      }
    }
  };
}
