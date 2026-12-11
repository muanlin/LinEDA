/**
 * LinEDA - 预检诊断与极性语义门禁回归测试
 *
 * 覆盖本轮测试会话暴露的三类故障修复：
 * - ncPins 双轨：顶层 design.ncPins 语法糖合并进组件级；按引脚名误声明时 PRE012 给出编号建议
 * - edgeAccess：PRE009 输出具体失败条件（未锁定/出线朝向实测与期望/inset 实测），不再笼统报错
 * - 极性/语义：PRE013（LED A/K 接反）、PRE014（NPN C/E 接反）、PRE015（共享 NC 网模拟悬空），
 *   且不误伤 Buck 续流二极管（A 接地为合法拓扑）
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DesignSpec } from "../../src/eda/contracts/eda.ts";
import { runPrewriteConnectivityGate } from "../../src/eda/design/connectivity-gate.ts";
import { autoPlacePcb } from "../../src/eda/design/auto-place.ts";
import { autoRoutePcbGeometry, mergeNearCollinearSameNet } from "../../src/eda/design/auto-route.ts";
import type { RoutedTrackSegment } from "../../src/eda/design/auto-route.ts";
import type { Eprj3PcbGeometry } from "../../src/eda/contracts/eda.ts";
import { asPcbMil, pcbPoint } from "../../src/eda/eprj3/units.ts";
import { planDesignSpec } from "../../src/eda/design/project-builder.ts";
import { validateDesignSpec } from "../../src/eda/design/spec-validator.ts";

function makeHeaderSpec(overrides?: {
  readonly componentNcPins?: readonly string[];
  readonly topLevelNcPins?: Readonly<Record<string, readonly (string | number)[]>>;
}): Record<string, unknown> {
  return {
    projectName: "NcPinsDiagTest",
    board: { widthMm: 20, heightMm: 20 },
    components: [
      {
        ref: "J1",
        value: "HDR2",
        symbol: "HDR2",
        footprint: "HDR2",
        lcsc: "C999991",
        ...(overrides?.componentNcPins ? { ncPins: overrides.componentNcPins } : {})
      }
    ],
    nets: { N1: ["J1.1"] },
    sch: { place: [{ ref: "J1", x: 200, y: 200 }], wires: [] },
    ...(overrides?.topLevelNcPins ? { ncPins: overrides.topLevelNcPins } : {})
  };
}

describe("ncPins 双轨合并与 PRE012 诊断", () => {
  it("顶层 design.ncPins 语法糖合并进组件级 ncPins（含数字转字符串与去重）", () => {
    const spec = validateDesignSpec(makeHeaderSpec({
      componentNcPins: ["2"],
      topLevelNcPins: { J1: [2] }
    }));
    assert.deepEqual(spec.components[0]?.ncPins, ["2"]);
  });

  it("顶层 ncPins 引用未定义位号时报错而非静默丢弃", () => {
    assert.throws(
      () => validateDesignSpec(makeHeaderSpec({ topLevelNcPins: { U9: ["1"] } })),
      /未在 design\.components 中定义/
    );
  });

  it("顶层 ncPins 声明后预检通过（端到端：此前被静默丢弃导致 PRE010 循环）", () => {
    const report = planDesignSpec(makeHeaderSpec({ topLevelNcPins: { J1: ["2"] } }));
    assert.equal(report.ok, true, `预检失败: ${JSON.stringify(report.errors)}`);
    assert.equal(report.errors.length, 0);
  });

  it("按引脚名误声明 ncPins 时 PRE012 报错并给出编号建议", () => {
    const spec: DesignSpec = {
      projectName: "NcNameDiagTest",
      board: { widthMm: 20, heightMm: 20 },
      components: [
        {
          ref: "U2",
          value: "TP4056",
          symbol: "TP4056",
          footprint: "SOIC8",
          customPins: [
            { number: "1", name: "TEMP", x: -40, y: 20 },
            { number: "2", name: "PROG", x: -40, y: 10 },
            { number: "3", name: "GND", x: -40, y: 0 },
            { number: "4", name: "VCC", x: -40, y: -10 },
            { number: "5", name: "BAT", x: 40, y: -10 },
            { number: "6", name: "STDBY", x: 40, y: 0 },
            { number: "7", name: "CHRG", x: 40, y: 10 },
            { number: "8", name: "CE", x: 40, y: 20 }
          ],
          ncPins: ["STDBY"]
        }
      ],
      nets: {
        N_TEMP: ["U2.1"], N_PROG: ["U2.2"], GND: ["U2.3"], VBUS: ["U2.4"],
        BAT: ["U2.5"], N_CHRG: ["U2.7"], N_CE: ["U2.8"]
      },
      sch: { place: [{ ref: "U2", x: 300, y: 300 }], wires: [] }
    };
    const report = runPrewriteConnectivityGate(spec, true);
    const pre012 = report.errors.filter((e) => e.code === "PRE012");
    assert.equal(pre012.length, 1);
    assert.ok(pre012[0]?.message.includes("请改用编号 '6'"), pre012[0]?.message);
    assert.ok(pre012[0]?.fixHint.includes("6(STDBY)"), pre012[0]?.fixHint);
    // U2.6 仍会报 PRE010（悬空未生效），fixHint 必须给出精确编号格式
    const pre010 = report.errors.filter((e) => e.code === "PRE010" && e.pin === "6");
    assert.equal(pre010.length, 1);
    assert.ok(pre010[0]?.fixHint.includes('ncPins: ["6"]'), pre010[0]?.fixHint);
  });

  it("按引脚编号声明 ncPins 时预检通过", () => {
    const report = planDesignSpec(makeHeaderSpec({ componentNcPins: ["2"] }));
    assert.equal(report.ok, true, `预检失败: ${JSON.stringify(report.errors)}`);
  });
});

function makeEdgeAccessSpec(outwardAngle: number, opts?: {
  readonly locked?: boolean;
  readonly mouthYMil?: number;
}): DesignSpec {
  return {
    projectName: "EdgeAccessDiagTest",
    board: { widthMm: 20, heightMm: 20 },
    components: [
      {
        ref: "J1",
        value: "CONN",
        symbol: "HDR2",
        footprint: "CONN2",
        customPads: [
          { number: "1", x: -50, y: 0, width: 40, height: 40 },
          { number: "2", x: 50, y: 0, width: 40, height: 40 }
        ]
      }
    ],
    nets: { N1: ["J1.1"], N2: ["J1.2"] },
    sch: { place: [{ ref: "J1", x: 200, y: 200 }], wires: [] },
    pcb: {
      place: [{ ref: "J1", xMil: 400, yMil: 700, angle: 0, locked: opts?.locked ?? true }],
      edgeAccess: [
        { ref: "J1", edge: "top", mouthXMil: 0, mouthYMil: opts?.mouthYMil ?? 50, outwardAngle, maxInsetMil: 100 }
      ]
    }
  };
}

describe("edgeAccess PRE009 精确报因", () => {
  it("outwardAngle 方向错误时报出实测与期望朝向，而非笼统的位置/方向错误", () => {
    const report = runPrewriteConnectivityGate(makeEdgeAccessSpec(0), true);
    const pre009 = report.errors.filter((e) => e.code === "PRE009");
    assert.equal(pre009.length, 1);
    assert.ok(pre009[0]?.message.includes("出线朝向实测 0°"), pre009[0]?.message);
    assert.ok(pre009[0]?.message.includes("期望 90°"), pre009[0]?.message);
  });

  it("outwardAngle=90（top 边、angle=0）时约束通过", () => {
    const report = runPrewriteConnectivityGate(makeEdgeAccessSpec(90), true);
    assert.equal(report.errors.filter((e) => e.code === "PRE009").length, 0, JSON.stringify(report.errors));
  });

  it("落点未锁定时明确指出缺少 locked: true", () => {
    const report = runPrewriteConnectivityGate(makeEdgeAccessSpec(90, { locked: false }), true);
    const pre009 = report.errors.filter((e) => e.code === "PRE009");
    assert.equal(pre009.length, 1);
    assert.ok(pre009[0]?.message.includes("locked: true"), pre009[0]?.message);
  });

  it("插口距板边超限时报出实测 inset 与阈值", () => {
    const report = runPrewriteConnectivityGate(makeEdgeAccessSpec(90, { mouthYMil: -200 }), true);
    const pre009 = report.errors.filter((e) => e.code === "PRE009");
    assert.equal(pre009.length, 1);
    assert.ok(pre009[0]?.message.includes("超出 maxInsetMil=100"), pre009[0]?.message);
    assert.ok(pre009[0]?.message.includes("距 top 板边"), pre009[0]?.message);
  });
});

function makePolaritySpec(components: DesignSpec["components"], nets: DesignSpec["nets"]): DesignSpec {
  return {
    projectName: "PolarityDiagTest",
    board: { widthMm: 20, heightMm: 20 },
    components,
    nets,
    sch: {
      place: components.map((c, i) => ({ ref: c.ref, x: 200 + i * 150, y: 200 })),
      wires: []
    }
  };
}

const LED_REVERSED_PINS = [
  { number: "1", name: "K", x: -20, y: 0 },
  { number: "2", name: "A", x: 20, y: 0 }
] as const;

describe("极性/引脚语义启发式门禁 (PRE013/PRE014/PRE015)", () => {
  it("LED 阳极接阴极语义网络、阴极直接接电源时报 PRE013（复现本轮 D2 接反）", () => {
    const spec = makePolaritySpec(
      [{ ref: "D2", value: "RED", symbol: "LED", footprint: "LED0805", customPins: [...LED_REVERSED_PINS] }],
      { BAT: ["D2.1"], N_LED_K: ["D2.2"] }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    const pre013 = report.warnings.filter((w) => w.code === "PRE013");
    assert.ok(pre013.length >= 2, JSON.stringify(report.warnings));
    assert.ok(pre013.some((w) => w.pin === "2" && w.net === "N_LED_K"));
    assert.ok(pre013.some((w) => w.pin === "1" && w.net === "BAT"));
  });

  it("LED 阴极接 *_A 语义网络时报 PRE013（复现本轮 D1 的 N_D1A）", () => {
    const spec = makePolaritySpec(
      [{ ref: "D1", value: "RED", symbol: "LED", footprint: "LED0805", customPins: [...LED_REVERSED_PINS] }],
      { N_D1A: ["D1.1"], N_CHRG: ["D1.2"] }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    assert.ok(report.warnings.some((w) => w.code === "PRE013" && w.pin === "1" && w.net === "N_D1A"));
  });

  it("LED 极性正确（A 接电源、K 接阴极侧）时无 PRE013", () => {
    const spec = makePolaritySpec(
      [{ ref: "D2", value: "RED", symbol: "LED", footprint: "LED0805", customPins: [...LED_REVERSED_PINS] }],
      { BAT: ["D2.2"], N_LED_K: ["D2.1"] }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    assert.equal(report.warnings.filter((w) => w.code === "PRE013").length, 0, JSON.stringify(report.warnings));
  });

  it("Buck 续流二极管 A 接地为合法拓扑，不触发 PRE013（防误伤回归）", () => {
    const spec = makePolaritySpec(
      [{ ref: "D1", value: "SS34", symbol: "DIODE", footprint: "SMA" }],
      { SW: ["D1.1"], GND: ["D1.2"] }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    assert.equal(report.warnings.filter((w) => w.code === "PRE013").length, 0, JSON.stringify(report.warnings));
  });

  it("NPN 集电极直接接地而发射极未接地时报 PRE014（复现本轮 Q1 C/E 假设）", () => {
    const spec = makePolaritySpec(
      [{
        ref: "Q1", value: "S8050", symbol: "NPN", footprint: "SOT23",
        customPins: [
          { number: "1", name: "B", x: -20, y: 0 },
          { number: "2", name: "E", x: 20, y: -10 },
          { number: "3", name: "C", x: 20, y: 10 }
        ]
      }],
      { N_B: ["Q1.1"], N_LED_C: ["Q1.2"], GND: ["Q1.3"] }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    const pre014 = report.warnings.filter((w) => w.code === "PRE014");
    assert.equal(pre014.length, 1);
    assert.ok(pre014[0]?.message.includes("疑似 C/E 接反"), pre014[0]?.message);
  });

  it("NPN 发射极接地（共射正确接法）时无 PRE014", () => {
    const spec = makePolaritySpec(
      [{
        ref: "Q1", value: "S8050", symbol: "NPN", footprint: "SOT23",
        customPins: [
          { number: "1", name: "B", x: -20, y: 0 },
          { number: "2", name: "E", x: 20, y: -10 },
          { number: "3", name: "C", x: 20, y: 10 }
        ]
      }],
      { N_B: ["Q1.1"], GND: ["Q1.2"], N_LED_C: ["Q1.3"] }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    assert.equal(report.warnings.filter((w) => w.code === "PRE014").length, 0, JSON.stringify(report.warnings));
  });

  it("共享 NC 网络模拟悬空时报 PRE015（复现本轮 USB 数据脚短接 hack）", () => {
    const spec = makePolaritySpec(
      [{ ref: "J1", value: "HDR2", symbol: "HDR2", footprint: "HDR2" }],
      { NC: ["J1.1", "J1.2"] }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    const pre015 = report.warnings.filter((w) => w.code === "PRE015");
    assert.equal(pre015.length, 1);
    assert.ok(pre015[0]?.fixHint.includes("ncPins"), pre015[0]?.fixHint);
  });
});

describe("连接器板边布局门禁 (PRE016) 与 autoPlace 接口锚定", () => {
  it("连接器放在板中央时报 PRE016（复现本轮 J2 电池座居中、插口朝内）", () => {
    const spec: DesignSpec = {
      projectName: "ConnEdgeDiagTest",
      board: { widthMm: 20, heightMm: 20 },
      components: [{ ref: "J2", value: "PH2.0", symbol: "HDR2", footprint: "HDR2" }],
      nets: { BAT: ["J2.1"], GND: ["J2.2"] },
      sch: { place: [{ ref: "J2", x: 200, y: 200 }], wires: [] },
      pcb: { place: [{ ref: "J2", xMil: 393, yMil: 393, angle: 0 }] }
    };
    const report = runPrewriteConnectivityGate(spec, true);
    const pre016 = report.warnings.filter((w) => w.code === "PRE016");
    assert.equal(pre016.length, 1);
    assert.ok(pre016[0]?.message.includes("插口可能朝板内"), pre016[0]?.message);
  });

  it("autoPlace 把电池接口（BAT 网络）锚定到板边，不再落入板中央", () => {
    const spec: DesignSpec = {
      projectName: "ConnAutoPlaceTest",
      board: { widthMm: 30, heightMm: 20 },
      components: [
        { ref: "J2", value: "PH2.0", symbol: "HDR2", footprint: "HDR2" },
        { ref: "R1", value: "100k", symbol: "RES", footprint: "R0603" }
      ],
      nets: { BAT: ["J2.1", "R1.1"], GND: ["J2.2", "R1.2"] },
      sch: { place: [{ ref: "J2", x: 200, y: 200 }, { ref: "R1", x: 400, y: 200 }], wires: [] },
      pcb: { autoPlace: true, place: [] }
    };
    const placed = autoPlacePcb(spec);
    const j2 = placed.pcb?.place.find((p) => p.ref === "J2");
    assert.ok(j2, "autoPlace 应给出 J2 落点");
    const boardWMil = 30 * 39.3701;
    assert.ok(j2!.xMil < boardWMil / 2, `电池接口应锚定左板边，实际 xMil=${j2!.xMil}`);
    const report = runPrewriteConnectivityGate(placed, true);
    assert.equal(report.warnings.filter((w) => w.code === "PRE016" && w.ref === "J2").length, 0, JSON.stringify(report.warnings));
  });
});

function makeRouteGeometry(): Eprj3PcbGeometry {
  const pad = (ref: string, num: string, x: number, y: number, net: string) => ({
    padId: `${ref}.${num}`, number: num, layerId: 1,
    local: pcbPoint(0, 0), pcbAt: pcbPoint(x, y), width: asPcbMil(40), height: asPcbMil(40), netName: net
  });
  const comp = (ref: string, x: number, y: number) => ({
    recordId: ref, designator: ref, value: "IC", footprintName: "SOP", footprintUuid: ref,
    layerId: 1, isBottomLayer: false, locked: false, origin: pcbPoint(x, y), angle: 0,
    pads: [pad(ref, "1", x, y, "GND"), pad(ref, "2", x, y + 100, "SIG")],
    bbox: { minX: x - 30, minY: y - 30, maxX: x + 30, maxY: y + 130 }
  });
  return {
    pcbName: "PCB1", relPath: "pcb/PCB1.epcb2",
    outline: { recordId: "o", bbox: { minX: 0, minY: 0, maxX: 1000, maxY: 600 }, widthMil: asPcbMil(1000), heightMil: asPcbMil(600), polygon: [] },
    components: [comp("U1", 200, 200), comp("U2", 600, 200)],
    tracks: [], vias: [], hasBottomLayerComponents: false, warnings: []
  };
}

describe("布线器铺铜感知 (skipNets)", () => {
  it("skipNets 中的铺铜连通网络不参与布线、不计入未布通", () => {
    const geom = makeRouteGeometry();
    const routed = autoRoutePcbGeometry(geom, { skipNets: ["GND"] });
    assert.ok(routed.tracks.every((t) => t.net !== "GND"), "不应为已铺铜的 GND 生成走线");
    assert.ok(!routed.unroutedNets.includes("GND"), "GND 不应计入未布通");
    assert.ok(!routed.routedNets.includes("GND"), "GND 不应计入已布线");
  });

  it("未提供 skipNets 时 GND 仍按常规参与布线（保持原行为）", () => {
    const geom = makeRouteGeometry();
    const routed = autoRoutePcbGeometry(geom);
    const gndTouched = routed.routedNets.includes("GND") || routed.unroutedNets.includes("GND");
    assert.ok(gndTouched, "未跳过时 GND 应参与布线判定");
  });
});

describe("近共线合并消除错位冗余走线段", () => {
  const seg = (net: string, layerId: 1 | 2, widthMil: number, startX: number, startY: number, endX: number, endY: number): RoutedTrackSegment =>
    ({ net, layerId, widthMil, startX, startY, endX, endY });

  it("合并亚 2mil 错位的相邻同网水平段为一条（复现 VBAT 零走线根因）", () => {
    const input = [
      seg("VBAT", 1, 36, 215.68, 781.87, 250, 781.87),
      seg("VBAT", 1, 36, 280, 781.86, 311.7, 781.86),
      seg("VBAT", 1, 36, 250, 780, 280, 780)
    ];
    const merged = mergeNearCollinearSameNet(input);
    assert.equal(merged.length, 1, "三段应合并为一条");
    const t = merged[0]!;
    assert.equal(t.net, "VBAT");
    assert.equal(t.startX, 215.68);
    assert.equal(t.endX, 311.7);
    assert.equal(t.startY, t.endY, "合并后应为水平直线");
    assert.ok(Math.abs(t.startY - 781.87) <= 0.01, "取最长段垂向坐标 781.87");
  });

  it("不误并异网或远离的平行走线", () => {
    const input = [
      seg("VBAT", 1, 10, 0, 100, 100, 100),
      seg("VBUS", 1, 10, 0, 101, 100, 101),
      seg("VBAT", 1, 10, 0, 200, 100, 200)
    ];
    const merged = mergeNearCollinearSameNet(input);
    assert.equal(merged.length, 3, "异网与垂向相距 100mil 的段不应合并");
  });

  it("不沿轴重叠的同网平行段不合并", () => {
    const input = [
      seg("VBAT", 1, 10, 0, 100, 50, 100),
      seg("VBAT", 1, 10, 80, 101, 120, 101)
    ];
    const merged = mergeNearCollinearSameNet(input);
    assert.equal(merged.length, 2, "X 区间不重叠不应合并");
  });
});