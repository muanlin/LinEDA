import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  DesignSpec,
  EdaLibraryDeviceItem,
  JlcCliService
} from "../../src/eda/contracts/eda.ts";
import { passiveSearchKeyword, rankAndFilterLibraryItems } from "../../src/eda/cli/library.ts";
import { checkDesignPartIdentity } from "../../src/eda/design/part-identity-gate.ts";
import { screenDesignElectrical } from "../../src/eda/design/electrical-screen.ts";
import { resolveNonOverlappingSchAttrs } from "../../src/eda/design/project-builder.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { renderOfflineSchematicPng } from "../../src/eda/manufacture/offline-preview.ts";
import {
  computeNormalizedCropRect,
  cropPngRegion,
  decodePngRgb,
  hasVisiblePngContent
} from "../../src/eda/manufacture/png-check.ts";
import { createEdaManufactureService } from "../../src/eda/manufacture/service.ts";
import { collectSemanticPowerNets, isPowerNetName } from "../../src/eda/shared/net-semantics.ts";
import { createEdaJlcSkillService } from "../../src/eda/skill/jlc-skill-adapter.ts";

function minimalOfflineSpec(): DesignSpec {
  return {
    projectName: "hardening_demo",
    schematicTitle: "hardening_sch",
    pcbTitle: "hardening_pcb",
    board: { widthMm: 30, heightMm: 20, layers: 2 },
    components: [
      { ref: "R1", value: "10k", symbol: "RES", footprint: "R0603", lcsc: "C25804", stock: 1000 },
      { ref: "C1", value: "100nF", symbol: "CAP", footprint: "C0603", lcsc: "C14663", stock: 2000 }
    ],
    nets: {
      VCC: ["R1.1", "C1.1"],
      GND: ["R1.2", "C1.2"]
    },
    sch: {
      autoWire: true,
      autoPlaceGroups: [["R1", "C1"]],
      place: [],
      wires: []
    },
    pcb: {
      place: [
        { ref: "R1", xMil: 400, yMil: 400, angle: 0, locked: true },
        { ref: "C1", xMil: 700, yMil: 400, angle: 0, locked: true }
      ]
    }
  };
}

test("P0-1: PRE024 拦截 0 库存料号，且库排序中 0 库存基础库排在现货之后", () => {
  const spec: DesignSpec = {
    ...minimalOfflineSpec(),
    components: [
      { ref: "C1", value: "10uF/25V", symbol: "CAP", footprint: "C0603", lcsc: "C96446", stock: 0 },
      { ref: "R1", value: "47Ω", symbol: "RES", footprint: "R0603", lcsc: "C23182", stock: 5000 }
    ]
  };
  const issues = checkDesignPartIdentity(spec);
  assert.ok(
    issues.some((i) => i.code === "PRE024" && i.severity === "error" && i.ref === "C1" && i.message.includes("0 库存")),
    `应报 C1 0 库存错误，实际: ${JSON.stringify(issues)}`
  );
  assert.ok(!issues.some((i) => i.ref === "R1" && i.severity === "error"));

  const zeroStockBasic: EdaLibraryDeviceItem = {
    uuid: "u-zero",
    libraryUuid: "sys",
    name: "CL10A106MA8NRNC",
    supplierId: "C96446",
    footprintName: "C0603",
    symbolUuid: "s1",
    footprintUuid: "f1",
    isBasic: true,
    stock: 0,
    description: "容值: 10uF; 封装: 0603"
  };
  const inStockExt: EdaLibraryDeviceItem = {
    uuid: "u-ok",
    libraryUuid: "sys",
    name: "CL10A106MP8NNNC",
    supplierId: "C19702",
    footprintName: "C0603",
    symbolUuid: "s2",
    footprintUuid: "f2",
    isBasic: false,
    stock: 15000,
    description: "容值: 10uF; 封装: 0603"
  };
  const ranked = rankAndFilterLibraryItems([zeroStockBasic, inStockExt], {
    query: "10uF 0603",
    limit: 5
  });
  assert.equal(ranked[0]?.supplierId, "C19702", "现货器件必须排在 0 库存基础库之前");
});

test("P0-1: PRE025 免声明自动护航通用 TP4056 与 VBUS 分压驱动 PMOS 栅极", () => {
  const spec: DesignSpec = {
    projectName: "auto_screen",
    board: { widthMm: 40, heightMm: 30, layers: 2 },
    batteryCharging: {
      chargerRef: "U1",
      cellMaxChargeVoltage: 4.2,
      cellMaxChargeCurrentMa: 300,
      usbInputLimitMa: 500
    },
    components: [
      {
        ref: "U1",
        value: "TP4056 4.2V 1A ESOP-8",
        device: "TP4056_C42422118",
        symbol: "TP4056",
        footprint: "ESOP-8",
        lcsc: "C42422118",
        customPins: [
          { number: "1", name: "TEMP", x: -30, y: 15 },
          { number: "2", name: "PROG", x: -30, y: 5 },
          { number: "3", name: "GND", x: -30, y: -5 },
          { number: "4", name: "VCC", x: -30, y: -15 },
          { number: "5", name: "BAT", x: 30, y: -15 },
          { number: "8", name: "CE", x: 30, y: 15 }
        ]
      },
      { ref: "R3", value: "1.2k", symbol: "RES", footprint: "R0603" },
      { ref: "D2", value: "B5819W", symbol: "DIODE", footprint: "SOD-123" },
      {
        ref: "Q1",
        value: "AO3401A P-MOS",
        symbol: "PMOS",
        footprint: "SOT-23-3",
        lcsc: "C15127",
        customPins: [
          { number: "1", name: "G", x: -10, y: 0 },
          { number: "2", name: "S", x: 10, y: 10 },
          { number: "3", name: "D", x: 10, y: -10 }
        ]
      },
      { ref: "R7", value: "10k", symbol: "RES", footprint: "R0603" },
      { ref: "R8", value: "100k", symbol: "RES", footprint: "R0603" }
    ],
    nets: {
      VBUS: ["U1.4", "U1.8", "D2.2", "R7.1"],
      GND: ["U1.1", "U1.3", "R3.2", "R8.2"],
      PROG: ["U1.2", "R3.1"],
      BAT_P: ["U1.5", "Q1.3"],
      GATE: ["Q1.1", "R7.2", "R8.1"],
      VLOAD: ["D2.1", "Q1.2"]
    },
    sch: { place: [], wires: [] }
  };

  const result = screenDesignElectrical(spec);
  assert.ok(
    result.issues.some((i) => i.code === "PRE025" && i.severity === "error" && i.ref === "U1" && i.message.includes("1000 mA")),
    `通用 TP4056 1.2k PROG(1000mA) 超出 300mA 上限应报错，实际: ${JSON.stringify(result.issues)}`
  );
  assert.ok(
    result.issues.some((i) => i.code === "PRE025" && i.severity === "warning" && i.ref === "Q1" && i.message.includes("分压")),
    `VBUS 经 R7/R8 分压驱动 PMOS 栅极应发出关断裕量告警，实际: ${JSON.stringify(result.issues)}`
  );
});

test("P0-2 & P0-3: 客户端指纹缓存复用 + 区域截图零冷启本地裁切放大", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "lineda-hardening-cache-"));
  try {
    const eprj3 = createEprj3EngineService(workDir);
    const projDir = join(workDir, "demo_proj");
    const built = await eprj3.buildDesign(minimalOfflineSpec(), { projectDir: projDir, mode: "offline" });
    assert.equal(built.ok, true);
    const geom = await eprj3.queryGeometry(projDir);
    const fullPng = renderOfflineSchematicPng(geom.sheets[0]!);
    assert.equal(hasVisiblePngContent(fullPng), true);

    // 验证纯 Node PNG 局部裁切放大
    const rect = computeNormalizedCropRect(
      { minX: 0, minY: 0, maxX: 1169, maxY: 827 },
      { minX: 100, minY: 200, maxX: 500, maxY: 500 }
    );
    assert.ok(rect);
    const cropped = cropPngRegion(fullPng, rect);
    assert.ok(cropped && hasVisiblePngContent(cropped));
    const decodedFull = decodePngRgb(fullPng)!;
    const decodedCrop = decodePngRgb(cropped)!;
    assert.ok(decodedCrop.width > 0 && decodedCrop.height > 0 && decodedCrop.width <= 1800);
    assert.notEqual(decodedCrop.width / decodedCrop.height, decodedFull.width / decodedFull.height);

    // 验证 manufacture 同指纹复用缓存（DRC/飞线/全图截图均只进客户端 1 次，region 截图 0 冷启裁切）
    let invokeCount = 0;
    const mockCli = {
      async openHeadlessSession() {
        return { sessionId: "s-1", projectPath: projDir, visible: false };
      },
      async closeSession() {},
      async invokeSession(_sid: string, code: string) {
        invokeCount += 1;
        if (code.includes("sch_Drc")) {
          return { ok: true, value: { passed: true, violations: [] } };
        }
        if (code.includes("pcb_Drc")) {
          return { ok: true, value: { passed: true, state: "passed", violations: [] } };
        }
        if (code.includes("getAllNetRatline") || code.includes("ratline") || code.includes("getRatline")) {
          return { ok: true, value: { total: 0, hasMore: false, unroutedNets: [], items: [] } };
        }
        if (code.includes("getAllSchematicPagesInfo") && !code.includes("getPngFile")) {
          return {
            ok: true,
            value: [{ uuid: "page-uuid-1", name: geom.sheets[0]!.sheetName, schematicName: geom.sheets[0]!.schematicName }]
          };
        }
        if (code.includes("getPngFile") || code.includes("renderRegion")) {
          return {
            ok: true,
            value: {
              captured: [{ kind: "sch", title: geom.sheets[0]!.sheetName, pageUuid: "page-uuid-1", base64: fullPng.toString("base64") }]
            }
          };
        }
        return { ok: true, value: { passed: true, violations: [] } };
      }
    } as unknown as JlcCliService;

    const mfg = createEdaManufactureService(workDir, mockCli, eprj3);

    // 1. 原理图 DRC 两次调用仅触发 1 次客户端会话
    const drc1 = await mfg.runClientSchDrc(projDir);
    const drc2 = await mfg.runClientSchDrc(projDir);
    assert.equal(drc1.ok, true);
    assert.equal(drc2.ok, true);
    assert.equal(invokeCount, 1);

    // 2. 全图截图 1 次 + 重复全图截图命中缓存 + region 截图零冷启本地裁切
    const cap1 = await mfg.captureScreenshots(projDir, { doc: "sch" });
    const countAfterFull = invokeCount;
    const cap2 = await mfg.captureScreenshots(projDir, { doc: "sch" });
    assert.equal(cap1.ok, true);
    assert.equal(cap2.ok, true);
    assert.equal(invokeCount, countAfterFull, "同指纹重复全图截图应命中缓存不再调用客户端");

    const capRegion = await mfg.captureScreenshots(projDir, {
      doc: "sch",
      region: { minX: 100, minY: 100, maxX: 500, maxY: 450 }
    });
    assert.equal(capRegion.ok, true);
    assert.equal(capRegion.images[0]?.captureMethod, "region");
    assert.ok(capRegion.images[0]?.filePath.endsWith("_region.png"));
    assert.equal(invokeCount, countAfterFull, "同指纹 region 截图应复用全图零冷启裁切");

    // 3. 修改磁盘工程文件使指纹变化，DRC 缓存自动失效并重新查询客户端
    const pcbPath = join(projDir, "pcb", `${geom.pcbs[0]!.pcbName}.epcb2`);
    const prevPcb = await readFile(pcbPath, "utf8");
    await writeFile(pcbPath, `${prevPcb}\n`, "utf8");
    await mfg.runClientSchDrc(projDir);
    assert.equal(invokeCount, countAfterFull + 1, "工程文件指纹变更后缓存必须自动失效");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("P0-4: 禁止通过只读入口或在缺失 design.json 时运行旧版 report 脚本写出全 0 报告", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "lineda-report-guard-"));
  try {
    const skill = createEdaJlcSkillService({ workspaceRoot: workDir });
    await assert.rejects(
      () => skill.runScript({ script: "report", args: ["--dir", workDir], readOnlyOnly: true }),
      /eda_delivery_report/
    );
    await assert.rejects(
      () => skill.runScript({ script: "report", args: ["--dir", workDir], readOnlyOnly: false }),
      /design\.json/
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("P1-1 & P1-3: BAT_P/B_MINUS 语义对齐、文字防跨模块框与 LED 中英关键词规范化", () => {
  assert.equal(isPowerNetName("BAT_P"), true);
  assert.equal(isPowerNetName("B_MINUS"), false);
  const sem = collectSemanticPowerNets({
    components: [],
    nets: { BAT_P: ["U1.5", "J2.1"], B_MINUS: ["J2.2", "Q3.1"], VBUS: ["J1.A4B9", "U1.4"] },
    pcb: {
      place: [],
      autoPlace: {
        trackRules: [{ name: "power", nets: ["VBUS", "BAT_P", "B_MINUS"], minMil: 20, defaultMil: 24 }]
      }
    }
  });
  assert.equal(sem.has("BAT_P"), true);
  assert.equal(sem.has("B_MINUS"), false, "隔离电池负端 B_MINUS 不应被归入正电源轨");

  // 原理图属性避让不得推跨所属模块框或冲出 A4 右边界
  const groupBox = { minX: 40, minY: 420, maxX: 420, maxY: 770 };
  const resolved = resolveNonOverlappingSchAttrs(
    [
      {
        pageName: "P1",
        designator: "Q1",
        key: "Name",
        value: "AO3401A P-MOS",
        x: 260,
        y: 432,
        align: "CENTER_MIDDLE",
        ownerGroupBox: groupBox
      }
    ],
    new Map([["P1", [{ minX: 220, minY: 428, maxX: 300, maxY: 438 }]]])
  );
  assert.ok(resolved[0]!.y >= groupBox.minY + 2, `Q1 文字不应掉出模块框底边，实际 y=${resolved[0]!.y}`);

  // 英文 LED 关键词规范化与黄光过滤（中文关键词保持原样兼容）
  assert.equal(passiveSearchKeyword("0603 red LED"), "发光二极管 0603 红光");
  assert.equal(passiveSearchKeyword("LED 0603 yellow"), "发光二极管 0603 黄光");
  assert.equal(passiveSearchKeyword("LED 0603 蓝色"), "LED 0603 蓝色");
  const yellowLed: EdaLibraryDeviceItem = {
    uuid: "led-y",
    libraryUuid: "sys",
    name: "KT-0603Y",
    supplierId: "C2287",
    footprintName: "LED0603-R-RD",
    symbolUuid: "s1",
    footprintUuid: "f1",
    stock: 2000,
    description: "发光颜色: 黄光"
  };
  const redLed: EdaLibraryDeviceItem = {
    uuid: "led-r",
    libraryUuid: "sys",
    name: "KT-0603R",
    supplierId: "C2286",
    footprintName: "LED0603-R-RD",
    symbolUuid: "s2",
    footprintUuid: "f2",
    stock: 5000,
    description: "发光颜色: 红光"
  };
  const ledRanked = rankAndFilterLibraryItems([redLed, yellowLed], { query: "0603 yellow LED", limit: 5 });
  assert.equal(ledRanked.length, 1);
  assert.equal(ledRanked[0]?.supplierId, "C2287");
});
