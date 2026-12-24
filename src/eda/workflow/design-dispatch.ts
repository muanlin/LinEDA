import { designStages } from "./role-design.ts";
import { amendLayoutBoard } from "./role-revision.ts";
import { edaToolOutput, withEdaOutcome } from "../shared/outcome.ts";

type Flow = ReturnType<typeof designStages>;
type Stage = Extract<Awaited<ReturnType<Flow["next"]>>, { done?: false }>["value"];
type Save = (name: string, data: unknown) => Promise<void>;
type Receipt = ReturnType<typeof edaToolOutput>;

function needsSchematicReview({ stage, feedback }: Stage) {
  return stage === "layout" && feedback && typeof feedback === "object" && "code" in feedback &&
    feedback.code === "schematic-intent";
}

function hasIntraFootprintPadConflict(feedback: unknown): string | undefined {
  const text = typeof feedback === "string" ? feedback : JSON.stringify(feedback ?? "");
  const match = /D004[^'"]*?'([A-Za-z0-9_]+)\.[^']+'\([^)]*\)\s*与\s*'([A-Za-z0-9_]+)\.[^']+'/i.exec(text);
  if (match?.[1] && match[2] && match[1] === match[2]) return match[1];
  return undefined;
}

function canReplanEdge({ stage, feedback, stalled }: Stage) {
  return stage === "layout" && !stalled && feedback && typeof feedback === "object" && "code" in feedback &&
    feedback.code === "locked-edge" && "canReplan" in feedback && feedback.canReplan === true;
}

export function blockedSummary(issues: unknown): string {
  if (typeof issues === "string" && issues.trim()) return "工作流已暂停，" + issues.slice(0, 400);
  if (Array.isArray(issues) && typeof issues[0] === "string") return blockedSummary(issues[0]);
  if (issues && typeof issues === "object" && "blockReason" in issues && typeof issues.blockReason === "string" && issues.blockReason.trim()) {
    return blockedSummary(issues.blockReason);
  }
  if (issues && typeof issues === "object" && "error" in issues && typeof issues.error === "string" && issues.error.trim()) {
    return blockedSummary(issues.error);
  }
  if (issues && typeof issues === "object" && "route" in issues && issues.route &&
      typeof issues.route === "object" && "message" in issues.route && typeof issues.route.message === "string") {
    const route = issues.route;
    const nets = "unroutedNets" in route && Array.isArray(route.unroutedNets) ? route.unroutedNets.join("、") : "";
    return blockedSummary(issues.route.message + (nets && !issues.route.message.includes(nets) ? " 涉及网络 " + nets : ""));
  }
  if (issues && typeof issues === "object" && "message" in issues && typeof issues.message === "string" && issues.message.trim()) {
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

function buildFailure({ stage, feedback }: Stage) {
  if (stage !== "layout" || !feedback || typeof feedback !== "object" || !("code" in feedback) ||
      feedback.code !== "build-failed") return;
  return { canRetry: "canRetry" in feedback && feedback.canRetry === true,
    retried: "retried" in feedback && feedback.retried === true, summary: blockedSummary(feedback) };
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
    const failure = buildFailure(next);
    if (failure) return [...(failure.canRetry ? ["retry_build"] : []), "consult", "reopen_schematic", "pause"];
    if (needsSchematicReview(next)) return ["reopen_schematic", "pause"];
    if (next.preview) return ["apply", "revise", "consult", "reopen_schematic", "pause"];
    const actions = next.stalled ? ["change_strategy"] : [next.role];
    if (next.canDirectRepair) actions.push("verify_and_review");
    actions.push("consult");
    if (next.canReplan || canReplanEdge(next)) actions.push("replan_layout");
    if (next.resize) actions.push("resize_layout");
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
      usage: [], openIssues: step.openIssues, projectDir: step.projectDir, subagentReceipt: undefined });
  }

  private report(next: Stage, correction?: string) {
    const failure = buildFailure(next);
    const intent = needsSchematicReview(next);
    const padConflictRef = next.stage === "layout" ? hasIntraFootprintPadConflict(next.feedback) : undefined;
    const missing = next.feedback && typeof next.feedback === "object" && "code" in next.feedback &&
      next.feedback.code === "mechanical-evidence";
    const status = next.stalled || next.preview ? "needs_decision" : next.feedback ? "needs_revision" : "awaiting_dispatch";
    const { role, revision, attempt, stage, projectDir, deferred, suggestions, subagentReceipt } = next;
    return edaToolOutput(withEdaOutcome({
      runId: this.runId, revision, status, stage, projectDir, openIssues: next.openIssues, deferred, suggestions, subagentReceipt,
      completed: false, ...(next.feedback ? { approved: false } : {}),
      queries: next.queries, investigation: next.investigation, preview: next.preview,
      releasable: next.releasable, fixedBoard: next.fixedBoard,
      report: JSON.stringify(next.feedback ?? next.summary ?? "计划：原理图设计、独立审核、布局布线、PCB 审核").slice(0, 3600),
      nextRole: intent || padConflictRef ? "schematic-designer" : role, attempt, actions: this.actions(next), resize: next.resize, ...(correction ? { correction } : {})
    }, { status: next.feedback && !next.investigation && !next.preview ? "partial" : "succeeded",
      summary: failure ? failure.summary : next.preview ? "新方案预检通过，待主模型决策" : next.investigation ? "调查结束，原阶段未改变" :
      intent ? "电路定稿的意图校验失败" : padConflictRef ? `器件 ${padConflictRef} 封装内部焊盘冲突，需退回原理图换型` : missing ? "布局缺少机械依据" : next.feedback ? `第 ${revision} 轮待修正：` + JSON.stringify(next.feedback).slice(0, 200) : "等待主模型派工",
      nextStep: correction ?? (failure ? "构建未完成，可 consult 查因或 pause 等待确认。" +
        (failure.canRetry ? "确认问题已解决后，用 retry_build 和当前版本按原预检方案重试一次，direction 写明依据。" :
          failure.retried ? "已重试一次，禁止重复建板。" : "没有安全重试依据，禁止重复建板。有电路问题用 reopen_schematic。") :
        intent ? "用当前 runId、revision 和 action=reopen_schematic，将意图规则、位号和网络证据退回原理图设计者重新预检与审核。保留已有工程，不得移件绕过电气错误。" :
        padConflictRef ? `检测到 ${padConflictRef} 封装内部焊盘冲突（D004）；layout-designer 无权改元件或网表，严禁原地重试 layout-designer！请先查替代料号，再用 action=reopen_schematic 在 direction 写明替换料号与网表增量，退回原理图增量换型。` :
        next.preview ? "核对 preview 的改动、约束和预检。apply 另建并重新验证、独立审核，revise 放弃候选，consult 可先只读核实。原工程保留。" :
        canReplanEdge(next) ? "独立审核后申请修改自动板边约束。若有明确机械依据且用户允许另建布局，使用 replan_layout，direction 写明依据。保留旧工程，仅修订该接口，重新试布和审核。缺资料用 reopen_schematic，勿强移锁定件。" :
        next.canDirectRepair && !role.endsWith("reviewer") ? "主模型可自主决策：① 直接亲自调用 EDA 工具修补当前工程（如 eda_pcb_autoroute(verifyOnly=true, acknowledgePartial=true) 解除已确认保存的部分落盘锁、eda_pcb_ratlines + eda_pcb_transaction 局部补线/加散热过孔/移丝印、eda_pcb_pour 铺铜、eda_sch_polish 修图），修完后调用 action=verify_and_review 触发全量复验与独立审核；② 派工给 " + (next.stalled ? "change_strategy" : role) + " 局部返工或 consult 调查；③ 用 replan_layout 提出整体改版候选（可亲自提交 patch 或交设计者拟定）" +
          (next.resize ? "，仅改板框可用 resize_layout（" + (next.resize.canCompact ? "可省略 board 逐档试排，或" : "须") + "用 board:{widthMm,heightMm} 指定尺寸）" : "") +
          "；④ 换器件或改网表必须用 reopen_schematic（PCB 角色无权改电路），确需用户决定时 pause。" :
        next.stalled ? "当前策略无法继续。若涉及更换器件或修改网表，必须直接用 action=reopen_schematic（layout-designer 无权修改电路定稿）；否则可先 consult 调查，取得新证据或不同方法后用 change_strategy 在 direction 写明具体改变。确需用户决定时 pause。" :
        missing ? "使用当前 runId、revision 和 action=reopen_schematic，在 direction 指出位号和缺项，交选型角色核对原厂资料，保留已确认的电路。资料仍无法确认时 pause。" :
        "尚未完成。使用当前 runId、revision 和 action=" + role + " 继续，direction 简述本次增量目标。" +
        (role.endsWith("reviewer") ? "审核者独立取证，仅记录派工理由。审核前可用 revise 退回设计" +
          (next.canDirectRepair ? "；若主模型已直接修补当前工程，请用 verify_and_review 重新全量复验后再送审。" : "。") : "设计派工省略 reviewFocus（注意：PCB 角色无权改器件/网表，换料必须用 reopen_schematic）。") +
        "缺信息时 pause 询问。") }));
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
    const patch = args.patch;
    if (patch !== undefined && (args.action !== "replan_layout" || !step.canReplan ||
        !patch || typeof patch !== "object" || Array.isArray(patch))) {
      return this.report(step, "仅通用布局候选接受 patch 对象。");
    }
    let board: Record<string, unknown> | undefined;
    if (args.action === "resize_layout" && step.resize) {
      if (args.board === undefined && !step.resize.canCompact) return this.report(step, "无扩板区间，请明确指定不同的目标宽高。");
      if (args.board !== undefined) {
        if (!args.board || typeof args.board !== "object" || !("widthMm" in args.board && "heightMm" in args.board)) {
          return this.report(step, "请用 board:{widthMm,heightMm} 指定目标尺寸。");
        }
        try {
          board = amendLayoutBoard(step.resize.current, args.board);
        } catch (error) {
          return this.report(step, error instanceof Error ? error.message : "板框无效");
        }
        if (board.widthMm === step.resize.current.widthMm && board.heightMm === step.resize.current.heightMm) {
          return this.report(step, "板框尺寸未改变，不重复建板。");
        }
      }
    } else if (args.board !== undefined) return this.report(step, "仅 resize_layout 接受 board。");
    const reviewFocus = args.reviewFocus;
    const allowed = step.stage === "schematic" ? ["engineFacts", "checks", "changes", "evidence"] : ["checks", "changes", "board"];
    if (reviewFocus !== undefined && (!(args.action.endsWith("-reviewer") || args.action === "verify_and_review") || !Array.isArray(reviewFocus) ||
        reviewFocus.length > allowed.length || !reviewFocus.every(k => typeof k === "string" && allowed.includes(k)))) {
      return this.report(step, "仅审核或 verify_and_review 可指定 reviewFocus，可选 " + allowed.join("、"));
    }
    signal.throwIfAborted();
    if (args.action === "pause") return edaToolOutput(withEdaOutcome({
      runId: this.runId, revision: step.revision, status: "paused", nextRole: step.role
    }, { status: "partial", summary: "等待确认：" + direction, nextStep: "向用户说明所需信息，收到答复后沿用当前编号和版本派工。" }));
    if (args.action === "change_strategy" || args.action === "consult") {
      const key = JSON.stringify([step.stage, step.role, args.action === "consult" ? step.attempt : null, args.action, direction]);
      if (this.strategies.has(key)) return this.report(step, "该策略已使用，需新证据或新策略，否则请暂停。");
      this.strategies.add(key);
    }
    this.pending = undefined;
    try {
      await this.save("decision-" + step.revision + ".json", { role: step.role, action: args.action, direction, board: args.board, patch, reviewFocus, revision: step.revision, at: new Date().toISOString() });
      const result = await this.flow.next({ signal, direction, reviewFocus, action: args.action, ...(board ? { board } : {}),
        ...(patch ? { patch: patch as Record<string, unknown> } : {}) });
      signal.throwIfAborted();
      await this.save("checkpoint-" + (step.revision + 1) + ".json", result.value);
      let receipt: Receipt;
      if (result.done) {
        this.closed = true;
        const { usage, ...final } = result.value;
        receipt = edaToolOutput(withEdaOutcome({ runId: this.runId, ...final, designApproved: final.ok, usage: usage.at(-1) }, {
          status: final.ok ? "succeeded" : "failed",
          summary: final.ok ? "阶段审核完成" : blockedSummary("issues" in final ? final.issues : undefined),
          nextStep: final.ok ? "独立审核通过，尚待交付。核对截图、导出制造文件，再调用 eda_delivery_report 验收，投产仍须人工放行。" : "依据本轮 issues 说明阻碍和已保存的检查点，不能沿用旧轮次的板边距、线宽或把排查建议当成已证实的原因。不得绕过校验直接写板或重复建板。",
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

  isClosed() { return this.closed; }
  current() { return this.pending && this.report(this.pending); }
}
