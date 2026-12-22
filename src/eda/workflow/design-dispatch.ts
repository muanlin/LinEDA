import { designStages } from "./role-design.ts";
import { edaToolOutput, withEdaOutcome } from "../shared/outcome.ts";

type Flow = ReturnType<typeof designStages>;
type Stage = Extract<Awaited<ReturnType<Flow["next"]>>, { done?: false }>["value"];
type Save = (name: string, data: unknown) => Promise<void>;
type Receipt = ReturnType<typeof edaToolOutput>;

function needsSchematicReview({ stage, feedback }: Stage) {
  return stage === "layout" && feedback && typeof feedback === "object" && "code" in feedback &&
    feedback.code === "schematic-intent";
}

function blockedSummary(issues: unknown): string {
  if (typeof issues === "string" && issues.trim()) return "工作流已暂停，" + issues.slice(0, 400);
  if (Array.isArray(issues) && typeof issues[0] === "string") return blockedSummary(issues[0]);
  if (issues && typeof issues === "object" && "blockReason" in issues && typeof issues.blockReason === "string") {
    return blockedSummary(issues.blockReason);
  }
  if (issues && typeof issues === "object" && "route" in issues && issues.route &&
      typeof issues.route === "object" && "message" in issues.route && typeof issues.route.message === "string") {
    const route = issues.route;
    const nets = "unroutedNets" in route && Array.isArray(route.unroutedNets) ? route.unroutedNets.join("、") : "";
    return blockedSummary(issues.route.message + (nets && !issues.route.message.includes(nets) ? " 涉及网络 " + nets : ""));
  }
  if (issues && typeof issues === "object" && "message" in issues && typeof issues.message === "string") {
    return blockedSummary(issues.message);
  }
  if (issues && typeof issues === "object" && "findings" in issues && Array.isArray(issues.findings)) {
    const finding: unknown = issues.findings.find((item: unknown) =>
      item && typeof item === "object" && "severity" in item && item.severity === "error");
    if (finding && typeof finding === "object" && "message" in finding && typeof finding.message === "string") {
      const code = "code" in finding && typeof finding.code === "string" ? finding.code + " " : "";
      return "工作流已暂停，" + code + finding.message.slice(0, 300);
    }
  }
  return "工作流暂停，需核实阻碍";
}

// 每个工作流持有自己的生成器和角色历史。只有阶段边界允许主模型重新派工。
export class DesignDispatch {
  private pending?: Stage | undefined;
  private last?: { revision: number; receipt: Receipt };
  private closed = false;
  private strategies = new Set<string>();
  readonly runId: string;
  private readonly flow: Flow;
  private readonly save: Save;
  constructor(runId: string, flow: Flow, save: Save) {
    this.runId = runId;
    this.flow = flow;
    this.save = save;
  }

  private actions(next: Stage) {
    if (needsSchematicReview(next)) return ["reopen_schematic", "pause"];
    const actions = next.stalled ? ["change_strategy"] : [next.role];
    if (next.role.endsWith("reviewer")) actions.push("revise");
    if (next.stage === "layout") actions.push("reopen_schematic");
    return [...actions, "pause"];
  }

  revisionReason(args: Record<string, unknown>) {
    const step = this.pending;
    if (this.closed || !step || step.stage !== "layout" || args.runId !== this.runId ||
        args.revision !== step.revision || typeof args.direction !== "string" ||
        !args.direction.trim() || args.direction.length > 1200) throw new Error("退回电路需当前布局版本和明确的电气或机械依据");
    return args.direction.trim();
  }

  async freezeForRevision(args: Record<string, unknown>, newId: string) {
    const direction = this.revisionReason(args);
    const step = this.pending!;
    await this.save("decision-" + step.revision + ".json", {
      action: "reopen_schematic", direction, projectDir: step.projectDir, supersededBy: newId
    });
    this.closed = true;
    this.pending = undefined;
    await this.flow.return({ ok: false, stage: "layout", role: step.role, issues: ["已退回电路复核"],
      usage: [], projectDir: step.projectDir, subagentReceipt: undefined });
  }

  private report(next: Stage, correction?: string) {
    const intent = needsSchematicReview(next);
    const missing = next.feedback && typeof next.feedback === "object" && "code" in next.feedback &&
      next.feedback.code === "mechanical-evidence";
    const status = next.stalled ? "needs_decision" : next.feedback ? "needs_revision" : "awaiting_dispatch";
    const { role, revision, attempt, stage, projectDir, deferred, suggestions, subagentReceipt } = next;
    return edaToolOutput(withEdaOutcome({
      runId: this.runId, revision, status, stage, projectDir, deferred, suggestions, subagentReceipt,
      report: JSON.stringify(next.feedback ?? next.summary ?? "计划：原理图设计、独立审核、布局布线、PCB 审核").slice(0, 3600),
      nextRole: intent ? "schematic-designer" : role, attempt, actions: this.actions(next), ...(correction ? { correction } : {})
    }, { status: "succeeded", summary: intent ? "电路定稿的意图校验失败" : missing ? "布局缺少机械依据" : next.feedback ? "待原角色修正" : "等待主模型派工",
      nextStep: correction ?? (intent ? "用当前 runId、revision 和 action=reopen_schematic，将意图规则、位号和网络证据退回原理图设计者重新预检与审核。保留已有工程，不得移件绕过电气错误。" :
        next.stalled ? "相同问题反复出现。只有获得新证据或不同解决方法时才派 change_strategy，在 direction 写明具体改变；否则 pause 询问用户。" :
        missing ? "使用当前 runId、revision 和 action=reopen_schematic，在 direction 指出位号和缺项，交选型角色核对原厂资料，保留已确认的电路。资料仍无法确认时 pause。" :
        "尚未完成。使用当前 runId、revision 和 action=" + role + " 继续，direction 简述本次增量目标。" +
        (role.endsWith("reviewer") ? "审核者独立取证，仅记录派工理由。审核前可用 revise 退回设计。" : "设计派工省略 reviewFocus。") +
        "缺信息时 pause 询问。禁止重启或直接写板。") }));
  }

  async start() {
    const first = await this.flow.next();
    if (first.done) throw new Error("无法启动设计阶段：" + JSON.stringify(first.value));
    this.pending = first.value;
    await this.save("checkpoint-1.json", first.value);
    return this.report(first.value);
  }

  async dispatch(args: Record<string, unknown>, signal: AbortSignal): Promise<Receipt> {
    if (args.runId !== this.runId) throw new Error("运行编号不匹配，禁止跨会话派工");
    if (this.last && args.revision === this.last.revision) return this.last.receipt;
    const step = this.pending;
    if (!step || this.closed) throw new Error("阶段已结束或状态未知，不得重复执行");
    const direction = typeof args.direction === "string" ? args.direction.trim() : "";
    if (direction.length > 1200) return this.report(step, "本次未执行，direction 超过 1200 字符。请保留当前版本和动作，只写增量要求。");
    if (args.revision !== step.revision) return this.report(step, "版本已过期，本次未执行。请使用返回的当前 revision。");
    if (!direction) return this.report(step, "未执行，请填写本次派工目标 direction。");
    if (typeof args.action !== "string" || !this.actions(step).includes(args.action)) {
      return this.report(step, "未执行。当前阶段 " + step.stage + "，仅允许 " + this.actions(step).join("、") + "。不能跳过独立审核或复用未通过的定稿。");
    }
    const reviewFocus = args.reviewFocus;
    const allowed = step.stage === "schematic" ? ["engineFacts", "checks", "changes", "evidence"] : ["checks", "changes", "board"];
    if (reviewFocus !== undefined && (!args.action.endsWith("-reviewer") || !Array.isArray(reviewFocus) ||
        reviewFocus.length > allowed.length || !reviewFocus.every(k => typeof k === "string" && allowed.includes(k)))) {
      return this.report(step, "仅审核派工可指定 reviewFocus，可选 " + allowed.join("、"));
    }
    signal.throwIfAborted();
    if (args.action === "pause") return edaToolOutput(withEdaOutcome({
      runId: this.runId, revision: step.revision, status: "paused", nextRole: step.role
    }, { status: "succeeded", summary: "等待确认", nextStep: "向用户说明所需信息，收到答复后沿用当前编号和版本派工。" }));
    if (step.stalled && this.strategies.has(direction)) return this.report(step, "该策略已使用，需新证据或新策略，否则请暂停。");
    if (step.stalled) this.strategies.add(direction);
    this.pending = undefined;
    try {
      await this.save("decision-" + step.revision + ".json", { role: step.role, action: args.action, direction, reviewFocus, revision: step.revision, at: new Date().toISOString() });
      const result = await this.flow.next({ signal, direction, reviewFocus, action: args.action });
      signal.throwIfAborted();
      await this.save("checkpoint-" + (step.revision + 1) + ".json", result.value);
      let receipt: Receipt;
      if (result.done) {
        this.closed = true;
        const { usage, ...final } = result.value;
        receipt = edaToolOutput(withEdaOutcome({ runId: this.runId, ...final, usage: usage.at(-1) }, {
          status: final.ok ? "succeeded" : "failed",
          summary: final.ok ? "阶段审核完成" : blockedSummary("issues" in final ? final.issues : undefined),
          nextStep: final.ok ? "依据 evidence 汇报工程路径和设计审核结果。截图审查、制造导出和交付报告需按用户要求另行执行，未经核实不可声称完成或可投产。" : "依据本轮 issues 说明阻碍和已保存的检查点，不能沿用旧轮次的板边距、线宽或把排查建议当成已证实的原因。不得绕过校验直接写板或重复建板。",
          ...(!final.ok ? { code: "role-blocked" } : {})
        }));
      } else {
        this.pending = result.value;
        receipt = this.report(result.value);
      }
      this.last = { revision: step.revision, receipt };
      return receipt;
    } catch (error) {
      this.closed = true;
      throw error;
    }
  }

  current() { return this.pending && this.report(this.pending); }
}
