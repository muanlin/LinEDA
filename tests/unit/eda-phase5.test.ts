/**
 * LinEDA - Phase 5 客户端制造交付、多模态截图自检与三角色工作流端到端离线测试
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import test from "node:test";
import type { DesignSpec } from "../../src/eda/contracts/eda.ts";
import {
  CommandRegistryKey,
  definePlugin,
  EdaManufactureServiceKey,
  Eprj3EngineServiceKey,
  EdaWorkflowServiceKey,
  ModeServiceKey,
  PLUGIN_API_VERSION,
  ToolExecutorKey,
  ToolRegistryKey,
  type SlashCommandIo
} from "../../src/sdk.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";
import edaEprj3Plugin from "../../src/eda/plugins/eprj3.ts";
import edaVerifyPlugin from "../../src/eda/plugins/verify.ts";
import edaCliPlugin from "../../src/eda/plugins/cli.ts";
import edaManufacturePlugin from "../../src/eda/plugins/manufacture.ts";
import edaWorkflowPlugin from "../../src/eda/plugins/workflow.ts";
import type { EdaEventMap } from "../../src/eda/contracts/events.ts";
import { evaluateRepairConvergence } from "../../src/eda/workflow/orchestrator.ts";
import { createDecisionLedger } from "../../src/eda/workflow/decision-ledger.ts";
import { formatDesignRules } from "../../src/eda/workflow/design-rules.ts";
import { trackRepeatedSignature } from "../../src/eda/shared/convergence.ts";
import { clearOfflineDraftMark, saveDesignSnapshot } from "../../src/eda/eprj3/project-metadata.ts";
import { loadEprj3Project } from "../../src/eda/eprj3/project-loader.ts";
import type { CliExecOutput, CliProcessRunner } from "../../src/eda/cli/locator.ts";

// 1x1 透明 PNG 的 Base64 数据，用于离线验证多模态 PNG 截图落盘与 ToolArtifact 透传
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function createMockMfgRunner(): CliProcessRunner {
  let seq = 1;
  return {
    async exec(_bin: string, args: readonly string[]): Promise<CliExecOutput> {
      const cmd = args[0];
      if (cmd === "--help") return { exitCode: 0, stdout: "ok", stderr: "" };
      if (cmd === "doctor") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            value: { bridgeVersion: "4.1.96", editorVersion: "4.1.96", connected: true }
          }),
          stderr: ""
        };
      }
      if (cmd === "open") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, value: { sessionId: `mfg-sess-${seq++}` } }),
          stderr: ""
        };
      }
      if (cmd === "session" && (args[1] === "close" || args[1] === "abort")) {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: true }), stderr: "" };
      }
      if (cmd === "invoke") {
        const cfIdx = args.indexOf("--code-file");
        const codeFile = cfIdx >= 0 ? args[cfIdx + 1] : undefined;
        const code = codeFile ? await readFile(codeFile, "utf-8") : "";

        if (code.includes("getNetlistFile")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              value: {
                parts: [{ ref: "R1", name: "5.1k", footprint: "R0603" }],
                nets: { CC1: ["J1.A5", "R1.1"] }
              }
            }),
            stderr: ""
          };
        }
        if (code.includes("sch_Drc.check")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, value: { violations: [] } }),
            stderr: ""
          };
        }
        if (code.includes("pcb_PrimitivePour")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, value: { rebuilt: true } }),
            stderr: ""
          };
        }
        if (code.includes("autoRouting")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, value: { routed: true, saved: true, ratlinesRemaining: 0 } }),
            stderr: ""
          };
        }
        if (code.includes("getCurrentRenderedAreaImage")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              value: {
                captured: [
                  { kind: "sch", title: "P1", base64: TINY_PNG_B64 },
                  { kind: "pcb", title: "PowerPcb", base64: TINY_PNG_B64 }
                ]
              }
            }),
            stderr: ""
          };
        }
        if (code.includes("getGerberFile")) {
          const utf16BomCsv = Buffer.concat([
            Buffer.from([0xff, 0xfe]),
            Buffer.from("Designator\tValue\nR1\t5.1k\n", "utf16le")
          ]).toString("base64");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              value: {
                items: [
                  { key: "gerber", filename: "gerber.zip", base64: Buffer.from("PK\x03\x04mock-gerber").toString("base64") },
                  { key: "bom", filename: "bom.csv", base64: utf16BomCsv },
                  { key: "cpl", filename: "cpl.csv", base64: Buffer.from("Designator,MidX,MidY\nR1,10,10\n", "utf-8").toString("base64") }
                ],
                errors: []
              }
            }),
            stderr: ""
          };
        }
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected mock cli call" };
    },
    spawnDetached(): void {}
  };
}

const SIMPLE_SPEC: DesignSpec = {
  projectName: "Phase5_Demo",
  board: { widthMm: 30, heightMm: 20, layers: 2 },
  components: [
    { ref: "R1", value: "5.1k", symbol: "RES", footprint: "R0603" },
    { ref: "R2", value: "5.1k", symbol: "RES", footprint: "R0603" }
  ],
  nets: {
    SIG: ["R1.2", "R2.1"],
    GND: ["R1.1", "R2.2"]
  },
  sch: {
    place: [
      { ref: "R1", x: 100, y: 200 },
      { ref: "R2", x: 200, y: 200 }
    ],
    wires: [{ net: "SIG", points: [[120, 200], [180, 200]] }],
    flags: [
      { kind: "ground", net: "GND", x: 80, y: 200 },
      { kind: "ground", net: "GND", x: 220, y: 200 }
    ]
  },
  pcb: {
    place: [
      { ref: "R1", xMil: 300, yMil: 300 },
      { ref: "R2", xMil: 600, yMil: 300 }
    ],
    tracks: [{ net: "SIG", layer: "top", widthMil: 10, points: [[329.7, 300], [570.3, 300]] }]
  }
};

test("Phase 5: 制造交付、多模态截图产物、防震荡收敛与三角色工作流", async (t) => {
  await t.test("1. 防震荡收敛守卫正确识别清零、达上限与连续停滞震荡", () => {
    assert.equal(evaluateRepairConvergence([3, 1, 0]).shouldStop, true);
    assert.equal(evaluateRepairConvergence([5, 3, 2]).shouldStop, false);
    const stalled = evaluateRepairConvergence([4, 4, 5]);
    assert.equal(stalled.shouldStop, true);
    assert.match(stalled.reason ?? "", /震荡|停滞/);
    const maxHit = evaluateRepairConvergence([8, 6, 4, 2, 1], 5);
    assert.equal(maxHit.shouldStop, true);
    assert.match(maxHit.reason ?? "", /上限/);
  });

  await t.test("决策收敛附加回归：默认决策、冻结账本与重复签名", () => {
    const defaults = formatDesignRules("defaults");
    assert.match(defaults, /0603/);
    assert.ok(formatDesignRules("all").startsWith("### 默认决策"));

    const ledger = createDecisionLedger();
    const first = ledger.record([{ key: " PCB.Process ", value: "2-layer", source: "default", note: "默认工艺" }]);
    assert.deepEqual(first.recorded, ["pcb.process"]);
    assert.equal(ledger.record([{ key: "pcb.process", value: "2-layer", source: "default" }]).rejected.length, 0);
    const conflict = ledger.record([{ key: "pcb.process", value: "4-layer", source: "user" }]);
    assert.match(conflict.rejected[0]?.reason ?? "", /已冻结/);
    assert.throws(() => ledger.reopen("pcb.process", "4-layer", "短"), /至少需要 8/);
    const reopened = ledger.reopen("pcb.process", "4-layer", "工具错误明确要求变更工艺");
    assert.equal(reopened.value, "4-layer");
    assert.equal(reopened.reopened?.length, 1);
    assert.match(ledger.render(36), /已冻结决策|已截断/);

    ledger.clear();
    assert.equal(ledger.list().length, 0);
    const history: string[] = [];
    assert.equal(trackRepeatedSignature(history, "PRE001|sch", 3).stop, false);
    assert.equal(trackRepeatedSignature(history, "PRE001|sch", 3).stop, false);
    assert.equal(trackRepeatedSignature(history, "PRE001|sch", 3).stop, true);
  });

  await t.test("2. eda-manufacture 与 eda-workflow 端到端闭环（含多模态 PNG 产物与透明交付报告）", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-phase5-"));
    const capturedEvents: number[] = [];

    const spyPlugin = definePlugin({
      id: "test-phase5-spy",
      version: "0.1.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        ctx.on<EdaEventMap["eda:render:captured"]>("eda:render:captured", (p) => {
          capturedEvents.push(p.imagePaths.length);
        });
      }
    });

    const runtime = await startEdaTestRuntime(workDir, [
      { id: "commands", config: {} },
      { id: "mode-manager", config: { defaultMode: "build" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false } },
      { id: "tools", config: {} },
      { id: "tool-web", config: {} }
    ], [
      { plugin: edaEprj3Plugin, config: { rootDir: workDir } },
      { plugin: edaVerifyPlugin, config: { rootDir: workDir } },
      { plugin: edaCliPlugin, config: { rootDir: workDir, cliPath: "mock-lceda-pro", runner: createMockMfgRunner() } },
      { plugin: edaManufacturePlugin, config: { rootDir: workDir } },
      { plugin: edaWorkflowPlugin, config: {} },
      { plugin: spyPlugin, config: {} }
    ]);

    try {

      assert.ok(runtime.hasService(EdaManufactureServiceKey));
      assert.ok(runtime.hasService(EdaWorkflowServiceKey));

      const executor = runtime.getService(ToolExecutorKey);
      const registry = runtime.getService(ToolRegistryKey);
      const mode = runtime.getService(ModeServiceKey);
      const commands = runtime.getService(CommandRegistryKey);

      for (const tool of [
        "eda_client_netlist",
        "eda_client_drc",
        "eda_pcb_pour",
        "eda_pcb_autoroute",
        "eda_render_screenshot",
        "eda_export_mfg",
        "eda_delivery_report",
        "eda_decision_log",
        "eda_independent_review",
        "web_search",
        "web_fetch"
      ]) {
        assert.ok(registry.get(tool), `应注册工具 ${tool}`);
      }

      const unavailableReview = await executor.execute({
        id: "p5-independent-review",
        name: "eda_independent_review",
        rawArguments: JSON.stringify({ projectDir: "demo" })
      });
      assert.equal(unavailableReview.ok, true);
      assert.match(unavailableReview.output, /subagent-unavailable|改用 \/eda-review/);

      const built = await runtime.getService(Eprj3EngineServiceKey).buildDesign(SIMPLE_SPEC, {
        projectDir: "demo",
        mode: "offline"
      });
      assert.equal(built.written, true);
      // mock 客户端闭环：工程视同已官方实例化（清除离线草稿标记）；
      // 真机护栏语义（客户端拒绝打开离线草稿）由 eda-publish-resilience 测试覆盖
      await clearOfflineDraftMark(join(workDir, "demo"));

      // 模拟重新打开的工程，内存中没有 DesignSpec，显式给线宽也不能跳过逐脚比对。
      await cp(join(workDir, "demo"), join(workDir, "reopened"), { recursive: true });
      const reopened = runtime.getService(Eprj3EngineServiceKey);
      assert.equal(reopened.getCachedDesignSpec?.("reopened"), undefined);
      const planned: DesignSpec = { ...SIMPLE_SPEC, pcb: { place: SIMPLE_SPEC.pcb!.place,
        autoPlace: { trialRoute: true, routeClearanceMil: 8,
          trackRules: [{ name: "signal", nets: ["SIG", "GND"], minMil: 8, defaultMil: 10 }] } } };
      await saveDesignSnapshot(workDir, await loadEprj3Project(workDir, "reopened"), planned);
      assert.equal(await reopened.readUnroutedDesign?.("reopened"), undefined, "已有铜线时不恢复首次布线");
      const fresh = await reopened.buildDesign({ ...SIMPLE_SPEC, pcb: { place: planned.pcb!.place } },
        { projectDir: "empty", mode: "offline" });
      assert.ok(fresh.written);
      await cp(fresh.projectDir, join(workDir, "restart"), { recursive: true });
      const loaded = await loadEprj3Project(workDir, "restart");
      await saveDesignSnapshot(workDir, loaded, planned);
      assert.equal(await reopened.readUnroutedDesign?.("restart"), undefined, "离线草稿不能复用客户端布线规则");
      await clearOfflineDraftMark(loaded.projectDir);
      assert.deepEqual((await reopened.readUnroutedDesign?.("restart"))?.pcb?.autoPlace, planned.pcb?.autoPlace);
      assert.equal(reopened.getCachedDesignSpec?.("restart"), undefined);
      assert.equal(reopened.getAutoPlacedRefs?.("restart"), undefined);
      const weaker = await executor.execute({ id: "p5-restart-lower", name: "eda_route_design",
        rawArguments: JSON.stringify({ projectDir: "restart", clearanceMil: 6 }) });
      assert.match(weaker.output, /低于预检规格/);
      await saveDesignSnapshot(workDir, loaded, { ...planned,
        intent: [{ kind: "led_current_limit", description: "无 LED", refs: ["R1", "R2"] }] });
      const intent = await executor.execute({ id: "p5-restart-intent", name: "eda_route_design",
        rawArguments: JSON.stringify({ projectDir: "restart" }) });
      assert.match(intent.output, /I003/);
      assert.equal((await reopened.queryGeometry("restart")).pcbs[0]?.tracks.length, 0);
      const pcbFile = join(workDir, "reopened", (await reopened.queryGeometry("reopened")).pcbs[0]!.relPath);
      const changed = (await readFile(pcbFile, "utf8")).replaceAll('"SIG"', '"SPLIT"');
      await writeFile(pcbFile, changed);
      const rejected = await executor.execute({
        id: "p5-reopened-route", name: "eda_route_design",
        rawArguments: JSON.stringify({ projectDir: "reopened", trackRules: [
          { name: "signal", nets: ["SPLIT"], minMil: 6, defaultMil: 10 }
        ] })
      });
      assert.match(rejected.output, /N002/);
      assert.equal(await readFile(pcbFile, "utf8"), changed);

      // 截图工具应产出真实 PNG 文件、透传 image ToolArtifact 并派发 eda:render:captured
      const shotRes = await executor.execute({
        id: "p5-shot",
        name: "eda_render_screenshot",
        rawArguments: JSON.stringify({ projectDir: "demo", outDir: "shots", doc: "both" })
      });
      assert.equal(shotRes.ok, false);
      assert.equal(shotRes.outcome?.status, "unknown");
      assert.match(shotRes.output, /"source":"offline"/);
      assert.equal(shotRes.artifacts?.length, 2);
      assert.equal(shotRes.artifacts?.[0]?.kind, "image");
      assert.equal(shotRes.contentParts?.length, 2);
      assert.ok(shotRes.contentParts?.every((part) =>
        part.type === "image" && part.source.type === "base64" && part.source.data.length > 0
      ));
      const firstShotPath = shotRes.artifacts?.[0]?.path;
      assert.ok(firstShotPath);
      assert.equal(existsSync(firstShotPath), true);
      assert.deepEqual(capturedEvents, [2]);
      const archivedShot = await executor.execute({
        id: "p5-default-shot",
        name: "eda_render_screenshot",
        rawArguments: JSON.stringify({ projectDir: "demo" })
      });
      assert.equal(archivedShot.outcome?.status, "unknown");
      const outputDir = join(workDir, "output", "demo");
      const paths = archivedShot.artifacts?.map(({ path }) => path) ?? [];
      assert.equal(paths.length, 2);
      for (const kind of ["sch", "pcb"]) {
        assert.ok(paths.some((path) => path && relative(outputDir, path).startsWith(join(kind, "exports") + sep) && existsSync(path)));
      }

      // 铺铜、自动布线与制造导出
      const pourRes = await executor.execute({
        id: "p5-pour",
        name: "eda_pcb_pour",
        rawArguments: JSON.stringify({ projectDir: "demo", net: "GND", layers: [1, 2] })
      });
      // 模拟客户端只返回 rebuilt，没有各层填充落盘证据。
      assert.equal(pourRes.ok, false);
      assert.equal(pourRes.outcome?.status, "unknown");
      assert.equal(pourRes.outcome?.retryAdvice, "verify-first");
      assert.match(pourRes.output, /未取得完整铺铜重建回执/);
      assert.match(pourRes.output, /"rebuilt":\s*true/);

      const routeRes = await executor.execute({
        id: "p5-route",
        name: "eda_pcb_autoroute",
        rawArguments: JSON.stringify({ projectDir: "demo", strategy: "client" })
      });
      assert.equal(routeRes.ok, true);
      assert.match(routeRes.output, /"saved":\s*true/);

      const mfgRes = await executor.execute({
        id: "p5-mfg",
        name: "eda_export_mfg",
        rawArguments: JSON.stringify({ projectDir: "demo", outDir: "mfg-out" })
      });
      assert.equal(mfgRes.ok, true);
      assert.equal(existsSync(join(workDir, "mfg-out", "bom_offline_audit.csv")), true);
      assert.equal(existsSync(join(workDir, "mfg-out", "gerber.zip")), true);
      assert.equal(existsSync(join(workDir, "mfg-out", "bom.csv")), true);
      assert.equal(existsSync(join(workDir, "mfg-out", "cpl.csv")), true);

      // Plan 模式下依然放行透明交付报告工具与 /eda-deliver 命令
      mode.setMode("plan");
      const reportRes = await executor.execute({
        id: "p5-report",
        name: "eda_delivery_report",
        rawArguments: JSON.stringify({ projectDir: "demo", runClientChecks: true, requireManufacturingArtifacts: true })
      });
      assert.equal(reportRes.ok, false);
      assert.equal(reportRes.outcome?.status, "unknown");
      assert.match(reportRes.output, /"releaseStatus":"blocked"/);
      assert.match(reportRes.output, /本地离线引擎已证明/);
      assert.match(reportRes.output, /嘉立创EDA客户端已复核/);
      assert.match(reportRes.output, /必须交由嘉立创EDA客户端与人工复核/);
      assert.match(reportRes.output, /本次请求的原生产物齐全/);
      assert.match(reportRes.output, /投产状态.*阻塞/);
      assert.match(reportRes.output, /客户端 DFM/);

      const manufacture = runtime.getService(EdaManufactureServiceKey);
      const capture = manufacture.captureScreenshots;
      try {
        manufacture.captureScreenshots = async () => ({
          ok: true, outDir: workDir, images: [
            { kind: "sch", source: "offline", title: "P1", filePath: "preview.png", anchorSummary: "" },
            { kind: "pcb", source: "client", title: "PCB1", filePath: "board.png", anchorSummary: "" }
          ]
        });
        const result = await executor.execute({ id: "missing-native", name: "eda_delivery_report",
          rawArguments: JSON.stringify({ projectDir: "demo", includeScreenshots: true }) });
        const header = JSON.parse(result.output.split("\n")[0]!);
        assert.equal(header.releaseStatus, "blocked");
        assert.match(header.blockers.join(" "), /原理图 客户端截图仅有 0\//);
        assert.equal(header.outcome.status, "partial");
      } finally { manufacture.captureScreenshots = capture; }
      const previousDrc = manufacture.runClientPcbDrc!;
      try {
        manufacture.runClientPcbDrc = async () => ({
          ok: true, status: "unavailable", errorCount: 0, warningCount: 0, violations: []
        });
        const report = await runtime.getService(EdaWorkflowServiceKey).generateDeliveryReport("demo", { runClientChecks: true });
        assert.ok(report.pendingChecks?.some(item => item.includes("客户端 PCB DRC 未取得有效结果")));
        assert.ok(!report.verifiedInClient.some(item => item.includes("客户端 PCB DRC")));
        assert.equal(report.ok, false);
      } finally {
        manufacture.runClientPcbDrc = previousDrc;
      }

      await writeFile(join(workDir, "mfg-out", "gerber.zip"), "changed after export");
      const staleReport = await executor.execute({
        id: "p5-stale-report",
        name: "eda_delivery_report",
        rawArguments: JSON.stringify({ projectDir: "demo", requireManufacturingArtifacts: true })
      });
      assert.match(staleReport.output, /当前工程版本缺少已校验的原生制造产物/);
      assert.match(staleReport.output, /投产状态.*阻塞/);
      mode.setMode("build");
      const archivedMfg = await executor.execute({
        id: "p5-default-mfg",
        name: "eda_export_mfg",
        rawArguments: JSON.stringify({ projectDir: "demo" })
      });
      assert.equal(archivedMfg.ok, true, archivedMfg.output);
      for (const path of ["bom/bom.csv", "bom/bom_offline_audit.csv", "pcb/exports/gerber.zip", "pcb/exports/cpl.csv"]) {
        assert.equal(existsSync(join(outputDir, path)), true, path);
      }
      const archivedReport = await executor.execute({
        id: "p5-default-report",
        name: "eda_delivery_report",
        rawArguments: JSON.stringify({ projectDir: "demo", saveReport: true, requireManufacturingArtifacts: true })
      });
      assert.equal(archivedReport.outcome?.status, "unknown", archivedReport.output);
      assert.match(archivedReport.output, /离线校验未通过/);
      const reportPath = join(outputDir, "reports", "delivery.md");
      assert.ok(archivedReport.output.includes(join("output", "demo", "reports", "delivery.md")));
      assert.match(await readFile(reportPath, "utf8"), /本次请求的原生产物齐全/);

      const logs: string[] = [];
      const io: SlashCommandIo = {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      };
      assert.equal(await commands.execute("/eda-verify demo", workDir, io), true);
      assert.ok(logs.some((l) => l.includes("[EDA Verify] PASS")));

      const newRes = await commands.executeWithResult("/eda-new Type-C 5V转3.3V LDO", workDir, io);
      assert.equal(newRes.handled, true);
      assert.equal(newRes.action, "prompt");
      assert.match(newRes.prompt ?? "", /output\/<工程名>/);
      assert.match(newRes.prompt ?? "", /无需扫描、复用已有工程/);
      assert.match(newRes.prompt ?? "", /使用联网研究、官方器件库和 EDA 工具推进至交付/);
      assert.match(newRes.prompt ?? "", /question 工具一次性询问/);
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
