/**
 * LinEDA - Phase 1 & Phase 2 实机问题加固专项测试
 *
 * 覆盖：
 * 1. schematicTitle 路径字符清洗 + skeletonOnly 禁止离线伪造 NetPort（根治 $1I2/$1I3 器件异常与保存失败）
 * 2. instantiator 原生 createNetPort + 原理图器件标准化/保存/DRC 阻断门禁（不通过严禁进 PCB）
 * 3. session-pool 关闭失败自动升级 session abort + cleanupOrphanHeadlessSessions 僵尸回收
 * 4. padAngleDeg 旋转焊盘几何提取、离线 DRC 零误报与同器件 D004 精准提示
 * 5. policy-mode protectedSourceDirs 阻止 EDA 模式下越界改写宿主源码/脚本
 * 6. LCSC 几何磁盘持久化缓存、贴片阻容搜索降噪、eda_design_plan 缺缓存自动回源与 eda_geometry_query(detail='routing')
 * 7. eda_pcb_autoroute 的 clearExisting / fanoutFinePitch / client_ultrafast 极速引擎桥接
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import type {
  DesignSpec,
  EdaLibraryDeviceGeometry,
  EdaLibraryDeviceItem,
  EdaLibraryService,
  Eprj3PcbGeometry,
  JlcCliService
} from "../../src/eda/contracts/eda.ts";
import { ModeServiceKey, PolicyServiceKey, ToolExecutorKey } from "../../src/sdk.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";
import edaEprj3Plugin from "../../src/eda/plugins/eprj3.ts";
import { createJlcCliService } from "../../src/eda/cli/session-pool.ts";
import { createEdaLibraryService, isOfficialLcscId, rankAndFilterLibraryItems } from "../../src/eda/cli/library.ts";
import { instantiateDesignInClient } from "../../src/eda/cli/instantiator.ts";
import {
  buildClientSkeletonProject,
  buildEprj3Project,
  sanitizeProjectSegment
} from "../../src/eda/design/project-builder.ts";
import { loadEprj3Project } from "../../src/eda/eprj3/project-loader.ts";
import { asPcbMil, pcbPoint, sheetPoint } from "../../src/eda/eprj3/units.ts";
import { runLocalDrcGate } from "../../src/eda/verify/local-drc.ts";
import { runErcAndLint } from "../../src/eda/verify/erc-lint.ts";
import { runFormatGate } from "../../src/eda/verify/format-gate.ts";
import { auditExportedBomStock, createEdaManufactureService } from "../../src/eda/manufacture/service.ts";
import { createEdaVerifyService } from "../../src/eda/verify/service.ts";
import { createEdaWorkflowService } from "../../src/eda/workflow/orchestrator.ts";
import { formatDesignRules } from "../../src/eda/workflow/design-rules.ts";
import { runDesignRoles } from "../../src/eda/workflow/role-design.ts";
import type { ModelProvider, ModelRequest, ToolDefinition, ToolExecutor } from "lincode/sdk";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { applyEprj3Patch } from "../../src/eda/eprj3/patcher.ts";
import { autoWireSchematic } from "../../src/eda/design/auto-wire.ts";
import { autoRoutePcbGeometry } from "../../src/eda/design/auto-route.ts";
import { extractProjectGeometry } from "../../src/eda/eprj3/geometry.ts";
import { serializeV3LogRecord } from "../../src/eda/eprj3/log-codec.ts";

describe("Phase 1 & Phase 2 实机问题加固测试", () => {
  it("1. sanitizeProjectSegment 清洗斜杠与非法字符，且 skeletonOnly 不写出伪造 NetPort 记录", async () => {
    assert.equal(
      sanitizeProjectSegment("4-Switch Sync Buck-Boost 3.0-12V to 5.0V/2A (TPS63070)", "Schematic1"),
      "4-Switch Sync Buck-Boost 3.0-12V to 5.0V_2A (TPS63070)"
    );
    assert.equal(sanitizeProjectSegment("///", "Fallback"), "Fallback");
    assert.equal(sanitizeProjectSegment("灯".repeat(63) + "🔋充电", "PCB1"), "灯".repeat(63));
    assert.equal(sanitizeProjectSegment("灯".repeat(61) + "._ /说明", "PCB1"), "灯".repeat(61));

    const dir = await mkdtemp(join(tmpdir(), "lineda-p1-skel-"));
    try {
      const spec: DesignSpec = {
        projectName: "SanitizeTest",
        schematicTitle: "Buck-Boost 5.0V/2A",
        pcbTitle: "USB-C 充电区 / 电池座+反接保护 ".repeat(10),
        board: { widthMm: 40, heightMm: 30, layers: 2 },
        components: [
          { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603", lcsc: "C25804" }
        ],
        nets: { FB_NODE: ["R1.1"], GND: ["R1.2"] },
        sch: {
          place: [{ ref: "R1", x: 300, y: 400 }],
          flags: [
            { kind: "port", net: "FB_NODE", x: 260, y: 400 },
            { kind: "ground", net: "GND", x: 340, y: 400 }
          ],
          wires: [
            { net: "FB_NODE", points: [[260, 400], [280, 400]] },
            { net: "GND", points: [[320, 400], [340, 400]] }
          ]
        },
        pcb: { place: [{ ref: "R1", xMil: 500, yMil: 500 }] }
      };

      const skel = await buildClientSkeletonProject(dir, spec, {
        projectDir: "SanitizeTest",
        overwrite: true
      });
      assert.equal(skel.schematicTitle, "Buck-Boost 5.0V_2A");
      assert.ok(skel.pcbTitle.length <= 64);
      assert.doesNotMatch(skel.pcbTitle, /[/\\]|[._\s]$/);
      assert.ok(await readFile(join(skel.projectDir, "pcb", skel.pcbTitle + ".epcb2"), "utf8"));
      await assert.rejects(buildClientSkeletonProject(dir, { ...spec, sheets: ["P1", "p1"] },
        { projectDir: "duplicate" }), /图页名称重复/);
      await assert.rejects(buildClientSkeletonProject(dir, { ...spec, sheets: ["长".repeat(65)] },
        { projectDir: "long" }), /图页名/);

      const p1Path = join(skel.projectDir, "sch", "Buck-Boost 5.0V_2A", "P1.esch2");
      const p1Raw = await readFile(p1Path, "utf-8");
      // 骨架仅含 1 个 A4 图框 COMPONENT，严禁写出伪造 Device UUID 的 NetPort / Global Net Name
      assert.ok(!p1Raw.includes("Global Net Name"), "skeletonOnly 不应写出离线伪造 NetPort/Flag");
      assert.ok(!p1Raw.includes("Port-FB_NODE"), "skeletonOnly 不应内嵌伪造 Port 符号");

      const loaded = await loadEprj3Project(dir, "SanitizeTest");
      assert.equal(loaded.sheets.length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("2. instantiator 通过官方 createNetPort 放置端口，并在原理图保存失败/未标准化/DRC 报错时阻断 PCB 导入", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-p1-gate-"));
    try {
      const mockGeom: EdaLibraryDeviceGeometry = {
        device: {
          uuid: "dev-r1",
          libraryUuid: "sys",
          name: "0603WAF1002T5E",
          supplierId: "C25804",
          symbolName: "RES",
          footprintName: "R0603"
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

      const spec: DesignSpec = {
        projectName: "GateBlockTest",
        board: { widthMm: 40, heightMm: 30, layers: 2 },
        components: [{ ref: "R1", value: "10k", symbol: "RES", footprint: "R0603", lcsc: "C25804" }],
        nets: { FB_NODE: ["R1.1"], GND: ["R1.2"] },
        sch: {
          place: [{ ref: "R1", x: 300, y: 400 }],
          flags: [
            { kind: "port", net: "FB_NODE", x: 260, y: 400 },
            { kind: "ground", net: "GND", x: 340, y: 400 }
          ],
          wires: [
            { net: "FB_NODE", points: [[260, 400], [280, 400]] },
            { net: "GND", points: [[320, 400], [340, 400]] }
          ]
        },
        pcb: { place: [{ ref: "R1", xMil: 500, yMil: 500 }] }
      };

      let sawAddNetLabel = false;
      let sawCreateNetPort = false;
      let sawImportChanges = false;
      let sid = 0;

      const makeMockCli = (stdResult: Record<string, unknown>): JlcCliService => ({
        doctor: async () => ({
          ok: true,
          connected: true,
          cliPath: "mock",
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({
          sessionId: `s${++sid}`,
          headless: true,
          openedAt: Date.now()
        }),
        attachOrOpenVisibleSession: async () => ({
          sessionId: `v${++sid}`,
          headless: false,
          openedAt: Date.now()
        }),
        invokeSession: async (_sessionId, code) => {
          if (code.includes("sch_SourcePrimitiveComponent.add(")) {
            return { ok: true, value: { symbols: [{ ref: "R1", ok: true }] } };
          }
          if (code.includes("addNetFlag")) {
            return { ok: true, value: { flags: [{ net: "GND", ok: true }] } };
          }
          if (code.includes("addNetLabel")) {
            sawAddNetLabel = true;
            return { ok: true, value: { labels: [{ net: "FB_NODE", ok: true, id: "lbl1" }] } };
          }
          if (code.includes("createNetPort")) {
            sawCreateNetPort = true;
            return { ok: true, value: { ports: [{ net: "FB_NODE", ok: true, id: "port1" }] } };
          }
          if (code.includes("sch_SourcePrimitiveWire.add")) {
            return { ok: true, value: { wires: [{ net: "FB_NODE", ok: true }, { net: "GND", ok: true }] } };
          }
          if (code.includes("waitForAllDocsConsistent")) {
            return { ok: true, value: stdResult };
          }
          if (code.includes("pcb_Document.importChanges")) {
            sawImportChanges = true;
            return { ok: true, value: { imported: true, schematicParts: 1, created: 1, missing: [] } };
          }
          return { ok: true, value: {} };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) =>
          fn({ sessionId: `w${++sid}`, headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      });

      const mockLib: EdaLibraryService = {
        searchDevices: async () => [],
        resolveDeviceGeometry: async () => mockGeom,
        getCachedGeometry: () => mockGeom,
        clearCache: () => {}
      };

      // Case A: 原理图保存失败 -> 必须抛错并阻断 importChanges；单页 port 走 addNetLabel（无红菱形）
      await assert.rejects(
        () =>
          instantiateDesignInClient({
            cli: makeMockCli({ saved: false, saveError: "以下元件的器件属性有误: $1I2" }),
            library: mockLib,
            workspaceRoot: dir,
            spec,
            options: { projectDir: "GateBlockTest", overwrite: true }
          }),
        /原理图客户端保存失败，已阻断进入 PCB 阶段/
      );
      assert.equal(sawAddNetLabel, true, "单页原理图信号跳线必须使用官方 addNetLabel（简洁蓝色网络标签）");
      assert.equal(sawCreateNetPort, false, "单页原理图禁止使用红色菱形 createNetPort");
      assert.equal(sawImportChanges, false, "原理图门禁未通过时绝不可调用 importChanges");

      // Case B: 存在未标准化元件 -> 必须阻断
      await assert.rejects(
        () =>
          instantiateDesignInClient({
            cli: makeMockCli({ saved: true, unstandardized: ["U1"], drcErrors: [] }),
            library: mockLib,
            workspaceRoot: dir,
            spec,
            options: { projectDir: "GateBlockTest", overwrite: true }
          }),
        /未完成器件标准化的原理图元件 \[U1\]/
      );
      assert.equal(sawImportChanges, false);

      // Case C: 存在客户端原理图 DRC Error -> 必须阻断
      await assert.rejects(
        () =>
          instantiateDesignInClient({
            cli: makeMockCli({ saved: true, unstandardized: [], drcErrors: ["UNCONNECTED(R1.1)"] }),
            library: mockLib,
            workspaceRoot: dir,
            spec,
            options: { projectDir: "GateBlockTest", overwrite: true }
          }),
        /客户端原理图 DRC 存在 1 项错误，已阻断进入 PCB 阶段/
      );
      assert.equal(sawImportChanges, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("3. session-pool 关闭失败时自动升级 session abort，且 cleanupOrphanHeadlessSessions 仅回收僵尸无头会话", async () => {
    const calls: string[] = [];
    let canReleaseManaged = false;
    const cli = createJlcCliService({
      workspaceRoot: process.cwd(),
      cliPath: "mock-lceda",
      runner: {
        spawnDetached: () => {},
        exec: async (_bin, args) => {
          calls.push(args.join(" "));
          if (args[0] === "doctor") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, value: { connected: true, bridgeVersion: "4.1.126" } }),
              stderr: ""
            };
          }
          if (args[0] === "open") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, value: { sessionId: "managed-1" } }),
              stderr: ""
            };
          }
          if (args[0] === "session" && args[1] === "list") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                value: [
                  { sessionId: "user-win", origin: "user", headless: false, title: "用户窗口" },
                  { sessionId: "managed-1", origin: "cli", headless: true },
                  { sessionId: "orphan-1", origin: "cli", headless: true },
                  { sessionId: "orphan-2", origin: "cli", headless: true }
                ]
              }),
              stderr: ""
            };
          }
          if (args[0] === "session" && args[1] === "close") {
            // 模拟 V4.1.126：close 虽返回 ok=true 但仅标为 closed，需后续 abort 彻底移除
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: { status: "closed" } }), stderr: "" };
          }
          if (args[0] === "session" && args[1] === "abort") {
            if (args.includes("managed-1") && !canReleaseManaged) {
              return { exitCode: 1, stdout: JSON.stringify({ ok: false }), stderr: "temporary bridge error" };
            }
            return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
        }
      }
    });

    const s = await cli.openHeadlessSession();
    const cleaned = await cli.cleanupOrphanHeadlessSessions!();
    assert.equal(cleaned, 2, "仅回收 2 个未托管无头僵尸会话，保留 user-win 与 managed-1");
    assert.ok(calls.some((c) => c === "session abort --session orphan-1"));
    assert.ok(calls.some((c) => c === "session abort --session orphan-2"));
    assert.ok(!calls.some((c) => c.includes("user-win")));
    assert.ok(!calls.some((c) => c.includes("managed-1") && c.includes("abort")));

    await assert.rejects(() => cli.closeSession(s.sessionId), /仍待清理/);
    assert.deepEqual(cli.listActiveSessions().map((entry) => entry.sessionId), [s.sessionId]);
    canReleaseManaged = true;
    assert.equal(await cli.closeAllSessions(), 1);
    assert.deepEqual(cli.listActiveSessions(), []);
    assert.ok(calls.some((c) => c === "session abort --session managed-1"));
  });

  it("4. padAngleDeg 正确折算 0.5mm 细间距 QFN 侧边焊盘，消除假性 D004 误报并修正同器件提示", async () => {
    // 复现 TPS63070 VQFN-15：两个相邻侧边焊盘中心距 19.685 mil (0.5mm)，width=9.843, height=23.622, padAngle=270
    // 旋转 270° 后实际 X 向 23.622 mil、Y 向 9.843 mil，净间距 = 19.685 - 9.843 = 9.842 mil (> 6 mil)
    const qfnPcb: Eprj3PcbGeometry = {
      pcbName: "PCB1",
      relPath: "pcb/PCB1.epcb2",
      outline: {
        recordId: "outline1",
        widthMil: asPcbMil(2000),
        heightMil: asPcbMil(1400),
        bbox: { minX: 0, minY: 0, maxX: 2000, maxY: 1400 },
        polygon: []
      },
      components: [
        {
          recordId: "c1",
          designator: "U1",
          value: "TPS63070",
          footprintName: "VQFN-15",
          footprintUuid: "fp1",
          layerId: 1,
          isBottomLayer: false,
          locked: false,
          origin: pcbPoint(500, 500),
          angle: 0,
          bbox: { minX: 420, minY: 440, maxX: 580, maxY: 560 },
          pads: [
            {
              padId: "p5",
              number: "5",
              layerId: 1,
              local: pcbPoint(55, -20),
              pcbAt: pcbPoint(555, 480),
              width: asPcbMil(9.843),
              height: asPcbMil(23.622),
              padAngleDeg: 270,
              netName: "FB"
            },
            {
              padId: "p6",
              number: "6",
              layerId: 1,
              local: pcbPoint(55, -0.315),
              pcbAt: pcbPoint(555, 499.685),
              width: asPcbMil(9.843),
              height: asPcbMil(23.622),
              padAngleDeg: 270,
              netName: "GND"
            }
          ]
        }
      ],
      tracks: [],
      vias: [],
      hasBottomLayerComponents: false,
      warnings: []
    };

    const findingsOk = runLocalDrcGate({ projectName: "QfnTest", projectDir: ".", sheets: [], pcbs: [qfnPcb] });
    const d004Ok = findingsOk.filter((f) => f.code === "D004");
    assert.equal(d004Ok.length, 0, "旋转后的 0.5mm QFN 相邻焊盘实际间距 9.84mil，不应误报 D004");

    const tight = runLocalDrcGate({ projectName: "QfnTest", projectDir: ".", sheets: [], pcbs: [qfnPcb] },
      { minClearanceMil: 10 });
    assert.ok(tight.some((f) => f.code === "D004" && f.fixHint.includes("平移或重布无效")));

    // 验证当同器件焊盘确实重叠时，fixHint 不再荒谬地提示“拉开 U1 与 U1”
    const badPcb: Eprj3PcbGeometry = {
      ...qfnPcb,
      components: [
        {
          ...qfnPcb.components[0]!,
          pads: [
            { ...qfnPcb.components[0]!.pads[0]!, padAngleDeg: 0 },
            { ...qfnPcb.components[0]!.pads[1]!, padAngleDeg: 0 }
          ]
        }
      ]
    };
    const findingsBad = runLocalDrcGate({ projectName: "QfnBad", projectDir: ".", sheets: [], pcbs: [badPcb] });
    const d004Bad = findingsBad.find((f) => f.code === "D004");
    assert.ok(d004Bad, "确实重叠的同器件焊盘仍应报 D004");
    assert.ok(!d004Bad.fixHint.includes("拉开器件 'U1' 与 'U1'"));
    assert.ok(d004Bad.fixHint.includes("同器件 'U1' 内部焊盘几何重叠"));
  });

  it("5. policy-mode protectedSourceDirs 在 EDA Build 模式下硬拦截修改宿主源码/脚本", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lineda-p1-guard-"));
    try {
      const runtime = await startEdaTestRuntime(rootDir, [
        { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "allow-all" } },
        {
          id: "policy-mode",
          config: {
            rootDir,
            requireApprovalInBuild: false,
            protectedSourceDirs: ["src", "scripts", "package.json"]
          }
        }
      ]);
      const policy = runtime.getService(PolicyServiceKey);
      const mode = runtime.getService(ModeServiceKey);
      assert.equal(mode.getMode(), "build");

      const denySrc = await policy.evaluate("edit_file", { path: "src/eda/verify/local-drc.ts" });
      assert.equal(denySrc.decision, "deny");
      assert.ok(denySrc.reason?.includes("受宿主保护"));

      const denyScript = await policy.evaluate("write_file", { path: "scripts/pcb-reroute.ts" });
      assert.equal(denyScript.decision, "deny");

      const denyPkg = await policy.evaluate("edit_file", { path: "package.json" });
      assert.equal(denyPkg.decision, "deny");

      const allowProject = await policy.evaluate("write_file", { path: "boards/notes.md" });
      assert.equal(allowProject.decision, "allow");

      await runtime.shutdown();
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("6. 持久化 LCSC 几何缓存跨实例复用 + 贴片阻容搜索降噪 + eda_design_plan 自动回源 + eda_geometry_query(routing)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-p2-cache-"));
    try {
      // (a) 贴片阻容搜索排序：1206 MLCC 必须排在 470uF 电解电容 (U?) 前面
      const noisy: EdaLibraryDeviceItem[] = [
        {
          uuid: "elec-1",
          libraryUuid: "sys",
          name: "16V470UF",
          supplierId: "C9900014916",
          designatorPrefix: "U?",
          symbolUuid: "s1",
          symbolName: "16V470UF",
          footprintUuid: "f1",
          footprintName: "CAP-SMD_BD8.0-L8.3-W8.3-LS9.3-FD"
        },
        {
          uuid: "mlcc-1",
          libraryUuid: "sys",
          name: "CL31A226KAHNNNE",
          supplierId: "C12891",
          designatorPrefix: "C?",
          symbolUuid: "s2",
          symbolName: "CL31A226KAHNNNE",
          footprintUuid: "f2",
          footprintName: "C1206",
          description: "容值:22uF;额定电压:16V;封装:1206;"
        }
      ];
      const ranked = rankAndFilterLibraryItems(noisy, {
        query: "22uF 16V 1206",
        requireLcsc: true,
        limit: 4
      });
      assert.equal(ranked[0]?.supplierId, "C12891");
      assert.deepEqual(rankAndFilterLibraryItems(noisy.slice(0, 1), { requireLcsc: true, limit: 2 }), []);
      assert.equal(rankAndFilterLibraryItems(noisy.slice(0, 1), { requireLcsc: false, limit: 2 }).length, 1);

      // (b) 磁盘持久化缓存跨实例零 CLI 调用复用
      const cacheFile = join(dir, ".lineda", "cache", "lcsc-geometry-cache.json");
      let resolveInvokeCount = 0;
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          cliPath: "mock",
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "s1", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "v1", headless: false, openedAt: Date.now() }),
        invokeSession: async () => {
          resolveInvokeCount += 1;
          return {
            ok: true,
            value: {
              device: {
                uuid: "dev-tps",
                libraryUuid: "sys",
                name: "TPS63070RNMR",
                supplierId: "C109322",
                symbolName: "TPS63070RNMR",
                footprintName: "VQFN-15"
              },
              symbol: {
                pins: [
                  { number: "1", name: "VIN", x: -40, y: 10 },
                  { number: "2", name: "GND", x: -40, y: -10 }
                ]
              },
              footprint: {
                pads: [
                  { number: "1", x: -20, y: 0, width: 10, height: 24, padAngle: 270 },
                  { number: "2", x: 20, y: 0, width: 10, height: 24, padAngle: 270 }
                ]
              }
            }
          };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "s1", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const lib1 = createEdaLibraryService(mockCli, { cacheFilePath: cacheFile });
      const g1 = await lib1.resolveDeviceGeometry({ lcsc: "C109322" });
      assert.equal(resolveInvokeCount, 1);
      assert.equal(g1.pads[0]?.padAngleDeg, 270);

      // 模拟断点续跑新进程：新建 lib2，应直接命中磁盘缓存，resolveInvokeCount 不增加
      const lib2 = createEdaLibraryService(mockCli, { cacheFilePath: cacheFile });
      const g2 = lib2.getCachedGeometry?.({ lcsc: "C109322" });
      assert.ok(g2);
      assert.equal(g2.fromCache, true);
      assert.equal(g2.device.name, "TPS63070RNMR");
      assert.equal(resolveInvokeCount, 1);
      assert.equal(lib2.getCachedGeometry?.({ lcsc: "C109323", name: g2.device.name }), undefined);
      await assert.rejects(lib2.resolveDeviceGeometry({ lcsc: "C109323", name: g2.device.name }), /请求料号 C109323/);
      assert.equal(lib2.getCachedGeometry?.({ lcsc: "C109323" }), undefined);

      // (c) eda_geometry_query(detail='routing', net='VIN') 返回精确走线/过孔 ID
      const buildRes = await buildEprj3Project(
        dir,
        {
          projectName: "RoutingQueryTest",
          board: { widthMm: 30, heightMm: 20, layers: 2 },
          components: [{ ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" }],
          nets: { VIN: ["R1.1"], GND: ["R1.2"] },
          sch: {
            place: [{ ref: "R1", x: 200, y: 300 }],
            flags: [
              { kind: "power", net: "VIN", x: 160, y: 300 },
              { kind: "ground", net: "GND", x: 240, y: 300 }
            ],
            wires: [
              { net: "VIN", points: [[160, 300], [180, 300]] },
              { net: "GND", points: [[220, 300], [240, 300]] }
            ]
          },
          pcb: {
            place: [{ ref: "R1", xMil: 500, yMil: 400 }],
            tracks: [
              { net: "VIN", layer: "top", widthMil: 20, points: [[470, 400], [300, 400]] },
              { net: "GND", layer: "bottom", widthMil: 12, points: [[530, 400], [650, 400]] }
            ],
            vias: [{ net: "VIN", xMil: 300, yMil: 400, holeMil: 12, diameterMil: 24 }]
          }
        },
        { projectDir: "RoutingQueryTest", overwrite: true }
      );
      assert.equal(buildRes.ok, true);

      const runtime = await startEdaTestRuntime(dir, [
        { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "allow-all" } },
        { id: "policy-mode", config: { rootDir: dir, requireApprovalInBuild: false } },
        { id: "tools", config: {} }
      ], [
        { plugin: edaEprj3Plugin, config: { rootDir: dir } }
      ]);
      const exec = runtime.getService(ToolExecutorKey);
      const qOut = await exec.execute({
        id: "t1",
        name: "eda_geometry_query",
        rawArguments: JSON.stringify({ projectDir: "RoutingQueryTest", detail: "routing", net: "VIN" })
      });
      const parsed = JSON.parse(qOut.output) as {
        pcbs: { trackCount: number; viaCount: number; tracks: { id: string; net: string }[] }[];
      };
      assert.equal(parsed.pcbs[0]?.trackCount, 1);
      assert.equal(parsed.pcbs[0]?.viaCount, 1);
      assert.equal(parsed.pcbs[0]?.tracks[0]?.net, "VIN");
      assert.ok((parsed.pcbs[0]?.tracks[0]?.id.length ?? 0) > 0);
      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("7. eda_pcb_autoroute 支持 clearExisting、fanoutFinePitch 与 client_ultrafast 极速引擎桥接", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-p2-route-"));
    try {
      const invokedArgs: Record<string, unknown>[] = [];
      let sawStartAutoRouting = false;
      let sawFanout = false;
      let sawClearRouting = false;

      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          cliPath: "mock",
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "r1", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "v1", headless: false, openedAt: Date.now() }),
        invokeSession: async (_sid, code, opts) => {
          if (opts?.args) invokedArgs.push({ ...opts.args });
          if (code.includes("startAutoRouting")) sawStartAutoRouting = true;
          if (code.includes("pcb_Document.fanout")) sawFanout = true;
          if (code.includes("requireSuccess(\"clearRouting\"")) sawClearRouting = true;
          return {
            ok: true,
            value: {
              routed: true,
              saved: true,
              usedEngine: "ultra_fast",
              fanoutApplied: true,
              ratlinesRemaining: 0,
              beforeLines: 0,
              afterLines: 42
            }
          };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "r1", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const eprj3 = createEprj3EngineService(dir);
      const mfg = createEdaManufactureService(dir, mockCli, eprj3);
      await writeFile(join(dir, "dummy.txt"), "ok");

      const res = await mfg.runClientAutoRoute("dummy-proj", {
        strategy: "client_ultrafast",
        clearExisting: true,
        fanoutFinePitch: true,
        save: true
      });
      assert.equal(res.ok, true);
      assert.equal(res.strategy, "client_ultrafast");
      assert.equal(res.fanoutApplied, true);
      assert.equal(res.ratlinesRemaining, 0);
      assert.equal(res.tracksAdded, 42);
      assert.equal(sawStartAutoRouting, true);
      assert.equal(sawFanout, true);
      assert.equal(sawClearRouting, true);
      assert.equal(invokedArgs[0]?.["clearExisting"], true);
      assert.equal(invokedArgs[0]?.["fanoutFinePitch"], true);
      assert.equal(invokedArgs[0]?.["useUltraFast"], true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("8. eda_export_mfg 打开 PCB 后将 File base64 真实落盘并转码 UTF-16LE CSV，禁止虚假报告未落盘文件", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-v3-mfg-"));
    try {
      const spec: DesignSpec = {
        projectName: "MfgExportTest",
        board: { widthMm: 30, heightMm: 20, layers: 2 },
        components: [{ ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" }],
        nets: { SIG: ["R1.1"], GND: ["R1.2"] },
        sch: {
          place: [{ ref: "R1", x: 100, y: 200 }],
          wires: [],
          flags: []
        },
        pcb: {
          place: [{ ref: "R1", xMil: 500, yMil: 400 }],
          tracks: [],
          vias: []
        }
      };
      await buildEprj3Project(dir, spec, { projectDir: "MfgExportTest", overwrite: true });

      let capturedScript = "";
      const utf16Bom = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from("Designator\tComment\nR1\t10k\n", "utf16le")
      ]).toString("base64");

      const makeCli = (mode: "ok" | "all-fail"): JlcCliService => ({
        doctor: async () => ({
          ok: true,
          connected: true,
          cliPath: "mock",
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "m1", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "v1", headless: false, openedAt: Date.now() }),
        invokeSession: async (_sid, code) => {
          capturedScript = code;
          if (mode === "all-fail") {
            return { ok: true, value: { items: [], errors: ["gerber: fail", "bom: fail", "cpl: fail"] } };
          }
          return {
            ok: true,
            value: {
              items: [
                { key: "gerber", filename: "gerber.zip", base64: Buffer.from("PK\x03\x04zipdata").toString("base64") },
                { key: "bom", filename: "bom.csv", base64: utf16Bom }
              ],
              errors: ["cpl: 客户端返回空文件数据"]
            }
          };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "m1", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      });

      const eprj3 = createEprj3EngineService(dir);
      const mfgOk = createEdaManufactureService(dir, makeCli("ok"), eprj3);
      const resOk = await mfgOk.exportManufacturingPackage("MfgExportTest", {
        outDir: "out-ok",
        includeGerber: true,
        includeBom: true,
        includeCpl: true
      });
      assert.equal(resOk.ok, false, "缺少请求的 CPL 时返回部分导出失败");
      assert.deepEqual(resOk.missingArtifacts, ["cpl"]);
      assert.ok(capturedScript.includes("openAndActivateDoc(pcbs[0].uuid, 3)"), "必须先激活 PCB 文档");
      assert.equal(existsSync(join(dir, "out-ok", "gerber.zip")), true);
      assert.equal(existsSync(join(dir, "out-ok", "bom.csv")), true);
      assert.equal(existsSync(join(dir, "out-ok", "cpl.csv")), false, "失败的 CPL 绝不可虚假出现在磁盘或 exportedFiles");
      assert.ok(!resOk.exportedFiles.some((f) => f.endsWith("cpl.csv")));
      assert.ok(resOk.warnings.some((w) => w.includes("cpl: 客户端返回空文件数据")));
      const decodedBom = await readFile(join(dir, "out-ok", "bom.csv"), "utf-8");
      assert.ok(decodedBom.includes("Designator\tComment\nR1\t10k"), "UTF-16LE CSV 应已自动转码为 UTF-8");

      const mfgFail = createEdaManufactureService(dir, makeCli("all-fail"), eprj3);
      const resFail = await mfgFail.exportManufacturingPackage("MfgExportTest", {
        outDir: "out-fail",
        includeGerber: true,
        includeBom: true,
        includeCpl: true
      });
      assert.equal(resFail.ok, false, "客户端单项全部失败且 0 文件落盘时必须返回 ok=false");
      assert.ok(!resFail.exportedFiles.some((f) => f.endsWith("gerber.zip")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("9. eda_pcb_pour 默认清理同层旧铺铜防止叠加，netlist/sch_drc 显式激活原理图文档并等待一致", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-v3-pour-"));
    try {
      const scripts: Record<string, string> = {};
      const pourArgs: Record<string, unknown>[] = [];
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          cliPath: "mock",
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "p1", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "v1", headless: false, openedAt: Date.now() }),
        invokeSession: async (_sid, code, opts) => {
          if (code.includes("pcb_PrimitivePour.create")) {
            scripts["pour"] = code;
            if (opts?.args) pourArgs.push({ ...opts.args });
            return { ok: true, value: { rebuilt: true, removedPreviousCount: 2 } };
          }
          if (code.includes("getNetlistFile")) {
            scripts["netlist"] = code;
            return { ok: true, value: { raw: JSON.stringify({ components: {} }) } };
          }
          if (code.includes("sch_Drc.check")) {
            scripts["drc"] = code;
            return { ok: true, value: { passed: true, violations: [] } };
          }
          if (code.includes("pcb_Drc.checkDetailed")) {
            scripts["pcbDrc"] = code;
            return { ok: true, value: { state: "passed", violations: [] } };
          }
          return { ok: true, value: {} };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "p1", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const eprj3 = createEprj3EngineService(dir);
      const mfg = createEdaManufactureService(dir, mockCli, eprj3);

      const pourRes = await mfg.createAndRebuildPour("proj", {
        net: "GND",
        layers: [1, 2],
        outlineMil: [0, 0, 1000, 1000]
      });
      assert.equal(pourRes.ok, false, "仅有重建回执，没有图元 ID 与填充证据");
      assert.equal(pourRes.rebuilt, true);
      assert.equal(pourRes.removedPreviousCount, 2);
      assert.match(pourRes.message, /已清理 2 块同层旧铺铜/);
      assert.equal(pourArgs[0]?.["replaceExisting"], true);
      assert.ok(scripts["pour"]?.includes("pcb_PrimitivePour.delete(pid)"));

      await mfg.exportClientNetlist("proj");
      assert.ok(scripts["netlist"]?.includes("openAndActivateDoc(p.uuid, 1)"));
      assert.ok(scripts["netlist"]?.includes("waitForAllDocsConsistent"));
      assert.ok(scripts["netlist"]?.includes('getNetlistFile("sch", "EasyEDA")'));

      await mfg.runClientSchDrc("proj");
      assert.ok(scripts["drc"]?.includes("openAndActivateDoc(p.uuid, 1)"));
      assert.ok(scripts["drc"]?.includes("waitForAllDocsConsistent"));
      assert.ok(!scripts["drc"]?.includes("openAndActivateDoc(pcbs[0].uuid, 3)"));
      assert.equal((await mfg.runClientPcbDrc?.("proj"))?.ok, true);
      assert.ok(scripts["pcbDrc"]?.includes("openAndActivateDoc(pcbs[0].uuid, 3)"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("10. Layout Lint L010 排除 LED1/LDO1 等非电感位号误报，同时仍拦截竖直摆放的功率电感 L1", async () => {
    const geom = {
      projectName: "L010Test",
      projectDir: "/tmp/l010",
      sheets: [
        {
          schematicName: "SCH1",
          sheetName: "P1",
          relPath: "sch/SCH1/P1.esch2",
          components: [
            {
              recordId: "c-led1",
              designator: "LED1",
              value: "Green",
              deviceName: "LED_0603_G",
              symbolUuid: "sym-led",
              kind: "component" as const,
              origin: sheetPoint(100, 200),
              rotation: 90,
              isMirror: false,
              bbox: { minX: 90, minY: 180, maxX: 110, maxY: 220 },
              pins: [
                {
                  pinId: "p1",
                  number: "1",
                  name: "A",
                  local: sheetPoint(0, 20),
                  sheetAt: sheetPoint(100, 220),
                  rotation: 90,
                  length: 10
                },
                {
                  pinId: "p2",
                  number: "2",
                  name: "K",
                  local: sheetPoint(0, -20),
                  sheetAt: sheetPoint(100, 180),
                  rotation: 270,
                  length: 10
                }
              ]
            },
            {
              recordId: "c-l1",
              designator: "L1",
              value: "2.2uH",
              deviceName: "IND_6045",
              symbolUuid: "sym-ind",
              kind: "component" as const,
              origin: sheetPoint(300, 200),
              rotation: 90,
              isMirror: false,
              bbox: { minX: 290, minY: 180, maxX: 310, maxY: 220 },
              pins: [
                {
                  pinId: "p3",
                  number: "1",
                  name: "1",
                  local: sheetPoint(0, 20),
                  sheetAt: sheetPoint(300, 220),
                  rotation: 90,
                  length: 10
                },
                {
                  pinId: "p4",
                  number: "2",
                  name: "2",
                  local: sheetPoint(0, -20),
                  sheetAt: sheetPoint(300, 180),
                  rotation: 270,
                  length: 10
                }
              ]
            }
          ],
          wires: []
        }
      ],
      pcbs: []
    };
    const { lintFindings } = runErcAndLint(geom);
    const l010Targets = lintFindings.filter((f) => f.code === "L010").flatMap((f) => f.objects ?? []);
    assert.ok(l010Targets.includes("L1"), "竖直摆放的功率电感 L1 必须继续触发 L010");
    assert.ok(!l010Targets.includes("LED1"), "竖直摆放的 LED1 绝不可被 L010 误报为功率电感");
  });

  it("11. 器件库升级：剔除 C99xxxxxxx 伪编号、优先基础库+3D模型、批查接入 batchSearchDevices({uid:'lcsc'}) 与 lib_Footprint.get", async () => {
    assert.equal(isOfficialLcscId("C48567"), true);
    assert.equal(isOfficialLcscId("C25804"), true);
    assert.equal(isOfficialLcscId("C9900012345"), false, "社区伪编号 C99xxxxxxx 必须判定为非官方立创编号");
    assert.equal(isOfficialLcscId("C9912345"), false);

    const ranked = rankAndFilterLibraryItems(
      [
        {
          uuid: "pseudo",
          libraryUuid: "sys",
          name: "10k 0603",
          supplierId: "C990008888",
          symbolUuid: "s1",
          footprintUuid: "f1",
          footprintName: "R0603"
        },
        {
          uuid: "ext-no3d",
          libraryUuid: "sys",
          name: "10k 0603",
          supplierId: "C25804",
          symbolUuid: "s2",
          footprintUuid: "f2",
          footprintName: "R0603",
          isBasic: false,
          has3DModel: false
        },
        {
          uuid: "basic-3d",
          libraryUuid: "sys",
          name: "10k 0603",
          supplierId: "C25805",
          symbolUuid: "s3",
          footprintUuid: "f3",
          footprintName: "R0603",
          isBasic: true,
          has3DModel: true,
          model3dName: "R0603_3D"
        }
      ],
      { query: "10k 0603", requireLcsc: true, limit: 4 }
    );
    assert.equal(ranked.length, 2, "requireLcsc=true 时应自动剔除 C99xxxxxxx 社区伪编号");
    assert.equal(ranked[0]?.uuid, "basic-3d", "基础库 + 3D 模型器件应排在第一位");

    let sawBatchSearchApi = false;
    let sawFootprintGet3d = false;
    let capturedSearchArgs: Record<string, unknown> | undefined;
    let capturedBatchScript: string | undefined;
    let capturedSingleArgs: Record<string, unknown> | undefined;
    let capturedSingleScript: string | undefined;
    const mockCli: JlcCliService = {
      doctor: async () => ({
        ok: true,
        connected: true,
        cliPath: "mock",
        minRequiredVersion: "4.1.94",
        versionSatisfied: true,
        message: "ok"
      }),
      openHeadlessSession: async () => ({ sessionId: "l1", headless: true, openedAt: Date.now() }),
      attachOrOpenVisibleSession: async () => ({ sessionId: "v1", headless: false, openedAt: Date.now() }),
      invokeSession: async (_sid, code, opts) => {
        if (code.includes("batchSearchDevices") && code.includes("uid: 'lcsc'") && opts?.args?.["searchQueries"]) {
          sawBatchSearchApi = true;
          capturedSearchArgs = opts.args;
          capturedBatchScript = code;
          return {
            ok: true,
            value: [
              [
                {
                  uuid: "dev-diode",
                  libraryUuid: "sys",
                  name: "Bridge diode",
                  supplierId: "C25804",
                  designator: "D?",
                  symbolUuid: "sym-d",
                  symbolName: "DIODE",
                  footprintUuid: "fp-d0603",
                  footprintName: "D0603",
                  isBasic: true,
                  has3DModel: false
                },
                {
                  uuid: "dev-cap",
                  libraryUuid: "sys",
                  name: "100nF 0603",
                  supplierId: "C25805",
                  designator: "C?",
                  symbolUuid: "sym-c",
                  symbolName: "CAP",
                  footprintUuid: "fp-c0603",
                  footprintName: "C0603",
                  isBasic: false
                }
              ]
            ]
          };
        }
        if (code.includes("const { lcsc, query, preferBasic, limit, page } = __CLI__.args;")) {
          capturedSingleArgs = opts?.args;
          capturedSingleScript = code;
          return { ok: true, value: [] };
        }
        if (code.includes("lib_Footprint.get(")) {
          sawFootprintGet3d = true;
          return {
            ok: true,
            value: {
              device: {
                uuid: "dev-basic",
                libraryUuid: "sys",
                name: "RC0603FR-0710KL",
                supplierId: "C25804",
                symbolUuid: "sym-r",
                footprintUuid: "fp-r0603",
                footprintName: "R0603",
                has3DModel: true,
                model3dName: "R0603_STEP",
                model3dUuid: "m3d-001",
                isBasic: true
              },
              symbol: { pins: [{ number: "1", name: "1", x: -20, y: 0 }, { number: "2", name: "2", x: 20, y: 0 }] },
              footprint: { pads: [{ number: "1", x: -30, y: 0, width: 30, height: 35 }, { number: "2", x: 30, y: 0, width: 30, height: 35 }] }
            }
          };
        }
        return { ok: true, value: [] };
      },
      closeSession: async () => {},
      withHeadlessSession: async (_d, fn) => fn({ sessionId: "l1", headless: true, openedAt: Date.now() }),
      listActiveSessions: () => [],
      listRemoteSessions: async () => [],
      isLiveWatchEnabled: () => false,
      setLiveWatch: () => {},
      closeAllSessions: async () => 0,
      openVisiblePreview: async () => ({ ok: true, message: "ok" }),
      queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
    };

    const lib = createEdaLibraryService(mockCli);
    const batchRes = await lib.searchDevicesBatch!([{ query: "100nF 0603", preferBasic: true, limit: 4 }]);
    assert.equal(sawBatchSearchApi, true, "批量检索应走官方 batchSearchDevices({ uid: 'lcsc' }) 路径");
    const sq = capturedSearchArgs?.["searchQueries"] as Array<Record<string, unknown>> | undefined;
    assert.equal(sq?.[0]?.["preferBasic"], true);
    assert.equal(batchRes[0]?.items.length, 1, "不相关 basic 二极管应被被动器件闸门过滤");
    assert.equal(batchRes[0]?.items[0]?.uuid, "dev-cap", "合并后的有效电容应保留并排在首位");
    assert.ok(capturedBatchScript);
    const scriptOutput: unknown = await runInNewContext(
      `(async () => { ${capturedBatchScript} })()`,
      {
        __CLI__: { args: capturedSearchArgs },
        eda: {
          lib_LibrariesList: {
            getSystemLibraryUuid: async () => "sys",
            getAllLibrariesList: async () => []
          },
          lib_Device: {
            batchSearchDevices: async (args: { readonly queries: readonly { readonly wd: string }[] }) =>
              args.queries.map(({ wd }, index) => ({
                wd,
                devices: index === 0
                  ? [
                      {
                        uuid: "dev-diode",
                        name: "Bridge diode",
                        otherProperty: {
                          "Supplier Part": "C25804",
                          "JLCPCB Part Class": "basic",
                          "Designator": "D?"
                        },
                        symbolUuid: "sym-d",
                        symbolName: "DIODE",
                        footprintUuid: "fp-d0603",
                        footprintName: "D0603"
                      }
                    ]
                  : [
                        {
                          uuid: "dev-diode",
                          name: "Bridge diode",
                          supplierId: "C25804",
                          designator: "D?",
                          footprintName: "D0603"
                        },
                      {
                        uuid: "dev-cap",
                        name: "100nF 0603",
                        supplierId: "C25806",
                        designator: "C?",
                        symbolUuid: "sym-c",
                        footprintUuid: "fp-c0603",
                        footprintName: "C0603"
                      }
                    ]
              }))
          }
        }
      }
    );
    assert.ok(Array.isArray(scriptOutput));
    const merged = scriptOutput[0];
    assert.ok(Array.isArray(merged));
    assert.equal(merged.length, 2, "basic 与原始查询结果应合并，并按器件去重");
    assert.ok(typeof merged[0] === "object" && merged[0] !== null && "uuid" in merged[0]);
    assert.ok(typeof merged[1] === "object" && merged[1] !== null && "uuid" in merged[1]);
    const rankedBatch = rankAndFilterLibraryItems(merged as EdaLibraryDeviceItem[], {
      query: "100nF 0603", requireLcsc: true, limit: 4
    });
    assert.equal(rankedBatch.length, 1);
    assert.equal(rankedBatch[0]?.uuid, "dev-cap", "basic 二极管不得覆盖原始查询的电容结果");

    await lib.searchDevices({ query: "100nF 0603", preferBasic: true });
    assert.ok(capturedSingleScript);
    const singleOutput: unknown = await runInNewContext(
      `(async () => { ${capturedSingleScript} })()`,
      {
        __CLI__: { args: capturedSingleArgs },
        eda: {
          lib_LibrariesList: {
            getSystemLibraryUuid: async () => "sys",
            getAllLibrariesList: async () => []
          },
          lib_Device: {
            batchSearchDevices: async (args: { readonly queries: readonly { readonly wd: string }[] }) =>
              args.queries.map(({ wd }, index) => ({
                wd,
                devices: index === 0
                  ? [
                      {
                        uuid: "dev-diode",
                        name: "Bridge diode",
                        otherProperty: {
                          "Supplier Part": "C25804",
                          "JLCPCB Part Class": "basic",
                          "Designator": "D?"
                        },
                        footprintName: "D0603"
                      }
                    ]
                  : [
                        { uuid: "dev-diode", name: "Bridge diode", supplierId: "C25804", designator: "D?", footprintName: "D0603" },
                      { uuid: "dev-cap", name: "100nF 0603", supplierId: "C25806", designator: "C?", footprintName: "C0603" }
                    ]
              }))
          }
        }
      }
    );
    assert.ok(Array.isArray(singleOutput));
    assert.equal(singleOutput.length, 2, "单条搜索也应合并 basic 与原始查询，并按器件去重");
    assert.ok(typeof singleOutput[0] === "object" && singleOutput[0] !== null && "uuid" in singleOutput[0]);
    assert.ok(typeof singleOutput[1] === "object" && singleOutput[1] !== null && "uuid" in singleOutput[1]);
    const rankedSingle = rankAndFilterLibraryItems(singleOutput as EdaLibraryDeviceItem[], {
      query: "100nF 0603", requireLcsc: true, limit: 4
    });
    assert.equal(rankedSingle.length, 1);
    assert.equal(rankedSingle[0]?.uuid, "dev-cap");

    const geom = await lib.resolveDeviceGeometry({ lcsc: "C25804" });
    assert.equal(sawFootprintGet3d, true, "resolveDeviceGeometry 应调用 lib_Footprint.get 检查 model3D");
    assert.equal(geom.device.has3DModel, true);
    assert.equal(geom.device.model3dName, "R0603_STEP");
    assert.equal(geom.device.model3dUuid, "m3d-001");
  });

  it("12. eda_export_mfg 支持原生原理图 PDF/SVG、PCB 矢量 PDF、3D STEP 与 iBOM 导出落盘", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-native-exp-"));
    try {
      const spec: DesignSpec = {
        projectName: "NativeExpTest",
        board: { widthMm: 30, heightMm: 20, layers: 2 },
        components: [{ ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" }],
        nets: { SIG: ["R1.1"], GND: ["R1.2"] },
        sch: { place: [{ ref: "R1", x: 100, y: 200 }], wires: [], flags: [] },
        pcb: { place: [{ ref: "R1", xMil: 500, yMil: 400 }], tracks: [], vias: [] }
      };
      await buildEprj3Project(dir, spec, { projectDir: "NativeExpTest", overwrite: true });

      let capturedCode = "";
      const capturedBatches: Array<Record<string, unknown> | undefined> = [];
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          cliPath: "mock",
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "e1", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "v1", headless: false, openedAt: Date.now() }),
        invokeSession: async (_sid, code, opts) => {
          capturedCode = code;
          capturedBatches.push(opts?.args);
          const a = opts?.args ?? {};
          const items = [
            ...(a["includeGerber"] ? [{ key: "gerber", filename: "gerber.zip", base64: Buffer.from("PK\x03\x04g").toString("base64") }] : []),
            ...(a["includePcbPdf"] ? [{ key: "pcbPdf", filename: "pcb_layout.pdf", base64: Buffer.from("%PDF-1.4 pcb").toString("base64") }] : []),
            ...(a["includeStep3d"] ? [{ key: "step3d", filename: "board_3d.step", base64: Buffer.from("ISO-10303-21;").toString("base64") }] : []),
            ...(a["includeIbom"] ? [{ key: "ibom", filename: "ibom.html", base64: Buffer.from("<html>ibom</html>").toString("base64") }] : []),
            ...(a["includeSchPdf"] ? [{ key: "schPdf", filename: "schematic.pdf", base64: Buffer.from("%PDF-1.4 sch").toString("base64") }] : []),
            ...(a["includeSchSvg"] ? [{ key: "schSvg", filename: "schematic_svg.svg", base64: Buffer.from("<svg/>").toString("base64") }] : [])
          ];
          return {
            ok: true,
            value: { items, errors: [] }
          };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "e1", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const eprj3 = createEprj3EngineService(dir);
      const mfg = createEdaManufactureService(dir, mockCli, eprj3);
      const options = {
        includeGerber: true,
        includeBom: false,
        includeCpl: false,
        includePcbPdf: true,
        includeStep3d: true,
        includeIbom: true,
        includeSchPdf: true,
        includeSchSvg: true
      };
      const res = await mfg.exportManufacturingPackage("NativeExpTest", { ...options, outDir: "all-out" });

      assert.equal(res.ok, true);
      assert.ok(capturedCode.includes("getPdfFile"));
      assert.ok(capturedCode.includes("get3DFile"));
      assert.ok(capturedCode.includes("getInteractiveBomFile"));
      assert.ok(capturedCode.includes("getExportDocumentFile"));
      assert.ok(capturedCode.includes("getSvgFile"));
      assert.ok(capturedBatches.some((b) => b?.["includePcbPdf"] === true));
      assert.ok(capturedBatches.some((b) => b?.["includeStep3d"] === true));
      assert.ok(capturedBatches.some((b) => b?.["includeSchPdf"] === true));
      assert.ok(capturedBatches.length >= 4, "核心制板包与 PDF/3D 应分批导出，避免重型渲染超时拖垮核心文件");
      for (const f of ["gerber.zip", "pcb_layout.pdf", "board_3d.step", "ibom.html", "schematic.pdf", "schematic_svg.svg"]) {
        assert.equal(existsSync(join(dir, "all-out", f)), true, `期望落盘文件 ${f}`);
      }
      const archived = await mfg.exportManufacturingPackage("NativeExpTest", options);
      assert.equal(archived.ok, true);
      for (const file of ["sch/exports/schematic.pdf", "sch/exports/schematic_svg.svg", "pcb/exports/gerber.zip",
        "pcb/exports/pcb_layout.pdf", "pcb/exports/board_3d.step", "bom/ibom.html"]) {
        assert.equal(existsSync(join(dir, "output", "NativeExpTest", file)), true, file);
      }

      // 验证超过单次 IPC 8MB 上限的大文件（如 3D STEP / iBOM）经 chunkId 自动分片拉取并完整落盘
      const bigPayload = Buffer.from("ISO-10303-21;CHUNKED-STEP-BODY-END;").toString("base64");
      const chunkCalls: number[] = [];
      let truncateChunk = false;
      const chunkCli: JlcCliService = {
        ...mockCli,
        invokeSession: async (_sid, code, opts) => {
          if (code.includes("__LINEDA_MFG_CHUNKS__") && opts?.args?.["chunkId"]) {
            const off = Number(opts.args["offset"] ?? 0);
            const len = Number(opts.args["length"] ?? 4_000_000);
            chunkCalls.push(off);
            return { ok: true, value: { slice: bigPayload.slice(off, off + len - Number(truncateChunk)), totalLength: bigPayload.length } };
          }
          return {
            ok: true,
            value: {
              items: [{ key: "step3d", filename: "board_3d.step", chunkId: "mfg_chunk_1", totalLength: bigPayload.length }],
              errors: []
            }
          };
        }
      };
      const mfgChunk = createEdaManufactureService(dir, chunkCli, eprj3);
      const resChunk = await mfgChunk.exportManufacturingPackage("NativeExpTest", {
        outDir: "chunk-out",
        includeGerber: false,
        includeBom: false,
        includeCpl: false,
        includeStep3d: true
      });
      assert.equal(resChunk.ok, true);
      assert.ok(chunkCalls.length >= 1, "chunkId 项目必须通过分片脚本拉取");
      truncateChunk = true;
      const truncated = await mfgChunk.exportManufacturingPackage("NativeExpTest", {
        outDir: "truncated-out", includeGerber: false, includeBom: false, includeCpl: false, includeStep3d: true
      });
      assert.equal(truncated.ok, false);
      assert.deepEqual(truncated.missingArtifacts, ["step3d"]);
      assert.equal(existsSync(join(dir, "truncated-out", "board_3d.step")), false);
      const chunkText = await readFile(join(dir, "chunk-out", "board_3d.step"), "utf-8");
      assert.equal(chunkText, "ISO-10303-21;CHUNKED-STEP-BODY-END;");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("13. patcher.ts 增量移动/改属性必须写回完整合并对象，delete_record 强制使用原记录真实类型（防小写 track/via 污染）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-patch-fullbody-"));
    try {
      const spec: DesignSpec = {
        projectName: "PatchIntegrityTest",
        board: { widthMm: 30, heightMm: 20, layers: 2 },
        components: [{ ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" }],
        nets: { SIG: ["R1.1"], GND: ["R1.2"] },
        sch: { place: [{ ref: "R1", x: 100, y: 200 }], wires: [], flags: [] },
        pcb: {
          place: [{ ref: "R1", xMil: 500, yMil: 400 }],
          tracks: [{ net: "SIG", layer: "top", widthMil: 10, points: [[500, 400], [600, 400]] }],
          vias: [{ net: "GND", xMil: 650, yMil: 450, holeMil: 12, diameterMil: 24 }]
        }
      };
      await buildEprj3Project(dir, spec, { projectDir: "PatchIntegrityTest", overwrite: true });
      const eprj3 = createEprj3EngineService(dir);
      const geomBefore = await eprj3.queryGeometry("PatchIntegrityTest");
      const pcb = geomBefore.pcbs[0]!;
      const sheet = geomBefore.sheets[0]!;
      const trackId = pcb.tracks[0]!.recordId;
      const viaId = pcb.vias[0]!.recordId;

      await applyEprj3Patch(dir, "PatchIntegrityTest", [
        { op: "move_pcb_component", ref: "R1", xMil: 720, yMil: 520, angle: 90 },
        { op: "move_sch_component", ref: "R1", x: 150, y: 250, rotation: 90 },
        { op: "update_attr", fileRelPath: sheet.relPath, ref: "R1", key: "Value", value: "4.7k" },
        // 故意传入 LLM 常见的小写别名 track / via，验证 patcher 强制归一为 LINE / VIA
        { op: "delete_record", fileRelPath: pcb.relPath, recordType: "track", recordId: trackId },
        { op: "delete_record", fileRelPath: pcb.relPath, recordType: "via", recordId: viaId }
      ]);

      const rawPcb = await readFile(join(dir, "PatchIntegrityTest", pcb.relPath), "utf-8");
      const pcbLines = rawPcb.trim().split(/\r?\n/);
      const lastCompLine = [...pcbLines].reverse().find((l) => l.includes('"type":"COMPONENT"'));
      assert.ok(lastCompLine, "应追加 COMPONENT 更新记录");
      const bodyStr = lastCompLine!.slice(lastCompLine!.indexOf("||") + 2).replace(/\|$/, "");
      const bodyObj = JSON.parse(bodyStr) as Record<string, unknown>;
      assert.equal(bodyObj["x"], 720);
      assert.equal(bodyObj["y"], 520);
      assert.equal(bodyObj["angle"], 90);
      assert.ok(bodyObj["layerId"] !== undefined, "move_pcb_component 必须保留 layerId 等原始字段，禁止残缺覆盖");
      assert.ok(bodyObj["footprint"] !== undefined || bodyObj["attrs"] !== undefined, "move_pcb_component 必须保留封装/属性引用");

      assert.ok(!rawPcb.includes('"type":"track"'), "绝不可向 .epcb2 写入小写 track 墓碑记录");
      assert.ok(!rawPcb.includes('"type":"via"'), "绝不可向 .epcb2 写入小写 via 墓碑记录");
      assert.ok(rawPcb.includes(`"type":"LINE"`) && rawPcb.includes(`"id":"${trackId}"`), "删走线必须写出 LINE 墓碑");
      assert.ok(rawPcb.includes(`"type":"VIA"`) && rawPcb.includes(`"id":"${viaId}"`), "删过孔必须写出 VIA 墓碑");

      const rawSch = await readFile(join(dir, "PatchIntegrityTest", sheet.relPath), "utf-8");
      const schLines = rawSch.trim().split(/\r?\n/);
      const lastAttrLine = [...schLines].reverse().find((l) => l.includes('"type":"ATTR"'));
      assert.ok(lastAttrLine);
      const attrBody = JSON.parse(lastAttrLine!.slice(lastAttrLine!.indexOf("||") + 2).replace(/\|$/, "")) as Record<string, unknown>;
      assert.equal(attrBody["value"], "4.7k");
      assert.ok(typeof attrBody["parentId"] === "string" && attrBody["parentId"].length > 0, "update_attr 必须保留 parentId/key");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("14. 原理图美学与布线细节优化：LED限流电阻自动竖直、IC顶脚不横穿本体拉地线、过孔默认24mil满足JLCPCB规则", () => {
    // 1. LED 限流电阻 R5（VOUT_5V <-> LED_A）应自动竖直摆放（rotation=90/270），不再水平导致导线穿体
    // 2. 多脚 IC 左右顶部水平脚（U1.1 & U1.15 均接 GND）不得拉直线横穿 IC 顶边
    const spec: DesignSpec = {
      projectName: "SchAestheticsTest",
      board: { widthMm: 40, heightMm: 30, layers: 2 },
      components: [
        {
          ref: "U1",
          value: "IC",
          symbol: "IC",
          footprint: "SOIC8",
          customPins: [
            { number: "1", name: "PS_SYNC", x: -40, y: 20, rotation: 180, length: 10 },
            { number: "2", name: "VOUT", x: -40, y: -20, rotation: 180, length: 10 },
            { number: "15", name: "VSEL", x: 40, y: 20, rotation: 0, length: 10 },
            { number: "14", name: "VIN", x: 40, y: -20, rotation: 0, length: 10 }
          ]
        },
        { ref: "R5", value: "1k", symbol: "RES", footprint: "R0603" },
        { ref: "LED1", value: "Green", symbol: "LED", footprint: "LED0603" }
      ],
      nets: {
        VOUT_5V: ["U1.2", "R5.1"],
        LED_A: ["R5.2", "LED1.1"],
        GND: ["U1.1", "U1.15", "LED1.2"],
        VIN: ["U1.14"]
      },
      sch: {
        autoWire: true,
        place: [
          { ref: "U1", x: 300, y: 400, rotation: 0 },
          { ref: "R5", x: 520, y: 420, rotation: 0 },
          { ref: "LED1", x: 520, y: 340, rotation: 270 }
        ],
        wires: [],
        flags: []
      },
      pcb: { place: [] }
    };
    const wired = autoWireSchematic(spec);
    const r5Place = wired.sch.place.find((p) => p.ref === "R5");
    assert.ok(r5Place && (r5Place.rotation === 90 || r5Place.rotation === 270), `R5 应自动转为竖直摆放，实际 rot=${r5Place?.rotation}`);

    // 验证不存在横穿 U1 顶边 (x=260..340, y=420) 的 GND 导线
    const crossesIcTop = wired.sch.wires.some((w) => {
      for (let i = 0; i + 1 < w.points.length; i += 1) {
        const [x1, y1] = w.points[i]!;
        const [x2, y2] = w.points[i + 1]!;
        if (Math.abs(y1 - 420) <= 1 && Math.abs(y2 - 420) <= 1) {
          if (Math.min(x1, x2) < 300 && Math.max(x1, x2) > 300) return true;
        }
      }
      return false;
    });
    assert.equal(crossesIcTop, false, "U1.1 与 U1.15 水平地脚不得拉直线横穿 U1 顶部本体");

    // 3. autoRoutePcbGeometry 过孔默认 24mil 外径，并支持 viaDiameterMil/viaHoleMil 覆盖
    const pcbWithEp: Eprj3PcbGeometry = {
      pcbName: "PCB1",
      relPath: "pcb/PCB1.epcb2",
      outline: {
        recordId: "out1",
        widthMil: asPcbMil(1000),
        heightMil: asPcbMil(800),
        bbox: { minX: 0, minY: 0, maxX: 1000, maxY: 800 },
        polygon: [pcbPoint(0, 0), pcbPoint(1000, 0), pcbPoint(1000, 800), pcbPoint(0, 800)]
      },
      components: [
        {
          recordId: "u1",
          designator: "U1",
          value: "IC",
          footprintName: "QFN",
          footprintUuid: "fp-qfn",
          layerId: 1,
          isBottomLayer: false,
          origin: pcbPoint(500, 400),
          angle: 0,
          locked: false,
          bbox: { minX: 430, minY: 330, maxX: 570, maxY: 470 },
          pads: [
            { padId: "p1", number: "1", layerId: 1, local: pcbPoint(-60, 0), pcbAt: pcbPoint(440, 400), width: asPcbMil(20), height: asPcbMil(10), netName: "VIN" },
            { padId: "p2", number: "2", layerId: 1, local: pcbPoint(-60, 20), pcbAt: pcbPoint(440, 420), width: asPcbMil(20), height: asPcbMil(10), netName: "SW" },
            { padId: "p3", number: "3", layerId: 1, local: pcbPoint(60, 0), pcbAt: pcbPoint(560, 400), width: asPcbMil(20), height: asPcbMil(10), netName: "VOUT" },
            { padId: "p4", number: "4", layerId: 1, local: pcbPoint(60, 20), pcbAt: pcbPoint(560, 420), width: asPcbMil(20), height: asPcbMil(10), netName: "FB" },
            { padId: "ep", number: "EP", layerId: 1, local: pcbPoint(0, 0), pcbAt: pcbPoint(500, 400), width: asPcbMil(90), height: asPcbMil(90), netName: "GND" }
          ]
        }
      ],
      tracks: [],
      vias: [],
      hasBottomLayerComponents: false,
      warnings: []
    };
    const rDefault = autoRoutePcbGeometry(pcbWithEp);
    assert.ok(rDefault.vias.length > 0);
    assert.equal(rDefault.vias[0]?.diameterMil, 24, "默认过孔外径必须为 24 mil 以原生满足 JLCPCB 最小 24 mil 规则");
    assert.equal(rDefault.vias[0]?.holeMil, 12);

    const rCustom = autoRoutePcbGeometry(pcbWithEp, { viaHoleMil: 14, viaDiameterMil: 28 });
    assert.equal(rCustom.vias[0]?.diameterMil, 28);
    assert.equal(rCustom.vias[0]?.holeMil, 14);
  });

  it("15. 离线 geometry.ts 无缝识别原生 _NETLABEL_ 属性原子并消除 E004 假悬空告警", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-netlabel-geom-"));
    try {
      const spec: DesignSpec = {
        projectName: "NetLabelTest",
        board: { widthMm: 30, heightMm: 20, layers: 2 },
        components: [
          { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
          { ref: "R2", value: "10k", symbol: "RES", footprint: "R0603" }
        ],
        nets: { GND: ["R1.1", "R2.2"] },
        sch: {
          autoWire: false,
          place: [
            { ref: "R1", x: 200, y: 300, rotation: 0 },
            { ref: "R2", x: 500, y: 300, rotation: 0 }
          ],
          wires: [
            { net: "GND", points: [[160, 300], [180, 300]] },
            { net: "GND", points: [[520, 300], [540, 300]] }
          ],
          flags: [
            { kind: "ground", net: "GND", x: 160, y: 300 },
            { kind: "ground", net: "GND", x: 540, y: 300 }
          ]
        },
        pcb: { place: [{ ref: "R1", xMil: 300, yMil: 300 }, { ref: "R2", xMil: 600, yMil: 300 }] }
      };
      const built = await buildEprj3Project(dir, spec, { projectDir: "NetLabelTest", overwrite: true });
      assert.equal(built.ok, true, JSON.stringify(built.plan));
      const preLoaded = await loadEprj3Project(dir, "NetLabelTest");
      // 模拟客户端 addNetLabel：两条无 NET 属性的短导线 + 端点上的原生 _NETLABEL_ ATTR 原子
      const sheetPath = join(built.projectDir, preLoaded.sheets[0]!.relPath);
      const appendLines = [
        serializeV3LogRecord(
          { type: "WIRE", ticket: 9001, id: "w_nl1" },
          { line: [[220, 300, 250, 300]] }
        ),
        serializeV3LogRecord(
          { type: "WIRE", ticket: 9002, id: "w_nl2" },
          { line: [[450, 300, 480, 300]] }
        ),
        serializeV3LogRecord(
          { type: "ATTR", ticket: 9003, id: "nl1" },
          { key: "_NETLABEL_", value: "FB_SIG", x: 250, y: 300, parentId: "" }
        ),
        serializeV3LogRecord(
          { type: "ATTR", ticket: 9004, id: "nl2" },
          { key: "_NETLABEL_", value: "FB_SIG", x: 450, y: 300, parentId: "" }
        )
      ].join("\n");
      const orig = await readFile(sheetPath, "utf8");
      await writeFile(sheetPath, `${orig.trimEnd()}\n${appendLines}\n`, "utf8");

      const loaded = await loadEprj3Project(dir, "NetLabelTest");
      const geom = extractProjectGeometry(loaded);
      const sheet = geom.sheets[0]!;
      const portAnchors = sheet.components.filter((c) => c.kind === "port" && c.globalNet === "FB_SIG");
      assert.equal(portAnchors.length, 2, "两个 _NETLABEL_ 应被提取为 port 网络锚点");
      const fbWires = sheet.wires.filter((w) => w.netName === "FB_SIG");
      assert.equal(fbWires.length, 2, "两条短导线应自动继承落在其线段上的 _NETLABEL_ 网络名");

      const fmtFindings = runFormatGate(loaded, geom);
      const f002 = fmtFindings.filter((f) => f.code === "F002");
      assert.equal(f002.length, 0, "虚拟 _NETLABEL_ 锚点不应误报 F002 缺少嵌入符号");

      const { ercFindings } = runErcAndLint(geom);
      const e004 = ercFindings.filter((f) => f.code === "E004");
      assert.equal(e004.length, 0, "带 _NETLABEL_ 的短导线端点不应误报 E004 悬空导线");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("16. exportManufacturingPackage 同指纹增量合并缓存、可选 pcbPdf 失败不阻塞交付，并自动审计 BOM 零库存/无库存预警", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-mfg-merge-"));
    try {
      const spec: DesignSpec = {
        projectName: "MfgMergeTest",
        board: { widthMm: 30, heightMm: 20, layers: 2 },
        components: [{ ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" }],
        nets: { VCC: ["R1.1"], GND: ["R1.2"] },
        sch: {
          autoWire: false,
          place: [{ ref: "R1", x: 300, y: 300, rotation: 0 }],
          wires: [
            { net: "VCC", points: [[260, 300], [280, 300]] },
            { net: "GND", points: [[320, 300], [340, 300]] }
          ],
          flags: [
            { kind: "power", net: "VCC", x: 260, y: 300 },
            { kind: "ground", net: "GND", x: 340, y: 300 }
          ]
        },
        pcb: { place: [{ ref: "R1", xMil: 500, yMil: 400 }] }
      };
      const built = await buildEprj3Project(dir, spec, { projectDir: "MfgMergeTest", overwrite: true });
      assert.equal(built.ok, true);

      const bomTsv = [
        "No.\tQuantity\tComment\tDesignator\tFootprint\tValue\tSupplier Part\tLCSC Stock\tAdd into BOM",
        "1\t1\t10uF\tC1\tC0805\t10uF\tC15850\t71470\tyes",
        "2\t1\t10nF\tC7\tC0603\t10nF\tC57112\t0\tyes",
        "3\t2\tTLC555QDRG4\tU2,U3\tSOIC-8\t\tC7707\t\tyes",
        "4\t1\tDNP\tR99\tR0603\t0R\tC00000\t0\tno"
      ].join("\n");
      const bomAudit = auditExportedBomStock(bomTsv);
      assert.equal(bomAudit.length, 2);
      assert.match(bomAudit[0] ?? "", /C7 \(10nF, C57112\)/);
      assert.doesNotMatch(bomAudit[0] ?? "", /R99/);
      assert.match(bomAudit[1] ?? "", /U2,U3 \(TLC555QDRG4, C7707\)/);

      const bomUtf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(bomTsv, "utf16le")]);
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          cliPath: "mock",
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "s-merge", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "v-merge", headless: false, openedAt: Date.now() }),
        invokeSession: async (_sid, _script, opts) => {
          const a = (opts?.args ?? {}) as Record<string, unknown>;
          if (a["includePcbPdf"]) {
            return { ok: false, error: { code: "TIMEOUT", message: "invoke timed out after 180000ms" } };
          }
          const items: Array<{ key: string; filename: string; base64: string }> = [];
          if (a["includeGerber"]) items.push({ key: "gerber", filename: "gerber.zip", base64: Buffer.from("PK-gerber").toString("base64") });
          if (a["includeBom"]) items.push({ key: "bom", filename: "bom.csv", base64: bomUtf16.toString("base64") });
          if (a["includeCpl"]) items.push({ key: "cpl", filename: "cpl.csv", base64: Buffer.from("Designator,X,Y\nR1,10,10").toString("base64") });
          return { ok: true, value: { items, errors: [] } };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "s-merge", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const eprj3 = createEprj3EngineService(dir);
      const verify = createEdaVerifyService(dir);
      const mfg = createEdaManufactureService(dir, mockCli, eprj3);
      const wf = createEdaWorkflowService({ eprj3, verify, manufacture: mfg });

      // 第 1 次导出核心制板包（成功）
      const expCore = await mfg.exportManufacturingPackage("MfgMergeTest", {
        includeGerber: true,
        includeBom: true,
        includeCpl: true
      });
      assert.equal(expCore.ok, true);
      assert.ok(expCore.warnings.some((w) => w.includes("C7 (10nF, C57112)")), "导出 BOM 时应自动产出 0 库存预警");

      // 第 2 次单独补导可选 pcbPdf（模拟 180s 超时）
      const expPdf = await mfg.exportManufacturingPackage("MfgMergeTest", {
        includeGerber: false,
        includeBom: false,
        includeCpl: false,
        includePcbPdf: true
      });
      assert.equal(expPdf.ok, false);
      assert.deepEqual(expPdf.missingArtifacts, ["pcbPdf"]);

      // 缓存应保留第 1 次已验证的 gerber/bom/cpl
      const cached = await mfg.getLastManufacturingExport?.("MfgMergeTest");
      assert.ok(cached?.nativeArtifacts?.["gerber"]);
      assert.ok(cached?.nativeArtifacts?.["bom"]);
      assert.ok(cached?.nativeArtifacts?.["cpl"]);

      // 交付报告不应被可选 pcbPdf 缺失阻塞，且应把可选缺项和 BOM 库存预警写入待复核项
      const report = await wf.generateDeliveryReport("MfgMergeTest", {
        designSpec: spec,
        runClientChecks: false,
        requireManufacturingArtifacts: true
      });
      assert.ok(!(report.blockers ?? []).includes("当前版本制造产物不完整"), `可选 pcbPdf 不应阻塞交付: ${JSON.stringify(report.blockers)}`);
      assert.ok(report.pendingChecks?.some((p) => p.includes("pcbPdf")), "缺失的可选 pcbPdf 应记入 pendingChecks");
      assert.ok(report.pendingChecks?.some((p) => p.includes("BOM 库存预警")), "BOM 0 库存预警应透传到交付报告");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("17. MSOP-8-EP (65×65 mil) 自动配置 2×2 散热过孔阵列，紧邻侧脚受限时兜底中心单孔", () => {
    const mkBoard = (epSize: number, sidePinX: number): Eprj3PcbGeometry => ({
      pcbName: "EpArrayBoard",
      relPath: "pcb/PCB1.epcb2",
      outline: {
        recordId: "o1",
        widthMil: asPcbMil(1200),
        heightMil: asPcbMil(900),
        bbox: { minX: 0, maxX: 1200, minY: 0, maxY: 900 },
        polygon: []
      },
      components: [
        {
          recordId: "u1",
          designator: "U1",
          value: "TP4056",
          footprintName: "MSOP-8-EP",
          footprintUuid: "fp_u1",
          origin: pcbPoint(500, 450),
          angle: 0,
          layerId: 1,
          isBottomLayer: false,
          locked: false,
          bbox: { minX: 430, maxX: 570, minY: 380, maxY: 520 },
          pads: [
            { padId: "ep", number: "EP", netName: "GND", layerId: 1, local: pcbPoint(0, 0), pcbAt: pcbPoint(500, 450), width: asPcbMil(epSize), height: asPcbMil(epSize) },
            { padId: "p1", number: "1", netName: "VBUS", layerId: 1, local: pcbPoint(-sidePinX, -30), pcbAt: pcbPoint(500 - sidePinX, 420), width: asPcbMil(20), height: asPcbMil(14) },
            { padId: "p2", number: "2", netName: "PROG", layerId: 1, local: pcbPoint(-sidePinX, -10), pcbAt: pcbPoint(500 - sidePinX, 440), width: asPcbMil(20), height: asPcbMil(14) },
            { padId: "p3", number: "3", netName: "BAT", layerId: 1, local: pcbPoint(sidePinX, -10), pcbAt: pcbPoint(500 + sidePinX, 440), width: asPcbMil(20), height: asPcbMil(14) },
            { padId: "p4", number: "4", netName: "CE", layerId: 1, local: pcbPoint(sidePinX, 10), pcbAt: pcbPoint(500 + sidePinX, 460), width: asPcbMil(20), height: asPcbMil(14) }
          ]
        }
      ],
      tracks: [],
      vias: [],
      hasBottomLayerComponents: false,
      warnings: []
    });

    const msop = autoRoutePcbGeometry(mkBoard(65, 80));
    assert.equal(msop.thermalViasAdded, 4, "65×65 mil MSOP-8-EP 应自动打 2×2 散热过孔阵列");
    const tight = autoRoutePcbGeometry(mkBoard(52, 42));
    assert.equal(tight.thermalViasAdded, 1, "阵列四角受两侧信号引脚净距阻挡时应兜底打 1 颗中心散热过孔");
  });

  it("18. app_notes 555 呼吸灯参考电路修正为单 CMOS 555 线性呼吸驱动与 100kΩ 下拉", () => {
    const notes = formatDesignRules("app_notes");
    assert.match(notes, /R_A=10k、R_B=470k、C=10uF/);
    assert.match(notes, /66\.7kΩ/);
    assert.match(notes, /线性呼吸/);
    assert.match(notes, /100kΩ/);
    assert.doesNotMatch(notes, /并经 1MΩ 接地/);
  });

  it("19. 器件库排序压低停产/车规冷门后缀（如 TLC555QDRG4），并为带耐压/精度修饰的无源件自动开启 preferBasic", async () => {
    const candidates: EdaLibraryDeviceItem[] = [
      {
        uuid: "u-qdrg4",
        libraryUuid: "sys",
        name: "TLC555QDRG4",
        manufacturerPart: "TLC555QDRG4",
        supplierId: "C7707",
        symbolUuid: "s1",
        footprintUuid: "f1",
        footprintName: "SOIC-8",
        description: "CMOS 555 Timer"
      },
      {
        uuid: "u-nrnd",
        libraryUuid: "sys",
        name: "TLC555CDR",
        manufacturerPart: "TLC555CDR",
        supplierId: "C99999",
        symbolUuid: "s2",
        footprintUuid: "f2",
        footprintName: "SOIC-8",
        description: "CMOS 555 Timer (NRND 不推荐新设计)"
      },
      {
        uuid: "u-idr",
        libraryUuid: "sys",
        name: "TLC555IDR",
        manufacturerPart: "TLC555IDR",
        supplierId: "C7593",
        symbolUuid: "s3",
        footprintUuid: "f3",
        footprintName: "SOIC-8",
        description: "CMOS 555 Timer"
      }
    ];
    const ranked = rankAndFilterLibraryItems(candidates, { query: "TLC555", limit: 3 });
    assert.equal(ranked[0]?.name, "TLC555IDR", "通用检索 TLC555 时商用现货后缀 IDR 应排在车规旧后缀 QDRG4 和 NRND 之前");
    assert.equal(ranked[2]?.uuid, "u-nrnd", "标明 NRND/不推荐新设计的料应排在末尾");

    const explicitQ = rankAndFilterLibraryItems(candidates, { query: "TLC555QDRG4", limit: 3 });
    assert.equal(explicitQ[0]?.name, "TLC555QDRG4", "显式点名检索 TLC555QDRG4 时仍应精确排首位");

    const capturedPreferBasic: boolean[] = [];
    const mockCli: JlcCliService = {
      doctor: async () => ({
        ok: true, connected: true, cliPath: "mock", minRequiredVersion: "4.1.94", versionSatisfied: true, message: "ok"
      }),
      openHeadlessSession: async () => ({ sessionId: "s-lib", headless: true, openedAt: Date.now() }),
      attachOrOpenVisibleSession: async () => ({ sessionId: "v-lib", headless: false, openedAt: Date.now() }),
      invokeSession: async (_sid, _script, opts) => {
        const sq = (opts?.args as { searchQueries?: Array<{ preferBasic?: boolean }> } | undefined)?.searchQueries ?? [];
        for (const q of sq) capturedPreferBasic.push(q.preferBasic === true);
        return { ok: true, value: sq.map(() => []) };
      },
      closeSession: async () => {},
      withHeadlessSession: async (_d, fn) => fn({ sessionId: "s-lib", headless: true, openedAt: Date.now() }),
      listActiveSessions: () => [],
      listRemoteSessions: async () => [],
      isLiveWatchEnabled: () => false,
      setLiveWatch: () => {},
      closeAllSessions: async () => 0,
      openVisiblePreview: async () => ({ ok: true, message: "ok" }),
      queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
    };
    const lib = createEdaLibraryService(mockCli);
    await lib.searchDevicesBatch?.([
      { query: "100uF 10V 1206 MLCC" },
      { query: "47Ω 0603 1%" },
      { query: "TLC555IDR" }
    ]);
    assert.deepEqual(capturedPreferBasic, [true, true, false], "带耐压/精度修饰的贴片阻容应自动启用 preferBasic，IC 默认关闭");
  });

  it("20. schematic-designer 可直接查阅 app_notes/circuit_blocks，且 layout-designer 收到精确 boardBoundsMil", async () => {
    const seenToolNames: string[][] = [];
    const layoutPayloads: string[] = [];
    const responses = [
      {
        design: {
          projectName: "fast_555",
          board: { widthMm: 40, heightMm: 30, layers: 2 },
          components: [],
          nets: {},
          sch: { place: [], wires: [], flags: [] }
        },
        decisions: ["采用 app_notes 参数"]
      },
      { approved: true, issues: [] },
      {
        pcb: {
          place: [],
          autoPlace: { trackRules: [{ name: "power", nets: ["VCC"], minMil: 10, defaultMil: 12 }] }
        },
        decisions: ["使用 autoPlace 自动落位"]
      },
      { approved: true, issues: [] }
    ];
    const model: ModelProvider = {
      name: "scripted-opt",
      contextWindow: 1_000_000,
      async complete(req: ModelRequest) {
        seenToolNames.push((req.tools ?? []).map((t) => t.name));
        const userText = req.messages.filter((m) => m.role === "user").map((m) => String(m.content)).join("\n");
        if (userText.includes("boardBoundsMil")) layoutPayloads.push(userText);
        const next = responses.shift();
        assert.ok(next !== undefined);
        return { content: JSON.stringify(next), finishReason: "stop" };
      }
    };
    const toolList: ToolDefinition[] = [
      "eda_lib_search", "eda_lib_resolve", "eda_research", "eda_design_rules", "eda_circuit_blocks",
      "eda_design_plan", "eda_project_build", "eda_verify_erc", "eda_route_design",
      "eda_verify_netlist", "eda_pcb_ratlines", "eda_client_drc", "eda_verify_all", "file_write"
    ].map((name) => ({
      name,
      description: name,
      parameters: { type: "object", properties: {} },
      async execute() { throw new Error("unexpected direct exec"); }
    }));
    const executor: ToolExecutor = {
      async execute(call) {
        const resMap: Record<string, unknown> = {
          eda_design_plan: { ok: true, planId: "p1" },
          eda_project_build: { ok: true, written: true, projectDir: "output/fast_555" },
          eda_verify_erc: { ok: true, errorCount: 0 },
          eda_route_design: { ok: true },
          eda_verify_netlist: { ok: true },
          eda_pcb_ratlines: { ok: true, total: 0 },
          eda_client_drc: { ok: true, errorCount: 0 },
          eda_verify_all: { ok: true }
        };
        return { callId: call.id, toolName: call.name, ok: true, output: JSON.stringify(resMap[call.name] ?? { ok: true }) };
      }
    };
    const res = await runDesignRoles({
      brief: "40x30mm 555 呼吸灯",
      model,
      registry: { list: () => toolList },
      executor,
      signal: new AbortController().signal
    });
    assert.equal(res.ok, true);
    assert.ok(seenToolNames[0]?.includes("eda_design_rules"), "schematic-designer 应能直接调用 eda_design_rules");
    assert.ok(seenToolNames[0]?.includes("eda_circuit_blocks"), "schematic-designer 应能直接调用 eda_circuit_blocks");
    assert.ok(!seenToolNames[0]?.includes("file_write"), "schematic-designer 仍严禁接触写文件工具");
    assert.ok(layoutPayloads.some((p) => p.includes("1574.8") && p.includes("1181.1")), "layout-designer 应收到 40×30mm 对应的精确 boardBoundsMil");
  });
});
