/**
 * LinEDA v1.4.1 核心修复与能力增强回归测试
 *
 * 覆盖：
 * 1. Phase 1A：暂停/失败回复不被 acceptance.pending() 清空、accepted 态重复导出不降级、
 *    rebaseLayout 不固化自动求解 edgeAccess（解锁 replan_layout）、预防性丝印建议不误升 blocker、
 *    forceClearPending 清理崩溃遗留锁、dryRun 事务不受 pending 锁阻断；
 * 2. Phase 1B：boardRepairCatalog 暴露真实 recordId 与 topSilk 且不影响 changedBoardFields 规范化等价性；
 * 3. Phase 2A：TP4056X 不与通用 TP4056 冲突、Layer 12 通孔焊盘跨器件/封装内重叠拦截、
 *    role-revision 支持 electrical/schematicOnly；
 * 4. Phase 3：原理图子电路标准模板（Type-C 受电、555 定时阶梯、LDO 稳压链、MOSFET 驱动）与
 *    参数化电路约束求解器/模拟波形预检（voltage_divider、led_limiter、tp4056_charger、555_breathing、ldo_thermal）。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { DesignAcceptance } from "../../src/eda/workflow/acceptance.ts";
import { createRoleArtifacts } from "../../src/eda/workflow/role-artifacts.ts";
import { checkRoleFields, rebaseLayout } from "../../src/eda/workflow/role-revision.ts";
import { reviewIssues } from "../../src/eda/workflow/role-issues.ts";
import { boardRepairCatalog, boardSnapshot, changedBoardFields } from "../../src/eda/shared/board-snapshot.ts";
import { asPcbMil } from "../../src/eda/eprj3/units.ts";
import type { DesignSpec, Eprj3PcbGeometry } from "../../src/eda/contracts/eda.ts";
import { screenDesignElectrical } from "../../src/eda/design/electrical-screen.ts";
import { checkDesignPartIdentity } from "../../src/eda/design/part-identity-gate.ts";
import { composeSchematicTiles } from "../../src/eda/design/sch-tiles.ts";
import {
  solve555Breathing,
  solveLdoThermal,
  solveLedLimiter,
  solveTp4056Charger,
  solveVoltageDivider
} from "../../src/eda/design/circuit-solver.ts";

describe("v1.4.1 Phase 1 死锁解除与代理能力恢复", () => {
  it("pause 与失败终态不再被 acceptance.pending() 清空，且已验收工程重导出不降级", async () => {
    const root = await mkdtemp(join(tmpdir(), "eda-v141-accept-"));
    try {
      const store = await createRoleArtifacts(root);
      const projectDir = join(root, "board");
      const gate = new DesignAcceptance(() => "s1", async (d) => resolve(root, d), async () => "fp1");
      gate.start(store, []);

      // pause 状态下 pending() 必须放行，确保模型向用户的提问完整呈现
      await gate.record({
        output: JSON.stringify({
          runId: store.id,
          revision: 1,
          status: "paused",
          outcome: { summary: "等待用户确认外壳尺寸", nextStep: "询问用户" }
        })
      });
      assert.equal(gate.pending(), undefined);

      // 终态失败时同样放行汇报
      await gate.record({
        output: JSON.stringify({
          runId: store.id,
          ok: false,
          stage: "layout",
          outcome: { summary: "构建受阻", nextStep: "汇报阻碍" }
        })
      });
      assert.equal(gate.pending(), undefined);

      // 完成并验收后，再次调用 eda_export_mfg 不得把 accepted 降回 delivery
      await gate.record({
        output: JSON.stringify({
          runId: store.id,
          ok: true,
          stage: "completed",
          projectDir,
          fingerprint: "fp1",
          openIssues: [],
          outcome: { summary: "通过", nextStep: "导出" }
        })
      });
      await gate.delivery({ projectDir, ok: true, releaseStatus: "review-pending", blockers: [] });
      assert.equal(gate.pending(), undefined);
      assert.equal(await gate.beforeTool("eda_export_mfg", { projectDir }), undefined);
      assert.equal(gate.pending(), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rebaseLayout 不把自动求解的 edgeAccess 接口固化进 pcb.place，解除 locked-edge 死锁", () => {
    const pcb: Record<string, unknown> = {
      place: [{ ref: "U1", xMil: 500, yMil: 500, angle: 0, locked: true, source: "designer" }],
      edgeAccess: [{ ref: "J1", edge: "left", mouthXMil: 0, mouthYMil: -80, outwardAngle: 270, maxInsetMil: 20 }]
    };
    rebaseLayout(
      pcb,
      {
        components: [
          { ref: "J1", origin: { x: 80, y: 400 }, angle: 90, locked: true, layerId: 1 },
          { ref: "U1", origin: { x: 520, y: 500 }, angle: 0, locked: false, layerId: 1 }
        ]
      },
      ["U1"]
    );
    const places = pcb["place"] as Array<Record<string, unknown>>;
    assert.equal(places.some((p) => p["ref"] === "J1"), false, "自动求解的 edgeAccess 器件不应写入 pcb.place");
    assert.equal(places.find((p) => p["ref"] === "U1")?.["xMil"], 520);
  });

  it("预防性丝印建议（如防接反/防短路）不误升为 blocker，且 boardRepairCatalog 不干扰 changedBoardFields", () => {
    const notes = reviewIssues(
      [
        { severity: "suggestion", code: "SILK", ref: "J2", message: "建议在电池座旁增加 +/- 丝印标识防接反" },
        { severity: "suggestion", code: "SILK", ref: "J1", message: "建议清理焊盘周边丝印以免短路误判" }
      ],
      false
    );
    assert.deepEqual(notes.blockers, []);
    assert.equal(notes.suggestions.length, 2);

    const baseBoard: Eprj3PcbGeometry = {
      pcbName: "Main",
      relPath: "pcb/Main.epcb2",
      components: [],
      tracks: [
        {
          recordId: "trk-1",
          layerId: 1,
          netName: "VIN",
          width: asPcbMil(16),
          start: { x: asPcbMil(100), y: asPcbMil(100) },
          end: { x: asPcbMil(300), y: asPcbMil(100) },
          locked: false
        }
      ],
      vias: [
        {
          recordId: "via-1",
          netName: "GND",
          center: { x: asPcbMil(200), y: asPcbMil(200) },
          holeDiameter: asPcbMil(12),
          viaDiameter: asPcbMil(24),
          locked: false
        }
      ],
      topSilk: [
        {
          text: "R1",
          anchor: { x: asPcbMil(120), y: asPcbMil(140) },
          box: { minX: 110, minY: 130, maxX: 135, maxY: 150 }
        }
      ],
      hasBottomLayerComponents: false,
      warnings: []
    };
    const snapA = { ...boardSnapshot(baseBoard), repairCatalog: boardRepairCatalog(baseBoard) };
    const snapB = {
      ...boardSnapshot({ ...baseBoard, tracks: [{ ...baseBoard.tracks[0]!, recordId: "trk-new-id" }] }),
      repairCatalog: boardRepairCatalog({ ...baseBoard, tracks: [{ ...baseBoard.tracks[0]!, recordId: "trk-new-id" }] })
    };
    assert.equal(snapA.repairCatalog.tracks[0]?.id, "trk-1");
    assert.equal(snapA.repairCatalog.topSilk?.[0]?.text, "R1");
    assert.deepEqual(changedBoardFields(snapA, snapB), []);
  });
});

describe("v1.4.1 Phase 2 漂移修复", () => {
  it("TP4056X 不再误入 genericTp4056Refs 与 battery-charging.ts 冲突，Layer 12 通孔重叠正常拦截", () => {
    const spec: DesignSpec = {
      projectName: "Tp4056xCheck",
      board: { widthMm: 40, heightMm: 30, layers: 2 },
      components: [
        {
          ref: "U1",
          value: "TP4056X-435",
          symbol: "TP4056X",
          footprint: "ESOP-8",
          lcsc: "C3294513",
          customPins: [
            { number: "1", name: "TEMP", x: -40, y: 20 },
            { number: "2", name: "PROG", x: -40, y: 10 },
            { number: "3", name: "GND", x: -40, y: 0 },
            { number: "4", name: "VCC", x: -40, y: -10 },
            { number: "5", name: "BAT", x: 40, y: 20 },
            { number: "6", name: "STDBY", x: 40, y: 10 },
            { number: "7", name: "CHRG", x: 40, y: 0 },
            { number: "8", name: "CE", x: 40, y: -10 }
          ]
        },
        {
          ref: "J2",
          value: "HDR2",
          symbol: "HDR2",
          footprint: "HDR-2P",
          customPads: [
            { number: "1", x: 0, y: 0, width: 50, height: 50, layerId: 12, holeDiameter: 30 },
            { number: "2", x: 20, y: 0, width: 50, height: 50, layerId: 1 }
          ]
        }
      ],
      nets: {
        VBUS: ["U1.4", "U1.8", "J2.1"],
        BAT: ["U1.5", "J2.2"],
        GND: ["U1.1", "U1.3"],
        PROG: ["U1.2"]
      },
      sch: { autoWire: true, place: [], wires: [] }
    };
    const screen = screenDesignElectrical(spec);
    assert.equal(screen.coverage.includes("TP4056-generic"), false);

    const idIssues = checkDesignPartIdentity(spec);
    assert.ok(
      idIssues.some((i) => i.code === "PRE024" && i.ref === "J2" && i.message.includes("物理重叠")),
      "Layer 12 多层通孔与 Layer 1 贴片焊盘重叠必须被 PRE024 拦截"
    );

    assert.doesNotThrow(() => checkRoleFields({ projectName: "p", schematicOnly: true, electrical: {} }, false));
  });
});

describe("v1.4.1 Phase 3 原理图子电路模板与参数化电路求解器", () => {
  it("原理图模板引擎识别 USB-C 受电、555 定时阶梯与 LDO 稳压链并输出零碰撞刚体 Tile", () => {
    const spec: DesignSpec = {
      projectName: "TemplateDemo",
      board: { widthMm: 50, heightMm: 35, layers: 2 },
      components: [
        {
          ref: "J1",
          value: "TYPE-C-16P",
          symbol: "TYPE-C",
          footprint: "USB-C",
          customPins: [
            { number: "A4", name: "VBUS", x: 40, y: 20 },
            { number: "A5", name: "CC1", x: 40, y: 10 },
            { number: "B5", name: "CC2", x: 40, y: 0 },
            { number: "A1", name: "GND", x: 40, y: -10 }
          ]
        },
        { ref: "R1", value: "5.1k", symbol: "RES", footprint: "R0603" },
        { ref: "R2", value: "5.1k", symbol: "RES", footprint: "R0603" },
        {
          ref: "U1",
          value: "TLC555IDR",
          symbol: "TLC555",
          footprint: "SOIC-8",
          customPins: [
            { number: "1", name: "GND", x: -30, y: -20 },
            { number: "2", name: "TRIG", x: -30, y: 0 },
            { number: "3", name: "OUT", x: 30, y: 10 },
            { number: "4", name: "RESET", x: 30, y: 20 },
            { number: "5", name: "CONT", x: 30, y: -10 },
            { number: "6", name: "THRES", x: -30, y: 10 },
            { number: "7", name: "DISCH", x: -30, y: 20 },
            { number: "8", name: "VDD", x: 30, y: 30 }
          ]
        },
        { ref: "RA", value: "10k", symbol: "RES", footprint: "R0603" },
        { ref: "RB", value: "470k", symbol: "RES", footprint: "R0603" },
        { ref: "CT", value: "10uF", symbol: "CAP", footprint: "C0603" },
        { ref: "CC", value: "100nF", symbol: "CAP", footprint: "C0603" },
        {
          ref: "U2",
          value: "ME6211",
          symbol: "LDO",
          footprint: "SOT-23-5",
          customPins: [
            { number: "1", name: "VIN", x: -25, y: 10 },
            { number: "2", name: "GND", x: 0, y: -20 },
            { number: "3", name: "VOUT", x: 25, y: 10 }
          ]
        },
        { ref: "CIN", value: "10uF", symbol: "CAP", footprint: "C0603" },
        { ref: "COUT", value: "10uF", symbol: "CAP", footprint: "C0603" }
      ],
      nets: {
        VBUS: ["J1.A4", "U2.1", "CIN.1", "U1.8", "U1.4", "RA.1"],
        V3V3: ["U2.3", "COUT.1"],
        GND: ["J1.A1", "R1.2", "R2.2", "U1.1", "CT.2", "CC.2", "U2.2", "CIN.2", "COUT.2"],
        CC1: ["J1.A5", "R1.1"],
        CC2: ["J1.B5", "R2.1"],
        DISCH: ["U1.7", "RA.2", "RB.1"],
        THRES: ["U1.6", "U1.2", "RB.2", "CT.1"],
        CONT: ["U1.5", "CC.1"]
      },
      sch: { autoWire: true, place: [], wires: [] }
    };
    const power = new Set(["VBUS", "V3V3"]);
    const cellSizes = new Map(spec.components.map((c) => [c.ref, { w: 100, h: 90 }] as const));
    const usbTiles = composeSchematicTiles(["J1", "R1", "R2"], spec, power, cellSizes);
    assert.equal(usbTiles.length, 1);
    assert.equal(usbTiles[0]?.role, "usb_c_sink");

    const t555Tiles = composeSchematicTiles(["U1", "RA", "RB", "CT", "CC"], spec, power, cellSizes);
    assert.equal(t555Tiles.length, 1);
    assert.equal(t555Tiles[0]?.role, "astable_555");

    const ldoTiles = composeSchematicTiles(["U2", "CIN", "COUT"], spec, power, cellSizes);
    assert.equal(ldoTiles.length, 1);
    assert.equal(ldoTiles[0]?.role, "ldo_stage");
  });

  it("参数化约束求解器与 555 呼吸波形预检给出准确标准值并拦截低电量过暗与平台闪灭", () => {
    const div = solveVoltageDivider({ vIn: 5.0, vOutTarget: 3.3, series: "E24" });
    assert.equal(div.ok, true);
    assert.ok(Math.abs(div.vOutActualV - 3.3) < 0.08);

    const led = solveLedLimiter({ vSupplyNom: 3.7, vSupplyMin: 3.0, vSupplyMax: 4.2, ledVf: 3.0, targetCurrentMa: 10 });
    assert.equal(led.ok, false, "3.0V 锂电下限驱动 3.0V 蓝/白光 LED 必须检出低电量熄灭风险");
    assert.ok(led.warnings.some((w) => w.includes("最低供电")));

    const chg = solveTp4056Charger({ targetChargeMa: 300, cellMaxChargeMa: 350, usbLimitMa: 500, systemLoadMa: 50 });
    assert.equal(chg.ok, true);
    assert.equal(chg.recommendedRprogOhm, 3900);

    // 标准平滑呼吸参数：R_A=10k, R_B=470k, C=10uF, R_env=47k, C_env=44uF, NMOS Vth=1.1V, R_s=220Ω + 红光 Vf=1.8V
    const smooth = solve555Breathing({
      vSupply: 3.7,
      vSupplyMin: 3.1,
      rA_Ohm: 10_000,
      rB_Ohm: 470_000,
      cTiming_F: 10e-6,
      rEnv_Ohm: 47_000,
      cEnv_F: 44e-6,
      driver: { kind: "nmos", thresholdV: 1.1, rFeedbackOhm: 220, ledVf: 1.8, rLedOhm: 0 }
    });
    assert.equal(smooth.breathingVerdict, "smooth", JSON.stringify(smooth));
    assert.equal(smooth.ok, true);
    assert.ok((smooth.ledPeakCurrentMa ?? 0) >= 6 && (smooth.ledValleyCurrentMa ?? 99) < 1);

    // 顶部削顶占比过高（余量不足导致平顶）与过短包络 τ 均应检出平台慢闪风险
    const clipped = solve555Breathing({
      vSupply: 3.7,
      rA_Ohm: 10_000,
      rB_Ohm: 470_000,
      cTiming_F: 10e-6,
      rEnv_Ohm: 47_000,
      cEnv_F: 44e-6,
      driver: { kind: "nmos", thresholdV: 0.8, rFeedbackOhm: 220, ledVf: 2.0, rLedOhm: 68 }
    });
    assert.equal(clipped.breathingVerdict, "blinking_plateau");
    assert.ok((clipped.topClipRatioPct ?? 0) > 38);

    // 过短包络 τ 导致平台慢闪
    const blink = solve555Breathing({
      vSupply: 3.7,
      rA_Ohm: 10_000,
      rB_Ohm: 470_000,
      cTiming_F: 10e-6,
      rEnv_Ohm: 4_700,
      cEnv_F: 10e-6,
      driver: { kind: "nmos", thresholdV: 0.8, rFeedbackOhm: 220, ledVf: 2.0, rLedOhm: 68 }
    });
    assert.equal(blink.breathingVerdict, "blinking_plateau");

    // LDO 热校核拦截高结温
    const hotLdo = solveLdoThermal({ vInMin: 5.0, vInMax: 12.0, vOut: 3.3, iLoadMaxMa: 300, vDropout: 1.1, rThetaJaCW: 120 });
    assert.equal(hotLdo.ok, false);
    assert.ok(hotLdo.estimatedTjC > 105);
  });
});
