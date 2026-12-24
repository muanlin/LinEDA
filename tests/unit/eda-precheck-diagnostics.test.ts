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
import { autoPlaceSchematic, autoWireSchematic, getLastAutoWireUnresolvedPins } from "../../src/eda/design/auto-wire.ts";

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

it("同通道定时输入仅通过阻容接地时缺少充电路径，有外部驱动时不拦截", () => {
  const component = (ref: string, names: string[]) => ({
    ref, value: ref, symbol: ref, footprint: ref,
    customPins: names.map((name, index) => ({ name, number: String(index + 1), x: index * 20, y: 0 }))
  });
  const check = (source: string) => runPrewriteConnectivityGate({
    projectName: "Timing", board: { widthMm: 20, heightMm: 20 },
    components: [component("U7", ["2/TRIG", "2/THRES", "2/DISCH"]), component("R8", ["1", "2"]), component("C9", ["1", "2"])],
    nets: { SENSE: ["U7.1", "U7.2", "R8.1", "C9.1"], GND: ["C9.2", ...(source === "GND" ? ["R8.2"] : [])],
      DRIVE: ["U7.3", ...(source === "DRIVE" ? ["R8.2"] : [])] },
    sch: { place: ["U7", "R8", "C9"].map((ref, i) => ({ ref, x: 150 + i * 120, y: 200 })), wires: [] }
  }, true).errors.some((issue) => issue.code === "PRE021");
  assert.equal(check("GND"), true);
  assert.equal(check("DRIVE"), false);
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
  it("局部锁定的插口错误先于自动布局返回，避免错误插拔通道挤开器件后误报邻近约束", () => {
    const spec = makeEdgeAccessSpec(270);
    const report = planDesignSpec({ ...spec, components: [...spec.components, { ...spec.components[0]!, ref: "J2" }],
      pcb: { ...spec.pcb, autoPlace: { trialRoute: true, routeClearanceMil: 8,
        trackRules: [{ name: "signals", nets: ["N1", "N2"], minMil: 8, defaultMil: 10 }],
        proximity: [{ ref: "J2", nearRef: "J1", maxDistanceMil: 1 }] } }
    });
    assert.equal(report.ok, false);
    assert.deepEqual(report.errors.map((e) => [e.code, e.ref, e.fieldPath]), [["PRE009", "J1", "pcb.edgeAccess"]]);
    assert.equal(report.placementTrials, undefined);
    assert.deepEqual(report.resolvedPads, {});
  });

  it("封装局部口面不能误填板坐标，正常轴向外伸仍允许", () => {
    const spec = makeEdgeAccessSpec(90);
    const part = { ...spec.components[0]!, footprintBBox: { minX: -100, minY: -40, maxX: 100, maxY: 80 } };
    const check = (mouthXMil: number, mouthYMil: number) => runPrewriteConnectivityGate({
      ...spec, components: [part], pcb: { ...spec.pcb!,
        edgeAccess: [{ ...spec.pcb!.edgeAccess![0]!, mouthXMil, mouthYMil }] }
    }).errors.filter((e) => e.code === "PRE009");
    assert.equal(check(0, 95).length, 0);
    assert.match(check(0, 780)[0]!.message, /误填板坐标/);
    assert.match(check(250, 80)[0]!.message, /封装原点/);
  });

  it("USB616FC 上板边的插口须旋转 180°，不能将焊脚排当作插口", () => {
    const spec = makeEdgeAccessSpec(90);
    const part = { ...spec.components[0]!, lcsc: "C55064168", footprint: "USB-TYPE-C-SMD_TYPE-C-16P-USB616FC",
      footprintBBox: { minX: -231.0975, minY: -207.255, maxX: 231.0975, maxY: 112.688 },
      customPads: [...Array.from({ length: 12 }, (_, i) => ({
        number: "A" + (i + 1), x: (i - 5.5) * 20, y: 90.05, width: 10, height: 45
      })), ...[13, 14, 15, 16].map((n) => ({
        number: String(n), x: n % 2 ? -201.57 : 201.57, y: n < 15 ? 67.43 : -90.05, width: 59, height: 59
      }))] };
    const check = (angle: number, yMil: number, outwardAngle: number, mouthXMil: number, mouthYMil: number) =>
      runPrewriteConnectivityGate({ ...spec, board: { widthMm: 55, heightMm: 35 }, components: [part], pcb: {
        place: [{ ref: "J1", locked: true, xMil: 700, yMil, angle }],
        edgeAccess: [{ ref: "J1", edge: "top", maxInsetMil: 20, outwardAngle, mouthXMil, mouthYMil }]
      } }).errors.filter((e) => e.code === "PRE009");
    const original = check(0, 1250, 90, 700, 1363);
    assert.ok(original.some((e) => /1400, 2613.*误填板坐标.*270°.*180°/.test(e.message)));
    assert.ok(check(0, 1250, 90, 0, 112).some((e) => /焊脚排/.test(e.message)));
    assert.deepEqual(check(180, 1165, 270, 0, -202.255), []);
  });

  it("PH-2P 卧贴未声明 edgeAccess 仍须拦截移到对侧后未旋转的插口", () => {
    const spec = makeEdgeAccessSpec(90);
    const part = { ...spec.components[0]!, lcsc: "C47647", footprint: "CONN-SMD_2P-P2.00_PH2.0-SPWB",
      customPads: [1, 2, 3, 4].map((number) => ({
        number: String(number), x: number % 2 ? 50 : -50, y: number <= 2 ? -35 : 35, width: 20, height: 20
      })) };
    const reversed = (xMil: number, angle: number) => runPrewriteConnectivityGate({ ...spec, components: [part],
      pcb: { place: [{ ref: "J1", xMil, yMil: 400, angle }] }
    }, true).errors.some((e) => e.code === "PRE009");
    assert.equal(reversed(100, 90), false);
    assert.equal(reversed(680, 90), true);
    assert.equal(reversed(680, 270), false);
  });

  it("卧贴 XH 的焊脚排不是插口，声明朝向和目标板边一致仍需核对封装", () => {
    const spec = makeEdgeAccessSpec(90);
    const part = { ...spec.components[0]!, lcsc: "C2830182", footprint: "CONN-SMD_2P-P2.54-H",
      customPads: [1, 2, 3, 4].map((number) => ({
        number: String(number), x: number % 2 ? 50 : -50, y: number <= 2 ? 35 : -35, width: 20, height: 20
      })) };
    const check = (angle: number, outwardAngle: number, mouthYMil: number) =>
      runPrewriteConnectivityGate({ ...spec, components: [part], pcb: {
        ...spec.pcb, place: [{ ...spec.pcb!.place[0]!, angle }],
        edgeAccess: [{ ...spec.pcb!.edgeAccess![0]!, outwardAngle, mouthYMil }]
      } }).errors.filter((e) => e.code === "PRE009");
    assert.match(check(0, 90, 50)[0]!.message, /270°.*180°/);
    assert.equal(check(180, 270, -50).length, 0);
  });
  it("单排 USB-C 插拔轴不能与触点排平行，普通接头不套用", () => {
    const spec = makeEdgeAccessSpec(90);
    const customPads = Array.from({ length: 8 }, (_, i) => ({
      number: "A" + (i + 1), x: 0, y: i * 14 - 49, width: 6, height: 6
    }));
    const check = (value: string) => runPrewriteConnectivityGate({
      ...spec, components: [{ ...spec.components[0]!, value, customPads }]
    }, true).errors.some((e) => e.code === "PRE009" && e.message.includes("触点排平行"));
    assert.equal(check("USB-C"), true);
    assert.equal(check("HEADER"), false);
  });
  it("插口面允许贴边也不能让铜焊盘贴板边", () => {
    const spec = makeEdgeAccessSpec(90);
    const report = runPrewriteConnectivityGate({ ...spec, pcb: { ...spec.pcb,
      place: [{ ref: "J1", xMil: 400, yMil: 767, angle: 0, locked: true }]
    } }, true);
    assert.ok(report.errors.some((f) => f.code === "PRE006" && f.fixHint.includes("至少 12 mil")));
  });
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

  it("LED 阴极接地且阳极经电阻只连到低侧 N-MOS 漏极或 CHRG 开漏脚时报 PRE013 无供电回路（复现 8403）", () => {
    const spec = makePolaritySpec(
      [
        {
          ref: "D1", value: "白色LED", symbol: "19-217", footprint: "LED0603",
          customPins: [{ number: "1", name: "A", x: 20, y: 0 }, { number: "2", name: "C", x: -20, y: 0 }]
        },
        {
          ref: "D2", value: "红色LED", symbol: "LTST-C190CKT", footprint: "LED0603",
          customPins: [{ number: "1", name: "-", x: -20, y: 0 }, { number: "2", name: "+", x: 20, y: 0 }]
        },
        {
          ref: "R6", value: "220", symbol: "RES", footprint: "R0603",
          customPins: [{ number: "1", name: "1", x: -20, y: 0 }, { number: "2", name: "2", x: 20, y: 0 }]
        },
        {
          ref: "R12", value: "1k", symbol: "RES", footprint: "R0603",
          customPins: [{ number: "1", name: "1", x: -20, y: 0 }, { number: "2", name: "2", x: 20, y: 0 }]
        },
        {
          ref: "Q2", value: "2N7002", symbol: "2N7002-SOT23", footprint: "SOT23",
          customPins: [
            { number: "1", name: "G", x: -20, y: 0 },
            { number: "2", name: "S", x: 0, y: -20 },
            { number: "3", name: "D", x: 0, y: 20 }
          ]
        },
        {
          ref: "U1", value: "TP4056", symbol: "TP4056", footprint: "ESOP-8",
          customPins: [{ number: "7", name: "CHRG", x: 40, y: 0 }]
        }
      ],
      {
        GND: ["D1.2", "D2.1", "Q2.2"],
        LED_ANODE: ["D1.1", "R6.1"],
        LED_CATH: ["R6.2", "Q2.3"],
        FAST_OUT: ["Q2.1"],
        CHRG_LED: ["D2.2", "R12.2"],
        CHRG: ["R12.1", "U1.7"]
      }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    const pre013 = report.errors.filter((w) => w.code === "PRE013");
    assert.ok(pre013.some((w) => w.ref === "D1" && w.message.includes("缺少供电回路")), JSON.stringify(pre013));
    assert.ok(pre013.some((w) => w.ref === "D2" && w.message.includes("缺少供电回路")), JSON.stringify(pre013));
  });

  it("TVS 二极管阳极接电源/阴极接地时 PRE013 硬阻断(error)，且 LED1+CHRG# 识别无供电回路并硬阻断", () => {
    const spec = makePolaritySpec(
      [
        {
          ref: "D1", value: "SMF5.0A", symbol: "SMF5.0A_C2980403", footprint: "SOD-123FL",
          customPins: [
            { number: "1", name: "A", x: -20, y: 0 },
            { number: "2", name: "K", x: 20, y: 0 }
          ]
        },
        {
          ref: "LED1", value: "绿色", symbol: "19-217/GHC-YR1S2/3T", footprint: "LED0603-RD",
          customPins: [
            { number: "1", name: "K", x: -20, y: 0 },
            { number: "2", name: "A", x: 20, y: 0 }
          ]
        },
        { ref: "R4", value: "1k", symbol: "RES", footprint: "R0603" },
        {
          ref: "U1", value: "TP4056", symbol: "TP4056", footprint: "ESOP-8",
          customPins: [{ number: "7", name: "CHRG#", x: 30, y: 0 }]
        }
      ],
      {
        VBUS: ["D1.1"],
        GND: ["D1.2", "LED1.1"],
        CHRG_LED: ["LED1.2", "R4.1"],
        CHRG_N: ["R4.2", "U1.7"]
      }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    assert.equal(report.ok, false, "TVS 阳极接 VBUS 阴极接 GND 属于正向直短，必须以 error 阻断");
    assert.ok(
      report.errors.some((e) => e.code === "PRE013" && e.ref === "D1" && e.message.includes("正向直短")),
      JSON.stringify(report.errors)
    );
    assert.ok(
      report.errors.some((e) => e.code === "PRE013" && e.ref === "LED1" && e.message.includes("缺少供电回路")),
      JSON.stringify(report.errors)
    );
  });

  it("开漏指示灯被上拉电阻并联到地（VBUS-R4-CHRG_N-LED2-GND 反逻辑分流）时 PRE013 硬阻断(error)", () => {
    const spec = makePolaritySpec(
      [
        {
          ref: "LED2", value: "绿色LED 0603", symbol: "KT-0603G", footprint: "LED0603-RD",
          customPins: [
            { number: "1", name: "K", x: -20, y: 0 },
            { number: "2", name: "A", x: 20, y: 0 }
          ]
        },
        { ref: "R4", value: "1kΩ", symbol: "RES", footprint: "R0603" },
        {
          ref: "U1", value: "TP4056-MS", symbol: "TP4056-MS", footprint: "SOP-8-EP",
          customPins: [{ number: "7", name: "CHRG", x: 30, y: 0 }, { number: "4", name: "VCC", x: -30, y: 0 }]
        }
      ],
      {
        VBUS: ["U1.4", "R4.1"],
        CHRG_N: ["U1.7", "R4.2", "LED2.2"],
        GND: ["LED2.1"]
      }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    assert.equal(report.ok, false);
    assert.ok(
      report.errors.some((e) => e.code === "PRE013" && e.ref === "LED2" && e.message.includes("逻辑颠倒")),
      JSON.stringify(report.errors)
    );
  });

  it("LED 与限流电阻并联在同一对网络间时 PRE013 硬阻断(error)（复现 LED1/R12 并联短接）", () => {
    const spec = makePolaritySpec(
      [
        {
          ref: "LED1", value: "红色 LED 0603", symbol: "LED", footprint: "LED0603-RD",
          customPins: [
            { number: "1", name: "A", x: -20, y: 0 },
            { number: "2", name: "K", x: 20, y: 0 }
          ]
        },
        { ref: "R12", value: "180", symbol: "RES", footprint: "R0603" },
        {
          ref: "Q2", value: "AO3400A", symbol: "NMOS", footprint: "SOT-23-3",
          customPins: [
            { number: "1", name: "G", x: -20, y: 0 },
            { number: "2", name: "S", x: 20, y: -10 },
            { number: "3", name: "D", x: 20, y: 10 }
          ]
        }
      ],
      {
        LED_A: ["LED1.1", "R12.1"],
        LED_K: ["LED1.2", "R12.2", "Q2.3"],
        GND: ["Q2.2"],
        PWM_OUT: ["Q2.1"]
      }
    );
    const report = runPrewriteConnectivityGate(spec, true);
    assert.equal(report.ok, false, "LED 与限流电阻并联必须以 PRE013 error 硬阻断");
    assert.ok(
      report.errors.some((e) => e.code === "PRE013" && e.ref === "LED1" && e.message.includes("并联")),
      JSON.stringify(report.errors)
    );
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
describe("autoWire 密集连接器引脚列不产生异网短路", () => {
  const leftPins = [55, 45, 35, 25, 15, 5, -5, -15, -25, -35, -45, -55];
  const leftNames = ["A1B12", "A4B9", "B8", "A5", "B7", "A6", "A7", "B6", "A8", "B5", "B4A9", "B1A12"];
  const gndLeft = leftNames.filter((name) => name !== "A4B9" && name !== "B4A9" && name !== "A5" && name !== "B5");

  function makeUsbConnectorSpec(): Record<string, unknown> {
    return {
      projectName: "AutoWireConnectorTest",
      board: { widthMm: 30, heightMm: 30 },
      components: [
        {
          ref: "J1",
          value: "TYPE-C-31-M-12",
          symbol: "TYPE-C-31-M-12",
          footprint: "TYPE-C-31-M-12",
          customPins: [
            ...leftNames.map((number, i) => ({ number, name: number, x: -35, y: leftPins[i]! })),
            { number: "4", name: "S4", x: 35, y: -25 },
            { number: "3", name: "S3", x: 35, y: -35 },
            { number: "2", name: "S2", x: 35, y: -45 },
            { number: "1", name: "S1", x: 35, y: -55 }
          ]
        },
        { ref: "R2", value: "5.1k", symbol: "RES", footprint: "R0603" },
        { ref: "R3", value: "5.1k", symbol: "RES", footprint: "R0603" }
      ],
      nets: {
        VBUS: ["J1.A4B9", "J1.B4A9"],
        GND: [...gndLeft.map((name) => `J1.${name}`), "J1.1", "J1.2", "J1.3", "J1.4"],
        CC1: ["J1.A5", "R2.1"],
        CC2: ["J1.B5", "R3.1"]
      },
      sch: { autoWire: true, place: [{ ref: "J1", x: 140, y: 670 }] }
    };
  }

  it("VBUS 旗标与导线不落到相邻 GND 引脚上，且不触发 PRE007 短路", () => {
    const report = planDesignSpec(makeUsbConnectorSpec());
    assert.equal(
      report.errors.filter((e) => e.code === "PRE007").length,
      0,
      `不应出现异网短路: ${JSON.stringify(report.errors)}`
    );
    assert.equal(
      report.errors.filter((e) => e.code === "PRE003").length,
      0,
      `自动连线应连通全部引脚: ${JSON.stringify(report.errors)}`
    );
  });

  it("远离器件中心的引脚仍按水平方向出线，自动连线没有放弃的引脚", () => {
    const wired = autoWireSchematic(validateDesignSpec(makeUsbConnectorSpec()));
    const onGndPin = (x: number, y: number): boolean => Math.hypot(x - 105, y - 615) <= 0.5;
    for (const wire of wired.sch.wires) {
      if (wire.net !== "VBUS") continue;
      for (const [x, y] of wire.points) {
        assert.equal(onGndPin(x, y), false, `VBUS 导线不得经过 GND 引脚: ${JSON.stringify(wire)}`);
      }
    }
    for (const flag of wired.sch.flags ?? []) {
      assert.equal(onGndPin(flag.x, flag.y), false, `旗标不得压在 GND 引脚上: ${JSON.stringify(flag)}`);
    }
    assert.deepEqual([...getLastAutoWireUnresolvedPins()], []);
  });

  it("USB 密集引脚的 VBUS 与 CC2 旗标保持可读间距", () => {
    const wired = autoWireSchematic(validateDesignSpec(makeUsbConnectorSpec()));
    const cc2 = (wired.sch.flags ?? []).filter((f) => f.net === "CC2");
    const vbus = (wired.sch.flags ?? []).filter((f) => f.net === "VBUS");
    assert.ok(cc2.length > 0 && vbus.length > 0);
    for (const a of cc2) {
      for (const b of vbus) {
        assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= 25,
          `CC2 与 VBUS 旗标过近: ${JSON.stringify([a, b])}`);
      }
    }
  });

  it("拨动开关符号引脚落在自身 symbolBBox 内时仍可正常出线并无 PRE003/PRE007（复现 MSK12C02/SS-12F15）", () => {
    // 1) MSK12C02-HB (C5149817)：引脚 y=20, rotation=90，但 symbolBBox.maxY=28.5 包住引脚
    const mskSpec = validateDesignSpec({
      projectName: "switch_msk12c02_test",
      board: { widthMm: 40, heightMm: 30, layers: 2 },
      components: [
        {
          ref: "S1",
          value: "MSK12C02-HB",
          symbol: "HX MSK12C02-HB",
          footprint: "SW-SMD_MSK12C02-HB",
          ncPins: ["3"],
          symbolBBox: { minX: -31.5, minY: -0.5, maxX: 10.5, maxY: 28.5 },
          customPins: [
            { number: "4", name: "4", x: 30, y: -20, rotation: 0, length: 20 },
            { number: "3", name: "3", x: 0, y: 20, rotation: 90, length: 20 },
            { number: "2", name: "2", x: -10, y: 20, rotation: 90, length: 20 },
            { number: "1", name: "1", x: -30, y: 20, rotation: 90, length: 20 }
          ]
        },
        { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
        { ref: "R2", value: "10k", symbol: "RES", footprint: "R0603" }
      ],
      nets: {
        VDD: ["S1.1", "R1.1"],
        VLOAD_RAW: ["S1.2", "R2.1"],
        GND: ["S1.4", "R1.2", "R2.2"]
      },
      sch: {
        autoWire: true,
        autoPlaceGroups: [["S1", "R1", "R2"]],
        place: [],
        wires: []
      }
    });
    const wiredMsk = autoWireSchematic(autoPlaceSchematic(mskSpec));
    assert.deepEqual([...getLastAutoWireUnresolvedPins()], []);
    const mskReport = runPrewriteConnectivityGate(wiredMsk);
    assert.equal(mskReport.errors.filter((e) => e.code === "PRE003" || e.code === "PRE007").length, 0,
      `MSK12C02 不应触发 PRE003/PRE007: ${JSON.stringify(mskReport.errors)}`);

    // 2) SS-12F15-G070 (C2876018)：三脚全在底侧 y=-30, rotation=270，symbolBBox.minY=-30.5 包住引脚
    const ssSpec = validateDesignSpec({
      projectName: "switch_ss12f15_test",
      board: { widthMm: 40, heightMm: 30, layers: 2 },
      components: [
        {
          ref: "S1",
          value: "SS-12F15-G070",
          symbol: "SS-12F15-G070",
          footprint: "SW-TH_SS-12F15-GXXX",
          ncPins: ["3"],
          symbolBBox: { minX: -30, minY: -30.5, maxX: 30, maxY: 15 },
          customPins: [
            { number: "1", name: "1", x: -20, y: -30, rotation: 270, length: 20 },
            { number: "2", name: "2", x: 0, y: -30, rotation: 270, length: 20 },
            { number: "3", name: "3", x: 20, y: -30, rotation: 270, length: 20 }
          ]
        },
        { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
        { ref: "R2", value: "10k", symbol: "RES", footprint: "R0603" }
      ],
      nets: {
        VDD: ["S1.1", "R1.1"],
        VLOAD_RAW: ["S1.2", "R2.1"],
        GND: ["R1.2", "R2.2"]
      },
      sch: {
        autoWire: true,
        autoPlaceGroups: [["S1", "R1", "R2"]],
        place: [],
        wires: []
      }
    });
    const wiredSs = autoWireSchematic(autoPlaceSchematic(ssSpec));
    assert.deepEqual([...getLastAutoWireUnresolvedPins()], []);
    const ssReport = runPrewriteConnectivityGate(wiredSs);
    assert.equal(ssReport.errors.filter((e) => e.code === "PRE003" || e.code === "PRE007").length, 0,
      `SS-12F15 不应触发 PRE003/PRE007: ${JSON.stringify(ssReport.errors)}`);
  });

  it("edgeAccess 缺少多个数值字段时一次性报齐并提示非侧插开关改用 pcb.place", () => {
    assert.throws(
      () => validateDesignSpec({
        projectName: "edge_access_batch_err",
        board: { widthMm: 50, heightMm: 30, layers: 2 },
        components: [{ ref: "S1", value: "KCD1", symbol: "RES", footprint: "R0603" }],
        nets: {},
        sch: { autoWire: true, place: [], wires: [] },
        pcb: {
          edgeAccess: [{ ref: "S1", edge: "bottom" } as never]
        }
      }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return msg.includes("maxInsetMil") && msg.includes("mouthXMil") &&
          msg.includes("mouthYMil") && msg.includes("outwardAngle") &&
          msg.includes("pcb.place");
      }
    );
  });
});
