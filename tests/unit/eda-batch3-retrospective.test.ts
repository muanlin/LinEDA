/**
 * LinEDA - 第三批改造专项回归测试
 *
 * 覆盖：
 * 1. 原理图 + PCB 归一化快照采集与人工手改前后差异对比（含跨工程强隔离与问题增减归类）；
 * 2. 待审假设隔离（hypotheses 不进入 recall）、禁止自主批准（userConfirmed 门禁）、
 *    料号归属校验（禁止跨料号挂接不存在的 C 编号）及撤销机制；
 * 3. `eda_retrospect` 工具与 `/eda-retrospect` 命令在宿主运行时的端到端闭环。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SlashCommandIo } from "lincode/sdk";
import {
  CommandRegistryKey,
  Eprj3EngineServiceKey,
  ToolExecutorKey
} from "../../src/sdk.ts";
import type {
  DesignSpec,
  EdaVerifyReport,
  Eprj3GeometryReport
} from "../../src/eda/contracts/eda.ts";
import { asPcbMil, pcbPoint, sheetPoint } from "../../src/eda/eprj3/units.ts";
import {
  compareRetrospectiveSnapshots,
  createRetrospectiveMemoryStore,
  normalizeProjectSnapshot
} from "../../src/eda/workflow/retrospective-memory.ts";
import edaEprj3Plugin from "../../src/eda/plugins/eprj3.ts";
import edaVerifyPlugin from "../../src/eda/plugins/verify.ts";
import edaWorkflowPlugin from "../../src/eda/plugins/workflow.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";

function makeGeometry(opts?: {
  readonly projectName?: string;
  readonly r1Pin2Net?: string;
  readonly u1PcbX?: number;
}): Eprj3GeometryReport {
  const projectName = opts?.projectName ?? "ChargerBoard";
  const r1Pin2Net = opts?.r1Pin2Net ?? "PROG";
  const u1PcbX = opts?.u1PcbX ?? 500;
  return {
    projectName,
    projectDir: "/tmp/charger",
    sheets: [
      {
        schematicName: "Schematic1",
        sheetName: "P1",
        relPath: "sch/Schematic1/P1.esch2",
        components: [
          {
            recordId: "c_u1",
            designator: "U1",
            value: "TP4056",
            deviceName: "TP4056",
            symbolUuid: "sym_u1",
            kind: "component",
            origin: sheetPoint(300, 400),
            rotation: 0,
            isMirror: false,
            pins: [
              { pinId: "p2", number: "2", name: "PROG", local: sheetPoint(-20, 0), sheetAt: sheetPoint(280, 400), rotation: 180, length: 10, netName: "PROG" }
            ],
            bbox: { minX: 280, minY: 380, maxX: 320, maxY: 420 }
          },
          {
            recordId: "c_r1",
            designator: "R1",
            value: "1.2k",
            deviceName: "RES",
            symbolUuid: "sym_r1",
            kind: "component",
            origin: sheetPoint(200, 400),
            rotation: 0,
            isMirror: false,
            pins: [
              { pinId: "p1", number: "1", name: "1", local: sheetPoint(-10, 0), sheetAt: sheetPoint(190, 400), rotation: 180, length: 10, netName: "GND" },
              { pinId: "p2", number: "2", name: "2", local: sheetPoint(10, 0), sheetAt: sheetPoint(210, 400), rotation: 0, length: 10, netName: r1Pin2Net }
            ],
            bbox: { minX: 190, minY: 395, maxX: 210, maxY: 405 }
          }
        ],
        wires: [
          {
            recordId: "w1",
            netName: "PROG",
            segments: [{ start: sheetPoint(210, 400), end: sheetPoint(280, 400) }]
          }
        ]
      }
    ],
    pcbs: [
      {
        pcbName: "PCB1",
        relPath: "pcb/PCB1.epcb2",
        components: [
          {
            recordId: "pc_u1",
            designator: "U1",
            value: "TP4056",
            footprintName: "SOP-8-EP",
            footprintUuid: "fp_u1",
            layerId: 1,
            isBottomLayer: false,
            locked: false,
            origin: pcbPoint(u1PcbX, 400),
            angle: 0,
            pads: [
              { padId: "pad2", number: "2", layerId: 1, local: pcbPoint(-30, 0), pcbAt: pcbPoint(u1PcbX - 30, 400), width: asPcbMil(24), height: asPcbMil(40), netName: "PROG" }
            ],
            bbox: { minX: u1PcbX - 60, minY: 340, maxX: u1PcbX + 60, maxY: 460 }
          }
        ],
        tracks: [
          {
            recordId: "t1",
            netName: "PROG",
            layerId: 1,
            width: asPcbMil(10),
            start: pcbPoint(u1PcbX - 30, 400),
            end: pcbPoint(u1PcbX - 100, 400),
            locked: false
          }
        ],
        vias: [],
        hasBottomLayerComponents: false,
        warnings: []
      }
    ]
  };
}

function makeVerify(findings: EdaVerifyReport["findings"]): EdaVerifyReport {
  return {
    ok: findings.every((f) => f.severity !== "error"),
    projectName: "ChargerBoard",
    projectDir: "/tmp/charger",
    gatesExecuted: ["format", "erc", "lint", "intent", "netlist", "drc"],
    errorCount: findings.filter((f) => f.severity === "error").length,
    warningCount: findings.filter((f) => f.severity === "warning").length,
    infoCount: 0,
    countsByGate: {
      format: { errors: 0, warnings: 0 },
      erc: { errors: 0, warnings: 0 },
      lint: { errors: 0, warnings: 0 },
      intent: { errors: 0, warnings: 0 },
      netlist: { errors: 0, warnings: 0 },
      drc: { errors: 0, warnings: 0 }
    },
    findings,
    verifiedLocally: [],
    mustVerifyInClient: []
  };
}

describe("Batch 3 - 本地只读工程复盘与审核制料号经验库", () => {
  it("对比人工改图前后快照、拒绝跨工程配对，并严格执行待审隔离与用户确认门禁", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-retrospect-"));
    try {
      const store = createRetrospectiveMemoryStore(dir, join(dir, "memory"));
      const spec: DesignSpec = {
        projectName: "ChargerBoard",
        board: { widthMm: 40, heightMm: 30, layers: 2 },
        components: [
          { ref: "U1", value: "TP4056", lcsc: "C725790", symbol: "TP4056", footprint: "SOP-8-EP" },
          { ref: "R1", value: "1.2k", lcsc: "C22765", symbol: "RES", footprint: "R0603" }
        ],
        nets: { PROG: ["U1.2", "R1.2"], GND: ["R1.1"] },
        sch: { place: [], wires: [] }
      };

      const baseSnap = normalizeProjectSnapshot(
        makeGeometry({ r1Pin2Net: "PROG", u1PcbX: 500 }),
        makeVerify([
          { gate: "lint", code: "L007", severity: "warning", message: "文字压线", objects: ["R1"], fixHint: "微调" }
        ]),
        spec
      );
      const editedSnap = normalizeProjectSnapshot(
        makeGeometry({ r1Pin2Net: "PROG_NEW", u1PcbX: 560 }),
        makeVerify([
          { gate: "drc", code: "D002", severity: "error", message: "间距不足", objects: ["U1"], fixHint: "拉开间距" }
        ]),
        spec
      );
      const otherProjectSnap = normalizeProjectSnapshot(makeGeometry({ projectName: "OtherBoard" }));

      assert.throws(() => compareRetrospectiveSnapshots(baseSnap, otherProjectSnap), /禁止跨工程/);

      const capBase = await store.capture(baseSnap);
      const foundBase = await store.findLatestSampleForProject("ChargerBoard");
      assert.equal(foundBase, capBase.sampleId);

      const capEdited = await store.capture(editedSnap, foundBase);
      assert.ok(capEdited.report.changes.some((c) => c.item === "sch:pin/P1/R1.2"), "应定位原理图引脚改接");
      assert.ok(capEdited.report.changes.some((c) => c.item === "pcb:pos/U1"), "应定位 PCB 器件移动");
      assert.equal(capEdited.report.addedIssues.length, 1);
      assert.equal(capEdited.report.disappearedIssues.length, 1);
      assert.ok(capEdited.report.summary.some((s) => s.includes("禁止从手改结果反推")));

      // 待审假设隔离：记录 note 后，recall 绝不返回未批准内容
      await store.addHypothesis(capEdited.caseId, "怀疑 U1 底部散热过孔不足导致手动挪位");
      const beforeApprove = await store.recall({ lcscCodes: ["C725790"], projectName: "ChargerBoard" });
      assert.equal(beforeApprove.reminders.length, 0, "未批准假设绝不可进入 recall");

      // 禁止自主批准
      await assert.rejects(
        () =>
          store.approveReview({
            caseId: capEdited.caseId,
            advice: "UMW TP4056 1.2k 对应 1A，需复核 1.5W 热耗",
            evidence: "UMW 手册第 11 页",
            lcsc: "C725790",
            userConfirmed: false
          }),
        /禁止自主批准/
      );

      // 禁止跨料号挂接未出现在快照中的料号
      await assert.rejects(
        () =>
          store.approveReview({
            caseId: capEdited.caseId,
            advice: "无关料号建议",
            evidence: "测试依据",
            lcsc: "C999999",
            userConfirmed: true
          }),
        /未出现在当前复盘工程快照中/
      );

      // 用户明确批准后按 C725790 召回
      const approved = await store.approveReview({
        caseId: capEdited.caseId,
        advice: "UMW TP4056 用 1.2kΩ 设 1A 时，5V 输入 3.2V 电芯热耗达 1.8W 超限，建议降至 500mA",
        evidence: "UMW TP4056 手册第 11 页与热核算",
        lcsc: "C725790",
        userConfirmed: true
      });
      assert.equal(approved.scope, "code:C725790");

      const recalled = await store.recall({ lcscCodes: ["c725790"] });
      assert.equal(recalled.reminders.length, 1);
      assert.ok(recalled.reminders[0]!.advice.includes("1.8W"));
      assert.ok(recalled.disclaimer.includes("不得覆盖"));

      // 撤销后不再召回
      await store.revokeReview(approved.reviewId);
      const afterRevoke = await store.recall({ lcscCodes: ["C725790"] });
      assert.equal(afterRevoke.reminders.length, 0);

      const history = await store.listHistory();
      assert.ok(history.length >= 2);
      const detail = await store.showCase(capEdited.caseId);
      assert.equal(detail.hypotheses.length, 1);
      assert.equal(detail.reviews.length, 1);
      assert.equal(detail.reviews[0]!.active, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("eda_retrospect 工具与 /eda-retrospect 命令在真实插件运行时完成基线采集、复盘对比与料号召回", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-retro-rt-"));
    const prevEnv = process.env["LINEDA_MEMORY_DIR"];
    process.env["LINEDA_MEMORY_DIR"] = join(workDir, ".mem-isolated");
    const runtime = await startEdaTestRuntime(
      workDir,
      [
        { id: "mode-manager", config: { defaultMode: "build" } },
        { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false, additionalReadOnlyTools: ["eda_retrospect"] } },
        { id: "tools", config: {} },
        { id: "commands", config: {} }
      ],
      [
        { plugin: edaEprj3Plugin, config: { rootDir: workDir } },
        { plugin: edaVerifyPlugin, config: { rootDir: workDir } },
        { plugin: edaWorkflowPlugin, config: {} }
      ]
    );
    try {
      const eprj3 = runtime.getService(Eprj3EngineServiceKey);
      const executor = runtime.getService(ToolExecutorKey);
      const commands = runtime.getService(CommandRegistryKey);

      const spec: DesignSpec = {
        projectName: "RetroDemo",
        board: { widthMm: 30, heightMm: 20, layers: 2 },
        components: [
          { ref: "R1", value: "10k", lcsc: "C25804", symbol: "RES", footprint: "R0603" },
          { ref: "R2", value: "10k", lcsc: "C25804", symbol: "RES", footprint: "R0603" }
        ],
        nets: { VBUS: ["R1.1"], MID: ["R1.2", "R2.1"], GND: ["R2.2"] },
        sch: {
          autoWire: true,
          place: [
            { ref: "R1", x: 300, y: 460 },
            { ref: "R2", x: 300, y: 340 }
          ],
          wires: []
        },
        pcb: {
          autoPlace: false,
          place: [
            { ref: "R1", xMil: 400, yMil: 400 },
            { ref: "R2", xMil: 650, yMil: 400 }
          ]
        }
      };

      await eprj3.buildDesign(spec, { projectDir: "retro_demo", mode: "offline" });

      const cap = await executor.execute({
        id: "ret-1",
        name: "eda_retrospect",
        rawArguments: JSON.stringify({ action: "capture", projectDir: "retro_demo" })
      });
      assert.equal(cap.ok, true, cap.output);
      const capObj = JSON.parse(cap.output) as { caseId: string; sampleId: string };
      assert.ok(capObj.caseId.length === 64);

      const approve = await executor.execute({
        id: "ret-2",
        name: "eda_retrospect",
        rawArguments: JSON.stringify({
          action: "approve",
          caseId: capObj.caseId,
          lcsc: "C25804",
          advice: "0603 10k 分压电阻优先同列竖直对齐",
          evidence: "RetroDemo 样板实测",
          userConfirmed: true
        })
      });
      assert.equal(approve.ok, true, approve.output);

      const logs: string[] = [];
      const io: SlashCommandIo = {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      };
      assert.equal(await commands.execute("/eda-retrospect recall C25804", workDir, io), true);
      assert.ok(logs.some((l) => l.includes("0603 10k 分压电阻优先同列竖直对齐")));

      const obsLogs: string[] = [];
      assert.equal(
        await commands.execute("/eda-retrospect retro_demo", workDir, {
          info: (m) => obsLogs.push(m),
          warn: (m) => obsLogs.push(m),
          error: (m) => obsLogs.push(m),
          raw: (m) => obsLogs.push(m)
        }),
        true
      );
      assert.ok(obsLogs.some((l) => l.includes("[EDA Retrospect] RetroDemo") && l.includes("已对比上次基线")));
    } finally {
      await runtime.shutdown();
      if (prevEnv === undefined) delete process.env["LINEDA_MEMORY_DIR"];
      else process.env["LINEDA_MEMORY_DIR"] = prevEnv;
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
