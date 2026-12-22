import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { DesignSpec } from "../../src/eda/contracts/eda.ts";
import {
  definePlugin,
  Eprj3EngineServiceKey,
  ModeServiceKey,
  PLUGIN_API_VERSION,
  ToolExecutorKey,
  ToolRegistryKey
} from "../../src/sdk.ts";
import { parseEngineeringValue } from "../../src/eda/design/spec-validator.ts";
import { loadEprj3Project } from "../../src/eda/eprj3/project-loader.ts";
import { extractProjectGeometry } from "../../src/eda/eprj3/geometry.ts";
import { runFormatGate } from "../../src/eda/verify/format-gate.ts";
import { runLocalDrcGate } from "../../src/eda/verify/local-drc.ts";
import { readDesignSnapshot, saveDesignSnapshot } from "../../src/eda/eprj3/project-metadata.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";
import edaEprj3Plugin from "../../src/eda/plugins/eprj3.ts";
import type { EdaEventMap } from "../../src/eda/contracts/events.ts";

/**
 * 样板基准电路：Type-C 5V 转 3.3V LDO（AMS1117-3.3）电源模块
 * - J1 (USB_C_6P): 双 5.1k 独立 CC1/CC2 下拉电阻 R1/R2
 * - U1 (AMS1117-3.3, SOT223): 输入去耦 C1 (10uF)、输出去耦 C2 (10uF)
 * - R3 (1k) + D1 (LED0603): 3.3V 电源指示灯（遵循 LED pin1=A, pin2=K）
 * - J2 (HDR2): 3.3V / GND 排针输出
 */
function createTypeCLdoDesignSpec(): DesignSpec {
  return {
    projectName: "TypeC_3V3_LDO",
    schematicTitle: "PowerMain",
    pcbTitle: "PowerBoard",
    sheets: ["P1"],
    board: {
      widthMm: 30,
      heightMm: 20,
      layers: 2,
      originXMil: 0,
      originYMil: 0
    },
    components: [
      { ref: "J1", value: "USB-C-6P", symbol: "USB_C_6P", footprint: "USB_C_6P", lcsc: "C165948" },
      { ref: "R1", value: "5.1k", symbol: "RES", footprint: "R0603", lcsc: "C23186" },
      { ref: "R2", value: "5.1k", symbol: "RES", footprint: "R0603", lcsc: "C23186" },
      { ref: "C1", value: "10uF", symbol: "CAP", footprint: "C0603", lcsc: "C19702" },
      { ref: "U1", value: "AMS1117-3.3", symbol: "AMS1117", footprint: "SOT223", lcsc: "C6186" },
      { ref: "C2", value: "10uF", symbol: "CAP", footprint: "C0603", lcsc: "C19702" },
      { ref: "R3", value: "1k", symbol: "RES", footprint: "R0603", lcsc: "C21190" },
      { ref: "D1", value: "LED-GREEN", symbol: "LED", footprint: "LED0603", lcsc: "C2286" },
      { ref: "J2", value: "HDR-1x2", symbol: "HDR2", footprint: "HDR2" }
    ],
    nets: {
      VBUS_5V: ["J1.A4B9", "J1.B4A9", "C1.1", "U1.3"],
      CC1: ["J1.A5", "R1.1"],
      CC2: ["J1.B5", "R2.1"],
      V3V3: ["U1.2", "U1.4", "C2.1", "R3.1", "J2.1"],
      LED_A: ["R3.2", "D1.1"],
      GND: ["J1.A1B12", "J1.B1A12", "R1.2", "R2.2", "C1.2", "U1.1", "C2.2", "D1.2", "J2.2"]
    },
    sch: {
      place: [
        // J1 @ (100, 300): A4B9=(140,320), B4A9=(140,310), A5=(140,300), B5=(140,290), A1B12=(140,280), B1A12=(140,270)
        { ref: "J1", x: 100, y: 300, rotation: 0 },
        // R1 @ (200, 300): pin1=(180,300), pin2=(220,300)
        { ref: "R1", x: 200, y: 300, rotation: 0 },
        // R2 @ (200, 290): pin1=(180,290), pin2=(220,290)
        { ref: "R2", x: 200, y: 290, rotation: 0 },
        // C1 @ (260, 350), rot=270: pin1=(260,370), pin2=(260,330)
        { ref: "C1", x: 260, y: 350, rotation: 270 },
        // U1 @ (340, 360): VIN(3)=(300,370), VOUT(2)=(380,370), TAB(4)=(380,360), GND(1)=(340,330)
        { ref: "U1", x: 340, y: 360, rotation: 0 },
        // C2 @ (440, 350), rot=270: pin1=(440,370), pin2=(440,330)
        { ref: "C2", x: 440, y: 350, rotation: 270 },
        // R3 @ (520, 370): pin1=(500,370), pin2=(540,370)
        { ref: "R3", x: 520, y: 370, rotation: 0 },
        // D1 @ (580, 370), rot=180: LED pin1(A)=(560,370), pin2(K)=(600,370)
        { ref: "D1", x: 580, y: 370, rotation: 180 },
        // J2 @ (660, 360): pin1=(640,370), pin2=(640,360)
        { ref: "J2", x: 660, y: 360, rotation: 0 }
      ],
      wires: [
        // VBUS_5V 干线
        { net: "VBUS_5V", points: [[140, 320], [140, 310]] },
        { net: "VBUS_5V", points: [[140, 320], [140, 370], [260, 370], [300, 370]] },
        // CC1 / CC2 各自独立下拉
        { net: "CC1", points: [[140, 300], [180, 300]] },
        { net: "CC2", points: [[140, 290], [180, 290]] },
        // V3V3 输出干线（U1.2 + U1.4 + C2.1 + R3.1 + J2.1）
        { net: "V3V3", points: [[380, 360], [380, 370], [440, 370], [500, 370]] },
        { net: "V3V3", points: [[500, 370], [500, 410], [640, 410], [640, 370]] },
        // LED_A（R3.2 -> D1.1）
        { net: "LED_A", points: [[540, 370], [560, 370]] },
        // GND 支线汇入全局 GND 符号
        { net: "GND", points: [[140, 280], [140, 270], [140, 250]] },
        { net: "GND", points: [[220, 300], [220, 290], [220, 250]] },
        { net: "GND", points: [[260, 330], [260, 310]] },
        { net: "GND", points: [[340, 330], [340, 310]] },
        { net: "GND", points: [[440, 330], [440, 310]] },
        { net: "GND", points: [[600, 370], [600, 310]] },
        { net: "GND", points: [[640, 360], [640, 310]] }
      ],
      flags: [
        { kind: "ground", net: "GND", x: 140, y: 250 },
        { kind: "ground", net: "GND", x: 220, y: 250 },
        { kind: "ground", net: "GND", x: 260, y: 310 },
        { kind: "ground", net: "GND", x: 340, y: 310 },
        { kind: "ground", net: "GND", x: 440, y: 310 },
        { kind: "ground", net: "GND", x: 600, y: 310 },
        { kind: "ground", net: "GND", x: 640, y: 310 }
      ]
    },
    pcb: {
      place: [
        { ref: "J1", xMil: 200, yMil: 400, angle: 270, locked: true },
        { ref: "R1", xMil: 380, yMil: 320, angle: 0 },
        { ref: "R2", xMil: 380, yMil: 420, angle: 0 },
        { ref: "C1", xMil: 480, yMil: 520, angle: 90 },
        { ref: "U1", xMil: 650, yMil: 420, angle: 0 },
        { ref: "C2", xMil: 820, yMil: 520, angle: 90 },
        { ref: "R3", xMil: 820, yMil: 280, angle: 0 },
        { ref: "D1", xMil: 920, yMil: 280, angle: 0 },
        { ref: "J2", xMil: 1020, yMil: 400, angle: 90, locked: true }
      ],
      tracks: [
        {
          net: "VBUS_5V",
          layer: "top",
          widthMil: 20,
          points: [[280, 463], [480, 490.3], [740.5, 303.1]]
        }
      ],
      vias: [
        { net: "GND", xMil: 560, yMil: 300, holeMil: 12, diameterMil: 24 }
      ]
    },
    intent: [
      {
        kind: "usb_c_cc",
        description: "USB-C CC1/CC2 各自独立 5.1k 下拉电阻到 GND",
        refs: ["J1", "R1", "R2"]
      },
      {
        kind: "ldo_decoupling",
        description: "AMS1117-3.3 输入/输出 10uF 就近去耦",
        refs: ["U1", "C1", "C2"]
      }
    ]
  };
}

test("Phase 2: DesignSpec 校验、写盘前连通性预检、构建、几何提取与增量 Patch", async (t) => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "lineda-eprj3-test-"));

  try {
    const engine = createEprj3EngineService(workspaceRoot);

    await t.test("1. parseEngineeringValue 正确解析 4k7 / 5.1k / 100nF / 10u", () => {
      assert.equal(parseEngineeringValue("4k7"), 4700);
      assert.equal(parseEngineeringValue("5.1k"), 5100);
      assert.ok(Math.abs((parseEngineeringValue("100nF") ?? 0) - 1e-7) < 1e-13);
      assert.ok(Math.abs((parseEngineeringValue("10u") ?? 0) - 1e-5) < 1e-11);
    });

    await t.test("2. Type-C 5V->3.3V LDO 样板电路通过预检、成功构建并可无损回读几何", async () => {
      const spec = createTypeCLdoDesignSpec();
      const plan = engine.planDesign(spec);
      assert.equal(plan.ok, true, `预期连通性预检通过，实际错误: ${JSON.stringify(plan.errors)}`);
      assert.equal(plan.errors.length, 0);
      assert.deepEqual(plan.resolvedPins["U1"]?.["3"], { sheet: "P1", x: 300, y: 370 });

      const buildRes = await engine.buildDesign(spec, { projectDir: "boards/typec-ldo", mode: "offline" });
      assert.equal(buildRes.ok, true);
      assert.equal(buildRes.written, true);
      assert.ok(buildRes.summary);
      assert.equal(buildRes.summary.projectName, "TypeC_3V3_LDO");
      assert.equal(buildRes.summary.sheets.length, 1);
      assert.equal(buildRes.summary.sheets[0]?.componentCount, 9);
      assert.equal(buildRes.summary.sheets[0]?.powerCount, 7);
      assert.equal(buildRes.summary.pcbs.length, 1);
      assert.equal(buildRes.summary.pcbs[0]?.componentCount, 9);
      assert.equal(buildRes.summary.pcbs[0]?.hasBoardOutline, true);

      // 再次构建默认拒绝覆写，防止误删手工成果
      await assert.rejects(
        () => engine.buildDesign(spec, { projectDir: "boards/typec-ldo", mode: "offline" }),
        /目标工程已存在/
      );

      // 几何提取核验：板框、焊盘网络与走线/过孔坐标一致
      const loaded = await loadEprj3Project(workspaceRoot, "boards/typec-ldo");
      await saveDesignSnapshot(workspaceRoot, loaded, spec);
      assert.equal((await readDesignSnapshot(workspaceRoot, loaded))?.projectName, spec.projectName);
      const changed = loaded.sheets.map((s) => ({ ...s, logFile: { ...s.logFile, rawText: s.logFile.rawText + "\n" } }));
      assert.equal(await readDesignSnapshot(workspaceRoot, { ...loaded, sheets: changed }), undefined);
      const geom = await engine.queryGeometry("boards/typec-ldo");
      assert.equal(geom.sheets.length, 1);
      assert.equal(geom.pcbs.length, 1);
      const pcbGeom = geom.pcbs[0]!;
      assert.ok(pcbGeom.outline);
      assert.ok(Math.abs(pcbGeom.outline.widthMil - 1181.1024) < 0.01);
      assert.equal(pcbGeom.tracks.length, 2);
      assert.equal(pcbGeom.vias.length, 1);
      const u1Pcb = pcbGeom.components.find((c) => c.designator === "U1");
      assert.ok(u1Pcb);
      assert.equal(u1Pcb.pads.find((p) => p.number === "3")?.netName, "VBUS_5V");
      assert.equal(u1Pcb.pads.find((p) => p.number === "2")?.netName, "V3V3");

      const defaultDir = join(workspaceRoot, "output", spec.projectName);
      const preview = await engine.buildDesign(spec, { planOnly: true });
      assert.equal(relative(defaultDir, preview.projectDir), "");
      assert.equal(existsSync(defaultDir), false);
      const first = await engine.buildDesign(spec, { mode: "offline" });
      const second = await engine.buildDesign(spec, { mode: "offline", overwrite: true });
      assert.equal(relative(defaultDir, first.projectDir), "");
      assert.equal(relative(`${defaultDir}_2`, second.projectDir), "");
      const exportsDir = join(first.projectDir, "sch", "exports");
      mkdirSync(exportsDir);
      writeFileSync(join(exportsDir, "review.png"), "existing screenshot");
      await engine.buildDesign(spec, { mode: "offline", projectDir: first.projectDir, overwrite: true });
      assert.equal(readFileSync(join(exportsDir, "review.png"), "utf8"), "existing screenshot");
    });

    await t.test("3. 写盘前连通性门禁精准拦截悬空导线(PRE001)、断路(PRE003)、跨页缺口(PRE004)与 NC 误连(PRE005)", () => {
      // (a) 导线端点偏移 5 unit 悬空 -> PRE001 + PRE003
      const brokenSpec = createTypeCLdoDesignSpec();
      const badWires = brokenSpec.sch.wires.map((w, idx) =>
        idx === 2 ? { ...w, points: [[140, 300], [175, 300]] as const } : w
      );
      const plan1 = engine.planDesign({
        ...brokenSpec,
        sch: { ...brokenSpec.sch, wires: badWires }
      });
      assert.equal(plan1.ok, false);
      assert.ok(plan1.errors.some((e) => e.code === "PRE001" && e.fixHint.includes("R1.1")));
      assert.ok(plan1.errors.some((e) => e.code === "PRE003" && e.net === "CC1"));

      // (b) 跨页网络缺少显式端口 -> PRE004
      const multiSheetPlan = engine.planDesign({
        projectName: "CrossSheetBad",
        sheets: ["P1", "P2"],
        board: { widthMm: 20, heightMm: 20 },
        components: [
          { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
          { ref: "R2", value: "10k", symbol: "RES", footprint: "R0603", ncPins: ["2"] }
        ],
        nets: { SIG: ["R1.2", "R2.1"] },
        sch: {
          place: [
            { ref: "R1", sheet: "P1", x: 100, y: 100 },
            { ref: "R2", sheet: "P2", x: 100, y: 100 }
          ],
          wires: [
            { sheet: "P1", net: "SIG", points: [[120, 100], [150, 100]] },
            // 故意把导线连到 R2 的 NC 引脚 (120, 100) 触发 PRE005
            { sheet: "P2", net: "BAD_NC", points: [[120, 100], [140, 100]] }
          ]
        }
      });
      assert.equal(multiSheetPlan.ok, false);
      assert.ok(multiSheetPlan.errors.some((e) => e.code === "PRE004" && e.net === "SIG"));
      assert.ok(multiSheetPlan.errors.some((e) => e.code === "PRE005" && e.ref === "R2" && e.pin === "2"));
    });

    await t.test("4. 增量 Patch 保护 locked 器件、支持未锁定器件移动与走线追加并保留原手工成果", async () => {
      // J1 为 locked: true，默认拒绝静默移动
      await assert.rejects(
        () =>
          engine.patchProject("boards/typec-ldo", [
            { op: "move_pcb_component", ref: "J1", xMil: 250, yMil: 400 }
          ]),
        /锁定/
      );

      // 移动未锁定的 U1 并追加一条 3.3V 铜线
      const patchRes = await engine.patchProject("boards/typec-ldo", [
        { op: "move_pcb_component", ref: "U1", xMil: 680, yMil: 430, angle: 90 },
        {
          op: "add_pcb_track",
          net: "V3V3",
          layerId: 1,
          widthMil: 16,
          startXMil: 680,
          startYMil: 430,
          endXMil: 820,
          endYMil: 520
        }
      ]);

      assert.equal(patchRes.ok, true);
      assert.equal(patchRes.appliedCount, 2);
      assert.equal(patchRes.summary.pcbs[0]?.trackCount, 3); // 原 2 条保留 + 新增 1 条

      const reloadedGeom = await engine.queryGeometry("boards/typec-ldo");
      const u1 = reloadedGeom.pcbs[0]?.components.find((c) => c.designator === "U1");
      assert.ok(u1);
      assert.equal(u1.origin.x, 680);
      assert.equal(u1.origin.y, 430);
      assert.equal(u1.angle, 90);

      await Promise.all([25, 35].map((widthMil) => engine.patchProject("boards/typec-ldo", [{
        op: "add_pcb_track", net: "V3V3", layerId: 1, widthMil,
        startXMil: 700, startYMil: 600, endXMil: 820, endYMil: 600
      }])));
      const afterConcurrent = await engine.queryGeometry("boards/typec-ldo");
      const widths = afterConcurrent.pcbs[0]?.tracks.map((track) => track.width);
      assert.ok(widths?.some((width) => width === 25) && widths.some((width) => width === 35), "并发增量写入均应生效");
    });

    await t.test("5. eda-eprj3 插件接入 PluginRuntime 与 policy-mode（Plan 只读 / Build 放行写入）", async () => {
      const events: string[] = [];

      const eventSpyPlugin = definePlugin({
        id: "test-eda-event-spy",
        version: "0.1.0",
        apiVersion: PLUGIN_API_VERSION,
        activate(ctx) {
          ctx.on<EdaEventMap["eda:project:loaded"]>("eda:project:loaded", (p) => {
            events.push(`loaded:${p.projectName}`);
          });
          ctx.on<EdaEventMap["eda:project:changed"]>("eda:project:changed", (p) => {
            events.push(`changed:${p.action}:${p.projectName}`);
          });
        }
      });

      const runtime = await startEdaTestRuntime(workspaceRoot, [
        { id: "mode-manager", config: { defaultMode: "plan" } },
        { id: "policy-mode", config: { rootDir: workspaceRoot, requireApprovalInBuild: false } },
        { id: "tools", config: {} }
      ], [
        { plugin: edaEprj3Plugin, config: { rootDir: workspaceRoot } },
        { plugin: eventSpyPlugin, config: {} }
      ]);

      try {
        assert.ok(runtime.hasService(Eprj3EngineServiceKey));
        const registry = runtime.getService(ToolRegistryKey);
        const executor = runtime.getService(ToolExecutorKey);
        const mode = runtime.getService(ModeServiceKey);

        assert.ok(registry.get("eda_project_inspect"));
        assert.ok(registry.get("eda_geometry_query"));
        assert.ok(registry.get("eda_design_plan"));
        assert.ok(registry.get("eda_project_build"));
        assert.equal(registry.get("eda_project_patch"), undefined);

        // Plan 模式下允许只读 inspect，拒绝 build 写入
        const inspectRes = await executor.execute({
          id: "c1",
          name: "eda_project_inspect",
          rawArguments: JSON.stringify({ projectDir: "boards/typec-ldo" })
        });
        assert.equal(inspectRes.ok, true);
        assert.match(inspectRes.output, /TypeC_3V3_LDO/);
        assert.ok(events.includes("loaded:TypeC_3V3_LDO"));

        const design = createTypeCLdoDesignSpec();
        const badPlace = await executor.execute({ id: "place-error", name: "eda_design_plan",
          rawArguments: JSON.stringify({ design: { ...design, pcb: { ...design.pcb, place: [{ ref: "U1" }] } } }) });
        const failed = JSON.parse(badPlace.output) as { draftId: string; error: string };
        assert.match(failed.error, /xMil/);
        assert.ok(failed.draftId);
        assert.doesNotMatch(badPlace.output, /"planId"/);
        const readDraft = await executor.execute({ id: "place-read", name: "eda_design_plan",
          rawArguments: JSON.stringify({ draftId: failed.draftId }) });
        assert.match(readDraft.output, /"draftOnly":true/);
        assert.doesNotMatch(readDraft.output, /"planId"/);
        assert.deepEqual(JSON.parse(readDraft.output).design.pcb.place, [{ ref: "U1" }]);
        const fixedPlace = await executor.execute({ id: "place-fix", name: "eda_design_plan",
          rawArguments: JSON.stringify({ draftId: failed.draftId, patch: { board: { widthMm: design.board.widthMm }, pcb: { place: design.pcb?.place } } }) });
        assert.match(fixedPlace.output, /"planId"/);
        const schematic = { ...design, pcb: undefined };
        const blank = await executor.execute({ id: "blank", name: "eda_design_plan", rawArguments: JSON.stringify({ design: schematic }) });
        assert.match(blank.output, /PRE018/);
        assert.doesNotMatch(blank.output, /"planId"/);
        const repairedBlank = await executor.execute({ id: "blank-fix", name: "eda_design_plan",
          rawArguments: JSON.stringify({ draftId: (JSON.parse(blank.output) as { draftId: string }).draftId,
            patch: { ncPins: {}, pcb: design.pcb } }) });
        assert.match(repairedBlank.output, /"planId"/);
        const plan = await executor.execute({
          id: "plan-for-build",
          name: "eda_design_plan",
          rawArguments: JSON.stringify({ design })
        });
        assert.equal(plan.ok, true, plan.output);
        const planResult: unknown = JSON.parse(plan.output);
        assert.ok(typeof planResult === "object" && planResult !== null &&
          "ok" in planResult && planResult.ok === true &&
          "planId" in planResult && typeof planResult.planId === "string" &&
          "outcome" in planResult && typeof planResult.outcome === "object" &&
          planResult.outcome !== null, plan.output);
        const planId = planResult.planId;
        const deniedBuild = await executor.execute({
          id: "c2",
          name: "eda_project_build",
          rawArguments: JSON.stringify({
            projectDir: "boards/plan-denied",
            planId
          })
        });
        assert.equal(deniedBuild.ok, false);
        assert.match(deniedBuild.output, /Plan 只读模式/);

        mode.setMode("build");
        const previewBuild = (input: object) => executor.execute({
          id: "preview-build",
          name: "eda_project_build",
          rawArguments: JSON.stringify({ projectDir: "boards/preview-build", planOnly: true, ...input })
        });
        const reused = await previewBuild({ planId });
        const direct = await previewBuild({ design });
        assert.equal(reused.ok, true, reused.output);
        assert.equal(direct.ok, true, direct.output);
        assert.deepEqual(JSON.parse(reused.output), JSON.parse(direct.output));
        assert.equal(existsSync(join(workspaceRoot, "boards", "preview-build")), false);
        const implicit = await executor.execute({
          id: "default-preview-build",
          name: "eda_project_build",
          rawArguments: JSON.stringify({ planOnly: true, planId })
        });
        assert.equal(implicit.ok, true, implicit.output);
        assert.equal(relative(workspaceRoot, JSON.parse(implicit.output).projectDir), join("output", `${design.projectName}_3`));
        for (const input of [{}, { design, planId }]) {
          const ambiguous = await previewBuild(input);
          const result: unknown = JSON.parse(ambiguous.output);
          assert.ok(typeof result === "object" && result !== null);
          assert.equal("ok" in result ? result.ok : undefined, false, ambiguous.output);
          assert.match(ambiguous.output, /只能传其中一个/);
          assert.match(ambiguous.output, /"status":"failed"/);
        }
        const newerPlan = await executor.execute({
          id: "newer-plan",
          name: "eda_design_plan",
          rawArguments: JSON.stringify({ design: { ...design, projectName: "Newer_Design" } })
        });
        assert.equal(newerPlan.ok, true, newerPlan.output);
        assert.match(newerPlan.output, /"planId"/);
        const expired = await previewBuild({ planId });
        const expiredResult: unknown = JSON.parse(expired.output);
        assert.ok(typeof expiredResult === "object" && expiredResult !== null);
        assert.equal("ok" in expiredResult ? expiredResult.ok : undefined, false, expired.output);
        assert.match(expired.output, /planId 无效或已过期/);
        assert.match(expired.output, /"status":"failed"/);

        for (const buildMode of [undefined, "auto", "offline"]) {
          const build = await executor.execute({
            id: "c3-" + String(buildMode),
            name: "eda_project_build",
            rawArguments: JSON.stringify({
              projectDir: "boards/from-tool",
              design: createTypeCLdoDesignSpec(),
              mode: buildMode
            })
          });
          if (buildMode === "offline") {
            assert.equal(build.ok, false, build.output);
            assert.match(build.output, /mode|仅支持/);
            continue;
          }
          const buildResult: unknown = JSON.parse(build.output);
          assert.ok(typeof buildResult === "object" && buildResult !== null);
          assert.equal("ok" in buildResult ? buildResult.ok : undefined, false, build.output);
          assert.match(build.output, /启用 eda-cli 与 eda-library/);
          assert.match(build.output, /"status":"failed"/);
          assert.equal(existsSync(join(workspaceRoot, "boards", "from-tool")), false);
        }
        const netEntries = Object.entries(design.nets);
        const firstNet = netEntries[0];
        const secondNet = netEntries[1];
        assert.ok(firstNet && secondNet && firstNet[1][0]);
        const badNetlist = {
          ...design,
          nets: {
            ...design.nets,
            [secondNet[0]]: [...secondNet[1], firstNet[1][0]]
          }
        };
        const failedPlan = await executor.execute({
          id: "plan-pre007",
          name: "eda_design_plan",
          rawArguments: JSON.stringify({ design: badNetlist })
        });
        assert.equal(failedPlan.ok, false, failedPlan.output);
        assert.equal(failedPlan.outcome?.category, "business");
        assert.equal(failedPlan.outcome?.retryAdvice, "correct-input");
        assert.match(failedPlan.output, /"fieldPath":"nets"/);
        assert.match(failedPlan.output, /"relatedNets":\[/);
        assert.match(failedPlan.output, /"status":"failed"/);
        assert.match(failedPlan.output, /design\.nets/);
        const draftId = (JSON.parse(failedPlan.output) as { draftId: string }).draftId;
        assert.ok(draftId);
        const patch = { nets: { [secondNet[0]]: secondNet[1] } };
        const repaired = await executor.execute({
          id: "repair-net", name: "eda_design_plan", rawArguments: JSON.stringify({ draftId, patch })
        });
        assert.match(repaired.output, /"planId":/);
        const stale = await executor.execute({
          id: "expired-draft", name: "eda_design_plan", rawArguments: JSON.stringify({ draftId, patch })
        });
        assert.match(stale.output, /过期/);
        const missingRules = await executor.execute({
          id: "trial-no-rules", name: "eda_design_plan",
          rawArguments: JSON.stringify({ design: { ...design, pcb: { autoPlace: { trialRoute: true, routeClearanceMil: 8 } } } })
        });
        assert.match(missingRules.output, /PRE017/);
        const missingId = (JSON.parse(missingRules.output) as { draftId: string }).draftId;
        const repairedTrial = await executor.execute({
          id: "trial-fix", name: "eda_design_plan",
          rawArguments: JSON.stringify({ draftId: missingId, patch: { pcb: { autoPlace: {
            trackRules: [{ name: "classA", nets: [firstNet[0]], minMil: 8, defaultMil: 12 }]
          } } } })
        });
        assert.match(repairedTrial.output, /"placementTrials"/);
        assert.doesNotMatch(repairedTrial.output, /PRE017/);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const repeated = await executor.execute({
            id: `plan-pre007-repeat-${attempt}`,
            name: "eda_design_plan",
            rawArguments: JSON.stringify({ design: badNetlist })
          });
          assert.equal(repeated.ok, false, repeated.output);
          if (attempt === 2) {
            assert.match(repeated.output, /repair-required/);
            assert.ok(!repeated.outcome?.stopToolCalls);
          }
        }
        assert.ok(!events.includes("changed:build:TypeC_3V3_LDO"));
      } finally {
        await runtime.shutdown();
      }
    });
  } finally {
    rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("eprj3 geometry & verify: COMPONENT 缺少直接 Footprint/Symbol ATTR 时可沿嵌入式 DEVICE 文档继承解析焊盘与网络", async () => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "lineda-device-inherit-"));
  try {
    const projectDir = join(workspaceRoot, "DeviceInheritProj");
    mkdirSync(join(projectDir, "sch", "Main"), { recursive: true });
    mkdirSync(join(projectDir, "pcb"), { recursive: true });

    const manifest = {
      name: "DeviceInheritProj",
      version: "1.0",
      schematics: {
        sch1: {
          name: "Main",
          sheets: [{ name: "P1", id: 1, uuid: "sheet-uuid-1" }]
        }
      },
      pcbs: {
        pcb1: { name: "Board" }
      }
    };
    writeFileSync(join(projectDir, "DeviceInheritProj.eprj3"), JSON.stringify(manifest), "utf-8");

    // 原理图：Q1 仅有 ATTR Device=dev-uuid，ATTR Symbol 缺失（模拟官方库通过 DEVICE 继承符号）
    const schLines = [
      JSON.stringify({ type: "DOCHEAD", ticket: 1 }) + "||" + JSON.stringify({ docType: "SYMBOL", uuid: "sym-uuid-1" }) + "|",
      JSON.stringify({ type: "META", ticket: 1, id: "META" }) + "||" + JSON.stringify({ title: "P_MOS" }) + "|",
      JSON.stringify({ type: "PIN", ticket: 2, id: "p1" }) + "||" + JSON.stringify({ dotX: -20, dotY: 0, rotation: 180, length: 10 }) + "|",
      JSON.stringify({ type: "ATTR", ticket: 3, id: "pa1" }) + "||" + JSON.stringify({ parentId: "p1", key: "Pin Number", value: "1" }) + "|",
      JSON.stringify({ type: "PIN", ticket: 4, id: "p2" }) + "||" + JSON.stringify({ dotX: 20, dotY: 10, rotation: 0, length: 10 }) + "|",
      JSON.stringify({ type: "ATTR", ticket: 5, id: "pa2" }) + "||" + JSON.stringify({ parentId: "p2", key: "Pin Number", value: "2" }) + "|",
      JSON.stringify({ type: "PIN", ticket: 6, id: "p3" }) + "||" + JSON.stringify({ dotX: 20, dotY: -10, rotation: 0, length: 10 }) + "|",
      JSON.stringify({ type: "ATTR", ticket: 7, id: "pa3" }) + "||" + JSON.stringify({ parentId: "p3", key: "Pin Number", value: "3" }) + "|",
      JSON.stringify({ type: "DOCHEAD", ticket: 8 }) + "||" + JSON.stringify({ docType: "DEVICE", uuid: "dev-uuid-1" }) + "|",
      JSON.stringify({ type: "META", ticket: 8, id: "META" }) + "||" + JSON.stringify({
        title: "AO3401A_P",
        attributes: { Symbol: "sym-uuid-1", Footprint: "fp-uuid-1" }
      }) + "|",
      JSON.stringify({ type: "DOCHEAD", ticket: 9 }) + "||" + JSON.stringify({ docType: "SCH_PAGE", uuid: "sheet-uuid-1" }) + "|",
      JSON.stringify({ type: "COMPONENT", ticket: 10, id: "sch-q1" }) + "||" + JSON.stringify({
        x: 200,
        y: 200,
        rotation: 0,
        isMirror: false,
        attrs: { DeviceName: JSON.stringify({ name: "AO3401A_P", uuid: "dev-uuid-1", source: "" }) }
      }) + "|",
      JSON.stringify({ type: "ATTR", ticket: 11, id: "sch-q1-d" }) + "||" + JSON.stringify({ parentId: "sch-q1", key: "Designator", value: "Q1" }) + "|",
      JSON.stringify({ type: "ATTR", ticket: 12, id: "sch-q1-dev" }) + "||" + JSON.stringify({ parentId: "sch-q1", key: "Device", value: "dev-uuid-1" }) + "|"
    ];
    writeFileSync(join(projectDir, "sch", "Main", "P1.esch2"), schLines.join("\n") + "\n", "utf-8");

    // PCB：Q1 仅有 ATTR Device=dev-uuid 与 DeviceName JSON，无直接 ATTR Footprint 或 FootprintName（与 C15127 客户端输出一致）
    const pcbLines = [
      JSON.stringify({ type: "DOCHEAD", ticket: 1 }) + "||" + JSON.stringify({ docType: "FOOTPRINT", uuid: "fp-uuid-1" }) + "|",
      JSON.stringify({ type: "META", ticket: 1, id: "META" }) + "||" + JSON.stringify({ title: "AO3401A_SOT-23-3" }) + "|",
      JSON.stringify({ type: "PAD", ticket: 2, id: "e1" }) + "||" + JSON.stringify({
        layerId: 1, num: "2", centerX: 45, centerY: 37, defaultPad: { padType: "RECT", width: 39, height: 31 }
      }) + "|",
      JSON.stringify({ type: "PAD", ticket: 3, id: "e2" }) + "||" + JSON.stringify({
        layerId: 1, num: "3", centerX: -45, centerY: 0, defaultPad: { padType: "RECT", width: 39, height: 31 }
      }) + "|",
      JSON.stringify({ type: "PAD", ticket: 4, id: "e3" }) + "||" + JSON.stringify({
        layerId: 1, num: "1", centerX: 45, centerY: -37, defaultPad: { padType: "RECT", width: 39, height: 31 }
      }) + "|",
      JSON.stringify({ type: "LINE", ticket: 5, id: "silk1" }) + "||" + JSON.stringify({
        layerId: 3, startX: -50, startY: -50, endX: 50, endY: -50, width: 6
      }) + "|",
      JSON.stringify({ type: "DOCHEAD", ticket: 6 }) + "||" + JSON.stringify({ docType: "DEVICE", uuid: "dev-uuid-1" }) + "|",
      JSON.stringify({ type: "META", ticket: 6, id: "META" }) + "||" + JSON.stringify({
        title: "AO3401A_P",
        attributes: {
          Symbol: "sym-uuid-1",
          Footprint: "fp-uuid-1",
          FootprintName: JSON.stringify({ name: "AO3401A_SOT-23-3", uuid: "fp-uuid-1", source: "" })
        }
      }) + "|",
      JSON.stringify({ type: "DOCHEAD", ticket: 7 }) + "||" + JSON.stringify({ docType: "PCB", uuid: "pcb-uuid-1" }) + "|",
      JSON.stringify({ type: "POLY", ticket: 8, id: "outline1" }) + "||" + JSON.stringify({
        polyType: "BOARD_OUTLINE", layerId: 11, path: ["R", 0, 1000, 1000, 1000, 0, 0]
      }) + "|",
      JSON.stringify({ type: "PAD_NET", ticket: 9, id: JSON.stringify(["PAD_NET", "pcb-q1", "2", "e1"]) }) + "||" + JSON.stringify({ padNet: "BAT" }) + "|",
      JSON.stringify({ type: "PAD_NET", ticket: 10, id: JSON.stringify(["PAD_NET", "pcb-q1", "3", "e2"]) }) + "||" + JSON.stringify({ padNet: "VLOAD" }) + "|",
      JSON.stringify({ type: "PAD_NET", ticket: 11, id: JSON.stringify(["PAD_NET", "pcb-q1", "1", "e3"]) }) + "||" + JSON.stringify({ padNet: "PGATE" }) + "|",
      JSON.stringify({ type: "COMPONENT", ticket: 12, id: "pcb-q1" }) + "||" + JSON.stringify({
        layerId: 1,
        x: 500,
        y: 500,
        angle: 180,
        attrs: { DeviceName: JSON.stringify({ name: "AO3401A_P", uuid: "dev-uuid-1", source: "" }) }
      }) + "|",
      JSON.stringify({ type: "ATTR", ticket: 13, id: "pcb-q1-d" }) + "||" + JSON.stringify({ parentId: "pcb-q1", key: "Designator", value: "Q1" }) + "|",
      JSON.stringify({ type: "ATTR", ticket: 14, id: "pcb-q1-dev" }) + "||" + JSON.stringify({ parentId: "pcb-q1", key: "Device", value: "dev-uuid-1" }) + "|"
    ];
    writeFileSync(join(projectDir, "pcb", "Board.epcb2"), pcbLines.join("\n") + "\n", "utf-8");

    const loaded = await loadEprj3Project(workspaceRoot, projectDir);
    const geometry = extractProjectGeometry(loaded);

    const schQ1 = geometry.sheets[0]?.components.find((c) => c.designator === "Q1");
    assert.ok(schQ1, "原理图应解析出 Q1");
    assert.equal(schQ1.symbolUuid, "sym-uuid-1");
    assert.equal(schQ1.pins.length, 3);

    const pcbQ1 = geometry.pcbs[0]?.components.find((c) => c.designator === "Q1");
    assert.ok(pcbQ1, "PCB 应解析出 Q1");
    assert.equal(pcbQ1.footprintUuid, "fp-uuid-1");
    assert.equal(pcbQ1.footprintName, "AO3401A_SOT-23-3");
    assert.equal(pcbQ1.pads.length, 3);
    const netsByPad = new Map(pcbQ1.pads.map((p) => [p.number, p.netName]));
    assert.equal(netsByPad.get("1"), "PGATE");
    assert.equal(netsByPad.get("2"), "BAT");
    assert.equal(netsByPad.get("3"), "VLOAD");

    const formatFindings = runFormatGate(loaded, geometry);
    assert.equal(formatFindings.filter((f) => f.severity === "error").length, 0, JSON.stringify(formatFindings));

    const drcFindings = runLocalDrcGate(geometry, { checkRouted: false }, loaded);
    assert.equal(drcFindings.filter((f) => f.code === "D015").length, 0, JSON.stringify(drcFindings));
  } finally {
    rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
