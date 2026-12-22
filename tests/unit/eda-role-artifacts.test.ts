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

test("阶段回执仅提示当前可用动作，未落盘的网络与写入证据保留至终止回执", async () => {
  const f = services([{ design, decisions: ["电路"] }, review, layout]);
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
  assert.equal(receipt.outcome?.stopToolCalls, true);
  assert.match(receipt.outcome?.message ?? "", /落盘待核对.*BAT_NEG/);
  const route = JSON.parse(receipt.output).issues.route;
  assert.equal(route.clientMissingTracks, 0);
  assert.equal(route.diskMissingBeforeClose, 2);
  assert.equal(route.canResume, false);
  assert.equal(f.calls.at(-1), "eda_route_design");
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
