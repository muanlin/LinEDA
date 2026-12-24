import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import type { AgentGuard, ToolRichOutput } from "lincode/sdk";
import type { EdaDeliveryReport } from "../contracts/eda.ts";
import type { ReviewBlocker } from "./role-issues.ts";
import { readAcceptances, saveAcceptance, type RoleArtifacts } from "./role-artifacts.ts";

type Data = Record<string, unknown>;
type Save = RoleArtifacts["save"];
interface Run {
  runId: string;
  session: string;
  phase: "design" | "delivery" | "accepted";
  next: string;
  projectDir?: string;
  fingerprint?: string;
  openIssues: ReviewBlocker[];
  prior: string[];
  save: Save;
}

const projectKey = (dir: string) => process.platform === "win32" ? resolve(dir).toLowerCase() : resolve(dir);

// 主模型可以选路径，只有调度器和同版交付报告能改变验收状态。
export class DesignAcceptance implements AgentGuard {
  private readonly runs = new Map<string, Run>();
  private readonly byId = new Map<string, Run>();
  private readonly projects = new Map<string, Run>();
  private readonly internal = new AsyncLocalStorage<boolean>();
  private readonly session: () => string;
  private readonly fingerprint: (dir: string) => Promise<string>;
  private readonly projectDir: (dir: string) => Promise<string>;
  private activeTurn = false;

  constructor(session: () => string, projectDir: (dir: string) => Promise<string>, fingerprint: (dir: string) => Promise<string>) {
    this.session = session;
    this.projectDir = projectDir;
    this.fingerprint = fingerprint;
  }

  async restore(root: string) {
    for (const row of await readAcceptances(root)) {
      const { runId, session, projectDir, fingerprint, phase, next, openIssues, prior } = row;
      if (typeof runId !== "string" || typeof session !== "string" || typeof next !== "string" ||
          (phase !== "design" && phase !== "delivery" && phase !== "accepted") ||
          !Array.isArray(openIssues) || !Array.isArray(prior) || !prior.every(p => typeof p === "string") ||
          openIssues.some(i => !i || typeof i.id !== "string" || typeof i.message !== "string" ||
            (i.stage !== "schematic" && i.stage !== "layout"))) throw new Error("损坏的设计验收记录");
      const run: Run = { runId, session, phase, next, openIssues, prior,
        save: (_name, data) => saveAcceptance(root, runId, data) };
      if (typeof projectDir === "string") run.projectDir = projectDir;
      if (typeof fingerprint === "string") run.fingerprint = fingerprint;
      if (phase === "design") run.next = "旧运行已中断。使用已审核定稿 resumeId 或未审草稿 draftId 重新派工，保留原工程。";
      this.runs.set(session, run);
      this.index(run);
    }
  }

  private index(run: Run) {
    this.byId.set(run.runId, run);
    for (const dir of run.prior) this.projects.set(projectKey(dir), { ...run, phase: "design", next: "旧版没有当前审核结论。" });
    if (run.projectDir) this.projects.set(projectKey(run.projectDir), run);
  }

  beginTurn() { this.activeTurn = false; }
  issuesFor(id: string) {
    return this.byId.get(id)?.openIssues ?? [];
  }
  forget(session: string) { this.runs.delete(session); }
  current() { return this.runs.get(this.session()); }
  pending() {
    const run = this.current();
    return this.activeTurn && run && run.phase !== "accepted" ? "整板任务尚未验收。" + run.next : undefined;
  }
  execute<T>(action: () => Promise<T>) { return this.internal.run(true, action); }

  start(store: Pick<RoleArtifacts, "id" | "save">, openIssues: ReviewBlocker[]) {
    this.activeTurn = true;
    const run: Run = { session: this.session(), runId: store.id, phase: "design",
      next: "等待设计与独立审核。", prior: [], openIssues, save: store.save };
    this.runs.set(run.session, run);
    this.index(run);
  }

  private async persist(run: Run) {
    const { save, ...state } = run;
    await save("acceptance.json", { ...state, updated: Date.now() });
  }

  async record(result: ToolRichOutput) {
    const run = this.current();
    const data = JSON.parse(result.output) as Data;
    if (!run || data.runId !== run.runId || run.phase !== "design") return result;
    const pausedOrFailed = data.status === "paused" || data.ok === false;
    this.activeTurn = !pausedOrFailed;
    if (Array.isArray(data.openIssues)) run.openIssues = data.openIssues;
    if (typeof data.projectDir === "string") {
      const next = data.projectDir;
      if (run.projectDir && run.projectDir !== next) {
        run.prior.push(run.projectDir);
      }
      run.projectDir = next;
      this.index(run);
    }
    const outcome = data.outcome as Data;
    const approved = data.stage === "completed" && data.ok === true && !run.openIssues.length;
    if (approved && run.projectDir) {
      const digest = await this.fingerprint(run.projectDir);
      if (data.fingerprint !== digest) throw new Error("审核工程已变化，须重新审核");
      run.fingerprint = digest;
      run.phase = "delivery";
      run.next = "独立审核已通过。核对画布，调用 eda_export_mfg 后用 eda_delivery_report 验收当前版本。";
    } else {
      const target = typeof data.revision === "number" ? "runId=" + run.runId + " revision=" + data.revision + " " : "";
      run.next = target + (data.status === "paused" || data.ok === false ? String(outcome.summary) :
        (data.status === "needs_decision" && outcome.summary ? String(outcome.summary) + "。" : "") +
        "继续 eda_design_workflow。" + String(outcome.nextStep));
      if (run.openIssues.length) run.next += " 未结项：" + run.openIssues.map(i => i.id + " " + i.message.slice(0, 180)).join("；").slice(0, 750);
    }
    await this.persist(run);
    return result;
  }

  async check(run: Run) {
    if (!run.projectDir || !run.fingerprint || run.phase === "design") return run.next;
    if (await this.fingerprint(run.projectDir).catch(() => undefined) !== run.fingerprint) {
      run.phase = "design";
      run.next = "工程与独立审核版本不符，禁止沿用旧结论。核对改动后重新设计和审核。";
      await this.persist(run);
      return run.next;
    }
    return undefined;
  }

  async forProject(dir: string) {
    const actual = await this.projectDir(dir);
    const run = this.projects.get(projectKey(actual));
    const active = this.current();
    if (active && active.phase !== "accepted" && active !== run) throw new Error("当前工作流尚未通过此工程的独立审核。" + active.next);
    if (run) {
      if (run.projectDir && projectKey(run.projectDir) === projectKey(actual)) this.runs.set(this.session(), run);
      const problem = await this.check(run);
      if (problem) throw new Error(problem);
    }
    return run;
  }

  async delivery(report: Pick<EdaDeliveryReport, "projectDir" | "ok" | "releaseStatus" | "blockers">) {
    const run = await this.forProject(report.projectDir);
    if (!run) return;
    const ok = report.ok && report.releaseStatus === "review-pending" && !report.blockers?.length;
    const next = ok ? "交付校验通过，投产仍须人工放行。" :
      "交付阻塞：" + (report.blockers?.join("；") || "验证证据不足") + "。补齐后重新运行 eda_delivery_report。";
    await this.persist({ ...run, phase: ok ? "accepted" : "delivery", next });
    run.phase = ok ? "accepted" : "delivery";
    run.next = next;
  }

  async beforeTool(name: string, args: Readonly<Data>) {
    if (this.internal.getStore()) return;
    const run = this.current();
    if (name === "eda_design_workflow") { this.activeTurn = true; return; }
    if (name.startsWith("eda_") && run && run.phase !== "accepted") this.activeTurn = true;
    if (name === "eda_export_mfg" || name === "eda_delivery_report") {
      this.activeTurn = true;
      try {
        const target = await this.forProject(String(args.projectDir));
        if (target) {
          if (name === "eda_delivery_report" && args.designSpec !== undefined) return "整板验收只能读取本版工程定稿。";
          if (target.phase !== "accepted") {
            target.phase = "delivery";
            target.next = "等待当前版本的完整交付报告。";
            await this.persist(target);
          }
        }
      } catch (err) { return err instanceof Error ? err.message : "工程未通过独立审核"; }
    }
    if (run && name === "update_plan" && Array.isArray(args.steps) && args.steps.every(s => s?.status === "done" || s?.status === "skipped")) {
      this.activeTurn = true;
      return run.phase === "accepted" ? this.check(run) : this.pending();
    }
    if (name === "eda_pcb_ratlines" || (args.action === "get" && (name === "eda_pcb_rules" || name === "eda_pcb_stackup"))) return;
    if (!/^eda_(pcb_|sch_|design_plan$|project_(build|copy|retry_publish)|route_design$|cli_invoke$)/.test(name)) return;
    // 只读预检、dryRun 或 verifyOnly 不修改磁盘工程，不改变审核版本状态。
    if (name === "eda_design_plan" || args.dryRun === true || (name === "eda_pcb_autoroute" && args.verifyOnly === true)) return;
    let protectedRun = run;
    if ((!run || run.phase === "accepted") && this.projects.size && typeof args.projectDir === "string") {
      const actual = await this.projectDir(args.projectDir);
      protectedRun = this.projects.get(projectKey(actual));
    }
    if (!protectedRun) return;
    if (!run) this.runs.set(this.session(), protectedRun);
    this.activeTurn = true;
    // 允许主模型直接调用任意 EDA 工具修补工程；一旦修改，立即将已审核/已验收状态重置为待复审，确保不能跳过独立审核与交付验收。
    if (protectedRun.phase !== "design") {
      protectedRun.phase = "design";
      delete protectedRun.fingerprint;
      protectedRun.next = `主模型已直接修改工程，须先通过 eda_design_workflow(runId='${protectedRun.runId}', action='verify_and_review', direction='说明改动') 复核并通过独立审核，再导出制造与交付验收。`;
      await this.persist(protectedRun);
    }
    return;
  }
}
