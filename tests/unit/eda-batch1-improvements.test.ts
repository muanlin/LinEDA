/**
 * LinEDA - 第一批改造专项回归测试
 *
 * 覆盖：
 * 1. 零依赖交互式 HTML 原理图/PCB 审阅器与审查报告双向深链（interactive-review）；
 * 2. 原理图严苛审计 L011（四路十字交点）、L012（电源/地误用普通标签）、L013（同功能组信号碎片化）；
 * 3. 事务式子电路 Tile 组合器（分压器、晶振负载电容、串联 LED、按键、并联去耦排及沙箱回退）。
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  DesignSpec,
  EdaVerifyReport,
  Eprj3GeometryReport
} from "../../src/eda/contracts/eda.ts";
import { asPcbMil, pcbPoint, sheetPoint } from "../../src/eda/eprj3/units.ts";
import { parseV3LogText } from "../../src/eda/eprj3/log-codec.ts";
import type { LoadedEprj3Project } from "../../src/eda/eprj3/project-loader.ts";
import {
  renderInteractivePreviewHtml,
  renderInteractiveReviewHtml,
  writeInteractiveReviewBundle
} from "../../src/eda/manufacture/interactive-review.ts";
import { runErcAndLint } from "../../src/eda/verify/erc-lint.ts";
import { composeSchematicTiles } from "../../src/eda/design/sch-tiles.ts";
import { autoPlaceSchematic, autoWireSchematic } from "../../src/eda/design/auto-wire.ts";
import { collectSemanticPowerNets } from "../../src/eda/shared/net-semantics.ts";

function makeSampleGeometry(): Eprj3GeometryReport {
  return {
    projectName: "DemoBoard_<Test>",
    projectDir: "/tmp/demo",
    sheets: [
      {
        schematicName: "Schematic1",
        sheetName: "P1",
        relPath: "sch/Schematic1/P1.esch2",
        components: [
          {
            recordId: "c_u1",
            designator: "U1",
            value: "AMS1117-3.3",
            deviceName: "AMS1117-3.3",
            symbolUuid: "sym_u1",
            kind: "component",
            origin: sheetPoint(300, 400),
            rotation: 0,
            isMirror: false,
            pins: [
              { pinId: "p1", number: "1", name: "GND", local: sheetPoint(-30, -10), sheetAt: sheetPoint(270, 390), rotation: 180, length: 10, netName: "GND" },
              { pinId: "p2", number: "2", name: "VOUT", local: sheetPoint(30, 0), sheetAt: sheetPoint(330, 400), rotation: 0, length: 10, netName: "3V3" },
              { pinId: "p3", number: "3", name: "VIN", local: sheetPoint(-30, 10), sheetAt: sheetPoint(270, 410), rotation: 180, length: 10, netName: "VBUS" }
            ],
            bbox: { minX: 280, minY: 380, maxX: 320, maxY: 420 }
          },
          {
            recordId: "c_r1",
            designator: "R1",
            value: "1k",
            deviceName: "RES_0603",
            symbolUuid: "sym_r1",
            kind: "component",
            origin: sheetPoint(440, 400),
            rotation: 0,
            isMirror: false,
            pins: [
              { pinId: "p1", number: "1", name: "1", local: sheetPoint(-20, 0), sheetAt: sheetPoint(420, 400), rotation: 180, length: 10, netName: "3V3" },
              { pinId: "p2", number: "2", name: "2", local: sheetPoint(20, 0), sheetAt: sheetPoint(460, 400), rotation: 0, length: 10, netName: "LED_A" }
            ],
            bbox: { minX: 430, minY: 394, maxX: 450, maxY: 406 }
          },
          {
            recordId: "f_gnd",
            designator: "GND",
            value: "GND",
            deviceName: "GND",
            symbolUuid: "sym_gnd",
            kind: "power",
            globalNet: "GND",
            origin: sheetPoint(270, 360),
            rotation: 0,
            isMirror: false,
            pins: [],
            bbox: { minX: 264, minY: 350, maxX: 276, maxY: 360 }
          }
        ],
        wires: [
          {
            recordId: "w1",
            netName: "3V3",
            segments: [
              { start: sheetPoint(330, 400), end: sheetPoint(420, 400) }
            ]
          }
        ]
      }
    ],
    pcbs: [
      {
        pcbName: "PCB1",
        relPath: "pcb/PCB1.epcb2",
        outline: {
          recordId: "out1",
          cornerRadiusMil: 78.74,
          bbox: { minX: 0, minY: 0, maxX: 1200, maxY: 800 },
          widthMil: asPcbMil(1200),
          heightMil: asPcbMil(800),
          polygon: [pcbPoint(0, 0), pcbPoint(1200, 0), pcbPoint(1200, 800), pcbPoint(0, 800)]
        },
        components: [
          {
            recordId: "pc_u1",
            designator: "U1",
            value: "AMS1117-3.3",
            footprintName: "SOT-223",
            footprintUuid: "fp_u1",
            layerId: 1,
            isBottomLayer: false,
            locked: false,
            origin: pcbPoint(400, 400),
            angle: 0,
            pads: [
              { padId: "pad1", number: "1", layerId: 1, local: pcbPoint(-90, -80), pcbAt: pcbPoint(310, 320), width: asPcbMil(40), height: asPcbMil(70), netName: "GND" },
              { padId: "pad2", number: "2", layerId: 1, local: pcbPoint(0, -80), pcbAt: pcbPoint(400, 320), width: asPcbMil(40), height: asPcbMil(70), netName: "3V3" }
            ],
            bbox: { minX: 280, minY: 280, maxX: 520, maxY: 520 }
          }
        ],
        tracks: [
          {
            recordId: "tr1",
            netName: "3V3",
            layerId: 1,
            width: asPcbMil(15),
            start: pcbPoint(400, 320),
            end: pcbPoint(700, 320),
            locked: false
          }
        ],
        vias: [
          {
            recordId: "v1",
            netName: "GND",
            center: pcbPoint(310, 260),
            holeDiameter: asPcbMil(12),
            viaDiameter: asPcbMil(24),
            locked: false
          }
        ],
        hasBottomLayerComponents: false,
        warnings: []
      }
    ]
  };
}

describe("Batch 1 - 交互式 HTML 审阅器与审查报告", () => {
  it("生成零依赖交互式原理图/PCB preview.html 与带深链的 review.html", async () => {
    const geom = makeSampleGeometry();
    const verifyReport: EdaVerifyReport = {
      ok: false,
      projectName: geom.projectName,
      projectDir: geom.projectDir,
      gatesExecuted: ["format", "erc", "lint", "intent", "netlist", "drc"],
      errorCount: 1,
      warningCount: 1,
      infoCount: 0,
      countsByGate: {
        format: { errors: 0, warnings: 0 },
        erc: { errors: 1, warnings: 0 },
        lint: { errors: 0, warnings: 1 },
        intent: { errors: 0, warnings: 0 },
        netlist: { errors: 0, warnings: 0 },
        drc: { errors: 0, warnings: 0 }
      },
      findings: [
        {
          gate: "erc",
          code: "E002",
          severity: "error",
          message: "单脚网络 LED_A",
          objects: ["R1.2", "LED_A"],
          fixHint: "请补全对端连接"
        },
        {
          gate: "drc",
          code: "D002",
          severity: "warning",
          message: "间距提示",
          objects: ["U1", "3V3"],
          fixHint: "请复核净距"
        }
      ],
      verifiedLocally: ["ERC 已检查"],
      mustVerifyInClient: ["客户端真实 DRC"]
    };

    const previewHtml = renderInteractivePreviewHtml(geom, { verifyReport });
    assert.ok(previewHtml.includes("<!doctype html>"));
    assert.ok(!previewHtml.includes("<script src="), "预览页必须零外部脚本依赖");
    assert.ok(previewHtml.includes('data-ref="U1"'));
    assert.ok(previewHtml.includes('data-net="3V3"'));
    assert.ok(previewHtml.includes("PCB · PCB1"));
    assert.ok(previewHtml.includes("DemoBoard_&lt;Test&gt;"), "HTML 标题应转义尖括号");

    const reviewHtml = renderInteractiveReviewHtml(verifyReport, { geometry: geom });
    assert.ok(reviewHtml.includes('href="preview.html#part=R1"'), "引脚对象 R1.2 应链接到器件 R1");
    assert.ok(reviewHtml.includes('href="preview.html#pcb=1&amp;part=U1"'), "DRC 问题中的 U1 应优先链接到 PCB 视图");
    assert.ok(reviewHtml.includes('href="preview.html#pcb=1&amp;net=3V3"'), "DRC 问题中的网络 3V3 应链接到 PCB 视图");

    const dir = await mkdtemp(join(tmpdir(), "lineda-html-review-"));
    try {
      const written = await writeInteractiveReviewBundle(dir, geom, verifyReport);
      const savedPreview = await readFile(written.previewPath, "utf8");
      const savedReview = await readFile(written.reviewPath, "utf8");
      assert.ok(savedPreview.includes('data-ref="U1"'));
      assert.ok(savedReview.includes('href="preview.html#part=R1"'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Batch 1 - 原理图审计 L011 / L012 / L013", () => {
  it("L011 拦截四路十字导线交点，但不误报两条无点交叉的异网导线", () => {
    const geom: Eprj3GeometryReport = {
      projectName: "FourWayTest",
      projectDir: "/tmp/fourway",
      sheets: [
        {
          schematicName: "Schematic1",
          sheetName: "P1",
          relPath: "sch/Schematic1/P1.esch2",
          components: [],
          wires: [
            // 在 (100, 100) 构成真正的四路十字交点
            {
              recordId: "w_h",
              netName: "SIG_CROSS",
              segments: [{ start: sheetPoint(50, 100), end: sheetPoint(150, 100) }]
            },
            {
              recordId: "w_up",
              netName: "SIG_CROSS",
              segments: [{ start: sheetPoint(100, 100), end: sheetPoint(100, 140) }]
            },
            {
              recordId: "w_dn",
              netName: "SIG_CROSS",
              segments: [{ start: sheetPoint(100, 100), end: sheetPoint(100, 60) }]
            },
            // 在 (300, 100) 两条异网导线单纯无点交叉（无共同端点）
            {
              recordId: "w_a",
              netName: "NET_A",
              segments: [{ start: sheetPoint(250, 100), end: sheetPoint(350, 100) }]
            },
            {
              recordId: "w_b",
              netName: "NET_B",
              segments: [{ start: sheetPoint(300, 50), end: sheetPoint(300, 150) }]
            }
          ]
        }
      ],
      pcbs: []
    };

    const { lintFindings } = runErcAndLint(geom);
    const l011 = lintFindings.filter((f) => f.code === "L011");
    assert.equal(l011.length, 1, "应仅检出 1 处真实四路十字交点");
    assert.equal(l011[0]!.location?.x, 100);
    assert.equal(l011[0]!.location?.y, 100);
  });

  it("L012 拦截缺少原生 Power/Ground 符号却开启可见导线标签的电源/地网络", () => {
    const rawDoc = [
      '{"type":"DOCHEAD","ticket":1}||{"docType":"SCH_PAGE","uuid":"p1"}|',
      '{"type":"WIRE","ticket":2,"id":"w_pwr"}||{"line":[[100,100,200,100]]}|',
      '{"type":"ATTR","ticket":3,"id":"a_pwr"}||{"parentId":"w_pwr","key":"NET","value":"3V3","valueVisible":true,"x":150,"y":108}|'
    ].join("\n");
    const logFile = parseV3LogText(rawDoc);
    const loaded: LoadedEprj3Project = {
      projectName: "L012Test",
      projectDir: "/tmp/l012",
      manifestPath: "/tmp/l012/project.json",
      format: "eprj3",
      manifest: {
        name: "L012Test",
        format: "eprj3",
        schematics: [],
        pcbs: []
      },
      sheets: [
        {
          schematicName: "Schematic1",
          sheetName: "P1",
          relPath: "sch/Schematic1/P1.esch2",
          absPath: "/tmp/l012/sch/Schematic1/P1.esch2",
          logFile,
          mainDoc: logFile.documents[0]!,
          embeddedDocsByUuid: new Map()
        }
      ],
      pcbs: []
    };
    const geom: Eprj3GeometryReport = {
      projectName: "L012Test",
      projectDir: "/tmp/l012",
      sheets: [
        {
          schematicName: "Schematic1",
          sheetName: "P1",
          relPath: "sch/Schematic1/P1.esch2",
          components: [],
          wires: [
            {
              recordId: "w_pwr",
              netName: "3V3",
              segments: [{ start: sheetPoint(100, 100), end: sheetPoint(200, 100) }]
            }
          ]
        }
      ],
      pcbs: []
    };

    const { lintFindings } = runErcAndLint(geom, undefined, loaded);
    const l012 = lintFindings.filter((f) => f.code === "L012");
    assert.equal(l012.length, 1);
    assert.ok(l012[0]!.objects?.includes("3V3"));
  });

  it("L013 拦截同功能组内被拆成多段分立导线的局部信号网络", () => {
    const spec: DesignSpec = {
      projectName: "L013Test",
      board: { widthMm: 30, heightMm: 20, layers: 2 },
      components: [
        { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" },
        { ref: "R2", value: "10k", symbol: "RES", footprint: "R0603" }
      ],
      nets: {
        VBUS: ["R1.1"],
        FB_MID: ["R1.2", "R2.1"],
        GND: ["R2.2"]
      },
      sch: {
        autoPlaceGroups: [["R1", "R2"]],
        groupTitles: ["反馈分压"],
        place: [],
        wires: []
      }
    };
    const geom: Eprj3GeometryReport = {
      projectName: "L013Test",
      projectDir: "/tmp/l013",
      sheets: [
        {
          schematicName: "Schematic1",
          sheetName: "P1",
          relPath: "sch/Schematic1/P1.esch2",
          components: [
            {
              recordId: "c1",
              designator: "R1",
              value: "10k",
              deviceName: "RES",
              symbolUuid: "s1",
              kind: "component",
              origin: sheetPoint(200, 400),
              rotation: 0,
              isMirror: false,
              pins: [
                { pinId: "p1", number: "1", name: "1", local: sheetPoint(-20, 0), sheetAt: sheetPoint(180, 400), rotation: 180, length: 10 },
                { pinId: "p2", number: "2", name: "2", local: sheetPoint(20, 0), sheetAt: sheetPoint(220, 400), rotation: 0, length: 10 }
              ],
              bbox: { minX: 190, minY: 395, maxX: 210, maxY: 405 }
            },
            {
              recordId: "c2",
              designator: "R2",
              value: "10k",
              deviceName: "RES",
              symbolUuid: "s2",
              kind: "component",
              origin: sheetPoint(400, 400),
              rotation: 0,
              isMirror: false,
              pins: [
                { pinId: "p1", number: "1", name: "1", local: sheetPoint(-20, 0), sheetAt: sheetPoint(380, 400), rotation: 180, length: 10 },
                { pinId: "p2", number: "2", name: "2", local: sheetPoint(20, 0), sheetAt: sheetPoint(420, 400), rotation: 0, length: 10 }
              ],
              bbox: { minX: 390, minY: 395, maxX: 410, maxY: 405 }
            }
          ],
          wires: [
            // 两段分立同名短线，未实体直连
            { recordId: "w_fb1", netName: "FB_MID", segments: [{ start: sheetPoint(220, 400), end: sheetPoint(250, 400) }] },
            { recordId: "w_fb2", netName: "FB_MID", segments: [{ start: sheetPoint(380, 400), end: sheetPoint(350, 400) }] }
          ]
        }
      ],
      pcbs: []
    };

    const { lintFindings } = runErcAndLint(geom, spec);
    const l013 = lintFindings.filter((f) => f.code === "L013");
    assert.equal(l013.length, 1);
    assert.ok(l013[0]!.message.includes("FB_MID"));
  });
});

describe("Batch 1 - 事务式原理图子电路 Tile 组合器", () => {
  it("识别分压器、晶振负载电容、串联 LED 与并联去耦电容排，并由 autoPlaceSchematic 保持同轴对齐", () => {
    const spec: DesignSpec = {
      projectName: "TileCompositionTest",
      board: { widthMm: 40, heightMm: 30, layers: 2 },
      components: [
        { ref: "R1", value: "100k", symbol: "RES", footprint: "R0603" },
        { ref: "R2", value: "20k", symbol: "RES", footprint: "R0603" },
        { ref: "Y1", value: "16MHz", symbol: "XTAL2", footprint: "SMD3225", customPins: [
          { number: "1", name: "XIN", x: -20, y: 0, rotation: 180, length: 10 },
          { number: "2", name: "XOUT", x: 20, y: 0, rotation: 0, length: 10 }
        ] },
        { ref: "C1", value: "18pF", symbol: "CAP", footprint: "C0603" },
        { ref: "C2", value: "18pF", symbol: "CAP", footprint: "C0603" },
        { ref: "R3", value: "1k", symbol: "RES", footprint: "R0603" },
        { ref: "LED1", value: "GREEN", symbol: "LED", footprint: "LED0603" },
        { ref: "C3", value: "100nF", symbol: "CAP", footprint: "C0603" },
        { ref: "C4", value: "10uF", symbol: "CAP", footprint: "C0805" },
        { ref: "C5", value: "1uF", symbol: "CAP", footprint: "C0603" }
      ],
      nets: {
        "3V3": ["R1.1", "R3.1", "C3.1", "C4.1", "C5.1"],
        GND: ["R2.2", "C1.2", "C2.2", "LED1.2", "C3.2", "C4.2", "C5.2"],
        FB: ["R1.2", "R2.1"],
        XTAL_IN: ["Y1.1", "C1.1"],
        XTAL_OUT: ["Y1.2", "C2.1"],
        LED_A: ["R3.2", "LED1.1"]
      },
      sch: {
        autoWire: true,
        autoPlaceGroups: [
          ["R1", "R2", "R3", "LED1"],
          ["Y1", "C1", "C2"],
          ["C3", "C4", "C5"]
        ],
        groupTitles: ["分压与指示", "时钟晶振", "去耦电容排"],
        place: [],
        wires: []
      }
    };

    const powerNets = collectSemanticPowerNets(spec);
    const cellSizes = new Map(spec.components.map((c) => [c.ref, { w: 95, h: 85 }] as const));

    const g0Tiles = composeSchematicTiles(["R1", "R2", "R3", "LED1"], spec, powerNets, cellSizes);
    assert.ok(g0Tiles.some((t) => t.role === "divider"), "应识别 R1+R2 分压器 Tile");
    assert.ok(g0Tiles.some((t) => t.role === "series_led"), "应识别 R3+LED1 串联指示灯 Tile");

    const g1Tiles = composeSchematicTiles(["Y1", "C1", "C2"], spec, powerNets, cellSizes);
    assert.equal(g1Tiles.length, 1);
    assert.equal(g1Tiles[0]!.role, "crystal");

    const g2Tiles = composeSchematicTiles(["C3", "C4", "C5"], spec, powerNets, cellSizes);
    assert.equal(g2Tiles.length, 1);
    assert.equal(g2Tiles[0]!.role, "rail_bank");

    // 端到端自动布局 + 自动连线：检查同轴对齐与 A4 安全区
    const placed = autoWireSchematic(autoPlaceSchematic(spec));
    const byRef = new Map(placed.sch.place.map((p) => [p.ref, p] as const));
    assert.equal(byRef.get("R1")!.x, byRef.get("R2")!.x, "分压电阻 R1/R2 应同 X 轴竖直对齐");
    assert.ok(byRef.get("R1")!.y > byRef.get("R2")!.y, "上拉电阻 R1 应位于下拉电阻 R2 上方");
    assert.equal(byRef.get("R3")!.x, byRef.get("LED1")!.x, "限流电阻 R3 与 LED1 应同列对齐");
    assert.equal(byRef.get("C3")!.y, byRef.get("C4")!.y, "去耦电容排应水平等高对齐");
    assert.equal(byRef.get("C4")!.y, byRef.get("C5")!.y, "去耦电容排应水平等高对齐");
    assert.ok(byRef.get("C1")!.x < byRef.get("Y1")!.x && byRef.get("C2")!.x > byRef.get("Y1")!.x, "晶振两侧负载电容应左右对称");
    assert.ok(byRef.get("Y1")!.y > byRef.get("C1")!.y, "晶振应位于负载电容上方");

    // 沙箱尺寸受限时事务回退为单件单元，绝不丢件
    const fallback = composeSchematicTiles(["C3", "C4", "C5"], spec, powerNets, cellSizes, {
      maxTileWidth: 100,
      maxTileHeight: 100
    });
    assert.equal(fallback.length, 3);
    assert.ok(fallback.every((t) => t.role === "single"));
  });
});
