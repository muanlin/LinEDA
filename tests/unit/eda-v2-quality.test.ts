/**
 * LinEDA - V2 工程品质全链路回归测试 (Phase 1–4)
 *
 * 覆盖：
 * - Phase 1：官方两阶段客户端实例化协议（骨架无空壳、Session 1 放真符号/旗标/导线、Session 2 importChanges+定位+走线/过孔+属性微调+清理空壳）与离线 A4 图框/矢量图形/丝印
 * - Phase 2：原理图多脚信号网 Prim MST + 避障正交折线路由与标准电源/地旗标
 * - Phase 3：L006（空壳符号拦截）、D015（无丝印裸焊盘拦截）、D016（EP 散热焊盘过孔告警）、JLCEDA JSON 官方网表解析、客户端 DRC 空行过滤
 * - Phase 4：eda_lib_search 暴露 description、I010 异步 Buck 缺失续流二极管拦截、I004 Vref+expectedVout 分压电压核对
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { mockClientSave } from "../helpers/client-save.ts";
import type {
  DesignSpec,
  EdaLibraryDeviceGeometry,
  EdaLibraryService,
  JlcCliService,
  JlcCliSessionInfo
} from "../../src/eda/contracts/eda.ts";
import {
  ClientDocumentSaveError,
  instantiateDesignInClient,
  stripEmptyShells
} from "../../src/eda/cli/instantiator.ts";
import { autoRoutePcbGeometry } from "../../src/eda/design/auto-route.ts";
import { runPrewriteConnectivityGate } from "../../src/eda/design/connectivity-gate.ts";
import { buildEprj3Project, materializeDesignSpec } from "../../src/eda/design/project-builder.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { createEdaManufactureService } from "../../src/eda/manufacture/service.ts";
import { createEdaVerifyService } from "../../src/eda/verify/service.ts";

function makeSampleAsyncBuckSpec(opts?: {
  readonly includeDiode?: boolean;
  readonly includeThermalVias?: boolean;
  readonly rBotVal?: string;
}): DesignSpec {
  const includeDiode = opts?.includeDiode ?? true;
  const includeThermalVias = opts?.includeThermalVias ?? true;
  const rBotVal = opts?.rBotVal ?? "19.1k";
  return {
    projectName: "AsyncBuckTest",
    board: { widthMm: 30, heightMm: 22, layers: 2 },
    components: [
      {
        ref: "U1",
        value: "LMR14030SDDA",
        device: "LMR14030SDDA",
        lcsc: "C206125",
        symbol: "LMR14030",
        footprint: "HSOP-8-EP",
        customPins: [
          { number: "1", name: "BOOT", x: -40, y: 20, rotation: 180, length: 10 },
          { number: "2", name: "VIN", x: -40, y: 10, rotation: 180, length: 10 },
          { number: "3", name: "EN", x: -40, y: 0, rotation: 180, length: 10 },
          { number: "4", name: "RT", x: -40, y: -10, rotation: 180, length: 10 },
          { number: "5", name: "FB", x: 40, y: -10, rotation: 0, length: 10 },
          { number: "6", name: "SS", x: 40, y: 0, rotation: 0, length: 10 },
          { number: "7", name: "GND", x: 40, y: 10, rotation: 0, length: 10 },
          { number: "8", name: "SW", x: 40, y: 20, rotation: 0, length: 10 },
          { number: "9", name: "EP", x: 0, y: -30, rotation: 270, length: 10 }
        ],
        customPads: [
          { number: "1", x: -110, y: 75, width: 55, height: 24 },
          { number: "2", x: -110, y: 25, width: 55, height: 24 },
          { number: "3", x: -110, y: -25, width: 55, height: 24 },
          { number: "4", x: -110, y: -75, width: 55, height: 24 },
          { number: "5", x: 110, y: -75, width: 55, height: 24 },
          { number: "6", x: 110, y: -25, width: 55, height: 24 },
          { number: "7", x: 110, y: 25, width: 55, height: 24 },
          { number: "8", x: 110, y: 75, width: 55, height: 24 },
          { number: "9", x: 0, y: 0, width: 95, height: 130 }
        ]
      },
      { ref: "C1", value: "10uF", symbol: "CAP", footprint: "C0805", lcsc: "C15850" },
      { ref: "C2", value: "100nF", symbol: "CAP", footprint: "C0603", lcsc: "C14663" },
      { ref: "C3", value: "22uF", symbol: "CAP", footprint: "C0805", lcsc: "C45783" },
      { ref: "C4", value: "10nF", symbol: "CAP", footprint: "C0603", lcsc: "C57112" },
      { ref: "L1", value: "10uH", symbol: "IND", footprint: "R1206", lcsc: "C167220" },
      { ref: "R1", value: "100k", symbol: "RES", footprint: "R0603", lcsc: "C25803" },
      { ref: "R2", value: rBotVal, symbol: "RES", footprint: "R0603", lcsc: "C22839" },
      { ref: "R3", value: "100k", symbol: "RES", footprint: "R0603", lcsc: "C25803" },
      ...(includeDiode
        ? [{ ref: "D1", value: "SS34", symbol: "DIODE", footprint: "SMA", lcsc: "C8678" }]
        : [])
    ],
    nets: {
      VIN: ["U1.2", "U1.3", "C1.1"],
      GND: [
        "U1.7",
        "U1.9",
        "C1.2",
        "C3.2",
        "C4.2",
        "R2.2",
        "R3.2",
        ...(includeDiode ? ["D1.2"] : [])
      ],
      BOOT: ["U1.1", "C2.1"],
      SW: ["U1.8", "C2.2", "L1.1", ...(includeDiode ? ["D1.1"] : [])],
      VOUT5V: ["L1.2", "C3.1", "R1.1"],
      FB: ["U1.5", "R1.2", "R2.1"],
      RT: ["U1.4", "R3.1"],
      SS: ["U1.6", "C4.1"]
    },
    sch: {
      autoWire: true,
      place: [
        { ref: "C1", x: 180, y: 460 },
        { ref: "U1", x: 420, y: 440 },
        { ref: "C2", x: 420, y: 560 },
        ...(includeDiode ? [{ ref: "D1", x: 580, y: 360 }] : []),
        { ref: "L1", x: 660, y: 460 },
        { ref: "C3", x: 820, y: 460 },
        { ref: "R1", x: 760, y: 340 },
        { ref: "R2", x: 880, y: 340 },
        { ref: "R3", x: 240, y: 340 },
        { ref: "C4", x: 560, y: 260 }
      ],
      wires: []
    },
    pcb: {
      autoPlace: true,
      place: [{ ref: "U1", xMil: 550, yMil: 430 }],
      vias: includeThermalVias
        ? [
            { net: "GND", xMil: 530, yMil: 410, holeMil: 12, diameterMil: 24 },
            { net: "GND", xMil: 570, yMil: 450, holeMil: 12, diameterMil: 24 }
          ]
        : []
    },
    intent: [
      {
        kind: "voltage_divider",
        description: "5V 反馈分压比核对",
        refs: ["R1", "R2"],
        params: { vref: 0.8, expectedVout: 5.0, tolerancePercent: 5 }
      },
      {
        kind: "buck_converter",
        description: "12V→5V Buck 主拓扑",
        refs: ["U1", "L1"]
      }
    ]
  };
}

describe("V2 工程品质全链路回归测试 (Phase 1–4)", () => {
  it("Phase 1+2：离线构建生成 A4 图框、真实矢量符号、顶层丝印与真实多脚正交信号连线，并通过 L006/D015/D016/I004/I010", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-v2-offline-"));
    try {
      const spec = makeSampleAsyncBuckSpec({ includeDiode: true, includeThermalVias: true });
      const materialized = materializeDesignSpec(spec);

      // Phase 2 验证：SW 信号网（4 引脚）应由真正相连的正交折线连接，且无断路/短路
      const swWires = materialized.sch.wires.filter((w) => w.net === "SW");
      assert.ok(swWires.length >= 2, `期望 SW 网络生成多条实际连线，实际 ${swWires.length}`);
      const plan = runPrewriteConnectivityGate(materialized);
      assert.equal(plan.ok, true, `预检失败: ${JSON.stringify(plan.errors)}`);

      const buildRes = await buildEprj3Project(workDir, spec, {
        projectDir: "AsyncBuck",
        mode: "offline"
      });
      assert.equal(buildRes.ok, true);
      assert.equal(buildRes.written, true);
      assert.equal(buildRes.instantiationMode, "offline");

      // 检查 .ecfg / .evar 与 A4 图框存在
      const ecfg = await readFile(join(workDir, "AsyncBuck", "sch", "Schematic1", "Schematic1.ecfg"), "utf-8");
      assert.ok(ecfg.includes('"docType":"SCH"'));
      const sheetRaw = await readFile(join(workDir, "AsyncBuck", "sch", "Schematic1", "P1.esch2"), "utf-8");
      assert.ok(sheetRaw.includes("Drawing-Symbol_A4"), "应包含标准 A4 图框");

      // 全量五级离线校验（含 L006 / D015 / D016 / I004 / I010）零 Error、零 D016 Warning
      const verify = createEdaVerifyService(workDir);
      const report = await verify.verifyProject("AsyncBuck", { designSpec: spec });
      const codes = report.findings.map((f) => `${f.code}(${f.severity})`);
      assert.equal(report.errorCount, 0, `期望 0 Error，实际: ${codes.join(", ")}`);
      assert.ok(!report.findings.some((f) => f.code === "L006"), "不应触发 L006");
      assert.ok(!report.findings.some((f) => f.code === "D015"), "不应触发 D015");
      assert.ok(!report.findings.some((f) => f.code === "D016"), "不应触发 D016");
      assert.ok(!report.findings.some((f) => f.code === "I010"), "不应触发 I010");
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("Phase 3：L006 拦截空壳符号、D015 拦截裸焊盘无丝印封装、D016 告警缺失 EP 散热过孔", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-v2-gates-"));
    try {
      const spec = makeSampleAsyncBuckSpec({ includeDiode: true, includeThermalVias: false });
      const buildRes = await buildEprj3Project(workDir, spec, {
        projectDir: "GateTest",
        mode: "offline"
      });
      assert.equal(buildRes.ok, true);

      const verify = createEdaVerifyService(workDir);
      // 1. 缺失 EP 散热过孔应触发 D016
      const r1 = await verify.verifyProject("GateTest", { designSpec: spec });
      assert.ok(
        r1.findings.some((f) => f.code === "D016"),
        `期望触发 D016，实际: ${r1.findings.map((f) => f.code).join(", ")}`
      );

      // 2. 人工剥离原理图符号图形与 PCB 丝印图元后，必须分别触发 L006 与 D015 error
      const schPath = join(workDir, "GateTest", "sch", "Schematic1", "P1.esch2");
      const schLines = (await readFile(schPath, "utf-8"))
        .split("\n")
        .filter((l) => !l.includes('"id":"gfx_'));
      await writeFile(schPath, schLines.join("\n"), "utf-8");

      const pcbPath = join(workDir, "GateTest", "pcb", "PCB1.epcb2");
      const pcbLines = (await readFile(pcbPath, "utf-8"))
        .split("\n")
        .filter((l) => !l.includes('"id":"fp_silk_'));
      await writeFile(pcbPath, pcbLines.join("\n"), "utf-8");

      const r2 = await verify.verifyProject("GateTest", { designSpec: spec });
      assert.ok(r2.findings.some((f) => f.code === "L006" && f.severity === "error"), "必须拦截 L006 空壳符号");
      assert.ok(r2.findings.some((f) => f.code === "D015" && f.severity === "error"), "必须拦截 D015 无丝印封装");
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("Phase 4：I010 自动拦截 LMR14030 缺失异步续流二极管，I004 拦截 Vref/expectedVout 分压电压偏差", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-v2-intent-"));
    try {
      const badSpec = makeSampleAsyncBuckSpec({
        includeDiode: false,
        includeThermalVias: true,
        rBotVal: "100k" // 0.8 * (1 + 100k/100k) = 1.6V != 5.0V
      });
      await buildEprj3Project(workDir, badSpec, { projectDir: "BadBuck", mode: "offline" });

      const verify = createEdaVerifyService(workDir);
      const report = await verify.verifyProject("BadBuck", { designSpec: badSpec });
      assert.ok(
        report.findings.some((f) => f.code === "I010" && f.severity === "error"),
        `期望触发 I010，实际: ${report.findings.map((f) => f.code).join(", ")}`
      );
      assert.ok(
        report.findings.some((f) => f.code === "I004" && f.severity === "error"),
        `期望触发 I004，实际: ${report.findings.map((f) => f.code).join(", ")}`
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("Phase 3：exportClientNetlist 正确解析 JLCEDA 官方 JSON 网表，runClientSchDrc 过滤空行并保留真实违例", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-v2-mfg-"));
    try {
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          minRequiredVersion: "4.1.0",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({
          sessionId: "s1",
          headless: true,
          openedAt: Date.now()
        }),
        attachOrOpenVisibleSession: async () => ({
          sessionId: "s1",
          headless: false,
          openedAt: Date.now()
        }),
        invokeSession: async (_sid, code) => {
          if (code.includes("getNetlistFile")) {
            return {
              ok: true,
              value: {
                raw: JSON.stringify({
                  components: {
                    uid1: {
                      props: {
                        Designator: "R1",
                        Name: "10k",
                        DeviceName: "0603WAF1002T5E",
                        FootprintName: "R0603"
                      },
                      pinInfoMap: {
                        "1": { net: "VIN" },
                        "2": { net: "FB" }
                      }
                    },
                    uid2: {
                      props: {
                        Designator: "R2",
                        Name: "19.1k",
                        DeviceName: "0603WAF1912T5E",
                        FootprintName: "R0603"
                      },
                      pinInfoMap: {
                        "1": { net: "FB" },
                        "2": { net: "GND" }
                      }
                    }
                  }
                })
              }
            };
          }
          return {
            ok: true,
            value: {
              passed: false,
              violations: [
                {
                  type: "error",
                  rule: "NET_FLOATING",
                  net: "FB",
                  designator: "R1",
                  primitives: [{ name: "R1.2", designator: "R1", sheet: "P1", primitiveId: "p1" }]
                }
              ]
            }
          };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_dir, fn) =>
          fn({ sessionId: "s1", headless: true, openedAt: Date.now() } satisfies JlcCliSessionInfo),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const engine = createEprj3EngineService(workDir);
      const mfg = createEdaManufactureService(workDir, mockCli, engine);

      const nl = await mfg.exportClientNetlist("dummy");
      assert.equal(nl.ok, true);
      assert.equal(nl.parts.length, 2);
      assert.deepEqual(nl.nets["FB"], ["R1.2", "R2.1"]);
      assert.deepEqual(nl.nets["VIN"], ["R1.1"]);

      const drc = await mfg.runClientSchDrc("dummy");
      assert.equal(drc.ok, false);
      assert.equal(drc.errorCount, 1);
      assert.equal(drc.violations[0]?.rule, "NET_FLOATING");
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("Phase 1：官方两阶段客户端实例化协议与 stripEmptyShells 清理验证", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-v2-client-"));
    try {
      const invokedStages: string[] = [];
      let sessionOpens = 0;
      let savePcbFails = false;
      let saveScript = "";
      let verifyScript = "";
      let staging = "", skipSave = "";

      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          minRequiredVersion: "4.1.0",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async projectDir => {
          staging = projectDir ?? "";
          return { sessionId: `s${++sessionOpens}`, headless: true, openedAt: Date.now() };
        },
        attachOrOpenVisibleSession: async () => ({
          sessionId: "v1",
          headless: false,
          openedAt: Date.now()
        }),
        invokeSession: async (_sid, code, options) => {
          if (code.includes("sch_SourcePrimitiveComponent.add(")) {
            invokedStages.push("PLACE_SYMBOLS");
            return { ok: true, value: { symbols: [{ ref: "R1", ok: true }, { ref: "R2", ok: true }] } };
          }
          if (code.includes("addNetFlag")) {
            invokedStages.push("ADD_FLAGS");
            return { ok: true, value: { flags: [{ net: "VIN", ok: true }] } };
          }
          if (code.includes("sch_SourcePrimitiveWire.add")) {
            invokedStages.push("DRAW_WIRES");
            return { ok: true, value: { wires: [{ net: "MID", ok: true }] } };
          }
          if (code.includes("documentsSaved")) {
            saveScript = code;
            invokedStages.push(options?.args?.["pcb"] ? "SAVE_PCB" : "SAVE_SCH");
            if (savePcbFails && options?.args?.["pcb"] === true) {
              return { ok: false, error: { code: "SAVE_FAILED", message: "模拟 PCB 保存返回 false" } };
            }
            const pcb = options?.args?.["pcb"] === true;
            if (skipSave !== (pcb ? "pcb" : "sch")) await mockClientSave(workDir, staging, spec, pcb);
            return { ok: true, value: { documentsSaved: 1 } };
          }
          if (code.includes("unstandardized")) {
            verifyScript = code;
            return { ok: true, value: { saved: true, unstandardized: [], drcErrors: [] } };
          }
          if (code.includes("pcb_Document.importChanges")) {
            invokedStages.push("IMPORT_PCB");
            return { ok: true, value: { imported: true, schematicParts: 2, created: 2, missing: [] } };
          }
          if (code.includes("pcb_PrimitiveComponent.modify")) {
            invokedStages.push("MOVE_FOOTPRINTS");
            return { ok: true, value: { moved: 2, failed: [] } };
          }
          if (code.includes("pcb_PrimitiveLine.create")) {
            invokedStages.push("ADD_PCB_GEOM");
            return { ok: true, value: { tracks: 1, vias: 1, errors: [] } };
          }
          if (code.includes("updateAttribute")) {
            invokedStages.push("UPDATE_ATTRS");
            return { ok: true, value: { updated: 4, failed: [] } };
          }
          return { ok: true, value: {} };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_dir, fn) =>
          fn({ sessionId: `s${++sessionOpens}`, headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const mockGeom: EdaLibraryDeviceGeometry = {
        device: {
          uuid: "dev-res",
          libraryUuid: "sys-lib",
          name: "0603WAF1002T5E",
          supplierId: "C25803"
        },
        pins: [
          { number: "1", name: "1", x: -20, y: 0, rotation: 180, length: 10 },
          { number: "2", name: "2", x: 20, y: 0, rotation: 0, length: 10 }
        ],
        pads: [
          { number: "1", x: -30, y: 0, width: 32, height: 36 },
          { number: "2", x: 30, y: 0, width: 32, height: 36 }
        ],
        fromCache: true
      };

      const mockLib: EdaLibraryService = {
        searchDevices: async () => [mockGeom.device],
        resolveDeviceGeometry: async () => mockGeom,
        resolveDeviceGeometries: async (items) =>
          items.map((q) => ({ ok: true, query: q, geometry: mockGeom })),
        getCachedGeometry: () => mockGeom,
        clearCache: () => {}
      };

      const spec = materializeDesignSpec({
        projectName: "TwoPhaseMock",
        board: { widthMm: 20, heightMm: 15, layers: 2 },
        components: [
          { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603", lcsc: "C25803" },
          { ref: "R2", value: "10k", symbol: "RES", footprint: "R0603", lcsc: "C25803" }
        ],
        nets: {
          VIN: ["R1.1"],
          MID: ["R1.2", "R2.1"],
          GND: ["R2.2"]
        },
        sch: {
          autoWire: true,
          place: [
            { ref: "R1", x: 200, y: 300 },
            { ref: "R2", x: 320, y: 300 }
          ],
          wires: []
        },
        pcb: {
          autoPlace: true,
          place: [],
          tracks: [{ net: "MID", layer: "top", widthMil: 10, points: [[200, 200], [300, 200]] }],
          vias: [{ net: "GND", xMil: 350, yMil: 200, holeMil: 12, diameterMil: 24 }]
        }
      });

      const protectedBuild = await buildEprj3Project(workDir, spec, { projectDir: "protected" });
      assert.ok(protectedBuild.manifestPath);
      const protectedPcb = join(workDir, "protected", "pcb", "PCB1.epcb2");
      const originalPcb = await readFile(protectedPcb);
      const originalManifest = await readFile(protectedBuild.manifestPath);
      const engine = createEprj3EngineService(workDir, { getCli: () => mockCli, getLibrary: () => mockLib });
      const disconnected = createEprj3EngineService(workDir, {
        getCli: () => ({
          ...mockCli,
          doctor: async () => ({ ...(await mockCli.doctor()), connected: false, message: "模拟断连" })
        }),
        getLibrary: () => mockLib
      });
      await assert.rejects(
        () => disconnected.buildDesign(spec, { projectDir: "disconnected", mode: "auto" }),
        /CLI 不可用，工程未生成：模拟断连/
      );
      await assert.rejects(() => stat(join(workDir, "disconnected")), { code: "ENOENT" });
      await assert.rejects(() => engine.buildDesign(spec, { projectDir: "protected", mode: "auto" }), /目标工程已存在/);
      assert.equal(sessionOpens, 0, "保护已有工程时不应打开客户端实例化会话");
      assert.deepEqual(await readFile(protectedPcb), originalPcb);
      await assert.rejects(() => instantiateDesignInClient({
        cli: { ...mockCli, async openHeadlessSession() { throw new Error("模拟客户端启动失败"); } },
        library: mockLib, workspaceRoot: workDir, spec,
        options: { projectDir: "protected", overwrite: true }
      }), /模拟客户端启动失败/);
      assert.deepEqual(await readFile(protectedBuild.manifestPath), originalManifest);
      assert.deepEqual(await readFile(protectedPcb), originalPcb);

      const res = await instantiateDesignInClient({
        cli: mockCli,
        library: mockLib,
        workspaceRoot: workDir,
        spec,
        options: { projectDir: "TwoPhaseMock", overwrite: true }
      });
      assert.equal(res.ok, true);
      assert.equal(sessionOpens, 2, "必须使用两次独立无头会话（Session 1 放符号保存，Session 2 重载导入 PCB）");
      assert.deepEqual(invokedStages, [
        "PLACE_SYMBOLS",
        "ADD_FLAGS",
        "DRAW_WIRES",
        "UPDATE_ATTRS",
        "SAVE_SCH",
        "IMPORT_PCB",
        "MOVE_FOOTPRINTS",
        "ADD_PCB_GEOM",
        "SAVE_PCB"
      ]);

      // 执行捕获的真实 CLI 脚本，计时器仅推进异步步骤。
      const saves: string[] = [];
      let opened = "", opens = 0, persist = true;
      const pages = [{ uuid: "s1", name: "P1" }, { uuid: "s2", name: "P2" }];
      const eda = {
        dmt_Project: { waitForReady: async () => {}, getCurrentProjectInfo: async () => ({ uuid: "project" }) },
        dmt_Schematic: { getAllSchematicPagesInfo: async () => pages },
        dmt_Pcb: { getAllPcbsInfo: async () => [{ uuid: "board" }] },
        dmt_EditorControl: {
          openDocument: async (uuid: string) => { opened = uuid; opens++; return "tab-" + uuid; },
          waitForDocumentReady: async () => true
        },
        dmt_SelectControl: { getCurrentDocumentInfo: async () => ({
          documentType: opens === 1 || opened === "board" ? 3 : 1, uuid: opens === 1 ? "board" : opened
        }) },
        sch_Document: {
          waitForAllDocsConsistent: async () => ({ ok: true }),
          save: async () => { saves.push(opened); return saves.length !== 1; }
        },
        pcb_Document: { save: async () => { saves.push(opened); return true; } },
        sch_SourceDocument: { waitForPersistReady: async ({ projectId }: { projectId: string }) => {
          assert.equal(projectId, "project");
          return { ok: persist, error: { code: "WRITE_TIMEOUT" } };
        } },
        sch_PrimitiveComponent: { getAll: async () => [] },
        sch_Drc: { check: async () => { throw new Error("DRC 断连"); } }
      };
      const run = async (code: string, pcb = false): Promise<unknown> =>
        runInNewContext(`(async () => {\n${code}\n})()`, {
          eda, __CLI__: { args: { pcb, expected: pcb ? 1 : 2 } }, setTimeout: (fn: () => void) => fn()
        });
      assert.equal(JSON.stringify(await run(saveScript)), '{"documentsSaved":2}');
      assert.equal(opens, 4);
      assert.deepEqual(saves, ["s1", "s1", "s2"]);
      await run(saveScript, true);
      assert.equal(saves.at(-1), "board");
      await assert.rejects(run(verifyScript), /DRC 断连/);
      persist = false;
      await assert.rejects(run(saveScript), /WRITE_TIMEOUT/);
      saves.length = 0;
      eda.sch_Document.save = async () => { saves.push(opened); return false; };
      await assert.rejects(run(saveScript), /保存返回 false：P1.*tab-s1.*documentType.*uuid.*s1/);
      assert.equal(saves.length, 3);
      eda.sch_Document.waitForAllDocsConsistent = async () => ({ ok: false });
      await assert.rejects(run(saveScript), /画布一致性未确认/);
      eda.dmt_SelectControl.getCurrentDocumentInfo = async () => ({ uuid: "s2", documentType: 1 });
      await assert.rejects(run(saveScript), /目标文档未激活.*s2/);
      assert.equal(saves.length, 3, "一致性未确认或同类型页面 UUID 不匹配时不得保存");

      for (skipSave of ["sch", "pcb"]) {
        await assert.rejects(() => engine.buildDesign(spec, { projectDir: "protected", mode: "client", overwrite: true }),
          skipSave === "sch" ? /原理图保存后磁盘回读.*R1/ : /PCB 保存后磁盘回读.*R1/);
      }
      skipSave = "";
      savePcbFails = true;
      for (const projectDir of ["protected", "new-project"]) {
        await assert.rejects(
          () => engine.buildDesign(spec, { projectDir, mode: "auto", overwrite: true }),
          (err: unknown) => err instanceof ClientDocumentSaveError && /PCB 客户端最终保存失败：模拟 PCB 保存返回 false/.test(err.message)
        );
      }
      assert.deepEqual(await readFile(protectedBuild.manifestPath), originalManifest);
      assert.deepEqual(await readFile(protectedPcb), originalPcb);
      await assert.rejects(() => stat(join(workDir, "new-project")), { code: "ENOENT" });

      // 验证 stripEmptyShells 清理空壳记录
      const pcbPath = join(workDir, "TwoPhaseMock", "pcb", "PCB1.epcb2");
      const orig = await readFile(pcbPath, "utf-8");
      await writeFile(
        pcbPath,
        `${orig}\n{"type":"COMPONENT","ticket":99,"id":"c1"}||{}|\n{"type":"PAD_NET","ticket":100,"id":"p1"}|||\n`,
        "utf-8"
      );
      const removed = await stripEmptyShells(join(workDir, "TwoPhaseMock"));
      assert.equal(removed, 2);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("内置双层正交 PCB 自动布线器：100% 连通全部网络、自动生成 EP 散热过孔且通过 checkRouted=true 零 DRC 错误", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-v2-autoroute-"));
    try {
      const spec = makeSampleAsyncBuckSpec({ includeDiode: true, includeThermalVias: false });
      await buildEprj3Project(workDir, spec, { projectDir: "AutoRouteBuck", mode: "offline" });

      const engine = createEprj3EngineService(workDir);
      const geom = await engine.queryGeometry("AutoRouteBuck");
      const pcb = geom.pcbs[0]!;
      const routed = autoRoutePcbGeometry(pcb);
      assert.equal(
        routed.ok,
        true,
        `期望全部网络布通，未布通: ${routed.unroutedNets.join(", ")}`
      );
      assert.ok(routed.tracks.length > 0, "应生成正交铜线");
      assert.ok(routed.thermalViasAdded >= 1, "应自动为 U1 EP 焊盘补充 GND 散热过孔");

      // 将布线结果通过增量 Patch 写回工程并运行 checkRouted=true 离线 DRC 核验
      await engine.patchProject("AutoRouteBuck", [
        ...routed.tracks.map((t) => ({
          op: "add_pcb_track" as const,
          net: t.net,
          layerId: t.layerId,
          widthMil: t.widthMil,
          startXMil: t.startX,
          startYMil: t.startY,
          endXMil: t.endX,
          endYMil: t.endY
        })),
        ...routed.vias.map((v) => ({
          op: "add_pcb_via" as const,
          net: v.net,
          xMil: v.xMil,
          yMil: v.yMil,
          holeMil: v.holeMil,
          diameterMil: v.diameterMil
        }))
      ]);

      const verify = createEdaVerifyService(workDir);
      const report = await verify.verifyProject("AutoRouteBuck", {
        designSpec: spec,
        drcRules: { checkRouted: true }
      });
      const details = report.findings.map((f) => `[${f.code}:${f.severity}] ${f.message}`);
      assert.equal(report.errorCount, 0, `期望 0 Error，实际:\n${details.join("\n")}`);
      assert.equal(report.warningCount, 0, `期望 0 Warning，实际:\n${details.join("\n")}`);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
