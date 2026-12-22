import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializeV3LogRecord } from "../../src/eda/eprj3/log-codec.ts";
import { loadEprj3Project } from "../../src/eda/eprj3/project-loader.ts";
import { extractProjectGeometry } from "../../src/eda/eprj3/geometry.ts";
import { runErcAndLint } from "../../src/eda/verify/erc-lint.ts";
import { polishSchematicLabelsInPlace } from "../../src/eda/design/sch-polish.ts";
import { autoWireSchematic } from "../../src/eda/design/auto-wire.ts";
import { checkPcbCopperConnectivity } from "../../src/eda/verify/local-drc.ts";
import { parsePcbTransactionOp } from "../../src/eda/plugins/manufacture.ts";
import { createEdaManufactureService } from "../../src/eda/manufacture/service.ts";
import { prepareTransactionOps, projectCopper } from "../../src/eda/design/route-readback.ts";
import { asPcbMil, pcbPoint } from "../../src/eda/eprj3/units.ts";
import type { DesignSpec, Eprj3EngineService, Eprj3PcbGeometry, JlcCliService } from "../../src/eda/contracts/eda.ts";

describe("Schematic polish, group boxes, D011 GND pour & manual routing ops", () => {
  it("polishSchematicLabelsInPlace 写入 sheet.mainDoc.docIndex（而非硬编码 0）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-sch-polish-"));
    try {
      const schDir = join(dir, "sch", "Main");
      await mkdir(schDir, { recursive: true });
      await writeFile(
        join(dir, "demo.eprj3"),
        JSON.stringify({ name: "demo", schematics: [{ name: "Main", sheets: [{ name: "P1" }] }] }),
        "utf-8"
      );

      // docIndex = 0 是嵌入式 SYMBOL 文档；docIndex = 1 才是主 SCH_PAGE 文档（模拟客户端保存后的块序）
      const symUuid = "sym_cap_01";
      const lines = [
        serializeV3LogRecord({ type: "DOCHEAD", ticket: 1 }, { docType: "SYMBOL", uuid: symUuid }),
        serializeV3LogRecord(
          { type: "PIN", ticket: 2, id: "p1" },
          { x: 0, y: 15, rotation: 90, length: 10, number: "1", name: "1" }
        ),
        serializeV3LogRecord(
          { type: "PIN", ticket: 3, id: "p2" },
          { x: 0, y: -15, rotation: 270, length: 10, number: "2", name: "2" }
        ),
        serializeV3LogRecord({ type: "DOCHEAD", ticket: 10 }, { docType: "SCH_PAGE", uuid: "page_01" }),
        serializeV3LogRecord(
          { type: "COMPONENT", ticket: 11, id: "comp_c2" },
          { x: 515, y: 300, rotation: 0, attrs: { SymbolName: JSON.stringify({ uuid: symUuid }) } }
        ),
        serializeV3LogRecord(
          { type: "ATTR", ticket: 12, id: "attr_des_c2" },
          { parentId: "comp_c2", key: "Designator", value: "C2", valueVisible: true, x: 561.5, y: 307, align: "LEFT_BOTTOM" }
        ),
        serializeV3LogRecord(
          { type: "ATTR", ticket: 13, id: "attr_name_c2" },
          { parentId: "comp_c2", key: "Name", value: "10uF", valueVisible: true, x: 565, y: 307, align: "CENTER_MIDDLE" }
        ),
        serializeV3LogRecord({ type: "ATTR", ticket: 14, id: "nc1" },
          { parentId: "comp_c2-p1", key: "NO_CONNECT", value: "yes" }),
        serializeV3LogRecord({ type: "ATTR", ticket: 15, id: "nc2" },
          { parentId: "comp_c2-p2", key: "NO_CONNECT", value: "no" }),
        serializeV3LogRecord({ type: "WIRE", ticket: 16, id: "w1" }, {}),
        serializeV3LogRecord({ type: "ATTR", ticket: 17, id: "net1" },
          { parentId: "w1", key: "NET", value: "OUT2", valueVisible: true, x: 100, y: 100, align: "LEFT_BOTTOM" }),
        serializeV3LogRecord({ type: "TEXT", ticket: 18, id: "title" },
          { x: 105, y: 105, value: "输出", align: "LEFT_BOTTOM" })
      ];
      await writeFile(join(schDir, "P1.esch2"), `${lines.join("\n")}\n`, "utf-8");

      const first = await polishSchematicLabelsInPlace(dir, ".", { refs: ["C2"] });
      assert.equal(first.ok, true);
      assert.equal(first.attrsMoved, 1);
      assert.equal(first.changes[0]?.ref, "C2");
      assert.equal(first.changes[0]?.key, "Name");

      // 再次运行必须识别到已移动并保持 0 改动（此前写入 docIndex=0 会导致反复报告同一改动）
      const labels = await polishSchematicLabelsInPlace(dir, ".");
      assert.equal(labels.attrsMoved, 1);
      assert.equal(labels.changes[0]?.key, "NET");
      assert.equal(labels.changes[0]?.align, "LEFT_TOP");
      const second = await polishSchematicLabelsInPlace(dir, ".");
      assert.equal(second.attrsMoved, 0);

      // 确认改动确实落在 mainDoc（docIndex=1）而非嵌入式 SYMBOL（docIndex=0）
      const reloaded = await loadEprj3Project(dir, ".");
      assert.equal(reloaded.sheets[0]?.mainDoc.docIndex, 1);
      const updatedName = reloaded.sheets[0]?.mainDoc.activeRecords.get("attr_name_c2");
      assert.ok(updatedName);
      assert.notEqual(updatedName.body["y"], 307);
      const net = reloaded.sheets[0]?.mainDoc.activeRecords.get("net1")?.body;
      assert.deepEqual([net?.["x"], net?.["y"], net?.["value"], net?.["parentId"]], [100, 100, "OUT2", "w1"]);
      const { ercFindings } = runErcAndLint(extractProjectGeometry(reloaded), undefined, reloaded);
      assert.deepEqual(ercFindings.filter((f) => f.code === "E001").map((f) => f.objects), [["C2.2"]]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("autoWireSchematic fittedGroups 左侧底排分区触及 x=450 时不抬升 minY 压住上排分区", () => {
    const spec: DesignSpec = {
      projectName: "group_clamp_test",
      board: { widthMm: 40, heightMm: 30, layers: 2 },
      components: [
        { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
        { ref: "R2", value: "10k", symbol: "RES", footprint: "R0603" },
        { ref: "C1", value: "100nF", symbol: "CAP", footprint: "C0603" }
      ],
      nets: {
        VCC: ["R1.1", "R2.1"],
        SIG: ["R1.2", "R2.2", "C1.1"],
        GND: ["C1.2"]
      },
      sch: {
        autoWire: true,
        autoPlaceGroups: [["R1"], ["R2", "C1"]],
        place: [
          { ref: "R1", sheet: "P1", x: 200, y: 500, rotation: 270 },
          { ref: "R2", sheet: "P1", x: 430, y: 260, rotation: 270 },
          { ref: "C1", sheet: "P1", x: 200, y: 120, rotation: 270 }
        ],
        groups: [
          { sheet: "P1", title: "上排分组", x: 80, y: 400, width: 320, height: 200 },
          { sheet: "P1", title: "左下分组", x: 80, y: 80, width: 360, height: 300 }
        ],
        wires: []
      }
    };

    const wired = autoWireSchematic(spec);
    const topBox = wired.sch.groups?.find((g) => g.title === "上排分组");
    const bottomBox = wired.sch.groups?.find((g) => g.title === "左下分组");
    assert.ok(topBox && bottomBox);
    // 左下分组原 y=80 (<205)，不能被抬升到 205，且上边不能压入上排分组 y=400
    assert.ok(bottomBox.y <= 120, `期望 bottomBox.y <= 120 实际 ${bottomBox.y}`);
    assert.ok(
      bottomBox.y + bottomBox.height <= topBox.y,
      `期望左下分组顶边 (${bottomBox.y + bottomBox.height}) <= 上排分组底边 (${topBox.y})`
    );
    assert.ok(bottomBox.x + bottomBox.width <= 445, `期望左下分组右边 (${bottomBox.x + bottomBox.width}) <= 445`);
  });

  it("D011 仅在同名地网有填充记录时降级为 warning", () => {
    const makeBoard = (hasPours: boolean): Eprj3PcbGeometry => ({
      pcbName: "demo",
      relPath: "pcb/demo.epcb2",
      hasPours,
      hasBottomLayerComponents: false,
      warnings: [],
      components: [
        {
          recordId: "c1",
          designator: "C1",
          value: "100nF",
          footprintName: "C0603",
          footprintUuid: "fp1",
          layerId: 1,
          isBottomLayer: false,
          locked: false,
          angle: 0,
          origin: pcbPoint(100, 100),
          bbox: { minX: 80, minY: 80, maxX: 120, maxY: 120 },
          pads: [
            { padId: "p1", number: "1", local: pcbPoint(-15, 0), pcbAt: pcbPoint(85, 100), width: asPcbMil(20), height: asPcbMil(20), netName: "SIG", layerId: 1 },
            { padId: "p2", number: "2", local: pcbPoint(15, 0), pcbAt: pcbPoint(115, 100), width: asPcbMil(20), height: asPcbMil(20), netName: "GND", layerId: 1 }
          ]
        },
        {
          recordId: "c2",
          designator: "C2",
          value: "100nF",
          footprintName: "C0603",
          footprintUuid: "fp1",
          layerId: 1,
          isBottomLayer: false,
          locked: false,
          angle: 0,
          origin: pcbPoint(300, 100),
          bbox: { minX: 280, minY: 80, maxX: 320, maxY: 120 },
          pads: [
            { padId: "p3", number: "1", local: pcbPoint(-15, 0), pcbAt: pcbPoint(285, 100), width: asPcbMil(20), height: asPcbMil(20), netName: "SIG", layerId: 1 },
            { padId: "p4", number: "2", local: pcbPoint(15, 0), pcbAt: pcbPoint(315, 100), width: asPcbMil(20), height: asPcbMil(20), netName: "GND", layerId: 1 }
          ]
        }
      ],
      tracks: [],
      vias: []
    });

    const ground = { netName: "GND", layerId: 1, filled: true, width: 1, path: [], order: 1, keepIsland: false, pourType: "SOLID" };
    const signal = { ...ground, netName: "SIG" };
    const withPour = checkPcbCopperConnectivity({ ...makeBoard(true), pours: [ground, signal] });
    const gndWithPour = withPour.find((f) => f.objects?.[0] === "GND");
    const sigWithPour = withPour.find((f) => f.objects?.[0] === "SIG");
    assert.equal(gndWithPour?.severity, "warning");
    assert.equal(sigWithPour?.severity, "error");

    for (const board of [makeBoard(false), makeBoard(true),
      { ...makeBoard(true), pours: [signal] }, { ...makeBoard(true), pours: [{ ...ground, filled: false }] }]) {
      const findings = checkPcbCopperConnectivity(board);
      assert.equal(findings.find((f) => f.objects?.[0] === "GND")?.severity, "error");
    }
  });

  it("parsePcbTransactionOp 与 projectCopper 完整支持手工走线与丝印操作", () => {
    const poly = parsePcbTransactionOp(
      { op: "add_polyline", net: "VBUS", layerId: 1, widthMil: 20, points: [{ x: 100, y: 100 }, { x: 200, y: 100 }, { x: 250, y: 150 }] },
      0
    );
    assert.equal(poly.op, "add_polyline");

    const delTrack = parsePcbTransactionOp({ op: "delete_track", ids: ["t1"] }, 1);
    const delVia = parsePcbTransactionOp({ op: "delete_via", ids: ["v1"] }, 2);
    const delNet = parsePcbTransactionOp({ op: "delete_net_routing", nets: ["SIG"] }, 3);
    const moveSilk = parsePcbTransactionOp({ op: "move_silkscreen", ref: "C6", xMil: 610, yMil: 550, angle: 90 }, 4);
    assert.equal(delTrack.op, "delete_track");
    assert.equal(delVia.op, "delete_via");
    assert.equal(delNet.op, "delete_net_routing");
    assert.equal(moveSilk.op, "move_silkscreen");

    const baseBoard: Eprj3PcbGeometry = {
      pcbName: "demo",
      relPath: "pcb/demo.epcb2",
      hasPours: false,
      hasBottomLayerComponents: false,
      warnings: [],
      components: [],
      tracks: [
        { recordId: "t1", netName: "OLD", layerId: 1, width: asPcbMil(10), start: pcbPoint(0, 0), end: pcbPoint(50, 0), locked: false },
        { recordId: "t2", netName: "SIG", layerId: 1, width: asPcbMil(10), start: pcbPoint(0, 20), end: pcbPoint(50, 20), locked: false }
      ],
      vias: [
        { recordId: "v1", netName: "OLD", center: pcbPoint(50, 0), holeDiameter: asPcbMil(12), viaDiameter: asPcbMil(24), locked: false },
        { recordId: "v2", netName: "SIG", center: pcbPoint(50, 20), holeDiameter: asPcbMil(12), viaDiameter: asPcbMil(24), locked: false }
      ]
    };
    const projected = projectCopper(baseBoard, [delTrack, delVia, delNet, poly]);
    assert.equal(projected.tracks.length, 2);
    assert.equal(projected.tracks[0]?.netName, "VBUS");
    assert.equal(projected.vias.length, 0);
  });

  it("prepareTransactionOps 自动拆分 T 接交点、裁剪同网重叠段并保留原始调用索引", () => {
    const baseBoard: Eprj3PcbGeometry = {
      pcbName: "demo",
      relPath: "pcb/demo.epcb2",
      hasPours: false,
      hasBottomLayerComponents: false,
      warnings: [],
      components: [],
      tracks: [
        // 已有 T 接支线：端点 (544.12, 340) 落在即将新增的水平母线中部
        { recordId: "t_branch", netName: "VBUS", layerId: 2, width: asPcbMil(20), start: pcbPoint(544.12, 340), end: pcbPoint(544.12, 515), locked: false }
      ],
      vias: []
    };

    const prepared = prepareTransactionOps(baseBoard, [
      // op 0: 水平母线 (370,340)->(558.06,340)，中部经过已有支线端点 (544.12,340)
      { op: "add_polyline", net: "VBUS", layerId: 2, widthMil: 20, points: [{ x: 370, y: 340 }, { x: 558.06, y: 340 }] },
      // op 1: 局部重合回折段 (558.06,340)->(544.12,340)->(544.12,200)，前段重合应自动裁剪而非整批报错
      { op: "add_polyline", net: "VBUS", layerId: 2, widthMil: 20, points: [{ x: 558.06, y: 340 }, { x: 544.12, y: 340 }, { x: 544.12, y: 200 }] },
      // op 2: 过孔（原始索引必须仍映射为 2）
      { op: "add_via", net: "VBUS", xMil: 370, yMil: 340, holeMil: 12, diameterMil: 24 }
    ]);

    const tracks = prepared.operations.filter((o) => o.op === "add_track");
    // 水平母线必须被自动拆成 (370,340)->(544.12,340) 与 (544.12,340)->(558.06,340) 两段，加上非重合支段共 3 段
    assert.equal(tracks.length, 3);
    assert.ok(tracks.some((t) => t.startX === 370 && t.endX === 544.12 && t.startY === 340 && t.endY === 340));
    assert.ok(tracks.some((t) => t.startX === 544.12 && t.endX === 558.06 && t.startY === 340 && t.endY === 340));
    assert.ok(tracks.some((t) => t.startX === 544.12 && t.endX === 544.12 && Math.min(t.startY, t.endY) === 200 && Math.max(t.startY, t.endY) === 340));

    // 过孔的 origIndex 必须保持为原始调用索引 2（而非展开后的下标 3）
    const viaPos = prepared.operations.findIndex((o) => o.op === "add_via");
    assert.ok(viaPos >= 0);
    assert.equal(prepared.origIndexes[viaPos], 2);
  });

  it("runPcbTransaction(dryRun=true) 离线毫秒级检出新增 D002 冲突且不启动客户端会话", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-tx-dryrun-"));
    try {
      const board: Eprj3PcbGeometry = {
        pcbName: "demo",
        relPath: "pcb/demo.epcb2",
        hasPours: false,
        hasBottomLayerComponents: false,
        warnings: [],
        components: [],
        tracks: [
          { recordId: "t_exist", netName: "CH1_RC", layerId: 1, width: asPcbMil(10), start: pcbPoint(100, 200), end: pcbPoint(300, 200), locked: false }
        ],
        vias: []
      };
      let cliCalled = false;
      const stubCli = {
        openHeadlessSession: async () => {
          cliCalled = true;
          throw new Error("dryRun 不应启动客户端会话");
        }
      } as unknown as JlcCliService;
      const stubEprj3 = {
        queryGeometry: async () => ({ projectName: "demo", projectDir: dir, sheets: [], pcbs: [board] })
      } as unknown as Eprj3EngineService;

      const mfg = createEdaManufactureService(dir, stubCli, stubEprj3);
      const clash = await mfg.runPcbTransaction!(".", {
        action: "execute",
        dryRun: true,
        operations: [
          { op: "add_polyline", net: "CH1_OUT", layerId: 1, widthMil: 10, points: [{ x: 200, y: 150 }, { x: 200, y: 250 }] }
        ]
      });
      assert.equal(cliCalled, false);
      assert.equal(clash.dryRun, true);
      assert.equal(clash.ok, false);
      assert.ok(clash.drcNotices?.some((n) => n.includes("[D002]") && n.includes("operations[0]") && n.includes("CH1_OUT")));

      const clean = await mfg.runPcbTransaction!(".", {
        action: "execute",
        dryRun: true,
        operations: [
          { op: "add_polyline", net: "CH1_OUT", layerId: 2, widthMil: 10, points: [{ x: 200, y: 150 }, { x: 200, y: 250 }] }
        ]
      });
      assert.equal(cliCalled, false);
      assert.equal(clean.dryRun, true);
      assert.equal(clean.ok, true);
      assert.equal(clean.drcNotices, undefined);

      // 验证 delete_net_routing 兼容单数 net 字段与 route_net 解析
      const delSingle = parsePcbTransactionOp({ op: "delete_net_routing", net: "T1_TH" }, 0);
      assert.deepEqual(delSingle, { op: "delete_net_routing", nets: ["T1_TH"] });
      const routeNetOp = parsePcbTransactionOp({ op: "route_net", net: "VBUS", widthMil: 20, minWidthMil: 12 }, 1);
      assert.deepEqual(routeNetOp, { op: "route_net", net: "VBUS", widthMil: 20, minWidthMil: 12 });

      // 验证 route_net 在 dryRun=true 下可为多焊盘网络生成 0 冲突路径而不启动客户端
      const powerBoard: Eprj3PcbGeometry = {
        pcbName: "demo",
        relPath: "pcb/demo.epcb2",
        outline: {
          recordId: "outline_1",
          bbox: { minX: 0, minY: 0, maxX: 600, maxY: 400 },
          widthMil: asPcbMil(600),
          heightMil: asPcbMil(400),
          polygon: [pcbPoint(0, 0), pcbPoint(600, 0), pcbPoint(600, 400), pcbPoint(0, 400)]
        },
        hasPours: false,
        hasBottomLayerComponents: false,
        warnings: [],
        components: [
          {
            recordId: "c1", designator: "C1", value: "10uF", footprintName: "C0805", footprintUuid: "fp1",
            layerId: 1, isBottomLayer: false, locked: false, angle: 0,
            origin: pcbPoint(120, 200), bbox: { minX: 100, minY: 180, maxX: 140, maxY: 220 },
            pads: [{ padId: "p1", number: "1", local: pcbPoint(0, 0), pcbAt: pcbPoint(120, 200), width: asPcbMil(20), height: asPcbMil(20), netName: "VBUS", layerId: 1 }]
          },
          {
            recordId: "c2", designator: "C2", value: "10uF", footprintName: "C0805", footprintUuid: "fp1",
            layerId: 1, isBottomLayer: false, locked: false, angle: 0,
            origin: pcbPoint(420, 200), bbox: { minX: 400, minY: 180, maxX: 440, maxY: 220 },
            pads: [{ padId: "p2", number: "1", local: pcbPoint(0, 0), pcbAt: pcbPoint(420, 200), width: asPcbMil(20), height: asPcbMil(20), netName: "VBUS", layerId: 1 }]
          }
        ],
        tracks: [],
        vias: []
      };
      const mfgPower = createEdaManufactureService(dir, stubCli, {
        queryGeometry: async () => ({ projectName: "demo", projectDir: dir, sheets: [], pcbs: [powerBoard] })
      } as unknown as Eprj3EngineService);
      const overlap = { op: "move_component" as const, ref: "C2", xMil: 120, angle: 90 };
      const projected = projectCopper(powerBoard, [overlap]);
      assert.equal(projected.components[1]?.pads[0]?.pcbAt.x, 120);
      assert.equal(powerBoard.components[1]?.pads[0]?.pcbAt.x, 420);
      const dry = await mfgPower.runPcbTransaction!(".", { action: "execute", dryRun: true, operations: [overlap] });
      assert.equal(dry.ok, false);
      assert.match(dry.errors.join(" "), /D013/);
      await assert.rejects(mfgPower.runPcbTransaction!(".", { action: "execute", operations: [overlap] }), /D013/);
      await assert.rejects(mfgPower.runPcbTransaction!(".", {
        action: "execute", operations: [{ ...overlap, xMil: 595 }]
      }), /D014/);
      const routedDry = await mfgPower.runPcbTransaction!(".", {
        action: "execute",
        dryRun: true,
        operations: [routeNetOp]
      });
      assert.equal(cliCalled, false);
      assert.equal(routedDry.ok, true);
      assert.match(routedDry.message, /离线试算通过/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
