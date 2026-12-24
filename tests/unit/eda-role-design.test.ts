import assert from "node:assert/strict";
import test from "node:test";
import type { ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolDefinition, ToolExecutor } from "lincode/sdk";
import { runDesignRoles } from "../../src/eda/workflow/role-design.ts";
import { fitRoleContext } from "../../src/eda/workflow/role-context.ts";
import { boardSnapshot, changedBoardFields } from "../../src/eda/shared/board-snapshot.ts";
import { asPcbMil, pcbPoint } from "../../src/eda/eprj3/units.ts";
import { checkPcbCopperConnectivity } from "../../src/eda/verify/local-drc.ts";

test("同步忽略等价角度、记录重排与线段反向，保留铜线数量、焊盘、铺铜和机械槽差异", () => {
  const bbox = { minX: 0, minY: 0, maxX: 500, maxY: 500 };
  const pad = { padId: "p", number: "1", netName: "GND", layerId: 1, local: pcbPoint(0, 0),
    pcbAt: pcbPoint(50, 50), width: asPcbMil(10), height: asPcbMil(12) };
  const a = { designator: "J1", recordId: "j", value: "", footprintName: "", footprintUuid: "",
    layerId: 1, isBottomLayer: false, locked: true, origin: pad.pcbAt, angle: 270, pads: [pad], bbox };
  const b = { ...a, designator: "R3", recordId: "r", origin: pcbPoint(400, 300),
    pads: [{ ...pad, pcbAt: pcbPoint(400, 300) }] };
  const t = { netName: "N", layerId: 1, width: asPcbMil(10), recordId: "t", locked: false,
    start: pcbPoint(100, 100), end: pcbPoint(200, 100) };
  const pour = { netName: "GND", layerId: 1, filled: true, width: 1, path: [], order: 1, keepIsland: false, pourType: "SOLID" };
  const board = { pcbName: "PCB", relPath: "", components: [a, b], warnings: [], hasBottomLayerComponents: false,
    tracks: [t], vias: [], hasPours: true, pours: [pour, { ...pour, layerId: 2 }] };
  const before = boardSnapshot(board);
  const equivalent = boardSnapshot({ ...board, components: [b, { ...a, angle: -90 }],
    tracks: [{ ...t, start: t.end, end: t.start, recordId: "other" }], pours: [...board.pours].reverse() });
  assert.deepEqual(changedBoardFields(before, equivalent), []);
  for (const change of [{ tracks: [t, t] }, { tracks: [{ ...t, width: asPcbMil(9) }] },
    { components: [a, { ...b, angle: 90 }] }, { components: [b, { ...a, pads: [{ ...pad, netName: "VCC" }] }] },
    { pours: [pour] }, { pours: [pour, { ...pour, layerId: 2, filled: false }] }, { slots: [{ id: "s", bbox }] }]) {
    assert.deepEqual(changedBoardFields(before, boardSnapshot({ ...board, ...change })), Object.keys(change));
  }
  assert.equal(checkPcbCopperConnectivity(board)[0]?.severity, "warning");
  for (const p of [{ ...pour, netName: "VCC" }, { ...pour, filled: false }]) {
    assert.equal(checkPcbCopperConnectivity({ ...board, pours: [p] })[0]?.severity, "error");
  }
});

const names = ["eda_lib_search", "eda_lib_resolve", "eda_design_plan", "eda_project_build", "eda_verify_erc", "eda_route_design",
  "eda_verify_netlist", "eda_pcb_ratlines", "eda_client_drc", "file_write"];
const tools: ToolDefinition[] = names.map((name) => ({ name, description: name,
  parameters: { type: "object", properties: {} }, async execute() { throw new Error("Unexpected direct execution"); } }));

const design = { design: { projectName: "test", board: { widthMm: 50, heightMm: 35, layers: 2 },
  components: [], nets: {}, sch: { place: [], wires: [], flags: [] } }, decisions: ["电路依据"] };
const review = { approved: true, issues: [] };
const layout = { pcb: { place: [], autoPlace: { trackRules: [{ name: "power", nets: ["VCC"], minMil: 10, defaultMil: 12 }] } }, decisions: ["布局依据"] };

function fixture(responses: unknown[], overrides: Record<string, unknown> = {}, failFirstPlan = false) {
  const requests: ModelRequest[] = [];
  const calls: ToolCall[] = [];
  const model: ModelProvider = { name: "scripted", contextWindow: 1_000_000, async complete(request) {
    requests.push({ ...request, messages: [...request.messages] });
    const value = responses.shift();
    if (value === undefined) throw new Error("Unexpected model request");
    if (typeof value === "object" && value !== null && "finishReason" in value) return value as ModelResponse;
    return { content: JSON.stringify(value), finishReason: "stop" };
  } };
  const results: Record<string, unknown> = { eda_design_plan: { ok: true, planId: "p" },
    eda_project_build: { ok: true, written: true, projectDir: "output/foo" }, eda_verify_erc: { ok: true, errorCount: 0 }, eda_route_design: { ok: true },
    eda_verify_netlist: { ok: true }, eda_pcb_ratlines: { ok: true, total: 0 },
    eda_verify_all: { ok: true }, eda_pcb_transaction: { ok: true, saved: true }, eda_client_drc: { ok: true, errorCount: 0 }, ...overrides };
  const executor: ToolExecutor = { async execute(call) {
    calls.push(call);
    if (failFirstPlan && calls.length === 1) return { callId: call.id, toolName: call.name, ok: false, executed: true,
      outcome: { version: 1, category: "business", status: "failed", retryAdvice: "correct-input" },
      output: JSON.stringify({ ok: false, errors: ["缺 pin"] }) };
    return { callId: call.id, toolName: call.name, ok: true, output: JSON.stringify(results[call.name]) };
  } };
  return { model, executor, requests, calls, run: () => runDesignRoles({ brief: "测试设计", model,
    registry: { list: () => tools }, executor, signal: new AbortController().signal }) };
}

test("原理图设计者可以只修正意图再送审，布局继承修订后的规则", async () => {
  const intent = [{ kind: "led_current_limit", description: "串联", refs: ["D8", "R8"] }];
  const f = fixture([{ ...design, design: { ...design.design, intent: [{ ...intent[0], refs: ["D8", "R9"] }] } },
    { patch: { intent }, decisions: ["修正电阻引用"] }, review, layout, review], {}, true);
  assert.equal((await f.run()).ok, true);
  const plans = f.calls.filter(c => c.name === "eda_design_plan").map(c => JSON.parse(c.rawArguments).design);
  assert.equal(plans.length, 3);
  assert.deepEqual(plans[1].intent, intent);
  assert.deepEqual(plans[2].intent, intent);
  assert.equal(f.calls.filter(c => c.name === "eda_project_build").length, 1);
});

test("仅 Import Changes 时原地同步一次，复验后才进入独立审核，不重布或重复铺铜", async () => {
  const badge = { ok: false, errorCount: 1, violations: [
    { rule: "Import Changes", category: "Netlist Error", severity: "error" }
  ] };
  for (const mode of ["clean", "warning", "alternate", "persistent", "changed", "unsaved", "mixed", "unavailable", "netlist", "pending", "width", "offline"]) {
    const f = fixture([design, review, layout, review], {
      eda_route_design: { ok: false, stage: "review", routingVerified: mode !== "width",
        route: mode === "alternate" ? { ok: true, saved: true, persistence: "saved" } : { persistence: mode === "pending" ? "pending" : "verified" }, pour: { ok: true, rebuilt: true } },
      eda_pcb_autoroute: { saved: false, persistence: "pending" },
      eda_pcb_import_changes: { ok: true, imported: true, saved: mode !== "unsaved" },
      eda_verify_all: { ok: mode !== "offline" }
    });
    const execute = f.executor.execute.bind(f.executor);
    let drcs = 0, boards = 0;
    f.executor.execute = async (call, signal) => {
      const receipt = await execute(call, signal);
      if (call.name === "eda_verify_netlist" && mode === "netlist" && drcs === 0 && f.calls.some(c => c.name === "eda_route_design")) {
        return { ...receipt, output: '{"ok":false,"errorCount":1}' };
      }
      if (call.name === "eda_client_drc" && (++drcs === 1 || mode === "persistent")) {
        return { ...receipt, output: JSON.stringify(mode === "warning" ? { ...badge, warningCount: 1,
          violations: [{ severity: "warning", rule: "Grid" }, ...badge.violations] } :
          mode === "unavailable" ? { ...badge, status: "unavailable" } : mode === "mixed" ? { ...badge, errorCount: 2,
          violations: [...badge.violations, { rule: "Clearance", severity: "error" }] } : badge) };
      }
      return receipt;
    };
    const saved = new Map<string, unknown>();
    const result = await runDesignRoles({ brief: "恢复布局", model: f.model, executor: f.executor,
      save: async (name, value) => { saved.set(name, value); },
      registry: { list: () => tools }, signal: new AbortController().signal,
      readBoard: async () => ({ tracks: mode === "changed" ? [++boards] : [1], hasPours: true }) });
    const count = (name: string) => f.calls.filter(c => c.name === name).length;
    assert.equal(result.ok, ["clean", "alternate", "warning"].includes(mode), mode);
    assert.equal(count("eda_pcb_import_changes"), ["mixed", "unavailable", "netlist", "pending", "width"].includes(mode) ? 0 : 1, mode);
    assert.equal(count("eda_route_design"), 1);
    assert.equal(count("eda_pcb_pour"), 0);
    if (mode === "changed") {
      assert.match(JSON.stringify(result), /核对当前工程：tracks/);
      assert.ok(saved.has("layout-before-sync-1.json") && saved.has("layout-result-1.json"));
    }
    if (mode === "persistent") assert.match(JSON.stringify(result), /客户端仍报 Import Changes/);
    if (mode === "clean") {
      assert.equal(count("eda_verify_netlist"), 3);
      assert.equal(count("eda_verify_all"), 1);
      assert.equal(count("eda_pcb_ratlines"), 2);
      assert.equal(drcs, 2);
      assert.equal(f.requests.length, 4);
    }
  }
});

test("角色优先使用流，空闲超时仅重发当前模型请求，不重复查库", async () => {
  const f = fixture([{ content: "", finishReason: "tool_calls",
    toolCalls: [{ id: "lookup", name: "eda_lib_search", rawArguments: "{}" }] }, design, review, layout, review],
  { eda_lib_search: { ok: true } });
  const requests: ModelRequest[] = [];
  f.model.completeStream = async function* (request) {
    requests.push(request);
    yield { type: "reasoning_delta", delta: "思考中" };
    if (requests.length === 2) {
      yield { type: "text_delta", delta: "残缺回复" };
      throw new Error("DashScope 流式响应空闲超时 (120000ms)");
    }
    yield { type: "done", response: await f.model.complete(request) };
  };
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(requests.length, 6);
  assert.deepEqual(requests[1]?.messages, requests[2]?.messages);
  assert.equal(f.calls.filter(c => c.name === "eda_lib_search").length, 1);
  assert.equal(result.usage[0]?.timeouts, 1);
  assert.equal(result.usage[0]?.steps, 3);
});

test("首次请求持续超时只重试一次，未完成的流不能触发工具", async () => {
  for (const timeout of [true, false]) {
    const f = fixture([]);
    f.model.completeStream = async function* () {
      if (timeout) throw new Error("DashScope 请求超时 (120000ms)");
      yield { type: "done", response: { content: "", finishReason: "unknown",
        toolCalls: [{ id: "partial", name: "eda_lib_search", rawArguments: "{}" }] } };
    };
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.equal(result.usage[0]?.steps, timeout ? 2 : 1);
    assert.equal(f.calls.length, 0);
  }
});

test("四阶段成功后按序执行并复核，角色工具权限隔离", async () => {
  const f = fixture([design, review, layout, review]);
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.projectDir, "output/foo");
  assert.deepEqual("evidence" in result && result.evidence, { netlist: true, offline: true, ratlines: 0, pcbDrcErrors: 0 });
  assert.deepEqual(f.calls.map((c) => c.name), ["eda_design_plan", "eda_design_plan", "eda_project_build", "eda_verify_erc",
    "eda_verify_netlist", "eda_route_design", "eda_verify_netlist", "eda_pcb_ratlines", "eda_client_drc", "eda_verify_all"]);
  assert.equal(JSON.parse(f.calls.at(-1)!.rawArguments).drcRules.checkRouted, true);
  assert.equal(f.requests.length, 4);
  assert.deepEqual(f.requests[0]?.messages[0], f.requests[3]?.messages[0]);
  assert.ok(f.requests.every((r) => r.restrictTools === true));
  const layoutMessages = f.requests[2]!.messages, reviewMessages = f.requests[3]!.messages;
  assert.deepEqual(layoutMessages.slice(0, 2), reviewMessages.slice(0, 2));
  const shared = "电路定稿（只读 JSON）\n" + JSON.stringify(design) + "\n当前任务\n";
  assert.ok(layoutMessages[2]!.content.startsWith(shared));
  assert.ok(reviewMessages[2]!.content.startsWith(shared));
  assert.ok(!JSON.stringify(layoutMessages).includes("eda_lib_search"));
  assert.ok(!JSON.stringify(reviewMessages).includes("你是 PCB Layout 工程师"));
  assert.ok(!JSON.stringify(f.requests[0]).includes("PCB 布局审核工程师"));
  assert.deepEqual(f.requests[0]?.tools?.map((t) => t.name).sort(), ["eda_lib_resolve", "eda_lib_search"]);
  for (const request of f.requests.slice(1)) assert.equal(request.tools?.length ?? 0, 0);
});

test("连续三轮同一组审核问题才停止，换序不算进展", async () => {
  const f = fixture([design, { approved: false, issues: ["A", "B"] }, design,
    { approved: false, issues: ["B", "A"] }, design, { approved: false, issues: ["A", "B"] }]);
  const result = await f.run();
  assert.ok("stalled" in result && result.stalled);
  assert.equal(f.requests.length, 6);
  assert.deepEqual(f.calls.map((c) => c.name), Array(3).fill("eda_design_plan"));
});

test("原理图持续解决问题时允许多轮返工，审核通过后只构建一次", async () => {
  const f = fixture([design, { approved: false, issues: ["A", "B", "C"] },
    design, { approved: false, issues: ["B", "C"] }, design, { approved: false, issues: ["C"] },
    design, review, layout, review]);
  assert.equal((await f.run()).ok, true);
  assert.equal(f.calls.filter((c) => c.name === "eda_project_build").length, 1);
});

test("布局首轮给出封装方向，预检失败保留试布诊断，返工不能跳过双层板试布", async () => {
  const connector = { ref: "J1", footprint: "USB-C_SMD-TYPE-C-31-M-12_1", lcsc: "C165948",
    customPads: [...Array.from({ length: 12 }, (_, i) => ({ number: "A" + (i + 1), y: 80 })), { number: "S", y: -100 }] };
  const f = fixture([{ ...design, design: { ...design.design, components: [connector] } }, review, layout,
    { patch: { autoPlace: { trialRoute: false, routeClearanceMil: 8 } }, decisions: ["修订"] }, review]);
  const execute = f.executor.execute.bind(f.executor);
  let plans = 0;
  f.executor.execute = async (call, signal) => {
    const receipt = await execute(call, signal);
    if (call.name !== "eda_design_plan" || ++plans !== 2) return receipt;
    return { ...receipt, output: JSON.stringify({ ok: false, placementTrials: [
      { selected: true, drcErrors: ["D004 pad-gap"], unroutedNets: ["BAT_N"] }] }) };
  };
  assert.equal((await f.run()).ok, true);
  assert.match(f.requests[2]!.messages.at(-1)!.content, /"ref":"J1","outwardAngle":270/);
  assert.match(f.requests[3]!.messages.at(-1)!.content, /D004 pad-gap.*BAT_N/);
  for (const call of f.calls.filter(c => c.name === "eda_design_plan").slice(1)) {
    assert.equal(JSON.parse(call.rawArguments).design.pcb.autoPlace.trialRoute, true);
  }
  assert.equal(f.calls.filter(c => c.name === "eda_project_build").length, 1);
});

test("布局可以修订板框，尺寸跨完整布局与增量返工保留，不改电路定稿", async () => {
  const board = { ...design.design.board, cornerRadiusMm: 2, originXMil: -20 };
  const f = fixture([{ ...design, design: { ...design.design, board } }, review, layout,
    { patch: { board: { widthMm: 58, heightMm: 38 } }, decisions: ["调整板框"] },
    { patch: { pcb: { place: [] }, board: { heightMm: 42 } }, decisions: ["增加高度"] },
    { ...layout, pcb: { ...layout.pcb, autoPlace: { ...layout.pcb.autoPlace, compactBoard: true } } }, review]);
  const execute = f.executor.execute.bind(f.executor);
  let plans = 0;
  f.executor.execute = async (call, signal) => {
    const receipt = await execute(call, signal);
    if (call.name !== "eda_design_plan" || ++plans === 1 || plans === 5) return receipt;
    return { ...receipt, output: JSON.stringify({ ok: false, errors: [{ code: "PRE018", message: "调整 " + plans }] }) };
  };
  const saved = new Map<string, unknown>();
  const result = await runDesignRoles({ brief: "尺寸可调", model: f.model, executor: f.executor, registry: { list: () => tools },
    signal: new AbortController().signal, save: async (name, data) => { saved.set(name, structuredClone(data)); } });
  assert.equal(result.ok, true);
  const inputs = f.calls.filter(c => c.name === "eda_design_plan").map(c => JSON.parse(c.rawArguments).design);
  const final = { ...board, widthMm: 58, heightMm: 42 };
  assert.deepEqual(inputs.map(d => d.board), [board, board, { ...final, heightMm: 38 }, final, board]);
  assert.equal(inputs.at(-1).pcb.autoPlace.compactBoard, true);
  assert.deepEqual((saved.get("design-final.json") as typeof design).design.board, board);
  assert.deepEqual((saved.get("layout-final.json") as { board: unknown }).board, board);
  assert.match(f.requests[5]!.messages.at(-1)!.content, /"currentBoard":\{"widthMm":58,"heightMm":42/);
  assert.match(f.requests[6]!.messages.at(-1)!.content, /"currentBoard":\{"widthMm":50,"heightMm":35/);
});

test("布局板框仅允许修改正数宽高，越权字段不得进入预检", async () => {
  for (const changes of [{ board: { layers: 4 } }, { board: { widthMm: -3 } }, { nets: {} }, { board: { originXMil: 1 } }]) {
    const f = fixture([design, review, { ...layout, ...changes }, { ...layout, board: { widthMm: 56 } }, review]);
    assert.equal((await f.run()).ok, true);
    const plans = f.calls.filter(c => c.name === "eda_design_plan");
    assert.equal(plans.length, 2);
    assert.deepEqual(JSON.parse(plans[1]!.rawArguments).design.board, { ...design.design.board, widthMm: 56 });
  }
});

test("局部返工后审核读取当前同网填充与客户端复核结果，不把未填充层算作已铺铜", async () => {
  const f = fixture([design, review, layout, { approved: false, issues: ["调整丝印"] },
    { operations: [{ op: "move_silkscreen" }] }, review], {
    eda_verify_all: { ok: true, findings: [{ severity: "warning", code: "D011", objects: ["GND"] }] }
  });
  const result = await runDesignRoles({ brief: "检查回读", model: f.model, executor: f.executor, registry: { list: () => tools },
    signal: new AbortController().signal, readBoard: async () => ({ pours: [
      { netName: "GND", layerId: 1, filled: true }, { netName: "GND", layerId: 2, filled: false }] }) });
  assert.equal(result.ok, true);
  const prompt = f.requests.at(-1)!.messages.at(-1)!.content;
  assert.match(prompt, /"clientChecks":\{"ratlines":0,"drcErrors":0,"filledPours":\[\{"net":"GND","layerId":1\}\]\}/);
  assert.match(prompt, /"code":"D011"/);
});

test("事务保存后仍复核约束，不能凭零飞线与零 DRC 越过线宽失败", async () => {
  const f = fixture([design, review, layout, { approved: false, issues: ["调整丝印"] },
    { operations: [{ op: "move_silkscreen" }] }, { blocked: "规则未满足" }]);
  const result = await runDesignRoles({ brief: "复核", model: f.model, executor: f.executor,
    registry: { list: () => tools }, signal: new AbortController().signal,
    readBoard: async () => ({ constraintErrors: f.calls.some(c => c.name === "eda_pcb_transaction" && JSON.parse(c.rawArguments).save)
      ? [{ net: "VCC", actualMil: 6, requiredMil: 10 }] : [] }) });
  assert.equal(result.ok, false);
  assert.match(f.requests.at(-1)!.messages.at(-1)!.content, /"actualMil":6/);
  assert.equal(f.calls.filter(c => c.name === "eda_project_build").length, 1);
});

test("原理图审核只列建议却拒绝时由审核者澄清，不能自动通过或重画", async () => {
  const unclear = { approved: false, issues: [{ severity: "suggestion", code: "STYLE", message: "对齐" }] };
  for (const clarified of [true, false]) {
    const f = fixture([design, unclear, ...(clarified ? [review, layout, review] : [unclear, unclear])]);
    assert.equal((await f.run()).ok, clarified);
    assert.equal(f.calls.filter(c => c.name === "eda_design_plan").length, clarified ? 2 : 1);
    assert.equal(f.calls.filter(c => c.name === "eda_project_build").length, clarified ? 1 : 0);
    assert.match(f.requests[2]!.messages.at(-1)!.content, /没有当前阶段阻断项/);
    assert.equal(f.requests[1]!.messages[1]!.content, f.requests[2]!.messages[1]!.content);
  }
});

test("局部补线采用单网候选，事务预检和保存后复验，拒绝跨网或越权候选", async () => {
  for (const mode of ["valid", "wrong-net", "delete", "stale"]) {
    const f = fixture([design, review, layout, { useCandidate: true }, review],
      { eda_route_design: { ok: false, stage: "review", route: { saved: true, persistence: "verified" } } });
    const operations = [{ op: mode === "delete" ? "clear_routing" : "add_track", net: mode === "wrong-net" ? "B" : "A",
      layerId: 1, startX: 1280, endX: 1392.57, startY: 110, endY: 110, widthMil: 24 }];
    const execute = f.executor.execute.bind(f.executor);
    let saved = false;
    f.executor.execute = async (call, signal) => {
      const result = await execute(call, signal);
      const args = JSON.parse(call.rawArguments);
      if (call.name === "eda_pcb_ratlines" && !saved) {
        if (args.planRepair) assert.equal(args.net, "A");
        return { ...result, output: JSON.stringify({ ok: true, total: 1, hasMore: false, unroutedNets: ["A"],
          ...(args.planRepair ? { operations } : {}) }) };
      }
      if (call.name === "eda_pcb_transaction") {
        assert.deepEqual(args.operations, operations);
        saved = !!args.save;
      }
      return result;
    };
    let reads = 0;
    const result = await runDesignRoles({ brief: "补线", ...f, signal: new AbortController().signal,
      registry: { list: () => tools }, readBoard: async () => ({ tracks: mode === "stale" ? [++reads] : [saved] }) });
    assert.equal(result.ok, mode === "valid", mode);
    assert.equal(f.calls.filter(c => c.name === "eda_pcb_transaction").length, mode === "valid" ? 2 : mode === "stale" ? 1 : 0);
    assert.equal(saved, mode === "valid");
    assert.equal(f.calls.filter(c => c.name === "eda_project_build").length, 1);
  }
});

test("只允许明确的预检参数错误或双重确认回滚后继续修板", async () => {
  for (const mode of ["invalid", "restored", "unknown", "denied"]) {
    const fix = { operations: [{ op: "move_silkscreen", ref: "R1", xMil: 20, yMil: 30 }] };
    const f = fixture([design, review, layout, { approved: false, issues: ["丝印压焊盘"] }, fix,
      { operations: [{ ...fix.operations[0], xMil: 40 }] }, review]);
    const execute = f.executor.execute.bind(f.executor);
    let count = 0;
    f.executor.execute = async (call, signal) => {
      const result = await execute(call, signal);
      if (call.name !== "eda_pcb_transaction") return result;
      count++;
      if (count === 1 && (mode === "invalid" || mode === "denied")) return { ...result, ok: false,
        executed: mode === "invalid", output: "错误", outcome: { version: 1, category: mode === "invalid" ? "execution" : "policy",
          status: "failed", retryAdvice: "correct-input", message: "operations[0].angle 必须是有限数值" } };
      if (count === 2 && mode !== "invalid") return { ...result, output: JSON.stringify({ ok: false,
        rolledBack: true, rollbackConfirmed: true, diskConfirmed: mode === "restored", saved: false, committed: false }) };
      return result;
    };
    assert.equal((await f.run()).ok, ["invalid", "restored"].includes(mode), mode);
    assert.equal(count, mode === "invalid" ? 3 : mode === "restored" ? 4 : mode === "unknown" ? 2 : 1);
  }
});

test("审核期间工程变化时旧结论失效，不生成布局定稿", async () => {
  const f = fixture([design, review, layout, review]);
  const saved: string[] = [];
  let version = 0;
  const result = await runDesignRoles({ brief: "复核", ...f, signal: new AbortController().signal,
    registry: { list: () => tools }, readBoard: async () => ({ tracks: [++version] }),
    save: async name => { saved.push(name); } });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result), /审核结论失效/);
  assert.ok(!saved.includes("layout-final.json"));
});

test("PCB 飞线逐轮减少时继续原地修正，直到零飞线复审", async () => {
  let left = 4;
  const fix = { operations: [{ op: "route_net", net: "N1", widthMil: 10, minWidthMil: 8 }] };
  const f = fixture([design, review, layout, fix, fix, fix, fix, review], {
    eda_pcb_ratlines: { ok: true, get total() { return left--; }, unroutedNets: ["N1"] }
  });
  assert.equal((await f.run()).ok, true);
  assert.equal(f.calls.filter((c) => c.name === "eda_project_build").length, 1);
  assert.equal(f.calls.filter((c) => c.name === "eda_pcb_transaction").length, 8);
});

test("原理图交接字段误作工具时不执行参数，正文中的悬空脚按位号归组", async () => {
  const f = fixture([{ content: "", finishReason: "tool_calls", toolCalls: [
    { id: "pseudo", name: "design", rawArguments: "{}" }
  ] }, { ...design, design: { ...design.design, ncPins: ["J1.A6", "J2.4", "J1.B6"], intent: ["实际用途"] } }, review, layout, review]);
  const result = await f.run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.calls[0]?.name, "eda_design_plan");
  assert.deepEqual(JSON.parse(f.calls[0]!.rawArguments).design.ncPins, { J1: ["A6", "B6"], J2: ["4"] });
  assert.equal(JSON.parse(f.calls[0]!.rawArguments).design.intent, undefined);
  assert.ok(f.requests.some(request => JSON.stringify(request.messages).includes("实际用途")));
  assert.ok(!f.calls.some(c => c.name === "design"));
});

test("角色越权调用不交给执行器", async () => {
  const f = fixture([design, { content: "", finishReason: "tool_calls",
    toolCalls: [{ id: "bad", name: "file_write", rawArguments: "{}" }] }]);
  const result = await f.run().catch(() => ({ ok: false }));
  assert.equal(result.ok, false);
  assert.deepEqual(f.calls.map((c) => c.name), ["eda_design_plan"]);
});

test("工具传输成功不能冒充业务成功，飞线与 DRC 必须明确为零", async () => {
  for (const override of [
    { eda_project_build: { ok: true, written: false, projectDir: "output/foo" } },
    { eda_pcb_ratlines: { ok: true, total: 1 } },
    { eda_client_drc: { ok: true, errorCount: 1 } },
    { eda_client_drc: { ok: true } }
  ]) {
    const f = fixture([design, review, layout, review], override);
    const result = await f.run().catch(() => ({ ok: false }));
    assert.equal(result.ok, false);
  }
});

test("布局审核退回只重做布局，审核上下文独立且设计者保留自己的历史", async () => {
  const privateReview: ModelResponse = { content: JSON.stringify(review), finishReason: "stop", reasoningContent: "private-review-marker" };
  const f = fixture([design, privateReview, layout, { approved: false, issues: ["调整间距"] }, { operations: [{ op: "move_component", ref: "R1", xMil: 70 }] }, review]);
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(f.requests.length, 6);
  assert.deepEqual(f.requests[2]?.messages[1], f.requests[4]?.messages[1]);
  assert.ok((f.requests[4]?.messages.length ?? 0) > (f.requests[2]?.messages.length ?? 0));
  assert.equal(f.requests[5]?.messages.length, 3);
  assert.ok(!JSON.stringify(f.requests.slice(2)).includes("private-review-marker"));
  assert.equal(f.calls.filter((c) => c.name === "eda_project_build").length, 1);
  assert.deepEqual(f.calls.filter((c) => c.name === "eda_pcb_transaction").map((c) => JSON.parse(c.rawArguments).dryRun), [true, undefined]);
});

test("阶段缓存统计保留未知值和零命中", async () => {
  const response = (value: unknown, cachedPromptTokens?: number): ModelResponse => ({
    content: JSON.stringify(value), finishReason: "stop", usage: { promptTokens: 10, completionTokens: 2,
      totalTokens: 12, ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}) }
  });
  const f = fixture([response(design), response(review, 0), response(layout, 5), response(review, 2)]);
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.deepEqual(result.usage.map((entry) => entry.usage?.cachedPromptTokens), [undefined, 0, 5, 2]);
});

for (const count of [25, 99]) test("原理图连续合法查库 " + count + " 次仍可完成", async () => {
  const responses: ModelResponse[] = [];
  for (let i = 0; i < count; i++) responses.push({ content: "", finishReason: "tool_calls",
    toolCalls: [{ id: "lookup-" + i, name: "eda_lib_search", rawArguments: JSON.stringify({ keyword: "C" + i }) }] });
  responses.push({ content: JSON.stringify(design), finishReason: "stop" }, { content: JSON.stringify(review), finishReason: "stop" },
    { content: JSON.stringify(layout), finishReason: "stop" }, { content: JSON.stringify(review), finishReason: "stop" });
  const f = fixture(responses, { eda_lib_search: { ok: true } });
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(f.calls.filter((c) => c.name === "eda_lib_search").length, count);
  assert.equal(result.usage[0]!.steps, count + 1);
  assert.equal(result.usage[0]!.toolCalls, count);
  if (count === 99) assert.deepEqual(f.requests[count]?.tools, []);
});

test("查询达到上限或整批超额时由原角色无工具收尾，不部分执行", async () => {
  for (const count of [160, 161]) {
    const toolCalls = Array.from({ length: count }, (_, i) => ({
      id: "lookup-" + i, name: "eda_lib_search", rawArguments: JSON.stringify({ keyword: "C" + i })
    }));
    const f = fixture([{ content: "", finishReason: "tool_calls", toolCalls }, design, review, layout, review],
      { eda_lib_search: { ok: true } });
    const result = await f.run();
    assert.equal(result.ok, true);
    assert.equal(result.usage[0]?.toolCalls, count === 160 ? 160 : 0);
    assert.deepEqual(f.requests[1]?.tools, []);
    assert.match(f.requests[1]!.messages.at(-1)!.content, /停止调用工具/);
  }
});

test("小窗口预留输出，补交决策时保留完整方案，不改原历史", () => {
  const model: ModelProvider = { name: "small", contextWindow: 8192, async complete() { throw new Error(); } };
  const messages: ModelRequest["messages"] = [
    { role: "user", content: "原始任务" },
    { role: "assistant", content: JSON.stringify(design) },
    { role: "user", content: "补交决策" },
    { role: "assistant", content: JSON.stringify({ decisions: ["依据"] }) },
    { role: "user", content: "修正" + "x".repeat(15000) }
  ];
  const fitted = fitRoleContext({ messages }, model);
  assert.equal(fitted.request.maxTokens, 2048);
  assert.deepEqual(fitted.request.messages, messages);
  assert.throws(() => fitRoleContext({ messages: [...messages, { role: "user", content: "x".repeat(8000) }] }, model), /上下文不足/);
});

test("400K 压缩阈值不会压缩 220000 字符工具回执", () => {
  const model: ModelProvider = { name: "large", contextWindow: 1_000_000, async complete() { throw new Error(); } };
  const content = "x".repeat(220000);
  const request: ModelRequest = { messages: [
    { role: "user", content: "任务" },
    { role: "assistant", content: "", toolCalls: [{ id: "lookup", name: "eda_lib_search", rawArguments: "{}" }] },
    { role: "tool", content, toolCallId: "lookup", toolName: "eda_lib_search" }
  ] };
  const fitted = fitRoleContext(request, model);
  assert.equal(fitted.compacted, false);
  assert.equal(fitted.trigger, 400_000);
  assert.equal(fitted.request.maxTokens, 32_768);
  assert.equal(fitRoleContext(request, { ...model, maxOutputTokens: 8192 }).request.maxTokens, 8192);
  assert.equal(fitRoleContext({ ...request, maxTokens: 4096 }, model).request.maxTokens, 4096);
  assert.equal(fitted.request.messages[2]?.content, content);
});

test("失败角色仍记录 steps 和 toolCalls", async () => {
  const f = fixture([{ content: "", finishReason: "tool_calls",
    toolCalls: [{ id: "lookup", name: "eda_lib_search", rawArguments: "{}" }] },
  { content: "", finishReason: "length", usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 } },
  { content: "", finishReason: "length" }, { content: "", finishReason: "length" }],
  { eda_lib_search: { ok: true } });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.usage[0]!.usage?.totalTokens, 18);
  assert.equal(result.usage[0]!.partial, true);
  assert.equal(result.usage[0]!.steps, 4);
  assert.equal(result.usage[0]!.truncations, 3);
  assert.equal(f.calls.length, 1);
  assert.equal(result.usage[0]!.toolCalls, 1);
});

test("原理图审核 length 后原审核角色恢复并累计 usage，三次截断后停止", async () => {
  const partial: ModelResponse = { content: "{\"approved\":", finishReason: "length",
    usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 } };
  const complete: ModelResponse = { content: JSON.stringify(review), finishReason: "stop",
    usage: { promptTokens: 20, completionTokens: 12, totalTokens: 32 } };
  const success = fixture([design, partial, complete, layout, review]);
  const succeeded = await success.run();
  assert.equal(succeeded.ok, true);
  assert.equal(success.requests.length, 5);
  assert.equal(success.requests[1]?.messages[0]?.content, success.requests[2]?.messages[0]?.content);
  assert.match(success.requests[2]!.messages.at(-1)!.content, /截断/);
  assert.deepEqual(succeeded.usage[1]?.usage, { promptTokens: 30, completionTokens: 20, totalTokens: 50 });
  assert.equal(succeeded.usage[1]?.steps, 2);

  const stalled = fixture([design, partial, partial, partial]);
  const failed = await stalled.run();
  assert.equal(failed.ok, false);
  assert.ok("issues" in failed);
  assert.match(JSON.stringify(failed.issues), /截断/);
  assert.equal(failed.usage[1]?.truncations, 3);
  assert.equal(failed.usage[1]?.steps, 3);
});

test("断点续写拼成完整审核，残缺的查库参数不会被执行", async () => {
  const f = fixture([{ content: "", finishReason: "length", reasoningContent: "私有推理",
    toolCalls: [{ id: "incomplete", name: "eda_lib_search", rawArguments: "{" }] }, design,
    { content: '{"approved":tr', finishReason: "length" }, { content: 'ue,"issues":[]}', finishReason: "stop" }, layout, review]);
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.ok(f.requests.every(request => request.maxTokens === 32_768));
  assert.ok(!JSON.stringify(f.requests).includes("私有推理"));
  assert.ok(f.calls.every(call => call.name !== "eda_lib_search"));
  assert.equal(f.calls.filter(call => call.name === "eda_project_build").length, 1);
  assert.deepEqual(f.requests[3]?.tools, []);
  assert.equal(result.usage[1]?.truncations, 1);
});

test("长工具回执压缩保留配对并记录压缩次数", async () => {
  const large = "x".repeat(1_210_000);
  const responses: ModelResponse[] = [{ content: "", finishReason: "tool_calls",
    toolCalls: [{ id: "lookup-long", name: "eda_lib_search", rawArguments: "{}" }] },
  { content: JSON.stringify(design), finishReason: "stop" }, { content: JSON.stringify(review), finishReason: "stop" },
  { content: JSON.stringify(layout), finishReason: "stop" }, { content: JSON.stringify(review), finishReason: "stop" }];
  const f = fixture(responses, { eda_lib_search: { ok: true, result: large } });
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.ok(result.usage[0]!.compactions > 0);
  const messages = f.requests[1]!.messages;
  assert.equal(messages.at(-1)?.toolCallId, "lookup-long");
  assert.ok(messages.some((message) => message.content.includes("工具回执中段已压缩")));
  assert.equal(messages.filter((message) => message.role === "tool").length, 1);
});

test("审核通过必须无问题，布局不得修改冻结电路", async () => {
  const f = fixture([design, { approved: true, issues: ["引脚未核实"] }, design, { approved: true, issues: ["仍未核实"] }]);
  assert.equal((await f.run()).ok, false);
  assert.ok(!f.calls.some((call) => call.name === "eda_project_build"));
  const mutation = fixture([design, review, { ...layout, design: { nets: {} } }]);
  assert.equal((await mutation.run()).ok, false);
  assert.ok(!mutation.calls.some((call) => call.name === "eda_project_build"));
});

test("仅明确保留暂存成果时另存一次，后续复核使用新目录，不重建", async () => {
  for (const publish of [true, false]) {
    const f = fixture([design, review, layout, review], {
      eda_project_build: { ok: false, written: false, stageDir: "stage", outcome: { code: "publish-pending" } },
      eda_project_retry_publish: { ok: publish, written: publish, stageDir: "stage", projectDir: "output/copy" }
    });
    const result = await f.run();
    assert.equal(result.ok, publish);
    assert.equal(f.calls.filter(c => c.name === "eda_project_build").length, 1);
    const retries = f.calls.filter(c => c.name === "eda_project_retry_publish");
    assert.equal(retries.length, 1);
    assert.deepEqual(JSON.parse(retries[0]!.rawArguments), { stageDir: "stage", asNew: true });
    const route = f.calls.find(c => c.name === "eda_route_design");
    if (publish) assert.equal(JSON.parse(route!.rawArguments).projectDir, "output/copy");
    else {
      assert.equal(route, undefined);
      assert.match(JSON.stringify(result), /"stageDir":"stage"/);
    }
  }
});

test("整板没有写入铜线时不把空板交给局部事务", async () => {
  const f = fixture([design, review, layout, { operations: [{ op: "move_component" }] }], {
    eda_route_design: { ok: false, stage: "routing", route: { saved: false, committed: false, unroutedNets: ["SDA"] } }
  });
  assert.equal((await f.run()).ok, false);
  assert.equal(f.calls.at(-1)?.name, "eda_route_design");
  assert.equal(f.requests.length, 3);
});

test("已执行的业务预检失败反馈给设计者返工一次", async () => {
  const f = fixture([design, design, review, layout, review], {}, true);
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(f.requests.length, 5);
  assert.ok(JSON.stringify(f.requests[1]?.messages).includes("缺 pin"));
  assert.equal(f.calls.filter((c) => c.name === "eda_design_plan").length, 3);
});

test("原理图设计决策格式异常只补交该字段，复用原设计继续审核", async () => {
  const f = fixture([{ ...design, decisions: [{ ref: "U1" }] }, { decisions: design.decisions }, review, layout, review]);
  assert.equal((await f.run()).ok, true);
  assert.match(f.requests[1]!.messages.at(-1)!.content, /decisions 格式/);
  assert.equal(f.calls.filter((call) => call.name === "eda_project_build").length, 1);
});

test("审核输出格式错误由审核者补正，不重做电路", async () => {
  const f = fixture([design, { issues: [] }, review, layout, review]);
  assert.equal((await f.run()).ok, true);
  assert.equal(f.requests[1]!.messages[1]!.content, f.requests[2]!.messages[1]!.content);
  assert.equal(f.calls.filter((c) => c.name === "eda_design_plan").length, 2);
});

test("PCB 布线失败只交回原布局角色，禁止整板清空或重新构建", async () => {
  const f = fixture([design, review, layout, { operations: [{ op: "clear_routing" }] }],
    { eda_route_design: { ok: false, route: { warnings: ["signal-gap"] } } });
  assert.equal((await f.run()).ok, false);
  assert.ok(JSON.stringify(f.requests[3]!.messages).includes("signal-gap"));
  assert.equal(f.calls.filter((c) => c.name === "eda_project_build").length, 1);
  assert.ok(!f.calls.some((c) => c.name === "eda_pcb_transaction"));
});

test("布线工作流回读后仍待核对，外层不再调用布线工具或修板", async () => {
  const f = fixture([design, review, layout], {
    eda_route_design: { ok: false, route: { persistence: "pending" } },
    eda_pcb_autoroute: { ok: false, persistence: "pending" }
  });
  assert.equal((await f.run()).ok, false);
  assert.equal(f.calls.at(-1)?.name, "eda_route_design");
});

test("增量返工保留其他位号，审核只看本版事实和差异", async () => {
  const part = { ref: "R1", value: "10k" };
  const first = { ...design, design: { ...design.design, components: [part, { ref: "R2", value: "22k" }],
    nets: { VCC: ["R1.1"], GND: ["R2.2"] } } };
  const f = fixture([first, { approved: false, issues: ["旧审核意见"] },
    { patch: { components: [{ ...part, value: "11k" }], nets: { VCC: ["R1.2"] } }, decisions: ["改值"] },
    review, layout, review]);
  assert.equal((await f.run()).ok, true);
  const revised = JSON.parse(f.calls[1]!.rawArguments).design;
  assert.deepEqual(revised.components.map((p: { value: string }) => p.value), ["11k", "22k"]);
  assert.deepEqual(revised.nets, { VCC: ["R1.2"], GND: ["R2.2"] });
  const audit = f.requests[3]!;
  assert.equal(audit.reasoningEffort, "low");
  assert.equal(f.requests[2]!.reasoningEffort, undefined);
  const input = JSON.parse(String(audit.messages.at(-1)?.content));
  assert.deepEqual(input.changes.refs, ["R1"]);
  assert.deepEqual(input.changes.nets, ["VCC"]);
  assert.equal(input.engineFacts.sheetCount, 1);
  assert.doesNotMatch(JSON.stringify(audit.messages), /旧审核意见/);
});

test("不支持的制图字段由原角色纠正，不会静默流入预检", async () => {
  const f = fixture([{ ...design, design: { ...design.design, sch: { noNetPort: true } } }, design, review, layout, review]);
  assert.equal((await f.run()).ok, true);
  assert.match(String(f.requests[1]?.messages.at(-1)?.content), /不支持字段 noNetPort/);
  assert.doesNotMatch(f.calls[0]!.rawArguments, /noNetPort/);
});

test("两套方案反复交替且审核未改善时停止，格式错误交替也有上限", async () => {
  const rounds = Array.from({ length: 6 }, (_, i) => [
    { ...design, design: { ...design.design, components: [{ ref: "R1", value: i % 2 ? "1k" : "2k" }] } },
    { approved: false, issues: ["分压不合格"] }]).flat();
  const result = await fixture(rounds).run();
  assert.ok("stalled" in result && result.stalled);
  const f = fixture([{ design: { unexpected: true } }, { patch: {} }, { design: { bad: true } }, design, review, layout, review]);
  assert.equal((await f.run()).ok, false);
  assert.equal(f.requests.length, 3);
  assert.equal(f.calls.length, 0);
});

test("客户端状态未知时不发起修板，首轮离线错误也不能通过审核", async () => {
  for (const override of [{ eda_client_drc: { status: "unavailable", ok: false, errorCount: 0 } },
    { eda_pcb_ratlines: { ok: false } }]) {
    const f = fixture([design, review, layout, { operations: [{ op: "route_net" }] }], override);
    assert.equal((await f.run()).ok, false);
    assert.equal(f.requests.length, 3);
    assert.ok(!f.calls.some(c => c.name === "eda_pcb_transaction"));
  }
  const f = fixture([design, review, layout, { blocked: "断网" }], { eda_verify_all: { ok: false, findings: [{ code: "D011" }] } });
  assert.equal((await f.run()).ok, false);
  assert.match(f.requests.at(-1)!.messages.at(-1)!.content, /D011/);
});

test("不改设计只改审核措辞仍停滞，同一问题持续改值可继续", async () => {
  const rounds = (vary: boolean) => [1, 2, 3].flatMap(i => [
    { ...design, design: { ...design.design, components: [{ ref: "R1", value: vary ? i : 1 }] } },
    { approved: false, issues: [vary ? "阻值有误" : "问题" + i] }]);
  const failed = await fixture(rounds(false)).run();
  assert.ok("stalled" in failed && failed.stalled);
  assert.equal((await fixture([...rounds(true), design, review, layout, review]).run()).ok, true);
});
