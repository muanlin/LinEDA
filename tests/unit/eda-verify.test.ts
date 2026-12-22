/**
 * LinEDA - Phase 4 五级离线校验引擎 (Format / ERC / Lint / Intent / Netlist / Local DRC) 单元测试
 *
 * 确定性离线测试，覆盖正反例合成工程与 `eda-verify` 插件生命周期/事件/权限治理。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DesignSpec } from "../../src/eda/contracts/eda.ts";
import {
  definePlugin,
  EdaVerifyServiceKey,
  PLUGIN_API_VERSION,
  ToolExecutorKey,
  ToolRegistryKey
} from "../../src/sdk.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";
import edaEprj3Plugin from "../../src/eda/plugins/eprj3.ts";
import edaVerifyPlugin from "../../src/eda/plugins/verify.ts";
import type { EdaEventMap } from "../../src/eda/contracts/events.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { createEdaVerifyService } from "../../src/eda/verify/service.ts";
import { checkDeclaredIntent, runDesignIntentGate, runNetlistAudit } from "../../src/eda/verify/intent-netlist.ts";
import { planDesignSpec } from "../../src/eda/design/project-builder.ts";
import { runErcAndLint } from "../../src/eda/verify/erc-lint.ts";

/** 构建干净通过全部 5 级离线门禁的 Type-C 5V->3.3V LDO 基准样板 */
function buildCleanTypeCLdoSpec(): DesignSpec {
  return {
    projectName: "Clean_TypeC_LDO",
    schematicTitle: "PowerSch",
    pcbTitle: "PowerPcb",
    sheets: ["P1"],
    board: { widthMm: 45, heightMm: 30, layers: 2, originXMil: 0, originYMil: 0 },
    components: [
      { ref: "J1", value: "TYPE-C-6P", symbol: "USB_C_6P", footprint: "USB_C_6P", lcsc: "C165948" },
      { ref: "R1", value: "5.1k", symbol: "RES", footprint: "R0603" },
      { ref: "R2", value: "5.1k", symbol: "RES", footprint: "R0603" },
      { ref: "U1", value: "AMS1117-3.3", symbol: "AMS1117", footprint: "SOT223", lcsc: "C6186" },
      { ref: "C1", value: "10uF", symbol: "CAP", footprint: "C0603" },
      { ref: "C2", value: "10uF", symbol: "CAP", footprint: "C0603" },
      { ref: "R3", value: "1k", symbol: "RES", footprint: "R0603" },
      { ref: "D1", value: "LED_GREEN", symbol: "LED", footprint: "LED0603", lcsc: "C2286" },
      { ref: "J2", value: "HDR_OUT", symbol: "HDR2", footprint: "HDR2" }
    ],
    nets: {
      VBUS: ["J1.A4B9", "J1.B4A9", "U1.3", "C1.1"],
      CC1: ["J1.A5", "R1.1"],
      CC2: ["J1.B5", "R2.1"],
      "3V3": ["U1.2", "U1.4", "C2.1", "R3.1", "J2.1"],
      LED_A: ["R3.2", "D1.1"],
      GND: ["J1.A1B12", "J1.B1A12", "R1.2", "R2.2", "U1.1", "C1.2", "C2.2", "D1.2", "J2.2"]
    },
    sch: {
      place: [
        { ref: "J1", x: 100, y: 400 },
        { ref: "R1", x: 220, y: 400 },
        { ref: "R2", x: 220, y: 360 },
        { ref: "U1", x: 420, y: 410 },
        { ref: "C1", x: 320, y: 340, rotation: 270 },
        { ref: "C2", x: 520, y: 340, rotation: 270 },
        { ref: "R3", x: 600, y: 420 },
        { ref: "D1", x: 680, y: 420, rotation: 180 },
        { ref: "J2", x: 780, y: 410 }
      ],
      wires: [
        { net: "VBUS", points: [[140, 410], [140, 420], [320, 420], [380, 420]] },
        { net: "VBUS", points: [[320, 420], [320, 360]] },
        { net: "CC1", points: [[140, 400], [200, 400]] },
        { net: "CC2", points: [[140, 390], [170, 390], [170, 360], [200, 360]] },
        { net: "3V3", points: [[460, 410], [460, 420], [520, 420], [580, 420]] },
        { net: "3V3", points: [[520, 420], [520, 360]] },
        { net: "3V3", points: [[580, 420], [580, 460], [760, 460], [760, 420]] },
        { net: "LED_A", points: [[620, 420], [660, 420]] },
        { net: "GND", points: [[140, 380], [140, 370], [140, 340]] },
        { net: "GND", points: [[240, 400], [260, 400], [260, 360], [240, 360]] }
      ],
      flags: [
        { kind: "ground", net: "GND", x: 140, y: 340 },
        { kind: "ground", net: "GND", x: 260, y: 360 },
        { kind: "ground", net: "GND", x: 320, y: 320 },
        { kind: "ground", net: "GND", x: 420, y: 380 },
        { kind: "ground", net: "GND", x: 520, y: 320 },
        { kind: "ground", net: "GND", x: 700, y: 420 },
        { kind: "ground", net: "GND", x: 760, y: 410 }
      ]
    },
    pcb: {
      place: [
        { ref: "J1", xMil: 260, yMil: 580, angle: 270, locked: true },
        { ref: "R1", xMil: 520, yMil: 740 },
        { ref: "R2", xMil: 520, yMil: 420 },
        { ref: "C1", xMil: 740, yMil: 700, angle: 90 },
        { ref: "U1", xMil: 920, yMil: 580 },
        { ref: "C2", xMil: 1120, yMil: 700, angle: 90 },
        { ref: "R3", xMil: 1320, yMil: 700 },
        { ref: "D1", xMil: 1320, yMil: 440 },
        { ref: "J2", xMil: 1560, yMil: 580, angle: 90, locked: true }
      ],
      tracks: [
        { net: "LED_A", layer: "top", widthMil: 12, points: [[1349.7, 700], [1380, 700], [1380, 440], [1349.5, 440]] }
      ],
      vias: [
        { net: "GND", xMil: 830, yMil: 300, holeMil: 12, diameterMil: 24 }
      ]
    },
    intent: [
      { kind: "usb_c_cc", description: "CC1/CC2 独立 5.1kΩ 下拉", refs: ["J1", "R1", "R2"] },
      { kind: "ldo_decoupling", description: "LDO 输入输出去耦电容就近摆放", refs: ["U1", "C1", "C2"], params: { maxDistanceMil: 450 } },
      { kind: "led_current_limit", description: "LED 串联限流电阻", refs: ["D1", "R3"] }
    ]
  };
}

test("多个供电域按各自芯片引脚和局部参考地校验，串联滤波电阻不参与去耦距离", () => {
  const clean = buildCleanTypeCLdoSpec();
  const parts = new Map(Object.entries({
    A7: ["VIN", "VOUT", "GND"], A8: ["CLK", "VDD2", "VSS"],
    C8: ["1", "2"], C9: ["1", "2"], R8: ["1", "2"]
  }).map(([ref, names]) => [ref, { pins: names.map((name, i) => ({ name, number: String(i + 1) })) }]));
  const nets = new Map(Object.entries({
    "A7.1": "VIN", "A7.2": "OUT", "A7.3": "GND", "C8.1": "GND", "C8.2": "OUT",
    "A8.1": "CLK", "A8.2": "FILTERED", "A8.3": "RETURN", "C9.1": "FILTERED", "C9.2": "RETURN",
    "R8.1": "OUT", "R8.2": "FILTERED"
  }));
  const check = (data = nets, refs = ["A7", "C8", "A8", "R8", "C9"]) => checkDeclaredIntent({
    ...clean, intent: [{ kind: "ldo_decoupling", description: "两组去耦", refs }]
  }, data, parts);
  assert.deepEqual(check(), []);
  for (const [pin, net] of [["C9.2", "GND"], ["C9.1", "CLK"], ["C9.1", "OUT"]] as const) {
    const findings = check(new Map(nets).set(pin, net));
    assert.ok(findings.some(f => f.code === "I002" && f.severity === "error" && f.objects?.join() === "A8,C9"));
  }
  assert.ok(check(nets, ["A8", "R8"]).some(f => f.severity === "error"));
  assert.ok(check(nets, ["A7", "C99"]).some(f => f.severity === "error"));
});

test("正式预检在电路冻结前拦截意图与网表冲突，保留具体规则和位号", () => {
  const clean = buildCleanTypeCLdoSpec();
  const { pcb, ...schematic } = clean;
  assert.ok(pcb);
  const plan = planDesignSpec({ ...schematic, schematicOnly: true, intent: [
    { kind: "ldo_decoupling", description: "错把电阻当去耦", refs: ["U1", "R1"] },
    { kind: "led_current_limit", description: "未串联", refs: ["D1", "R2"] }
  ] });
  assert.equal(plan.ok, false);
  assert.ok(plan.errors.some(e => e.code === "PRE023" && e.ref === "U1" && e.message.includes("I002")));
  assert.ok(plan.errors.some(e => e.code === "PRE023" && e.ref === "D1" && e.message.includes("I003")));
});

test("Phase 4: 五级离线校验引擎正反例与 eda-verify 插件集成", async (t) => {
  await t.test("1. 干净 Type-C 5V->3.3V LDO 基准工程通过全部五级离线校验并输出透明边界", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-verify-clean-"));
    try {
      const spec = buildCleanTypeCLdoSpec();
      const eprj3 = createEprj3EngineService(workDir);
      const buildRes = await eprj3.buildDesign(spec, { projectDir: "clean-ldo", mode: "offline" });
      assert.equal(buildRes.ok, true, JSON.stringify(buildRes.plan.errors));

      const verify = createEdaVerifyService(workDir);
      const report = await verify.verifyProject("clean-ldo", { designSpec: spec });
      assert.equal(report.ok, true, `预期 0 错误，实际: ${JSON.stringify(report.findings)}`);
      assert.equal(report.errorCount, 0);
      assert.equal(report.gatesExecuted.length, 6);
      assert.ok(report.verifiedLocally.length >= 6);
      assert.ok(report.mustVerifyInClient.some((m) => m.includes("真实 PCB DRC")));
      assert.ok(report.mustVerifyInClient.some((m) => m.includes("铺铜")));
      const withContext = {
        ...spec,
        intent: [{ kind: "led_current_limit" as const, description: "LED 限流", refs: ["U1", "R3", "D1"] }]
      };
      const contextual = await verify.verifyProject("clean-ldo", { designSpec: withContext, gates: ["intent"] });
      assert.equal(contextual.findings.filter((f) => f.code === "I003").length, 0);
      const incomplete = await verify.verifyProject("clean-ldo", {
        designSpec: { ...spec, intent: spec.intent?.filter((rule) => rule.kind !== "led_current_limit") },
        baselineDesignSpec: spec,
        gates: ["intent"]
      });
      assert.equal(incomplete.ok, false);
      assert.ok(incomplete.findings.some((f) => f.code === "I012" && f.objects?.includes("D1")));
      const retained = await verify.verifyProject("clean-ldo", {
        designSpec: spec, baselineDesignSpec: spec, gates: ["intent"]
      });
      assert.ok(!retained.findings.some((f) => f.code === "I012"));
      const wrong = await verify.verifyProject("clean-ldo", {
        designSpec: { ...withContext, intent: [{ ...withContext.intent[0]!, refs: ["U1", "R1", "D1"] }] },
        gates: ["intent"]
      });
      assert.ok(wrong.findings.some((f) => f.code === "I003"));
      const withoutSpec = await verify.verifyProject("clean-ldo", { gates: ["netlist"] });
      assert.ok(withoutSpec.pendingLocally?.some((message) => message.includes("缺少 DesignSpec")));
      assert.ok(withoutSpec.verifiedLocally.every((message) => !message.includes("DesignSpec")));

      const geometry = await eprj3.queryGeometry("clean-ldo");
      const partNumberSpec: DesignSpec = {
        ...spec,
        components: spec.components.map((c) => c.ref === "D1"
          ? { ...c, value: "RED", symbol: "LTST-C190KRKT", footprint: "LED0603-RD_RED" } : c)
      };
      const partNumberGeometry = {
        ...geometry,
        sheets: geometry.sheets.map((sheet) => ({
          ...sheet,
          components: sheet.components.map((c) => c.designator === "D1"
            ? { ...c, value: "RED", deviceName: "LTST-C190KRKT" } : c)
        }))
      };
      const { netlist } = runErcAndLint(partNumberGeometry, partNumberSpec);
      const mixed: DesignSpec = { ...partNumberSpec, intent: [
        { kind: "led_current_limit", description: "驱动级和指示灯", refs: ["U1", "R1", "R3", "D1"] }
      ] };
      const ledCheck = (pinToNet: ReadonlyMap<string, string>) =>
        runDesignIntentGate(partNumberGeometry, { ...netlist, pinToNet }, mixed).filter(f => f.code === "I003");
      assert.ok(ledCheck(netlist.pinToNet).some(f => f.severity === "error"), "无关电阻不可作为驱动上下文");
      const driver = new Map(netlist.pinToNet).set("U1.4", "BIAS").set("R1.1", "BIAS");
      assert.deepEqual(ledCheck(driver).map(f => [f.severity, f.objects]), [["warning", ["R1"]]]);
      for (const map of [
        new Map(driver).set("R3.1", "GND"),
        new Map(driver).set("U1.3", "LED_A"),
        new Map(driver).set("R3.2", "OPEN")
      ]) assert.ok(ledCheck(map).some(f => f.severity === "error"));
      assert.ok(!runDesignIntentGate(partNumberGeometry, netlist, partNumberSpec).some((f) => f.code === "I003"));
      const brokenNetlist = new Map(netlist.pinToNet);
      brokenNetlist.delete("R3.2");
      assert.ok(runDesignIntentGate(partNumberGeometry, { ...netlist, pinToNet: brokenNetlist }, partNumberSpec)
        .some((f) => f.code === "I003"));
      const pin = geometry.sheets.flatMap((sheet) => sheet.components).find((component) => component.designator === "R1")?.pins[0];
      assert.ok(pin);
      const reverseAudit = runNetlistAudit(geometry, { nets: new Map(), pinToNet: new Map() });
      assert.ok(reverseAudit.some((issue) => issue.code === "N002" && issue.objects?.includes(`R1.${pin.number}`)));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  await t.test("2. 硬件暗知识反例：精准拦截 USB-C CC1/CC2 短接(I001)、LED 反接(I003)与分压比错误(I004)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-verify-intent-"));
    try {
      const badIntentSpec: DesignSpec = {
        projectName: "Bad_Intent_Board",
        board: { widthMm: 40, heightMm: 25, layers: 2 },
        components: [
          { ref: "J1", value: "TYPE-C", symbol: "USB_C_6P", footprint: "USB_C_6P" },
          { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
          { ref: "R2", value: "5.1k", symbol: "RES", footprint: "R0603" },
          { ref: "D1", value: "LED_RED", symbol: "LED", footprint: "LED0603" }
        ],
        nets: {
          VBUS: ["J1.A4B9", "J1.B4A9", "D1.2"], // LED 阴极反接 VBUS!
          CC_SHORT: ["J1.A5", "J1.B5", "R1.1", "R2.1"], // CC1/CC2 误短接!
          GND: ["J1.A1B12", "J1.B1A12", "R1.2", "R2.2", "D1.1"] // LED 阳极反接 GND!
        },
        sch: {
          place: [
            { ref: "J1", x: 100, y: 300 },
            { ref: "R1", x: 240, y: 300 },
            { ref: "R2", x: 240, y: 260 },
            { ref: "D1", x: 400, y: 320 }
          ],
          wires: [
            { net: "VBUS", points: [[140, 310], [140, 320], [380, 320]] },
            { net: "CC_SHORT", points: [[140, 300], [140, 290], [180, 290], [180, 300], [220, 300]] },
            { net: "CC_SHORT", points: [[180, 290], [180, 260], [220, 260]] },
            { net: "GND", points: [[140, 280], [140, 270], [140, 240]] }
          ],
          flags: [
            { kind: "ground", net: "GND", x: 140, y: 240 },
            { kind: "ground", net: "GND", x: 260, y: 300 },
            { kind: "ground", net: "GND", x: 260, y: 260 },
            { kind: "ground", net: "GND", x: 420, y: 320 }
          ]
        },
        pcb: {
          place: [
            { ref: "J1", xMil: 300, yMil: 450, angle: 270 },
            { ref: "R1", xMil: 650, yMil: 600 },
            { ref: "R2", xMil: 650, yMil: 300 },
            { ref: "D1", xMil: 1000, yMil: 450 }
          ]
        },
        intent: [
          { kind: "usb_c_cc", description: "CC 独立 5.1k", refs: ["J1", "R1", "R2"] },
          { kind: "voltage_divider", description: "期望 0.5 分压比", refs: ["R1", "R2"], params: { expectedRatio: 0.5, tolerancePercent: 5 } }
        ]
      };

      const eprj3 = createEprj3EngineService(workDir);
      const built = await eprj3.buildDesign(badIntentSpec, { projectDir: "bad-intent", mode: "offline" });
      assert.equal(built.ok, true, JSON.stringify(built.plan.errors));

      const verify = createEdaVerifyService(workDir);
      const report = await verify.verifyProject("bad-intent", {
        gates: ["intent"],
        designSpec: badIntentSpec
      });
      assert.equal(report.ok, false);
      const codes = new Set(report.findings.map((f) => f.code));
      assert.ok(codes.has("I001"), "应拦截 USB-C CC1/CC2 短接与阻值偏差 I001");
      assert.ok(codes.has("I003"), "应拦截 LED 极性反接 I003");
      assert.ok(codes.has("I004"), "应拦截分压比超差 I004");
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  await t.test("3. 本地 AABB DRC 反例：拦截细线(D001)、异网间距(D002)、小孔/窄环(D008/D009)、飞线(D011)、锐角(D012)与重叠出框(D013/D014)", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-verify-drc-"));
    try {
      const badDrcSpec: DesignSpec = {
        projectName: "Bad_DRC_Board",
        board: { widthMm: 20, heightMm: 20, layers: 2 },
        components: [
          { ref: "R1", value: "1k", symbol: "RES", footprint: "R0603" },
          { ref: "R2", value: "1k", symbol: "RES", footprint: "R0603" },
          { ref: "R3", value: "1k", symbol: "RES", footprint: "R0603" }
        ],
        nets: {
          NET_A: ["R1.1", "R2.1"],
          NET_B: ["R1.2", "R3.1"],
          GND: ["R2.2", "R3.2"]
        },
        sch: {
          place: [
            { ref: "R1", x: 100, y: 200 },
            { ref: "R2", x: 200, y: 200 },
            { ref: "R3", x: 300, y: 200 }
          ],
          wires: [
            { net: "NET_A", points: [[80, 200], [80, 240], [180, 240], [180, 200]] },
            { net: "NET_B", points: [[120, 200], [120, 160], [280, 160], [280, 200]] }
          ],
          flags: [
            { kind: "ground", net: "GND", x: 220, y: 200 },
            { kind: "ground", net: "GND", x: 320, y: 200 }
          ]
        },
        pcb: {
          place: [
            { ref: "R1", xMil: 300, yMil: 300 },
            // 与 R1 重叠 -> D013
            { ref: "R2", xMil: 310, yMil: 300 },
            // 出板框 (20mm ≈ 787.4 mil) -> D014
            { ref: "R3", xMil: 820, yMil: 300 }
          ],
          tracks: [
            // D001 (width 3 < 6) + D012 (与下一段形成 ~26.5° 锐角)
            { net: "NET_A", layer: "top", widthMil: 3, points: [[100, 500], [200, 500], [100, 550]] },
            // D002 (与上面 NET_A 相距仅 2 mil < 6 mil)
            { net: "NET_B", layer: "top", widthMil: 8, points: [[100, 492], [200, 492]] }
          ],
          vias: [
            // D008 (hole 8 < 11.8) + D009 (annular 2 < 5)
            { net: "GND", xMil: 500, yMil: 500, holeMil: 8, diameterMil: 12 },
            { net: "GND", xMil: 145, yMil: 490, holeMil: 12, diameterMil: 24 }
          ]
        }
      };

      const eprj3 = createEprj3EngineService(workDir);
      const built = await eprj3.buildDesign(badDrcSpec, { projectDir: "bad-drc", mode: "offline" });
      assert.equal(built.ok, true, JSON.stringify(built.plan.errors));

      const verify = createEdaVerifyService(workDir);
      const report = await verify.verifyProject("bad-drc", {
        gates: ["drc"],
        drcRules: { checkRouted: true }
      });
      assert.equal(report.ok, false);
      const codes = new Set(report.findings.map((f) => f.code));
      for (const expected of ["D001", "D002", "D008", "D009", "D011", "D012", "D013", "D014", "D017"]) {
        assert.ok(codes.has(expected), `预期触发规则 ${expected}，实际规则集合: ${[...codes].join(",")}`);
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  await t.test("4. eda-verify 插件在 Plan 只读模式下放行校验并派发 eda:verify:completed 事件", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-verify-plugin-"));
    const verifyEvents: string[] = [];

    const spyPlugin = definePlugin({
      id: "test-verify-spy",
      version: "0.1.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        ctx.on<EdaEventMap["eda:verify:completed"]>("eda:verify:completed", (p) => {
          verifyEvents.push(`${p.projectName}:${p.ok}:${p.errorCount}`);
        });
      }
    });

    const runtime = await startEdaTestRuntime(workDir, [
      { id: "mode-manager", config: { defaultMode: "plan" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false } },
      { id: "tools", config: {} }
    ], [
      { plugin: edaEprj3Plugin, config: { rootDir: workDir } },
      { plugin: edaVerifyPlugin, config: { rootDir: workDir } },
      { plugin: spyPlugin, config: {} }
    ]);

    try {
      const spec = buildCleanTypeCLdoSpec();
      const eprj3 = createEprj3EngineService(workDir);
      await eprj3.buildDesign(spec, { projectDir: "clean-ldo", mode: "offline" });

      assert.equal(runtime.hasService(EdaVerifyServiceKey), true);
      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      for (const name of ["eda_verify_all", "eda_verify_erc", "eda_verify_netlist", "eda_verify_drc"]) {
        assert.ok(registry.get(name), `应注册工具 ${name}`);
      }

      const res = await executor.execute({
        id: "t-v-all",
        name: "eda_verify_all",
        rawArguments: JSON.stringify({ projectDir: "clean-ldo", designSpec: spec })
      });
      assert.equal(res.ok, true);
      assert.match(res.output, /"errorCount":\s*0/);
      assert.ok(verifyEvents.includes("Clean_TypeC_LDO:true:0"));

      const floating = {
        ...spec, projectName: "Floating_Pin",
        components: [...spec.components, { ref: "R99", value: "1k", symbol: "RES", footprint: "R0603" }],
        sch: { ...spec.sch, place: [...(spec.sch.place ?? []), { ref: "R99", x: 950, y: 500 }] },
        pcb: { ...spec.pcb, place: [...(spec.pcb?.place ?? []), { ref: "R99", xMil: 1200, yMil: 220 }] }
      };
      const built = await eprj3.buildDesign(floating, { projectDir: "floating", mode: "offline" });
      assert.equal(built.written, true);
      const erc = (ncPins?: Record<string, string[]>) => executor.execute({
        id: "erc-nc", name: "eda_verify_erc",
        rawArguments: JSON.stringify({ projectDir: "floating", ncPins })
      });
      assert.match((await erc()).output, /R99\.1/);
      const accepted = await erc({ R99: ["1", "2"] });
      assert.equal(accepted.ok, true);
      assert.doesNotMatch(accepted.output, /R99\.1|R99\.2/);
      const unknown = await erc({ R99: ["99"] });
      assert.equal(unknown.ok, false);
      assert.match(unknown.output, /没有引脚 'R99\.99'/);
      const connected = await erc({ R1: ["1"] });
      assert.equal(connected.ok, false);
      assert.match(connected.output, /R1\.1.*已连接/);
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
