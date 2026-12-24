/**
 * LinEDA - EDA 工程品质、短走线布局、规则布线与 Token 效率专项回归测试
 *
 * 覆盖 5 大核心修复：
 * 1. 立创库相关性排序（防 TPS542021 抢位与非标个人库噪声）+ 客户端在线禁止静默降级假封装；
 * 2. 连通性驱动 + 功能分区短走线 PCB 布局（左输入/右输出、热回路紧贴、真实 footprintBBox 防撞）；
 * 3. 原理图防重叠（竖直分压器端口强制水平外引、元件标注避开导线 + L007c 校验）；
 * 4. 规则驱动双层布线优先（默认 netclass_astar 功率宽线 + 原生写入，不再默认走客户端细线自动布线）；
 * 5. Token 优化与 DesignSpec 缓存自动复用（eda_geometry_query summary、eda_design_plan 紧凑返回、eda_verify_all 免重复传参）。
 */

import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { appendRecordsToDocument } from "../../src/eda/eprj3/log-codec.ts";
import { loadEprj3Project } from "../../src/eda/eprj3/project-loader.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  DesignSpec,
  EdaLibraryDeviceItem,
  EdaLibraryService,
  JlcCliService
} from "../../src/eda/contracts/eda.ts";
import {
  Eprj3EngineServiceKey,
  ModeServiceKey,
  ToolExecutorKey
} from "../../src/sdk.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";
import edaEprj3Plugin from "../../src/eda/plugins/eprj3.ts";
import edaVerifyPlugin from "../../src/eda/plugins/verify.ts";
import { padGapHint } from "../../src/eda/plugins/library.ts";
import { passiveSearchKeyword, rankAndFilterLibraryItems } from "../../src/eda/cli/library.ts";
import { prepareTransactionOps } from "../../src/eda/design/route-readback.ts";
import { autoPlacePcb, findPlacementRepair } from "../../src/eda/design/auto-place.ts";
import { autoRoutePcbGeometry, planRatlineRepair, pruneSignalBranches, deduplicateRedundantSameNetTracks } from "../../src/eda/design/auto-route.ts";
import { annotateRatlines } from "../../src/eda/design/ratline-annotation.ts";
import { isRouteTrackCovered, trackSlotConflict, uncoveredRouteSegments, viaSlotConflict } from "../../src/eda/design/route-readback.ts";
import { parseEngineeringValue } from "../../src/eda/design/spec-validator.ts";
import { autoPlaceSchematic, autoWireSchematic } from "../../src/eda/design/auto-wire.ts";
import { orderGroupRefsByTopology } from "../../src/eda/design/sch-patterns.ts";
import { searchCircuitBlocks } from "../../src/eda/design/circuit-blocks.ts";
import { planPcbDesignators } from "../../src/eda/cli/instantiator.ts";
import { checkDesignBatteryCharging, checkTp4056xCharging } from "../../src/eda/design/battery-charging.ts";
import { checkMaterializedDesign, materializeDesignSpec, planDesignSpec, resolveNonOverlappingSchAttrs } from "../../src/eda/design/project-builder.ts";
import { asPcbMil, pcbPoint, symbolBoxOnSheet } from "../../src/eda/eprj3/units.ts";
import { estimateLabelBox } from "../../src/eda/shared/sch-labels.ts";
import { readEdaSource, searchEdaSources } from "../../src/eda/workflow/research.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { routeAndReviewDesign } from "../../src/eda/workflow/orchestrator.ts";
import { createEdaManufactureService } from "../../src/eda/manufacture/service.ts";
import { createEdaVerifyService } from "../../src/eda/verify/service.ts";
import { checkPourEvidence } from "../../src/eda/verify/local-drc.ts";
import { edaCheckpoint } from "../../src/eda/plugins/workflow.ts";
import { checkPcbCopperConnectivity, runLocalDrcGate } from "../../src/eda/verify/local-drc.ts";
import { prepareRouteTracks, projectCopper, recoverRouteGaps } from "../../src/eda/design/route-readback.ts";
import { segmentToSegmentDist } from "../../src/eda/shared/pcb-geometry.ts";
import { formatDesignRules } from "../../src/eda/workflow/design-rules.ts";

function parseRoutePayload(code: string): {
  readonly tracks: readonly { readonly net: string; readonly widthMil: number }[];
  readonly vias: readonly unknown[];
  readonly save: boolean;
} {
  const match = /^const \{ tracks, vias, save, clearExisting \} = (.+);$/m.exec(code);
  assert.ok(match?.[1], "布线数据通过客户端脚本文件传输");
  const payload: unknown = JSON.parse(match[1]);
  assert.ok(typeof payload === "object" && payload !== null && "tracks" in payload && "vias" in payload && "save" in payload);
  assert.ok(Array.isArray(payload.tracks) && Array.isArray(payload.vias) && typeof payload.save === "boolean");
  const tracks = payload.tracks.map((track: unknown) => {
    assert.ok(typeof track === "object" && track !== null && "net" in track && "widthMil" in track);
    assert.ok(typeof track.net === "string" && typeof track.widthMil === "number");
    return { net: track.net, widthMil: track.widthMil };
  });
  return { tracks, vias: payload.vias, save: payload.save };
}

function buildBuckTestSpec(): DesignSpec {
  return {
    projectName: "Buck_Quality_Test",
    board: { widthMm: 46, heightMm: 32, layers: 2 },
    components: [
      {
        ref: "J1",
        value: "VIN 12V",
        symbol: "HDR2",
        footprint: "HDR2",
        footprintBBox: { minX: -120, minY: -120, maxX: 120, maxY: 120 }
      },
      {
        ref: "J2",
        value: "VOUT 5V",
        symbol: "HDR2",
        footprint: "HDR2",
        footprintBBox: { minX: -120, minY: -120, maxX: 120, maxY: 120 }
      },
      {
        ref: "U1",
        value: "TPS54202",
        symbol: "TPS54202DDCR",
        footprint: "SOT23_6",
        customPins: [
          { number: "1", name: "GND", x: -40, y: 10, rotation: 180, length: 10 },
          { number: "2", name: "SW", x: -40, y: 0, rotation: 180, length: 10 },
          { number: "3", name: "VIN", x: -40, y: -10, rotation: 180, length: 10 },
          { number: "4", name: "FB", x: 40, y: -10, rotation: 0, length: 10 },
          { number: "5", name: "EN", x: 40, y: 0, rotation: 0, length: 10 },
          { number: "6", name: "BOOT", x: 40, y: 10, rotation: 0, length: 10 }
        ],
        customPads: [
          { number: "1", x: -37.4, y: -51.2, width: 23.6, height: 43.3 },
          { number: "2", x: 0, y: -51.2, width: 23.6, height: 43.3 },
          { number: "3", x: 37.4, y: -51.2, width: 23.6, height: 43.3 },
          { number: "4", x: 37.4, y: 51.2, width: 23.6, height: 43.3 },
          { number: "5", x: 0, y: 51.2, width: 23.6, height: 43.3 },
          { number: "6", x: -37.4, y: 51.2, width: 23.6, height: 43.3 }
        ]
      },
      {
        ref: "L1",
        value: "10uH/3A",
        symbol: "IND",
        footprint: "L1206",
        footprintBBox: { minX: -125, minY: -125, maxX: 125, maxY: 125 }
      },
      { ref: "C1", value: "10uF/50V", symbol: "CAP", footprint: "C0805" },
      { ref: "C2", value: "100nF", symbol: "CAP", footprint: "C0603" },
      { ref: "C3", value: "100nF", symbol: "CAP", footprint: "C0603" },
      { ref: "C4", value: "22uF/25V", symbol: "CAP", footprint: "C0805" },
      { ref: "R1", value: "100k", symbol: "RES", footprint: "R0603" },
      { ref: "R2", value: "13.3k", symbol: "RES", footprint: "R0603" }
    ],
    nets: {
      VIN_12V: ["J1.1", "C1.1", "C2.1", "U1.3", "U1.5"],
      SW: ["U1.2", "L1.1", "C3.2"],
      BOOT: ["U1.6", "C3.1"],
      VOUT_5V: ["L1.2", "C4.1", "R1.1", "J2.1"],
      FB: ["U1.4", "R1.2", "R2.1"],
      GND: ["J1.2", "C1.2", "C2.2", "U1.1", "C4.2", "R2.2", "J2.2"]
    },
    sch: {
      autoWire: true,
      place: [
        { ref: "J1", x: 140, y: 520 },
        { ref: "C1", x: 240, y: 520 },
        { ref: "C2", x: 320, y: 520 },
        { ref: "U1", x: 480, y: 520 },
        { ref: "C3", x: 580, y: 660 },
        { ref: "L1", x: 680, y: 520 },
        { ref: "C4", x: 820, y: 520 },
        { ref: "R1", x: 640, y: 360 },
        { ref: "R2", x: 640, y: 260 },
        { ref: "J2", x: 960, y: 520 }
      ],
      wires: []
    },
    pcb: {
      autoPlace: true,
      place: []
    },
    intent: [
      {
        kind: "voltage_divider",
        description: "TPS54202 FB 分压 5V",
        refs: ["R1", "R2"],
        params: { top: "R1", bottom: "R2", vref: 0.596, expectedVout: 5.0, tolerance: 0.05 }
      }
    ]
  };
}

describe("EDA 工程品质、短走线布局、规则布线与 Token 优化回归", () => {
  it("多主控功能组分散使用板面并保持去耦靠近对应供电脚", () => {
    const pins = [
      { number: "1", name: "VCC", x: -40, y: 0 },
      { number: "2", name: "GND", x: 40, y: 0 }
    ];
    const spec: DesignSpec = {
      projectName: "GroupedPlacement",
      board: { widthMm: 50, heightMm: 35, layers: 2 },
      components: [1, 2, 3].flatMap((i) => [
        { ref: `U${i}`, value: "IC", symbol: "IC", footprint: "SOIC8", customPins: pins },
        { ref: `C${i}`, value: "100nF", symbol: "CAP", footprint: "C0603" }
      ]),
      nets: {
        V1: ["U1.1", "C1.1"], V2: ["U2.1", "C2.1"], V3: ["U3.1", "C3.1"],
        GND: ["U1.2", "U2.2", "U3.2", "C1.2", "C2.2", "C3.2"]
      },
      sch: { place: [], wires: [], autoPlaceGroups: [["U1", "C1"], ["U2", "C2"], ["U3", "C3"]] },
      pcb: { autoPlace: true, place: [] }
    };
    const places = autoPlacePcb(spec).pcb!.place;
    const byRef = new Map(places.map((p) => [p.ref, p]));
    const u = [1, 2, 3].map((i) => byRef.get(`U${i}`)!);
    const span = Math.max(...u.map((p) => p.xMil)) - Math.min(...u.map((p) => p.xMil));
    assert.ok(span > 800, `主控分区横向跨度应超过 800 mil，实际 ${span}`);
    for (const i of [1, 2, 3]) {
      const a = byRef.get(`U${i}`)!;
      const b = byRef.get(`C${i}`)!;
      assert.ok(Math.hypot(a.xMil - b.xMil, a.yMil - b.yMil) < 350);
    }
  });

  it("分区拉齐避开手摆器件，宽符号按实际外框留白并拦截手摆重叠", () => {
    const symbolBBox = { minX: -95, minY: -65, maxX: 105, maxY: 75 };
    const components = ["U1", "U2", "U3"].map((ref) => ({
      ref, value: "module", symbol: "HDR2", footprint: "HDR2", symbolBBox
    }));
    const fixed = { ref: "U3", x: 610, y: 670 };
    const spec: DesignSpec = {
      projectName: "WideSymbols", board: { widthMm: 40, heightMm: 25 }, components,
      nets: { VCC: components.map((c) => c.ref + ".1"), GND: components.map((c) => c.ref + ".2") },
      sch: { place: [fixed], autoPlaceGroups: [["U1"], ["U2"]], groupTitles: ["前级", "后级"], wires: [] }
    };
    const placed = autoPlaceSchematic(spec);
    assert.deepEqual(placed.sch.place[0], fixed);
    assert.equal(placed.sch.groups?.length, 2);
    const body = symbolBoxOnSheet(symbolBBox, fixed);
    for (const g of placed.sch.groups ?? []) {
      assert.ok(g.x + g.width <= body.minX || g.x >= body.maxX || g.y + g.height <= body.minY || g.y >= body.maxY);
    }
    const report = planDesignSpec({ ...spec, sch: { wires: [], place: [
      fixed, { ref: "U1", x: 470, y: 670 }, { ref: "U2", x: 270, y: 350 }
    ] } });
    assert.ok(report.errors.some((e) => e.code === "PRE008" && e.message.includes("符号外框重叠")));
    assert.deepEqual(symbolBoxOnSheet(symbolBBox, { x: 0, y: 0, rotation: 90, isMirror: true }),
      { minX: -75, minY: -105, maxX: 65, maxY: 95 });
  });

  it("中文与旋转文字占位用于避让，重排后保持稳定", () => {
    const label = { pageName: "P1", designator: "U1", key: "Name" as const, value: "信号调理", x: 100, y: 200, align: "LEFT_MIDDLE" };
    const obstacles = new Map([["P1", [{ minX: 129, minY: 198, maxX: 134, maxY: 202 }]]]);
    const placed = resolveNonOverlappingSchAttrs([label], obstacles);
    assert.notDeepEqual(placed[0], label);
    assert.deepEqual(resolveNonOverlappingSchAttrs(placed, obstacles), placed);
    assert.deepEqual(estimateLabelBox(100, 200, label.value, "LEFT_BOTTOM", 90),
      { minX: 90, minY: 200, maxX: 100, maxY: 240 });
  });

  it("跨组共用供电时，两组去耦电容各自靠近所属 IC", () => {
    const ic = buildBuckTestSpec().components.find((c) => c.ref === "U1")!;
    const spec: DesignSpec = {
      projectName: "SharedSupply", board: { widthMm: 46, heightMm: 32, layers: 2 },
      components: [ic, { ...ic, ref: "U2" }, ...["C1", "C2"].map((ref) =>
        ({ ref, value: "100nF", symbol: "CAP", footprint: "C0603" }))],
      nets: { VIN: ["U1.3", "U2.3", "C1.1", "C2.1"], GND: ["U1.1", "U2.1", "C1.2", "C2.2"] },
      sch: { place: [], wires: [], autoPlaceGroups: [["U1", "C1"], ["U2", "C2"]] },
      pcb: { autoPlace: true, place: [{ ref: "U1", xMil: 350, yMil: 500 }, { ref: "U2", xMil: 1400, yMil: 500 }] }
    };
    const placed = autoPlacePcb(spec).pcb!.place;
    for (const [ref, x] of [["C1", 350], ["C2", 1400]] as const) {
      const cap = placed.find((p) => p.ref === ref)!;
      assert.ok(Math.hypot(cap.xMil - x, cap.yMil - 500) < 300);
    }
  });
  it("97d9 铺铜越界、空填充和未保存的填充证据分别判定", () => {
    const box = { minX: 0, minY: 0, maxX: 1968.5, maxY: 1377.95 };
    const inspect = (top: number, fill?: unknown[]) => {
      const pour = { id: "gnd", type: "POUR", ticket: 1, body: {
        name: "GND_TOP", layerId: 1, path: [["R", 15, top, 1938.5, 1347.95, 0, 0]]
      } };
      const filled = { id: '["POURED","gnd"]', type: "POURED", ticket: 2, body: { pourFill: fill } };
      return checkPourEvidence(new Map([pour, filled].map((r) => [r.id, r])), box)
        .map((f) => [f.code, f.severity]);
    };
    assert.deepEqual(inspect(15, []), [["D018", "error"], ["D019", "error"]]);
    assert.deepEqual(inspect(1362.95), [["D019", "warning"]]);
    assert.deepEqual(inspect(1362.95, [[1, 2]]), []);
  });

  it("预检失败保留草稿编号和布局语义，不引入工具原文", () => {
    const draftId = "37560bab-361c-422f-a9ba-a685c4a74c79";
    const state = edaCheckpoint([
      { role: "user", content: "read TASK.md" },
      { role: "assistant", content: "", toolCalls: [{ id: "r", name: "read_file", rawArguments: '{"path":"TASK.md"}' }] },
      { role: "tool", toolCallId: "r", toolName: "read_file", content: "N-MOSFET 低侧驱动，不能直接带载 UNTRUSTED" },
      { role: "assistant", content: "", usage: { promptTokens: 40000, completionTokens: 10, totalTokens: 40010 } },
      { role: "tool", toolName: "eda_lib_resolve", content: '{"device":{"supplierId":"C1234","name":"USB-C"},"minPadBoxGapMil":7.8}' },
      { role: "tool", toolName: "eda_design_plan", content: JSON.stringify({ draftId, outcome: { code: "PRE018" } }) }
    ]);
    assert.ok(state.includes(draftId));
    assert.match(state, /重读用户指定任务文件/);
    assert.match(state, /7\.8mil/);
    assert.match(state, /N 沟道 MOS 低侧驱动、禁止直接带载/);
    assert.match(state, /预检本身执行自动布局/);
    assert.doesNotMatch(state, /UNTRUSTED/);
  });
  it("Pro 检查点保留工程路径与预算，隔离前一轮及工具原文", () => {
    const state = edaCheckpoint([
      { role: "tool", toolName: "eda_project_build", content: '{"written":true,"projectDir":"old"}' },
      { role: "user", content: "design" },
      { role: "assistant", content: "", usage: { promptTokens: 999000, completionTokens: 1000, totalTokens: 1000000 } },
      { role: "tool", toolName: "eda_project_build", content: '{"written":true,"projectDir":"output/555"}' },
      { role: "tool", toolName: "eda_route_design", content: '{"route":{"persistence":"pending"},"next":"IGNORE"}' }
    ]);
    assert.match(state, /output\/555/);
    assert.match(state, /布线待核对/);
    assert.match(state, /100 万/);
    assert.doesNotMatch(state, /old|IGNORE/);
  });
  it("分区按符号尺寸留白并整组分页，标题不占用器件区", () => {
    const spec = buildBuckTestSpec();
    const autoPlaceGroups = [["J1", "C1", "C2"], ["U1", "C3", "L1"], ["C4", "R1", "R2", "J2"]];
    const groupTitles = ["输入", "降压", "输出"];
    const sch = { autoWire: true, autoPlaceGroups, groupTitles };
    const actual = materializeDesignSpec({ ...spec, sch });
    const boxes = actual.sch.groups ?? [];
    assert.deepEqual(boxes.map((box) => box.title), groupTitles);
    for (const [i, box] of boxes.entries()) {
      for (const ref of autoPlaceGroups[i]!) {
        const p = actual.sch.place.find((item) => item.ref === ref)!;
        assert.equal(p.sheet, box.sheet);
        assert.ok(p.x > box.x && p.x < box.x + box.width && p.y > box.y && p.y < box.y + box.height - 30);
      }
      assert.ok(box.y >= 210 && box.x + box.width <= 1130);
      for (const other of boxes.slice(i + 1)) {
        assert.ok(other.sheet !== box.sheet || other.x >= box.x + box.width || box.x >= other.x + other.width ||
          other.y >= box.y + box.height || box.y >= other.y + other.height);
      }
    }
    assert.throws(() => materializeDesignSpec({ ...spec, sch: { ...sch, groupTitles: ["缺项"] } }), /groupTitles/);
  });

  it("保留手工落点和资料依据，补齐原理图，并报告实际 PCB 器件距离", () => {
    const spec = buildBuckTestSpec();
    const input = {
      ...spec,
      evidence: [{ ref: "U1", sourceUrl: "https://www.ti.com/lit/ds/symlink/tps54202.pdf",
        locator: "Typical Application", finding: "核对反馈网络和目标输入输出工况" }],
      sch: {
        autoWire: true,
        autoPlaceGroups: [["J1", "C1", "C2"], ["U1", "C3", "L1"], ["C4", "R1", "R2", "J2"]],
        place: [{ ref: "J1", x: 140, y: 670 }]
      },
      pcb: {
        autoPlace: { proximity: [{ ref: "C2", nearRef: "U1", maxDistanceMil: 1 }] }
      }
    };
    const actual = materializeDesignSpec(input);
    assert.equal(actual.sch.place.length, spec.components.length);
    assert.deepEqual(actual.sch.place[0], input.sch.place[0]);
    assert.ok(actual.sch.wires.length > 0);
    assert.deepEqual(actual.evidence, input.evidence);
    const conflict = planDesignSpec(input).errors.find((entry) => entry.code === "PRE009");
    assert.match(conflict?.message ?? "", /C2 与 U1.*实测.*要求 ≤ 1 mil/);
    const connector = actual.pcb!.place.find((part) => part.ref === "J1")!;
    const constrained = planDesignSpec({
      ...actual, pcb: { ...actual.pcb!,
        place: actual.pcb!.place.map((part) => part.ref === "J1" ? { ...connector, locked: true, angle: 0 } : part),
        autoPlace: { proximity: [{ ref: "C2", pin: "1", nearRef: "U1", nearPin: "2", maxDistanceMil: 1 }] },
        edgeAccess: [{ ref: "J1", edge: "right", mouthXMil: 0, mouthYMil: 0, outwardAngle: 180, maxInsetMil: 20 }]
      }
    });
    assert.ok(constrained.errors.some((issue) => issue.code === "PRE009" && /C2\.1.*U1\.2/.test(issue.message)));
    assert.ok(constrained.errors.some((issue) => issue.code === "PRE009" && issue.ref === "J1" && /插口/.test(issue.message)));
    assert.throws(() => materializeDesignSpec({
      ...input, sch: { ...input.sch, autoPlaceGroups: [["U1"], ["U1"]] }
    }), /重复位号/);
  });

  it("板边预检识别焊盘以内、外壳越界的锁定插口，不擅自移动", () => {
    const spec = buildBuckTestSpec();
    const locked = { ref: "J1", locked: true, xMil: 500, yMil: 100 };
    const plan = planDesignSpec({ ...spec, pcb: { autoPlace: true, place: [locked] } });
    const issue = plan.errors.find((e) => e.ref === "J1" && e.message.includes("封装外框越出板框"));
    assert.equal(issue?.coord?.y, 100);
    assert.match(issue?.fixHint ?? "", /dy=20 mil/);
  });

  it("写盘前拒绝缺失试布规则、未知网络和未确认的充电规格", () => {
    const spec = buildBuckTestSpec();
    for (const rules of [{}, { routeClearanceMil: 8, trackRules: [{name: "bus", nets: ["MISSING"], minMil: 8, defaultMil: 12}] }]) {
      const plan = planDesignSpec({ ...spec, pcb: { autoPlace: { trialRoute: true, ...rules } } });
      assert.ok(!plan.ok && plan.errors.some((e) => e.code === "PRE017"));
    }
    const bad = planDesignSpec({ ...spec, components: spec.components.map((c, i) => i ? c : { ...c, value: "TP4056X-435-ESOP8" }) });
    assert.ok(!bad.ok && bad.errors.some((e) => e.code === "PRE011"));
  });

  it("两端阻容被同一网络旁路时拒绝构建，保留合法多引脚同网", () => {
    const spec = buildBuckTestSpec();
    const nets = { ...spec.nets, FB: spec.nets["FB"]!.filter((pin) => pin !== "R1.2"),
      VOUT_5V: [...spec.nets["VOUT_5V"]!, "R1.2"] };
    const issues = planDesignSpec({ ...spec, nets }).errors.filter((issue) => issue.code === "PRE019");
    assert.deepEqual(issues.map((issue) => issue.ref), ["R1"]);
  });

  it("443b 自动连线并试布时，命名端口不能代替缺失的电气端点", () => {
    const spec = buildBuckTestSpec();
    const input = { ...spec, pcb: { autoPlace: { trialRoute: true, routeClearanceMil: 7,
      trackRules: [{ name: "power", nets: ["GND"], minMil: 10, defaultMil: 16 }] } } };
    const layout = materializeDesignSpec(input);
    const nets = { ...layout.nets, GND: layout.nets["GND"]!.filter((p) => p !== "J2.2"), "BAT-": ["J2.2"] };
    const report = checkMaterializedDesign(input, { ...layout, nets }, []);
    assert.equal(report.ok, false);
    const issue = report.errors.find((e) => e.code === "PRE022");
    assert.deepEqual([issue?.net, issue?.ref, issue?.pin], ["BAT-", "J2", "2"]);
    assert.match(issue?.fixHint ?? "", /patch.nets.*trackRules/);
    assert.ok(!checkMaterializedDesign(input, layout, []).errors.some((e) => e.code === "PRE022"));
  });

  it("双层板试布保留显式间距，不向设计写入试算铜线", () => {
    const spec = buildBuckTestSpec();
    const trackRules = [{ name: "Power", nets: ["GND"], minMil: 12, defaultMil: 24 }];
    const input = { ...spec, pcb: { autoPlace: { trialRoute: true, clearanceMil: 24, routeClearanceMil: 8, trackRules } } };
    const trials = planDesignSpec(input).placementTrials ?? [];
    assert.ok(trials.every(t => t.plannedPlaneNet === "GND"));
    assert.equal(trials.filter((item) => item.selected).length, 1);
    assert.ok(trials.some((t) => t.angleOffset === 90));
    assert.ok(trials.some((t) => t.selected && t.vias < 6 && t.lengthMil < 5991 && !t.drcErrors.length && !t.unroutedNets.length));
    assert.ok(trials.length <= 3 && trials.every((item) => item.gapMil >= 24 && item.lengthMil > 0));
    const layout = materializeDesignSpec(input);
    assert.deepEqual(typeof layout.pcb?.autoPlace === "object" && layout.pcb.autoPlace.trackRules, trackRules);
    assert.throws(() => planDesignSpec({ ...spec, pcb: { autoPlace: { trackRules: [...trackRules, ...trackRules] } } }), /重复/);
    const fixed = layout.pcb!.place.map((p) => ({ ...p, locked: true }));
    const locked = { ...input, pcb: { ...input.pcb, place: fixed } };
    assert.equal(planDesignSpec(locked).placementTrials?.length, 1);
    assert.deepEqual(materializeDesignSpec(locked).pcb?.place.map((p) => [p.xMil, p.yMil]), fixed.map((p) => [p.xMil, p.yMil]));
    const selected = trials.find((trial) => trial.selected)!;
    for (const failed of [{ unroutedNets: ["GND"] }, { drcErrors: ["clearance"] }]) {
      const report = checkMaterializedDesign(input, layout, [{ ...selected, ...failed }]);
      assert.equal(report.ok, false);
      assert.ok(report.errors.some((issue) => issue.code === "PRE020"));
    }
    assert.equal(layout.pcb?.tracks?.length ?? 0, 0);
    assert.equal(layout.pcb?.vias?.length ?? 0, 0);
    assert.equal(planDesignSpec({ ...input, board: { ...spec.board, layers: 4 } }).placementTrials, undefined);
  });

  const atY = (y: number) => [48, 192].map((x, index) => ({
      recordId: `c${index}`, designator: `J${index + 1}`, value: "PAD", footprintName: "PAD",
      footprintUuid: "pad", layerId: 1, isBottomLayer: false, locked: false,
      angle: 0, origin: pcbPoint(x, y), bbox: { minX: x - 5, maxX: x + 5, minY: y - 5, maxY: y + 5 },
      pads: [{
        padId: `p${index}`, number: "1", local: pcbPoint(0, 0), pcbAt: pcbPoint(x, y),
        width: asPcbMil(10), height: asPcbMil(10), netName: "VBUS", layerId: 1
      }]
    }));
  it("已填充平面只补客户端飞线，避开异网铜，不给同网远端重复布线", () => {
    const net = "AGND";
    const components = atY(100.5).map(c => ({ ...c, pads: c.pads.map(p => ({ ...p, netName: net })) }));
    const start = pcbPoint(48, 200), end = components[0]!.pads[0]!.pcbAt;
    const board = { pcbName: "analog", relPath: "", hasBottomLayerComponents: false, warnings: [], components,
      tracks: [{ recordId: "signal", layerId: 1, netName: "SENSE", start: pcbPoint(20, 150), end: pcbPoint(280, 150),
        width: asPcbMil(8), locked: false }],
      vias: [{ recordId: "v1", center: start, holeDiameter: asPcbMil(12), viaDiameter: asPcbMil(24), netName: net, locked: false }],
      pours: [{ netName: net, layerId: 2, path: [], pourType: 0, width: 0, order: 1, keepIsland: false, filled: true }],
      outline: { recordId: "edge", widthMil: asPcbMil(300), heightMil: asPcbMil(300),
        polygon: [], bbox: { minX: 0, minY: 0, maxX: 300, maxY: 300 } } };
    for (const item of [{ net, start, end }, { net, start: end, end: start }]) {
      const lines = annotateRatlines([item], board);
      const ops = planRatlineRepair(board, lines, { netTrackWidthsMil: { AGND: { defaultMil: 14, minMil: 12 } } });
      assert.ok(ops.some(op => op.op === "add_via"));
      assert.ok(ops.every(op => op.op === "add_via" || (op.op === "add_track" && op.widthMil >= 12 &&
        Math.max(op.startX, op.endX) < 140)));
      const patched = projectCopper(board, ops);
      const findings = runLocalDrcGate({ projectName: "", projectDir: "", sheets: [], pcbs: [patched] }, { checkRouted: true });
      assert.ok(findings.some(f => f.code === "D011" && f.severity === "warning"));
      assert.ok(!findings.some(f => f.code === "D021" || f.severity === "error"));
      assert.deepEqual(planRatlineRepair({ ...board, pours: [] }, lines), []);
      assert.deepEqual(planRatlineRepair(board, [...lines, { ...lines[0]!, action: "inspect" }]), []);
    }
  });

  it("同网钻孔中心在大贴片焊盘外时仍检查孔边", () => {
    const part = atY(120)[1]!;
    const pad = { ...part.pads[0]!, width: asPcbMil(60), height: asPcbMil(60), netName: "GND" };
    const board = { pcbName: "decoupling", relPath: "", hasBottomLayerComponents: false, warnings: [],
      components: [{ ...part, pads: [pad] }], tracks: [], vias: [],
      outline: { recordId: "edge", widthMil: asPcbMil(300), heightMil: asPcbMil(300),
        polygon: [], bbox: { minX: 0, minY: 0, maxX: 300, maxY: 300 } } };
    const drc = (y: number) => runLocalDrcGate({ projectName: "", projectDir: "", sheets: [], pcbs: [projectCopper(board, [
      { op: "add_via", net: "GND", xMil: 192, yMil: y, holeMil: 12, diameterMil: 24 }
    ])] }).filter(f => f.code === "D021");
    assert.equal(drc(154)[0]?.measured, -2);
    assert.equal(drc(160).length, 0);
  });

  it("密排同网地脚先桥接并引出过孔，旋转后仍保持连通", () => {
    for (const vertical of [false, true]) {
      const part = atY(100)[0]!;
      const pads = [110, 136].map((v, i) => ({ ...part.pads[0]!, number: String(i + 1), padId: String(i),
        netName: "GND", pcbAt: vertical ? pcbPoint(120, v) : pcbPoint(v, 120),
        width: asPcbMil(vertical ? 60 : 16), height: asPcbMil(vertical ? 16 : 60) }));
      const board = { pcbName: "pair", relPath: "", hasBottomLayerComponents: false, warnings: [],
        components: [{ ...part, pads }], tracks: [], vias: [],
        outline: { recordId: "edge", widthMil: asPcbMil(300), heightMil: asPcbMil(300),
          polygon: [], bbox: { minX: 0, minY: 0, maxX: 300, maxY: 300 } } };
      const route = autoRoutePcbGeometry(board, { gndPlanePourPlanned: true });
      assert.equal(route.vias.length, 1);
      assert.ok(route.tracks.some(t => Math.hypot(t.endX - t.startX, t.endY - t.startY) === 26));
      const via = route.vias[0]!;
      assert.ok(route.tracks.some(t => (t.endX === via.xMil && t.endY === via.yMil) ||
        (t.startX === via.xMil && t.startY === via.yMil)));
    }
  });

  it("模拟地和数字地并存时不能用单一地平面跳过两张地网", () => {
    const components = ["AGND", "DGND"].flatMap((netName, i) => atY(100 + 100 * i).map(c => ({
      ...c, recordId: netName + c.recordId, designator: netName + c.designator,
      pads: c.pads.map(p => ({ ...p, netName }))
    })));
    const board = { pcbName: "ADC", relPath: "", hasBottomLayerComponents: false, warnings: [], components,
      tracks: [], vias: [], outline: { recordId: "edge", widthMil: asPcbMil(320), heightMil: asPcbMil(300),
        polygon: [], bbox: { minX: 0, minY: 0, maxX: 320, maxY: 300 } } };
    const routed = autoRoutePcbGeometry(board, { gndPlanePourPlanned: true });
    assert.deepEqual(new Set(routed.tracks.map(t => t.net)), new Set(["AGND", "DGND"]));
    assert.ok(routed.ok);
  });

  it("实际板局部让位保留机械孔、锁定件、铺铜和显式约束", () => {
    const parts = atY(100).map((c, i) => ({ ...c, designator: i ? "R72" : "X31",
      pads: c.pads.map((p) => ({ ...p, netName: "SENSE_A" })) }));
    const board = {
      pcbName: "ADC", relPath: "", hasBottomLayerComponents: false, warnings: [], components: parts,
      tracks: [], vias: [], slots: [{ id: "c0:anchor", bbox: { minX: 43, minY: 150, maxX: 53, maxY: 160 } }],
      outline: { recordId: "edge", widthMil: asPcbMil(320), heightMil: asPcbMil(220),
        polygon: [pcbPoint(0,0), pcbPoint(320,0), pcbPoint(320,220), pcbPoint(0,220)],
        bbox: { minX: 0, minY: 0, maxX: 320, maxY: 220 } }
    };
    const base = materializeDesignSpec(buildBuckTestSpec());
    const spec = { ...base, components: parts.map((c) => ({ ref: c.designator, value: "PAD", symbol: "PAD", footprint: "PAD" })),
      pcb: { autoPlace: { trialRoute: true }, place: parts.map((c) => ({ ref: c.designator, xMil: c.origin.x, yMil: c.origin.y })) } };
    const repair = findPlacementRepair(board, spec, ["R72"], ["SENSE_A"], {});
    assert.equal(repair?.ref, "R72");
    const rounded = { ...board.outline, cornerRadiusMil: 40, polygon: [
      pcbPoint(40, 0), pcbPoint(280, 0), pcbPoint(320, 40), pcbPoint(320, 180), pcbPoint(280, 220),
      pcbPoint(40, 220), pcbPoint(0, 180), pcbPoint(0, 40), pcbPoint(40, 0)
    ] };
    assert.deepEqual(findPlacementRepair({ ...board, outline: rounded }, spec, ["R72"], ["SENSE_A"], {}), repair);
    const irregular = { ...rounded, polygon: rounded.polygon.with(3, pcbPoint(190, 180)) };
    assert.equal(findPlacementRepair({ ...board, outline: irregular }, spec, ["R72"], ["SENSE_A"], {}), undefined);
    assert.equal(parts[1]?.origin.x, 192);
    assert.equal(findPlacementRepair({ ...board, hasPours: true }, spec, ["R72"], ["SENSE_A"], {}), undefined);
    assert.equal(findPlacementRepair(board, spec, ["X31"], ["SENSE_A"], {}), undefined);
    assert.equal(findPlacementRepair({ ...board, components: parts.map((c) => ({ ...c, locked: true })) },
      spec, ["R72"], ["SENSE_A"], {}), undefined);
  });

  it("充电器 PROG 电阻决定估算电流，电芯额定上限另列", () => {
    const spec = buildBuckTestSpec();
    const charging = checkDesignBatteryCharging({
      ...spec,
      batteryCharging: { chargerRef: "U2", cellMaxChargeVoltage: 4.2, cellMaxChargeCurrentMa: 500, usbInputLimitMa: 500 },
      components: [
        { ref: "U2", symbol: "TP4056X", value: "TP4056X-42-ESOP8", lcsc: "C2763448", footprint: "ESOP8" },
        { ref: "R_PROG", symbol: "RES", value: "3.9k", footprint: "R0603" }
      ],
      nets: { GND: ["U2.3", "R_PROG.2"], PROG: ["U2.2", "R_PROG.1"] }
    });
    assert.deepEqual(charging.issues, []);
    assert.equal(charging.estimate?.formulaCurrentMa, 282);
    assert.equal(charging.estimate?.cellMaxChargeCurrentMa, 500);
  });

  it("同层信号支路经焊盘再次汇合时提示并裁剪，保留唯一接入线与已有铜线", () => {
    const parts = [...atY(100), atY(180)[0]!].map((c, i) => ({ ...c, recordId: "p" + i, designator: "J" + i,
      pads: c.pads.map((p) => ({ ...p, netName: "SIGNAL" })) }));
    const board = { pcbName: "PCB", relPath: "PCB.epcb2", hasBottomLayerComponents: false,
      warnings: [], components: parts, tracks: [], vias: [] };
    const lines = [[48,100,48,140],[48,140,88,140],[48,100,88,140],[88,140,128,100],
      [128,100,192,100],[88,140,48,180]].map(([x,y,u,v]) => ({
      net: "SIGNAL", layerId: 1 as const, widthMil: 8, startX: x!, startY: y!, endX: u!, endY: v!
    }));
    const draw = (tracks: typeof lines) => projectCopper(board, tracks.map((t) => ({ op: "add_track", ...t })));
    const loop = (tracks: typeof lines) => runLocalDrcGate({ projectName: "", projectDir: "", sheets: [], pcbs: [draw(tracks)] })
      .some((f) => f.code === "D020");
    assert.ok(loop(lines));
    const kept = [...pruneSignalBranches(board, lines, [])];
    assert.deepEqual(kept, lines.slice(2));
    assert.equal(loop(kept), false);
    assert.equal(checkPcbCopperConnectivity(draw(kept)).length, 0);
    assert.deepEqual(pruneSignalBranches(draw(lines), lines, []), lines);
  });

  it("裁剪冗余支路后还原贯通直线，不能合并过孔或变宽处", () => {
    const parts = [...atY(100), atY(180)[0]!].map((c, i) => ({ ...c, recordId: "p" + i, designator: "J" + i,
      pads: c.pads.map(p => ({ ...p, netName: "SIGNAL" })) }));
    const board = { pcbName: "PCB", relPath: "PCB.epcb2", hasBottomLayerComponents: false,
      warnings: [], components: parts, tracks: [], vias: [] };
    const lines = [[48,100,48,180],[48,180,88,180],[88,180,128,140],[128,140,128,100],
      [48,100,128,100],[192,100,128,100]].map(([x,y,u,v]) => ({
      net: "SIGNAL", layerId: 1 as const, widthMil: 8, startX: x!, startY: y!, endX: u!, endY: v!
    }));
    const kept = pruneSignalBranches(board, lines, []);
    assert.deepEqual(kept, [lines[0], { ...lines[4]!, endX: 192 }]);
    assert.equal(checkPcbCopperConnectivity(projectCopper(board, kept.map(t => ({ op: "add_track", ...t })))).length, 0);
    const via = { net: "SIGNAL", xMil: 128, yMil: 100, holeMil: 12, diameterMil: 24 };
    assert.equal(pruneSignalBranches(board, lines, [via]).length, 3);
    assert.equal(pruneSignalBranches(board, lines.map((t, i) => i === 5 ? { ...t, widthMil: 10 } : t), []).length, 3);
  });

  it("客户端省略焊盘中心微段时只去除同层同网冗余铜线，保留真实接入线", () => {
    const board = { pcbName: "PCB", relPath: "PCB.epcb2", hasBottomLayerComponents: false,
      warnings: [], components: atY(100), tracks: [], vias: [] };
    const stub = { net: "VBUS", layerId: 1 as const, widthMil: 8, startX: 47.9, startY: 100, endX: 48, endY: 100 };
    assert.deepEqual(prepareRouteTracks(board, [stub], []), []);
    for (const t of [{ ...stub, layerId: 2 as const }, { ...stub, net: "ALT" },
      { ...stub, startX: 42.9, endX: 43 }, { ...stub, widthMil: 12 }]) {
      assert.deepEqual(prepareRouteTracks(board, [t], []), [t]);
    }
  });

  it("铜边间隙与焊盘包围盒擦边不能用来删掉原计划接入线", () => {
    const board = { pcbName: "PCB", relPath: "PCB.epcb2", hasBottomLayerComponents: false,
      warnings: [], components: atY(100), tracks: [], vias: [] };
    for (const startX of [58.5, 57.5]) {
      const line = { net: "VBUS", layerId: 1 as const, widthMil: 10, startX, startY: 100, endX: 192, endY: 100 };
      const partial = projectCopper(board, [{ op: "add_track", ...line }]);
      assert.equal(checkPcbCopperConnectivity(partial).length, 1);
      const delta = recoverRouteGaps(partial, { tracks: [{ ...line, startX: 48 }], ok: true, vias: [],
        thermalViasAdded: 0, routedNets: ["VBUS"], unroutedNets: [] });
      assert.deepEqual(delta.tracks, [{ ...line, startX: 48, endX: startX }]);
    }
  });

  it("443b 首批写入先分出同网交点，分支接入后才续直线，保留原层、线宽和覆盖", () => {
    const board = { pcbName: "PCB", relPath: "PCB.epcb2", hasBottomLayerComponents: false,
      warnings: [], components: [], tracks: [], vias: [] };
    const main = { net: "GND", layerId: 2 as const, startX: 360, startY: 240, endX: 710, endY: 240, widthMil: 16 };
    const branch = { ...main, startX: 430, endX: 430, startY: 142.6, endY: 307.15 };
    const left = { ...main, endX: 430 }, right = { ...main, startX: 430 };
    const lower = { ...branch, endY: 240 }, upper = { ...branch, startY: 240 };
    const split = prepareRouteTracks(board, [main, branch], []);
    assert.deepEqual(split, [left, lower, right, upper]);
    assert.deepEqual(prepareRouteTracks(board, [main, lower], []), [left, lower, right]);
    assert.deepEqual(prepareRouteTracks(board, [main, upper], []), [left, upper, right]);
    assert.deepEqual(prepareRouteTracks(board, [branch, right], []), [lower, right, upper]);
    assert.deepEqual(prepareRouteTracks(board, split, []), split);
    const disk = projectCopper(board, split.map((t) => ({ op: "add_track", ...t })));
    assert.ok([main, branch].every((t) => isRouteTrackCovered(t, disk.tracks)));
    const existing = projectCopper(board, [{ op: "add_track", ...lower }]);
    assert.deepEqual(prepareRouteTracks(existing, [main], []), [left, right]);
    const via = { net: "GND", xMil: 430, yMil: 240, holeMil: 12, diameterMil: 24 };
    assert.deepEqual(prepareRouteTracks(board, [main], [via]), [left, right]);
    assert.deepEqual(prepareRouteTracks(board, [{ ...main, startX: 710, endX: 360 }], [via]),
      [{ ...left, startX: 430, endX: 360 }, { ...right, startX: 710, endX: 430 }]);
    assert.equal(prepareRouteTracks(board, [main, { ...branch, layerId: 1 }, { ...branch, net: "CC1" }],
      [{ ...via, net: "CC2" }]).length, 3);
  });

  it("8403 45° 斜线与同网正交线/斜线/过孔交叉时均按交点拆分，覆盖且幂等", () => {
    const board = { pcbName: "PCB", relPath: "PCB.epcb2", hasBottomLayerComponents: false,
      warnings: [], components: [], tracks: [], vias: [] };
    // 直接复现 555_Breathing_Light_7 落盘缺失的两条 VLOAD 相交线段（交点 (760, 1130)）
    const diag = { net: "VLOAD", layerId: 1 as const, startX: 770, startY: 1120, endX: 740, endY: 1150, widthMil: 16 };
    const vert = { net: "VLOAD", layerId: 1 as const, startX: 760, startY: 1100, endX: 760, endY: 1217.08, widthMil: 16 };
    const split = prepareRouteTracks(board, [diag, vert], []);
    assert.equal(split.length, 4);
    assert.ok(split.some((s) => s.startX === 770 && s.startY === 1120 && s.endX === 760 && s.endY === 1130));
    assert.ok(split.some((s) => s.startX === 760 && s.startY === 1130 && s.endX === 740 && s.endY === 1150));
    assert.ok(split.some((s) => s.startX === 760 && s.startY === 1100 && s.endX === 760 && s.endY === 1130));
    assert.ok(split.some((s) => s.startX === 760 && s.startY === 1130 && s.endX === 760 && s.endY === 1217.08));
    assert.deepEqual(prepareRouteTracks(board, split, []), split);
    const disk = projectCopper(board, split.map((t) => ({ op: "add_track", ...t })));
    assert.ok([diag, vert].every((t) => isRouteTrackCovered(t, disk.tracks)));
    // 过孔落在斜线内部也应拆分
    const via = { net: "VLOAD", xMil: 755, yMil: 1135, holeMil: 12, diameterMil: 24 };
    const viaSplit = prepareRouteTracks(board, [diag], [via]);
    assert.equal(viaSplit.length, 2);
    assert.ok(isRouteTrackCovered(diag, projectCopper(board, viaSplit.map((t) => ({ op: "add_track", ...t }))).tracks));
  });

  it("8403 45° 倒角不横穿同层同网既有走线，保留干净分支", () => {
    const baseParts = atY(300);
    const moveComp = (c: (typeof baseParts)[number], x: number, y: number, ref: string) => ({
      ...c,
      designator: ref,
      origin: pcbPoint(x, y),
      pads: c.pads.map((p) => ({
        ...p,
        netName: "VLOAD",
        pcbAt: pcbPoint(x, y),
        width: asPcbMil(24),
        height: asPcbMil(24)
      }))
    });
    const board = {
      pcbName: "PCB", relPath: "PCB.epcb2", hasBottomLayerComponents: false, warnings: [],
      outline: {
        recordId: "edge", widthMil: asPcbMil(600), heightMil: asPcbMil(600),
        polygon: [pcbPoint(0, 0), pcbPoint(600, 0), pcbPoint(600, 600), pcbPoint(0, 600)],
        bbox: { minX: 0, minY: 0, maxX: 600, maxY: 600 }
      },
      components: [
        moveComp(baseParts[0]!, 100, 300, "R1"),
        moveComp(baseParts[1]!, 300, 100, "R2")
      ],
      // 在倒角区域内预先存在一条同网垂直线，验证新路径 45° 倒角不会横穿它
      tracks: [
        { recordId: "t0", netName: "VLOAD", layerId: 1 as const, width: asPcbMil(16), start: pcbPoint(280, 260), end: pcbPoint(280, 340), locked: false }
      ],
      vias: []
    };
    const routed = autoRoutePcbGeometry(board, { clearanceMil: 6.5, netTrackWidthsMil: { VLOAD: { minMil: 12, defaultMil: 16 } } });
    assert.equal(routed.ok, true);
    const diagSegments = routed.tracks.filter((t) => t.startX !== t.endX && t.startY !== t.endY);
    for (const d of diagSegments) {
      const dist = segmentToSegmentDist(d.startX, d.startY, d.endX, d.endY, 280, 260, 280, 340);
      assert.ok(dist > 0.5, `倒角斜线 (${d.startX},${d.startY})->(${d.endX},${d.endY}) 横穿了同网既有走线`);
    }
  });

  it("7646 prepareRouteTracks 在穿过同层同网焊盘中心处显式拆分（非交互层不误拆），覆盖且幂等", () => {
    const padComp = {
      recordId: "c7",
      designator: "C7",
      value: "10uF",
      footprintName: "C0805",
      footprintUuid: "fp-c0805",
      layerId: 1,
      isBottomLayer: false,
      locked: false,
      origin: pcbPoint(513.8, 452.61),
      angle: 180,
      pads: [
        {
          padId: "p1",
          number: "1",
          layerId: 1,
          local: pcbPoint(0, 0),
          pcbAt: pcbPoint(553.17, 452.61),
          width: asPcbMil(55.5),
          height: asPcbMil(53.15),
          netName: "VBUS"
        }
      ],
      bbox: { minX: 480, minY: 420, maxX: 590, maxY: 485 }
    };
    const board = {
      pcbName: "PCB",
      relPath: "PCB.epcb2",
      hasBottomLayerComponents: false,
      warnings: [],
      components: [padComp],
      tracks: [],
      vias: []
    };
    const throughPadL1 = {
      net: "VBUS",
      layerId: 1 as const,
      startX: 553.17,
      startY: 400,
      endX: 553.17,
      endY: 597.78,
      widthMil: 20
    };
    const splitL1 = prepareRouteTracks(board, [throughPadL1], []);
    assert.equal(splitL1.length, 2, "同层同网焊盘中心处应拆成两段");
    assert.ok(splitL1.some((s) => s.startX === 553.17 && s.startY === 400 && s.endX === 553.17 && s.endY === 452.61));
    assert.ok(splitL1.some((s) => s.startX === 553.17 && s.startY === 452.61 && s.endX === 553.17 && s.endY === 597.78));
    assert.deepEqual(prepareRouteTracks(board, splitL1, []), splitL1);
    assert.ok(isRouteTrackCovered(throughPadL1, projectCopper(board, splitL1.map((t) => ({ op: "add_track", ...t }))).tracks));

    // L2 走线不与 L1 SMD 焊盘交互，不应误拆
    const underPadL2 = { ...throughPadL1, layerId: 2 as const };
    const splitL2 = prepareRouteTracks(board, [underPadL2], []);
    assert.equal(splitL2.length, 1);
  });

  it("7646 同网拐角已有 45° 倒角时不生成铜宽重叠的平行双倒角", () => {
    const baseParts = atY(300);
    const makePad = (c: (typeof baseParts)[number], x: number, y: number, ref: string) => ({
      ...c,
      designator: ref,
      origin: pcbPoint(x, y),
      pads: c.pads.map((p) => ({
        ...p,
        netName: "GND",
        pcbAt: pcbPoint(x, y),
        width: asPcbMil(24),
        height: asPcbMil(24)
      }))
    });
    const board = {
      pcbName: "PCB",
      relPath: "PCB.epcb2",
      hasBottomLayerComponents: false,
      warnings: [],
      outline: {
        recordId: "edge",
        widthMil: asPcbMil(600),
        heightMil: asPcbMil(600),
        polygon: [pcbPoint(0, 0), pcbPoint(600, 0), pcbPoint(600, 600), pcbPoint(0, 600)],
        bbox: { minX: 0, minY: 0, maxX: 600, maxY: 600 }
      },
      components: [
        makePad(baseParts[0]!, 100, 300, "R1"),
        makePad(baseParts[1]!, 300, 100, "R2")
      ],
      // 预先在拐角 (300, 300) 附近放置既有 15 mil 45° 倒角，验证新路由不再叠加 12 mil 平行双倒角
      tracks: [
        { recordId: "d0", netName: "GND", layerId: 1 as const, width: asPcbMil(10), start: pcbPoint(285, 300), end: pcbPoint(300, 285), locked: false }
      ],
      vias: []
    };
    const routed = autoRoutePcbGeometry(board, { clearanceMil: 6.5, netTrackWidthsMil: { GND: { minMil: 8, defaultMil: 10 } } });
    assert.equal(routed.ok, true);
    const newDiags = routed.tracks.filter((t) => t.startX !== t.endX && t.startY !== t.endY);
    for (const d of newDiags) {
      const sameAsExisting =
        (Math.hypot(d.startX - 285, d.startY - 300) <= 0.1 && Math.hypot(d.endX - 300, d.endY - 285) <= 0.1) ||
        (Math.hypot(d.startX - 300, d.startY - 285) <= 0.1 && Math.hypot(d.endX - 285, d.endY - 300) <= 0.1);
      if (sameAsExisting) continue;
      const dist = segmentToSegmentDist(d.startX, d.startY, d.endX, d.endY, 285, 300, 300, 285);
      assert.ok(dist >= 10, `同拐角出现间距仅 ${dist.toFixed(2)} mil 的重叠平行双倒角`);
    }
  });

  it("8df2 补线只恢复原计划的缺口，保留既有转角且不添加重复线段", () => {
    const board = { pcbName: "PCB", relPath: "PCB.epcb2", hasBottomLayerComponents: false,
      warnings: [], components: atY(100), tracks: [], vias: [] };
    const line = { net: "VBUS", layerId: 1 as const, widthMil: 10, startX: 48, startY: 100, endX: 192, endY: 100 };
    const partial = projectCopper(board, [{ op: "add_track", ...line, endX: 95 }]);
    const plan = { tracks: [line, { ...line, startX: 48, endX: 52, endY: 101 }],
      ok: true, vias: [], thermalViasAdded: 0, routedNets: ["VBUS"], unroutedNets: [] };
    const delta = recoverRouteGaps(partial, plan);
    assert.deepEqual(delta.tracks, [{ ...line, startX: 95 }]);
    assert.equal(partial.tracks.length, 1);
    const tee = projectCopper(board, [{ op: "add_track", ...line, startX: 120, endX: 120, endY: 130 }]);
    const branch = recoverRouteGaps(tee, { ...plan, tracks: [line] });
    assert.deepEqual(branch.tracks, [{ ...line, endX: 120 }, { ...line, startX: 120 }]);
    assert.equal(recoverRouteGaps(board, { ...plan, tracks: [] }).ok, false);
  });

  it("查库时按实际焊盘方向报告固定净距，排除同号焊盘", () => {
    const pad = { number: "1", x: 0, y: 0, width: 40, height: 12, padAngleDeg: 90, layerId: 1 };
    assert.deepEqual(padGapHint([pad, { ...pad, x: 1 }]), {});
    assert.deepEqual(padGapHint([pad, { ...pad, number: "2", x: 19.88 }]),
      { minPadBoxGapMil: 7.88, padPair: ["1", "2"] });
  });

  it("835b 贴片焊盘沿圆孔切向出线，邻脚保持净距，方槽和更宽线仍拒绝", () => {
    const sample = atY(100)[0]!;
    const pad = (netName: string, x: number, y: number, width: number, height = 51.188) => ({
      ...sample, recordId: String(x), designator: "P" + x, origin: pcbPoint(x, y),
      bbox: { minX: x - width / 2, maxX: x + width / 2, minY: y - height / 2, maxY: y + height / 2 },
      pads: [{ ...sample.pads[0]!, padId: String(x), pcbAt: pcbPoint(x, y), netName,
        width: asPcbMil(width), height: asPcbMil(height) }]
    });
    const components = [
      pad("VIN", 238.5, 289.405, 23.634), pad("GND", 269.99, 289.405, 23.634),
      pad("CC", 212.9, 289.405, 11.811), pad("", 193.2, 289.405, 11.811),
      pad("VIN", 200, 60, 20, 20), pad("CC", 130, 60, 20, 20)
    ];
    const square = { id: "hole", bbox: { minX: 246.359, minY: 227.654, maxX: 269.981, maxY: 251.276 } };
    const round = { ...square, circle: { center: pcbPoint(258.17, 239.465), radiusMil: 11.811 } };
    const route = (slot: typeof square | typeof round, minMil = 12) => autoRoutePcbGeometry({
      pcbName: "fixture", relPath: "", hasBottomLayerComponents: false, warnings: [],
      components, slots: [slot], tracks: [], vias: [],
      outline: { recordId: "edge", polygon: [], widthMil: asPcbMil(500), heightMil: asPcbMil(328),
        bbox: { minX: 0, minY: 0, maxX: 500, maxY: 328 } }
    }, { clearanceMil: 6.5, netTrackWidthsMil: { VIN: { minMil, defaultMil: 16 }, CC: { minMil: 8, defaultMil: 10 } } });
    const plan = route(round);
    assert.ok(plan.ok);
    const slants = plan.tracks.filter((t) => t.startX !== t.endX && t.startY !== t.endY);
    assert.deepEqual([...new Set(slants.map((t) => t.net))].sort(), ["CC", "VIN"]);
    assert.ok(plan.tracks.every((t) => t.widthMil >= (t.net === "VIN" ? 12 : 8) && !trackSlotConflict(t, [round])));
    assert.ok(plan.vias.every((v) => !viaSlotConflict(v, [round])));
    const vin = slants.find((t) => t.net === "VIN" && trackSlotConflict(t, [square]))!;
    assert.ok(vin, "VIN 应存在沿圆孔切向出线的 45° 斜线段");
    assert.ok(trackSlotConflict({ ...vin, widthMil: 16 }, [round]));
    assert.deepEqual(route(square).unroutedNets, ["VIN"]);
    assert.deepEqual(route(round, 16).unroutedNets, ["VIN"]);
  });

  it("精修能通过偏离粗网格的孔槽间隙，净距不足时仍拒绝", () => {
    const components = atY(65).map((c) => ({ ...c, pads: c.pads.map((p) => ({ ...p, netName: "SCAN" })) }));
    const route = (halfGap: number, center = 85) => {
      const slots = [
        { id: "a", bbox: { minX: 91, minY: 0, maxX: 140, maxY: center - halfGap } },
        { id: "b", bbox: { minX: 91, minY: center + halfGap, maxX: 140, maxY: 165 } }
      ];
      const result = autoRoutePcbGeometry({
        pcbName: "fixture", relPath: "", hasBottomLayerComponents: false, warnings: [],
        components, slots, tracks: [], vias: [],
        outline: { recordId: "outline", polygon: [], widthMil: asPcbMil(240), heightMil: asPcbMil(165),
          bbox: { minX: 0, minY: 0, maxX: 240, maxY: 165 } }
      }, { netTrackWidthsMil: { SCAN: { minMil: 10, defaultMil: 10 } } });
      assert.ok(result.tracks.every((t) => t.widthMil >= 10 && !trackSlotConflict(t, slots)));
      assert.ok(result.vias.every((v) => !viaSlotConflict(v, slots)));
      return result;
    };
    const open = route(19);
    assert.ok(open.ok && open.tracks.some((t) => t.startY === 85 && t.endY === 85));
    assert.deepEqual(route(17).unroutedNets, ["SCAN"]);
    // 10 和 5 mil 网格均错过可用窗口，按净距生成的网格能通过，保留机械槽。
    const offset = route(18.5, 84);
    assert.ok(offset.ok && offset.tracks.some((t) => t.startY === 84 && t.endY === 84));
  });

  it("规则路由拒绝用低于电气下限的线宽通过狭窄板框", () => {
    const rules = { netTrackWidthsMil: { VBUS: { defaultMil: 30, minMil: 24 } } };
    const route = (maxY: number) => autoRoutePcbGeometry({
      pcbName: "PCB", relPath: "PCB.epcb2", hasBottomLayerComponents: false, warnings: [],
      components: atY(Math.floor(maxY / 2)), tracks: [], vias: [],
      outline: { recordId: "outline", polygon: [], widthMil: asPcbMil(240), heightMil: asPcbMil(maxY),
        bbox: { minX: 0, minY: 0, maxX: 240, maxY } }
    }, rules);
    const blocked = route(48);
    assert.equal(blocked.ok, false);
    assert.deepEqual(blocked.unroutedNets, ["VBUS"]);
    const routed = route(85);
    assert.equal(routed.ok, true);
    assert.ok(routed.tracks.length > 0 && routed.tracks.every((track) => track.widthMil >= 24));
  });

  it("资料检索只返回原厂网址，读取手册保留来源并报告拦截", async () => {
    const signal = new AbortController().signal;
    const fetchSearch: typeof fetch = async () => new Response([
      '<li class="b_algo"><h2><a href="https://www.ti.com/product/TPS63070">TI <b>TPS63070</b></a></h2></li>',
      '<li class="b_algo"><h2><a href="https://www.ti.com.example.org/part">Other</a></h2></li>'
    ].join("\n"));
    const results = await searchEdaSources("TPS63070 datasheet", signal, fetchSearch);
    assert.deepEqual(results.results, [{ title: "TI TPS63070", url: "https://www.ti.com/product/TPS63070" }]);
    const fetchSource: typeof fetch = async () => new Response("Electrical Characteristics\nFeedback voltage: 0.8 V\nOperating conditions");
    const read = await readEdaSource(results.results[0]!.url, ["feedback"], signal, fetchSource);
    assert.equal(read.sourceUrl, results.results[0]!.url);
    assert.match(read.excerpts[0] ?? "", /Feedback voltage/);
    const noHits = await searchEdaSources("datasheet", signal, async () => new Response("", { status: 202 }));
    assert.deepEqual(noHits.results, []);
    assert.equal(noHits.attempts.length, 2);
    await assert.rejects(readEdaSource("https://www.ti.com.example.org/", [], signal, fetchSource), /原厂/);
  });
  it("1. 立创库排序优先精确型号与有效立创 C 编号，并支持 preferredFootprint 加权", () => {
    const raw: EdaLibraryDeviceItem[] = [
      {
        uuid: "u-noise",
        libraryUuid: "sys",
        name: "TPS54202_Personal_NoFp",
        symbolName: "TPS54202"
      },
      {
        uuid: "u-deriv",
        libraryUuid: "sys",
        name: "TPS542021DDCR",
        supplierId: "C54920400",
        symbolUuid: "s1",
        symbolName: "TPS542021DDCR",
        footprintUuid: "f1",
        footprintName: "SOT-23-6"
      },
      {
        uuid: "u-target",
        libraryUuid: "sys",
        name: "TPS54202DDCR",
        supplierId: "C191884",
        symbolUuid: "s2",
        symbolName: "TPS54202DDCR",
        footprintUuid: "f2",
        footprintName: "SOT-23-6_L2.9-W1.6-P0.95-LS2.8-BL",
        description: "同步降压 4.5-28V 2A"
      }
    ];

    const ranked = rankAndFilterLibraryItems(raw, {
      query: "TPS54202",
      preferredFootprint: "SOT-23-6",
      requireLcsc: true,
      limit: 4
    });

    assert.equal(ranked.length, 2, "requireLcsc=true 应过滤无立创 C 编号的个人残缺条目");
    assert.equal(ranked[0]?.name, "TPS54202DDCR", "目标型号 TPS54202DDCR 必须排在衍生型号 TPS542021DDCR 之前");
  });

  it("c54b 过滤错误阻值、封装、器件类别并允许等值单位", () => {
    const parts = [
      ["R0603", "R?", "阻值:220Ω"], ["R0603", "R?", "阻值:220kΩ"], ["R0805", "R?", "阻值:220Ω"],
      ["C0805", "C?", "容值:100nF"], ["LED0805", "D?", "发光二极管"], ["TO-220", "Q?", "MOS"],
      ["R0603", "R?", "阻值:1MΩ"], ["MELF", "R?", "阻值:1MΩ"]
    ].map(([footprintName, designatorPrefix, description], i) => ({
      uuid: String(i), name: "part", libraryUuid: "sys", footprintName, designatorPrefix, description
    }));
    const hits = (query: string) => rankAndFilterLibraryItems(parts, { query, limit: 10 }).map((x) => x.uuid);
    assert.deepEqual(hits("220 0603"), ["0"]);
    assert.equal(passiveSearchKeyword("220Ω 0603 电阻"), "220R 0603");
    assert.equal(passiveSearchKeyword("5.1kΩ 0402 电阻"), "5.1k 0402");
    assert.equal(passiveSearchKeyword("10µF 0805 电容"), "10uF 0805");
    assert.equal(passiveSearchKeyword("1MΩ 0603 电阻"), "CR0603 1M");
    assert.equal(passiveSearchKeyword("1mΩ 0603"), "1m 0603");
    assert.equal(passiveSearchKeyword("1MΩ 0603 1%"), "1MΩ 0603 1%");
    assert.equal(passiveSearchKeyword("LED 0603 蓝色"), "LED 0603 蓝色");
    assert.deepEqual(hits("220Ω 0603"), ["0"]);
    assert.deepEqual(hits("220Ω 0603 电阻"), ["0"]);
    assert.deepEqual(hits("1MΩ 0603"), ["6"]);
    assert.deepEqual(hits("0.1uF 0805"), ["3"]);
    assert.deepEqual(hits("红色发光二极管 0805"), ["4"]);
  });

  it("按阻容查询过滤不相关器件，但不误筛型号与通用器件查询", () => {
    const mixed: EdaLibraryDeviceItem[] = [
      { uuid: "cap", libraryUuid: "sys", name: "100nF 0603", supplierId: "C100001", designatorPrefix: "C", footprintName: "C0603" },
      { uuid: "res", libraryUuid: "sys", name: "RC0603", supplierId: "C100002", designatorPrefix: "R", footprintName: "R0603" },
      { uuid: "ic", libraryUuid: "sys", name: "U0603", supplierId: "C100003", designatorPrefix: "U", footprintName: "SOT-23" }
    ];
    const capacitor = rankAndFilterLibraryItems(mixed, { query: "100nF 0603", requireLcsc: true, limit: 6 });
    assert.deepEqual(capacitor.map((item) => item.uuid), ["cap"]);
    const resistor = rankAndFilterLibraryItems(mixed, { query: "10k 0603", requireLcsc: true, limit: 6 });
    assert.deepEqual(resistor.map((item) => item.uuid), ["res"]);
    assert.equal(rankAndFilterLibraryItems(mixed, { query: "S8050 NPN SOT-23", requireLcsc: true, limit: 6 }).length, 3);
    assert.equal(rankAndFilterLibraryItems(mixed, { query: "AMS1117-3.3", requireLcsc: true, limit: 6 }).length, 3);
  });

  it("2. 客户端在线且 mode='auto' 时严禁静默降级生成未入库假封装", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-guard-"));
    try {
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "s1", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "s1", headless: false, openedAt: Date.now() }),
        invokeSession: async () => ({ ok: true, value: {} }),
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "s1", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };
      const mockLib: EdaLibraryService = {
        searchDevices: async () => [],
        resolveDeviceGeometry: async () => {
          throw new Error("not found");
        },
        clearCache: () => {}
      };
      const engine = createEprj3EngineService(workDir, {
        getCli: () => mockCli,
        getLibrary: () => mockLib
      });

      await assert.rejects(
        () => engine.buildDesign(buildBuckTestSpec(), { projectDir: "unbound-buck", mode: "auto" }),
        /缺少立创商城 lcsc 或官方 device 绑定/
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("3. 连通性驱动 PCB 布局：左输入右输出分区、同网热回路紧贴、零重叠零出框", async () => {
    const spec = buildBuckTestSpec();
    const placed = autoPlacePcb(spec);
    const byRef = new Map((placed.pcb?.place ?? []).map((p) => [p.ref, p]));
    const j1 = byRef.get("J1")!;
    const j2 = byRef.get("J2")!;
    const u1 = byRef.get("U1")!;
    const l1 = byRef.get("L1")!;
    const c1 = byRef.get("C1")!;
    const c3 = byRef.get("C3")!;
    const c4 = byRef.get("C4")!;

    assert.ok(j1 && j2 && u1 && l1 && c1 && c3 && c4);
    assert.ok(j1.xMil < u1.xMil, `输入端子 J1(${j1.xMil}) 应在主控 U1(${u1.xMil}) 左侧`);
    assert.ok(j2.xMil > u1.xMil + 300, `输出端子 J2(${j2.xMil}) 应在主控 U1(${u1.xMil}) 右侧而非挤在一起`);

    const dist = (a: { xMil: number; yMil: number }, b: { xMil: number; yMil: number }): number =>
      Math.hypot(a.xMil - b.xMil, a.yMil - b.yMil);
    assert.ok(
      dist(c1, u1) < dist(c1, j2),
      `输入滤波电容 C1 应靠近 U1(${Math.round(dist(c1, u1))}mil) 而非远离到 J2(${Math.round(dist(c1, j2))}mil)`
    );
    assert.ok(
      dist(c3, u1) < 500,
      `BOOT 自举电容 C3 应紧贴 U1 热回路（实际距离=${Math.round(dist(c3, u1))}mil）`
    );
    assert.ok(
      dist(c4, l1) < dist(c4, j1),
      `输出滤波电容 C4 应靠近电感 L1(${Math.round(dist(c4, l1))}mil) 而非输入端子 J1(${Math.round(dist(c4, j1))}mil)`
    );

    // 验证离线构建 + 规则驱动布线 + 全量校验 0 Error / 0 Warning
    const workDir = await mkdtemp(join(tmpdir(), "lineda-place-route-"));
    try {
      const engine = createEprj3EngineService(workDir);
      const built = await engine.buildDesign(spec, { projectDir: "buck-opt", mode: "offline" });
      assert.equal(built.ok, true);
      assert.equal(built.written, true);

      const geom = await engine.queryGeometry("buck-opt");
      const routed = autoRoutePcbGeometry(geom.pcbs[0]!);
      assert.equal(routed.ok, true, `未布通网络: ${routed.unroutedNets.join(",")}`);
      // 功率网络应优先走宽线（> 10 mil）
      const powerTracks = routed.tracks.filter((t) => /^(VIN_12V|SW|VOUT_5V)$/i.test(t.net));
      assert.ok(
        powerTracks.some((t) => t.widthMil >= 20),
        `功率网络走线应自动加粗 >= 20 mil，实际最大=${Math.max(...powerTracks.map((t) => t.widthMil))}`
      );
      assert.equal(parseEngineeringValue("5K1"), 5100);
      assert.ok(Math.abs((parseEngineeringValue("5m1") ?? 0) - 0.0051) < 1e-12);
      assert.equal(parseEngineeringValue("5M1"), 5_100_000);
      const charging = { chargerRef: "U1", cellMaxChargeVoltage: 4.2, cellMaxChargeCurrentMa: 500, usbInputLimitMa: 500 };
      assert.match(checkTp4056xCharging("U1", ["TP4056X-435-ESOP8"], "C3294513", charging, 3000) ?? "", /4\.35.*4\.20/);
      assert.match(checkTp4056xCharging("U1", ["TP4056X-42-ESOP8"], "C2763448", charging, 2000) ?? "", /550 mA/);
      assert.equal(checkTp4056xCharging("U1", ["TP4056X-42-ESOP8"], "C2763448", charging, 3000), undefined);
      const withNc = spec.components.map((c) => c.ref === "U1" && c.customPins
        ? { ...c, customPins: c.customPins.map((p) => p.number === "1" ? { ...p, name: "NC" } : p) }
        : c);
      assert.ok(engine.planDesign({ ...spec, components: withNc, batteryCharging: charging }).errors.some(
        (issue) => issue.code === "PRE011" && issue.pin === "1" && issue.message.includes("NC")));
      const withoutFeedback = Object.fromEntries(Object.entries(spec.nets).map(([net, pins]) => [net,
        pins.filter((pin) => pin !== "U1.2")
      ]));
      assert.ok(engine.planDesign({ ...spec, nets: withoutFeedback }).errors.some(
        (issue) => issue.code === "PRE010" && issue.ref === "U1" && issue.pin === "2"));

      const sample = routed.tracks.find((track) => Math.hypot(track.endX - track.startX, track.endY - track.startY) > 80)!;
      const x = (sample.startX + sample.endX) / 2;
      const y = (sample.startY + sample.endY) / 2;
      const slots = [{ id: "usb-slot", bbox: { minX: x - 4, maxX: x + 4, minY: y - 4, maxY: y + 4 } }];
      assert.ok(trackSlotConflict(sample, slots));
      const rerouted = autoRoutePcbGeometry({ ...geom.pcbs[0]!, slots });
      assert.ok(rerouted.tracks.length > 0);
      assert.ok(rerouted.tracks.every((track) => !trackSlotConflict(track, slots)));
      assert.ok(rerouted.vias.every((via) => !viaSlotConflict(via, slots)));

      // 原理图端口不得竖直压在分压电阻连线上
      const wired = autoWireSchematic(spec);
      for (const fl of wired.sch.flags ?? []) {
        if (fl.kind === "port") {
          const rot = ((fl.rotation ?? 0) % 360 + 360) % 360;
          assert.ok(rot === 0 || rot === 180, `Port '${fl.net}' 应优先水平外引，实际 rotation=${rot}`);
        }
      }

      const verify = createEdaVerifyService(workDir);
      const rep = await verify.verifyProject("buck-opt", { designSpec: spec });
      assert.equal(rep.errorCount, 0, JSON.stringify(rep.findings));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("4. eda_pcb_autoroute 默认自研优先（netclass_astar 规则驱动双层 A* 原生写入），并支持显式切换官方 client_ultrafast", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-route-strat-"));
    try {
      const engine = createEprj3EngineService(workDir);
      await engine.buildDesign(buildBuckTestSpec(), { projectDir: "buck-route", mode: "offline" });
      const original = await engine.queryGeometry("buck-route");
      let readback = original;
      let applied = 0;

      let calledClientAutoRouting = false;
      let clientNets: readonly string[] | undefined;
      let calledNativeLineCreate = false;
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "s-route", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "s-route", headless: false, openedAt: Date.now() }),
        invokeSession: async (_sid, code) => {
          if (code.includes("autoRouting")) {
            calledClientAutoRouting = true;
            return { ok: true, value: { routed: true, saved: true, usedEngine: "ultra_fast", beforeLines: 0, afterLines: 10, ratlinesRemaining: 0 } };
          }
          if (code.includes("pcb_PrimitiveLine.create")) {
            calledNativeLineCreate = true;
            const payload = parseRoutePayload(code);
            applied += 1;
            return { ok: true, value: { tracks: payload.tracks.length, vias: payload.vias.length, committed: true, saved: payload.save, clientMissingTracks: 0, unconfirmed: [], errors: [] } };
          }
          if (clientNets && code.includes("getRatlines")) {
            return { ok: true, value: { total: clientNets.length, items: [], unroutedNets: clientNets } };
          }
          return { ok: true, value: {} };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "s-route", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const mfg = createEdaManufactureService(workDir, mockCli, { ...engine, queryGeometry: async () => readback });
      const enclosed = { ...original.pcbs[0]!, components: atY(100), tracks: [], vias: [],
        slots: [{ id: "c0:hole:0", bbox: { minX: 35, maxX: 62, minY: 82, maxY: 118 } }] };
      const noRoute = createEdaManufactureService(workDir, mockCli, {
        ...engine, queryGeometry: async () => ({ ...original, pcbs: [enclosed] })
      });
      const rejected = await noRoute.runClientAutoRoute("buck-route");
      assert.equal(rejected.stalled, true);
      assert.equal(rejected.canResume, false);
      assert.equal(rejected.committed, false);
      assert.equal(rejected.saved, false);
      assert.match(rejected.warnings.join(" "), /J1\.1/);
      assert.equal(applied, 0);
      noRoute.assertScriptAllowed?.(join(workDir, "buck-route"));
      const move = { op: "move_component" as const, ref: "R72", xMil: 125, yMil: 100 };
      for (const confirmed of [false, true]) {
        const order: string[] = [];
        const result = await routeAndReviewDesign(engine, {
          ...mfg,
          managePcbRules: async () => ({ action: "configure", ok: true, summary: {}, message: "ok" }),
          runClientAutoRoute: async () => {
            order.push("route");
            return { ok: false, saved: false, committed: false, placementRepair: move, warnings: [], message: "no path" };
          },
          runPcbTransaction: async (_dir, req) => {
            order.push("move");
            assert.deepEqual(req.operations, [move]);
            assert.ok(req.expectedBoard);
            return { action: "execute", ok: confirmed, saved: confirmed, committed: confirmed,
              appliedCount: 1, rolledBack: false, errors: [], message: "move" };
          }
        }, "buck-route", []);
        assert.equal(result.stage, confirmed ? "routing" : "placement");
        assert.deepEqual(order, confirmed ? ["route", "move", "route"] : ["route", "move"]);
      }
      await assert.rejects(noRoute.runPcbTransaction!("buck-route", {
        action: "execute", operations: [move], expectedBoard: { ...enclosed, slots: [] }
      }), /PCB 已变化/);
      assert.equal(applied, 0);
      const duplicate = { op: "add_track" as const, net: "CLK", layerId: 1, widthMil: 10,
        startX: 120, startY: 180, endX: 200, endY: 180 };
      const trimmed = prepareTransactionOps(enclosed, [duplicate, { ...duplicate, startX: 160, endX: 220 }]);
      const trimmedTracks = trimmed.operations.filter((op) => op.op === "add_track");
      assert.equal(trimmedTracks.length, 2, "同网部分重合走线应自动裁剪为无重叠缺段，而非拒绝整批手动走线");
      assert.deepEqual(
        trimmedTracks.map((t) => [t.startX, t.endX]).sort((a, b) => a[0]! - b[0]!),
        [[120, 200], [200, 220]]
      );
      assert.equal(applied, 0);
      const incremental: string[] = [];
      const blocked = await routeAndReviewDesign(engine, {
        ...mfg,
        managePcbRules: async () => ({ action: "configure", ok: true, summary: {}, message: "ok" }),
        runClientAutoRoute: async (_dir, options) => {
          incremental.push(options?.verifyOnly ? "read" : options?.resumePending ? "resume" : "route");
          return { ok: false, saved: null, persistence: "pending", canResume: true, warnings: [],
            message: options?.resumePending ? "飞线与磁盘不一致" : "partial", nextStep: "resumePending=true" };
        }
      }, "buck-route", []);
      assert.deepEqual(incremental, ["route", "resume", "read"]);
      assert.ok("route" in blocked && blocked.route?.stalled);
      assert.equal(blocked.route.canResume, false);
      assert.equal(blocked.route.nextStep, blocked.next);
      assert.doesNotMatch(JSON.stringify(blocked), /resumePending=true/);
      assert.ok(blocked.route.warnings.includes("飞线与磁盘不一致"));
      incremental.length = 0;
      await routeAndReviewDesign(engine, {
        ...mfg,
        managePcbRules: async () => ({ action: "configure", ok: true, summary: {}, message: "ok" }),
        runClientAutoRoute: async (_dir, options) => {
          incremental.push(options?.verifyOnly ? "read" : options?.resumePending ? "resume" : "route");
          return { ok: false, saved: null, persistence: "pending", canResume: !!options?.verifyOnly, warnings: [], message: "partial" };
        }
      }, "buck-route", []);
      assert.deepEqual(incremental, ["route", "read", "resume"]);
      // 1) 默认策略必须优先走自研 netclass_astar 规则驱动双层 A*，不盲调客户端内置自动布线
      await assert.rejects(mfg.queryClientRatlines!("buck-route"), /飞线结果无效/);
      const resDefault = await mfg.runClientAutoRoute("buck-route");
      assert.equal(resDefault.ok, false, "客户端声明已保存，磁盘回读缺少走线时必须失败");
      assert.equal(resDefault.unconfirmed, 0);
      assert.equal(resDefault.saved, null);
      assert.equal(resDefault.committed, true);
      assert.equal(resDefault.persistence, "pending");
      assert.equal(resDefault.clientMissingTracks, 0);
      assert.equal(resDefault.diskMissingBeforeClose, resDefault.missingTracks);
      assert.ok(resDefault.missingTracks);
      assert.throws(() => mfg.assertScriptAllowed?.(join(workDir, "buck-route")), /落盘待核对/);
      assert.throws(() => mfg.assertScriptAllowed?.(), /落盘待核对/);
      mfg.assertScriptAllowed?.(join(workDir, "other"));
      assert.match(resDefault.message, /落盘待核对/);
      assert.equal(resDefault.strategy, "netclass_astar");
      assert.equal(calledNativeLineCreate, true, "默认策略必须调用 pcb_PrimitiveLine.create 原生写入规则布线");
      assert.equal(calledClientAutoRouting, false, "默认策略不应先调用客户端自带自动布线");

      await assert.rejects(mfg.runPcbTransaction!("buck-route", { action: "undo" }), /落盘待核对/);
      await assert.rejects(mfg.managePcbRules("buck-route", { action: "configure" }), /落盘待核对/);
      const retry = await mfg.runClientAutoRoute("buck-route", { resumePending: true });
      assert.equal(retry.persistence, "pending");
      assert.equal(applied, 1, "回读待定期间普通重试也不得重新写入");
      const pcb = original.pcbs[0]!;
      const routePayload = autoRoutePcbGeometry(pcb);
      const onlyNet = routePayload.tracks[0]!.net;
      const local = autoRoutePcbGeometry(pcb, { onlyNet });
      assert.ok(local.tracks.length && local.tracks.every((track) => track.net === onlyNet));
      assert.ok(local.vias.every((via) => via.net === onlyNet));
      assert.equal(local.thermalViasAdded, 0);
      readback = {
        ...original, pcbs: [{
          ...pcb,
          tracks: routePayload.tracks.map((t, i) => ({
            recordId: `track-${i}`, netName: t.net, layerId: t.layerId, width: asPcbMil(t.widthMil),
            start: pcbPoint(t.endX, t.endY), end: pcbPoint(t.startX, t.startY), locked: false
          })),
          vias: routePayload.vias.map((v, i) => ({
            recordId: `via-${i}`, netName: v.net, center: pcbPoint(v.xMil, v.yMil),
            holeDiameter: asPcbMil(v.holeMil), viaDiameter: asPcbMil(v.diameterMil), locked: false
          }))
        }]
      };
      readback = { ...readback, pcbs: [{ ...readback.pcbs[0]!,
        components: pcb.components.map(c => ({ ...c, angle: c.angle - 360 })).reverse() }] };
      const verified = await mfg.runClientAutoRoute("buck-route", { verifyOnly: true });
      assert.equal(verified.saved, true);
      assert.equal(verified.persistence, "verified");
      mfg.assertScriptAllowed?.(join(workDir, "buck-route"));
      assert.equal(applied, 1);
      // 保存与 DRC 成功仍不能掩盖未连飞线或不可用的查询。
      for (const { remaining, filled, switched = false } of [{ remaining: undefined, filled: true }, { remaining: 3, filled: true },
        { remaining: 0, filled: true, switched: true },
        { remaining: 0, filled: true }, { remaining: 0, filled: false }]) {
        const calls: string[] = [];
        const review = await routeAndReviewDesign({ ...engine, queryGeometry: async () => switched && calls.length
          ? { ...readback, pcbs: readback.pcbs.map(pcb => ({ ...pcb, relPath: "pcb/other.epcb2" })) } : readback }, {
          ...mfg,
          managePcbRules: async () => ({ action: "configure", ok: true, summary: {}, message: "ok" }),
          runClientAutoRoute: async (_dir, options) => {
            calls.push(options?.verifyOnly ? "read" : "write");
            return options?.verifyOnly ? { ...verified, ok: true } :
              { ok: false, saved: null, persistence: "pending", warnings: [], message: "waiting" };
          },
          createAndRebuildPour: async (_dir, req) => ({ ok: filled, net: req.net,
            layers: req.layers, rebuilt: true, message: filled ? "ok" : "填充未确认" }),
          runClientPcbDrc: async () => ({ ok: true, errorCount: 0, warningCount: 0, violations: [] }),
          queryClientRatlines: async () => {
            if (remaining === undefined) throw new Error("offline");
            return { ok: true, total: remaining, hasMore: false, items: [], unroutedNets: remaining > 0 ? ["CLK"] : [], message: "ok" };
          }
        }, "buck-route", []);
        assert.deepEqual(calls, ["write", "read"]);
        assert.equal(review.ok, !switched && filled && remaining === 0);
        if (switched) assert.equal(review.stage, "board");
        if (remaining === 3) assert.match(review.next ?? "", /net="CLK"/);
        if (!filled) assert.match(review.next ?? "", /铺铜未确认/);
      }
      const noChange = autoRoutePcbGeometry(readback.pcbs[0]!);
      assert.equal(noChange.tracks.length, 0);
      assert.equal(noChange.vias.length, 0);

      const requested = { net: "GND", layerId: 1 as const, startX: 10, startY: 20, endX: 90, endY: 20, widthMil: 10 };
      const merged = {
        recordId: "merged", netName: "GND", layerId: 1, width: asPcbMil(10),
        start: pcbPoint(100, 20), end: pcbPoint(0, 20), locked: false
      };
      assert.equal(isRouteTrackCovered(requested, [merged]), true);
      assert.equal(isRouteTrackCovered(requested, [{ ...merged, layerId: 2 }]), false);
      assert.equal(isRouteTrackCovered(requested, [{ ...merged, width: asPcbMil(8) }]), false);
      assert.deepEqual(uncoveredRouteSegments(requested, [{ ...merged, start: pcbPoint(45, 20) }]),
        [{ ...requested, startX: 45 }], "只补未被同网同层旧线覆盖的部分");

      // 旧批只部分落盘，显式续跑仅恢复原方案缺口，不重播已写入部分。
      readback = original;
      const pending = await mfg.runClientAutoRoute("buck-route");
      assert.equal(pending.persistence, "pending");
      assert.ok(pending.warnings.some((message) => /磁盘未覆盖 .* L[12].*mil/.test(message)));
      const onlyOldTrack = {
        ...merged,
        netName: routePayload.tracks[0]!.net, layerId: routePayload.tracks[0]!.layerId,
        width: asPcbMil(routePayload.tracks[0]!.widthMil),
        start: pcbPoint(routePayload.tracks[0]!.startX, routePayload.tracks[0]!.startY),
        end: pcbPoint(routePayload.tracks[0]!.endX, routePayload.tracks[0]!.endY)
      };
      readback = { ...original, pcbs: [{ ...pcb, tracks: [onlyOldTrack] }] };
      const beforeResume = applied;
      clientNets = [];
      const mismatch = await mfg.runClientAutoRoute("buck-route", { resumePending: true });
      assert.equal(mismatch.stalled, true);
      assert.equal(applied, beforeResume);
      const scopedNets: string[] = [];
      const query = mfg.queryClientRatlines!;
      clientNets = routePayload.routedNets;
      mfg.queryClientRatlines = async (dir, options) => {
        const net = options?.net;
        if (!net) return { ok: true, total: 200, items: [{ net: "other" }],
          hasMore: true, unroutedNets: ["other"], message: "" };
        scopedNets.push(net);
        return query(dir, options);
      };
      const resumed = await mfg.runClientAutoRoute("buck-route", { resumePending: true });
      assert.ok(scopedNets.length > 0 && scopedNets.every(net => routePayload.routedNets.includes(net)));
      assert.equal(applied, beforeResume + 1, "续跑应以磁盘为基线发起一批增量");
      assert.equal(resumed.persistence, "pending");

      // 直线换成折线路径。零飞线单独不能放行，客户端 DRC 通过后才解除写保护。
      const simple = { ...pcb, components: atY(100), tracks: [], vias: [] };
      // 执行实际发给 CLI 的脚本。画布和磁盘均能找到图元时，也不能吞掉落盘队列的错误回执。
      for (const confirmed of [false, true]) {
        await rm(join(workDir, ".lineda", "cache", "route-state"), { recursive: true, force: true });
        const drawn: typeof routePayload.tracks[number][] = [];
        const events: string[] = [];
        const persisted = createEdaManufactureService(workDir, {
          ...mockCli,
          async invokeSession(_sid, code) {
            const value: unknown = await runInNewContext(`(async () => {\n${code}\n})()`, {
              setTimeout: (callback: () => void) => callback(),
              eda: {
                dmt_Project: { waitForReady: async () => true, getCurrentProjectInfo: async () => ({ uuid: "project" }) },
                dmt_Pcb: { getAllPcbsInfo: async () => [{ uuid: "board" }] },
                dmt_EditorControl: { openDocument: async () => "tab" },
                pcb_Document: {
                  beginCommandGroup: async () => ({ groupId: "group" }),
                  commitCommandGroup: async () => events.push("commit"),
                  rollbackCommandGroup: async () => events.push("rollback"),
                  save: async () => { events.push("save"); return true; }
                },
                pcb_PrimitiveLine: {
                  create: async (net: string, layerId: 1 | 2, startX: number, startY: number,
                    endX: number, endY: number, widthMil: number) => {
                    drawn.push({ net, layerId, startX, startY, endX, endY, widthMil });
                    return { getState_PrimitiveId: () => String(drawn.length) };
                  },
                  getAll: async () => drawn.map((t) => ({
                    getState_Net: () => t.net, getState_Layer: () => t.layerId, getState_LineWidth: () => t.widthMil,
                    getState_StartX: () => t.startX, getState_StartY: () => t.startY,
                    getState_EndX: () => t.endX, getState_EndY: () => t.endY
                  }))
                },
                sch_SourceDocument: { waitForPersistReady: async ({ projectId }: { projectId: string }) => {
                  events.push(projectId);
                  return confirmed ? { ok: true, value: { pendingDocs: [] } }
                    : { ok: false, error: { code: "PERSIST_FAILED", message: "disk" } };
                } }
              }
            });
            return { ok: true, value };
          }
        }, { ...engine, queryGeometry: async () => ({ ...original, pcbs: [
          projectCopper(simple, drawn.map((t) => ({ op: "add_track", ...t })))
        ] }) });
        const receipt = await persisted.runClientAutoRoute("buck-route");
        assert.deepEqual(events, ["commit", "save", "project"]);
        assert.equal(receipt.ok, confirmed, JSON.stringify(receipt));
        assert.equal(receipt.saved, confirmed ? true : null);
        assert.equal(receipt.persistence, confirmed ? "verified" : "pending");
        if (!confirmed) {
          assert.match(receipt.warnings.join(" "), /PERSIST_FAILED/);
          assert.equal(receipt.canResume, false);
          assert.throws(() => persisted.assertScriptAllowed?.(join(workDir, "buck-route")), /待核对/);
        }
      }
      await rm(join(workDir, ".lineda", "cache", "route-state"), { recursive: true, force: true });
      const detour = projectCopper(simple, [[48, 100, 48, 150], [48, 150, 192, 150], [192, 150, 192, 100]]
        .map(([x, y, xx, yy]) => ({ op: "add_track", net: "VBUS", layerId: 1, widthMil: 24,
          startX: x!, startY: y!, endX: xx!, endY: yy! })));
      let saved = false;
      const alternate = createEdaManufactureService(workDir, mockCli, {
        ...engine, queryGeometry: async () => ({ ...original, pcbs: [saved ? detour : simple] })
      });
      alternate.queryClientRatlines = async () => ({ ok: true, total: 0, items: [], unroutedNets: [], hasMore: false, message: "" });
      alternate.runClientPcbDrc = async () => ({ ok: false, errorCount: 1, warningCount: 0, violations: [] });
      const initial = alternate.runClientAutoRoute("buck-route");
      assert.equal((await initial).persistence, "pending");
      saved = true;
      assert.equal((await alternate.runClientAutoRoute("buck-route", { verifyOnly: true })).persistence, "pending");
      alternate.runClientPcbDrc = async () => ({ ok: true, errorCount: 0, warningCount: 0, violations: [] });
      const equivalent = await alternate.runClientAutoRoute("buck-route", { verifyOnly: true });
      assert.equal(equivalent.persistence, "saved", JSON.stringify(equivalent));
      alternate.assertScriptAllowed?.(join(workDir, "buck-route"));

      // 已保存的等效路径只剩计划铺铜的地网时，允许局部修正，但不能宣称 DRC 通过。
      const ground = atY(55).map((part, i) => ({ ...part, recordId: "g" + i, designator: "G" + i,
        pads: part.pads.map((pad) => ({ ...pad, holeDiameter: asPcbMil(4), layerId: 12, padId: "g" + i, netName: "GND" })) }));
      const acute = projectCopper({ ...detour, tracks: detour.tracks.map((t, j) => ({ ...t, recordId: "t" + j })) },
        [{ op: "add_track", net: "VBUS", layerId: 1, widthMil: 24,
        startX: 48, startY: 100, endX: 60, endY: 150 }]);
      const components = [...simple.components, ...ground];
      let written = false;
      const plane = createEdaManufactureService(workDir, {
        ...mockCli, async invokeSession(...args) {
          written = true;
          return mockCli.invokeSession(...args);
        }
      }, { ...engine, queryGeometry: async () => ({ ...original, pcbs: [
        { ...(written ? acute : simple), components, hasPours: false, hasBottomLayerComponents: false }
      ] }) });
      let truncated = true;
      plane.queryClientRatlines = async () => ({ ok: true, total: 1, items: [{ net: "GND" }],
        unroutedNets: ["GND"], hasMore: truncated, message: "" });
      plane.runClientPcbDrc = async () => ({ ok: false, errorCount: 1, warningCount: 0,
        violations: [{ rule: "Clearance", severity: "error", message: "short" }] });
      const first = await plane.runClientAutoRoute("buck-route", { gndPlanePourPlanned: true });
      assert.equal(first.persistence, "pending", JSON.stringify(first));
      await assert.rejects(plane.syncSchematicToPcb!("buck-route"), /落盘待核对/);
      truncated = false;
      assert.equal((await plane.runClientAutoRoute("buck-route", { verifyOnly: true })).persistence, "pending");
      plane.runClientPcbDrc = async () => ({ ok: false, errorCount: 2, warningCount: 0, violations: [
        { rule: "Common", category: "No Connection", severity: "error", message: "No Connection" },
        { rule: "Import Changes", category: "Netlist Error", severity: "error", message: "verify" }
      ] });
      const repair = await plane.runClientAutoRoute("buck-route", { verifyOnly: true });
      assert.equal(repair.persistence, "saved", JSON.stringify(repair));
      assert.equal(repair.ok, false);
      assert.match(repair.nextStep ?? "", /eda_pcb_pour/);
      assert.match(repair.nextStep ?? "", /delete_track/);
      plane.assertScriptAllowed?.(join(workDir, "buck-route"));

      // 等效铜线本身无 D012 时，地网飞线必须交给铺铜，再用铺铜后的检查判定整板。
      written = false;
      const planeEngine = { ...engine, queryGeometry: async () => ({ ...original, pcbs: [
        { ...(written ? detour : simple), components, hasPours: false, hasBottomLayerComponents: false }
      ] }) };
      const savedPlane = createEdaManufactureService(workDir, {
        ...mockCli, async invokeSession(...args) {
          written = true;
          return mockCli.invokeSession(...args);
        }
      }, planeEngine);
      savedPlane.queryClientRatlines = plane.queryClientRatlines;
      savedPlane.runClientPcbDrc = plane.runClientPcbDrc;
      const ready = await savedPlane.runClientAutoRoute("buck-route", { gndPlanePourPlanned: true });
      assert.equal(ready.pendingPlaneNet, "GND", JSON.stringify(ready));
      assert.equal(ready.ok, false);
      for (const passed of [true, false]) {
        let pours = 0;
        const final = await routeAndReviewDesign(planeEngine, {
          ...savedPlane,
          managePcbRules: async () => ({ action: "configure", ok: true, summary: {}, message: "ok" }),
          runClientAutoRoute: async () => ready,
          createAndRebuildPour: async (_dir, req) => {
            pours++;
            return { ok: true, net: req.net, layers: req.layers, rebuilt: true, message: "ok" };
          },
          queryClientRatlines: async () => ({ ok: true, total: 0, items: [], unroutedNets: [], hasMore: false, message: "" }),
          runClientPcbDrc: async () => ({ ok: passed, errorCount: passed ? 0 : 1, warningCount: 0, violations: [] })
        }, "buck-route", []);
        assert.equal(pours, 1);
        assert.equal(final.ok, passed);
      }


      // 2) 显式指定 client_ultrafast 时可按需切换嘉立创官方极速引擎
      const resClient = await createEdaManufactureService(workDir, mockCli, engine)
        .runClientAutoRoute("buck-route", { strategy: "client_ultrafast" });
      assert.equal(resClient.ok, true);
      assert.equal(resClient.strategy, "client_ultrafast");
      assert.equal(calledClientAutoRouting, true);

      const changes: string[] = [];
      const record = (operation: string) => async () => { changes.push(operation); };
      const dryRun = createEdaManufactureService(workDir, {
        ...mockCli,
        async invokeSession(_sid, code) {
          const value: unknown = await runInNewContext(`(async () => {\n${code}\n})()`, {
            setTimeout: (callback: () => void) => callback(),
            eda: {
              dmt_Project: { waitForReady: async () => {} },
              dmt_Pcb: { getAllPcbsInfo: async () => [{ uuid: "board" }] },
              dmt_EditorControl: { openDocument: async () => "board-tab" },
              pcb_Document: {
                beginCommandGroup: async () => {
                  changes.push("begin");
                  return { groupId: "dry-run" };
                },
                clearRouting: record("clear"),
                commitCommandGroup: record("commit"),
                rollbackCommandGroup: async (id: string) => {
                  assert.equal(id, "dry-run");
                  changes.push("rollback");
                },
                save: record("save")
              },
              pcb_PrimitiveLine: { create: async () => {}, getAll: async () => [] },
              pcb_PrimitiveVia: { create: async () => {}, getAll: async () => [] }
            }
          });
          return { ok: true, value };
        }
      }, engine);
      const preview = await dryRun.runClientAutoRoute("buck-route", { clearExisting: true, save: false });
      assert.equal(preview.saved, false);
      assert.match(preview.message, /未出现在客户端/);
      assert.deepEqual(changes, ["begin", "clear", "rollback"]);

      for (const completed of [true, false]) {
        const events: string[] = [];
        const signal = new AbortController().signal;
        let clock = 0;
        let canceled = false;
        const nativeRoute = createEdaManufactureService(workDir, {
          ...mockCli,
          async invokeSession(_sid, code, options) {
            assert.equal(options?.signal, signal);
            const value: unknown = await runInNewContext(`(async () => {\n${code}\n})()`, {
              __CLI__: { args: options?.args },
              Date: { now: () => clock },
              setTimeout: (callback: () => void, ms: number) => { clock += ms; callback(); },
              eda: {
                dmt_Project: { waitForReady: async () => true },
                dmt_Pcb: { getAllPcbsInfo: async () => [{ uuid: "board" }] },
                dmt_EditorControl: {
                  openDocument: async () => "board-tab",
                  waitForDocumentReady: async (tab: string) => tab === "board-tab"
                },
                pcb_PrimitiveLine: { getAll: async () => [] },
                pcb_Document: {
                  beginCommandGroup: async () => ({ groupId: "route-group" }),
                  startAutoRouting: async () => ({ jobId: "route-job" }),
                  getAutoJobStatus: async (id: string) => {
                    assert.equal(id, "route-job");
                    return { state: canceled ? "canceled" : completed ? "completed" : "running" };
                  },
                  cancelAutoJob: async (id: string) => {
                    assert.equal(id, "route-job");
                    events.push("cancel");
                    canceled = true;
                    return true;
                  },
                  getRatlines: async () => ({ total: 0 }),
                  commitCommandGroup: async (id: string) => {
                    assert.equal(id, "route-group");
                    events.push("commit");
                  },
                  rollbackCommandGroup: async (id: string) => {
                    assert.equal(id, "route-group");
                    events.push("rollback");
                  },
                  save: async () => { events.push("save"); }
                }
              }
            });
            return { ok: true, value };
          }
        }, engine);
        const result = await nativeRoute.runClientAutoRoute("buck-route", { strategy: "client", signal });
        assert.equal(result.saved, completed);
        assert.deepEqual(events, completed ? ["commit", "save"] : ["cancel", "rollback"]);
        if (!completed) assert.match(result.message, /作业超时/);
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("5. Token 压缩与 DesignSpec 缓存复用：summary 大幅减容、eda_verify_all 免重复传 designSpec", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-token-opt-"));
    const runtime = await startEdaTestRuntime(workDir, [
      { id: "mode-manager", config: { defaultMode: "build" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false, additionalReadOnlyTools: ["eda_tool_search"] } },
      { id: "tools", config: {} }
    ], [
      { plugin: edaEprj3Plugin, config: { rootDir: workDir } },
      { plugin: edaVerifyPlugin, config: { rootDir: workDir } }
    ]);
    try {

      const mode = runtime.getService(ModeServiceKey);
      mode.setMode("build");
      const executor = runtime.getService(ToolExecutorKey);
      const spec = buildBuckTestSpec();

      // 1) eda_design_plan 紧凑返回（省略 resolvedPins/resolvedPads 全量坐标）
      const planRes = await executor.execute({
        id: "t-plan",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({ design: spec })
      });
      assert.equal(planRes.ok, true);
      const planObj = JSON.parse(planRes.output) as Record<string, unknown>;
      assert.equal(planObj["ok"], true);
      assert.equal(planObj["resolvedPins"], undefined, "ok=true 默认不应输出庞大 resolvedPins 明细");
      assert.ok(Number(planObj["resolvedPinCount"]) > 0);

      const shortedSpec: DesignSpec = {
        projectName: "Shorted_Token_Test",
        board: { widthMm: 30, heightMm: 20, layers: 2 },
        components: [
          { ref: "R1", value: "1k", symbol: "RES", footprint: "R0603" },
          { ref: "R2", value: "1k", symbol: "RES", footprint: "R0603" }
        ],
        nets: { VIN: ["R1.1", "R2.1"], GND: ["R1.2", "R2.2"] },
        sch: {
          place: [{ ref: "R1", x: 100, y: 200 }, { ref: "R2", x: 200, y: 200 }],
          wires: [
            { net: "VIN", points: [[80, 200], [80, 240], [180, 240], [180, 200]] },
            { net: "GND", points: [[120, 200], [120, 240], [220, 240], [220, 200]] }
          ]
        }
      };
      const failedPlan = await executor.execute({
        id: "t-plan-failed-compact",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({ design: shortedSpec })
      });
      assert.equal(failedPlan.ok, false, failedPlan.output);
      const failedPlanObj = JSON.parse(failedPlan.output) as Record<string, unknown>;
      assert.equal(failedPlanObj["ok"], false);
      assert.equal(failedPlanObj["resolvedPins"], undefined, "失败时默认也应省略全量几何");
      assert.ok(Array.isArray(failedPlanObj["errors"]));
      assert.ok((failedPlanObj["errors"] as unknown[]).some((error) =>
        typeof error === "object" && error !== null && "code" in error && error.code === "PRE007"
      ));

      const failedPlanWithGeometry = await executor.execute({
        id: "t-plan-failed-geometry",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({ design: shortedSpec, includeGeometry: true })
      });
      const failedPlanGeometryObj = JSON.parse(failedPlanWithGeometry.output) as Record<string, unknown>;
      assert.ok(failedPlanGeometryObj["resolvedPins"], "显式 includeGeometry=true 时仍可读取完整诊断坐标");

      const failedBuild = await executor.execute({
        id: "t-build-plan-failed-compact",
        name: "eda_project_build",
        rawArguments: JSON.stringify({
          projectDir: "shorted-token-build",
          design: shortedSpec,
          planOnly: true
        })
      });
      assert.equal(failedBuild.ok, false, failedBuild.output);
      const failedBuildObj = JSON.parse(failedBuild.output) as { plan?: Record<string, unknown> };
      assert.equal(failedBuildObj.plan?.["ok"], false);
      assert.equal(failedBuildObj.plan?.["resolvedPins"], undefined, "构建预检失败时默认也应省略全量几何");
      assert.ok(Array.isArray(failedBuildObj.plan?.["errors"]));

      // 使用 SDK 显式生成仅用于校验的测试草稿并缓存 DesignSpec
      const buildRes = await runtime.getService(Eprj3EngineServiceKey).buildDesign(spec, {
        projectDir: "tok-buck",
        mode: "offline"
      });
      assert.equal(buildRes.written, true);

      // 3) eda_geometry_query 默认 summary 体积显著小于 full
      const geomSummary = await executor.execute({
        id: "t-geom-s",
        name: "eda_geometry_query",
        rawArguments: JSON.stringify({ projectDir: "tok-buck" })
      });
      const geomFull = await executor.execute({
        id: "t-geom-f",
        name: "eda_geometry_query",
        rawArguments: JSON.stringify({ projectDir: "tok-buck", detail: "full" })
      });
      assert.equal(geomSummary.ok, true);
      assert.equal(geomFull.ok, true);
      assert.ok(
        geomSummary.output.length < geomFull.output.length * 0.55,
        `summary(${geomSummary.output.length}) 应远小于 full(${geomFull.output.length})`
      );

      // 4) eda_verify_all 不传 designSpec 时自动复用构建缓存
      const verifyRes = await executor.execute({
        id: "t-verify",
        name: "eda_verify_all",
        rawArguments: JSON.stringify({ projectDir: "tok-buck" })
      });
      assert.equal(verifyRes.ok, true);
      const vObj = JSON.parse(verifyRes.output) as {
        ok: boolean;
        usedCachedDesignSpec: boolean;
        errorCount: number;
      };
      assert.equal(vObj.ok, true);
      assert.equal(vObj.usedCachedDesignSpec, true, "eda_verify_all 应自动命中构建缓存的 DesignSpec");
      assert.equal(vObj.errorCount, 0);
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("6. 非对称螺钉端子硬锚定左右板边且焊盘朝板内（精调轮不拉离板边）", () => {
    const spec = buildBuckTestSpec();
    // 模拟 KF128HH-5.08-2P：焊盘在 y=0（x=±100），塑壳护罩向 -Y 延伸至 -385.3
    const kfBox = { minX: -235, minY: -385.3, maxX: 235, maxY: 68.0 };
    const kfPads = [
      { number: "1", x: -100, y: 0, width: 100, height: 100, holeDiameter: 55, layerId: 11 },
      { number: "2", x: 100, y: 0, width: 100, height: 100, holeDiameter: 55, layerId: 11 }
    ];
    const richSpec: DesignSpec = {
      ...spec,
      board: { widthMm: 55, heightMm: 36, layers: 2 },
      components: [
        ...spec.components.map((c) =>
          c.ref === "J1" || c.ref === "J2"
            ? { ...c, footprint: "KF128HH-5.08-2P", customPads: kfPads, footprintBBox: kfBox }
            : c
        ),
        { ref: "Cin2", value: "10uF/25V", symbol: "CAP", footprint: "C0805" },
        { ref: "Cin3", value: "100nF/50V", symbol: "CAP", footprint: "C0603" },
        { ref: "Cout2", value: "22uF/25V", symbol: "CAP", footprint: "C0805" }
      ],
      nets: {
        ...spec.nets,
        VIN_12V: [...spec.nets["VIN_12V"]!, "Cin2.1", "Cin3.1"],
        VOUT_5V: [...spec.nets["VOUT_5V"]!, "Cout2.1"],
        GND: [...spec.nets["GND"]!, "Cin2.2", "Cin3.2", "Cout2.2"]
      }
    };

    const placed = autoPlacePcb(richSpec);
    const byRef = new Map((placed.pcb?.place ?? []).map((p) => [p.ref, p]));
    const j1 = byRef.get("J1")!;
    const j2 = byRef.get("J2")!;
    const boardW = 55 / 0.0254;

    assert.ok(j1.xMil < boardW * 0.25, `J1 应牢牢锚定在左板边区，实际 xMil=${j1.xMil} (boardW=${Math.round(boardW)})`);
    assert.ok(j2.xMil > boardW * 0.75, `J2 应牢牢锚定在右板边区，实际 xMil=${j2.xMil} (boardW=${Math.round(boardW)})`);
    // KF128HH 塑壳在 -Y：左板边朝外应为 270°（塑壳向左 -X、焊盘向右 +X），右板边朝外应为 90°（塑壳向右 +X、焊盘向左 -X）
    assert.equal(j1.angle, 270, `左板边 KF128HH 应旋转 270° 让焊盘朝板内、出线口朝板外，实际=${j1.angle}`);
    assert.equal(j2.angle, 90, `右板边 KF128HH 应旋转 90° 让焊盘朝板内、出线口朝板外，实际=${j2.angle}`);
  });

  it("7. 规则布线与离线 DRC 严格守卫同网钻孔净距（杜绝客户端 otherClearance 违规）", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-hole-clear-"));
    try {
      const engine = createEprj3EngineService(workDir);
      const spec = buildBuckTestSpec();
      const thtSpec: DesignSpec = {
        ...spec,
        components: spec.components.map((c) =>
          c.ref === "J1" || c.ref === "J2"
            ? {
                ...c,
                customPads: [
                  { number: "1", x: -100, y: 0, width: 100, height: 100, holeDiameter: 55, layerId: 11 },
                  { number: "2", x: 100, y: 0, width: 100, height: 100, holeDiameter: 55, layerId: 11 }
                ]
              }
            : c
        )
      };
      const built = await engine.buildDesign(thtSpec, { projectDir: "hole-test", mode: "offline" });
      assert.equal(built.ok, true);

      const geom = await engine.queryGeometry("hole-test");
      const pcb = geom.pcbs[0]!;
      const routed = autoRoutePcbGeometry(pcb);
      assert.equal(routed.ok, true, `未布通: ${routed.unroutedNets.join(",")}`);

      // 验证所有生成过孔与全部通孔焊盘（含同网）及其他过孔（含同网）的钻孔边到边间距均 >= 11.811 mil (0.3mm)
      const thtPads = pcb.components.flatMap((c) =>
        c.pads.filter((p) => p.holeDiameter !== undefined && p.holeDiameter > 0)
      );
      for (const v of routed.vias) {
        for (const tp of thtPads) {
          const gap =
            Math.hypot(v.xMil - tp.pcbAt.x, v.yMil - tp.pcbAt.y) - v.holeMil / 2 - (tp.holeDiameter ?? 0) / 2;
          assert.ok(gap >= 11.811, `过孔(${v.xMil},${v.yMil})与通孔焊盘(${tp.pcbAt.x},${tp.pcbAt.y})钻孔净距仅 ${gap.toFixed(2)}mil`);
        }
      }
      for (let i = 0; i < routed.vias.length; i += 1) {
        for (let j = i + 1; j < routed.vias.length; j += 1) {
          const a = routed.vias[i]!;
          const b = routed.vias[j]!;
          const gap = Math.hypot(a.xMil - b.xMil, a.yMil - b.yMil) - a.holeMil / 2 - b.holeMil / 2;
          assert.ok(gap >= 11.811, `两颗过孔钻孔净距仅 ${gap.toFixed(2)}mil < 11.811mil`);
        }
      }

      // 写入违规同网近距过孔，验证离线 local-drc.ts 也能第一时间报 D010
      const j1Pad1 = thtPads[0]!;
      const badSpec: DesignSpec = {
        ...thtSpec,
        pcb: {
          autoPlace: false,
          place: built.plan.resolvedPads ? (autoPlacePcb(thtSpec).pcb?.place ?? []) : [],
          vias: [
            {
              net: j1Pad1.netName ?? "VIN_12V",
              xMil: j1Pad1.pcbAt.x + 30, // 钻孔中心距 30 < 55/2 + 12/2 + 11.811 = 45.311
              yMil: j1Pad1.pcbAt.y,
              holeMil: 12,
              diameterMil: 22.5
            }
          ]
        }
      };
      await engine.buildDesign(badSpec, { projectDir: "hole-bad", mode: "offline", overwrite: true });
      const verify = createEdaVerifyService(workDir);
      const rep = await verify.verifyProject("hole-bad");
      assert.ok(
        rep.findings.some((f) => f.code === "D010" && f.message.includes("钻孔")),
        `离线 DRC 应拦截同网过孔与通孔焊盘钻孔净距违规，实际 findings=${JSON.stringify(rep.findings)}`
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("8. 原理图连接器防倒插、写盘前拥挤预警 PRE008 与客户端 checkDetailed/ATTRMATCHCODE 解析", async () => {
    const base = buildBuckTestSpec();
    // 故意把 J2 倒转 180°（GND 在上、+5V 在下）且把 C4 贴近 L1 制造拥挤
    const crowdedSpec: DesignSpec = {
      ...base,
      sch: {
        ...base.sch,
        place: base.sch.place.map((p) =>
          p.ref === "J2" ? { ...p, rotation: 180 } : p.ref === "C4" ? { ...p, x: 690, y: 525 } : p
        )
      }
    };
    const wired = autoWireSchematic(crowdedSpec);
    const j2Place = wired.sch.place.find((p) => p.ref === "J2")!;
    assert.equal(j2Place.rotation, 0, "倒置 2 脚电源端子 J2 应自动翻正，确保电源朝上、地朝下");

    const workDir = await mkdtemp(join(tmpdir(), "lineda-pre008-"));
    try {
      const engine = createEprj3EngineService(workDir);
      const plan = await engine.planDesign(crowdedSpec);
      assert.ok(
        plan.warnings.some((w) => w.code === "PRE008"),
        `eda_design_plan 应提前发出 PRE008 原理图拥挤预警，实际 warnings=${JSON.stringify(plan.warnings)}`
      );

      // 校验 runClientDrc 解析 checkDetailed PCB 违规与良性 ATTRMATCHCODE 标注
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "s-drc", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "s-drc", headless: false, openedAt: Date.now() }),
        invokeSession: async () => ({
          ok: true,
          value: {
            passed: false,
            schPassed: true,
            pcbPassed: false,
            violations: [
              { type: "warn", rule: "ATTRMATCHCODE", message: "属性差异", primitives: [] },
              {
                type: "error",
                rule: "otherClearance",
                message: "[PCB] Other Spacing (Hole↔Hole) @(556,450)mil [实测=0.00mil < 要求=11.81mil]",
                primitives: []
              }
            ]
          }
        }),
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "s-drc", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };
      const mfg = createEdaManufactureService(workDir, mockCli, engine);
      const drc = await mfg.runClientSchDrc("any-dir");
      assert.equal(drc.ok, false);
      assert.equal(drc.errorCount, 1);
      assert.equal(drc.warningCount, 1);
      assert.ok(drc.violations.some((v) => v.rule === "ATTRMATCHCODE" && v.message.includes("属性匹配警告")));
      assert.ok(drc.violations.some((v) => v.rule === "otherClearance" && v.message.includes("Hole↔Hole")));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("9. 原理图分压电阻倒序自动换位（上拉在上、下拉在下）与 U1 左侧窄缝避让", () => {
    const base = buildBuckTestSpec();
    // 复现 V8 现场：R2（下拉至 GND）被错摆在 R1（上拉至 VOUT）上方，且 L1 摆在 U1 左侧、C3 摆在 U1 右下
    const v8LikeSpec: DesignSpec = {
      ...base,
      sch: {
        ...base.sch,
        place: base.sch.place.map((p) => {
          if (p.ref === "R2") return { ...p, x: 860, y: 660 };
          if (p.ref === "R1") return { ...p, x: 860, y: 600 };
          if (p.ref === "L1") return { ...p, x: 300, y: 520 };
          if (p.ref === "C3") return { ...p, x: 640, y: 380 };
          return p;
        })
      }
    };
    const wired = autoWireSchematic(v8LikeSpec);
    const r1 = wired.sch.place.find((p) => p.ref === "R1")!;
    const r2 = wired.sch.place.find((p) => p.ref === "R2")!;
    assert.ok(r1.y > r2.y, `上分压电阻 R1(y=${r1.y}) 必须自动换到下分压电阻 R2(y=${r2.y}) 上方`);
    assert.ok(r1.y - r2.y >= 80, `分压电阻垂直间距应 >= 80 单位避免中间旗标碰撞，实际=${r1.y - r2.y}`);

    // 验证 U1.1 (GND) 与 U1.3 (VIN) 旗标不落在距离引脚仅 10 单位的极窄压脚位置
    const u1Origin = wired.sch.place.find((p) => p.ref === "U1")!;
    const u1Pin1X = u1Origin.x - 40;
    const u1Pin1Y = u1Origin.y + 10;
    const u1Pin3Y = u1Origin.y - 10;
    const gndFlagsNearU1 = (wired.sch.flags ?? []).filter(
      (f) => f.net === "GND" && Math.hypot(f.x - u1Pin1X, f.y - u1Pin1Y) < 90
    );
    const vinFlagsNearU1 = (wired.sch.flags ?? []).filter(
      (f) => f.net === "VIN_12V" && Math.hypot(f.x - u1Pin1X, f.y - u1Pin3Y) < 90
    );
    assert.ok(gndFlagsNearU1.length > 0, "U1.1 应成功生成 GND 旗标");
    assert.ok(vinFlagsNearU1.length > 0, "U1.3 应成功生成 VIN 旗标");
    for (const fl of gndFlagsNearU1) {
      assert.ok(
        Math.hypot(fl.x - u1Pin1X, fl.y - u1Pin1Y) >= 15,
        `U1.1 GND 旗标不应紧贴引脚 10 单位兜底，实际距离=${Math.hypot(fl.x - u1Pin1X, fl.y - u1Pin1Y).toFixed(1)}`
      );
    }
    for (const fl of vinFlagsNearU1) {
      assert.ok(
        Math.hypot(fl.x - u1Pin1X, fl.y - u1Pin3Y) >= 15,
        `U1.3 VIN 旗标不应紧贴引脚 10 单位兜底，实际距离=${Math.hypot(fl.x - u1Pin1X, fl.y - u1Pin3Y).toFixed(1)}`
      );
    }
  });

  it("10. eda_pcb_rules 同步网络类线宽与铺铜连接方式（直连/发散）并自动联动 netclass_astar 布线", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-rules-pour-"));
    try {
      const engine = createEprj3EngineService(workDir);
      await engine.buildDesign(buildBuckTestSpec(), { projectDir: "rules-buck", mode: "offline" });

      let capturedRulesArgs: Record<string, unknown> | undefined;
      let capturedPourArgs: Record<string, unknown> | undefined;
      let routedTracksPayload: { net: string; widthMil: number }[] = [];

      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "s-rules", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "s-rules", headless: false, openedAt: Date.now() }),
        invokeSession: async (_sid, code, opts) => {
          if (code.includes("overwriteCurrentRuleConfiguration") && code.includes("appliedTrackRules")) {
            capturedRulesArgs = opts?.args;
            if (capturedRulesArgs?.["clearanceMil"] === 9) return { ok: true, value: { ok: true, appliedTrackRules: [] } };
            return {
              ok: true,
              value: {
                ok: true,
                action: opts?.args?.["action"],
                ruleConfigName: "JLCPCB Capability(Two Layers Board)",
                appliedTrackRules: ["PowerRail"],
                appliedCopperRules: ["copperRegion(spoke/direct)"],
                trackRules: { PowerRail: { minMil: 20, defaultMil: 32, maxMil: 100 } },
                copperRules: { copperRegion: { padConnection: "spoke", multiLayerPadConnection: "direct" } }
              }
            };
          }
          if (code.includes("pcb_PrimitivePour.create")) {
            capturedPourArgs = opts?.args;
            return { ok: true, value: { rebuilt: true, layers: [1, 2], net: "GND", pours: [] } };
          }
          if (code.includes("pcb_PrimitiveLine.create")) {
            const payload = parseRoutePayload(code);
            const tracks = payload.tracks;
            routedTracksPayload.push(...tracks);
            return { ok: true, value: { tracks: tracks.length, vias: payload.vias.length, saved: payload.save, errors: [] } };
          }
          return { ok: true, value: {} };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "s-rules", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const mfg = createEdaManufactureService(workDir, mockCli, engine);

      // 1) 通过规则管理器设定功率网默认 32 mil 线宽 + 铺铜 SMD 发散/通孔直连
      const ruleRes = await mfg.managePcbRules("rules-buck", {
        action: "configure",
        clearanceMil: 7,
        copperClearanceMil: 12,
        trackRules: [{ name: "PowerRail", nets: ["VIN_12V", "VOUT_5V"], minMil: 20, defaultMil: 32, maxMil: 80 }],
        copperZoneRules: [{ padConnection: "spoke", multiLayerPadConnection: "direct", spokeWidthMil: 12, clearanceMil: 12 }]
      });
      assert.equal(ruleRes.ok, true);
      assert.ok(capturedRulesArgs && capturedRulesArgs["clearanceMil"] === 7);

      // 未确认的线宽不能覆盖后续布线缓存。
      await assert.rejects(mfg.managePcbRules("rules-buck", {
        action: "configure",
        clearanceMil: 9,
        trackRules: [{ name: "Unconfirmed", nets: ["VIN_12V"], minMil: 6, defaultMil: 8 }]
      }), /线宽规则未应用/);

      // 2) 铺铜管理器支持指定发散/直连与桥宽
      const pourRes = await mfg.createAndRebuildPour("rules-buck", {
        net: "GND",
        layers: [1, 2],
        fillMethod: "solid",
        padConnection: "spoke",
        multiLayerPadConnection: "direct",
        spokeWidthMil: 12,
        clearanceMil: 12,
        preserveSilos: false
      });
      assert.equal(pourRes.ok, false, "空的 pours 列表不证明已填充");
      assert.equal(pourRes.rebuilt, true);
      assert.equal(pourRes.padConnection, "spoke");
      assert.equal(pourRes.multiLayerPadConnection, "direct");
      assert.equal(capturedPourArgs?.["padConnection"], "spoke");
      assert.equal(capturedPourArgs?.["multiLayerPadConnection"], "direct");
      assert.equal(capturedPourArgs?.["spokeWidthMil"], 12);

      const pcb = (await loadEprj3Project(workDir, "rules-buck")).pcbs[0]!;
      const pours = [1, 2].map((layerId) => ({ layerId, id: `gnd${layerId}` }));
      const withFill = createEdaManufactureService(workDir, {
        ...mockCli, invokeSession: async () => ({ ok: true, value: { rebuilt: true, pours } })
      }, engine);
      for (const emptyBottom of [true, false]) {
        const contents = appendRecordsToDocument(pcb.logFile, pcb.mainDoc.docIndex, pours.flatMap(({ id, layerId }) => [
          { id, type: "POUR", body: { netName: "GND", layerId, path: [["R", 15, 500, 500, 350, 0, 0]] } },
          { id: JSON.stringify(["POURED", id]), type: "POURED", body: {
            pourFill: emptyBottom && layerId === 2 ? [] : [["R", 16, 499, 498, 348, 0, 0]]
          } }
        ]));
        await writeFile(pcb.absPath, contents);
        const result = await withFill.createAndRebuildPour("rules-buck", { net: "GND", layers: [1, 2] });
        assert.equal(result.ok, !emptyBottom, result.message);
        if (emptyBottom) await assert.rejects(withFill.exportManufacturingPackage("rules-buck", {}), /填充为空/);
      }

      // 3) 默认自动布线（netclass_astar 优先）应自动采纳刚刚配置的 32 mil 功率线宽规则
      const routeRes = await mfg.runClientAutoRoute("rules-buck");
      assert.equal(routeRes.ok, false, "磁盘仍未记录模拟客户端返回的铜线");
      const voutWidths = routedTracksPayload.filter((t) => t.net === "VOUT_5V" || t.net === "VIN_12V").map((t) => t.widthMil);
      assert.ok(
        voutWidths.some((w) => w === 32),
        `netclass_astar 应同步采用 eda_pcb_rules 设定的 32mil 线宽，实际=${JSON.stringify(voutWidths)}`
      );

      await assert.rejects(mfg.createAndRebuildPour("rules-buck", {
        net: "GND", layers: [1, 2]
      }), /落盘待核对/);

      // 4) 权威设计规范知识库完整覆盖四大领域
      const allRules = formatDesignRules("all");
      assert.ok(allRules.includes("原理图规范") && allRules.includes("电源类 PCB 规范") && allRules.includes("信号与混合信号") && allRules.includes("铺铜"));
      assert.match(allRules, /clearExisting=true 会删除全部既有走线和过孔/);
      assert.match(allRules, /路由失败不得以清空铜线重试/);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("9dc7 25 器件三分区原理图单页紧凑排布，且 VLOAD-R-LED-Q 独立发光区落至 PCB 右侧", () => {
    const base = buildBuckTestSpec();
    const extraR = Array.from({ length: 12 }, (_, idx) => ({
      ref: `R${10 + idx}`,
      value: "10k",
      symbol: "RES",
      footprint: "R0603"
    }));
    const ledComp = {
      ref: "D2",
      value: "2835白光0.5W",
      symbol: "LED",
      footprint: "LED-SMD_2835",
      customPads: [
        { number: "1", x: -40, y: 0, width: 35, height: 60, layerId: 1 as const, shape: "RECT" as const },
        { number: "2", x: 40, y: 0, width: 35, height: 60, layerId: 1 as const, shape: "RECT" as const }
      ]
    };
    const qComp = {
      ref: "Q1",
      value: "2N7002",
      symbol: "NMOS",
      footprint: "SOT23",
      customPins: [
        { number: "1", name: "G", x: -20, y: 0 },
        { number: "2", name: "S", x: 0, y: -20 },
        { number: "3", name: "D", x: 0, y: 20 }
      ],
      customPads: [
        { number: "1", x: -37, y: -43, width: 24, height: 31, layerId: 1 as const, shape: "RECT" as const },
        { number: "2", x: 37, y: -43, width: 24, height: 31, layerId: 1 as const, shape: "RECT" as const },
        { number: "3", x: 0, y: 43, width: 24, height: 31, layerId: 1 as const, shape: "RECT" as const }
      ]
    };
    const rLed = { ref: "R99", value: "150", symbol: "RES", footprint: "R0603" };
    const spec: DesignSpec = {
      ...base,
      board: { widthMm: 50, heightMm: 35, layers: 2 },
      components: [...base.components, ...extraR, ledComp, qComp, rLed],
      nets: {
        ...base.nets,
        ...Object.fromEntries(extraR.map((r, i) => [`SIG_${i}`, [`${r.ref}.1`, `${extraR[(i + 1) % extraR.length]!.ref}.2`]])),
        VOUT_5V: [...(base.nets["VOUT_5V"] ?? []), "R99.1"],
        LED_ANODE: ["R99.2", "D2.2"],
        LED_CATH: ["D2.1", "Q1.3"],
        PWM_OUT: ["Q1.1", "R10.1"],
        GND: [...(base.nets["GND"] ?? []), "Q1.2"]
      },
      sch: {
        place: [],
        wires: [],
        autoWire: true,
        autoPlaceGroups: [
          ["J1", "C1", "C2", "U1", "C3", "L1", "C4", "R1", "R2", "J2"],
          extraR.map((r) => r.ref),
          ["Q1", "R99", "D2"]
        ],
        groupTitles: ["输入与电源", "定时与控制", "LED驱动发光区"]
      },
      pcb: { autoPlace: true, place: [] }
    };
    const mat = materializeDesignSpec(spec);
    assert.deepEqual(mat.sheets, ["P1"], `25 器件应紧凑排入单页 P1，实际 sheets=${JSON.stringify(mat.sheets)}`);
    for (const box of mat.sch.groups ?? []) {
      assert.ok(box.y >= 210 && box.x + box.width <= 1130, `分区框越界: ${JSON.stringify(box)}`);
    }
    const d2Place = mat.pcb?.place.find((p) => p.ref === "D2");
    assert.ok(d2Place && d2Place.xMil > 50 / 0.0254 * 0.72, `D2 独立发光区应位于 PCB 右侧，实际 xMil=${d2Place?.xMil}`);

    // LED 查询（如 LTST-C190 白色）不得把白色连接器排进候选
    const ranked = rankAndFilterLibraryItems(
      [
        { uuid: "conn", libraryUuid: "sys", name: "2.0mm-6pin白色立贴", supplierId: "C2941257", footprintName: "CONN-SMD_6P-P2.00", has3DModel: true },
        { uuid: "led", libraryUuid: "sys", name: "D-W060306W1-KS2", supplierId: "C118340", footprintName: "LED0603-RD", description: "0603 白色 发光二极管", has3DModel: true }
      ],
      { query: "LTST-C190 白色", requireLcsc: true, limit: 2 }
    );
    assert.deepEqual(ranked.map((r) => r.supplierId), ["C118340"]);
  });

  it("50x35mm 板双侧插口分边且不互挡，手动堵口触发 PRE016 error", () => {
    const usbcPads = [
      { number: "A1B12", x: -125.98, y: 97.405, width: 23.621, height: 51.188 },
      { number: "A4B9", x: -94.49, y: 97.405, width: 23.621, height: 51.181 },
      { number: "B8", x: -68.9, y: 97.405, width: 11.811, height: 51.181 },
      { number: "A5", x: -49.21, y: 97.405, width: 11.811, height: 51.181 },
      { number: "B7", x: -29.53, y: 97.405, width: 11.811, height: 51.181 },
      { number: "A6", x: -9.84, y: 97.405, width: 11.811, height: 51.181 },
      { number: "A7", x: 9.84, y: 97.405, width: 11.811, height: 51.181 },
      { number: "B6", x: 29.53, y: 97.405, width: 11.811, height: 51.181 },
      { number: "A8", x: 49.2, y: 97.405, width: 11.811, height: 51.181 },
      { number: "B5", x: 68.9, y: 97.405, width: 11.811, height: 51.181 },
      { number: "B4A9", x: 94.5, y: 97.405, width: 23.623, height: 51.18 },
      { number: "B1A12", x: 125.99, y: 97.405, width: 23.623, height: 51.18 },
      { number: "1", x: 170.28, y: 67.155, width: 47.244, height: 78.74 },
      { number: "2", x: 170.28, y: -97.405, width: 47.244, height: 70.866 },
      { number: "3", x: -170.28, y: -97.405, width: 47.244, height: 70.866 },
      { number: "4", x: -170.28, y: 67.155, width: 47.244, height: 78.74 }
    ];
    const cn1Pads = [
      { number: "1", x: 39.37, y: -125, width: 35.433, height: 66.929 },
      { number: "2", x: -39.37, y: -125, width: 35.433, height: 66.929 },
      { number: "3", x: -127.95, y: 125, width: 31.496, height: 118.11 },
      { number: "4", x: 127.95, y: 125, width: 31.496, height: 118.11 }
    ];
    const spec: DesignSpec = {
      projectName: "Dual_Edge_Conn_Test",
      board: { widthMm: 50, heightMm: 35, layers: 2 },
      components: [
        {
          ref: "USBC1",
          value: "TYPE-C-31-M-12",
          symbol: "TYPE-C-31-M-12",
          footprint: "USB-C_SMD-TYPE-C-31-M-12_1",
          lcsc: "C165948",
          ncPins: ["A6", "A7", "B6", "B7", "A8", "B8"],
          customPins: usbcPads.map((p, i) => ({ number: p.number, name: p.number, x: -35, y: 55 - i * 10, rotation: 180, length: 10 })),
          customPads: usbcPads,
          footprintBBox: { minX: -193.902, minY: -205.555, maxX: 193.902, maxY: 122.999 }
        },
        {
          ref: "CN1",
          value: "PH-2P卧贴",
          symbol: "PH2.0-2PWB",
          footprint: "CONN-SMD_2P-P2.00_PH2.0-SPWB",
          lcsc: "C47647",
          ncPins: ["3", "4"],
          customPins: [
            { number: "1", name: "1", x: -15, y: 5, rotation: 180, length: 10 },
            { number: "2", name: "2", x: -15, y: -5, rotation: 180, length: 10 },
            { number: "3", name: "3", x: 10, y: -25, rotation: 270, length: 10 },
            { number: "4", name: "4", x: 10, y: 25, rotation: 90, length: 10 }
          ],
          customPads: cn1Pads,
          footprintBBox: { minX: -162.502, minY: -158.4645, maxX: 162.492, maxY: 184.055 }
        },
        { ref: "R1", value: "5.1k", symbol: "RES", footprint: "R0603" },
        { ref: "R2", value: "5.1k", symbol: "RES", footprint: "R0603" },
        { ref: "R3", value: "10k", symbol: "RES", footprint: "R0603" }
      ],
      nets: {
        VBUS: ["USBC1.A4B9", "USBC1.B4A9", "R3.1"],
        BAT_P: ["CN1.1", "R3.2"],
        CC1: ["USBC1.A5", "R1.1"],
        CC2: ["USBC1.B5", "R2.1"],
        GND: ["USBC1.A1B12", "USBC1.B1A12", "USBC1.1", "USBC1.2", "USBC1.3", "USBC1.4", "CN1.2", "R1.2", "R2.2"]
      },
      sch: { place: [], wires: [], autoWire: true, autoPlaceGroups: [["USBC1", "CN1", "R1", "R2", "R3"]] },
      pcb: { autoPlace: true, place: [] }
    };

    const placed = autoPlacePcb(spec);
    const usbcPlace = placed.pcb?.place.find((p) => p.ref === "USBC1");
    const cn1Place = placed.pcb?.place.find((p) => p.ref === "CN1");
    assert.ok(usbcPlace && cn1Place, "USBC1 与 CN1 均应完成布局");
    assert.ok(usbcPlace.xMil < 300, `USBC1 应紧贴左板边而非掉入板内，实际 xMil=${usbcPlace.xMil}`);
    assert.ok(cn1Place.yMil < 300, `CN1 应紧贴下板边，实际 yMil=${cn1Place.yMil}`);
    assert.equal(usbcPlace.angle ?? 0, 270);
    assert.equal(cn1Place.angle ?? 0, 180);
    const planOk = planDesignSpec(spec);
    assert.equal(planOk.ok, true, JSON.stringify(planOk.errors));
    assert.equal(planOk.errors.some((e) => e.code === "PRE016"), false);

    // 复现 USBC1 被塞进板内且正前方被 CN1 阻挡：PRE016 必须作为 error 阻断
    const blockedSpec: DesignSpec = {
      ...spec,
      pcb: {
        autoPlace: false,
        place: [
          { ref: "CN1", xMil: 200, yMil: 690, angle: 90, locked: true },
          { ref: "USBC1", xMil: 660, yMil: 690, angle: 270, locked: true },
          { ref: "R1", xMil: 1100, yMil: 500 },
          { ref: "R2", xMil: 1100, yMil: 700 },
          { ref: "R3", xMil: 1100, yMil: 900 }
        ]
      }
    };
    const blockedPlan = planDesignSpec(blockedSpec);
    assert.equal(blockedPlan.ok, false);
    assert.ok(
      blockedPlan.errors.some((e) => e.code === "PRE016" && e.ref === "USBC1" && e.message.includes("CN1")),
      `应阻断被 CN1 遮挡的 USBC1，实际 errors=${JSON.stringify(blockedPlan.errors)}`
    );
  });

  it("PRE019 拦截两端无源器件单脚 NC，PRE021 拦截 555 定时节点仅接电容无充电电阻", () => {
    const spec: DesignSpec = {
      projectName: "Timer_Passive_Gate_Test",
      board: { widthMm: 40, heightMm: 30, layers: 2 },
      components: [
        {
          ref: "U2",
          value: "TLC556",
          symbol: "TLC556",
          footprint: "SOIC-14",
          customPins: [
            { number: "2", name: "1 THRES", x: -60, y: 20, rotation: 180, length: 10 },
            { number: "3", name: "1 CONT", x: -60, y: 10, rotation: 180, length: 10 },
            { number: "5", name: "1 OUT", x: -60, y: -10, rotation: 180, length: 10 },
            { number: "6", name: "1 TRIG", x: -60, y: -20, rotation: 180, length: 10 },
            { number: "7", name: "GND", x: -60, y: -30, rotation: 180, length: 10 },
            { number: "14", name: "VDD", x: 60, y: 30, rotation: 0, length: 10 }
          ],
          customPads: [
            { number: "2", x: -100, y: -100, width: 24, height: 60 },
            { number: "3", x: -50, y: -100, width: 24, height: 60 },
            { number: "5", x: 50, y: -100, width: 24, height: 60 },
            { number: "6", x: 100, y: -100, width: 24, height: 60 },
            { number: "7", x: 150, y: -100, width: 24, height: 60 },
            { number: "14", x: -150, y: 100, width: 24, height: 60 }
          ]
        },
        { ref: "C3", value: "10uF", symbol: "CAP", footprint: "C0603" },
        { ref: "C7", value: "100nF", symbol: "CAP", footprint: "C0603", ncPins: ["1"] },
        { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
        { ref: "R9", value: "100k", symbol: "RES", footprint: "R0603" }
      ],
      nets: {
        V_LOAD: ["U2.14", "R1.1"],
        GND: ["U2.7", "C3.2", "C7.2", "R1.2"],
        U1_THRES: ["U2.2", "U2.6", "C3.1"],
        U1_OUT: ["U2.5", "R9.1"],
        ENV: ["U2.3", "R9.2"]
      },
      sch: { place: [], wires: [], autoWire: true, autoPlaceGroups: [["U2", "C3", "C7", "R1", "R9"]] },
      pcb: { autoPlace: true, place: [] }
    };

    const plan = planDesignSpec(spec);
    assert.equal(plan.ok, false);
    assert.ok(
      plan.errors.some((e) => e.code === "PRE019" && e.ref === "C7"),
      `应拦截单脚标 NC 的电容 C7，实际 errors=${JSON.stringify(plan.errors)}`
    );
    assert.ok(
      plan.errors.some((e) => e.code === "PRE021" && e.ref === "U2" && e.net === "U1_THRES"),
      `应拦截仅接电容到地、缺少充电电阻的 555 定时节点，实际 errors=${JSON.stringify(plan.errors)}`
    );
    assert.ok(
      plan.errors.some((e) => e.code === "PRE021" && e.ref === "U2" && e.net === "ENV"),
      `应拦截同通道 1 OUT 经电阻连回自身 1 CONT 的自调制接反，实际 errors=${JSON.stringify(plan.errors)}`
    );

    // 拥挤导线障碍下，同器件 Designator 与 Name 仍不得互相重叠
    const denseObstacles = new Map([
      [
        "P1",
        [
          { minX: 890, minY: 365, maxX: 930, maxY: 390 },
          { minX: 890, minY: 350, maxX: 930, maxY: 375 },
          { minX: 890, minY: 380, maxX: 930, maxY: 405 }
        ]
      ]
    ]);
    const resolved = resolveNonOverlappingSchAttrs(
      [
        { pageName: "P1", designator: "R10", key: "Designator", value: "R10", x: 901, y: 375, align: "LEFT_MIDDLE" },
        { pageName: "P1", designator: "R10", key: "Name", value: "10kΩ", x: 901, y: 364, align: "LEFT_MIDDLE" }
      ],
      denseObstacles
    );
    assert.equal(resolved.length, 2);
    const [des, val] = resolved;
    assert.ok(des && val);
    const ox = Math.min(des.x + 15.6, val.x + 20.8) - Math.max(des.x, val.x);
    const oy = Math.min(des.y + 5, val.y + 5) - Math.max(des.y - 5, val.y - 5);
    assert.ok(!(ox > 0 && oy > 0), `R10 位号与阻值不应重叠: des=(${des.x},${des.y}), val=(${val.x},${val.y})`);
  });

  it("prepareRouteTracks 吸附同层同网 0.01 mil 微错位端点为精确共点（首次写入与增量补线）", () => {
    const emptyBoard = {
      pcbName: "SnapTest",
      relPath: "pcb/SnapTest.epcb2",
      warnings: [],
      components: [],
      tracks: [],
      vias: [],
      hasBottomLayerComponents: false
    };
    // 复现 ENV / VLOAD / VBUS 的 0.01 mil 正交端点微错位
    const prepared = prepareRouteTracks(emptyBoard, [
      { net: "ENV", layerId: 1, startX: 897.87, startY: 848.03, endX: 897.87, endY: 931.55, widthMil: 8 },
      { net: "ENV", layerId: 1, startX: 897.87, startY: 931.54, endX: 1008.97, endY: 931.54, widthMil: 8 },
      { net: "VLOAD", layerId: 1, startX: 1007.06, startY: 374.39, endX: 1125.41, endY: 374.39, widthMil: 16 },
      { net: "VLOAD", layerId: 1, startX: 1125.41, startY: 374.38, endX: 1125.41, endY: 493.79, widthMil: 16 },
      { net: "VBUS", layerId: 1, startX: 874.27, startY: 190.09, endX: 874.27, endY: 280, widthMil: 20 },
      { net: "VBUS", layerId: 1, startX: 874.26, startY: 280, endX: 1031.23, endY: 280, widthMil: 20 }
    ], []);
    const envVert = prepared.find((t) => t.net === "ENV" && t.startX === t.endX);
    const vloadVert = prepared.find((t) => t.net === "VLOAD" && t.startX === t.endX);
    const vbusHoriz = prepared.find((t) => t.net === "VBUS" && t.startY === t.endY);
    assert.equal(envVert?.endY, 931.54, "ENV 竖直线终点应精确吸附到水平线 y=931.54");
    assert.equal(vloadVert?.startY, 374.39, "VLOAD 竖直线起点应精确吸附到水平线 y=374.39");
    assert.equal(vbusHoriz?.startX, 874.27, "VBUS 水平线起点应精确吸附到竖直线 x=874.27");

    // 增量补线：已落盘的水平线在 board.tracks 中，新补竖直线应吸附到已落盘坐标
    const boardWithExisting = {
      ...emptyBoard,
      tracks: [
        {
          recordId: "t1",
          netName: "ENV",
          layerId: 1,
          width: asPcbMil(8),
          start: pcbPoint(897.87, 931.54),
          end: pcbPoint(1008.97, 931.54),
          locked: false
        }
      ]
    };
    const gapFixed = prepareRouteTracks(boardWithExisting, [
      { net: "ENV", layerId: 1, startX: 897.87, startY: 848.03, endX: 897.87, endY: 931.55, widthMil: 8 }
    ], []);
    assert.equal(gapFixed[0]?.endY, 931.54, "增量补线端点应精确吸附到已落盘走线");
  });

  it("prepareRouteTracks 清除倒角斜线外侧残留的 90° 闭合三角环，同时保留含过孔拐点", () => {
    const emptyBoard: Parameters<typeof prepareRouteTracks>[0] = {
      pcbName: "PCB1",
      relPath: "pcb/PCB1.epcb2",
      components: [],
      tracks: [],
      vias: [],
      hasPours: false,
      hasBottomLayerComponents: false,
      warnings: []
    };
    const triangleTracks = [
      { net: "V555", layerId: 1 as const, startX: 670, startY: 821.16, endX: 670, endY: 872.8, widthMil: 16 },
      { net: "V555", layerId: 1 as const, startX: 670, startY: 872.8, endX: 670, endY: 890, widthMil: 16 },
      { net: "V555", layerId: 1 as const, startX: 670, startY: 890, endX: 687.2, endY: 890, widthMil: 16 },
      { net: "V555", layerId: 1 as const, startX: 687.2, startY: 890, endX: 670, endY: 872.8, widthMil: 16 },
      { net: "V555", layerId: 1 as const, startX: 687.2, startY: 890, endX: 729.37, endY: 890, widthMil: 16 }
    ];
    const cleaned = prepareRouteTracks(emptyBoard, triangleTracks, []);
    assert.equal(cleaned.length, 3, "应移除 (670,872.8)->(670,890)->(687.2,890) 两条冗余直角边");
    assert.ok(cleaned.every((t) => !(t.startX === 670 && t.startY === 890) && !(t.endX === 670 && t.endY === 890)));
    // 拐点存在过孔时不得移除
    const withVia = prepareRouteTracks(emptyBoard, triangleTracks, [
      { net: "V555", xMil: 670, yMil: 890, holeMil: 12, diameterMil: 24 }
    ]);
    assert.equal(withVia.length, 5, "拐点有过孔时应保留直角边");
  });

  it("prepareRouteTracks 在首次写入时也单向对齐同向 0.01 mil 微偏端接，消除 T 接微裂隙", () => {
    const emptyBoard: Parameters<typeof prepareRouteTracks>[0] = {
      pcbName: "PCB1",
      relPath: "pcb/PCB1.epcb2",
      components: [],
      tracks: [],
      vias: [],
      hasPours: false,
      hasBottomLayerComponents: false,
      warnings: []
    };
    const aligned = prepareRouteTracks(emptyBoard, [
      { net: "VBUS", layerId: 1, startX: 732.42, startY: 582.5, endX: 732.42, endY: 653.86, widthMil: 22 },
      { net: "VBUS", layerId: 1, startX: 732.42, startY: 653.86, endX: 834.28, endY: 653.86, widthMil: 24 },
      { net: "VBUS", layerId: 1, startX: 732.43, startY: 653.86, endX: 732.43, endY: 676.11, widthMil: 24 }
    ], []);
    assert.equal(aligned.length, 3);
    assert.ok(aligned.every((t) => t.startX === 732.42 || t.endX === 732.42));
    assert.ok(aligned.every((t) => t.startX !== 732.43 && t.endX !== 732.43));
  });

  it("autoRoutePcbGeometry 同网共线合并保留窄间距焊盘的线宽颈缩过渡，不扩宽导致异网间距违例", () => {
    const board: Parameters<typeof autoRoutePcbGeometry>[0] = {
      pcbName: "PCB1",
      relPath: "pcb/PCB1.epcb2",
      outline: {
        recordId: "outline-1",
        widthMil: asPcbMil(800),
        heightMil: asPcbMil(600),
        polygon: [pcbPoint(0, 0), pcbPoint(800, 0), pcbPoint(800, 600), pcbPoint(0, 600)],
        bbox: { minX: asPcbMil(0), minY: asPcbMil(0), maxX: asPcbMil(800), maxY: asPcbMil(600) }
      },
      components: [
        {
          designator: "U1",
          recordId: "u1",
          value: "FS8205A",
          footprintName: "TSSOP-8",
          footprintUuid: "fp-u1",
          origin: pcbPoint(200, 200),
          angle: 0,
          layerId: 1,
          isBottomLayer: false,
          locked: true,
          bbox: { minX: asPcbMil(175), minY: asPcbMil(180), maxX: asPcbMil(225), maxY: asPcbMil(220) },
          pads: [
            { padId: "u1-1", number: "1", netName: "DRAIN", layerId: 1, local: pcbPoint(-12.8, 0), pcbAt: pcbPoint(187.2, 200), width: asPcbMil(15), height: asPcbMil(36) },
            { padId: "u1-2", number: "2", netName: "BMINUS", layerId: 1, local: pcbPoint(12.8, 0), pcbAt: pcbPoint(212.8, 200), width: asPcbMil(15), height: asPcbMil(36) }
          ]
        },
        {
          designator: "J1",
          recordId: "j1",
          value: "CONN",
          footprintName: "CONN-1",
          footprintUuid: "fp-j1",
          origin: pcbPoint(187.2, 460),
          angle: 0,
          layerId: 1,
          isBottomLayer: false,
          locked: true,
          bbox: { minX: asPcbMil(167.2), minY: asPcbMil(440), maxX: asPcbMil(207.2), maxY: asPcbMil(480) },
          pads: [
            { padId: "j1-1", number: "1", netName: "DRAIN", layerId: 1, local: pcbPoint(0, 0), pcbAt: pcbPoint(187.2, 460), width: asPcbMil(40), height: asPcbMil(40) }
          ]
        },
        {
          designator: "J2",
          recordId: "j2",
          value: "CONN",
          footprintName: "CONN-1",
          footprintUuid: "fp-j2",
          origin: pcbPoint(360, 200),
          angle: 0,
          layerId: 1,
          isBottomLayer: false,
          locked: true,
          bbox: { minX: asPcbMil(340), minY: asPcbMil(180), maxX: asPcbMil(380), maxY: asPcbMil(220) },
          pads: [
            { padId: "j2-1", number: "1", netName: "BMINUS", layerId: 1, local: pcbPoint(0, 0), pcbAt: pcbPoint(360, 200), width: asPcbMil(40), height: asPcbMil(40) }
          ]
        }
      ],
      tracks: [],
      vias: [],
      hasPours: false,
      hasBottomLayerComponents: false,
      warnings: []
    };
    const plan = autoRoutePcbGeometry(board, {
      clearanceMil: 7.5,
      netTrackWidthsMil: {
        DRAIN: { minMil: 15, defaultMil: 20 },
        BMINUS: { minMil: 15, defaultMil: 20 }
      }
    });
    assert.equal(plan.ok, true);
    const projected = projectCopper(board, [
      ...prepareRouteTracks(board, plan.tracks, plan.vias).map((t) => ({ op: "add_track" as const, ...t })),
      ...plan.vias.map((v) => ({ op: "add_via" as const, ...v }))
    ]);
    const drcErrors = runLocalDrcGate(
      { projectDir: "mem", projectName: "mem", sheets: [], pcbs: [projected] },
      { checkRouted: true, minClearanceMil: 7.5 }
    ).filter((f) => f.severity === "error");
    assert.deepEqual(drcErrors, []);
  });

  it("eda_design_plan 支持 patch.removeComponents 移除未连网冗余器件并清理引用", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-patch-rm-"));
    const runtime = await startEdaTestRuntime(workDir, [
      { id: "mode-manager", config: { defaultMode: "build" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false, additionalReadOnlyTools: ["eda_tool_search"] } },
      { id: "tools", config: {} }
    ], [
      { plugin: edaEprj3Plugin, config: { rootDir: workDir } }
    ]);
    try {
      const executor = runtime.getService(ToolExecutorKey);
      const firstRaw = await executor.execute({
        id: "plan-1",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({
          design: {
            projectName: "RemoveCompPatchTest",
            board: { widthMm: 30, heightMm: 20, layers: 2 },
            components: [
              { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
              { ref: "R2", value: "10k", symbol: "RES", footprint: "R0603" },
              { ref: "D2", value: "1N5819WS", symbol: "DIODE", footprint: "SOD-123" },
              { ref: "R13", value: "1k", symbol: "RES", footprint: "R0603" }
            ],
            nets: {
              VBUS: ["R1.1", "R2.1"],
              GND: ["R1.2", "R2.2"]
            },
            sch: { autoWire: true, autoPlaceGroups: [["R1", "R2", "D2", "R13"]] },
            pcb: { autoPlace: true }
          }
        })
      });
      const first = JSON.parse(firstRaw.output) as { ok: boolean; draftId?: string; errors: { ref?: string; code: string }[] };
      assert.equal(first.ok, false);
      assert.ok(first.draftId);
      assert.ok(first.errors.some((e) => e.code === "PRE010" && e.ref === "D2"));
      assert.ok(first.errors.some((e) => e.code === "PRE010" && e.ref === "R13"));

      const secondRaw = await executor.execute({
        id: "plan-2",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({
          draftId: first.draftId,
          patch: { removeComponents: ["D2", "R13"] }
        })
      });
      const second = JSON.parse(secondRaw.output) as { ok: boolean; planId?: string; errors: unknown[] };
      assert.equal(second.ok, true, JSON.stringify(second.errors));
      assert.ok(second.planId);

      // 连续 3 次相同错误触发 repair-required 后，计数应重置，用户下一轮指令再次调用不会被永久锁死
      const conflictDesign = {
        projectName: "ResetAttemptTest",
        board: { widthMm: 30, heightMm: 20, layers: 2 },
        components: [
          { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
          { ref: "R2", value: "10k", symbol: "RES", footprint: "R0603" }
        ],
        nets: { VBUS: ["R1.1", "R2.1"], CHRG: ["R1.1"], GND: ["R1.2", "R2.2"] },
        sch: { autoWire: true, autoPlaceGroups: [["R1", "R2"]] },
        pcb: { autoPlace: true }
      };
      let stoppedOnce = false;
      for (let i = 0; i < 3; i += 1) {
        const res = JSON.parse((await executor.execute({
          id: `rep-${i}`, name: "eda_design_plan", rawArguments: JSON.stringify({ design: conflictDesign })
        })).output) as { outcome?: { code?: string }; convergence?: { stop?: boolean } };
        if (i === 2) stoppedOnce = res.outcome?.code === "repair-required" && res.convergence?.stop === false;
      }
      assert.equal(stoppedOnce, true, "连续 3 次相同错误应触发 repair-required");
      // 下一轮用户指令触发第 4 次预检：计数已重置，不应立刻再次 repair-required
      const afterReset = JSON.parse((await executor.execute({
        id: "rep-after-reset", name: "eda_design_plan", rawArguments: JSON.stringify({ design: conflictDesign })
      })).output) as { outcome?: { code?: string }; convergence?: { stop?: boolean } };
      assert.notEqual(afterReset.outcome?.code, "repair-required", "收敛停止后计数应重置，不应锁死后续用户修复指令");
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("autoPlaceSchematic 将 7 分区 27 器件原理图紧凑排入单页 P1 且所有分区框在 A4 安全区内", () => {
    const groups = [
      ["USBC1", "R11", "R12", "C5"],
      ["U2", "R9", "R10", "LED2", "C6"],
      ["CN1", "Q1", "R7", "R8", "C1"],
      ["U1", "C2"],
      ["R1", "R2", "C4", "R3", "C3"],
      ["R4", "R5", "C7"],
      ["Q2", "R6", "LED1"]
    ];
    const spec: DesignSpec = {
      projectName: "SevenGroupSinglePageTest",
      board: { widthMm: 50, heightMm: 35, layers: 2 },
      components: groups.flat().map((ref) => ({
        ref,
        value: ref,
        symbol: "RES",
        footprint: "R0603",
        ...(ref === "USBC1" ? { customPins: Array.from({ length: 16 }, (_, i) => ({ number: String(i + 1), name: `P${i}`, x: i < 12 ? -35 : 35, y: 55 - (i % 12) * 10, rotation: i < 12 ? 180 : 0, length: 10 })) } : {}),
        ...(ref === "U1" ? { customPins: Array.from({ length: 14 }, (_, i) => ({ number: String(i + 1), name: `P${i}`, x: i < 7 ? -60 : 60, y: 30 - (i % 7) * 10, rotation: i < 7 ? 180 : 0, length: 10 })) } : {}),
        ...(ref === "U2" ? { customPins: Array.from({ length: 9 }, (_, i) => ({ number: String(i + 1), name: `P${i}`, x: i < 4 ? -60 : 60, y: 10 - (i % 5) * 10, rotation: i < 4 ? 180 : 0, length: 10 })) } : {})
      })),
      nets: { VBUS: ["USBC1.1", "U2.1"], GND: ["USBC1.2", "U2.2", "U1.1"] },
      sch: {
        place: [],
        wires: [],
        autoWire: true,
        autoPlaceGroups: groups,
        groupTitles: ["USB-C输入", "TP4056充电", "电池与高边开关", "TLC556主控", "通道1慢速包络", "通道2快速PWM", "LED驱动"]
      },
      pcb: { autoPlace: false, place: [] }
    };
    const mat = materializeDesignSpec(spec);
    assert.deepEqual(mat.sheets, ["P1"], `7 分区 27 器件应排入单页 P1，实际 sheets=${JSON.stringify(mat.sheets)}`);
    assert.equal(mat.sch.groups?.length, 7);
    for (const box of mat.sch.groups ?? []) {
      assert.ok(box.x >= 40 && box.x + box.width <= 1130 && box.y >= 210 && box.y + box.height <= 790,
        `分区框越界或截断: ${JSON.stringify(box)}`);
    }
  });

  it("PRE009 报错附带精确坐标，且 patch.pcb.place 按 ref 增量合并不覆盖已有锁位并支持手动解决 PRE009", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-manual-place-"));
    const runtime = await startEdaTestRuntime(workDir, [
      { id: "mode-manager", config: { defaultMode: "build" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false, additionalReadOnlyTools: ["eda_tool_search"] } },
      { id: "tools", config: {} }
    ], [
      { plugin: edaEprj3Plugin, config: { rootDir: workDir } }
    ]);
    try {
      const executor = runtime.getService(ToolExecutorKey);

      const design = {
        projectName: "ManualPlaceTest",
        board: { widthMm: 50, heightMm: 35, layers: 2 },
        components: [
          { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
          { ref: "C1", value: "100nF", symbol: "CAP", footprint: "C0603" },
          { ref: "R2", value: "10k", symbol: "RES", footprint: "R0603" }
        ],
        nets: {
          VBUS: ["R1.1", "C1.1", "R2.1"],
          GND: ["R1.2", "C1.2", "R2.2"]
        },
        sch: { autoWire: true, autoPlaceGroups: [["R1", "C1", "R2"]] },
        pcb: {
          autoPlace: {
            proximity: [{ ref: "C1", pin: "1", nearRef: "R1", nearPin: "1", maxDistanceMil: 250 }]
          },
          place: [
            { ref: "R1", xMil: 400, yMil: 600, angle: 0, locked: true },
            { ref: "C1", xMil: 1200, yMil: 600, angle: 0, locked: true }
          ]
        }
      };

      const first = JSON.parse((await executor.execute({
        id: "pre009-1",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({ design })
      })).output) as {
        ok: boolean;
        draftId?: string;
        errors?: Array<{ code: string; message: string; fixHint?: string }>;
        outcome?: { nextStep?: string };
      };
      assert.equal(first.ok, false);
      assert.ok(first.draftId);
      const pre009 = first.errors?.find((e) => e.code === "PRE009");
      assert.ok(pre009, `应触发 PRE009，实际=${JSON.stringify(first.errors)}`);
      assert.match(pre009.message, /C1=\(1200, 600, 0°\).*R1=\(400, 600, 0°\)/, "PRE009 应包含当前器件精确坐标");
      assert.match(pre009.message, /焊盘 C1\.1=.*R1\.1=/, "PRE009 应包含目标焊盘精确坐标");
      assert.match(pre009.fixHint ?? "", /patch\.pcb\.place.*locked:\s*true/, "PRE009 应提示局部锁定坐标的修法");

      // 第 2 次提交相同未改动的 patch，应给出重复错误提醒
      const second = JSON.parse((await executor.execute({
        id: "pre009-repeat",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({
          draftId: first.draftId,
          patch: { pcb: { place: [{ ref: "C1", xMil: 1200, yMil: 600, angle: 0, locked: true }] } }
        })
      })).output) as { ok: boolean; draftId?: string; rejected?: string; error?: string; outcome?: { code?: string; nextStep?: string } };
      assert.equal(second.ok, false);
      assert.equal(second.rejected, "no-op-patch");
      assert.equal(second.outcome?.code, "NO_OP_PATCH");
      assert.match(second.error ?? "", /无效重复提交/, "第 2 次无改动重复 patch 应直接短回路拒绝");

      // 仅传 C1 的新坐标，验证按 ref 增量合并：保留 R1 原锁位，更新 C1 到 R1 附近，自动排布 R2，PRE009 通过
      const fixed = JSON.parse((await executor.execute({
        id: "pre009-fix",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({
          draftId: second.draftId,
          patch: { pcb: { place: [{ ref: "C1", xMil: 400, yMil: 740, angle: 0, locked: true }] } },
          includeGeometry: true
        })
      })).output) as {
        ok: boolean;
        planId?: string;
        resolvedPads?: Record<string, Record<string, { xMil: number; yMil: number }>>;
      };
      assert.equal(fixed.ok, true, `手动局部锁位 C1 后应通过预检: ${JSON.stringify(fixed)}`);
      assert.ok(fixed.planId);
      // R1 原锁位未被覆盖，C1 在新位置，R2 也被自动排布
      assert.ok(fixed.resolvedPads?.["R1"]?.["1"] && fixed.resolvedPads?.["C1"]?.["1"] && fixed.resolvedPads?.["R2"]?.["1"]);
      assert.ok(Math.abs((fixed.resolvedPads!["R1"]!["1"]!.yMil) - 600) < 50, "R1 原锁位应保留");
      assert.ok(Math.abs((fixed.resolvedPads!["C1"]!["1"]!.yMil) - 740) < 50, "C1 应位于手动锁定的 yMil=740 附近");
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("parseEngineeringValue 兼容封装后缀，且 sch.autoWire:true 省略 autoPlaceGroups/place 或 patch.sch.place=null 仍自动排版", async () => {
    assert.equal(parseEngineeringValue("5.1kΩ 0603"), 5100);
    assert.equal(parseEngineeringValue("100 Ω 0603"), 100);
    assert.ok(Math.abs((parseEngineeringValue("100nF 16V X7R 0603") ?? 0) - 1e-7) < 1e-12);
    assert.equal(parseEngineeringValue("4k7 1%"), 4700);
    assert.equal(parseEngineeringValue("0603 5.1kΩ"), undefined);

    const workDir = await mkdtemp(join(tmpdir(), "lineda-autowire-nogroup-"));
    const runtime = await startEdaTestRuntime(workDir, [
      { id: "mode-manager", config: { defaultMode: "build" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false, additionalReadOnlyTools: ["eda_tool_search"] } },
      { id: "tools", config: {} }
    ], [
      { plugin: edaEprj3Plugin, config: { rootDir: workDir } }
    ]);
    try {
      const executor = runtime.getService(ToolExecutorKey);
      const baseDesign = {
        projectName: "AutoWireNoGroupsTest",
        board: { widthMm: 35, heightMm: 25, layers: 2 },
        components: [
          { ref: "R1", value: "5.1kΩ 0603", symbol: "RES", footprint: "R0603" },
          { ref: "R2", value: "5.1kΩ 0603", symbol: "RES", footprint: "R0603" }
        ],
        nets: { VBUS: ["R1.1", "R2.1"], GND: ["R1.2", "R2.2"] },
        sch: { autoWire: true },
        pcb: { autoPlace: true }
      };
      const direct = JSON.parse((await executor.execute({
        id: "no-groups-1",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({ design: baseDesign })
      })).output) as { ok: boolean; resolvedComponentCount?: number; planId?: string };
      assert.equal(direct.ok, true, `省略 autoPlaceGroups 和 sch.place 时应自动排版并通过预检: ${JSON.stringify(direct)}`);
      assert.equal(direct.resolvedComponentCount, 2);
      assert.ok(direct.planId);

      // 先制造一个失败 draft，再用 patch.sch.place = null 重置排版并同时修复错误
      const broken = JSON.parse((await executor.execute({
        id: "no-groups-broken",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({
          design: { ...baseDesign, nets: { VBUS: ["R1.1"], GND: ["R1.2", "R2.2"] } }
        })
      })).output) as { ok: boolean; draftId?: string };
      assert.equal(broken.ok, false);
      assert.ok(broken.draftId);
      const resetRes = JSON.parse((await executor.execute({
        id: "no-groups-reset",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({
          draftId: broken.draftId,
          patch: { nets: { VBUS: ["R1.1", "R2.1"] }, sch: { autoWire: true, place: null } }
        })
      })).output) as { ok: boolean; resolvedComponentCount?: number; planId?: string };
      assert.equal(resetRes.ok, true, `patch.sch.place=null 应重置排版而非报错: ${JSON.stringify(resetRes)}`);
      assert.equal(resetRes.resolvedComponentCount, 2);
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("autoPlaceSchematic 在 31 器件 5 分区紧凑单页排版时绝不侵入 A4 标题栏禁区（x >= 460, y <= 195）", () => {
    const groups = [
      ["USBC1", "R1", "R2", "C1", "C2"],
      ["U1", "R3", "R4", "LED2", "C3", "C4", "C5"],
      ["CN1", "Q1", "R5", "R6"],
      ["U2", "R7", "R8", "R9", "R10", "R11", "C6", "C7", "C8", "C9"],
      ["R12", "R13", "Q2", "R14", "LED1"]
    ];
    const spec: DesignSpec = {
      projectName: "ThirtyOnePartA4TitleBlockGuard",
      board: { widthMm: 55, heightMm: 40, layers: 2 },
      components: groups.flat().map((ref) => ({
        ref,
        value: ref,
        symbol: "RES",
        footprint: "R0603",
        ...(ref === "USBC1" ? { customPins: Array.from({ length: 16 }, (_, i) => ({ number: String(i + 1), name: `P${i}`, x: i < 12 ? -35 : 35, y: 55 - (i % 12) * 10, rotation: i < 12 ? 180 : 0, length: 10 })) } : {}),
        ...(ref === "U2" ? { customPins: Array.from({ length: 14 }, (_, i) => ({ number: String(i + 1), name: `P${i}`, x: i < 7 ? -60 : 60, y: 30 - (i % 7) * 10, rotation: i < 7 ? 180 : 0, length: 10 })) } : {}),
        ...(ref === "U1" ? { customPins: Array.from({ length: 9 }, (_, i) => ({ number: String(i + 1), name: `P${i}`, x: i < 4 ? -60 : 60, y: 10 - (i % 5) * 10, rotation: i < 4 ? 180 : 0, length: 10 })) } : {})
      })),
      nets: { VBUS: ["USBC1.1", "U1.1"], GND: ["USBC1.2", "U1.2", "U2.1"] },
      sch: {
        place: [],
        wires: [],
        autoWire: true,
        autoPlaceGroups: groups,
        groupTitles: ["Type-C 输入", "TP4056 充电", "电池与高边开关", "TLC556 双通道定时", "LED 驱动"]
      },
      pcb: { autoPlace: false, place: [] }
    };
    const mat = materializeDesignSpec(spec);
    assert.deepEqual(mat.sheets, ["P1"], "31 器件 5 分区应完整排入单页 P1");
    for (const item of mat.sch.place) {
      assert.ok(!(item.x >= 445 && item.y <= 205), `器件 ${item.ref} (${item.x}, ${item.y}) 不得侵入 A4 标题栏禁区`);
      assert.ok(item.x >= 45 && item.x <= 1120 && item.y >= 50 && item.y <= 780, `器件 ${item.ref} 应在 A4 安全内框内`);
    }
    const boxes = mat.sch.groups ?? [];
    assert.equal(boxes.length, 5);
    for (const box of boxes) {
      assert.ok(box.x >= 45 && box.x + box.width <= 1125 && box.y >= 45 && box.y + box.height <= 780,
        `分区框 '${box.title}' 应严守 A4 安全内框不触边: ${JSON.stringify(box)}`);
      assert.ok(!(box.x + box.width > 450 && box.y < 205), `分区框 '${box.title}' (${JSON.stringify(box)}) 不得侵入 A4 标题栏禁区`);
    }
    // 验证所有 GND 旗标符号均被对应分区框完整包住，绝不穿框
    for (const flag of mat.sch.flags ?? []) {
      if (flag.kind !== "ground") continue;
      const host = boxes.find((b) => flag.x >= b.x && flag.x <= b.x + b.width && flag.y >= b.y && flag.y <= b.y + b.height);
      assert.ok(host, `GND 旗标 (${flag.x}, ${flag.y}) 应位于所属分区框内`);
      assert.ok(flag.y - 20 >= host.y, `GND 符号底部 (${flag.y - 20}) 不得穿出分区框底边 (${host.y})`);
    }
    // 顶行相邻主分区框应等高对齐
    const typeCBox = boxes.find((b) => b.title === "Type-C 输入");
    const tpBox = boxes.find((b) => b.title === "TP4056 充电");
    assert.ok(typeCBox && tpBox);
    assert.equal(typeCBox.height, tpBox.height, `顶行相邻分区框应等高对齐: Type-C=${typeCBox.height}, TP4056=${tpBox.height}`);
  });

  it("高 marginMil(120 mil) 下未知口面接口仍贴近板边（<= 30 mil）", () => {
    const spec: DesignSpec = {
      projectName: "EdgeFlushPowerConnTest",
      board: { widthMm: 50, heightMm: 35, layers: 2 },
      components: [
        {
          ref: "USBC1",
          value: "TYPE-C-31-M-12",
          symbol: "TYPE-C-31-M-12",
          footprint: "USB-C-SMD_TYPE-C-31-M-12",
          footprintBBox: { minX: -180, maxX: 180, minY: -145, maxY: 145 },
          customPads: [
            { number: "A4B9", x: -40, y: 120, width: 20, height: 40, layerId: 1 },
            { number: "B1A12", x: 40, y: 120, width: 20, height: 40, layerId: 1 }
          ]
        },
        {
          ref: "CN1",
          value: "PH-2P",
          symbol: "PH-2P",
          footprint: "CONN-SMD_2P-P2.00_PH-2P",
          footprintBBox: { minX: -155, maxX: 155, minY: -120, maxY: 120 },
          customPads: [
            { number: "1", x: -40, y: -90, width: 35, height: 50, layerId: 1 },
            { number: "2", x: 40, y: -90, width: 35, height: 50, layerId: 1 }
          ]
        },
        { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" }
      ],
      nets: { VBUS: ["USBC1.A4B9", "CN1.1", "R1.1"], GND: ["USBC1.B1A12", "CN1.2", "R1.2"] },
      sch: { autoWire: true, place: [], wires: [], autoPlaceGroups: [["USBC1", "CN1", "R1"]] },
      pcb: { autoPlace: { marginMil: 120, clearanceMil: 30 }, place: [] }
    };
    const placed = autoPlacePcb(spec);
    const byRef = new Map((placed.pcb?.place ?? []).map((p) => [p.ref, p]));
    const usbc = byRef.get("USBC1");
    const cn1 = byRef.get("CN1");
    assert.ok(usbc && cn1);
    // 连接器外框沿对应板边贴近，不受 SMD marginMil 推向板内。
    const usbcHalfX = ((usbc.angle ?? 0) % 180 === 0) ? 180 : 145;
    const cn1HalfX = ((cn1.angle ?? 0) % 180 === 0) ? 155 : 120;
    assert.ok(usbc.xMil - usbcHalfX <= 30, `USBC1 左沿应贴近板边 <= 30 mil，实际=${usbc.xMil - usbcHalfX}`);
    assert.ok(cn1.xMil - cn1HalfX <= 30, `CN1 左沿应贴近板边 <= 30 mil，实际=${JSON.stringify(cn1)}`);
  });

  it("PRE010 返回缺失引脚同器件连接与电源/地网现状，且重复无改动 patch 显式标注 noOpPatch", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-noop-pre010-"));
    const runtime = await startEdaTestRuntime(workDir, [
      { id: "mode-manager", config: { defaultMode: "build" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false, additionalReadOnlyTools: ["eda_tool_search"] } },
      { id: "tools", config: {} }
    ], [
      { plugin: edaEprj3Plugin, config: { rootDir: workDir } }
    ]);
    try {
      const executor = runtime.getService(ToolExecutorKey);
      const design = {
        projectName: "NoOpPre010Test",
        board: { widthMm: 35, heightMm: 25, layers: 2 },
        components: [
          { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
          { ref: "R7", value: "10k", symbol: "RES", footprint: "R0603" }
        ],
        nets: {
          VLOAD: ["R1.1"],
          ENV1: ["R1.2", "R7.1"]
        },
        sch: { autoWire: true, autoPlaceGroups: [["R1", "R7"]] },
        pcb: { autoPlace: true }
      };
      const first = JSON.parse((await executor.execute({
        id: "noop-1",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({ design })
      })).output) as {
        ok: boolean;
        draftId?: string;
        pre010Context?: {
          missingPins: string[];
          siblingConnections: Record<string, string[]>;
          existingPowerAndGroundNets: Record<string, string[]>;
        };
      };
      assert.equal(first.ok, false);
      assert.ok(first.draftId);
      assert.deepEqual(first.pre010Context?.missingPins, ["R7.2"]);
      assert.deepEqual(first.pre010Context?.siblingConnections["R7"], ["R7.1→ENV1"]);
      assert.deepEqual(first.pre010Context?.existingPowerAndGroundNets["VLOAD"], ["R1.1"]);

      // 提交与当前草稿完全一致的无改动 patch，必须标出 noOpPatch 并给出明确警告
      const noOp = JSON.parse((await executor.execute({
        id: "noop-2",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({
          draftId: first.draftId,
          patch: { nets: { VLOAD: ["R1.1"], ENV1: ["R1.2", "R7.1"] } }
        })
      })).output) as { ok: boolean; draftId?: string; rejected?: string; noOpPatch?: boolean; error?: string; previousErrorSummary?: string; outcome?: { code?: string; nextStep?: string } };
      assert.equal(noOp.ok, false);
      assert.equal(noOp.rejected, "no-op-patch");
      assert.equal(noOp.noOpPatch, true);
      assert.equal(noOp.draftId, first.draftId, "无改动 patch 不应轮换 draftId");
      assert.match(noOp.error ?? "", /无效重复提交/);
      assert.match(noOp.previousErrorSummary ?? "", /R7\.2/);

      // 把 R7.2 加入 VLOAD 后一次通过
      const fixed = JSON.parse((await executor.execute({
        id: "noop-3",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({
          draftId: noOp.draftId,
          patch: { nets: { VLOAD: ["R1.1", "R7.2"] } }
        })
      })).output) as { ok: boolean; planId?: string };
      assert.equal(fixed.ok, true, JSON.stringify(fixed));
      assert.ok(fixed.planId);
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("eda_tool_search 支持空格拼接多意图词一次检出多个专项工具", async () => {
    const { ToolRegistryKey } = await import("lincode/sdk");
    const { edaToolSearchPlugin } = await import("../../src/eda/plugins/tool-search.ts");
    const workDir = await mkdtemp(join(tmpdir(), "lineda-tool-search-or-"));
    const runtime = await startEdaTestRuntime(workDir, [
      { id: "mode-manager", config: { defaultMode: "build" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false, additionalReadOnlyTools: ["eda_tool_search"] } },
      { id: "tools", config: {} }
    ], [
      { plugin: edaToolSearchPlugin, config: {} }
    ]);
    try {
      const reg = runtime.getService(ToolRegistryKey);
      reg.register({ name: "eda_pcb_pour", description: "PCB 铺铜 pour", parameters: { type: "object", properties: {} }, execute: async () => "{}" });
      reg.register({ name: "eda_delivery_report", description: "生成交付报告 delivery report", parameters: { type: "object", properties: {} }, execute: async () => "{}" });
      reg.register({ name: "eda_render_screenshot", description: "导出画布截图 screenshot", parameters: { type: "object", properties: {} }, execute: async () => "{}" });
      const executor = runtime.getService(ToolExecutorKey);
      const res = JSON.parse((await executor.execute({
        id: "ts-or",
        name: "eda_tool_search",
        rawArguments: JSON.stringify({ query: "铺铜 pour 交付报告 delivery report 截图 screenshot" })
      })).output) as { ok: boolean; tools: Array<{ name: string }> };
      assert.equal(res.ok, true);
      const names = new Set(res.tools.map((t) => t.name));
      assert.ok(names.has("eda_pcb_pour"), "应命中 eda_pcb_pour");
      assert.ok(names.has("eda_delivery_report"), "应命中 eda_delivery_report");
      assert.ok(names.has("eda_render_screenshot"), "应命中 eda_render_screenshot");
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("质量自检与精修闭环：runQualityAudit 识别 L007/共线碎段/多余过孔，planPolishTracks 合并碎段并消除冗余过孔桥，polishSchematicLabelsInPlace 原地消警不碰 PCB", async () => {
    const { runQualityAudit } = await import("../../src/eda/verify/quality-audit.ts");
    const { planPolishTracks } = await import("../../src/eda/design/pcb-optimize.ts");
    const { polishSchematicLabelsInPlace } = await import("../../src/eda/design/sch-polish.ts");

    const { asPcbMil } = await import("../../src/eda/eprj3/units.ts");
    // 1) 构造含共线碎段 + 无障碍 L2 过孔桥的最小 PCB，验证 audit 与 polish_tracks
    const pcb: Parameters<typeof planPolishTracks>[0] = {
      pcbName: "PolishTestPcb",
      relPath: "pcb/PolishTestPcb.epcb2",
      outline: {
        recordId: "ol1",
        bbox: { minX: 0, minY: 0, maxX: 1200, maxY: 800 },
        widthMil: asPcbMil(1200),
        heightMil: asPcbMil(800),
        polygon: [
          pcbPoint(0, 0),
          pcbPoint(1200, 0),
          pcbPoint(1200, 800),
          pcbPoint(0, 800)
        ]
      },
      components: [
        {
          recordId: "c1",
          designator: "R1",
          value: "10k",
          footprintName: "R0603",
          footprintUuid: "fp1",
          layerId: 1,
          locked: false,
          origin: pcbPoint(200, 400),
          angle: 0,
          isBottomLayer: false,
          bbox: { minX: 160, minY: 370, maxX: 240, maxY: 430 },
          pads: [{ padId: "p1", number: "1", local: pcbPoint(0, 0), pcbAt: pcbPoint(200, 400), layerId: 1, width: asPcbMil(32), height: asPcbMil(32), netName: "SIG1" }]
        },
        {
          recordId: "c2",
          designator: "R2",
          value: "10k",
          footprintName: "R0603",
          footprintUuid: "fp2",
          layerId: 1,
          locked: false,
          origin: pcbPoint(900, 400),
          angle: 0,
          isBottomLayer: false,
          bbox: { minX: 860, minY: 370, maxX: 940, maxY: 430 },
          pads: [{ padId: "p2", number: "1", local: pcbPoint(0, 0), pcbAt: pcbPoint(900, 400), layerId: 1, width: asPcbMil(32), height: asPcbMil(32), netName: "SIG1" }]
        }
      ],
      tracks: [
        // 两段共线碎段 (200->300->400) + 无障碍 L2 过孔桥 (400->700) + L1 段 (700->900)
        { recordId: "t1", netName: "SIG1", layerId: 1, width: asPcbMil(10), start: pcbPoint(200, 400), end: pcbPoint(300, 400), locked: false },
        { recordId: "t2", netName: "SIG1", layerId: 1, width: asPcbMil(10), start: pcbPoint(300, 400), end: pcbPoint(400, 400), locked: false },
        { recordId: "t3", netName: "SIG1", layerId: 2, width: asPcbMil(10), start: pcbPoint(400, 400), end: pcbPoint(700, 400), locked: false },
        { recordId: "t4", netName: "SIG1", layerId: 1, width: asPcbMil(10), start: pcbPoint(700, 400), end: pcbPoint(900, 400), locked: false }
      ],
      vias: [
        { recordId: "v1", netName: "SIG1", center: pcbPoint(400, 400), holeDiameter: asPcbMil(12), viaDiameter: asPcbMil(24), locked: false },
        { recordId: "v2", netName: "SIG1", center: pcbPoint(700, 400), holeDiameter: asPcbMil(12), viaDiameter: asPcbMil(24), locked: false }
      ],
      slots: [],
      hasPours: false,
      hasBottomLayerComponents: false,
      warnings: []
    };

    const fakeGeom = { projectName: "PolishTest", projectDir: "polish", sheets: [], pcbs: [pcb] };
    const fakeVerify = {
      ok: true,
      projectName: "PolishTest",
      projectDir: "polish",
      gatesExecuted: ["lint", "drc"] as const,
      errorCount: 0,
      warningCount: 1,
      infoCount: 0,
      verifiedLocally: [],
      mustVerifyInClient: [],
      countsByGate: {
        format: { errors: 0, warnings: 0 },
        erc: { errors: 0, warnings: 0 },
        lint: { errors: 0, warnings: 1 },
        intent: { errors: 0, warnings: 0 },
        netlist: { errors: 0, warnings: 0 },
        drc: { errors: 0, warnings: 0 }
      },
      findings: [
        {
          gate: "lint" as const,
          code: "L007",
          severity: "warning" as const,
          message: "原理图文字 'R1' 压在导线上",
          objects: ["R1"],
          fixHint: "平移文字"
        }
      ],
      offlineScopeNotice: "",
      clientRequiredNotice: ""
    };

    const audit = runQualityAudit(fakeGeom, fakeVerify);
    assert.equal(audit.summary.l007Count, 1);
    assert.equal(audit.summary.collinearMergeablePairs, 1);
    assert.equal(audit.summary.excessViaNetCount, 1);
    assert.ok(audit.topTargets.some((t) => t.kind === "sch_polish"));
    assert.ok(audit.topTargets.some((t) => t.kind === "pcb_reroute_nets" && t.targets.includes("SIG1")));

    const polished = planPolishTracks(pcb, { clearanceMil: 6.5 });
    assert.equal(polished.improved, true, polished.summary);
    assert.equal(polished.after.viaCount, 0, "无障碍 L2 过孔桥应被消除，过孔归零");
    assert.equal(polished.after.trackCount, 1, "共线碎段合并并消孔后应合并为单条 L1 直线");
    assert.equal(polished.after.drcErrors, 0);
    assert.deepEqual(polished.operations[0], { op: "delete_net_routing", nets: ["SIG1"] });
    const other = { ...pcb.tracks[0]!, recordId: "untouched", netName: "OTHER", layerId: 15, locked: true };
    const scoped = planPolishTracks({ ...pcb, tracks: [...pcb.tracks, other] });
    assert.deepEqual(scoped.operations, polished.operations);
    const protectedBoard = { ...pcb, vias: pcb.vias.map((v) => ({ ...v, locked: true })) };
    assert.deepEqual(planPolishTracks(protectedBoard).operations, []);

    // 2) 验证 polishSchematicLabelsInPlace 在离线工程上可正常执行且不触碰 PCB 文件
    const workDir = await mkdtemp(join(tmpdir(), "lineda-sch-polish-"));
    try {
      const engine = createEprj3EngineService(workDir);
      const built = await engine.buildDesign(buildBuckTestSpec(), { projectDir: "sch-polish-demo", mode: "offline" });
      assert.equal(built.ok, true);
      const res = await polishSchematicLabelsInPlace(workDir, "sch-polish-demo");
      assert.equal(res.ok, true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("deduplicateRedundantSameNetTracks 剔除同网同层被包含/近距重复走线与零长残段，保留独立并行线与异网线", () => {
    const segs = [
      // 主干宽线 VLOAD (100, 100) -> (100, 300), width 16
      { net: "VLOAD", layerId: 1, startX: 100, startY: 100, endX: 100, endY: 300, widthMil: 16 },
      // 被主干完全覆盖的重复同网窄线 (100.5, 140) -> (100.5, 260), width 12（如 U3.10 引脚处重影走线）
      { net: "VLOAD", layerId: 1, startX: 100.5, startY: 140, endX: 100.5, endY: 260, widthMil: 12 },
      // 零长退化段
      { net: "VLOAD", layerId: 1, startX: 100, startY: 100, endX: 100, endY: 100, widthMil: 12 },
      // 45° 斜线主干及其近距重影
      { net: "SIG", layerId: 1, startX: 200, startY: 200, endX: 260, endY: 260, widthMil: 10 },
      { net: "SIG", layerId: 1, startX: 210, startY: 210.4, endX: 250, endY: 250.4, widthMil: 10 },
      // 同网但距离 > 容差的独立并行分支（必须保留）
      { net: "VLOAD", layerId: 1, startX: 130, startY: 100, endX: 130, endY: 300, widthMil: 12 },
      // 异网平行线（必须保留）
      { net: "OUT", layerId: 1, startX: 101, startY: 140, endX: 101, endY: 260, widthMil: 10 },
      // 同网异层（必须保留）
      { net: "VLOAD", layerId: 2, startX: 100, startY: 140, endX: 100, endY: 260, widthMil: 12 }
    ] as const;
    const deduped = deduplicateRedundantSameNetTracks(segs);
    assert.equal(deduped.length, 5, `应剔除 3 条冗余/零长段并保留 5 条有效段，实际=${deduped.length}`);
    assert.ok(deduped.some((s) => s.net === "VLOAD" && s.layerId === 1 && s.startX === 100 && s.widthMil === 16));
    assert.ok(deduped.some((s) => s.net === "VLOAD" && s.layerId === 1 && s.startX === 130));
    assert.ok(deduped.some((s) => s.net === "SIG" && s.startX === 200 && s.endX === 260));
    assert.ok(deduped.some((s) => s.net === "OUT"));
    assert.ok(deduped.some((s) => s.net === "VLOAD" && s.layerId === 2));
  });

  it("PMARS/Sugiyama 拓扑排序与三档密度：6 分区 36 器件原理图锚点居前且紧凑落入单页 P1", () => {
    const icPins = (count: number) => {
      const half = Math.ceil(count / 2);
      const pins: { number: string; name: string; x: number; y: number; side: "left" | "right" }[] = [];
      for (let i = 0; i < count; i += 1) {
        const isLeft = i < half;
        const idx = isLeft ? i : i - half;
        pins.push({
          number: String(i + 1),
          name: `P${i + 1}`,
          x: isLeft ? -30 : 30,
          y: (half / 2 - idx) * 10,
          side: isLeft ? "left" : "right"
        });
      }
      return pins;
    };
    const mosPins = [
      { number: "1", name: "G", x: -20, y: 0, side: "left" as const },
      { number: "2", name: "D", x: 20, y: 10, side: "right" as const },
      { number: "3", name: "S", x: 20, y: -10, side: "right" as const }
    ];
    const components: DesignSpec["components"][number][] = [
      { ref: "J1", value: "USB-C", symbol: "USB_C_6P", footprint: "USB-C" },
      { ref: "R1", value: "5.1k", symbol: "RES", footprint: "R0603" },
      { ref: "R2", value: "5.1k", symbol: "RES", footprint: "R0603" },
      { ref: "C1", value: "10uF", symbol: "CAP", footprint: "C0603" },
      { ref: "U1", value: "CHG_IC", symbol: "IC8", footprint: "SOIC8", customPins: icPins(5) },
      { ref: "R3", value: "3.9k", symbol: "RES", footprint: "R0603" },
      { ref: "R4", value: "1k", symbol: "RES", footprint: "R0603" },
      { ref: "LED1", value: "RED", symbol: "LED", footprint: "LED0603" },
      { ref: "C2", value: "10uF", symbol: "CAP", footprint: "C0603" },
      { ref: "J2", value: "PH-2P", symbol: "HDR2", footprint: "PH-2P" },
      { ref: "U2", value: "PROT_IC", symbol: "IC6", footprint: "SOT23-6", customPins: icPins(4) },
      { ref: "Q1", value: "DUAL_MOS", symbol: "MOS", footprint: "TSSOP8", customPins: mosPins },
      { ref: "R5", value: "100R", symbol: "RES", footprint: "R0603" },
      { ref: "R6", value: "1k", symbol: "RES", footprint: "R0603" },
      { ref: "C3", value: "100nF", symbol: "CAP", footprint: "C0603" },
      { ref: "Q2", value: "PMOS", symbol: "PMOS", footprint: "SOT23", customPins: mosPins },
      { ref: "R7", value: "10k", symbol: "RES", footprint: "R0603" },
      { ref: "R8", value: "1M", symbol: "RES", footprint: "R0603" },
      { ref: "C4", value: "10uF", symbol: "CAP", footprint: "C0603" },
      { ref: "U3", value: "CORE_IC", symbol: "IC14", footprint: "SOIC14", customPins: icPins(9) },
      { ref: "R9", value: "10k", symbol: "RES", footprint: "R0603" },
      { ref: "R10", value: "470k", symbol: "RES", footprint: "R0603" },
      { ref: "R11", value: "100k", symbol: "RES", footprint: "R0603" },
      { ref: "C5", value: "10uF", symbol: "CAP", footprint: "C0603" },
      { ref: "C6", value: "100nF", symbol: "CAP", footprint: "C0603" },
      { ref: "C7", value: "10uF", symbol: "CAP", footprint: "C0603" },
      { ref: "R12", value: "10k", symbol: "RES", footprint: "R0603" },
      { ref: "R13", value: "47k", symbol: "RES", footprint: "R0603" },
      { ref: "C8", value: "10nF", symbol: "CAP", footprint: "C0603" },
      { ref: "C9", value: "100nF", symbol: "CAP", footprint: "C0603" },
      { ref: "Q3", value: "NMOS", symbol: "NMOS", footprint: "SOT23", customPins: mosPins },
      { ref: "R14", value: "180R", symbol: "RES", footprint: "R0603" },
      { ref: "R15", value: "180R", symbol: "RES", footprint: "R0603" },
      { ref: "LED2", value: "RED", symbol: "LED", footprint: "LED0603" },
      { ref: "LED3", value: "RED", symbol: "LED", footprint: "LED0603" },
      { ref: "C10", value: "100nF", symbol: "CAP", footprint: "C0603" }
    ];
    const spec: DesignSpec = {
      projectName: "SixGroup36PartSinglePage",
      board: { widthMm: 50, heightMm: 35, layers: 2 },
      components,
      nets: {
        VBUS: ["J1.1", "C1.1", "U1.1", "R4.1", "R7.1"],
        CC1: ["J1.2", "R1.1"],
        CC2: ["J1.3", "R2.1"],
        PROG: ["U1.2", "R3.1"],
        CHRG: ["U1.3", "LED1.2"],
        LED1_A: ["R4.2", "LED1.1"],
        VBAT: ["U1.4", "J2.1", "C2.1", "R5.1", "Q2.1"],
        VLOAD: ["Q2.2", "C4.1", "U3.1", "R9.1", "R12.1", "R14.1", "R15.1", "C9.1", "C10.1"],
        GATE: ["R7.2", "R8.1", "Q2.3"],
        PROT_VDD: ["R5.2", "U2.1", "C3.1"],
        PROT_CS: ["R6.1", "U2.2"],
        PROT_G: ["U2.3", "Q1.1"],
        N_T1: ["U3.2", "R9.2", "R10.1"],
        N_TH1: ["U3.3", "R10.2", "C5.1"],
        N_ENV: ["U3.4", "R11.1"],
        N_ENV_F: ["R11.2", "C7.1", "U3.5"],
        N_T2: ["U3.6", "R12.2", "R13.1"],
        N_TH2: ["U3.7", "R13.2", "C8.1"],
        N_PWM: ["U3.8", "Q3.1"],
        N_LED2: ["R14.2", "LED2.1"],
        N_LED3: ["R15.2", "LED3.1"],
        N_LEDK: ["LED2.2", "LED3.2", "Q3.2"],
        GND: [
          "J1.4", "J1.5", "J1.6", "R1.2", "R2.2", "C1.2", "U1.5", "R3.2", "C2.2", "J2.2",
          "U2.4", "Q1.2", "Q1.3", "R6.2", "C3.2", "R8.2", "C4.2", "U3.9", "C5.2",
          "C6.1", "C6.2", "C7.2", "C8.2", "C9.2", "Q3.3", "C10.2"
        ]
      },
      sch: {
        autoWire: true,
        place: [],
        wires: [],
        autoPlaceGroups: [
          ["R1", "C1", "J1", "R2", "U1", "R3"],
          ["R4", "LED1", "C2", "J2", "U2", "Q1", "R5", "R6", "C3"],
          ["R7", "R8", "C4", "Q2"],
          ["C5", "R9", "U3", "R10", "R11", "C6", "C7"],
          ["R12", "R13", "C8", "C9"],
          ["R14", "LED2", "Q3", "R15", "LED3", "C10"]
        ],
        groupTitles: ["输入与充电", "电池保护", "电源切换", "主控定时", "高频振荡", "输出驱动"]
      }
    };

    // 1) 验证拓扑排序按锚点分簇：J1(锚点0) → 信号电阻 R1/R2 → 去耦电容 C1 → U1(锚点1) → U1 外围电阻 R3
    const ordered0 = orderGroupRefsByTopology(spec.sch.autoPlaceGroups![0]!, spec, new Set(["VBUS", "GND"]));
    assert.equal(ordered0[0], "J1", "输入连接器 J1 应排在同组最左侧");
    assert.ok(ordered0.indexOf("R1") < ordered0.indexOf("C1"), "信号下拉电阻 R1 应排在同簇去耦电容 C1 之前");
    assert.ok(ordered0.indexOf("U1") < ordered0.indexOf("R3"), "核心 IC U1 应排在其外围电阻 R3 之前");

    // 2) 验证三档密度自适应把 6 分区 36 器件完整排入单页 P1 且不侵入标题栏
    const placed = autoPlaceSchematic(spec);
    const sheets = [...new Set(placed.sch.place.map((p) => p.sheet ?? "P1"))];
    assert.deepEqual(sheets, ["P1"], `6 分区 36 器件应紧凑排入单页 P1，实际 sheets=${JSON.stringify(sheets)}`);
    assert.equal(placed.sch.groups?.length, 6);
    for (const g of placed.sch.groups ?? []) {
      assert.ok(g.x >= 15 && g.y >= 15, `分区 ${g.title} 不应越出图框左下界`);
      assert.ok(g.x + g.width <= 1140 && g.y + g.height <= 800, `分区 ${g.title} 不应越出 A4 图框右上界`);
    }
  });

  it("searchCircuitBlocks 提供通用可复用子电路模块检索", () => {
    const all = searchCircuitBlocks();
    assert.ok(all.length >= 6, `应内置至少 6 个通用标准子电路模块，实际=${all.length}`);
    const usbBlocks = searchCircuitBlocks("USB-C");
    assert.ok(usbBlocks.some((b) => b.id === "usb-c-power-sink"));
    const ledBlocks = searchCircuitBlocks("MOSFET LED", "output");
    assert.ok(ledBlocks.some((b) => b.id === "lowside-mosfet-led-array"));
    const batteryBlocks = searchCircuitBlocks(undefined, "battery");
    assert.ok(batteryBlocks.length >= 2);
  });

  it("planPcbDesignators 在零重叠搜索全部被占满时启用最小代价就近回退，绝不残留原点 (0,0) 堆积", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-silk-fallback-"));
    try {
      const engine = createEprj3EngineService(workDir);
      // 极小 8mm × 8mm 板上紧密摆放 4 颗器件，制造全区域焊盘/实体密集覆盖，迫使触发回退路径
      const denseSpec: DesignSpec = {
        projectName: "SilkFallbackTest",
        board: { widthMm: 8, heightMm: 8, layers: 2 },
        components: [
          { ref: "R1", value: "10k", symbol: "RES", footprint: "R0805" },
          { ref: "R2", value: "10k", symbol: "RES", footprint: "R0805" },
          { ref: "R3", value: "10k", symbol: "RES", footprint: "R0805" },
          { ref: "R4", value: "10k", symbol: "RES", footprint: "R0805" }
        ],
        nets: {
          VCC: ["R1.1", "R2.1", "R3.1", "R4.1"],
          GND: ["R1.2", "R2.2", "R3.2", "R4.2"]
        },
        sch: { autoWire: true, place: [], wires: [], autoPlaceGroups: [["R1", "R2", "R3", "R4"]] },
        pcb: {
          place: [
            { ref: "R1", xMil: 120, yMil: 120, angle: 0, layer: "top" },
            { ref: "R2", xMil: 210, yMil: 120, angle: 0, layer: "top" },
            { ref: "R3", xMil: 120, yMil: 200, angle: 0, layer: "top" },
            { ref: "R4", xMil: 210, yMil: 200, angle: 0, layer: "top" }
          ]
        }
      };
      const built = await engine.buildDesign(denseSpec, { projectDir: "silk-fallback", mode: "offline" });
      assert.equal(built.ok, true);
      const loaded = await loadEprj3Project(workDir, "silk-fallback");
      const labels = planPcbDesignators(loaded, denseSpec);
      assert.equal(labels.length, 4, `全部 4 颗器件都应获得就近丝印坐标，不得遗漏归零，实际=${labels.length}`);
      for (const lbl of labels) {
        const x = Number(lbl.body["x"] ?? 0);
        const y = Number(lbl.body["y"] ?? 0);
        assert.ok(x > 10 && y > 10, `丝印不应停留在板角原点 (0,0)，实际=(${x}, ${y})`);
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
