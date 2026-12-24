import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ModelProvider, ModelRequest, ModelResponse, ToolExecutor, ToolDefinition } from "lincode/sdk";
import { SubagentServiceKey, ModeServiceKey, ModelProviderKey, ToolExecutorKey } from "lincode/sdk";
import { createRoleArtifacts, schematicDigest } from "../../src/eda/workflow/role-artifacts.ts";
import { designStages, runDesignRoles } from "../../src/eda/workflow/role-design.ts";
import { DesignDispatch } from "../../src/eda/workflow/design-dispatch.ts";
import { DesignAcceptance } from "../../src/eda/workflow/acceptance.ts";
import { projectQuery, referenceQuery } from "../../src/eda/shared/role-query.ts";
import edaEprj3Plugin from "../../src/eda/plugins/eprj3.ts";
import edaVerifyPlugin from "../../src/eda/plugins/verify.ts";
import edaWorkflowPlugin from "../../src/eda/plugins/workflow.ts";
import { APP_ROOT, startEdaTestRuntime } from "../helpers/eda-runtime.ts";

const design = { projectName: "role-test", board: { widthMm: 40, heightMm: 30, layers: 2 },
  components: [{ ref: "R1", value: "1k", symbol: "RES", footprint: "R0603" },
    { ref: "R2", value: "1k", symbol: "RES", footprint: "R0603" }],
  nets: { N1: ["R1.1", "R2.1"], GND: ["R1.2", "R2.2"] },
  sch: { place: [], wires: [], flags: [], autoWire: true } };
const review = { approved: true, issues: [] };
const layout = { pcb: { place: [], autoPlace: { trackRules: [{ name: "default", nets: ["N1", "GND"], minMil: 8, defaultMil: 10 }] } }, decisions: ["布局"] };

function services(replies: unknown[]) {
  const requests: ModelRequest[] = [];
  const calls: string[] = [];
  const model: ModelProvider = { name: "offline", async complete(request) {
    requests.push(request);
    const reply = replies.shift();
    if (reply === undefined) throw new Error("Unexpected model request");
    if (typeof reply === "object" && reply !== null && "finishReason" in reply) return reply as ModelResponse;
    return { content: JSON.stringify(reply), finishReason: "stop" };
  } };
  const outputs: Record<string, unknown> = { eda_design_plan: { ok: true, planId: "p" },
    eda_project_build: { ok: true, written: true, projectDir: "output/test" }, eda_verify_netlist: { ok: true },
    eda_verify_erc: { ok: true, errorCount: 0 }, eda_route_design: { ok: true }, eda_verify_all: { ok: true },
    eda_pcb_ratlines: { ok: true, total: 0 }, eda_client_drc: { ok: true, errorCount: 0 } };
  const executor: ToolExecutor = { async execute(call) {
    calls.push(call.name);
    return { callId: call.id, toolName: call.name, ok: true, output: JSON.stringify(outputs[call.name]) };
  } };
  return { model, executor, requests, calls, registry: { list: () => [] }, signal: new AbortController().signal };
}

test("发布前保存失败保留预检方案，调查和暂停不触发写入，显式重试一次后仍需独立审核", async () => {
  for (const recovered of [true, false]) {
    const f = services([layout, "检查保存回执", review]);
    const error = "原理图 客户端最终保存失败：原理图 保存返回 false：P1";
    const execute = f.executor.execute.bind(f.executor);
    const plans: unknown[] = [];
    f.executor.execute = async (call, signal) => {
      const result = await execute(call, signal);
      if (call.name !== "eda_project_build") return result;
      plans.push(JSON.parse(call.rawArguments));
      if (plans.length > 1 && recovered) return result;
      return { ...result, ok: false, executed: true, outcome: { version: 1, status: "failed",
        category: "business", retryAdvice: "correct-input", message: error },
        output: JSON.stringify({ ok: false, written: false, error, outcome: { code: "client-save-failed" } }) };
    };
    const save = async () => {};
    const gate = new DesignAcceptance(() => "s", async dir => dir, async () => "v");
    gate.start({ id: "id", save }, []);
    const d = new DesignDispatch("id", designStages({ ...f, brief: "保存测试", fingerprint: async () => "v",
      resume: { design, decisions: ["定稿"] } }), save);
    const send = async (revision: number, action: string) => JSON.parse((await gate.record(await d.dispatch({
      runId: "id", revision, action, direction: "核查客户端状态" }, f.signal))).output);
    await d.start();
    const stopped = await send(1, "layout-designer");
    assert.equal(stopped.status, "needs_decision");
    assert.match(stopped.outcome.summary, /保存返回 false：P1/);
    assert.match(gate.pending() ?? "", /保存返回 false：P1/);
    assert.ok(stopped.actions.includes("retry_build"));
    assert.ok(!stopped.actions.includes("verify_and_review"));
    assert.equal((await send(2, "pause")).status, "paused");
    assert.ok((await send(2, "layout-designer")).correction);
    const investigated = await send(2, "consult");
    assert.equal(investigated.revision, 3);
    assert.equal(plans.length, 1);
    const retried = await send(3, "retry_build");
    assert.deepEqual(await send(3, "retry_build"), retried);
    if (recovered) {
      assert.equal(retried.nextRole, "layout-reviewer");
      assert.ok(f.calls.includes("eda_verify_erc") && f.calls.includes("eda_verify_netlist"));
      assert.equal((await send(4, "layout-reviewer")).designApproved, true);
    } else {
      assert.ok(!retried.actions.includes("retry_build"));
      assert.ok((await send(4, "retry_build")).correction);
      assert.ok(!f.calls.includes("eda_route_design"));
    }
    assert.deepEqual(plans, [{ planId: "p" }, { planId: "p" }]);
    assert.equal(f.calls.filter(name => name === "eda_design_plan").length, 1);
  }
});

test("旧版构建错误只有 written=false 时保留查因入口，不能据此重建", async () => {
  const f = services([layout]);
  const execute = f.executor.execute.bind(f.executor);
  f.executor.execute = async (call, signal) => {
    const result = await execute(call, signal);
    return call.name === "eda_project_build" ? { ...result, output: JSON.stringify({
      ok: false, written: false, error: "原理图 客户端最终保存失败：原理图 保存返回 false：P1"
    }) } : result;
  };
  const d = new DesignDispatch("id", designStages({ ...f, brief: "测试",
    resume: { design, decisions: ["定稿"] } }), async () => {});
  await d.start();
  const result = await d.dispatch({ runId: "id", revision: 1, action: "layout-designer", direction: "预检" }, f.signal);
  const body = JSON.parse(result.output);
  assert.equal(body.status, "needs_decision");
  assert.deepEqual(body.actions, ["consult", "reopen_schematic", "pause"]);
  assert.match(body.outcome.summary, /保存返回 false：P1/);
});

test("写入状态未知或另存失败仍终止工作流并展示原始错误", async () => {
  for (const pending of [false, true]) {
    const f = services([layout]);
    const execute = f.executor.execute.bind(f.executor);
    f.executor.execute = async (call, signal) => {
      const result = await execute(call, signal);
      if (call.name !== "eda_project_build" && call.name !== "eda_project_retry_publish") return result;
      return { ...result, output: JSON.stringify(pending && call.name === "eda_project_build" ?
        { ok: false, written: false, stageDir: "stage", outcome: { code: "publish-pending" } } :
        { ok: false, error: "原始错误 P1", outcome: { code: "client-save-failed" } }) };
    };
    const d = new DesignDispatch("id", designStages({ ...f, brief: "测试",
      resume: { design, decisions: ["定稿"] } }), async () => {});
    await d.start();
    const result = await d.dispatch({ runId: "id", revision: 1, action: "layout-designer", direction: "预检" }, f.signal);
    assert.equal(result.outcome?.stopToolCalls, true);
    assert.match(JSON.parse(result.output).outcome.summary, /原始错误 P1/);
    assert.equal(d.current(), undefined);
    assert.equal(f.calls.filter(name => name === "eda_project_build").length, 1);
    assert.equal(f.calls.includes("eda_project_retry_publish"), pending);
  }
});

test("局部返工后独立审核遗漏阻断项会收到纠正，必须按编号提交证据", async () => {
  const issue = { severity: "blocker", code: "FIXTURE", ref: "R1", message: "须补夹具间距实测" };
  const f = services([layout, { approved: false, issues: [issue] },
    { operations: [{ op: "add_via", net: "GND", xMil: 120, yMil: 120, holeMil: 12, diameterMil: 24 }] },
    review, { ...review, resolutions: [{ id: "layout-2-1", evidence: "本版夹具边界间距实测 80 mil" }] }]);
  const execute = f.executor.execute.bind(f.executor);
  f.executor.execute = async (call, signal) => {
    const result = await execute(call, signal);
    return call.name === "eda_pcb_transaction" ? { ...result, output: JSON.stringify({ ok: true, saved: true }) } : result;
  };
  const dispatch = new DesignDispatch("id", designStages({ ...f, brief: "工装适配",
    resume: { design, decisions: ["定稿"] }, fingerprint: async () => "v" }), async () => {});
  const send = async (revision: number, action: string) => JSON.parse((await dispatch.dispatch({
    runId: "id", revision, action, direction: "按当前工程重新确认" }, f.signal)).output);
  await dispatch.start();
  await send(1, "layout-designer");
  const rejected = await send(2, "layout-reviewer");
  assert.equal(rejected.outcome.status, "partial");
  const revised = await send(3, "layout-designer");
  assert.deepEqual(revised.openIssues, rejected.openIssues);
  assert.equal(revised.openIssues[0].id, "layout-2-1");
  const done = await send(4, "layout-reviewer");
  assert.equal(done.designApproved, true);
  assert.equal(done.fingerprint, "v");
  assert.deepEqual(done.openIssues, []);
  assert.match(JSON.stringify(f.requests.at(-1)), /未提交复核依据/);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-2)), /须补夹具间距实测/);
});

test("审核期间工程指纹发生变化时不生成布局定稿", async () => {
  const f = services([layout, review]);
  let version = 0;
  const saved: string[] = [];
  const result = await runDesignRoles({ ...f, brief: "传感器", resume: { design, decisions: ["定稿"] },
    fingerprint: async () => String(++version), save: async name => { saved.push(name); } });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result), /工程版本变化/);
  assert.ok(!saved.includes("layout-final.json"));
});

test("未知问题按需委派注册查询，主模型组合改版并核准，提交前不动原板且独立复审", async () => {
  const diagnose = "eda_fixture_probe";
  const query = (name: string, projectDir?: string) => ({ content: "", finishReason: "tool_calls",
    toolCalls: [{ name, id: name + String(projectDir), rawArguments: JSON.stringify({ projectDir }) }] });
  const f = services([layout, { approved: false, issues: ["工装夹爪与外圈零件冲突"] },
    query(diagnose, "output/other"), query(diagnose), query("eda_fixture_reference"),
    { content: "调查记录：夹持占用 70 mil，建议增大自动布局边距", finishReason: "stop" }, review]);
  const define = (name: string, metadata: ToolDefinition["metadata"]): ToolDefinition => ({
    name, metadata, description: name, parameters: { type: "object", properties: {} }, async execute() { throw new Error("只允许经执行器查询"); }
  });
  const registry = { list: () => [define(diagnose, projectQuery), define("eda_fixture_reference", referenceQuery),
    define("eda_write", {}), define("file_read", { readOnly: true })] };
  const execute = f.executor.execute.bind(f.executor);
  f.executor.execute = async (call, signal) => {
    const result = await execute(call, signal);
    const args = JSON.parse(call.rawArguments);
    if (call.name === diagnose) assert.equal(args.projectDir, "output/test");
    if (call.name.startsWith("eda_fixture_")) return { ...result, output: "实测 70 mil" };
    if (call.name === "eda_design_plan" && args.design.pcb.autoPlace.marginMil === 80) {
      assert.equal(args.design.pcb.autoPlace.clearanceMil, 30);
      assert.deepEqual(args.design.pcb.autoPlace.trackRules, layout.pcb.autoPlace.trackRules);
      return { ...result, output: JSON.stringify({ ok: true, planId: "fixture-plan" }) };
    }
    if (call.name === "eda_project_build" && args.planId !== "p") {
      assert.deepEqual(args, { planId: "fixture-plan" });
      return { ...result, output: JSON.stringify({ ok: true, written: true, projectDir: "output/new" }) };
    }
    return result;
  };
  const dispatch = new DesignDispatch("id", designStages({ ...f, registry, brief: "工装适配", resume: { design, decisions: ["定稿"] } }), async () => {});
  const send = async (revision: number, action: string, patch?: unknown) => JSON.parse((await dispatch.dispatch({
    runId: "id", revision, action, patch, direction: action === "consult" ? "查夹持范围" : "保持机械与电气要求" }, f.signal)).output);
  assert.deepEqual(JSON.parse((await dispatch.start()).output).queries, ["eda_fixture_reference"]);
  await send(1, "layout-designer");
  const rejected = await send(2, "layout-reviewer");
  const investigation = await send(3, "consult");
  assert.deepEqual(investigation.investigation.calls, [diagnose, "eda_fixture_reference"]);
  assert.equal(investigation.attempt, rejected.attempt);
  assert.equal(investigation.report, rejected.report);
  assert.match(investigation.investigation.answer, /70 mil/);
  assert.deepEqual(f.requests[2]?.tools?.map(t => t.name), [diagnose, "eda_fixture_reference"]);
  assert.equal(f.calls.filter(n => n === diagnose).length, 1);
  const patch = { autoPlace: { marginMil: 80, clearanceMil: 30 } };
  const next = await send(4, "replan_layout", patch);
  assert.deepEqual(next.preview.patch, patch);
  assert.equal(f.calls.filter(n => n === "eda_project_build").length, 1);
  assert.equal((await send(5, "layout-reviewer")).revision, 5);
  assert.equal((await send(5, "apply")).nextRole, "layout-reviewer");
  assert.equal((await send(5, "apply")).nextRole, "layout-reviewer");
  assert.equal(f.calls.filter(n => n === "eda_project_build").length, 2);
  const done = await send(6, "layout-reviewer");
  assert.equal(done.ok, true);
  assert.equal(done.projectDir, "output/new");
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /查夹持范围|调查记录/);
  assert.equal(f.calls.filter(n => n === "eda_verify_all").length, 2);
});

test("委派改版不能松绑既有约束，预检候选可退回，原板保持可用", async () => {
  const fixed = { ref: "R1", locked: true, xMil: 230, yMil: 100 };
  const pcb = { ...layout.pcb, place: [fixed], autoPlace: { ...layout.pcb.autoPlace, routeClearanceMil: 8 } };
  const f = services([{ pcb, decisions: ["布局"] }, { approved: false, issues: ["新工装需要验证"] },
    { patch: { autoPlace: { marginMil: 80 } }, decisions: ["预留空间"] }]);
  const dispatch = new DesignDispatch("id", designStages({ ...f, brief: "测试", resume: { design, decisions: ["定稿"] } }), async () => {});
  let revision = 1;
  const send = async (action: string, patch?: unknown) => JSON.parse((await dispatch.dispatch({
    runId: "id", revision: revision++, action, patch, direction: "评估候选" }, f.signal)).output);
  await dispatch.start();
  await send("layout-designer");
  await send("layout-reviewer");
  for (const patch of [{ place: [] }, { autoPlace: { routeClearanceMil: 2 } }, { autoPlace: { trialRoute: false } },
    { autoPlace: { trackRules: [] } }, { nets: {} }, { board: { layers: 4 } }, { place: [fixed] }]) {
    const failed = await send("replan_layout", patch);
    assert.equal(failed.preview, undefined);
    assert.equal(failed.projectDir, "output/test");
  }
  assert.equal(f.calls.filter(n => n === "eda_design_plan").length, 1);
  const candidate = await send("replan_layout");
  assert.ok(candidate.actions.includes("apply"));
  const declined = await send("revise");
  assert.equal(declined.projectDir, "output/test");
  assert.ok(!declined.actions.includes("apply"));
  assert.equal(f.calls.filter(n => n === "eda_project_build").length, 1);
});

test("原理图设计者缺证据时可交还派工并重新设计，调查不进入审核历史", async () => {
  const f = services([{ blocked: "缺少封装证据" }, { content: "调查建议采用候选二", finishReason: "stop" },
    { design, decisions: ["定稿"] }, review]);
  const dispatch = new DesignDispatch("id", designStages({ ...f, brief: "测试" }), async () => {});
  const send = async (revision: number, action: string) => JSON.parse((await dispatch.dispatch({
    runId: "id", revision, action, direction: "按新的证据处理" }, f.signal)).output);
  await dispatch.start();
  assert.equal((await send(1, "schematic-designer")).status, "needs_decision");
  assert.match((await send(2, "consult")).investigation.answer, /候选二/);
  assert.equal((await send(3, "change_strategy")).nextRole, "schematic-reviewer");
  assert.equal((await send(4, "schematic-reviewer")).stage, "layout");
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /候选二/);
});

test("布局缺少机械资料时明确派回选型查证，不编造口面或写工程", async () => {
  const f = services([{ needsMechanicalEvidence: "X9 缺口面尺寸" }]);
  const flow = designStages({ ...f, brief: "测试", resume: { design, decisions: ["定稿"] } });
  const dispatch = new DesignDispatch("test", flow, async () => {});
  const initial = JSON.parse((await dispatch.start()).output);
  const receipt = await dispatch.dispatch({ runId: "test", revision: initial.revision,
    action: "layout-designer", direction: "按约束放置" }, f.signal);
  assert.match(JSON.parse(receipt.output).outcome.nextStep, /reopen_schematic/);
  assert.match(receipt.output, /X9 缺口面尺寸/);
  assert.deepEqual(f.calls, []);
});

test("审核后主模型可直接或在局部返工受阻后试排更小板框，保留规则并独立复审", async () => {
  for (const localFirst of [false, true]) {
    const pcb = { ...layout.pcb, place: [{ ref: "R1", locked: true, xMil: 120, yMil: 90 }],
      autoPlace: { ...layout.pcb.autoPlace, proximity: [{ ref: "R1", nearRef: "R2", maxDistanceMil: 300 }] } };
    const f = services([{ ...layout, pcb, board: { widthMm: 64, heightMm: 42 } },
      { approved: false, issues: ["板框过大，复核紧凑性"] },
      ...(localFirst ? [{ blocked: "局部操作无法改板框" }] : []), review]);
    const plans: typeof design[] = [];
    const execute = f.executor.execute.bind(f.executor);
    f.executor.execute = async (call, signal) => {
      const result = await execute(call, signal);
      const args = JSON.parse(call.rawArguments);
      if (call.name === "eda_design_plan") {
        plans.push(args.design);
        if (plans.length === 1) return result;
        assert.deepEqual(args.design.pcb, { ...pcb, autoPlace: { ...pcb.autoPlace, compactBoard: true, trialRoute: true } });
        assert.deepEqual(args.design.nets, design.nets);
        return { ...result, output: JSON.stringify(plans.length === 2 ? { ok: false, errors: [{ code: "PRE018" }] } :
          { ok: true, planId: "small", board: { widthMm: 43, heightMm: 31 } }) };
      }
      if (call.name !== "eda_project_build" || plans.length === 1) return result;
      assert.deepEqual(args, { planId: "small" });
      return { ...result, output: JSON.stringify({ ok: true, written: true, projectDir: "output/small" }) };
    };
    const dispatch = new DesignDispatch("id", designStages({ ...f, brief: "尽量紧凑", resume: { design, decisions: ["定稿"] } }), async () => {});
    const send = async (revision: number, action: string, board?: unknown) => JSON.parse((await dispatch.dispatch({
      runId: "id", revision, action, board, direction: "在机械限制内缩小板框" }, f.signal)).output);
    await dispatch.start();
    assert.equal((await send(1, "resize_layout")).revision, 1);
    await send(1, "layout-designer");
    const rejected = await send(2, "layout-reviewer");
    assert.ok(rejected.actions.includes("resize_layout"));
    assert.equal(rejected.resize.canCompact, true);
    if (localFirst) {
      const blocked = await send(3, "layout-designer");
      assert.match(blocked.report, /local-repair-blocked/);
      assert.equal(blocked.status, "needs_decision");
      assert.ok(blocked.actions.includes("resize_layout"));
      assert.ok(blocked.actions.includes("change_strategy"));
    }
    const rev = localFirst ? 4 : 3;
    for (const board of [{ widthMm: 44, heightMm: 32, layers: 4 }, { widthMm: 64, heightMm: 42 }]) {
      assert.equal((await send(rev, "resize_layout", board)).revision, rev);
    }
    const ready = await send(rev, "resize_layout");
    assert.equal(ready.nextRole, "layout-reviewer");
    assert.deepEqual(plans.map(p => p.board.widthMm), [64, 40, 44]);
    assert.deepEqual(JSON.parse(ready.report).boardTrials, [
      { widthMm: 40, heightMm: 30, ok: false, codes: ["PRE018"] },
      { widthMm: 43, heightMm: 31, ok: true, codes: [] }]);
    assert.equal((await send(rev + 1, "layout-reviewer")).projectDir, "output/small");
    assert.match(f.requests.at(-1)!.messages.at(-1)!.content, /"currentBoard":\{"widthMm":43,"heightMm":31/);
    assert.match(f.requests.at(-1)!.messages.at(-1)!.content, /预检确定板框 43×31 mm/);
    assert.equal(f.calls.filter(c => c === "eda_route_design").length, 2);
    assert.equal(f.calls.includes("eda_pcb_transaction"), false);
  }
});

test("未写入的局部返工受阻后向主模型交还控制，禁止直接跳过检查或重建", async () => {
  const f = services([layout, { blocked: "当前走线方案不可行" }]);
  const execute = f.executor.execute.bind(f.executor);
  f.executor.execute = async (call, signal) => {
    const result = await execute(call, signal);
    return call.name === "eda_verify_all" ? { ...result, output: JSON.stringify({ ok: false, errorCount: 1 }) } : result;
  };
  const dispatch = new DesignDispatch("id", designStages({ ...f, brief: "补线", resume: { design, decisions: ["定稿"] } }), async () => {});
  await dispatch.start();
  const send = (revision: number) => dispatch.dispatch({ runId: "id", revision, action: "layout-designer", direction: "核对走线" }, f.signal);
  await send(1);
  const result = await send(2);
  assert.ok(!result.outcome?.stopToolCalls);
  assert.deepEqual(JSON.parse(result.output).actions, ["change_strategy", "verify_and_review", "consult", "replan_layout", "reopen_schematic", "pause"]);
  assert.equal(f.calls.includes("eda_pcb_transaction"), false);
});

test("重排预检失败不触碰原板，可明确指定新目标，不能更改层数或重复建板", async () => {
  const f = services([layout, { approved: false, issues: ["修改板框"] }, { approved: false, issues: ["再次核对"] }]);
  const execute = f.executor.execute.bind(f.executor);
  f.executor.execute = async (call, signal) => {
    const result = await execute(call, signal);
    if (call.name === "eda_design_plan") {
      const { board, pcb } = JSON.parse(call.rawArguments).design;
      if (board.widthMm === 28) return { ...result, output: JSON.stringify({ ok: false, errors: [{ code: "PRE018" }] }) };
      if (board.widthMm === 32) assert.equal(pcb.autoPlace.compactBoard, false);
    }
    if (call.name !== "eda_project_build" || f.calls.filter(c => c === call.name).length < 2) return result;
    return { ...result, output: JSON.stringify({ ok: true, written: true, projectDir: "output/new" }) };
  };
  const dispatch = new DesignDispatch("id", designStages({ ...f, brief: "尺寸可调", resume: { design, decisions: ["定稿"] } }), async () => {});
  const send = async (revision: number, action: string, widthMm?: number) => JSON.parse((await dispatch.dispatch({
    runId: "id", revision, action, ...(widthMm ? { board: { widthMm, heightMm: 25 } } : {}), direction: "按指定尺寸复核" }, f.signal)).output);
  await dispatch.start();
  await send(1, "layout-designer");
  await send(2, "layout-reviewer");
  assert.equal((await send(3, "resize_layout")).revision, 3);
  const failed = await send(3, "resize_layout", 28);
  assert.equal(failed.projectDir, "output/test");
  assert.ok(failed.actions.includes("resize_layout"));
  assert.equal(f.calls.filter(c => c === "eda_project_build").length, 1);
  assert.equal((await send(4, "resize_layout", 32)).projectDir, "output/new");
  assert.equal((await send(5, "layout-reviewer")).actions.includes("resize_layout"), false);
});

test("审核后移动锁定接口不执行事务，自动落点可经明确派工重新预检并另建布局", async () => {
  const ref = "X7";
  const port = { ref, footprint: "SOCKET", value: "卧贴插座", ncPins: ["5", "6"],
    customPads: [-20, 20, -80, 80].map((x, i) => ({ number: ["1", "2", "5", "6"][i], x,
      y: i < 2 ? 40 : -60, width: i < 2 ? 20 : 40, height: 40 })),
    footprintBBox: { minX: -100, minY: -80, maxX: 100, maxY: 60 } };
  const resume = { design: { ...design, components: [port] }, decisions: ["侧插"] };
  for (const fixed of [true, false]) {
    const place = fixed ? [{ ref, locked: true, xMil: 500, yMil: 96 }] : [];
    const proposal = { ...layout, pcb: { ...layout.pcb, place, edgeAccess: [{ ref, edge: "bottom" }] } };
    const f = services([proposal, { approved: false, issues: ["PCB_EDGE_ACCESS X7 核对板边"] },
      { operations: [{ op: "move_component", ref, angle: 90 }, { op: "add_track" }] },
      { patch: { edgeAccess: [{ ref, edge: "bottom" }] }, decisions: ["重复"] },
      { patch: { edgeAccess: [{ ref, edge: "right" }] }, decisions: ["调整开口边"] }, review]);
    const plans: unknown[] = [];
    const execute = f.executor.execute.bind(f.executor);
    f.executor.execute = async (call, signal) => {
      if (call.name === "eda_design_plan") plans.push(JSON.parse(call.rawArguments).design.pcb.edgeAccess);
      const result = await execute(call, signal);
      if (call.name !== "eda_project_build") return result;
      assert.deepEqual(JSON.parse(call.rawArguments), { planId: "p" });
      return { ...result, output: JSON.stringify({ ok: true, written: true, projectDir: "output/test-" + plans.length }) };
    };
    const dispatch = new DesignDispatch("id", designStages({ ...f, brief: "侧插", resume }), async () => {});
    await dispatch.start();
    const send = async (revision: number, action: string) => JSON.parse((await dispatch.dispatch({
      runId: "id", revision, action, direction: "按机械图核对侧插方向，保留已有工程" }, f.signal)).output);
    await send(1, "layout-designer");
    const edge = { ref, edge: "bottom", mouthXMil: 0, mouthYMil: -80, outwardAngle: 270, maxInsetMil: 20 };
    assert.deepEqual(plans, [[edge]]);
    await send(2, "layout-reviewer");
    assert.match(f.requests[1]!.messages.at(-1)!.content, /"connectorDirections".*"pad-geometry"/);
    const blocked = await send(3, "layout-designer");
    assert.equal(blocked.actions.includes("replan_layout"), !fixed);
    assert.match(blocked.report, /locked-edge/);
    assert.equal(f.calls.includes("eda_pcb_transaction"), false);
    const retry = await send(4, "replan_layout");
    assert.equal(plans.length, 1);
    if (fixed) { assert.equal(retry.revision, 4); continue; }
    assert.match(retry.report, /不能重复建板/);
    assert.equal((await send(5, "layout-designer")).nextRole, "layout-reviewer");
    assert.deepEqual(plans, [[edge], [{ ...edge, edge: "right" }]]);
    assert.equal((await send(6, "layout-reviewer")).projectDir, "output/test-2");
    assert.equal(f.calls.filter(c => c === "eda_route_design").length, 2);
  }
});

test("冻结后设计意图出错只能退回电路或暂停，禁止布局角色重建和布线", async () => {
  for (const tool of ["eda_design_plan", "eda_verify_netlist"]) {
    const f = services([layout]);
    const execute = f.executor.execute.bind(f.executor);
    f.executor.execute = async (call, signal) => {
      const receipt = await execute(call, signal);
      const issue = tool === "eda_design_plan" ? { errors: [{ code: "PRE023", message: "I002 C7" }] } :
        { errorCount: 1, findings: [{ gate: "intent", severity: "error", code: "I002", message: "C7" }] };
      return call.name !== tool ? receipt : { ...receipt, output: JSON.stringify({ ok: false, ...issue }) };
    };
    const flow = designStages({ ...f, brief: "测试", resume: { design, decisions: ["定稿"] } });
    const dispatch = new DesignDispatch("test", flow, async () => {});
    await dispatch.start();
    const receipt = await dispatch.dispatch({ runId: "test", revision: 1, action: "layout-designer", direction: "试布" }, f.signal);
    const result = JSON.parse(receipt.output);
    assert.deepEqual(result.actions, ["reopen_schematic", "pause"]);
    assert.match(result.report, /I002/);
    assert.match(result.outcome.nextStep, /reopen_schematic/);
    assert.equal(result.projectDir, tool === "eda_design_plan" ? undefined : "output/test");
    assert.equal(f.calls.includes("eda_route_design"), false);
    assert.equal(f.calls.filter(c => c === "eda_project_build").length, tool === "eda_design_plan" ? 0 : 1);
  }
});

test("资料格式错误可只替换证据，网表阻断时摘要携带首个错误且不布线", async () => {
  const evidence = [{ ref: "R1", sourceUrl: "https://example.org/r", locator: "1", finding: "1k" }];
  const f = services([{ design, decisions: ["选型"] }, { evidence }, review, layout]);
  const execute = f.executor.execute.bind(f.executor);
  let plans = 0;
  f.executor.execute = async (call, signal) => {
    const result = await execute(call, signal);
    if (call.name === "eda_design_plan") {
      if (++plans === 1) return { ...result, output: JSON.stringify({ ok: false, error: "design.evidence[1] 需要已声明的器件位号和 HTTPS 资料地址" }) };
      if (plans === 2) assert.deepEqual(JSON.parse(call.rawArguments).design, { ...design, evidence, schematicOnly: true });
    }
    if (call.name === "eda_verify_netlist") return { ...result, output: JSON.stringify({ ok: false,
      findings: [{ severity: "warning", message: "提醒" }, { severity: "error", code: "N002", message: "U3.2 网表不一致" }] }) };
    return result;
  };
  const dispatch = new DesignDispatch("test", designStages({ ...f, brief: "测试" }), async () => {});
  await dispatch.start();
  for (const [index, action] of ["schematic-designer", "schematic-designer", "schematic-reviewer", "layout-designer"].entries()) {
    const result = await dispatch.dispatch({ runId: "test", revision: index + 1, action, direction: "执行" }, f.signal);
    if (index === 3) {
      assert.equal(result.outcome?.stopToolCalls, true);
      assert.match(result.outcome?.message ?? "", /N002 U3\.2/);
    }
  }
  assert.equal(plans, 3);
  assert.ok(!f.calls.includes("eda_route_design"));
});

test("落盘待核对不强杀工作流：证据交回主模型决策，主模型修补后可通过 verify_and_review 完成独立审核", async () => {
  const f = services([{ design, decisions: ["电路"] }, review, layout, review]);
  const execute = f.executor.execute.bind(f.executor);
  f.executor.execute = async (call, signal) => {
    const result = await execute(call, signal);
    if (call.name !== "eda_route_design") return result;
    return { ...result, output: JSON.stringify({ ok: false, stage: "routing", route: {
      persistence: "pending", message: "落盘待核对", stalled: true, canResume: false,
      clientMissingTracks: 0, diskMissingBeforeClose: 2, unroutedNets: ["BAT_NEG"]
    } }) };
  };
  const dispatch = new DesignDispatch("test", designStages({ ...f, brief: "测试" }), async () => {});
  let receipt = await dispatch.start();
  for (const role of ["schematic-designer", "schematic-reviewer", "layout-designer"]) {
    const next = JSON.parse(receipt.output);
    assert.ok(next.outcome.nextStep.includes("action=" + role));
    assert.equal(next.outcome.nextStep.includes("revise"), role.endsWith("reviewer"));
    receipt = await dispatch.dispatch({ runId: "test", revision: next.revision, action: role, direction: "核对" }, f.signal);
  }
  const decision = JSON.parse(receipt.output);
  assert.equal(decision.status, "needs_decision");
  assert.ok(decision.actions.includes("verify_and_review"));
  assert.ok(decision.actions.includes("replan_layout"));
  assert.match(decision.report, /落盘待核对/);
  assert.match(decision.report, /BAT_NEG/);
  assert.equal(f.calls.at(-1), "eda_route_design");

  // 主模型直接修补完工程后调用 verify_and_review（允许附带 reviewFocus），跳过子设计角色直接全量复验并进入独立审核
  const afterRepair = JSON.parse((await dispatch.dispatch({
    runId: "test", revision: decision.revision, action: "verify_and_review", reviewFocus: ["board", "checks"],
    direction: "已直接补齐 BAT_NEG 走线并完成铺铜，送独立审核"
  }, f.signal)).output);
  assert.equal(afterRepair.nextRole, "layout-reviewer");
  const done = JSON.parse((await dispatch.dispatch({
    runId: "test", revision: afterRepair.revision, action: "layout-reviewer", direction: "独立复审"
  }, f.signal)).output);
  assert.equal(done.ok, true);
  assert.equal(done.designApproved, true);
});

test("派工、暂停、草稿恢复及阶段隔离，跨阶段机械要求不能在布局中丢失", async () => {
  const root = await mkdtemp(join(tmpdir(), "lineda-dispatch-"));
  try {
    const store = await createRoleArtifacts(root);
    const feedback = { approved: true, issues: ["PRE009 J3 缺少 USB-C 插口板边约束",
      { severity: "suggestion", code: "STYLE", ref: "R1", message: "对齐" }] };
    const f = services([{ design, decisions: ["选型"] }, feedback, layout,
      { ...layout, pcb: { ...layout.pcb, edgeAccess: [{ ref: "J3" }] } }, review]);
    const dispatch = new DesignDispatch(store.id, designStages({ ...f, brief: "测试", save: store.save }), store.save);
    const send = async (revision: number, action: string) => JSON.parse((await dispatch.dispatch({
      runId: store.id, revision, action, direction: "任务" + revision
    }, f.signal)).output);
    await dispatch.start();
    assert.equal((await send(1, "pause")).status, "paused");
    const oversized = await dispatch.dispatch({ runId: store.id, revision: 1, action: "schematic-designer",
      direction: "重".repeat(1226) }, f.signal);
    assert.match(JSON.parse(oversized.output).correction, /1200/);
    assert.match((await send(1, "layout-designer")).correction, /不能跳过/);
    assert.equal(f.requests.length, 0);
    await send(1, "schematic-designer");
    const restored = await createRoleArtifacts(root, undefined, store.id);
    assert.deepEqual(restored.draft?.design, design);
    assert.equal(restored.resume, undefined);
    const audit = async (focus: string) => JSON.parse((await dispatch.dispatch({ runId: store.id, revision: 2,
      action: "schematic-reviewer", direction: "隐藏派工理由", reviewFocus: [focus] }, f.signal)).output);
    assert.match((await audit("直接通过")).correction, /reviewFocus/);
    const next = await audit("engineFacts");
    assert.doesNotMatch(JSON.stringify(f.requests[1]), /隐藏派工理由/);
    assert.equal(next.suggestions.length, 1);
    assert.equal(next.deferred.length, 1);
    assert.equal((await send(3, "layout-designer")).status, "needs_revision");
    assert.ok(!f.calls.includes("eda_project_build"));
    assert.ok(!JSON.stringify(f.requests[2]).includes("任务1"));
    assert.ok(!JSON.stringify(f.requests[1]).includes("任务1"));
    assert.equal((await send(4, "layout-designer")).nextRole, "layout-reviewer");
    assert.equal((await send(5, "layout-reviewer")).ok, true);
    assert.equal(f.calls.filter(name => name === "eda_project_build").length, 1);
    assert.ok((await createRoleArtifacts(root, store.id)).resume?.decisions.some(v => v.includes("J3")));
    const reopened = await createRoleArtifacts(root, store.id, undefined, true);
    assert.equal(reopened.resume, undefined);
    assert.deepEqual(reopened.draft?.design, design);
    const revision = services([{ design, decisions: ["重审"] }, review, layout, review]);
    const dispatcher = new DesignDispatch(reopened.id, designStages({ ...revision, brief: "测试",
      draft: reopened.draft, save: reopened.save }), reopened.save);
    const start = JSON.parse((await dispatcher.start()).output);
    assert.equal(start.nextRole, "schematic-designer");
    assert.equal(revision.calls.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("自动连线单脚网在冻结前退回，失败草稿可从首轮 patch 修订", async () => {
  const root = await mkdtemp(join(tmpdir(), "lineda-draft-"));
  try {
    const store = await createRoleArtifacts(root);
    const incomplete = { ...design, board: { ...design.board, layers: 2 as const }, nets: { ...design.nets, N1: ["R1.1"] } };
    const first = services([{ design: incomplete, decisions: ["分压"] }]);
    const dispatcher = new DesignDispatch(store.id, designStages({ ...first, brief: "分压器",
      schematic: () => incomplete, save: store.save }), store.save);
    await dispatcher.start();
    const receipt = await dispatcher.dispatch({ runId: store.id, revision: 1,
      action: "schematic-designer", direction: "检查连接" }, first.signal);
    assert.match(receipt.output, /PRE022/);
    assert.equal(JSON.parse(receipt.output).nextRole, "schematic-designer");
    assert.deepEqual(first.calls, ["eda_design_plan"]);
    const next = await createRoleArtifacts(root, undefined, store.id);
    const f = services([{ patch: { nets: { N1: design.nets.N1 } }, decisions: ["补齐"] }, review, layout, review]);
    const completed = await runDesignRoles({ ...f, draft: next.draft, brief: "分压器", save: next.save });
    assert.ok(completed.ok);
    assert.deepEqual((await createRoleArtifacts(root, next.id)).resume?.design.nets, design.nets);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("布局退回的电气依据进入原理图新任务，过期版本不能冻结运行", async () => {
  const f = services([]);
  const d = new DesignDispatch("r", designStages({ ...f, brief: "分压器", resume: { design, decisions: ["依据"] } }), async () => {});
  await d.start();
  const args = { runId: "r", revision: 1, direction: "分压比不符，检查 R2" };
  assert.throws(() => d.revisionReason({ ...args, revision: 2 }), /当前布局版本/);
  const revisionReason = d.revisionReason(args);
  await d.freezeForRevision(args, "new");
  assert.throws(() => d.revisionReason(args));
  const second = services([{ design, decisions: ["新设计"] }, review, layout, review]);
  assert.ok((await runDesignRoles({ ...second, brief: "分压器", revisionReason, draft: { design, decisions: ["依据"] } })).ok);
  assert.match(second.requests[0]!.messages.at(-1)!.content, /分压比不符/);
  assert.doesNotMatch(second.requests[1]!.messages.at(-1)!.content, /分压比不符/);
});

test("重复审核升级主模型，旧动作不可越过停滞，切换策略后重新独立审核", async () => {
  const draft = { design, decisions: ["电路"] };
  const reject = { approved: false, issues: ["U1 证据不足"] };
  const f = services([draft, reject, draft, reject, draft, reject, draft, review, layout, review]);
  const save = async () => {};
  const d = new DesignDispatch("test", designStages({ ...f, brief: "测试" }), save);
  let next = JSON.parse((await d.start()).output);
  async function send(action: string) {
    next = JSON.parse((await d.dispatch({ runId: "test", revision: next.revision, action,
      direction: action === "change_strategy" ? "改查原厂手册" : "核实" }, f.signal)).output);
  }
  for (let i = 0; i < 6; i++) await send(next.nextRole);
  assert.equal(next.status, "needs_decision");
  await send("schematic-designer");
  assert.equal(f.requests.length, 6);
  await send("change_strategy");
  assert.match(JSON.stringify(f.requests[6]), /改查原厂手册/);
  for (let i = 0; i < 3; i++) await send(next.nextRole);
  assert.equal(next.ok, true);
  assert.doesNotMatch(JSON.stringify(f.requests[7]), /改查原厂手册/);
  assert.equal(f.calls.filter(name => name === "eda_project_build").length, 1);
});

test("非默认工作区保存独立交接并用真实 SDK 续跑已审核电路", async () => {
  const temp = await mkdtemp(join(tmpdir(), "lineda-role-test-"));
  try {
    const root = join(temp, "custom-workspace");
    await mkdir(root);
    const store = await createRoleArtifacts(root);
    const draft = { design, decisions: ["电路"] };
    const first = services([draft, { approved: false, issues: ["A"] }, draft, { approved: false, issues: ["B"] },
      draft, review, layout, review]);
    assert.equal((await runDesignRoles({ ...first, brief: "测试需求", save: store.save })).ok, true);
    const runPath = join(root, ".lineda", "role-design", store.id);
    assert.deepEqual(JSON.parse(await readFile(join(runPath, "requirements.json"), "utf8")), { brief: "测试需求" });
    const resumed = await createRoleArtifacts(root, store.id);
    assert.notEqual(resumed.id, store.id);
    assert.equal(resumed.resume?.brief, "测试需求");
    assert.deepEqual(resumed.resume?.design.nets, design.nets);
    const second = services([layout, review]);
    assert.equal((await runDesignRoles({ ...second, brief: resumed.resume!.brief, resume: resumed.resume!, save: resumed.save })).ok, true);
    assert.equal(second.requests.length, 2);
    assert.equal(second.requests[0]?.tools?.length, 0);
    assert.ok(!second.requests[0]?.messages.some((m) => m.content.includes("你是原理图设计工程师")));
    assert.ok(second.calls.includes("eda_project_build"));
    assert.deepEqual(JSON.parse(await readFile(join(runPath, "design-final.json"), "utf8")).design, design);
    const chained = await createRoleArtifacts(root, resumed.id);
    assert.deepEqual(chained.resume?.design.nets, design.nets);
    assert.equal(chained.resume?.brief, "测试需求");
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test("布局角色不能读取其他角色的交接文件", async () => {
  const f = services([{ content: "", finishReason: "tool_calls", toolCalls: [
    { id: "forbidden", name: "file_read", rawArguments: '{"path":".lineda/role-design/other/usage.json"}' }
  ] }]);
  const fileRead: ToolDefinition = { name: "file_read", description: "Read", parameters: { type: "object", properties: {} },
    async execute() { throw new Error("Unexpected read"); } };
  const result = await runDesignRoles({ ...f, brief: "需求", resume: { design, decisions: ["依据"] },
    registry: { list: () => [fileRead] } });
  assert.equal(result.ok, false);
  assert.equal(f.calls.length, 0);
  assert.equal(f.requests[0]?.tools?.length, 0);
});

test("交接文件限制名称、禁止覆盖与跨根续跑，篡改或缺少审核证据拒绝续跑", async () => {
  const temp = await mkdtemp(join(tmpdir(), "lineda-role-test-"));
  try {
    const root = join(temp, "root"), other = join(temp, "other");
    await mkdir(root); await mkdir(other);
    const store = await createRoleArtifacts(root);
    await assert.rejects(store.save("../design-final.json", {}));
    await assert.rejects(store.save("other-role-history.json", {}));
    await store.save("requirements.json", { brief: "需求" });
    await store.save("design-final.json", { design, decisions: ["依据"] });
    await assert.rejects(store.save("design-final.json", { design, decisions: ["覆盖"] }));
    await assert.rejects(createRoleArtifacts(root, store.id));
    await store.save("schematic-reviewer-1.json", { ...review, digest: schematicDigest("需求", design, ["依据"]) });
    await assert.rejects(createRoleArtifacts(other, store.id));
    await assert.rejects(createRoleArtifacts(root, "../" + store.id));
    const path = join(root, ".lineda", "role-design", store.id, "design-final.json");
    await writeFile(path, JSON.stringify({ design, decisions: ["变更依据"] }));
    await assert.rejects(createRoleArtifacts(root, store.id), /必须重新审核/);
    await writeFile(path, JSON.stringify({ design: { ...design, pcb: {} }, decisions: ["依据"] }));
    await assert.rejects(createRoleArtifacts(root, store.id));
    await writeFile(path, JSON.stringify({ design: { ...design, board: { ...design.board, injected: true } }, decisions: ["依据"] }));
    await assert.rejects(createRoleArtifacts(root, store.id));
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test("宿主工作流预检与授权接线，构建前停止并保留已审核定稿", async () => {
  const root = await mkdtemp(join(tmpdir(), "lineda-role-host-"));
  const runtime = await startEdaTestRuntime(root, [
    { id: "mode-manager", config: { defaultMode: "build" } },
    { id: "policy-mode", config: { rootDir: root, requireApprovalInBuild: false } },
    { id: "tools", config: {} }, { id: "model-mock", config: { replies: ["unused"] } },
    { id: "context-basic" }, { id: "storage-jsonl", config: { dir: ".lineda/sessions" } }, { id: "subagent" }
  ], [{ plugin: edaEprj3Plugin, config: { rootDir: root } }, { plugin: edaVerifyPlugin, config: { rootDir: root } },
    { plugin: edaWorkflowPlugin, config: {} }]);
  try {
    const spec = JSON.parse(await readFile(join(APP_ROOT, "examples", "08-typec-ldo-benchmark", "design.spec.json"), "utf8")) as Record<string, unknown>;
    delete spec.pcb;
    const provider = runtime.getService(ModelProviderKey);
    const responses: unknown[] = [{ design: spec, decisions: ["按基准电路连接"] }, review,
      { pcb: { place: [], autoPlace: { trialRoute: true, routeClearanceMil: 10,
        trackRules: [{ name: "all", nets: ["VBUS", "CC1", "CC2", "3V3", "LED_A", "GND"], minMil: 8, defaultMil: 12 }] } }, decisions: ["自动布局"] }];
    provider.complete = async () => {
      const response = responses.shift();
      if (response === undefined) throw new Error("Unexpected model request");
      return { content: JSON.stringify(response), finishReason: "stop" };
    };
    const executor = runtime.getService(ToolExecutorKey);
    const execute = executor.execute.bind(executor);
    const agents = runtime.getService(SubagentServiceKey);
    let buildStopped = false;
    executor.execute = async (call, signal) => {
      if (call.name === "eda_project_build") {
        assert.match(agents.listRuns().find((row) => row.status === "running")?.lastProgress ?? "", /eda_project_build/);
        buildStopped = true;
        return { callId: call.id, toolName: call.name, ok: false, executed: false, output: "test stop before build" };
      }
      return execute(call, signal);
    };
    let result = await executor.execute({ id: "workflow", name: "eda_design_workflow", rawArguments: JSON.stringify({ brief: "Type-C LDO" }) });
    assert.ok(JSON.parse(result.output).queries.includes("eda_design_rules"));
    assert.equal(agents.listRuns().length, 0);
    for (const action of ["schematic-designer", "schematic-reviewer", "layout-designer"]) {
      const { runId, revision, nextRole } = JSON.parse(result.output);
      assert.equal(nextRole, action);
      const rawArguments = JSON.stringify({ runId, revision, action, direction: "核验本阶段" });
      result = await executor.execute({ id: "dispatch-" + action, name: "eda_design_workflow", rawArguments });
      const replay = await executor.execute({ id: "duplicate-" + action, name: "eda_design_workflow", rawArguments });
      assert.equal(replay.output, result.output);
    }
    assert.equal(buildStopped, true, result.output);
    assert.equal(result.outcome?.stopToolCalls, true);
    assert.deepEqual(agents.listRuns().map((row) => row.status), ["completed", "completed", "failed"]);
    assert.ok(agents.listRuns()[0]?.timeline?.some(v => v.includes("主模型派工")));
    assert.ok(agents.listRuns()[0]?.timeline?.some(v => v.includes("返回 eda_design_plan")));
    assert.ok(!JSON.stringify(agents.listRuns()[1]?.timeline).includes("按基准电路连接"));
    assert.equal(result.ok, false, result.output);
    const body = JSON.parse(result.output) as { ok: boolean; runId: string };
    assert.equal(body.ok, false);
    const dir = join(root, ".lineda", "role-design", body.runId);
    const final = JSON.parse(await readFile(join(dir, "design-final.json"), "utf8")) as {
      design: { projectName: string }; decisions: string[]
    };
    assert.equal(final.design.projectName, spec.projectName);
    const audit = JSON.parse(await readFile(join(dir, "schematic-reviewer-1.json"), "utf8"));
    assert.deepEqual(audit, { ...review, digest: schematicDigest("Type-C LDO", final.design, final.decisions) });
    await createRoleArtifacts(root, body.runId);
    const successful = services([{ design, decisions: ["电路"] }, review, layout, review]);
    assert.equal((await runDesignRoles({ ...successful, brief: "面板验证", subagents: agents })).ok, true);
    const rows = agents.listRuns().slice(-4);
    assert.deepEqual(rows.map((row) => row.role), ["原理图设计", "原理图审核", "PCB 布局布线", "PCB 审核"]);
    assert.ok(rows.every((row) => row.status === "completed" && row.steps === 1));
    assert.match(rows[2]!.reply!, /eda_route_design.*eda_client_drc/s);
    assert.equal(rows.reduce((total, row) => total + row.toolCallsExecuted, 0), successful.calls.length);
    const billed = (output: unknown, tokens: number) => ({ content: JSON.stringify(output), finishReason: "stop",
      usage: { promptTokens: tokens - 2, completionTokens: 2, cachedPromptTokens: 0, totalTokens: tokens } });
    const measured = services([billed({ design }, 10), billed({ decisions: ["补交"] }, 20),
      billed({ approved: false, issues: ["重查"] }, 7), billed({ design, decisions: ["修正"] }, 14), review, layout, review]);
    assert.equal((await runDesignRoles({ ...measured, brief: "统计", subagents: agents })).ok, true);
    const history = agents.listRuns().slice(-6);
    assert.equal(history[0]?.usage?.totalTokens, 30);
    assert.equal(history[1]?.needsRevision, true);
    assert.match(history[0]?.lastProgress ?? "", /Token 30/);
    assert.match(history[0]?.reply ?? "", /输入 26 · 输出 4 · 缓存命中 0/);
    assert.match(history[2]?.reply ?? "", /角色累计 Token 44/);
    assert.match(history[5]?.lastProgress ?? "", /Token 未报告/);
    const recovering = services([billed({ design, decisions: ["电路"] }, 20),
      { content: "", finishReason: "length", usage: { promptTokens: 100, cachedPromptTokens: 75,
        completionTokens: 16_384, totalTokens: 16_484 } }, billed(review, 102), layout, review]);
    const send = recovering.model.complete.bind(recovering.model);
    recovering.model.complete = async (request) => {
      if (recovering.requests.length === 2) {
        const live = agents.listRuns().at(-1)?.lastProgress ?? "";
        assert.equal(agents.listRuns().at(-1)?.progressTokens, 16_484);
        assert.match(live, /截断恢复 1\/2/);
        assert.match(live, /上下文 ≈\d+\/128000/);
        assert.match(live, /缓存命中率 75\.0% · 压缩 0 次 · 截断 1 次/);
      }
      return send(request);
    };
    assert.equal((await runDesignRoles({ ...recovering, brief: "恢复监控", subagents: agents })).ok, true);
    const recovered = agents.listRuns().at(-3)!;
    assert.equal(recovered.steps, 2);
    assert.match(recovered.lastProgress ?? "", /Token 16586.*上下文 100\/128000.*缓存命中率 37\.5%/);
    assert.match(recovered.reply ?? "", /截断 1 次/);
    const partial = services([billed({ design }, 10), { decisions: ["补交"] }, review, layout, review]);
    const original = partial.model.complete.bind(partial.model);
    partial.model.complete = async (request) => {
      if (partial.requests.length === 1) assert.match(agents.listRuns().at(-1)?.lastProgress ?? "", /Token 10/);
      return original(request);
    };
    assert.equal((await runDesignRoles({ ...partial, brief: "部分统计", subagents: agents })).ok, true);
    assert.match(agents.listRuns().at(-4)?.lastProgress ?? "", /Token ≥10/);
    assert.equal(agents.listRuns().at(-4)?.tokensPartial, true);
    assert.equal(agents.listRuns().at(-4)?.usage, undefined);
    const reports = ["A", "B", "C", "C", "C"];
    provider.complete = async () => ({ content: "结论: FAIL\n[错误][D012] " + reports.shift(), finishReason: "stop",
      usage: { promptTokens: 12, completionTokens: 4, totalTokens: 16 } });
    for (let i = 1; i <= 5; i++) {
      const check = await executor.execute({ id: "review-" + i, name: "eda_independent_review",
        rawArguments: JSON.stringify({ projectDir: "output/test" }) });
      const receipt = JSON.parse(check.output);
      assert.equal(receipt.reviewRound, i);
      assert.equal(receipt.stalled, i === 5);
      assert.equal(receipt.usage.totalTokens, 16);
    }
    const cancelled = services([]);
    cancelled.model.complete = async () => {
      const current = agents.listRuns().find((row) => row.status === "running")!;
      assert.ok(agents.cancelRun(current.runId));
      return { content: "{}", finishReason: "stop" };
    };
    const stopped = await runDesignRoles({ ...cancelled, brief: "测试中止", subagents: agents });
    assert.equal(stopped.ok, false);
    assert.equal(agents.listRuns().at(-1)?.status, "cancelled");
    assert.equal(cancelled.calls.length, 0);
    assert.ok(!agents.listBackends().some((backend) => backend.id.startsWith("eda-role-")));
    await runtime.getService(ModeServiceKey).setMode("plan");
    const denied = await executor.execute({ id: "plan", name: "eda_design_workflow", rawArguments: JSON.stringify({ brief: "Type-C LDO" }) });
    assert.equal(denied.ok, false);
    assert.equal(denied.executed, false);
  } finally {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("角色只读工具参数错误作为诊断退回自纠，策略拒绝仍阻断；connectorDirections 带口面偏移", async () => {
  const researchTool: ToolDefinition = {
    name: "eda_research",
    description: "research",
    parameters: { type: "object", properties: { query: { type: "string" }, sourceUrl: { type: "string" } } },
    async execute() { return "{}"; }
  };
  const f = services([
    { content: "", finishReason: "tool_calls", toolCalls: [{ id: "bad1", name: "eda_research", rawArguments: JSON.stringify({ query: "A", sourceUrl: "https://ti.com/a" }) }] },
    { design, decisions: ["选型"] },
    review,
    layout,
    review
  ]);
  const baseExec = f.executor.execute.bind(f.executor);
  f.executor.execute = async (call, signal) => {
    if (call.name === "eda_research") {
      return {
        callId: call.id, toolName: call.name, ok: false, executed: true,
        output: "错误: query 与 sourceUrl 必须恰好提供一个",
        outcome: { version: 1, status: "failed", category: "execution", retryAdvice: "do-not-replay" }
      };
    }
    return baseExec(call, signal);
  };
  const res = await runDesignRoles({ ...f, registry: { list: () => [researchTool] }, brief: "参数自纠" });
  assert.equal(res.ok, true);
  assert.match(JSON.stringify(f.requests[1]?.messages), /按诊断修正参数/);

  // 策略拒绝仍阻断
  const blocked = services([
    { content: "", finishReason: "tool_calls", toolCalls: [{ id: "pol1", name: "eda_research", rawArguments: JSON.stringify({ query: "A" }) }] }
  ]);
  blocked.executor.execute = async (call) => ({
    callId: call.id, toolName: call.name, ok: false, executed: false,
    output: "策略拒绝",
    outcome: { version: 1, status: "failed", category: "policy", retryAdvice: "do-not-replay" }
  });
  const polRes = await runDesignRoles({ ...blocked, registry: { list: () => [researchTool] }, brief: "策略拦截" });
  assert.equal(polRes.ok, false);

  // verified-footprint (C165948) 附带 footprintBBox 时，layout-designer 收到 mouthXMil/mouthYMil/maxInsetMil
  const usbDesign = {
    ...design,
    components: [
      {
        ref: "J1", value: "TYPE-C-31-M-12", symbol: "USBC", footprint: "USB-C_SMD-TYPE-C-31-M-12_1", lcsc: "C165948",
        footprintBBox: { minX: -193.902, minY: -205.555, maxX: 193.902, maxY: 122.999 },
        customPads: [
          ...["A1B12", "A4B9", "A5", "A6", "A7", "A8", "B1A12", "B4A9", "B5", "B6", "B7", "B8"].map((n, i) => ({ number: n, x: -120 + i * 20, y: 97.4 })),
          { number: "1", x: 170, y: 67 }, { number: "2", x: 170, y: -97.4 }, { number: "3", x: -170, y: -97.4 }, { number: "4", x: -170, y: 67 }
        ]
      },
      ...design.components
    ]
  };
  const lay = services([layout, review]);
  const layRes = await runDesignRoles({ ...lay, brief: "USB", resume: { design: usbDesign, decisions: ["定稿"] } });
  assert.equal(layRes.ok, true);
  const layPrompt = lay.requests[0]?.messages.at(-1)?.content ?? "";
  assert.match(layPrompt, /"mouthXMil":0/);
  assert.match(layPrompt, /"mouthYMil":-205\.555/);
  assert.match(layPrompt, /"maxInsetMil":20/);
  assert.match(layPrompt, /"mouthSource":"verified-footprint-bbox"/);
});

test("预检失败的布局草稿允许原角色撤销自填 mechanical 落点，不触发固定落点死锁", async () => {
  const design = {
    projectName: "UnlockDraft", board: { widthMm: 50, heightMm: 40, layers: 2 },
    components: [{ ref: "J1", value: "USB-C", symbol: "USBC", footprint: "USB-C", lcsc: "C165948" }],
    nets: { GND: ["J1.1"] }, sch: { autoWire: true }
  };
  let planAttempt = 0;
  const badDraft = {
    pcb: {
      place: [{ ref: "J1", xMil: 0, yMil: -581.8, angle: 0, locked: true, source: "mechanical" }],
      edgeAccess: [{ ref: "J1", edge: "top", mouthXMil: 0, mouthYMil: -205.555, outwardAngle: 270, maxInsetMil: 20 }],
      autoPlace: { trialRoute: true, routeClearanceMil: 6, trackRules: [{ name: "P", nets: ["GND"], minMil: 12, defaultMil: 16 }] }
    },
    decisions: ["首轮误填底边坐标"]
  };
  const fixedPatch = {
    patch: { place: [] },
    decisions: ["清空自填落点，由宿主按 edgeAccess 自动定位"]
  };
  const f = services([badDraft, fixedPatch, { approved: true, issues: [] }]);
  const baseExec = f.executor.execute.bind(f.executor);
  f.executor.execute = async (call, signal) => {
    if (call.name === "eda_design_plan") {
      planAttempt += 1;
      if (planAttempt === 1) {
        return {
          callId: call.id, toolName: call.name, ok: true, executed: true,
          output: JSON.stringify({ ok: false, errors: [{ code: "PRE009", ref: "J1", fieldPath: "pcb.edgeAccess", message: "出线朝向冲突" }], warnings: [] })
        };
      }
      return {
        callId: call.id, toolName: call.name, ok: true, executed: true,
        output: JSON.stringify({ ok: true, planId: "p-ok", errors: [], warnings: [] })
      };
    }
    return baseExec(call, signal);
  };
  const res = await runDesignRoles({ ...f, brief: "修复草稿自锁", resume: { design, decisions: ["定稿"] } });
  assert.equal(res.ok, true);
  assert.equal(planAttempt, 2);
});

test("layout-reviewer 边界期间主模型直接修板后，支持 verify_and_review 与直接送审自动复核，不误报审核期间 PCB 已变化", async () => {
  // 场景 A：主模型在 layout-reviewer 边界修改 PCB 后显式调用 verify_and_review，刷新快照与指纹后送独立审核通过
  {
    let boardVersion = 1;
    const f = services([layout, review]);
    const dispatch = new DesignDispatch("rev-verify", designStages({
      ...f,
      brief: "边界直接修补后 verify_and_review",
      resume: { design, decisions: ["定稿"] },
      readBoard: async () => ({ tracks: [{ id: "t-" + boardVersion }] }),
      fingerprint: async () => "fp-" + boardVersion
    }), async () => {});
    const send = async (revision: number, action: string) =>
      JSON.parse((await dispatch.dispatch({ runId: "rev-verify", revision, action, direction: "推进" }, f.signal)).output);
    await dispatch.start();
    const waitReview = await send(1, "layout-designer");
    assert.equal(waitReview.nextRole, "layout-reviewer");
    assert.ok(waitReview.actions.includes("verify_and_review"));

    // 模拟主模型在等待 layout-reviewer 派工期间直接修改了 PCB 走线
    boardVersion = 2;
    const refreshed = await send(waitReview.revision, "verify_and_review");
    assert.equal(refreshed.nextRole, "layout-reviewer");
    assert.equal(refreshed.correction, undefined);
    const done = await send(refreshed.revision, "layout-reviewer");
    assert.equal(done.ok, true);
    assert.equal(done.designApproved, true);
    assert.equal(done.fingerprint, "fp-2");
    assert.match(JSON.stringify(f.requests.at(-1)?.messages), /t-2/);
  }

  // 场景 B：主模型在 layout-reviewer 边界修改 PCB 后直接派工 layout-reviewer，宿主自动复验并用新快照送审
  {
    let boardVersion = 1;
    const f = services([layout, review]);
    const dispatch = new DesignDispatch("rev-auto", designStages({
      ...f,
      brief: "边界直接修补后直接送审",
      resume: { design, decisions: ["定稿"] },
      readBoard: async () => ({ tracks: [{ id: "t-" + boardVersion }] }),
      fingerprint: async () => "fp-" + boardVersion
    }), async () => {});
    const send = async (revision: number, action: string) =>
      JSON.parse((await dispatch.dispatch({ runId: "rev-auto", revision, action, direction: "独立复审" }, f.signal)).output);
    await dispatch.start();
    const waitReview = await send(1, "layout-designer");
    boardVersion = 2;
    const done = await send(waitReview.revision, "layout-reviewer");
    assert.equal(done.ok, true);
    assert.equal(done.designApproved, true);
    assert.equal(done.fingerprint, "fp-2");
    assert.match(JSON.stringify(f.requests.at(-1)?.messages), /t-2/);
  }

  // 场景 C：主模型在边界修板不慎引入飞线后直接派工 layout-reviewer，自动复验拦截并退回 layout-designer，不浪费审核也不杀工作流
  {
    let boardVersion = 1;
    let ratlinesTotal = 0;
    const f = services([layout, review]);
    const baseExec = f.executor.execute.bind(f.executor);
    f.executor.execute = async (call, signal) => {
      if (call.name === "eda_pcb_ratlines") {
        return { callId: call.id, toolName: call.name, ok: true, executed: true,
          output: JSON.stringify({ ok: true, total: ratlinesTotal, hasMore: false, unroutedNets: ratlinesTotal ? ["VBUS"] : [] }) };
      }
      return baseExec(call, signal);
    };
    const dispatch = new DesignDispatch("rev-broken", designStages({
      ...f,
      brief: "边界误删导通线拦截",
      resume: { design, decisions: ["定稿"] },
      readBoard: async () => ({ tracks: [{ id: "t-" + boardVersion }] }),
      fingerprint: async () => "fp-" + boardVersion
    }), async () => {});
    const send = async (revision: number, action: string) =>
      JSON.parse((await dispatch.dispatch({ runId: "rev-broken", revision, action, direction: "复核" }, f.signal)).output);
    await dispatch.start();
    const waitReview = await send(1, "layout-designer");
    boardVersion = 2;
    ratlinesTotal = 1;
    const rejected = await send(waitReview.revision, "layout-reviewer");
    assert.equal(rejected.status, "needs_revision");
    assert.equal(rejected.nextRole, "layout-designer");
    assert.ok(rejected.actions.includes("verify_and_review"));
    assert.equal(f.requests.length, 1); // layout-reviewer 未被无效调用

    // 主模型补齐飞线后 verify_and_review + layout-reviewer 正常闭环
    boardVersion = 3;
    ratlinesTotal = 0;
    const recovered = await send(rejected.revision, "verify_and_review");
    assert.equal(recovered.nextRole, "layout-reviewer");
    const done = await send(recovered.revision, "layout-reviewer");
    assert.equal(done.ok, true);
    assert.equal(done.designApproved, true);
    assert.equal(done.fingerprint, "fp-3");
  }
});

test("交互模式下审核真正进行期间发生并发改板时，作废旧审核结论但不强杀工作流；layout-designer 局部返工支持 delete_track", async () => {
  // 场景 A：并发改板发生在 audit 执行期间，交互模式不写入 layout-final.json 且交回主模型通过 verify_and_review 恢复
  {
    let boardVersion = 1;
    let mutateDuringFirstAudit = true;
    const saved: string[] = [];
    const f = services([layout, review, review]);
    const baseComplete = f.model.complete.bind(f.model);
    f.model.complete = async (req) => {
      const res = await baseComplete(req);
      if (mutateDuringFirstAudit && f.requests.length === 2) {
        mutateDuringFirstAudit = false;
        boardVersion = 2;
      }
      return res;
    };
    const dispatch = new DesignDispatch("mid-drift", designStages({
      ...f,
      brief: "审核中并发改动恢复",
      resume: { design, decisions: ["定稿"] },
      readBoard: async () => ({ tracks: [{ id: "t-" + boardVersion }] }),
      fingerprint: async () => "fp-" + boardVersion,
      save: async (name) => { saved.push(name); }
    }), async () => {});
    const send = async (revision: number, action: string) =>
      JSON.parse((await dispatch.dispatch({ runId: "mid-drift", revision, action, direction: "复核" }, f.signal)).output);
    await dispatch.start();
    const waitReview = await send(1, "layout-designer");
    const drift = await send(waitReview.revision, "layout-reviewer");
    assert.equal(drift.status, "needs_decision");
    assert.match(drift.report, /审核期间 PCB 已变化/);
    assert.ok(drift.actions.includes("verify_and_review"));
    assert.ok(!saved.includes("layout-final.json"));

    const refreshed = await send(drift.revision, "verify_and_review");
    const done = await send(refreshed.revision, "layout-reviewer");
    assert.equal(done.ok, true);
    assert.equal(done.fingerprint, "fp-2");
    assert.ok(saved.includes("layout-final.json"));
  }

  // 场景 B：layout-designer 局部返工允许使用 delete_track 修剪 D020 冗余环路
  {
    const txOps: unknown[] = [];
    const f = services([
      layout,
      { approved: false, issues: [{ severity: "blocker", code: "D020", ref: "VBUS_5V", owner: "layout-designer", blockingStage: "layout", message: "同层冗余环路" }] },
      { operations: [{ op: "delete_track", ids: ["seg-dup-1"] }] },
      { approved: true, issues: [], resolutions: [{ id: "layout-2-1", evidence: "已删除 seg-dup-1 消除环路" }] }
    ]);
    const baseExec = f.executor.execute.bind(f.executor);
    f.executor.execute = async (call, signal) => {
      if (call.name === "eda_pcb_transaction") {
        const parsed = JSON.parse(call.rawArguments) as { dryRun?: boolean; operations?: unknown[] };
        if (!parsed.dryRun) txOps.push(parsed.operations);
        return {
          callId: call.id, toolName: call.name, ok: true, executed: true,
          output: JSON.stringify({ ok: true, saved: !parsed.dryRun, committed: !parsed.dryRun })
        };
      }
      return baseExec(call, signal);
    };
    const res = await runDesignRoles({ ...f, brief: "删环路", resume: { design, decisions: ["定稿"] } });
    assert.equal(res.ok, true);
    assert.deepEqual(txOps, [[{ op: "delete_track", ids: ["seg-dup-1"] }]]);
  }
});

test("reopen_schematic 剥离旧物化导线与缓存几何，允许原理图角色直接提交增量 patch 替换单个器件", async () => {
  const materializedDraft = {
    ...design,
    components: [
      {
        ref: "R1", value: "10k", symbol: "R", footprint: "R0603", lcsc: "C25804",
        customPins: [{ number: "1", name: "1", x: -20, y: 0 }],
        customPads: [{ number: "1", x: -30, y: 0, width: 30, height: 35 }],
        symbolBBox: { minX: -10, minY: -5, maxX: 10, maxY: 5 },
        footprintBBox: { minX: -45, minY: -20, maxX: 45, maxY: 20 }
      },
      { ref: "R2", value: "10k", symbol: "R", footprint: "R0603", lcsc: "C25804" }
    ],
    sch: {
      autoWire: true,
      autoPlaceGroups: [["R1", "R2"]],
      groupTitles: ["分压"],
      place: [{ ref: "R1", x: 100, y: 100 }, { ref: "R2", x: 200, y: 100 }],
      wires: [{ sheet: "P1", net: "N1", points: [[120, 100], [180, 100]] }],
      flags: [{ sheet: "P1", net: "N1", kind: "port", x: 120, y: 100 }],
      groups: [{ sheet: "P1", title: "分压", x: 80, y: 80, width: 160, height: 60 }]
    }
  };
  let plannedDesign: Record<string, unknown> | undefined;
  const f = services([
    {
      patch: { components: [{ ref: "R2", value: "20k", symbol: "R", footprint: "R0603", lcsc: "C25765" }] },
      decisions: ["仅替换 R2 为 20k，其余电路不变"]
    },
    review,
    layout,
    review
  ]);
  const baseExec = f.executor.execute.bind(f.executor);
  f.executor.execute = async (call, signal) => {
    if (call.name === "eda_design_plan") {
      plannedDesign = (JSON.parse(call.rawArguments) as { design: Record<string, unknown> }).design;
    }
    return baseExec(call, signal);
  };
  const res = await runDesignRoles({
    ...f,
    brief: "分压器",
    revisionReason: "仅更换 R2 阻值",
    draft: { design: materializedDraft, decisions: ["旧依据"] }
  });
  assert.equal(res.ok, true);
  // 首轮请求中已剥离旧物化导线/焊盘并提供 patchHelp
  const firstPrompt = f.requests[0]!.messages.at(-1)!.content;
  assert.doesNotMatch(firstPrompt, /customPads/);
  assert.doesNotMatch(firstPrompt, /"wires"/);
  assert.match(firstPrompt, /patchHelp/);
  // 提交给 eda_design_plan 的是替换 R2 后且剥离旧导线/旧 place 的干净设计
  assert.ok(plannedDesign);
  const comps = plannedDesign["components"] as Array<{ ref: string; value: string; customPads?: unknown }>;
  assert.equal(comps.find(c => c.ref === "R2")?.value, "20k");
  assert.equal(comps.find(c => c.ref === "R1")?.customPads, undefined);
  const sch = plannedDesign["sch"] as Record<string, unknown>;
  assert.equal(sch["wires"], undefined);
  assert.equal(sch["flags"], undefined);
  assert.equal(sch["place"], undefined);
});
