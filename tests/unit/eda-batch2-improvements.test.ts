/**
 * LinEDA - 第二批改造专项回归测试
 *
 * 覆盖：
 * 1. 库生命周期（EOL/NRND/停产）与标称值/耐压/四位封装交叉核验（PRE024）；
 * 2. `.esch2` 原生缓存短 ID `META.source` 溯源（F007）与正交导线等效几何归并；
 * 3. 声明式工况电气定量筛查（PRE025：通用 LDO 模型、USB D± 极性追踪、分厂离散 TP4056 表、电脑口禁充、热耗与 PMOS 体二极管反接）。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DesignSpec, Eprj3GeometryReport } from "../../src/eda/contracts/eda.ts";
import { classifyPartLifecycle } from "../../src/eda/cli/library.ts";
import { checkDesignPartIdentity } from "../../src/eda/design/part-identity-gate.ts";
import { screenDesignElectrical } from "../../src/eda/design/electrical-screen.ts";
import { validateDesignSpec } from "../../src/eda/design/spec-validator.ts";
import { parseV3LogText } from "../../src/eda/eprj3/log-codec.ts";
import type { LoadedEprj3Project } from "../../src/eda/eprj3/project-loader.ts";
import {
  canonicalizeOrthogonalWires,
  traceSheetLibraryOrigins,
  wireGeometriesEquivalent
} from "../../src/eda/verify/origin-trace.ts";
import { runFormatGate } from "../../src/eda/verify/format-gate.ts";

describe("Batch 2 - 库生命周期、标称值与耐压交叉核验 (PRE024)", () => {
  it("准确标记停产/EOL/NRND 器件，拦截阻容标称值冲突、电容耐压不足与四位封装冲突", () => {
    assert.equal(classifyPartLifecycle("STM32F103 (停产，不推荐用于新设计)"), "flagged");
    assert.equal(classifyPartLifecycle("LM1117-3.3 NRND"), "flagged");
    assert.equal(classifyPartLifecycle("10kΩ ±1% 0603"), "unreported");
    assert.equal(classifyPartLifecycle(undefined), "unknown");

    const spec: DesignSpec = {
      projectName: "PartIdentityTest",
      board: { widthMm: 30, heightMm: 20, layers: 2 },
      components: [
        {
          ref: "R1",
          value: "10k",
          libraryValue: "100k",
          lcsc: "C25803",
          symbol: "RES",
          footprint: "R0603"
        },
        {
          ref: "C1",
          value: "10uF 25V",
          libraryValue: "10uF",
          voltageRating: "10V",
          lcsc: "C15850",
          symbol: "CAP",
          footprint: "C0805"
        },
        {
          ref: "C2",
          value: "100nF 0603",
          libraryValue: "100nF",
          voltageRating: "50V",
          symbol: "CAP",
          footprint: "C0402"
        },
        {
          ref: "U1",
          value: "OLD_IC",
          lcsc: "C999999",
          lifecycle: "flagged",
          symbol: "SOIC8",
          footprint: "SOIC-8"
        }
      ],
      nets: {},
      sch: { place: [], wires: [] }
    };

    const issues = checkDesignPartIdentity(spec);
    const errors = issues.filter((i) => i.severity === "error");
    const warnings = issues.filter((i) => i.severity === "warning");

    assert.ok(errors.some((e) => e.ref === "R1" && e.message.includes("100k")), "应拦截 R1 声明值与库值冲突");
    assert.ok(errors.some((e) => e.ref === "C1" && e.message.includes("25 V")), "应拦截 C1 耐压不足");
    assert.ok(errors.some((e) => e.ref === "C2" && e.message.includes("0603")), "应拦截 C2 四位封装冲突");
    assert.ok(warnings.some((w) => w.ref === "U1" && w.message.includes("EOL")), "应对停产器件 U1 发出警告");
  });
});

describe("Batch 2 - .esch2 短 ID 溯源 (F007) 与正交导线等效几何归并", () => {
  it("正交导线规范化对拆段和反向保持等价，同时检出同线重叠与斜线", () => {
    const expected = [
      { start: { x: 0, y: 0 }, end: { x: 100, y: 0 } },
      { start: { x: 100, y: 0 }, end: { x: 100, y: 50 } }
    ];
    const splitAndReversed = [
      { start: { x: 100, y: 50 }, end: { x: 100, y: 20 } },
      { start: { x: 60, y: 0 }, end: { x: 0, y: 0 } },
      { start: { x: 100, y: 0 }, end: { x: 60, y: 0 } },
      { start: { x: 100, y: 20 }, end: { x: 100, y: 0 } }
    ];
    assert.equal(wireGeometriesEquivalent(expected, splitAndReversed), true);

    const overlapping = canonicalizeOrthogonalWires([
      { start: { x: 0, y: 0 }, end: { x: 60, y: 0 } },
      { start: { x: 40, y: 0 }, end: { x: 100, y: 0 } }
    ]);
    assert.equal(overlapping.ok, false);
    assert.equal(overlapping.overlaps.length, 1);

    const diagonal = canonicalizeOrthogonalWires([
      { start: { x: 0, y: 0 }, end: { x: 10, y: 10 } }
    ]);
    assert.equal(diagonal.ok, false);
    assert.equal(diagonal.diagonalCount, 1);
  });

  it("追溯 16 位短 ID 的 META.source，拦截跨库不一致、料号冲突并提示停产标记", () => {
    const libA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const libB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const dev32 = "11111111111111111111111111111111";
    const sym32 = "22222222222222222222222222222222";
    const fp32 = "33333333333333333333333333333333";

    const buildSheet = (symLib: string, devLcsc: string, partName: string): LoadedEprj3Project => {
      const raw = [
        '{"type":"DOCHEAD","ticket":1}||{"docType":"SCH_PAGE","uuid":"page1"}|',
        '{"type":"COMPONENT","ticket":2,"id":"c1"}||{"x":100,"y":100}|',
        '{"type":"ATTR","ticket":3,"id":"a1"}||{"parentId":"c1","key":"Designator","value":"U1"}|',
        '{"type":"ATTR","ticket":4,"id":"a2"}||{"parentId":"c1","key":"Device","value":"0123456789abcdef"}|',
        '{"type":"ATTR","ticket":5,"id":"a3"}||{"parentId":"c1","key":"Symbol","value":"fedcba9876543210"}|',
        '{"type":"ATTR","ticket":6,"id":"a4"}||{"parentId":"c1","key":"Footprint","value":"1122334455667788"}|',
        '{"type":"ATTR","ticket":7,"id":"a5"}||{"parentId":"c1","key":"Supplier Part","value":"C12345"}|',
        '{"type":"DOCHEAD","ticket":8}||{"docType":"DEVICE","uuid":"0123456789abcdef"}|',
        `{"type":"META","ticket":9,"id":"META"}||{"source":"${dev32}|${libA}","attributes":{"Supplier Part":"${devLcsc}","LCSC Part Name":"${partName}"}}|`,
        '{"type":"DOCHEAD","ticket":10}||{"docType":"SYMBOL","uuid":"fedcba9876543210"}|',
        `{"type":"META","ticket":11,"id":"META"}||{"source":"${sym32}|${symLib}"}|`,
        '{"type":"DOCHEAD","ticket":12}||{"docType":"FOOTPRINT","uuid":"1122334455667788"}|',
        `{"type":"META","ticket":13,"id":"META"}||{"source":"${fp32}|${libA}"}|`
      ].join("\n");
      const logFile = parseV3LogText(raw);
      const embedded = new Map(logFile.documents.map((d) => [d.uuid, d] as const));
      return {
        projectName: "OriginTest",
        projectDir: "/tmp/origin",
        manifestPath: "/tmp/origin/project.json",
        format: "eprj3",
        manifest: {},
        sheets: [
          {
            schematicName: "Schematic1",
            sheetName: "P1",
            relPath: "sch/Schematic1/P1.esch2",
            absPath: "/tmp/origin/sch/Schematic1/P1.esch2",
            logFile,
            mainDoc: logFile.documents[0]!,
            embeddedDocsByUuid: embedded
          }
        ],
        pcbs: []
      };
    };

    const okProject = buildSheet(libA, "C12345", "常规在售稳压芯片");
    const okTrace = traceSheetLibraryOrigins(okProject.sheets[0]!);
    assert.equal(okTrace.ok, true);
    assert.equal(okTrace.tracedCount, 3);
    assert.equal(okTrace.untracedShortIds.length, 0);

    const badProject = buildSheet(libB, "C99999", "旧款芯片 (EOL 已下架)");
    const geom: Eprj3GeometryReport = {
      projectName: "OriginTest",
      projectDir: "/tmp/origin",
      sheets: [{ schematicName: "Schematic1", sheetName: "P1", relPath: "sch/Schematic1/P1.esch2", components: [], wires: [] }],
      pcbs: []
    };
    const findings = runFormatGate(badProject, geom).filter((f) => f.code === "F007");
    assert.ok(findings.some((f) => f.severity === "error" && f.message.includes("所属库")), "应报跨库 F007 错误");
    assert.ok(findings.some((f) => f.severity === "error" && f.message.includes("C99999")), "应报料号冲突 F007 错误");
    assert.ok(findings.some((f) => f.severity === "warning" && f.message.includes("EOL")), "应报停产 F007 警告");
  });
});

describe("Batch 2 - 声明式工况电气定量筛查 (PRE025)", () => {
  it("校验通用 LDO 压差/电流/热耗、USB D+/D- 经串阻反接、分厂 TP4056 禁充与热耗、以及 PMOS 体二极管反接", () => {
    const rawSpec = {
      projectName: "ElectricalEnvelopeTest",
      board: { widthMm: 50, heightMm: 35, layers: 2 },
      components: [
        {
          ref: "J1",
          value: "TYPE-C-16P",
          symbol: "USBC",
          footprint: "USB-C-16P",
          customPins: [
            { number: "A4B9", name: "VBUS", x: -30, y: 20 },
            { number: "B4A9", name: "VBUS", x: -30, y: 15 },
            { number: "A5", name: "CC1", x: -30, y: 10 },
            { number: "B5", name: "CC2", x: -30, y: 5 },
            { number: "A6", name: "DP1", x: -30, y: 0 },
            { number: "B6", name: "DP2", x: -30, y: -5 },
            { number: "A7", name: "DN1", x: -30, y: -10 },
            { number: "B7", name: "DN2", x: -30, y: -15 },
            { number: "A1B12", name: "GND", x: -30, y: -20 }
          ]
        },
        { ref: "R_CC1", value: "5.1k", symbol: "RES", footprint: "R0603" },
        { ref: "R_CC2", value: "5.1k", symbol: "RES", footprint: "R0603" },
        { ref: "R_DP", value: "22R", symbol: "RES", footprint: "R0603" },
        { ref: "R_DM", value: "22R", symbol: "RES", footprint: "R0603" },
        {
          ref: "U_MCU",
          value: "MCU",
          symbol: "MCU",
          footprint: "QFN32",
          customPins: [
            { number: "1", name: "VCC", x: -30, y: 10 },
            { number: "2", name: "GND", x: -30, y: 0 },
            { number: "3", name: "USB_DM", x: 30, y: 10 },
            { number: "4", name: "USB_DP", x: 30, y: 0 }
          ]
        },
        {
          ref: "U_CHG",
          value: "TP4056",
          lcsc: "C725790",
          symbol: "TP4056",
          footprint: "SOP-8-EP",
          customPins: [
            { number: "1", name: "TEMP", x: -30, y: 15 },
            { number: "2", name: "PROG", x: -30, y: 5 },
            { number: "3", name: "GND", x: -30, y: -5 },
            { number: "4", name: "VCC", x: -30, y: -15 },
            { number: "5", name: "BAT", x: 30, y: 10 },
            { number: "8", name: "CE", x: 30, y: -10 }
          ]
        },
        { ref: "R_PROG", value: "1.2k", symbol: "RES", footprint: "R0603" },
        {
          ref: "D1",
          value: "SS34",
          symbol: "DIODE",
          footprint: "SMA",
          customPins: [
            { number: "1", name: "K", x: 20, y: 0 },
            { number: "2", name: "A", x: -20, y: 0 }
          ]
        },
        {
          ref: "Q1",
          value: "AO3401A",
          lcsc: "C15127",
          symbol: "PMOS",
          footprint: "SOT-23",
          customPins: [
            { number: "1", name: "G", x: -20, y: 0 },
            { number: "2", name: "S", x: 20, y: 10 },
            { number: "3", name: "D", x: 20, y: -10 }
          ]
        },
        {
          ref: "U_LDO",
          value: "ME6211",
          symbol: "SOT23-5",
          footprint: "SOT-23-5",
          customPins: [
            { number: "1", name: "VIN", x: -20, y: 10 },
            { number: "2", name: "GND", x: -20, y: -10 },
            { number: "5", name: "VOUT", x: 20, y: 10 }
          ]
        }
      ],
      nets: {
        VBUS: ["J1.A4B9", "J1.B4A9", "U_CHG.4", "U_CHG.8", "D1.2", "Q1.1"],
        VSYS: ["D1.1", "Q1.3", "U_LDO.1"], // 故意把 Q1.D 接 VSYS、Q1.S 接 VBAT 构造体二极管反灌
        VBAT: ["U_CHG.5", "Q1.2"],
        "3V3": ["U_LDO.5", "U_MCU.1"],
        GND: ["J1.A1B12", "R_CC1.2", "R_CC2.2", "U_MCU.2", "U_CHG.1", "U_CHG.3", "R_PROG.2", "U_LDO.2"],
        CC1: ["J1.A5", "R_CC1.1"],
        CC2: ["J1.B5", "R_CC2.1"],
        USB_DP_PORT: ["J1.A6", "J1.B6", "R_DP.1"],
        USB_DM_PORT: ["J1.A7", "J1.B7", "R_DM.1"],
        // 故意反接 D+/D- 到 MCU
        MCU_DM: ["R_DP.2", "U_MCU.3"],
        MCU_DP: ["R_DM.2", "U_MCU.4"],
        PROG: ["U_CHG.2", "R_PROG.1"]
      },
      electrical: {
        usb: {
          noChargeOnPC: true,
          reversible: true,
          voltageV: 5,
          pcLimitMa: 500,
          systemMa: 200
        },
        battery: {
          chargeMa: 1000,
          chargeV: 4.2,
          ccMinV: 3.2,
          maxChargeMa: 1000,
          requireTemp: true
        },
        ldos: [
          {
            ref: "U_LDO",
            source: "ME6211 手册第 5 页",
            vinPin: "1",
            voutPin: "5",
            vinMinV: 3.4,
            vinMaxV: 5.0,
            voutV: 3.3,
            ratedMa: 500,
            dropoutV: 0.25,
            peakMa: 600,
            limitW: 0.5
          }
        ]
      },
      sch: { place: [], wires: [] }
    };

    const validated = validateDesignSpec(rawSpec);
    const result = screenDesignElectrical(validated);
    const errors = result.issues.filter((i) => i.severity === "error");

    assert.ok(errors.some((e) => e.ref === "U_LDO" && e.message.includes("最低输入")), "应拦截 LDO 压差余量不足");
    assert.ok(errors.some((e) => e.ref === "U_LDO" && e.message.includes("额定电流")), "应拦截 LDO 超峰值电流");
    assert.ok(errors.some((e) => e.ref === "U_LDO" && e.message.includes("耗散功耗")), "应拦截 LDO 热耗超限");
    assert.ok(errors.some((e) => e.ref === "U_MCU" && e.message.includes("D+/D- 反接")), "应拦截经 22Ω 串阻的 USB D+/D- 反接");
    assert.ok(errors.some((e) => e.ref === "U_CHG" && e.message.includes("noChargeOnPC")), "应拦截电脑口禁充违例");
    assert.ok(errors.some((e) => e.ref === "U_CHG" && e.message.includes("requireTemp")), "应拦截 TEMP 接地违例");
    assert.ok(errors.some((e) => e.ref === "U_CHG" && e.message.includes("1.5 W")), "应拦截 UMW TP4056 1.8W 超 1.5W 热耗");
    assert.ok(errors.some((e) => e.ref === "U_CHG" && e.message.includes("1200 mA")), "应拦截电脑口 1000+200=1200mA 超 500mA 预算");
    assert.ok(errors.some((e) => e.ref === "Q1" && e.message.includes("倒灌入电池")), "应拦截 PMOS 体二极管反接");
  });
});
