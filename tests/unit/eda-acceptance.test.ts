import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { AgentRunnerKey, SessionServiceKey, ToolExecutorKey } from "lincode/sdk";
import { DesignAcceptance } from "../../src/eda/workflow/acceptance.ts";
import { createRoleArtifacts } from "../../src/eda/workflow/role-artifacts.ts";
import { rebaseLayout, releasablePlacements, reviseLayout } from "../../src/eda/workflow/role-revision.ts";
import { ReviewLedger } from "../../src/eda/workflow/role-issues.ts";
import { fitRoleContext } from "../../src/eda/workflow/role-context.ts";
import { checkDeclaredIntent } from "../../src/eda/verify/intent-netlist.ts";
import { rankAndFilterLibraryItems } from "../../src/eda/cli/library.ts";
import edaWorkflow from "../../src/eda/plugins/workflow.ts";
import edaVerify from "../../src/eda/plugins/verify.ts";
import edaEprj3 from "../../src/eda/plugins/eprj3.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";

test("真实宿主阻止未审核工作流提前结束和计划全完成，正常只读对话仍可结束", async () => {
  const root = await mkdtemp(join(tmpdir(), "eda-session-gate-"));
  const runtime = await startEdaTestRuntime(root, [
    { id: "mode-manager", config: { defaultMode: "build" } },
    { id: "policy-mode", config: { rootDir: root, requireApprovalInBuild: false } },
    { id: "tools" }, { id: "storage-jsonl", config: { dir: ".lineda/sessions" } },
    { id: "context-basic" }, { id: "task-plan" }, { id: "agent-loop" },
    { id: "model-mock", config: { replies: [
      { content: "", finishReason: "tool_calls", toolCalls: [{ id: "start", name: "eda_design_workflow",
        rawArguments: JSON.stringify({ brief: "温度采集板" }) }] },
      "已完成全部测试", "已全量交付", "普通说明"
    ] } }
  ], [{ plugin: edaEprj3, config: { rootDir: root } }, { plugin: edaVerify, config: { rootDir: root } }, { plugin: edaWorkflow }]);
  try {
    const agent = runtime.getService(AgentRunnerKey);
    const result = await agent.runTurn("设计温度采集板");
    assert.equal(result.status, "blocked", result.reply);
    assert.match(result.reply, /尚未验收/);
    assert.doesNotMatch(JSON.stringify(runtime.getService(SessionServiceKey).getHistory()), /已全量交付|已完成全部测试/);
    const finish = await runtime.getService(ToolExecutorKey).execute({ id: "finish", name: "update_plan",
      rawArguments: JSON.stringify({ steps: [{ title: "导出", status: "done" }] }) });
    assert.equal(finish.executed, false);
    assert.equal(finish.outcome?.category, "business");
    assert.equal((await agent.runTurn("解释电阻")).reply, "普通说明");
  } finally { await runtime.shutdown(); await rm(root, { recursive: true, force: true }); }
});

test("审核、交付、终态和版本一致，跨重启仍保护工程，阻塞时禁止计划完结", async () => {
  const root = await mkdtemp(join(tmpdir(), "eda-version-gate-"));
  try {
    const store = await createRoleArtifacts(root);
    const projectDir = join(root, "board");
    const project = { projectDir };
    let digest = "v1";
    const make = () => new DesignAcceptance(() => "same", async dir => resolve(root, dir), async () => digest);
    const gate = make();
    gate.start(store, []);
    const receipt = (state: object) => ({ output: JSON.stringify({ runId: store.id, projectDir, outcome: { nextStep: "复审" }, ...state }) });
    await gate.record(receipt({ revision: 4, status: "awaiting_dispatch" }));
    assert.match(await gate.beforeTool("eda_export_mfg", project) ?? "", /复审/);
    // 总工程师架构：允许主模型直接调用修补与预检工具，但不允许跳过独立审核直接导出制造或完结任务
    assert.equal(await gate.beforeTool("eda_pcb_transaction", project), undefined);
    assert.equal(await gate.beforeTool("eda_design_plan", {}), undefined);
    assert.equal(await gate.beforeTool("eda_pcb_rules", { ...project, action: "get" }), undefined);
    assert.equal(await gate.execute(() => gate.beforeTool("eda_pcb_transaction", project)), undefined);
    const restored = make();
    await restored.restore(root);
    restored.forget("same");
    assert.equal(await restored.beforeTool("eda_pcb_transaction", project), undefined);
    assert.ok(await restored.beforeTool("eda_export_mfg", project));
    const approval = receipt({ ok: true, stage: "completed", fingerprint: digest, openIssues: [] });
    await gate.record(approval);
    assert.ok(await gate.beforeTool("eda_export_mfg", { projectDir: "other" }));
    assert.equal(await gate.beforeTool("eda_export_mfg", { projectDir: "board" }), undefined);
    // 审核通过后主模型若直接修改工程，必须自动重置为待复审，禁止沿用旧审核结论导出制造
    assert.equal(await gate.beforeTool("eda_pcb_transaction", project), undefined);
    assert.match(await gate.beforeTool("eda_export_mfg", project) ?? "", /verify_and_review/);
    await gate.record(approval);
    assert.ok(await gate.beforeTool("eda_delivery_report", { ...project, designSpec: {} }));
    const done = { steps: [{ status: "done" }, { status: "skipped" }] };
    await gate.delivery({ projectDir, ok: false, releaseStatus: "blocked", blockers: ["原生截图缺页"] });
    await gate.beforeTool("eda_decision_log", { action: "record" });
    assert.match(await gate.beforeTool("update_plan", done) ?? "", /原生截图缺页/);
    assert.ok(gate.pending());
    await gate.delivery({ projectDir, ok: true, releaseStatus: "review-pending", blockers: [] });
    assert.equal(gate.pending(), undefined);
    assert.equal(await gate.beforeTool("update_plan", done), undefined);
    const reopened = make();
    await reopened.restore(root);
    digest = "v2";
    assert.match(await reopened.beforeTool("eda_export_mfg", project) ?? "", /版本不符/);
    assert.ok(await reopened.beforeTool("update_plan", done));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("设计者位置从最新回读更新，可选择性释放，用户、机械、接口和未知来源保持固定", () => {
  const board = { widthMm: 50, heightMm: 40 };
  const place = ["designer", "user", "mechanical", undefined, "designer"].map((source, i) =>
    ({ source, ref: "X" + i, locked: true, xMil: 100, yMil: 200, angle: 0 }));
  const pcb = { place, edgeAccess: [{ ref: "X4" }], autoPlace: { trialRoute: true } };
  rebaseLayout(pcb, { components: [{ ref: "X0", origin: { x: 200, y: 300 }, angle: 90 }] }, ["X0"]);
  assert.equal(pcb.place[0]?.xMil, 200);
  rebaseLayout(pcb, { components: [{ ref: "X1", origin: { x: 100.001, y: 200 }, angle: 360, layerId: 1 }] }, []);
  assert.throws(() => rebaseLayout(pcb, { components: [
    { ref: "X1", origin: { x: 100, y: 200 }, angle: 0, layerId: 2 }] }, []), /固定落点/);
  assert.deepEqual(releasablePlacements(pcb), ["X0"]);
  const change = reviseLayout(board, pcb, { release: ["X0"], board: { widthMm: 45 }, autoPlace: { compactBoard: true } });
  assert.deepEqual(change.pcb.place, pcb.place.slice(1));
  for (const p of place.slice(1)) assert.throws(() => reviseLayout(board, pcb, { release: [p.ref] }));
  assert.throws(() => reviseLayout(board, pcb, { place: [{ ...place[1], source: "designer" }] }));
});

test("独立复审必须给出对应证据，其他阶段批准、遗漏和改口不能清除问题", () => {
  const ledger = new ReviewLedger();
  const detail = { code: "INTERFERENCE", ref: "X1", message: "缺少安装间距证据" };
  const { remaining } = ledger.review("layout", 5, ["INTERFERENCE X1 " + detail.message], [detail], false, []);
  const id = remaining[0]!.id;
  ledger.review("schematic", 6, [], [], true, [{ id, evidence: "其他阶段" }]);
  ledger.review("layout", 7, [], [], true, [{ id, evidence: " " }]);
  assert.equal(ledger.list().length, 1);
  const result = ledger.review("layout", 8, [], [], true, [{ id, evidence: "本版边界回读净距 42 mil" }]);
  assert.equal(result.closed.length, 1);
  assert.deepEqual(ledger.list(), []);
});

test("小窗口压缩只丢弃旧版几何，不改变最新实板及原角色历史", () => {
  const messages = ["old", "new"].map(version => ({ role: "user" as const,
    content: JSON.stringify({ previous: { board: { version, tracks: "x".repeat(9000) } }, diagnosis: version }) }));
  const fitted = fitRoleContext({ messages }, { name: "test", contextWindow: 7000, async complete() { throw new Error(); } });
  assert.equal(fitted.compacted, true);
  assert.equal(fitted.request.messages[1]?.content, messages[1]?.content);
  assert.equal(JSON.parse(fitted.request.messages[0]!.content).previous.board, undefined);
  assert.equal(JSON.parse(messages[0]!.content).previous.board.version, "old");
});

test("led_current_limit 按封装识别语义位号电阻（Rchg/Rstd）并在缺项时给出明确提示", () => {
  const spec = {
    projectName: "LedSemantic",
    board: { widthMm: 40, heightMm: 30, layers: 2 },
    components: [
      { ref: "LED_CHG", value: "Red", symbol: "KT-0603R", footprint: "LED-SMD_L1.6-W0.8-R-RD", lcsc: "C2286" },
      { ref: "Rchg", value: "1kΩ 1%", symbol: "RMC06031K1%N", footprint: "R0603", lcsc: "C269704" },
      { ref: "LED_BAD", value: "Green", symbol: "KT-0603G", footprint: "LED0603-RD", lcsc: "C12624" },
      { ref: "U1", value: "IC", symbol: "IC", footprint: "SOIC-8", lcsc: "C7707" }
    ],
    nets: { VIN: ["Rchg.1"], CHRG_LED_A: ["Rchg.2", "LED_CHG.2"], CHRG: ["LED_CHG.1"] },
    intent: [
      { kind: "led_current_limit", description: "充电灯限流", refs: ["LED_CHG", "Rchg"] },
      { kind: "led_current_limit", description: "缺电阻", refs: ["LED_BAD", "U1"] }
    ]
  } as const;
  const netByPin = new Map<string, string>([
    ["Rchg.1", "VIN"], ["Rchg.2", "CHRG_LED_A"], ["LED_CHG.2", "CHRG_LED_A"], ["LED_CHG.1", "CHRG"]
  ]);
  const parts = new Map([
    ["LED_CHG", { pins: [{ number: "1", name: "K" }, { number: "2", name: "A" }] }],
    ["Rchg", { pins: [{ number: "1", name: "1" }, { number: "2", name: "2" }] }],
    ["LED_BAD", { pins: [{ number: "1", name: "K" }, { number: "2", name: "A" }] }],
    ["U1", { pins: [{ number: "1", name: "GND" }, { number: "2", name: "VCC" }, { number: "3", name: "OUT" }] }]
  ]);
  const findings = checkDeclaredIntent(spec as never, netByPin, parts);
  assert.equal(findings.filter((f) => f.objects?.includes("Rchg")).length, 0);
  const bad = findings.find((f) => f.objects?.includes("LED_BAD"));
  assert.ok(bad);
  assert.match(bad.message, /缺少有效的限流电阻/);
});

test("器件库排序优先有库存与立创基础库料号并压低 0 库存器件", () => {
  const ranked = rankAndFilterLibraryItems([
    { uuid: "u0", libraryUuid: "sys", name: "AC0603FRE0710KL", supplierId: "C5545157", symbolUuid: "s0", footprintUuid: "f0", footprintName: "R0603", designatorPrefix: "R?", isBasic: true, stock: 0, description: "阻值：10kΩ" },
    { uuid: "u1", libraryUuid: "sys", name: "0603WAF1002T5E", supplierId: "C25804", symbolUuid: "s1", footprintUuid: "f1", footprintName: "R0603", designatorPrefix: "R?", isBasic: true, stock: 50000, description: "阻值：10kΩ" }
  ], { query: "10k 0603", preferredFootprint: "R0603", limit: 2 });
  assert.equal(ranked[0]?.supplierId, "C25804");
  assert.equal(ranked[1]?.supplierId, "C5545157");

  // 无库存字段时（客户端搜索 API 真实形态），立创 Basic Part 必须压倒性排在 Extended Part 前面
  const basicFirst = rankAndFilterLibraryItems([
    { uuid: "e1", libraryUuid: "sys", name: "HPCR0805F10K0K9", supplierId: "C365230", symbolUuid: "s0", footprintUuid: "f0", footprintName: "R0805", designatorPrefix: "R?", has3DModel: true, isBasic: false, description: "阻值:10kΩ;精度:±1%" },
    { uuid: "b1", libraryUuid: "sys", name: "0805W8F1002T5E_C17414", supplierId: "C17414", symbolUuid: "s1", footprintUuid: "f1", footprintName: "R0805", designatorPrefix: "R?", isBasic: true, description: "阻值:10kΩ;精度:±1%" }
  ], { query: "10k 0805", preferredFootprint: "R0805", limit: 2 });
  assert.equal(basicFirst[0]?.supplierId, "C17414");
});
