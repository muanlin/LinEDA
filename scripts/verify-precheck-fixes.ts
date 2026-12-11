/**
 * LinEDA - 预检修复实机验证脚本（经真实 LinCode 宿主插件层调用 eda_design_plan）
 *
 * 复现 2026-12-11 测试会话暴露的故障场景，验证修复后的诊断确实命中：
 *   A 顶层 ncPins 语法糖合并（此前被静默丢弃）
 *   B 按引脚名误声明 ncPins → PRE012 编号建议
 *   C edgeAccess outwardAngle 方向错误 → PRE009 实测/期望朝向
 *   D LED A/K 接反 / NPN C/E 接反 / 共享 NC 网 → PRE013/014/015
 *   E 电池接口居中 → PRE016；autoPlace 后锚定板边
 *   F 真实 Type-C LDO 样板工程预检通过（黄金路径未被破坏）
 *
 * 运行：node --conditions=lineda-source scripts/verify-precheck-fixes.ts
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFromAppConfig, resolveBootstrapAppConfig } from "lincode/host";
import { ToolRegistryKey } from "lincode/sdk";
import { Eprj3EngineServiceKey } from "../src/eda/contracts/eda.ts";
import { resolveLinEdaPackageRoot } from "../src/eda/shared/package-root.ts";

const APP_ROOT = resolveLinEdaPackageRoot(import.meta.url);

interface PlanIssue { readonly code: string; readonly ref?: string; readonly pin?: string; readonly net?: string; readonly message: string; readonly fixHint: string; }
interface PlanPayload { readonly ok: boolean; readonly errors: readonly PlanIssue[]; readonly warnings: readonly PlanIssue[]; }

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail?: string): void {
  if (cond) { passed += 1; console.log(`  [PASS] ${label}`); }
  else { failed += 1; console.log(`  [FAIL] ${label}${detail ? ` :: ${detail}` : ""}`); }
}
const codes = (issues: readonly PlanIssue[]): string[] => issues.map((i) => i.code);

async function main(): Promise<void> {
  const ws = await mkdtemp(join(tmpdir(), "lineda-verify-fixes-"));
  const prevCwd = process.cwd();
  let runtime: Awaited<ReturnType<typeof startFromAppConfig>> | undefined;
  try {
    process.chdir(ws);
    const { appConfig } = await resolveBootstrapAppConfig({
      configPath: resolve(APP_ROOT, "configs/eda-mock-tui.yaml"),
      workspaceDir: ws,
      workspaceStateDir: ".lineda"
    });
    runtime = await startFromAppConfig(appConfig, {
      rootDir: ws, applicationRootDir: APP_ROOT, workspaceStateDir: ".lineda",
      includeCli: false, silentLogger: true, persistPluginState: false
    });
    const planTool = runtime.getService(ToolRegistryKey).get("eda_design_plan");
    if (!planTool) throw new Error("宿主未注册 eda_design_plan 工具");
    const plan = async (design: unknown): Promise<PlanPayload> =>
      JSON.parse(await planTool.execute({ design })) as PlanPayload;

    console.log("A. 顶层 ncPins 语法糖合并");
    const a = await plan({
      projectName: "VerifyA", board: { widthMm: 20, heightMm: 20 },
      components: [{ ref: "J1", value: "HDR2", symbol: "HDR2", footprint: "HDR2" }],
      nets: { N1: ["J1.1"] }, ncPins: { J1: ["2"] },
      sch: { place: [{ ref: "J1", x: 200, y: 200 }], wires: [] }
    });
    check("顶层 ncPins 声明后预检通过", a.ok, JSON.stringify(a.errors));

    console.log("B. 按引脚名误声明 ncPins → PRE012");
    const b = await plan({
      projectName: "VerifyB", board: { widthMm: 20, heightMm: 20 },
      components: [{
        ref: "U2", value: "TP4056", symbol: "TP4056", footprint: "SOIC8", ncPins: ["STDBY"],
        customPins: [
          { number: "1", name: "TEMP", x: -40, y: 20 }, { number: "2", name: "PROG", x: -40, y: 10 },
          { number: "3", name: "GND", x: -40, y: 0 }, { number: "4", name: "VCC", x: -40, y: -10 },
          { number: "5", name: "BAT", x: 40, y: -10 }, { number: "6", name: "STDBY", x: 40, y: 0 },
          { number: "7", name: "CHRG", x: 40, y: 10 }, { number: "8", name: "CE", x: 40, y: 20 }
        ]
      }],
      nets: { N_TEMP: ["U2.1"], N_PROG: ["U2.2"], GND: ["U2.3"], VBUS: ["U2.4"], BAT: ["U2.5"], N_CHRG: ["U2.7"], N_CE: ["U2.8"] },
      sch: { place: [{ ref: "U2", x: 300, y: 300 }], wires: [] }
    });
    const b012 = b.errors.find((e) => e.code === "PRE012");
    check("PRE012 命中", Boolean(b012), JSON.stringify(b.errors));
    check("PRE012 给出编号建议 '6'", Boolean(b012?.message.includes("请改用编号 '6'")), b012?.message);

    console.log("C. edgeAccess 朝向诊断");
    const edgeSpec = (outwardAngle: number): unknown => ({
      projectName: `VerifyC${outwardAngle}`, board: { widthMm: 20, heightMm: 20 },
      components: [{
        ref: "J1", value: "CONN", symbol: "HDR2", footprint: "CONN2",
        customPads: [{ number: "1", x: -50, y: 0, width: 40, height: 40 }, { number: "2", x: 50, y: 0, width: 40, height: 40 }]
      }],
      nets: { N1: ["J1.1"], N2: ["J1.2"] },
      sch: { place: [{ ref: "J1", x: 200, y: 200 }], wires: [] },
      pcb: { place: [{ ref: "J1", xMil: 400, yMil: 700, angle: 0, locked: true }],
        edgeAccess: [{ ref: "J1", edge: "top", mouthXMil: 0, mouthYMil: 50, outwardAngle, maxInsetMil: 100 }] }
    });
    const c0 = await plan(edgeSpec(0));
    const c009 = c0.errors.find((e) => e.code === "PRE009");
    check("outwardAngle=0 报 PRE009", Boolean(c009), JSON.stringify(c0.errors));
    check("PRE009 含实测 0°/期望 90°", Boolean(c009?.message.includes("出线朝向实测 0°") && c009?.message.includes("期望 90°")), c009?.message);
    const c90 = await plan(edgeSpec(90));
    check("outwardAngle=90 通过", !codes(c90.errors).includes("PRE009"), JSON.stringify(c90.errors));

    console.log("D. 极性/语义门禁");
    const d = await plan({
      projectName: "VerifyD", board: { widthMm: 30, heightMm: 20 },
      components: [
        { ref: "D2", value: "RED", symbol: "LED", footprint: "LED0805",
          customPins: [{ number: "1", name: "K", x: -20, y: 0 }, { number: "2", name: "A", x: 20, y: 0 }] },
        { ref: "Q1", value: "S8050", symbol: "NPN", footprint: "SOT23",
          customPins: [{ number: "1", name: "B", x: -20, y: 0 }, { number: "2", name: "E", x: 20, y: -10 }, { number: "3", name: "C", x: 20, y: 10 }] },
        { ref: "J1", value: "HDR2", symbol: "HDR2", footprint: "HDR2" }
      ],
      nets: { BAT: ["D2.1"], N_LED_K: ["D2.2"], N_B: ["Q1.1"], N_LED_C: ["Q1.2"], GND: ["Q1.3"], NC: ["J1.1", "J1.2"] },
      sch: { place: [{ ref: "D2", x: 200, y: 200 }, { ref: "Q1", x: 400, y: 200 }, { ref: "J1", x: 600, y: 200 }], wires: [] }
    });
    const dw = codes(d.warnings);
    check("PRE013 LED 接反预警", dw.includes("PRE013"), JSON.stringify(d.warnings));
    check("PRE014 NPN C/E 接反预警", dw.includes("PRE014"), JSON.stringify(d.warnings));
    check("PRE015 共享 NC 网预警", dw.includes("PRE015"), JSON.stringify(d.warnings));

    console.log("E. 连接器板边布局");
    const eCenter = await plan({
      projectName: "VerifyE1", board: { widthMm: 20, heightMm: 20 },
      components: [{ ref: "J2", value: "PH2.0", symbol: "HDR2", footprint: "HDR2" }],
      nets: { BAT: ["J2.1"], GND: ["J2.2"] },
      sch: { place: [{ ref: "J2", x: 200, y: 200 }], wires: [] },
      pcb: { place: [{ ref: "J2", xMil: 393, yMil: 393, angle: 0 }] }
    });
    check("电池座居中报 PRE016", codes(eCenter.warnings).includes("PRE016"), JSON.stringify(eCenter.warnings));
    const eAuto = await plan({
      projectName: "VerifyE2", board: { widthMm: 30, heightMm: 20 },
      components: [{ ref: "J2", value: "PH2.0", symbol: "HDR2", footprint: "HDR2" }, { ref: "R1", value: "100k", symbol: "RES", footprint: "R0603" }],
      nets: { BAT: ["J2.1", "R1.1"], GND: ["J2.2", "R1.2"] },
      sch: { place: [{ ref: "J2", x: 200, y: 200 }, { ref: "R1", x: 400, y: 200 }], wires: [] },
      pcb: { autoPlace: true, place: [] }
    });
    check("autoPlace 后电池座不再报 PRE016", !eAuto.warnings.some((w) => w.code === "PRE016" && w.ref === "J2"), JSON.stringify(eAuto.warnings));

    console.log("F. 真实 Type-C LDO 样板黄金路径（引擎 planDesign，与集成测试同路径）");
    const benchSpec: unknown = JSON.parse(await readFile(resolve(APP_ROOT, "examples/08-typec-ldo-benchmark/design.spec.json"), "utf-8"));
    const f = runtime.getService(Eprj3EngineServiceKey).planDesign(benchSpec);
    check("样板工程预检通过", f.ok, JSON.stringify(f.errors));

    console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  } finally {
    await runtime?.shutdown();
    process.chdir(prevCwd);
    await rm(ws, { recursive: true, force: true });
  }
  if (failed > 0) process.exit(1);
}

await main();