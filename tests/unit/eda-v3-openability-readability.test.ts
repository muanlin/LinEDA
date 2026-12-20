/**
 * LinEDA - V3 工程可打开性、原理图视觉可读性与工具链稳定性回归测试
 *
 * 覆盖：
 * 1. `.eprj3` 官方清单结构对齐（零冗余字段、panels={}、overwrite=true 彻底清理旧清单防重复 UUID）、
 *    官方容器块序（嵌入式库文档在前、主文档在最后）、官方原生 Drawing-Symbol_A4 图框与完整 PCB Preamble；
 * 2. Format Gate F005 拦截重复 boards/schematics/pcbs 节点与冗余字段；
 * 3. formatCleanDisplayName + computeSchAttrPositions + resolveNonOverlappingSchAttrs 避让重叠；
 * 4. autoWire 无极性两脚件自动朝向（电感水平、去耦电容竖直电源朝上/地朝下）与无大环连线；
 * 5. Layout Lint L007–L010（文字/标签重叠、超长显示名、A4 越界/标题栏侵入、电感/电容方向规范）；
 * 6. eda_render_screenshot 拆分为独立轻调用（PCB 失败不拖垮原理图真实截图）；
 * 7. eda_lib_search 批量 queries 共用单会话检索与结果缓存。
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DesignSpec, JlcCliService, JlcCliSessionInfo } from "../../src/eda/contracts/eda.ts";
import { createEdaLibraryService } from "../../src/eda/cli/library.ts";
import { autoWireSchematic } from "../../src/eda/design/auto-wire.ts";
import {
  buildEprj3Project,
  computeSchAttrPositions,
  formatCleanDisplayName,
  resolveNonOverlappingSchAttrs
} from "../../src/eda/design/project-builder.ts";
import { parseV3LogText } from "../../src/eda/eprj3/log-codec.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { createEdaManufactureService } from "../../src/eda/manufacture/service.ts";
import { createEdaVerifyService } from "../../src/eda/verify/service.ts";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGElEQVR4nGNgwAH+4wC41I9qGNUwDDQAAOpJfpCp6deeAAAAAElFTkSuQmCC";

test("1. .eprj3 官方清单对齐、容器块序、原生 A4 图框、完整 PCB Preamble 与 overwrite 防重", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "lineda-v3-manifest-"));
  try {
    const spec: DesignSpec = {
      projectName: "Clean_Manifest_Demo",
      board: { widthMm: 30, heightMm: 20, layers: 2 },
      components: [
        { ref: "C1", value: "10uF", symbol: "CAP", footprint: "C0805" },
        { ref: "L1", value: "功率电感(贴片),CKST0502-10uH/M,10uH,±20%,3A,封装5.7mm*5.1mm*2.0mm,岑科,RoHS", symbol: "IND", footprint: "L0805" },
        { ref: "C2", value: "22uF", symbol: "CAP", footprint: "C0805" }
      ],
      nets: {
        VIN: ["C1.1", "L1.1"],
        VOUT: ["L1.2", "C2.1"],
        GND: ["C1.2", "C2.2"]
      },
      sch: {
        autoWire: true,
        place: [
          // 故意把电容放水平、电感放竖直，验证 autoWire 自动转正
          { ref: "C1", x: 200, y: 420, rotation: 0 },
          { ref: "L1", x: 340, y: 420, rotation: 90 },
          { ref: "C2", x: 480, y: 420, rotation: 0 }
        ],
        wires: []
      },
      pcb: { autoPlace: true, place: [] }
    };

    const res1 = await buildEprj3Project(workDir, spec, { projectDir: "proj", mode: "offline" });
    assert.equal(res1.ok, true);

    // 模拟旧目录残留另一个 .eprj3，再 overwrite=true 重建，必须彻底清理不残留冲突
    await writeFile(join(workDir, "proj", "StaleOld.eprj3"), '{"format":"folder"}', "utf-8");
    const res2 = await buildEprj3Project(workDir, spec, {
      projectDir: "proj",
      mode: "offline",
      overwrite: true
    });
    assert.equal(res2.ok, true);

    const manifestRaw = JSON.parse(
      await readFile(join(workDir, "proj", "Clean_Manifest_Demo.eprj3"), "utf-8")
    ) as Record<string, unknown>;
    assert.equal("uuid" in manifestRaw, false, "官方 .eprj3 根对象不应含冗余 uuid");
    assert.equal("version" in manifestRaw, false, "官方 .eprj3 根对象不应含冗余 version");

    const profile = manifestRaw["profile"] as Record<string, Record<string, Record<string, unknown>>>;
    const boards = Object.values(profile["boards"]!);
    assert.equal(boards.length, 1);
    assert.deepEqual(Object.keys(boards[0]!).sort(), ["title", "uuid", "zIndex"]);
    assert.equal(Object.keys(profile["panels"]!).length, 0, "默认不应伪造指向不存在文件的 Panel1");

    // 校验 .esch2 容器块序：嵌入式文档在前，SCH_PAGE 主文档在最后，且包含原生 A4 TABLE
    const schText = await readFile(join(workDir, "proj", "sch", "Schematic1", "P1.esch2"), "utf-8");
    const schLog = parseV3LogText(schText);
    assert.equal(schLog.documents[schLog.documents.length - 1]?.docType, "SCH_PAGE");
    assert.ok(schText.includes('"type":"TABLE"'), "应嵌入官方原生 Drawing-Symbol_A4 标题栏 TABLE");
    assert.ok(schText.includes('"value":"10uH/3A"'), "L1 超长物料名应被规范化为简洁工程值 10uH/3A");

    // 校验 .epcb2 容器块序：嵌入式 FOOTPRINT 在前，PCB 主文档在最后，且含完整官方 preamble
    const pcbText = await readFile(join(workDir, "proj", "pcb", "PCB1.epcb2"), "utf-8");
    const pcbLog = parseV3LogText(pcbText);
    assert.equal(pcbLog.documents[pcbLog.documents.length - 1]?.docType, "PCB");
    assert.ok(pcbText.includes('"type":"PREFERENCE"'), "PCB 应包含完整官方 PREFERENCE 记录");
    assert.ok(pcbText.includes('"type":"LAYER_PHYS"'), "PCB 应包含完整官方 LAYER_PHYS 叠层记录");

    // 校验 .evar 为空文件（对齐官方 0 字节模板）
    const evarText = await readFile(join(workDir, "proj", "sch", "Schematic1", "Schematic1.evar"), "utf-8");
    assert.equal(evarText, "");

    // 全量离线校验应 0 Error / 0 Warning（含 F005/F006/L007–L010）
    const verify = createEdaVerifyService(workDir);
    const report = await verify.verifyProject("proj", { designSpec: spec });
    assert.equal(report.errorCount, 0, JSON.stringify(report.findings));
    assert.equal(report.warningCount, 0, JSON.stringify(report.findings));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("2. Format Gate F005 拦截重复 boards/pcbs 节点与冗余字段，Layout Lint L007-L010 拦截可读性缺陷", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "lineda-v3-gates-"));
  try {
    const badSpec: DesignSpec = {
      projectName: "Readability_Test",
      board: { widthMm: 30, heightMm: 20, layers: 2 },
      components: [
        { ref: "C1", value: "10uF", symbol: "CAP", footprint: "C0805" },
        { ref: "L1", value: "10uH", symbol: "IND", footprint: "L0805" }
      ],
      nets: {
        VIN: ["C1.1", "L1.1"],
        VOUT: ["L1.2"],
        GND: ["C1.2"]
      },
      sch: {
        // 手写导线跳过 autoWire 自动转正，故意制造：C1 水平、L1 竖直且侵入标题栏 (y=120)
        place: [
          { ref: "C1", x: 600, y: 120, rotation: 0 },
          { ref: "L1", x: 700, y: 400, rotation: 90 }
        ],
        wires: [
          { net: "VIN", points: [[580, 120], [580, 380], [700, 380]] }
        ],
        flags: [
          { kind: "ground", net: "GND", x: 620, y: 120 },
          { kind: "power", net: "VOUT", x: 700, y: 420 }
        ]
      },
      pcb: { autoPlace: true, place: [] }
    };

    await buildEprj3Project(workDir, badSpec, { projectDir: "bad", mode: "offline" });

    // 人为在 .eprj3 注入重复 pcb 节点与 boards 冗余字段，验证 F005 拦截
    const manifestPath = join(workDir, "bad", "Readability_Test.eprj3");
    const m = JSON.parse(await readFile(manifestPath, "utf-8")) as {
      profile: {
        boards: Record<string, Record<string, unknown>>;
        pcbs: Record<string, Record<string, unknown>>;
      };
    };
    const firstBoardId = Object.keys(m.profile.boards)[0]!;
    m.profile.boards[firstBoardId]!["pcb"] = "dup_pcb_uuid";
    m.profile.pcbs["dup_pcb_uuid"] = {
      uuid: "dup_pcb_uuid",
      title: "PCB1",
      board: firstBoardId,
      parent_uuid: "",
      source: "",
      version: "1",
      updateTime: 1
    };
    await writeFile(manifestPath, JSON.stringify(m, null, 2), "utf-8");

    // 人为往 .esch2 注入一条超长系统库原始名称以触发 L008
    const schPath = join(workDir, "bad", "sch", "Schematic1", "P1.esch2");
    const schRaw = await readFile(schPath, "utf-8");
    await writeFile(
      schPath,
      schRaw.replace('"value":"10uH"', '"value":"功率电感(贴片),CKST0502-10uH/M,10uH,±20%,3A,岑科,RoHS"'),
      "utf-8"
    );

    const verify = createEdaVerifyService(workDir);
    const report = await verify.verifyProject("bad", { gates: ["format", "lint"] });
    const codes = new Set(report.findings.map((f) => f.code));
    assert.ok(codes.has("F005"), `应触发 F005 重复 PCB/冗余字段拦截，实际: ${[...codes].join(",")}`);
    assert.ok(codes.has("L008"), `应触发 L008 超长显示名拦截，实际: ${[...codes].join(",")}`);
    assert.ok(codes.has("L009"), `应触发 L009 侵入标题栏拦截，实际: ${[...codes].join(",")}`);
    assert.ok(codes.has("L010"), `应触发 L010 功率电感竖直/去耦电容水平拦截，实际: ${[...codes].join(",")}`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("3. formatCleanDisplayName / computeSchAttrPositions / resolveNonOverlappingSchAttrs / autoWire 朝向", () => {
  assert.equal(
    formatCleanDisplayName("功率电感(贴片),CKST0502-10uH/M,10uH,±20%,3A,封装5.7mm*5.1mm*2.0mm,岑科,RoHS"),
    "10uH/3A"
  );
  assert.equal(formatCleanDisplayName("100k", "0603WAF1003T5E"), "100k");

  // 竖直两脚电容：Designator/Name 应位于本体右侧上下排
  const capPins = [
    { number: "1", name: "1", x: -20, y: 0, rotation: 180, length: 10 },
    { number: "2", name: "2", x: 20, y: 0, rotation: 0, length: 10 }
  ];
  const vertPos = computeSchAttrPositions(200, 400, capPins, 270);
  assert.ok(vertPos.designator.x > 200 && vertPos.name.x > 200);
  assert.equal(vertPos.designator.align, "LEFT_MIDDLE");
  assert.ok(vertPos.designator.y > vertPos.name.y);

  // 文本碰撞避让：两个同坐标文字应被自动拉开
  const resolved = resolveNonOverlappingSchAttrs(
    [
      { pageName: "P1", designator: "R1", key: "Designator", value: "R1", x: 100, y: 200, align: "CENTER_MIDDLE" },
      { pageName: "P1", designator: "R2", key: "Designator", value: "R2", x: 100, y: 200, align: "CENTER_MIDDLE" }
    ],
    new Map()
  );
  assert.notEqual(
    `${resolved[0]!.x},${resolved[0]!.y}`,
    `${resolved[1]!.x},${resolved[1]!.y}`,
    "重叠文字应自动偏移避让"
  );

  // autoWire 自动转正：电感水平、去耦电容竖直
  const wired = autoWireSchematic({
    projectName: "Orient",
    board: { widthMm: 20, heightMm: 20, layers: 2 },
    components: [
      { ref: "C1", value: "10uF", symbol: "CAP", footprint: "C0805" },
      { ref: "L1", value: "10uH", symbol: "IND", footprint: "L0805" }
    ],
    nets: { VIN: ["C1.1", "L1.1"], VOUT: ["L1.2"], GND: ["C1.2"] },
    sch: {
      autoWire: true,
      place: [
        { ref: "C1", x: 200, y: 400, rotation: 0 },
        { ref: "L1", x: 350, y: 400, rotation: 90 }
      ],
      wires: []
    }
  });
  const c1Place = wired.sch.place.find((p) => p.ref === "C1")!;
  const l1Place = wired.sch.place.find((p) => p.ref === "L1")!;
  assert.ok(c1Place.rotation === 90 || c1Place.rotation === 270, `去耦电容应自动竖直，实际 ${c1Place.rotation}`);
  assert.ok(l1Place.rotation === 0 || l1Place.rotation === 180, `功率电感应自动水平，实际 ${l1Place.rotation}`);
});

test("4. eda_render_screenshot 独立轻调用：PCB 超时/失败不拖垮原理图真实 PNG，且批量查库共用单会话", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "lineda-v3-tools-"));
  try {
    const spec: DesignSpec = {
      projectName: "SplitShot",
      board: { widthMm: 20, heightMm: 15, layers: 2 },
      components: [{ ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" }],
      nets: { VIN: ["R1.1"], GND: ["R1.2"] },
      sch: { autoWire: true, place: [{ ref: "R1", x: 200, y: 400 }], wires: [] },
      pcb: { autoPlace: true, place: [] }
    };
    await buildEprj3Project(workDir, spec, { projectDir: "proj", mode: "offline" });

    let sessionOpens = 0;
    let invokeCount = 0;
    const mockCli: JlcCliService = {
      doctor: async () => ({
        ok: true,
        connected: true,
        minRequiredVersion: "4.1.94",
        versionSatisfied: true,
        message: "ok"
      }),
      openHeadlessSession: async () => ({
        sessionId: `s-${++sessionOpens}`,
        headless: true,
        openedAt: Date.now()
      }),
      attachOrOpenVisibleSession: async () => ({
        sessionId: "v-1",
        headless: false,
        openedAt: Date.now()
      }),
      invokeSession: async (_sid, code, opts) => {
        invokeCount += 1;
        if (code.includes("getAllSchematicPagesInfo") && !code.includes("getPngFile")) {
          return { ok: true, value: [{ name: "P1", uuid: "p1" }] };
        }
        if (code.includes("getPngFile")) {
          return { ok: true, value: { captured: [{ kind: "sch", title: "P1", base64: TINY_PNG_B64 }] } };
        }
        if (code.includes("zoomToBoardOutline")) {
          // 模拟 PCB 截图超时，不应拖垮已成功的原理图真图
          return { ok: false, error: { code: "TIMEOUT", message: "openDocument(pcb) 60s timeout" } };
        }
        if (code.includes("searchQueries")) {
          const qs = (opts?.args?.["searchQueries"] as Array<{ query?: string; lcsc?: string }>) ?? [];
          return {
            ok: true,
            value: qs.map((q, i) => [
              {
                uuid: `u-${i}`,
                libraryUuid: "sys",
                name: q.query ?? q.lcsc ?? `PART-${i}`,
                supplierId: q.lcsc ?? `C100${i}`
              }
            ])
          };
        }
        return { ok: true, value: [] };
      },
      closeSession: async () => {},
      withHeadlessSession: async (_dir, fn) => {
        const s: JlcCliSessionInfo = { sessionId: `s-${++sessionOpens}`, headless: true, openedAt: Date.now() };
        return fn(s);
      },
      listActiveSessions: () => [],
      listRemoteSessions: async () => [],
      isLiveWatchEnabled: () => false,
      setLiveWatch: () => {},
      closeAllSessions: async () => 0,
      openVisiblePreview: async () => ({ ok: true, message: "ok" }),
      queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
    };

    const eprj3 = createEprj3EngineService(workDir);
    const mfg = createEdaManufactureService(workDir, mockCli, eprj3);
    const shots = await mfg.captureScreenshots("proj", { outDir: "shots", doc: "both" });
    assert.equal(shots.ok, true);
    const schShot = shots.images.find((i) => i.kind === "sch")!;
    const pcbShot = shots.images.find((i) => i.kind === "pcb")!;
    assert.ok(!schShot.anchorSummary.includes("离线几何渲染预览"), "原理图真图不应被 PCB 失败降级");
    assert.ok(pcbShot.anchorSummary.includes("离线几何渲染预览"), "仅 PCB 侧降级为离线预览并标注原因");

    // 批量查库：3 个不同器件共用 1 次会话，二次查询全部命中缓存
    const lib = createEdaLibraryService(mockCli);
    const opensBefore = sessionOpens;
    const invokesBefore = invokeCount;
    const batch1 = await lib.searchDevicesBatch!([
      { query: "TPS54202" },
      { lcsc: "C25803" },
      { query: "10uH 3A" }
    ]);
    assert.equal(batch1.length, 3);
    assert.equal(sessionOpens, opensBefore + 1, "批量查库应仅打开 1 次无头会话");
    assert.equal(invokeCount, invokesBefore + 1, "批量查库应合并为 1 次 invoke");

    const batch2 = await lib.searchDevicesBatch!([{ query: "TPS54202" }, { lcsc: "C25803" }]);
    assert.equal(batch2.every((e) => e.fromCache), true, "重复检索应全部命中内存缓存");
    assert.equal(sessionOpens, opensBefore + 1, "缓存命中不应再打开会话");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
