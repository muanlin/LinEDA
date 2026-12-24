/**
 * LinEDA - 嘉立创EDA专业版 V4.1.126 原生 CLI & API 全面原生化重构单元测试（Phase A / B / C）
 *
 * 覆盖：
 * 1. Phase A: session-pool 的 queryDoc(api/format/search)、queryMode/switchMode、validateFormatFile
 * 2. Phase A: spec-validator 6/8 层板与 sch.groups 分区方框校验；instantiator 透传 mirror、绘制分组框与设置多层板叠层
 * 3. Phase B: eda_pcb_stackup、eda_pcb_rules(差分对/等长组/禁布区)、eda_pcb_fanout、eda_pcb_ratlines、DSN/ODB++/IPC-D-356A 导出
 * 4. Phase C: eda_client_drc(doc='pcb'|'dfm'|'all')、eda_render_screenshot(doc='all', region, views3d) 与 Plan/Build 策略边界
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { mockClientSave } from "../helpers/client-save.ts";
import type {
  DesignSpec,
  EdaLibraryDeviceGeometry,
  EdaLibraryService,
  Eprj3PcbGeometry,
  JlcCliService
} from "../../src/eda/contracts/eda.ts";
import { createJlcCliService } from "../../src/eda/cli/session-pool.ts";
import { createEdaLibraryService } from "../../src/eda/cli/library.ts";
import { instantiateDesignInClient } from "../../src/eda/cli/instantiator.ts";
import { buildEprj3Project } from "../../src/eda/design/project-builder.ts";
import { validateDesignSpec } from "../../src/eda/design/spec-validator.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { createEdaManufactureService } from "../../src/eda/manufacture/service.ts";
import { pcbPoint } from "../../src/eda/eprj3/units.ts";
import { withDocSearchHint } from "../../src/eda/plugins/cli.ts";
import { formatDesignRules } from "../../src/eda/workflow/design-rules.ts";
import { annotateRatlines } from "../../src/eda/design/ratline-annotation.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";
import edaEprj3Plugin from "../../src/eda/plugins/eprj3.ts";
import edaManufacturePlugin from "../../src/eda/plugins/manufacture.ts";
import { componentDisplayName, shouldInheritValue } from "../../src/eda/eprj3/project-loader.ts";
import {
  definePlugin,
  JlcCliServiceKey,
  ModeServiceKey,
  PLUGIN_API_VERSION,
  PolicyServiceKey,
  ToolExecutorKey,
  ToolRegistryKey
} from "../../src/sdk.ts";

describe("嘉立创EDA CLI 全面原生化重构测试 (Phase A/B/C)", () => {
  it("仅恢复误写为订货型号的 Name，保留自定义值与真实缺值", () => {
    const attrs = { Name: "={Value}", Value: "100kΩ", "Manufacturer Part": "0603WAF1003T5E", "Supplier Part": "C25803" };
    assert.equal(shouldInheritValue("0603WAF1003T5E", undefined, attrs), true);
    assert.equal(shouldInheritValue("0603WAF1003T5E", "10kΩ", attrs), false);
    assert.equal(shouldInheritValue("反馈电阻", undefined, attrs), false);
    assert.equal(shouldInheritValue("0603WAF1003T5E", undefined, { ...attrs, Name: "={Manufacturer Part}" }), false);
    assert.equal(componentDisplayName(undefined, undefined, attrs), "100kΩ");
    assert.equal(componentDisplayName("={Value}", "10kΩ", attrs), "10kΩ");
    assert.equal(componentDisplayName("反馈电阻", undefined, attrs), "反馈电阻");
    assert.equal(componentDisplayName(undefined, undefined, { Name: "={Value}" }), undefined);
  });
  it("1. Phase A: session-pool 支持 doc api/format/search、mode query/switch 与 format validate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-native-a-"));
    try {
      const dummySheet = join(dir, "P1.esch2");
      await writeFile(dummySheet, '{"type":"DOCHEAD","ticket":1}||{"docType":"SCH_PAGE"}|\n', "utf-8");

      const calls: string[] = [];
      const cli = createJlcCliService({
        workspaceRoot: dir,
        cliPath: "fake-lceda-pro",
        runner: {
          async exec(_bin, args) {
            const cmd = args.join(" ");
            calls.push(cmd);
            if (args[0] === "doctor") {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  value: { connected: true, editorVersion: "4.1.126", bridgeVersion: "4.1.126" }
                }),
                stderr: ""
              };
            }
            if (args[0] === "mode" && args[1] === "query") {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, value: { mode: "OFFLINE" } }),
                stderr: ""
              };
            }
            if (args[0] === "mode" && args[1] === "switch") {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  value: { previous: "OFFLINE", mode: "HALF_OFFLINE", changed: true }
                }),
                stderr: ""
              };
            }
            if (args[0] === "doc") {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, value: { matched: args.slice(1) } }),
                stderr: ""
              };
            }
            if (args[0] === "format" && args[1] === "validate") {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  value: {
                    ok: false,
                    summary: { errors: 1, warnings: 1 },
                    problems: [
                      {
                        severity: "error",
                        line: 12,
                        field: "partId",
                        message: "missing partId",
                        hint: "add partId"
                      },
                      { severity: "warning", line: 20, message: "deprecated field" }
                    ]
                  }
                }),
                stderr: ""
              };
            }
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: {} }), stderr: "" };
          },
          spawnDetached() {
            // no-op
          }
        }
      });

      const qMode = await cli.queryMode!();
      assert.equal(qMode.ok, true);
      assert.equal(qMode.mode, "OFFLINE");

      const sMode = await cli.switchMode!("half_offline");
      assert.equal(sMode.ok, true);
      assert.equal(sMode.mode, "HALF_OFFLINE");
      assert.equal(sMode.previous, "OFFLINE");
      assert.equal(sMode.changed, true);

      const dSearch = await cli.queryDoc!({ namespace: "api", search: "checkDfm" });
      assert.equal(dSearch.ok, true);
      assert.ok(calls.some((c) => c === "doc api --search checkDfm"));

      const dFmt = await cli.queryDoc!({ namespace: "format", className: "EStrokeStyle" });
      assert.equal(dFmt.ok, true);
      assert.ok(calls.some((c) => c === "doc format --class-name EStrokeStyle"));

      const val = await cli.validateFormatFile!("P1.esch2", { maxProblems: 10 });
      assert.equal(val.ok, false);
      assert.equal(val.errorCount, 1);
      assert.equal(val.warningCount, 1);
      assert.equal(val.problems[0]?.line, 12);
      assert.equal(val.problems[0]?.field, "partId");
      assert.equal(val.problems[0]?.hint, "add partId");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("2. Phase A: spec-validator 支持 6/8 层板与 sch.groups；instantiator 透传 mirror、绘制功能分区方框并设置 6 层铜箔", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-native-inst-"));
    try {
      const rawSpec: DesignSpec = {
        projectName: "SixLayerNative",
        board: { widthMm: 50, heightMm: 40, layers: 6 },
        components: [
          { ref: "R1", value: "100", symbol: "RES", footprint: "R0603", lcsc: "C2889384" }
        ],
        nets: { VIN: ["R1.1"], GND: ["R1.2"] },
        sch: {
          autoWire: false,
          place: [{ ref: "R1", x: 300, y: 400, rotation: 0, isMirror: true }],
          wires: [
            { net: "VIN", points: [[320, 400], [340, 400]] },
            { net: "GND", points: [[280, 400], [260, 400]] }
          ],
          flags: [
            { kind: "power", net: "VIN", x: 340, y: 400 },
            { kind: "ground", net: "GND", x: 260, y: 400 }
          ],
          groups: [{ title: "5V电源", x: 200, y: 340, width: 220, height: 120 }]
        },
        pcb: { place: [{ ref: "R1", xMil: 500, yMil: 500 }] }
      };

      const validated = validateDesignSpec(rawSpec);
      let staging = "";
      assert.equal(validated.board.layers, 6);
      assert.equal(validated.sch.groups?.length, 1);

      let sawMirrorTrue = false;
      let sawGroupBoxScript = false;
      let sawCopperLayers6 = false;
      let sawNamedFlagWires = false;
      let uuidPlacementCount = 0;
      let rejectOtherSourceError = false;
      const libraryUuid = "0819f05c4eef4c71ace90d822a990e87";
      const deviceUuid = "ace995110694432f91673b72068671e0";
      const properties = { Value: "100Ω", "Supplier Part": "C2889384" };

      const mockCli: JlcCliService = {
        async doctor() {
          return {
            ok: true,
            connected: true,
            minRequiredVersion: "4.1.94",
            versionSatisfied: true,
            message: "ok"
          };
        },
        async openHeadlessSession(projectDir) {
          staging = projectDir ?? "";
          return { sessionId: "s-inst", headless: true, openedAt: Date.now() };
        },
        async attachOrOpenVisibleSession() {
          return { sessionId: "s-inst", headless: false, openedAt: Date.now() };
        },
        async invokeSession(_sid, code, opts) {
          const plan = (opts?.args?.["plan"] ?? {}) as Record<string, unknown>;
          if (code.includes("sch_SourcePrimitiveComponent.add(")) {
            const value: unknown = await runInNewContext(`(async () => {\n${code}\n})()`, {
              __CLI__: { args: opts?.args },
              setTimeout: (fn: () => void) => fn(),
              eda: {
                dmt_Project: { waitForReady: async () => {} },
                dmt_Schematic: {
                  getAllSchematicPagesInfo: async () => [{ name: "P1", uuid: "page-1" }],
                  getAllSchematicsInfo: async () => [{ name: "Schematic1", parentProjectUuid: "project-1" }]
                },
                lib_LibrariesList: { getSystemLibraryUuid: async () => libraryUuid },
                sch_SourcePrimitiveComponent: {
                  add: async (arg: { name: string; mirror: boolean }) => {
                    assert.equal(arg.name, "0603 ±1% 100Ω");
                    sawMirrorTrue = arg.mirror;
                    return { ok: false, error: { message: rejectOtherSourceError ? "工程写入失败" : "来源库中不存在器件: 0603 ±1% 100Ω" } };
                  }
                },
                dmt_EditorControl: {
                  openDocument: async (uuid: string) => { assert.equal(uuid, "page-1"); return "tab-1"; },
                  waitForDocumentReady: async () => true
                },
                sch_PrimitiveComponent: {
                  create: async (entry: { libraryUuid: string; uuid: string }) => {
                    uuidPlacementCount++;
                    assert.equal(entry.libraryUuid, libraryUuid);
                    assert.equal(entry.uuid, deviceUuid);
                    return { getState_PrimitiveId: () => "c1" };
                  },
                  get: async () => ({ getState_OtherProperty: () => properties }),
                  modify: async (_id: string, change: { designator: string; otherProperty: unknown }) => {
                    assert.equal(change.designator, "R1");
                    assert.equal(change.otherProperty, properties);
                    return {
                      getState_Designator: () => "R1",
                      getState_Component: () => ({ uuid: deviceUuid, libraryUuid })
                    };
                  }
                },
                sch_Document: { save: async () => true }
              }
            });
            return { ok: true, value };
          }
          if (code.includes("sch_SourcePrimitiveRectangle")) {
            sawGroupBoxScript = true;
            return { ok: true, value: { boxes: 1, titles: 1, errors: [] } };
          }
          if (code.includes("addNetFlag")) {
            return { ok: true, value: { flags: [{ net: "VIN", ok: true }, { net: "GND", ok: true }] } };
          }
          if (code.includes("sch_SourcePrimitiveWire.add")) {
            assert.ok(Array.isArray(plan["wires"]));
            const wires: unknown[] = plan["wires"];
            assert.equal(wires.length, 2);
            assert.deepEqual(wires.map((wire) => {
              assert.ok(typeof wire === "object" && wire !== null && "net" in wire && "hideLabel" in wire);
              return [wire.net, wire.hideLabel];
            }).sort(), [["GND", true], ["VIN", true]]);
            sawNamedFlagWires = true;
            return { ok: true, value: { wires: [{ net: "VIN", ok: true, id: "w1" }] } };
          }
          if (code.includes("unstandardized")) {
            return { ok: true, value: { saved: true, unstandardized: [], overlaps: 0, drcErrors: [], drcWarnings: 0 } };
          }
          if (code.includes("pcb_Document.importChanges")) {
            if (plan["copperLayers"] === 6) sawCopperLayers6 = true;
            return { ok: true, value: { imported: true, schematicParts: 1, created: 1, missing: [], anonNets: [] } };
          }
          if (code.includes("documentsSaved")) {
            await mockClientSave(dir, staging, validated, opts?.args?.["pcb"] === true);
            return { ok: true, value: { documentsSaved: 1 } };
          }
          return { ok: true, value: { moved: 1, updated: 2, failed: [] } };
        },
        async closeSession() {},
        async withHeadlessSession(_p, fn) {
          return fn({ sessionId: "s-inst", headless: true, openedAt: Date.now() });
        },
        listActiveSessions: () => [],
        async listRemoteSessions() {
          return [];
        },
        isLiveWatchEnabled: () => false,
        setLiveWatch() {},
        async closeAllSessions() {
          return 0;
        },
        async openVisiblePreview() {
          return { ok: true, message: "ok" };
        },
        async queryApiDoc(c) {
          return { ok: true, className: c, content: "" };
        }
      };

      const geom: EdaLibraryDeviceGeometry = {
        device: {
          uuid: deviceUuid,
          libraryUuid,
          name: "0603 ±1% 100Ω",
          supplierId: "C2889384",
          symbolName: "RES",
          footprintName: "R0603"
        },
        pins: [
          { number: "1", name: "1", x: -20, y: 0, rotation: 180, length: 10 },
          { number: "2", name: "2", x: 20, y: 0, rotation: 0, length: 10 }
        ],
        pads: [
          { number: "1", x: -30, y: 0, width: 32, height: 36, layerId: 1, shape: "RECT" },
          { number: "2", x: 30, y: 0, width: 32, height: 36, layerId: 1, shape: "RECT" }
        ],
        fromCache: true
      };
      const mockLib: EdaLibraryService = {
        async searchDevices() {
          return [geom.device];
        },
        async resolveDeviceGeometry() {
          return geom;
        },
        getCachedGeometry: () => geom,
        clearCache() {}
      };

      const res = await instantiateDesignInClient({
        cli: mockCli,
        library: mockLib,
        workspaceRoot: dir,
        spec: validated,
        options: { projectDir: "SixLayerNative", overwrite: true }
      });
      assert.equal(res.ok, true, res.ok ? undefined : res.fallbackReason);
      assert.equal(uuidPlacementCount, 1);
      assert.ok(res.notes.some((note) => note.includes("原器件 UUID 放置并保存")));
      assert.equal(sawMirrorTrue, true, "PLACE_SYMBOLS_SCRIPT 必须透传 isMirror: true -> mirror: true");
      assert.equal(sawGroupBoxScript, true, "sch.groups 必须调用官方 SCH_SourcePrimitiveRectangle + Text");
      assert.equal(sawCopperLayers6, true, "6 层板必须在 Session 2 自动设置 copperLayers=6");
      assert.equal(sawNamedFlagWires, true, "接触旗标的导线必须保留网名并隐藏重复标签");
      rejectOtherSourceError = true;
      await assert.rejects(() => instantiateDesignInClient({
        cli: mockCli, library: mockLib, workspaceRoot: dir, spec: validated,
        options: { projectDir: "OtherSourceError" }
      }), /C2889384.*工程写入失败/);
      assert.equal(uuidPlacementCount, 1, "非确定性放置失败时不应重复创建图元");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("3. Phase B & C: 叠层/差分对/等长/禁布区/扇出/飞线/PCB详细DRC/DFM/2D-3D截图/DSN-ODB导出与权限边界全链路", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-native-bc-"));
    try {
      const spec: DesignSpec = {
        projectName: "FourLayerBoard",
        board: { widthMm: 40, heightMm: 30, layers: 4 },
        components: [{ ref: "U1", value: "ESP32-S3", symbol: "RES", footprint: "R0603" }],
        nets: { USB_DP: ["U1.1"], USB_DM: ["U1.2"] },
        sch: {
          place: [{ ref: "U1", x: 200, y: 200 }],
          wires: [
            { net: "USB_DP", points: [[180, 200], [160, 200]] },
            { net: "USB_DM", points: [[220, 200], [240, 200]] }
          ],
          flags: [
            { kind: "power", net: "USB_DP", x: 160, y: 200 },
            { kind: "power", net: "USB_DM", x: 240, y: 200 }
          ]
        },
        pcb: { place: [{ ref: "U1", xMil: 500, yMil: 500 }] }
      };
      await buildEprj3Project(dir, spec, { projectDir: "FourLayerBoard", overwrite: true });

      const tinyPngB64 =
        "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGElEQVR4nGNgwAH+4wC41I9qGNUwDDQAAOpJfpCp6deeAAAAAElFTkSuQmCC";
      const seenScripts: string[] = [];

      const mockCli: JlcCliService = {
        async doctor() {
          return {
            ok: true,
            connected: true,
            minRequiredVersion: "4.1.94",
            versionSatisfied: true,
            message: "ok"
          };
        },
        async openHeadlessSession() {
          return { sessionId: "s-bc", headless: true, openedAt: Date.now() };
        },
        async attachOrOpenVisibleSession() {
          return { sessionId: "s-bc", headless: false, openedAt: Date.now() };
        },
        async invokeSession(_sid, code, opts) {
          seenScripts.push(code.slice(0, 140));
          if (code.includes("setTheNumberOfCopperLayers")) {
            return {
              ok: true,
              value: {
                action: opts?.args?.["action"],
                copperLayerCount: opts?.args?.["copperLayers"] ?? 4,
                totalThickness: 1.6,
                unit: "mm",
                layers: [{ name: "Top", type: "signal" }, { name: "GND", type: "plane" }]
              }
            };
          }
          if (code.includes("createDifferentialPair")) {
            return {
              ok: true,
              value: {
                ok: true,
                action: "configure",
                ruleConfigName: "JLCPCB_4L",
                appliedTrackRules: ["Power"],
                appliedCopperRules: [],
                appliedDiffPairs: ["USB_DIFF"],
                appliedEqualLengthGroups: ["SPI_BUS"],
                appliedKeepoutCount: 2
              }
            };
          }
          if (code.includes("eda.pcb_Document.fanout")) {
            return {
              ok: true,
              value: { accepted: true, jobId: "fanout-job-1", targetRefs: ["U1"] }
            };
          }
          if (code.includes("eda.pcb_Document.getRatlines")) {
            return {
              ok: true,
              value: {
                total: 2,
                hasMore: false,
                unroutedNets: ["USB_DP", "USB_DM"],
                netLengths: { USB_DP: 420.5 },
                items: [{ net: "USB_DP" }, { net: "USB_DM" }]
              }
            };
          }
          if (code.includes("eda.pcb_Drc.checkDetailed")) {
            return {
              ok: true,
              value: {
                groups: [
                  {
                    items: [
                      { ruleName: "Clearance", severity: "error", message: "gap 4mil < 6mil", net: "USB_DP",
                        errorType: "Safe Spacing", layerIds: [2, 12], obj1: "track", obj1Type: "Track",
                        obj2: "via", obj2Type: "Via", position: { x: 353.9, y: 540.2 }, minDistance: 0.4, clearance: 0.6 }
                    ]
                  }
                ]
              }
            };
          }
          if (code.includes("eda.pcb_Dfm.checkDfm")) {
            return {
              ok: true,
              value: {
                available: true,
                failedItems: 0,
                warnings: [],
                issues: [{ rule: "SilkOverPad", severity: "warning", message: "silkscreen overlaps pad" }]
              }
            };
          }
          if (code.includes("sch_Drc.check")) {
            return { ok: true, value: { passed: true, violations: [] } };
          }
          if (code.includes("getAllSchematicPagesInfo") && !code.includes("renderRegion") && !code.includes("getDsnFile")) {
            return { ok: true, value: [{ name: "P1", uuid: "p1" }] };
          }
          if (code.includes("renderRegion")) {
            return { ok: true, value: { captured: [{ kind: "sch", title: "P1_region", base64: tinyPngB64 }] } };
          }
          if (code.includes("zoomToRegion")) {
            return { ok: true, value: { captured: [{ kind: "pcb", title: "PCB1_region", base64: tinyPngB64 }] } };
          }
          if (code.includes("openPcb2DPreview")) {
            const mode = opts?.args?.["mode"];
            if (mode === "pcb_2d") {
              return { ok: true, value: { captured: [{ kind: "pcb_2d", title: "PCB1_2d", base64: tinyPngB64 }] } };
            }
            return {
              ok: true,
              value: {
                captured: [
                  { kind: "pcb_3d", title: "PCB1_3d_top", base64: tinyPngB64 },
                  { kind: "pcb_3d", title: "PCB1_3d_iso", base64: tinyPngB64 }
                ]
              }
            };
          }
          if (code.includes("getDsnFile")) {
            return {
              ok: true,
              value: {
                items: [
                  { key: "dsn", filename: "board.dsn", base64: Buffer.from("(pcb board)").toString("base64") },
                  { key: "odb", filename: "odb_plus_plus.zip", base64: Buffer.from("PKODB").toString("base64") },
                  { key: "ipcD356A", filename: "ipc_d_356a.ipc", base64: Buffer.from("P  JOB").toString("base64") }
                ],
                errors: []
              }
            };
          }
          return { ok: true, value: {} };
        },
        async closeSession() {},
        async withHeadlessSession(_p, fn) {
          return fn({ sessionId: "s-bc", headless: true, openedAt: Date.now() });
        },
        listActiveSessions: () => [],
        async listRemoteSessions() {
          return [];
        },
        isLiveWatchEnabled: () => false,
        setLiveWatch() {},
        async closeAllSessions() {
          return 0;
        },
        async openVisiblePreview() {
          return { ok: true, message: "ok" };
        },
        async queryApiDoc(c) {
          return { ok: true, className: c, content: "" };
        }
      };

      const eprj3 = createEprj3EngineService(dir);
      const mfg = createEdaManufactureService(dir, mockCli, eprj3);

      // 1. 叠层管理
      const stack = await mfg.managePcbStackup!("FourLayerBoard", { action: "configure", copperLayers: 4 });
      assert.equal(stack.ok, true);
      assert.equal(stack.copperLayerCount, 4);
      assert.equal(stack.totalThickness, 1.6);

      // 2. 差分对 / 等长组 / 禁布区规则
      const rules = await mfg.managePcbRules("FourLayerBoard", {
        action: "configure",
        differentialPairs: [{ name: "USB_DIFF", positiveNet: "USB_DP", negativeNet: "USB_DM" }],
        equalLengthGroups: [{ name: "SPI_BUS", nets: ["USB_DP", "USB_DM"] }],
        keepoutRegions: [{ layers: [1, 2], kind: "copper", outlineMil: [100, 100, 300, 300] }]
      });
      assert.deepEqual(rules.appliedDiffPairs, ["USB_DIFF"]);
      assert.deepEqual(rules.appliedEqualLengthGroups, ["SPI_BUS"]);
      assert.equal(rules.appliedKeepoutCount, 2);

      // 3. 官方扇出与实时飞线
      const fan = await mfg.runClientFanout!("FourLayerBoard", { refs: ["U1"], bgaFanoutDirect: "45" });
      assert.equal(fan.ok, true);
      assert.equal(fan.jobId, "fanout-job-1");
      assert.deepEqual(fan.targetRefs, ["U1"]);

      const rl = await mfg.queryClientRatlines!("FourLayerBoard", { net: "USB_DP" });
      assert.equal(rl.total, 2);
      assert.equal(rl.netLengths?.["USB_DP"], 420.5);

      // 4. 客户端 PCB 详细 DRC 与 DFM
      const pcbDrc = await mfg.runClientPcbDrc!("FourLayerBoard");
      assert.equal(pcbDrc.ok, false);
      assert.equal(pcbDrc.errorCount, 1);
      assert.equal(pcbDrc.violations[0]?.rule, "Clearance");
      assert.equal(pcbDrc.violations[0]?.category, "Safe Spacing");
      assert.deepEqual(pcbDrc.violations[0]?.objects, [{ id: "track", type: "Track" }, { id: "via", type: "Via" }]);
      assert.deepEqual(pcbDrc.violations[0]?.nativePosition, { x: 353.9, y: 540.2 });
      assert.equal(pcbDrc.violations[0]?.nativeClearance, 0.6);
      for (const value of [null, { state: "failed", failedItems: 2, violations: [] }]) {
        const check = createEdaManufactureService(dir, {
          ...mockCli,
          async invokeSession() { return { ok: true, value }; }
        }, eprj3);
        const response = await check.runClientPcbDrc!("FourLayerBoard");
        assert.equal(response.ok, false);
        assert.equal(response.status, value === null ? "unavailable" : "failed");
      }

      const dfm = await mfg.runClientDfm!("FourLayerBoard");
      assert.equal(dfm.ok, true);
      assert.equal(dfm.warningCount, 1);
      assert.equal(dfm.issues[0]?.rule, "SilkOverPad");

      // 5. 全套 2D/3D + 局部特写截图
      const shots = await mfg.captureScreenshots("FourLayerBoard", {
        outDir: "shots",
        doc: "all",
        region: { minX: 100, minY: 100, maxX: 400, maxY: 400 },
        views3d: ["top", "iso"]
      });
      assert.equal(shots.ok, true);
      assert.equal(shots.images.length, 5, "应产出 sch + pcb + pcb_2d + pcb_3d(top/iso) 共 5 张图");
      assert.ok(shots.images.some((i) => i.kind === "pcb_2d"));
      assert.equal(shots.images.filter((i) => i.kind === "pcb_3d").length, 2);

      // 6. DSN / ODB++ / IPC-D-356A 原生导出
      const exp = await mfg.exportManufacturingPackage("FourLayerBoard", {
        outDir: "mfg-extra",
        includeGerber: false,
        includeBom: false,
        includeCpl: false,
        includeDsn: true,
        includeOdb: true,
        includeIpcD356A: true
      });
      assert.equal(exp.ok, true);
      assert.equal(await readFile(join(dir, "mfg-extra", "board.dsn"), "utf-8"), "(pcb board)");
      assert.equal(await readFile(join(dir, "mfg-extra", "ipc_d_356a.ipc"), "utf-8"), "P  JOB");

      // 7. 插件工具集与 Plan/Build 策略边界验证
      const mockCliPlugin = definePlugin({
        id: "test-mock-cli",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        provides: [JlcCliServiceKey],
        activate(ctx) {
          ctx.provide(JlcCliServiceKey, mockCli);
        }
      });
      const runtime = await startEdaTestRuntime(dir, [
        { id: "mode-manager", config: { defaultMode: "plan", defaultPermission: "allow-all" } },
        { id: "policy-mode", config: { rootDir: dir, requireApprovalInBuild: false } },
        { id: "tools", config: {} }
      ], [
        { plugin: mockCliPlugin, config: {} },
        { plugin: edaEprj3Plugin, config: { rootDir: dir } },
        { plugin: edaManufacturePlugin, config: { rootDir: dir, enableClientDfm: true } }
      ]);

      const policy = runtime.getService(PolicyServiceKey);
      const mode = runtime.getService(ModeServiceKey);
      const executor = runtime.getService(ToolExecutorKey);

      // Plan 模式下：eda_pcb_ratlines / eda_cli_format_validate 放行，eda_pcb_stackup / eda_pcb_fanout 拒绝
      assert.equal((await policy.evaluate("eda_pcb_ratlines", {})).decision, "allow");
      assert.equal((await policy.evaluate("eda_cli_format_validate", {})).decision, "allow");
      assert.equal((await policy.evaluate("eda_pcb_stackup", {})).decision, "deny");
      assert.equal((await policy.evaluate("eda_pcb_fanout", {})).decision, "deny");

      // eda_client_drc(doc='all') 在 Plan 模式下可执行并汇总 sch + pcb，DFM 仅显式执行
      const drcAllRes = await executor.execute({
        id: "tc-drc-all",
        name: "eda_client_drc",
        rawArguments: JSON.stringify({ projectDir: "FourLayerBoard", doc: "all" })
      });
      assert.equal(drcAllRes.ok, true);
      const drcAllJson = JSON.parse(drcAllRes.output) as Record<string, unknown>;
      assert.equal(drcAllJson["ok"], false, "PCB DRC 有 1 个 error，汇总 ok 应为 false");
      assert.ok(drcAllJson["sch"] && drcAllJson["pcb"]);
      assert.equal(drcAllJson["dfmStatus"], "not_requested");
      assert.equal(drcAllJson["dfm"], undefined);
      const explicitDfm = await executor.execute({
        id: "tc-dfm", name: "eda_client_drc",
        rawArguments: JSON.stringify({ projectDir: "FourLayerBoard", doc: "dfm" })
      });
      assert.equal(JSON.parse(explicitDfm.output).warningCount, 1);

      // 切到 Build 模式后允许 eda_pcb_stackup
      await mode.setMode("build");
      assert.equal((await policy.evaluate("eda_pcb_stackup", {})).decision, "allow");
      assert.ok(seenScripts.length >= 8);
      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("4. 补全剩余全部官方能力：默认原生 client_ultrafast 优先、CBB 模块库、SCH 原地替换/自动布局、PCB 事务回滚/自动布局/SES 导入与 CLI functions/external/server", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-native-full-"));
    try {
      // (a) CLI 层：functions、doc external、activate/stop
      const cliCalls: string[] = [];
      const cliSvc = createJlcCliService({
        workspaceRoot: dir,
        cliPath: "fake-lceda-pro",
        runner: {
          async exec(_bin, args) {
            cliCalls.push(args.join(" "));
            if (args[0] === "doctor") {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  value: { connected: true, editorVersion: "4.1.126", bridgeVersion: "4.1.126" }
                }),
                stderr: ""
              };
            }
            if (args[0] === "open") {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: { sessionId: "s-ext" } }), stderr: "" };
            }
            if (args[0] === "functions") {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, value: [{ extUuid: "eda", name: "builtin" }] }),
                stderr: ""
              };
            }
            if (args[0] === "doc" && args[1] === "external") {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: { groups: ["myExt"] } }), stderr: "" };
            }
            if (args[0] === "activate" || args[0] === "stop") {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: {} }), stderr: "" };
            }
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: {} }), stderr: "" };
          },
          spawnDetached() {}
        }
      });

      const fnRes = await cliSvc.listSessionFunctions!();
      assert.equal(fnRes.ok, true);
      assert.equal(fnRes.extensions.length, 1);

      const extDoc = await cliSvc.queryDoc!({ namespace: "external", className: "myExt" });
      assert.equal(extDoc.ok, true);
      assert.ok(cliCalls.some((c) => c.includes("doc external --session s-ext --class-name myExt")));

      const actRes = await cliSvc.controlServer!("activate");
      assert.equal(actRes.ok, true);
      assert.ok(cliCalls.includes("activate"));

      // (b) 构造工程并测试 LIB_Cbb、自动布线默认原生优先、SCH 替换/自动布局、PCB 自动布局/事务回滚/SES 导入
      const spec: DesignSpec = {
        projectName: "FullNativeProj",
        board: { widthMm: 40, heightMm: 30, layers: 2 },
        components: [{ ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" }],
        nets: { VIN: ["R1.1"], GND: ["R1.2"] },
        sch: {
          place: [{ ref: "R1", x: 200, y: 200 }],
          wires: [
            { net: "VIN", points: [[180, 200], [160, 200]] },
            { net: "GND", points: [[220, 200], [240, 200]] }
          ],
          flags: [
            { kind: "power", net: "VIN", x: 160, y: 200 },
            { kind: "ground", net: "GND", x: 240, y: 200 }
          ]
        },
        pcb: { place: [{ ref: "R1", xMil: 400, yMil: 400 }] }
      };
      await buildEprj3Project(dir, spec, { projectDir: "FullNativeProj", overwrite: true });
      await writeFile(join(dir, "routed.ses"), "(session routed.ses)", "utf-8");

      let sawStartAutoRoutingDefault = false;
      let modifiedParts = 0;
      let moveOnDisk = false;
      let rollbackDone = false;
      let openedProject: string | undefined;
      let rejectSchematicSave = false;

      const mockCli: JlcCliService = {
        async doctor() {
          return { ok: true, connected: true, minRequiredVersion: "4.1.94", versionSatisfied: true, message: "ok" };
        },
        async openHeadlessSession(projectDir) {
          openedProject = projectDir;
          return { sessionId: "s-full", headless: true, openedAt: Date.now() };
        },
        async attachOrOpenVisibleSession() {
          return { sessionId: "s-full", headless: false, openedAt: Date.now() };
        },
        async invokeSession(_sid, code, opts) {
          const a = opts?.args ?? {};
          if (code.includes("eda.lib_Cbb.search")) {
            return { ok: true, value: [{ uuid: "cbb-1", libraryUuid: "sys", name: "Buck_5V_2A", description: "5V power" }] };
          }
          if (code.includes("eda.lib_Cbb.get")) {
            return { ok: true, value: { uuid: "cbb-1", libraryUuid: "sys", name: "Buck_5V_2A" } };
          }
          if (code.includes("document.startAutoRouting(props)")) {
            sawStartAutoRoutingDefault = a["useUltraFast"] === true;
            return { ok: true, value: { routed: true, saved: true, usedEngine: "ultra_fast", beforeLines: 0, afterLines: 12, ratlinesRemaining: 0 } };
          }
          if (code.includes("sch_SourcePrimitiveComponent.replace")) {
            assert.equal(openedProject, "FullNativeProj");
            try {
              const value: unknown = await runInNewContext(`(async () => {\n${code}\n})()`, {
                __CLI__: { args: a },
                eda: {
                  dmt_Project: { waitForReady: async () => {} },
                  dmt_Schematic: {
                    getAllSchematicsInfo: async () => [{ name: "Schematic1", parentProjectUuid: "proj-1" }],
                    getAllSchematicPagesInfo: async () => [{ name: "P1", uuid: "page-1" }]
                  },
                  dmt_EditorControl: {
                    openDocument: async (uuid: string) => { assert.equal(uuid, "page-1"); return "tab-1"; },
                    waitForDocumentReady: async () => true
                  },
                  lib_LibrariesList: { getSystemLibraryUuid: async () => "sys" },
                  lib_Device: { getByLcscIds: async () => [{ name: "0603WAF4701T5E", libraryUuid: "sys" }] },
                  sch_SourcePrimitiveComponent: {
                    get: async () => ({ ok: true, value: { primitiveId: "p-r1" } }),
                    replace: async () => ({ ok: true })
                  },
                  sch_Document: { save: async () => !rejectSchematicSave }
                }
              });
              return { ok: true, value };
            } catch (err: unknown) {
              return { ok: false, error: { code: "MOCK_SCRIPT", message: String(err) } };
            }
          }
          if (code.includes("sch_SourceDocument.getFunctionGroups")) {
            if (a["action"] === "list_groups") {
              return { ok: true, value: { ok: true, action: "list_groups", groups: [{ groupId: "g1", name: "Power" }] } };
            }
            return { ok: true, value: { ok: true, action: a["action"], movedMembers: 5 } };
          }
          if (code.includes("eda.pcb_Document.startAutoLayout")) {
            return { ok: true, value: { ok: true, saved: true, jobId: "layout-job-9" } };
          }
          if (code.includes("undoLastCommandGroup")) {
            const createdTrack = {
              getState_PrimitiveId: () => "mock-track",
              getState_Net: () => "TEST_UNSAVED",
              getState_Layer: () => 1,
              getState_LineWidth: () => 10,
              getState_StartX: () => 50, getState_StartY: () => 60,
              getState_EndX: () => 90, getState_EndY: () => 60
            };
            const eda = {
              dmt_Project: { waitForReady: async () => {} },
              dmt_Pcb: { getAllPcbsInfo: async () => [{ uuid: "pcb-1" }] },
              dmt_EditorControl: { openDocument: async () => "tab-1" },
              pcb_PrimitiveLine: {
                create: async () => a["name"] === "missing_primitive" ? undefined : createdTrack,
                delete: async () => { throw new Error("意外执行部分删除"); },
                getAll: async () => a["name"] === "residual_after_rollback"
                  ? rollbackDone ? [createdTrack] : []
                  : a["name"] === "missing_primitive" ? [] : [createdTrack]
              },
              pcb_PrimitiveVia: {
                getAll: async () => [],
                delete: async () => { throw new Error("意外执行删除"); }
              },
              pcb_PrimitiveComponent: {
                getAll: async () => [{ getState_PrimitiveId: () => "r1", getState_Designator: () => "R1" }],
                modify: async () => { modifiedParts += 1; }
              },
              pcb_Document: {
                beginCommandGroup: async () => a["name"] === "fail_begin" ? false : { groupId: "tx-1" },
                commitCommandGroup: async (id: string) => {
                  assert.equal(id, "tx-1");
                  return a["name"] !== "fail_commit";
                },
                rollbackCommandGroup: async (id: string) => {
                  assert.equal(id, "tx-1");
                  if (a["name"] === "residual_after_rollback") rollbackDone = true;
                  return a["name"] !== "fail_rollback";
                },
                save: async () => {
                  if (a["name"] === "ok_tx") moveOnDisk = true;
                  return a["name"] !== "fail_save";
                }
              }
            };
            try {
              const value: unknown = await runInNewContext(`(async () => {\n${code}\n})()`, {
                eda, __CLI__: { args: a }, setTimeout: (callback: () => void) => callback()
              });
              return { ok: true, value };
            } catch (err: unknown) {
              return { ok: false, error: { code: "MOCK_SCRIPT", message: String(err) } };
            }
          }
          if (code.includes("importAutoRouteSesFile")) {
            assert.equal(a["format"], "ses");
            assert.equal(a["contentText"], "(session routed.ses)");
            return { ok: true, value: { ok: true, saved: true } };
          }
          return { ok: true, value: {} };
        },
        async validateFormatFile(filePath) {
          assert.equal(filePath, join(dir, "FullNativeProj", "pcb", "PCB1.epcb2"));
          return { ok: true, filePath, errorCount: 0, warningCount: 0, problems: [], message: "ok" };
        },
        async closeSession() {},
        async withHeadlessSession(_p, fn) {
          return fn({ sessionId: "s-full", headless: true, openedAt: Date.now() });
        },
        listActiveSessions: () => [],
        async listRemoteSessions() { return []; },
        isLiveWatchEnabled: () => false,
        setLiveWatch() {},
        async closeAllSessions() { return 0; },
        async openVisiblePreview() { return { ok: true, message: "ok" }; },
        async queryApiDoc(c) { return { ok: true, className: c, content: "" }; }
      };

      const lib = createEdaLibraryService(mockCli);
      const cbbs = await lib.searchCbb!({ query: "Buck" });
      assert.equal(cbbs.length, 1);
      assert.equal(cbbs[0]?.name, "Buck_5V_2A");
      const cbbDetail = await lib.getCbb!("cbb-1", "sys");
      assert.equal(cbbDetail?.uuid, "cbb-1");

      const eprj3 = createEprj3EngineService(dir);
      const mfg = createEdaManufactureService(dir, mockCli, {
        ...eprj3,
        async queryGeometry(projectDir) {
          const geometry = await eprj3.queryGeometry(projectDir);
          return !moveOnDisk ? geometry : {
            ...geometry, pcbs: geometry.pcbs.map((pcb) => ({
              ...pcb, components: pcb.components.map((component) => component.designator === "R1"
                ? { ...component, origin: pcbPoint(600, 500) } : component)
            }))
          };
        }
      });

      // Item 1: 默认无参数调用 runClientAutoRoute 必须自研 netclass_astar 优先；显式 strategy='client_ultrafast' 走官方极速引擎
      const routedDefault = await mfg.runClientAutoRoute("FullNativeProj");
      assert.equal(routedDefault.strategy, "netclass_astar", "默认策略必须保持自研 netclass_astar 优先");
      assert.equal(sawStartAutoRoutingDefault, false, "默认自研优先时不应主动调用客户端内置自动布线");

      const routedClient = await mfg.runClientAutoRoute("FullNativeProj", { strategy: "client_ultrafast" });
      assert.equal(sawStartAutoRoutingDefault, true, "显式 strategy='client_ultrafast' 必须调用官方极速引擎");
      assert.equal(routedClient.strategy, "client_ultrafast");
      assert.equal(routedClient.tracksAdded, 12);

      // Item 2: 原理图原地替换 + PCB 事务提交/回滚/撤销
      const rep = await mfg.editSchComponent!("FullNativeProj", { action: "replace", designator: "R1", lcsc: "C23162" });
      assert.equal(rep.ok, true);
      assert.equal(rep.targetDevice, "0603WAF4701T5E");
      rejectSchematicSave = true;
      await assert.rejects(() => mfg.editSchComponent!("FullNativeProj", {
        action: "replace", designator: "R1", lcsc: "C23162"
      }), /原理图原地修改后保存返回 false/);

      const txOk = await mfg.runPcbTransaction!("FullNativeProj", {
        action: "execute",
        name: "ok_tx",
        operations: [{ op: "move_component", ref: "R1", xMil: 600, yMil: 500 }]
      });
      assert.equal(txOk.ok, true);
      assert.equal(txOk.rolledBack, false);
      assert.equal(txOk.saved, true);
      assert.equal(txOk.confirmedCount, 1);
      await assert.rejects(() => mfg.runPcbTransaction!("FullNativeProj", {
        action: "execute", name: "fail_begin", operations: [{ op: "move_component", ref: "R1", xMil: 500 }]
      }), /beginCommandGroup 返回失败/);
      assert.equal(modifiedParts, 1, "无法开启命令组时不应修改 PCB");

      const txFail = await mfg.runPcbTransaction!("FullNativeProj", {
        action: "execute",
        name: "fail_tx",
        operations: [{ op: "move_component", ref: "NO_SUCH", xMil: 100, yMil: 100 }]
      });
      assert.equal(txFail.ok, false);
      assert.equal(txFail.rolledBack, true);
      assert.equal(txFail.rollbackConfirmed, true);
      assert.equal(txFail.diskConfirmed, true);
      for (const op of ["delete_via", "delete_track"] as const) {
        const stale = await mfg.runPcbTransaction!("FullNativeProj", {
          action: "execute",
          operations: [{ op, ids: op === "delete_track" ? ["mock-track", "missing-id"] : ["missing-id"] }]
        });
        assert.equal(stale.ok, false);
        assert.equal(stale.rollbackConfirmed, true);
        assert.match(stale.errors.join(" "), new RegExp(op + ".*missing-id"));
      }
      const noRollback = await mfg.runPcbTransaction!("FullNativeProj", {
        action: "execute", name: "fail_rollback", operations: [{ op: "move_component", ref: "missing", xMil: 500 }]
      });
      assert.equal(noRollback.ok, false);
      assert.equal(noRollback.rolledBack, false);
      assert.match(noRollback.message, /状态待核对/);
      const failedSave = await mfg.runPcbTransaction!("FullNativeProj", {
        action: "execute", name: "fail_save", operations: [{ op: "move_component", ref: "R1", xMil: 500 }]
      });
      assert.equal(failedSave.ok, false);
      assert.equal(failedSave.committed, true);
      assert.equal(failedSave.saved, false);
      const track = { op: "add_track" as const, net: "TEST_UNSAVED", layerId: 1,
        startX: 50, startY: 60, endX: 90, endY: 60, widthMil: 10 };
      const residual = await mfg.runPcbTransaction!("FullNativeProj", {
        action: "execute",
        name: "residual_after_rollback",
        operations: [track, { op: "move_component", ref: "NO_SUCH", xMil: 500 }]
      });
      assert.equal(residual.rolledBack, true);
      assert.equal(residual.rollbackConfirmed, false);
      assert.equal(residual.diskConfirmed, true);
      assert.match(residual.message, /回滚未确认/);
      assert.match(residual.errors.join(" "), /画布几何仍有残留/);
      const rejected = await mfg.runPcbTransaction!("FullNativeProj", {
        action: "execute", name: "missing_primitive", operations: [track]
      });
      assert.equal(rejected.rolledBack, true);
      assert.equal(rejected.appliedCount, 0);
      assert.match(rejected.message, /未出现在客户端/);
      const unpersisted = await mfg.runPcbTransaction!("FullNativeProj", {
        action: "execute", name: "missing_disk", operations: [track]
      });
      assert.equal(unpersisted.committed, true);
      assert.equal(unpersisted.saved, false);
      assert.equal(unpersisted.ok, false);
      assert.match(unpersisted.message, /V555 走线回读不匹配/);
      assert.match(unpersisted.message, /TEST_UNSAVED/);
      assert.match(unpersisted.message, /期望 .*实际同网同层几何/);

      // Item 3: 原理图/PCB 官方自动布局与分组变换
      const grps = await mfg.runSchAutoLayout!("FullNativeProj", { action: "list_groups" });
      assert.equal(grps.groups?.length, 1);
      const pcbLay = await mfg.runPcbAutoLayout!("FullNativeProj");
      assert.equal(pcbLay.ok, true);
      assert.equal(pcbLay.jobId, "layout-job-9");

      // Item 4: SES 外部布线导入
      const impSes = await mfg.importPcbExchangeFile!("FullNativeProj", { format: "ses", filePath: "routed.ses" });
      assert.equal(impSes.ok, true);

      // 验证 policy-mode 官方客户端工具权限
      const mockCliPlugin = definePlugin({
        id: "test-mock-cli-2",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        provides: [JlcCliServiceKey],
        activate(ctx) {
          ctx.provide(JlcCliServiceKey, mockCli);
        }
      });
      const runtime = await startEdaTestRuntime(dir, [
        { id: "mode-manager", config: { defaultMode: "plan", defaultPermission: "allow-all" } },
        { id: "policy-mode", config: { rootDir: dir, requireApprovalInBuild: false } },
        { id: "tools", config: {} }
      ], [
        { plugin: mockCliPlugin, config: {} },
        { plugin: edaEprj3Plugin, config: { rootDir: dir } },
        { plugin: edaManufacturePlugin, config: { rootDir: dir } }
      ]);
      const policy = runtime.getService(PolicyServiceKey);
      const mode = runtime.getService(ModeServiceKey);

      assert.equal((await policy.evaluate("eda_lib_cbb", {})).decision, "allow");
      assert.equal((await policy.evaluate("eda_cli_functions", {})).decision, "allow");
      assert.equal((await policy.evaluate("eda_pcb_transaction", {})).decision, "deny");
      assert.equal((await policy.evaluate("eda_sch_replace_component", {})).decision, "deny");
      assert.equal((await policy.evaluate("eda_pcb_import_exchange", {})).decision, "deny");

      await mode.setMode("build");
      assert.equal((await policy.evaluate("eda_pcb_transaction", {})).decision, "allow");
      assert.equal((await policy.evaluate("eda_project_patch", {})).decision, "deny");

      const executor = runtime.getService(ToolExecutorKey);
      const schema = runtime.getService(ToolRegistryKey).get("eda_client_drc")?.parameters;
      assert.ok(schema);
      assert.doesNotMatch(JSON.stringify(schema), /dfm/i);
      const disabled = await executor.execute({ id: "disabled-dfm", name: "eda_client_drc",
        rawArguments: JSON.stringify({ projectDir: "FullNativeProj", doc: "dfm" }) });
      assert.equal(disabled.ok, false);
      for (const [operations, expected] of [
        [[], /至少需要一项/],
        [[{ type: "add_via" }], /缺少必填字段 'op'/],
        [[{ op: "move_component", ref: "R1", xMil: 50 }, { op: "add_via", outerMil: 20 }], /operations\[1\]\.outerMil/],
        [[{ op: "add_via", net: "GND", xMil: 30, yMil: 40, holeMil: 12 }], /operations\[0\]\.diameterMil/]
      ] as const) {
        const before: number = modifiedParts;
        const result = await executor.execute({
          id: "invalid-transaction", name: "eda_pcb_transaction",
          rawArguments: JSON.stringify({ projectDir: "FullNativeProj", action: "execute", operations })
        });
        assert.equal(result.ok, false);
        assert.match(result.output, expected);
        assert.equal(modifiedParts, before, "无效批次不得执行前面的有效操作");
      }

      // 验证插件化独立卸载能力：卸载 eda-manufacture 后其全部 15 个工具被干净注销，其他 EDA 插件不受影响
      const registry = runtime.getService(ToolRegistryKey);
      assert.ok(registry.get("eda_pcb_stackup"), "卸载前 eda_pcb_stackup 已注册");
      assert.ok(registry.get("eda_pcb_transaction"), "卸载前 eda_pcb_transaction 已注册");
      assert.equal(registry.get("eda_project_patch"), undefined);
      await runtime.unmount("eda-manufacture");
      assert.equal(registry.get("eda_pcb_stackup"), undefined, "卸载 eda-manufacture 后 eda_pcb_stackup 必须注销");
      assert.equal(registry.get("eda_pcb_transaction"), undefined, "卸载 eda-manufacture 后 eda_pcb_transaction 必须注销");
      assert.equal(registry.get("eda_pcb_autoroute"), undefined, "卸载 eda-manufacture 后 eda_pcb_autoroute 必须注销");
      assert.ok(registry.get("eda_project_build"), "卸载 eda-manufacture 不得影响独立插件 eda-eprj3");

      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("eda_cli_doc_api 空搜索提示", () => {
  it("search 无结果时给出可直接查询的类名，有结果或失败时保持原样", () => {
    const emptySearch = {
      ok: true,
      className: "api:search=track line 走线",
      content: '{"query":"track line 走线","total":0,"matches":[]}'
    };
    const hinted = withDocSearchHint(emptySearch, "track line 走线");
    assert.match(hinted.hint ?? "", /走线\/直线 → PCB_PrimitiveLine/);

    const matched = withDocSearchHint({ ...emptySearch, content: '{"query":"track","total":2}' }, "track");
    assert.equal(matched.hint, undefined);

    const failed = withDocSearchHint({ ok: false, className: "pcb", content: "[help] 不存在" }, "track");
    assert.equal(failed.hint, undefined);

    const unrelated = withDocSearchHint(emptySearch, "铺铜重建");
    assert.match(unrelated.hint ?? "", /缩短为单个类名词/);
  });

  it("design-rules 的 app_notes 返回 555 呼吸灯参考取值", () => {
    const notes = formatDesignRules("app_notes");
    assert.match(notes, /555 呼吸灯/);
    assert.match(notes, /R_A=10k、R_B=470k、C=10uF/);
    assert.equal(formatDesignRules("defaults").includes("555 呼吸灯"), false);
    assert.match(notes, /1200 \/ R_PROG/);
    assert.match(notes, /周期约 6\.6 秒/);
  });

  it("飞线端点只标注焊盘/过孔/走线，未知端点不建议过孔", () => {
    const pad = (number: string, x: number, y: number, layerId: number) => ({
      padId: `pad-${number}`, number, layerId, local: { x: 0, y: 0 }, pcbAt: { x, y }, width: 20, height: 20
    });
    const board = {
      pcbName: "PCB1", relPath: "PCB1.epcb2", hasBottomLayerComponents: false, warnings: [],
      components: [
        { recordId: "c1", designator: "Q2", value: "AO3401A", footprintName: "SOT-23", footprintUuid: "u",
          layerId: 1, isBottomLayer: false, locked: false, origin: { x: 484, y: 664 }, angle: 180,
          pads: [pad("3", 529.99, 664.32, 1), pad("2", 439.43, 626.92, 1)], bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 } },
        { recordId: "c2", designator: "R4", value: "10k", footprintName: "R0603", footprintUuid: "u",
          layerId: 1, isBottomLayer: false, locked: false, origin: { x: 750, y: 445 }, angle: 0,
          pads: [pad("1", 722.2, 445.91, 1)], bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 } }
      ],
      tracks: [{ recordId: "t1", netName: "VBUS", layerId: 2, width: 16, locked: false,
        start: { x: 680, y: 890 }, end: { x: 890, y: 890 } }],
      vias: [{ recordId: "v1", netName: "VBUS", center: { x: 680, y: 860 }, holeDiameter: 12, viaDiameter: 24, locked: false }]
    };
    const annotated = annotateRatlines([
      { net: "VDD555", start: { x: 529.99, y: 664.32 }, end: { x: 722.2, y: 445.91 } },
      { net: "VBUS", start: { x: 680, y: 860 }, end: { x: 680, y: 890 } },
      { net: "TC2", start: { x: 1290, y: 780 }, end: { x: 1290.5, y: 780 } }
    ], board as unknown as Eprj3PcbGeometry);

    assert.equal(annotated.length, 3);
    assert.equal(annotated[0]?.from.label, "Q2.3");
    assert.equal(annotated[0]?.to.label, "R4.1");
    assert.equal(annotated[0]?.action, "route");
    assert.ok(!("track" in annotated[0]!));
    assert.deepEqual(annotated[1]?.to.layerIds, [2]);
    assert.equal(annotated[2]?.action, "inspect");
    assert.match(annotated[2]?.note ?? "", /未能匹配/);
    assert.deepEqual(annotateRatlines([], board as unknown as Eprj3PcbGeometry), []);
  });
});
