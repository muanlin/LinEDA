/**
 * LinEDA - EDA 工程品质、短走线布局、规则布线与 Token 效率专项回归测试
 *
 * 覆盖 5 大核心修复：
 * 1. 立创库相关性排序（防 TPS542021 抢位与非标个人库噪声）+ 客户端在线禁止静默降级假封装；
 * 2. 连通性驱动 + 功能分区短走线 PCB 布局（左输入/右输出、热回路紧贴、真实 footprintBBox 防撞）；
 * 3. 原理图防重叠（竖直分压器端口强制水平外引、元件标注避开导线 + L007c 校验）；
 * 4. 规则驱动双层布线优先（默认 netclass_astar 功率宽线 + 原生写入，不再默认走客户端细线自动布线）；
 * 5. Token 优化与 DesignSpec 缓存自动复用（eda_geometry_query summary、eda_design_plan 紧凑返回、eda_verify_all 免重复传参）。
 */

import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  DesignSpec,
  EdaLibraryDeviceItem,
  EdaLibraryService,
  JlcCliService
} from "../../src/eda/contracts/eda.ts";
import {
  Eprj3EngineServiceKey,
  ModeServiceKey,
  ToolExecutorKey
} from "../../src/sdk.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";
import edaEprj3Plugin from "../../src/eda/plugins/eprj3.ts";
import edaVerifyPlugin from "../../src/eda/plugins/verify.ts";
import { rankAndFilterLibraryItems } from "../../src/eda/cli/library.ts";
import { autoPlacePcb } from "../../src/eda/design/auto-place.ts";
import { autoRoutePcbGeometry } from "../../src/eda/design/auto-route.ts";
import { isRouteTrackCovered, trackSlotConflict, uncoveredRouteSegments, viaSlotConflict } from "../../src/eda/design/route-readback.ts";
import { parseEngineeringValue } from "../../src/eda/design/spec-validator.ts";
import { autoWireSchematic } from "../../src/eda/design/auto-wire.ts";
import { checkTp4056xCharging } from "../../src/eda/design/battery-charging.ts";
import { materializeDesignSpec, planDesignSpec } from "../../src/eda/design/project-builder.ts";
import { asPcbMil, pcbPoint } from "../../src/eda/eprj3/units.ts";
import { readEdaSource, searchEdaSources } from "../../src/eda/workflow/research.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { createEdaManufactureService } from "../../src/eda/manufacture/service.ts";
import { createEdaVerifyService } from "../../src/eda/verify/service.ts";
import { formatDesignRules } from "../../src/eda/workflow/design-rules.ts";

function parseRoutePayload(code: string): {
  readonly tracks: readonly { readonly net: string; readonly widthMil: number }[];
  readonly vias: readonly unknown[];
  readonly save: boolean;
} {
  const match = /^const \{ tracks, vias, save, clearExisting \} = (.+);$/m.exec(code);
  assert.ok(match?.[1], "布线数据通过客户端脚本文件传输");
  const payload: unknown = JSON.parse(match[1]);
  assert.ok(typeof payload === "object" && payload !== null && "tracks" in payload && "vias" in payload && "save" in payload);
  assert.ok(Array.isArray(payload.tracks) && Array.isArray(payload.vias) && typeof payload.save === "boolean");
  const tracks = payload.tracks.map((track: unknown) => {
    assert.ok(typeof track === "object" && track !== null && "net" in track && "widthMil" in track);
    assert.ok(typeof track.net === "string" && typeof track.widthMil === "number");
    return { net: track.net, widthMil: track.widthMil };
  });
  return { tracks, vias: payload.vias, save: payload.save };
}

function buildBuckTestSpec(): DesignSpec {
  return {
    projectName: "Buck_Quality_Test",
    board: { widthMm: 46, heightMm: 32, layers: 2 },
    components: [
      {
        ref: "J1",
        value: "VIN 12V",
        symbol: "HDR2",
        footprint: "HDR2",
        footprintBBox: { minX: -120, minY: -120, maxX: 120, maxY: 120 }
      },
      {
        ref: "J2",
        value: "VOUT 5V",
        symbol: "HDR2",
        footprint: "HDR2",
        footprintBBox: { minX: -120, minY: -120, maxX: 120, maxY: 120 }
      },
      {
        ref: "U1",
        value: "TPS54202",
        symbol: "TPS54202DDCR",
        footprint: "SOT23_6",
        customPins: [
          { number: "1", name: "GND", x: -40, y: 10, rotation: 180, length: 10 },
          { number: "2", name: "SW", x: -40, y: 0, rotation: 180, length: 10 },
          { number: "3", name: "VIN", x: -40, y: -10, rotation: 180, length: 10 },
          { number: "4", name: "FB", x: 40, y: -10, rotation: 0, length: 10 },
          { number: "5", name: "EN", x: 40, y: 0, rotation: 0, length: 10 },
          { number: "6", name: "BOOT", x: 40, y: 10, rotation: 0, length: 10 }
        ],
        customPads: [
          { number: "1", x: -37.4, y: -51.2, width: 23.6, height: 43.3 },
          { number: "2", x: 0, y: -51.2, width: 23.6, height: 43.3 },
          { number: "3", x: 37.4, y: -51.2, width: 23.6, height: 43.3 },
          { number: "4", x: 37.4, y: 51.2, width: 23.6, height: 43.3 },
          { number: "5", x: 0, y: 51.2, width: 23.6, height: 43.3 },
          { number: "6", x: -37.4, y: 51.2, width: 23.6, height: 43.3 }
        ]
      },
      {
        ref: "L1",
        value: "10uH/3A",
        symbol: "IND",
        footprint: "L1206",
        footprintBBox: { minX: -125, minY: -125, maxX: 125, maxY: 125 }
      },
      { ref: "C1", value: "10uF/50V", symbol: "CAP", footprint: "C0805" },
      { ref: "C2", value: "100nF", symbol: "CAP", footprint: "C0603" },
      { ref: "C3", value: "100nF", symbol: "CAP", footprint: "C0603" },
      { ref: "C4", value: "22uF/25V", symbol: "CAP", footprint: "C0805" },
      { ref: "R1", value: "100k", symbol: "RES", footprint: "R0603" },
      { ref: "R2", value: "13.3k", symbol: "RES", footprint: "R0603" }
    ],
    nets: {
      VIN_12V: ["J1.1", "C1.1", "C2.1", "U1.3", "U1.5"],
      SW: ["U1.2", "L1.1", "C3.2"],
      BOOT: ["U1.6", "C3.1"],
      VOUT_5V: ["L1.2", "C4.1", "R1.1", "J2.1"],
      FB: ["U1.4", "R1.2", "R2.1"],
      GND: ["J1.2", "C1.2", "C2.2", "U1.1", "C4.2", "R2.2", "J2.2"]
    },
    sch: {
      autoWire: true,
      place: [
        { ref: "J1", x: 140, y: 520 },
        { ref: "C1", x: 240, y: 520 },
        { ref: "C2", x: 320, y: 520 },
        { ref: "U1", x: 480, y: 520 },
        { ref: "C3", x: 580, y: 660 },
        { ref: "L1", x: 680, y: 520 },
        { ref: "C4", x: 820, y: 520 },
        { ref: "R1", x: 640, y: 360 },
        { ref: "R2", x: 640, y: 260 },
        { ref: "J2", x: 960, y: 520 }
      ],
      wires: []
    },
    pcb: {
      autoPlace: true,
      place: []
    },
    intent: [
      {
        kind: "voltage_divider",
        description: "TPS54202 FB 分压 5V",
        refs: ["R1", "R2"],
        params: { top: "R1", bottom: "R2", vref: 0.596, expectedVout: 5.0, tolerance: 0.05 }
      }
    ]
  };
}

describe("EDA 工程品质、短走线布局、规则布线与 Token 优化回归", () => {
  it("保留手工落点和资料依据，补齐原理图，并报告实际 PCB 器件距离", () => {
    const spec = buildBuckTestSpec();
    const input = {
      ...spec,
      evidence: [{ ref: "U1", sourceUrl: "https://www.ti.com/lit/ds/symlink/tps54202.pdf",
        locator: "Typical Application", finding: "核对反馈网络和目标输入输出工况" }],
      sch: {
        autoWire: true,
        autoPlaceGroups: [["J1", "C1", "C2"], ["U1", "C3", "L1"], ["C4", "R1", "R2", "J2"]],
        place: [{ ref: "J1", x: 140, y: 670 }]
      },
      pcb: {
        autoPlace: { proximity: [{ ref: "C2", nearRef: "U1", maxDistanceMil: 1 }] }
      }
    };
    const actual = materializeDesignSpec(input);
    assert.equal(actual.sch.place.length, spec.components.length);
    assert.deepEqual(actual.sch.place[0], input.sch.place[0]);
    assert.ok(actual.sch.wires.length > 0);
    assert.deepEqual(actual.evidence, input.evidence);
    const conflict = planDesignSpec(input).errors.find((entry) => entry.code === "PRE009");
    assert.match(conflict?.message ?? "", /C2 与 U1.*实测.*要求 ≤ 1 mil/);
    const connector = actual.pcb!.place.find((part) => part.ref === "J1")!;
    const constrained = planDesignSpec({
      ...actual, pcb: { ...actual.pcb!,
        place: actual.pcb!.place.map((part) => part.ref === "J1" ? { ...connector, locked: true, angle: 0 } : part),
        autoPlace: { proximity: [{ ref: "C2", pin: "1", nearRef: "U1", nearPin: "2", maxDistanceMil: 1 }] },
        edgeAccess: [{ ref: "J1", edge: "right", mouthXMil: 0, mouthYMil: 0, outwardAngle: 180, maxInsetMil: 20 }]
      }
    });
    assert.ok(constrained.errors.some((issue) => issue.code === "PRE009" && /C2\.1.*U1\.2/.test(issue.message)));
    assert.ok(constrained.errors.some((issue) => issue.code === "PRE009" && issue.ref === "J1" && /插口/.test(issue.message)));
    assert.throws(() => materializeDesignSpec({
      ...input, sch: { ...input.sch, autoPlaceGroups: [["U1"], ["U1"]] }
    }), /重复位号/);
  });

  it("规则路由拒绝用低于电气下限的线宽通过狭窄板框", () => {
    const atY = (y: number) => [48, 192].map((x, index) => ({
      recordId: `c${index}`, designator: `J${index + 1}`, value: "PAD", footprintName: "PAD",
      footprintUuid: "pad", layerId: 1, isBottomLayer: false, locked: false,
      angle: 0, origin: pcbPoint(x, y), bbox: { minX: x - 5, maxX: x + 5, minY: y - 5, maxY: y + 5 },
      pads: [{
        padId: `p${index}`, number: "1", local: pcbPoint(0, 0), pcbAt: pcbPoint(x, y),
        width: asPcbMil(10), height: asPcbMil(10), netName: "VBUS", layerId: 1
      }]
    }));
    const rules = { netTrackWidthsMil: { VBUS: { defaultMil: 30, minMil: 24 } } };
    const route = (maxY: number) => autoRoutePcbGeometry({
      pcbName: "PCB", relPath: "PCB.epcb2", hasBottomLayerComponents: false, warnings: [],
      components: atY(Math.floor(maxY / 2)), tracks: [], vias: [],
      outline: { recordId: "outline", polygon: [], widthMil: asPcbMil(240), heightMil: asPcbMil(maxY),
        bbox: { minX: 0, minY: 0, maxX: 240, maxY } }
    }, rules);
    const blocked = route(48);
    assert.equal(blocked.ok, false);
    assert.deepEqual(blocked.unroutedNets, ["VBUS"]);
    const routed = route(85);
    assert.equal(routed.ok, true);
    assert.ok(routed.tracks.length > 0 && routed.tracks.every((track) => track.widthMil >= 24));
  });

  it("资料检索只返回原厂网址，读取手册保留来源并报告拦截", async () => {
    const signal = new AbortController().signal;
    const fetchSearch: typeof fetch = async () => new Response([
      '<li class="b_algo"><h2><a href="https://www.ti.com/product/TPS63070">TI <b>TPS63070</b></a></h2></li>',
      '<li class="b_algo"><h2><a href="https://www.ti.com.example.org/part">Other</a></h2></li>'
    ].join("\n"));
    const results = await searchEdaSources("TPS63070 datasheet", signal, fetchSearch);
    assert.deepEqual(results.results, [{ title: "TI TPS63070", url: "https://www.ti.com/product/TPS63070" }]);
    const fetchSource: typeof fetch = async () => new Response("Electrical Characteristics\nFeedback voltage: 0.8 V\nOperating conditions");
    const read = await readEdaSource(results.results[0]!.url, ["feedback"], signal, fetchSource);
    assert.equal(read.sourceUrl, results.results[0]!.url);
    assert.match(read.excerpts[0] ?? "", /Feedback voltage/);
    const noHits = await searchEdaSources("datasheet", signal, async () => new Response("", { status: 202 }));
    assert.deepEqual(noHits.results, []);
    assert.equal(noHits.attempts.length, 2);
    await assert.rejects(readEdaSource("https://www.ti.com.example.org/", [], signal, fetchSource), /原厂/);
  });
  it("1. 立创库排序优先精确型号与有效立创 C 编号，并支持 preferredFootprint 加权", () => {
    const raw: EdaLibraryDeviceItem[] = [
      {
        uuid: "u-noise",
        libraryUuid: "sys",
        name: "TPS54202_Personal_NoFp",
        symbolName: "TPS54202"
      },
      {
        uuid: "u-deriv",
        libraryUuid: "sys",
        name: "TPS542021DDCR",
        supplierId: "C54920400",
        symbolUuid: "s1",
        symbolName: "TPS542021DDCR",
        footprintUuid: "f1",
        footprintName: "SOT-23-6"
      },
      {
        uuid: "u-target",
        libraryUuid: "sys",
        name: "TPS54202DDCR",
        supplierId: "C191884",
        symbolUuid: "s2",
        symbolName: "TPS54202DDCR",
        footprintUuid: "f2",
        footprintName: "SOT-23-6_L2.9-W1.6-P0.95-LS2.8-BL",
        description: "同步降压 4.5-28V 2A"
      }
    ];

    const ranked = rankAndFilterLibraryItems(raw, {
      query: "TPS54202",
      preferredFootprint: "SOT-23-6",
      requireLcsc: true,
      limit: 4
    });

    assert.equal(ranked.length, 2, "requireLcsc=true 应过滤无立创 C 编号的个人残缺条目");
    assert.equal(ranked[0]?.name, "TPS54202DDCR", "目标型号 TPS54202DDCR 必须排在衍生型号 TPS542021DDCR 之前");
  });

  it("按阻容查询过滤不相关器件，但不误筛型号与通用器件查询", () => {
    const mixed: EdaLibraryDeviceItem[] = [
      { uuid: "cap", libraryUuid: "sys", name: "100nF 0603", supplierId: "C100001", designatorPrefix: "C", footprintName: "C0603" },
      { uuid: "res", libraryUuid: "sys", name: "RC0603", supplierId: "C100002", designatorPrefix: "R", footprintName: "R0603" },
      { uuid: "ic", libraryUuid: "sys", name: "U0603", supplierId: "C100003", designatorPrefix: "U", footprintName: "SOT-23" }
    ];
    const capacitor = rankAndFilterLibraryItems(mixed, { query: "100nF 0603", requireLcsc: true, limit: 6 });
    assert.deepEqual(capacitor.map((item) => item.uuid), ["cap"]);
    const resistor = rankAndFilterLibraryItems(mixed, { query: "10k 0603", requireLcsc: true, limit: 6 });
    assert.deepEqual(resistor.map((item) => item.uuid), ["res"]);
    assert.equal(rankAndFilterLibraryItems(mixed, { query: "S8050 NPN SOT-23", requireLcsc: true, limit: 6 }).length, 3);
    assert.equal(rankAndFilterLibraryItems(mixed, { query: "AMS1117-3.3", requireLcsc: true, limit: 6 }).length, 3);
  });

  it("2. 客户端在线且 mode='auto' 时严禁静默降级生成未入库假封装", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-guard-"));
    try {
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "s1", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "s1", headless: false, openedAt: Date.now() }),
        invokeSession: async () => ({ ok: true, value: {} }),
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
      const mockLib: EdaLibraryService = {
        searchDevices: async () => [],
        resolveDeviceGeometry: async () => {
          throw new Error("not found");
        },
        clearCache: () => {}
      };
      const engine = createEprj3EngineService(workDir, {
        getCli: () => mockCli,
        getLibrary: () => mockLib
      });

      await assert.rejects(
        () => engine.buildDesign(buildBuckTestSpec(), { projectDir: "unbound-buck", mode: "auto" }),
        /缺少立创商城 lcsc 或官方 device 绑定/
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("3. 连通性驱动 PCB 布局：左输入右输出分区、同网热回路紧贴、零重叠零出框", async () => {
    const spec = buildBuckTestSpec();
    const placed = autoPlacePcb(spec);
    const byRef = new Map((placed.pcb?.place ?? []).map((p) => [p.ref, p]));
    const j1 = byRef.get("J1")!;
    const j2 = byRef.get("J2")!;
    const u1 = byRef.get("U1")!;
    const l1 = byRef.get("L1")!;
    const c1 = byRef.get("C1")!;
    const c3 = byRef.get("C3")!;
    const c4 = byRef.get("C4")!;

    assert.ok(j1 && j2 && u1 && l1 && c1 && c3 && c4);
    assert.ok(j1.xMil < u1.xMil, `输入端子 J1(${j1.xMil}) 应在主控 U1(${u1.xMil}) 左侧`);
    assert.ok(j2.xMil > u1.xMil + 300, `输出端子 J2(${j2.xMil}) 应在主控 U1(${u1.xMil}) 右侧而非挤在一起`);

    const dist = (a: { xMil: number; yMil: number }, b: { xMil: number; yMil: number }): number =>
      Math.hypot(a.xMil - b.xMil, a.yMil - b.yMil);
    assert.ok(
      dist(c1, u1) < dist(c1, j2),
      `输入滤波电容 C1 应靠近 U1(${Math.round(dist(c1, u1))}mil) 而非远离到 J2(${Math.round(dist(c1, j2))}mil)`
    );
    assert.ok(
      dist(c3, u1) < 500,
      `BOOT 自举电容 C3 应紧贴 U1 热回路（实际距离=${Math.round(dist(c3, u1))}mil）`
    );
    assert.ok(
      dist(c4, l1) < dist(c4, j1),
      `输出滤波电容 C4 应靠近电感 L1(${Math.round(dist(c4, l1))}mil) 而非输入端子 J1(${Math.round(dist(c4, j1))}mil)`
    );

    // 验证离线构建 + 规则驱动布线 + 全量校验 0 Error / 0 Warning
    const workDir = await mkdtemp(join(tmpdir(), "lineda-place-route-"));
    try {
      const engine = createEprj3EngineService(workDir);
      const built = await engine.buildDesign(spec, { projectDir: "buck-opt", mode: "offline" });
      assert.equal(built.ok, true);
      assert.equal(built.written, true);

      const geom = await engine.queryGeometry("buck-opt");
      const routed = autoRoutePcbGeometry(geom.pcbs[0]!);
      assert.equal(routed.ok, true, `未布通网络: ${routed.unroutedNets.join(",")}`);
      // 功率网络应优先走宽线（> 10 mil）
      const powerTracks = routed.tracks.filter((t) => /^(VIN_12V|SW|VOUT_5V)$/i.test(t.net));
      assert.ok(
        powerTracks.some((t) => t.widthMil >= 20),
        `功率网络走线应自动加粗 >= 20 mil，实际最大=${Math.max(...powerTracks.map((t) => t.widthMil))}`
      );
      assert.equal(parseEngineeringValue("5K1"), 5100);
      assert.ok(Math.abs((parseEngineeringValue("5m1") ?? 0) - 0.0051) < 1e-12);
      assert.equal(parseEngineeringValue("5M1"), 5_100_000);
      const charging = { chargerRef: "U1", cellMaxChargeVoltage: 4.2, cellMaxChargeCurrentMa: 500, usbInputLimitMa: 500 };
      assert.match(checkTp4056xCharging("U1", ["TP4056X-435-ESOP8"], "C3294513", charging, 3000) ?? "", /4\.35.*4\.20/);
      assert.match(checkTp4056xCharging("U1", ["TP4056X-42-ESOP8"], "C2763448", charging, 2000) ?? "", /550 mA/);
      assert.equal(checkTp4056xCharging("U1", ["TP4056X-42-ESOP8"], "C2763448", charging, 3000), undefined);
      const withoutFeedback = Object.fromEntries(Object.entries(spec.nets).map(([net, pins]) => [net,
        pins.filter((pin) => pin !== "U1.2")
      ]));
      assert.ok(engine.planDesign({ ...spec, nets: withoutFeedback }).errors.some(
        (issue) => issue.code === "PRE010" && issue.ref === "U1" && issue.pin === "2"));

      const sample = routed.tracks.find((track) => Math.hypot(track.endX - track.startX, track.endY - track.startY) > 80)!;
      const x = (sample.startX + sample.endX) / 2;
      const y = (sample.startY + sample.endY) / 2;
      const slots = [{ id: "usb-slot", bbox: { minX: x - 4, maxX: x + 4, minY: y - 4, maxY: y + 4 } }];
      assert.ok(trackSlotConflict(sample, slots));
      const rerouted = autoRoutePcbGeometry({ ...geom.pcbs[0]!, slots });
      assert.ok(rerouted.tracks.length > 0);
      assert.ok(rerouted.tracks.every((track) => !trackSlotConflict(track, slots)));
      assert.ok(rerouted.vias.every((via) => !viaSlotConflict(via, slots)));

      // 原理图端口不得竖直压在分压电阻连线上
      const wired = autoWireSchematic(spec);
      for (const fl of wired.sch.flags ?? []) {
        if (fl.kind === "port") {
          const rot = ((fl.rotation ?? 0) % 360 + 360) % 360;
          assert.ok(rot === 0 || rot === 180, `Port '${fl.net}' 应优先水平外引，实际 rotation=${rot}`);
        }
      }

      const verify = createEdaVerifyService(workDir);
      const rep = await verify.verifyProject("buck-opt", { designSpec: spec });
      assert.equal(rep.errorCount, 0, JSON.stringify(rep.findings));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("4. eda_pcb_autoroute 默认自研优先（netclass_astar 规则驱动双层 A* 原生写入），并支持显式切换官方 client_ultrafast", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-route-strat-"));
    try {
      const engine = createEprj3EngineService(workDir);
      await engine.buildDesign(buildBuckTestSpec(), { projectDir: "buck-route", mode: "offline" });
      const original = await engine.queryGeometry("buck-route");
      let readback = original;
      let applied = 0;

      let calledClientAutoRouting = false;
      let calledNativeLineCreate = false;
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "s-route", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "s-route", headless: false, openedAt: Date.now() }),
        invokeSession: async (_sid, code, opts) => {
          if (code.includes("autoRouting")) {
            calledClientAutoRouting = true;
            return { ok: true, value: { routed: true, saved: true, usedEngine: "ultra_fast", beforeLines: 0, afterLines: 10, ratlinesRemaining: 0 } };
          }
          if (code.includes("pcb_PrimitiveLine.create")) {
            calledNativeLineCreate = true;
            const payload = parseRoutePayload(code);
            applied += 1;
            return { ok: true, value: { tracks: payload.tracks.length, vias: payload.vias.length, committed: true, saved: payload.save, errors: [] } };
          }
          return { ok: true, value: {} };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "s-route", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const mfg = createEdaManufactureService(workDir, mockCli, { ...engine, queryGeometry: async () => readback });
      // 1) 默认策略必须优先走自研 netclass_astar 规则驱动双层 A*，不盲调客户端内置自动布线
      const resDefault = await mfg.runClientAutoRoute("buck-route");
      assert.equal(resDefault.ok, false, "客户端声明已保存，磁盘回读缺少走线时必须失败");
      assert.equal(resDefault.saved, null);
      assert.equal(resDefault.committed, true);
      assert.equal(resDefault.persistence, "pending");
      assert.match(resDefault.message, /落盘待核对/);
      assert.equal(resDefault.strategy, "netclass_astar");
      assert.equal(calledNativeLineCreate, true, "默认策略必须调用 pcb_PrimitiveLine.create 原生写入规则布线");
      assert.equal(calledClientAutoRouting, false, "默认策略不应先调用客户端自带自动布线");

      const retry = await mfg.runClientAutoRoute("buck-route");
      assert.equal(retry.persistence, "pending");
      assert.equal(applied, 1, "回读待定期间普通重试也不得重新写入");
      const pcb = original.pcbs[0]!;
      const routePayload = autoRoutePcbGeometry(pcb);
      readback = {
        ...original, pcbs: [{
          ...pcb,
          tracks: routePayload.tracks.map((t, i) => ({
            recordId: `track-${i}`, netName: t.net, layerId: t.layerId, width: asPcbMil(t.widthMil),
            start: pcbPoint(t.endX, t.endY), end: pcbPoint(t.startX, t.startY), locked: false
          })),
          vias: routePayload.vias.map((v, i) => ({
            recordId: `via-${i}`, netName: v.net, center: pcbPoint(v.xMil, v.yMil),
            holeDiameter: asPcbMil(v.holeMil), viaDiameter: asPcbMil(v.diameterMil), locked: false
          }))
        }]
      };
      const verified = await mfg.runClientAutoRoute("buck-route", { verifyOnly: true });
      assert.equal(verified.saved, true);
      assert.equal(verified.persistence, "verified");
      assert.equal(applied, 1);
      const noChange = autoRoutePcbGeometry(readback.pcbs[0]!);
      assert.equal(noChange.tracks.length, 0);
      assert.equal(noChange.vias.length, 0);

      const requested = { net: "GND", layerId: 1 as const, startX: 10, startY: 20, endX: 90, endY: 20, widthMil: 10 };
      const merged = {
        recordId: "merged", netName: "GND", layerId: 1, width: asPcbMil(10),
        start: pcbPoint(100, 20), end: pcbPoint(0, 20), locked: false
      };
      assert.equal(isRouteTrackCovered(requested, [merged]), true);
      assert.equal(isRouteTrackCovered(requested, [{ ...merged, layerId: 2 }]), false);
      assert.equal(isRouteTrackCovered(requested, [{ ...merged, width: asPcbMil(8) }]), false);
      assert.deepEqual(uncoveredRouteSegments(requested, [{ ...merged, start: pcbPoint(45, 20) }]),
        [{ ...requested, startX: 45 }], "只补未被同网同层旧线覆盖的部分");

      // 旧批只部分落盘，显式续跑应该重新规划增量并提交，不重播旧方案。
      readback = original;
      const pending = await mfg.runClientAutoRoute("buck-route");
      assert.equal(pending.persistence, "pending");
      const onlyOldTrack = {
        ...merged,
        netName: routePayload.tracks[0]!.net, layerId: routePayload.tracks[0]!.layerId,
        width: asPcbMil(routePayload.tracks[0]!.widthMil),
        start: pcbPoint(routePayload.tracks[0]!.startX, routePayload.tracks[0]!.startY),
        end: pcbPoint(routePayload.tracks[0]!.endX, routePayload.tracks[0]!.endY)
      };
      readback = { ...original, pcbs: [{ ...pcb, tracks: [onlyOldTrack] }] };
      const beforeResume = applied;
      const resumed = await mfg.runClientAutoRoute("buck-route", { resumePending: true });
      assert.equal(applied, beforeResume + 1, "续跑应以磁盘为基线发起一批增量");
      assert.equal(resumed.persistence, "pending");

      // 2) 显式指定 client_ultrafast 时可按需切换嘉立创官方极速引擎
      const resClient = await createEdaManufactureService(workDir, mockCli, engine)
        .runClientAutoRoute("buck-route", { strategy: "client_ultrafast" });
      assert.equal(resClient.ok, true);
      assert.equal(resClient.strategy, "client_ultrafast");
      assert.equal(calledClientAutoRouting, true);

      const changes: string[] = [];
      const record = (operation: string) => async () => { changes.push(operation); };
      const dryRun = createEdaManufactureService(workDir, {
        ...mockCli,
        async invokeSession(_sid, code) {
          const value: unknown = await runInNewContext(`(async () => {\n${code}\n})()`, {
            setTimeout: (callback: () => void) => callback(),
            eda: {
              dmt_Project: { waitForReady: async () => {} },
              dmt_Pcb: { getAllPcbsInfo: async () => [{ uuid: "board" }] },
              dmt_EditorControl: { openDocument: async () => "board-tab" },
              pcb_Document: {
                beginCommandGroup: async () => {
                  changes.push("begin");
                  return { groupId: "dry-run" };
                },
                clearRouting: record("clear"),
                commitCommandGroup: record("commit"),
                rollbackCommandGroup: async (id: string) => {
                  assert.equal(id, "dry-run");
                  changes.push("rollback");
                },
                save: record("save")
              },
              pcb_PrimitiveLine: { create: async () => {}, getAll: async () => [] },
              pcb_PrimitiveVia: { create: async () => {} }
            }
          });
          return { ok: true, value };
        }
      }, engine);
      const preview = await dryRun.runClientAutoRoute("buck-route", { clearExisting: true, save: false });
      assert.equal(preview.saved, false);
      assert.match(preview.message, /未出现在客户端/);
      assert.deepEqual(changes, ["begin", "clear", "rollback"]);

      for (const completed of [true, false]) {
        const events: string[] = [];
        const signal = new AbortController().signal;
        let clock = 0;
        let canceled = false;
        const nativeRoute = createEdaManufactureService(workDir, {
          ...mockCli,
          async invokeSession(_sid, code, options) {
            assert.equal(options?.signal, signal);
            const value: unknown = await runInNewContext(`(async () => {\n${code}\n})()`, {
              __CLI__: { args: options?.args },
              Date: { now: () => clock },
              setTimeout: (callback: () => void, ms: number) => { clock += ms; callback(); },
              eda: {
                dmt_Project: { waitForReady: async () => true },
                dmt_Pcb: { getAllPcbsInfo: async () => [{ uuid: "board" }] },
                dmt_EditorControl: {
                  openDocument: async () => "board-tab",
                  waitForDocumentReady: async (tab: string) => tab === "board-tab"
                },
                pcb_PrimitiveLine: { getAll: async () => [] },
                pcb_Document: {
                  beginCommandGroup: async () => ({ groupId: "route-group" }),
                  startAutoRouting: async () => ({ jobId: "route-job" }),
                  getAutoJobStatus: async (id: string) => {
                    assert.equal(id, "route-job");
                    return { state: canceled ? "canceled" : completed ? "completed" : "running" };
                  },
                  cancelAutoJob: async (id: string) => {
                    assert.equal(id, "route-job");
                    events.push("cancel");
                    canceled = true;
                    return true;
                  },
                  getRatlines: async () => ({ total: 0 }),
                  commitCommandGroup: async (id: string) => {
                    assert.equal(id, "route-group");
                    events.push("commit");
                  },
                  rollbackCommandGroup: async (id: string) => {
                    assert.equal(id, "route-group");
                    events.push("rollback");
                  },
                  save: async () => { events.push("save"); }
                }
              }
            });
            return { ok: true, value };
          }
        }, engine);
        const result = await nativeRoute.runClientAutoRoute("buck-route", { strategy: "client", signal });
        assert.equal(result.saved, completed);
        assert.deepEqual(events, completed ? ["commit", "save"] : ["cancel", "rollback"]);
        if (!completed) assert.match(result.message, /作业超时/);
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("5. Token 压缩与 DesignSpec 缓存复用：summary 大幅减容、eda_verify_all 免重复传 designSpec", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-token-opt-"));
    const runtime = await startEdaTestRuntime(workDir, [
      { id: "mode-manager", config: { defaultMode: "build" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false } },
      { id: "tools", config: {} }
    ], [
      { plugin: edaEprj3Plugin, config: { rootDir: workDir } },
      { plugin: edaVerifyPlugin, config: { rootDir: workDir } }
    ]);
    try {

      const mode = runtime.getService(ModeServiceKey);
      mode.setMode("build");
      const executor = runtime.getService(ToolExecutorKey);
      const spec = buildBuckTestSpec();

      // 1) eda_design_plan 紧凑返回（省略 resolvedPins/resolvedPads 全量坐标）
      const planRes = await executor.execute({
        id: "t-plan",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({ design: spec })
      });
      assert.equal(planRes.ok, true);
      const planObj = JSON.parse(planRes.output) as Record<string, unknown>;
      assert.equal(planObj["ok"], true);
      assert.equal(planObj["resolvedPins"], undefined, "ok=true 默认不应输出庞大 resolvedPins 明细");
      assert.ok(Number(planObj["resolvedPinCount"]) > 0);

      const shortedSpec: DesignSpec = {
        projectName: "Shorted_Token_Test",
        board: { widthMm: 30, heightMm: 20, layers: 2 },
        components: [
          { ref: "R1", value: "1k", symbol: "RES", footprint: "R0603" },
          { ref: "R2", value: "1k", symbol: "RES", footprint: "R0603" }
        ],
        nets: { VIN: ["R1.1", "R2.1"], GND: ["R1.2", "R2.2"] },
        sch: {
          place: [{ ref: "R1", x: 100, y: 200 }, { ref: "R2", x: 200, y: 200 }],
          wires: [
            { net: "VIN", points: [[80, 200], [80, 240], [180, 240], [180, 200]] },
            { net: "GND", points: [[120, 200], [120, 240], [220, 240], [220, 200]] }
          ]
        }
      };
      const failedPlan = await executor.execute({
        id: "t-plan-failed-compact",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({ design: shortedSpec })
      });
      assert.equal(failedPlan.ok, true, failedPlan.output);
      const failedPlanObj = JSON.parse(failedPlan.output) as Record<string, unknown>;
      assert.equal(failedPlanObj["ok"], false);
      assert.equal(failedPlanObj["resolvedPins"], undefined, "失败时默认也应省略全量几何");
      assert.ok(Array.isArray(failedPlanObj["errors"]));
      assert.ok((failedPlanObj["errors"] as unknown[]).some((error) =>
        typeof error === "object" && error !== null && "code" in error && error.code === "PRE007"
      ));

      const failedPlanWithGeometry = await executor.execute({
        id: "t-plan-failed-geometry",
        name: "eda_design_plan",
        rawArguments: JSON.stringify({ design: shortedSpec, includeGeometry: true })
      });
      const failedPlanGeometryObj = JSON.parse(failedPlanWithGeometry.output) as Record<string, unknown>;
      assert.ok(failedPlanGeometryObj["resolvedPins"], "显式 includeGeometry=true 时仍可读取完整诊断坐标");

      const failedBuild = await executor.execute({
        id: "t-build-plan-failed-compact",
        name: "eda_project_build",
        rawArguments: JSON.stringify({
          projectDir: "shorted-token-build",
          design: shortedSpec,
          planOnly: true
        })
      });
      assert.equal(failedBuild.ok, true, failedBuild.output);
      const failedBuildObj = JSON.parse(failedBuild.output) as { plan?: Record<string, unknown> };
      assert.equal(failedBuildObj.plan?.["ok"], false);
      assert.equal(failedBuildObj.plan?.["resolvedPins"], undefined, "构建预检失败时默认也应省略全量几何");
      assert.ok(Array.isArray(failedBuildObj.plan?.["errors"]));

      // 使用 SDK 显式生成仅用于校验的测试草稿并缓存 DesignSpec
      const buildRes = await runtime.getService(Eprj3EngineServiceKey).buildDesign(spec, {
        projectDir: "tok-buck",
        mode: "offline"
      });
      assert.equal(buildRes.written, true);

      // 3) eda_geometry_query 默认 summary 体积显著小于 full
      const geomSummary = await executor.execute({
        id: "t-geom-s",
        name: "eda_geometry_query",
        rawArguments: JSON.stringify({ projectDir: "tok-buck" })
      });
      const geomFull = await executor.execute({
        id: "t-geom-f",
        name: "eda_geometry_query",
        rawArguments: JSON.stringify({ projectDir: "tok-buck", detail: "full" })
      });
      assert.equal(geomSummary.ok, true);
      assert.equal(geomFull.ok, true);
      assert.ok(
        geomSummary.output.length < geomFull.output.length * 0.55,
        `summary(${geomSummary.output.length}) 应远小于 full(${geomFull.output.length})`
      );

      // 4) eda_verify_all 不传 designSpec 时自动复用构建缓存
      const verifyRes = await executor.execute({
        id: "t-verify",
        name: "eda_verify_all",
        rawArguments: JSON.stringify({ projectDir: "tok-buck" })
      });
      assert.equal(verifyRes.ok, true);
      const vObj = JSON.parse(verifyRes.output) as {
        ok: boolean;
        usedCachedDesignSpec: boolean;
        errorCount: number;
      };
      assert.equal(vObj.ok, true);
      assert.equal(vObj.usedCachedDesignSpec, true, "eda_verify_all 应自动命中构建缓存的 DesignSpec");
      assert.equal(vObj.errorCount, 0);
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("6. 非对称螺钉端子硬锚定左右板边且焊盘朝板内（精调轮不拉离板边）", () => {
    const spec = buildBuckTestSpec();
    // 模拟 KF128HH-5.08-2P：焊盘在 y=0（x=±100），塑壳护罩向 -Y 延伸至 -385.3
    const kfBox = { minX: -235, minY: -385.3, maxX: 235, maxY: 68.0 };
    const kfPads = [
      { number: "1", x: -100, y: 0, width: 100, height: 100, holeDiameter: 55, layerId: 11 },
      { number: "2", x: 100, y: 0, width: 100, height: 100, holeDiameter: 55, layerId: 11 }
    ];
    const richSpec: DesignSpec = {
      ...spec,
      board: { widthMm: 55, heightMm: 36, layers: 2 },
      components: [
        ...spec.components.map((c) =>
          c.ref === "J1" || c.ref === "J2"
            ? { ...c, footprint: "KF128HH-5.08-2P", customPads: kfPads, footprintBBox: kfBox }
            : c
        ),
        { ref: "Cin2", value: "10uF/25V", symbol: "CAP", footprint: "C0805" },
        { ref: "Cin3", value: "100nF/50V", symbol: "CAP", footprint: "C0603" },
        { ref: "Cout2", value: "22uF/25V", symbol: "CAP", footprint: "C0805" }
      ],
      nets: {
        ...spec.nets,
        VIN_12V: [...spec.nets["VIN_12V"]!, "Cin2.1", "Cin3.1"],
        VOUT_5V: [...spec.nets["VOUT_5V"]!, "Cout2.1"],
        GND: [...spec.nets["GND"]!, "Cin2.2", "Cin3.2", "Cout2.2"]
      }
    };

    const placed = autoPlacePcb(richSpec);
    const byRef = new Map((placed.pcb?.place ?? []).map((p) => [p.ref, p]));
    const j1 = byRef.get("J1")!;
    const j2 = byRef.get("J2")!;
    const boardW = 55 / 0.0254;

    assert.ok(j1.xMil < boardW * 0.25, `J1 应牢牢锚定在左板边区，实际 xMil=${j1.xMil} (boardW=${Math.round(boardW)})`);
    assert.ok(j2.xMil > boardW * 0.75, `J2 应牢牢锚定在右板边区，实际 xMil=${j2.xMil} (boardW=${Math.round(boardW)})`);
    // KF128HH 塑壳在 -Y：左板边朝外应为 270°（塑壳向左 -X、焊盘向右 +X），右板边朝外应为 90°（塑壳向右 +X、焊盘向左 -X）
    assert.equal(j1.angle, 270, `左板边 KF128HH 应旋转 270° 让焊盘朝板内、出线口朝板外，实际=${j1.angle}`);
    assert.equal(j2.angle, 90, `右板边 KF128HH 应旋转 90° 让焊盘朝板内、出线口朝板外，实际=${j2.angle}`);
  });

  it("7. 规则布线与离线 DRC 严格守卫同网钻孔净距（杜绝客户端 otherClearance 违规）", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-hole-clear-"));
    try {
      const engine = createEprj3EngineService(workDir);
      const spec = buildBuckTestSpec();
      const thtSpec: DesignSpec = {
        ...spec,
        components: spec.components.map((c) =>
          c.ref === "J1" || c.ref === "J2"
            ? {
                ...c,
                customPads: [
                  { number: "1", x: -100, y: 0, width: 100, height: 100, holeDiameter: 55, layerId: 11 },
                  { number: "2", x: 100, y: 0, width: 100, height: 100, holeDiameter: 55, layerId: 11 }
                ]
              }
            : c
        )
      };
      const built = await engine.buildDesign(thtSpec, { projectDir: "hole-test", mode: "offline" });
      assert.equal(built.ok, true);

      const geom = await engine.queryGeometry("hole-test");
      const pcb = geom.pcbs[0]!;
      const routed = autoRoutePcbGeometry(pcb);
      assert.equal(routed.ok, true, `未布通: ${routed.unroutedNets.join(",")}`);

      // 验证所有生成过孔与全部通孔焊盘（含同网）及其他过孔（含同网）的钻孔边到边间距均 >= 11.811 mil (0.3mm)
      const thtPads = pcb.components.flatMap((c) =>
        c.pads.filter((p) => p.holeDiameter !== undefined && p.holeDiameter > 0)
      );
      for (const v of routed.vias) {
        for (const tp of thtPads) {
          const gap =
            Math.hypot(v.xMil - tp.pcbAt.x, v.yMil - tp.pcbAt.y) - v.holeMil / 2 - (tp.holeDiameter ?? 0) / 2;
          assert.ok(gap >= 11.811, `过孔(${v.xMil},${v.yMil})与通孔焊盘(${tp.pcbAt.x},${tp.pcbAt.y})钻孔净距仅 ${gap.toFixed(2)}mil`);
        }
      }
      for (let i = 0; i < routed.vias.length; i += 1) {
        for (let j = i + 1; j < routed.vias.length; j += 1) {
          const a = routed.vias[i]!;
          const b = routed.vias[j]!;
          const gap = Math.hypot(a.xMil - b.xMil, a.yMil - b.yMil) - a.holeMil / 2 - b.holeMil / 2;
          assert.ok(gap >= 11.811, `两颗过孔钻孔净距仅 ${gap.toFixed(2)}mil < 11.811mil`);
        }
      }

      // 写入违规同网近距过孔，验证离线 local-drc.ts 也能第一时间报 D010
      const j1Pad1 = thtPads[0]!;
      const badSpec: DesignSpec = {
        ...thtSpec,
        pcb: {
          autoPlace: false,
          place: built.plan.resolvedPads ? (autoPlacePcb(thtSpec).pcb?.place ?? []) : [],
          vias: [
            {
              net: j1Pad1.netName ?? "VIN_12V",
              xMil: j1Pad1.pcbAt.x + 30, // 钻孔中心距 30 < 55/2 + 12/2 + 11.811 = 45.311
              yMil: j1Pad1.pcbAt.y,
              holeMil: 12,
              diameterMil: 22.5
            }
          ]
        }
      };
      await engine.buildDesign(badSpec, { projectDir: "hole-bad", mode: "offline", overwrite: true });
      const verify = createEdaVerifyService(workDir);
      const rep = await verify.verifyProject("hole-bad");
      assert.ok(
        rep.findings.some((f) => f.code === "D010" && f.message.includes("钻孔")),
        `离线 DRC 应拦截同网过孔与通孔焊盘钻孔净距违规，实际 findings=${JSON.stringify(rep.findings)}`
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("8. 原理图连接器防倒插、写盘前拥挤预警 PRE008 与客户端 checkDetailed/ATTRMATCHCODE 解析", async () => {
    const base = buildBuckTestSpec();
    // 故意把 J2 倒转 180°（GND 在上、+5V 在下）且把 C4 贴近 L1 制造拥挤
    const crowdedSpec: DesignSpec = {
      ...base,
      sch: {
        ...base.sch,
        place: base.sch.place.map((p) =>
          p.ref === "J2" ? { ...p, rotation: 180 } : p.ref === "C4" ? { ...p, x: 690, y: 525 } : p
        )
      }
    };
    const wired = autoWireSchematic(crowdedSpec);
    const j2Place = wired.sch.place.find((p) => p.ref === "J2")!;
    assert.equal(j2Place.rotation, 0, "倒置 2 脚电源端子 J2 应自动翻正，确保电源朝上、地朝下");

    const workDir = await mkdtemp(join(tmpdir(), "lineda-pre008-"));
    try {
      const engine = createEprj3EngineService(workDir);
      const plan = await engine.planDesign(crowdedSpec);
      assert.ok(
        plan.warnings.some((w) => w.code === "PRE008"),
        `eda_design_plan 应提前发出 PRE008 原理图拥挤预警，实际 warnings=${JSON.stringify(plan.warnings)}`
      );

      // 校验 runClientDrc 解析 checkDetailed PCB 违规与良性 ATTRMATCHCODE 标注
      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "s-drc", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "s-drc", headless: false, openedAt: Date.now() }),
        invokeSession: async () => ({
          ok: true,
          value: {
            passed: false,
            schPassed: true,
            pcbPassed: false,
            violations: [
              { type: "warn", rule: "ATTRMATCHCODE", message: "属性差异", primitives: [] },
              {
                type: "error",
                rule: "otherClearance",
                message: "[PCB] Other Spacing (Hole↔Hole) @(556,450)mil [实测=0.00mil < 要求=11.81mil]",
                primitives: []
              }
            ]
          }
        }),
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "s-drc", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };
      const mfg = createEdaManufactureService(workDir, mockCli, engine);
      const drc = await mfg.runClientSchDrc("any-dir");
      assert.equal(drc.ok, false);
      assert.equal(drc.errorCount, 1);
      assert.equal(drc.warningCount, 1);
      assert.ok(drc.violations.some((v) => v.rule === "ATTRMATCHCODE" && v.message.includes("良性警告")));
      assert.ok(drc.violations.some((v) => v.rule === "otherClearance" && v.message.includes("Hole↔Hole")));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("9. 原理图分压电阻倒序自动换位（上拉在上、下拉在下）与 U1 左侧窄缝避让", () => {
    const base = buildBuckTestSpec();
    // 复现 V8 现场：R2（下拉至 GND）被错摆在 R1（上拉至 VOUT）上方，且 L1 摆在 U1 左侧、C3 摆在 U1 右下
    const v8LikeSpec: DesignSpec = {
      ...base,
      sch: {
        ...base.sch,
        place: base.sch.place.map((p) => {
          if (p.ref === "R2") return { ...p, x: 860, y: 660 };
          if (p.ref === "R1") return { ...p, x: 860, y: 600 };
          if (p.ref === "L1") return { ...p, x: 300, y: 520 };
          if (p.ref === "C3") return { ...p, x: 640, y: 380 };
          return p;
        })
      }
    };
    const wired = autoWireSchematic(v8LikeSpec);
    const r1 = wired.sch.place.find((p) => p.ref === "R1")!;
    const r2 = wired.sch.place.find((p) => p.ref === "R2")!;
    assert.ok(r1.y > r2.y, `上分压电阻 R1(y=${r1.y}) 必须自动换到下分压电阻 R2(y=${r2.y}) 上方`);
    assert.ok(r1.y - r2.y >= 80, `分压电阻垂直间距应 >= 80 单位避免中间旗标碰撞，实际=${r1.y - r2.y}`);

    // 验证 U1.1 (GND) 与 U1.3 (VIN) 旗标不落在距离引脚仅 10 单位的极窄压脚位置
    const u1Origin = wired.sch.place.find((p) => p.ref === "U1")!;
    const u1Pin1X = u1Origin.x - 40;
    const u1Pin1Y = u1Origin.y + 10;
    const u1Pin3Y = u1Origin.y - 10;
    const gndFlagsNearU1 = (wired.sch.flags ?? []).filter(
      (f) => f.net === "GND" && Math.hypot(f.x - u1Pin1X, f.y - u1Pin1Y) < 90
    );
    const vinFlagsNearU1 = (wired.sch.flags ?? []).filter(
      (f) => f.net === "VIN_12V" && Math.hypot(f.x - u1Pin1X, f.y - u1Pin3Y) < 90
    );
    assert.ok(gndFlagsNearU1.length > 0, "U1.1 应成功生成 GND 旗标");
    assert.ok(vinFlagsNearU1.length > 0, "U1.3 应成功生成 VIN 旗标");
    for (const fl of gndFlagsNearU1) {
      assert.ok(
        Math.hypot(fl.x - u1Pin1X, fl.y - u1Pin1Y) >= 15,
        `U1.1 GND 旗标不应紧贴引脚 10 单位兜底，实际距离=${Math.hypot(fl.x - u1Pin1X, fl.y - u1Pin1Y).toFixed(1)}`
      );
    }
    for (const fl of vinFlagsNearU1) {
      assert.ok(
        Math.hypot(fl.x - u1Pin1X, fl.y - u1Pin3Y) >= 15,
        `U1.3 VIN 旗标不应紧贴引脚 10 单位兜底，实际距离=${Math.hypot(fl.x - u1Pin1X, fl.y - u1Pin3Y).toFixed(1)}`
      );
    }
  });

  it("10. eda_pcb_rules 同步网络类线宽与铺铜连接方式（直连/发散）并自动联动 netclass_astar 布线", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-rules-pour-"));
    try {
      const engine = createEprj3EngineService(workDir);
      await engine.buildDesign(buildBuckTestSpec(), { projectDir: "rules-buck", mode: "offline" });

      let capturedRulesArgs: Record<string, unknown> | undefined;
      let capturedPourArgs: Record<string, unknown> | undefined;
      let routedTracksPayload: { net: string; widthMil: number }[] = [];

      const mockCli: JlcCliService = {
        doctor: async () => ({
          ok: true,
          connected: true,
          minRequiredVersion: "4.1.94",
          versionSatisfied: true,
          message: "ok"
        }),
        openHeadlessSession: async () => ({ sessionId: "s-rules", headless: true, openedAt: Date.now() }),
        attachOrOpenVisibleSession: async () => ({ sessionId: "s-rules", headless: false, openedAt: Date.now() }),
        invokeSession: async (_sid, code, opts) => {
          if (code.includes("overwriteCurrentRuleConfiguration") && code.includes("appliedTrackRules")) {
            capturedRulesArgs = opts?.args;
            return {
              ok: true,
              value: {
                ok: true,
                action: opts?.args?.["action"],
                ruleConfigName: "JLCPCB Capability(Two Layers Board)",
                appliedTrackRules: ["PowerRail"],
                appliedCopperRules: ["copperRegion(spoke/direct)"],
                trackRules: { PowerRail: { minMil: 20, defaultMil: 32, maxMil: 100 } },
                copperRules: { copperRegion: { padConnection: "spoke", multiLayerPadConnection: "direct" } }
              }
            };
          }
          if (code.includes("pcb_PrimitivePour.create")) {
            capturedPourArgs = opts?.args;
            return { ok: true, value: { rebuilt: true, layers: [1, 2], net: "GND", pours: [] } };
          }
          if (code.includes("pcb_PrimitiveLine.create")) {
            const payload = parseRoutePayload(code);
            const tracks = payload.tracks;
            routedTracksPayload.push(...tracks);
            return { ok: true, value: { tracks: tracks.length, vias: payload.vias.length, saved: payload.save, errors: [] } };
          }
          return { ok: true, value: {} };
        },
        closeSession: async () => {},
        withHeadlessSession: async (_d, fn) => fn({ sessionId: "s-rules", headless: true, openedAt: Date.now() }),
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        isLiveWatchEnabled: () => false,
        setLiveWatch: () => {},
        closeAllSessions: async () => 0,
        openVisiblePreview: async () => ({ ok: true, message: "ok" }),
        queryApiDoc: async (c) => ({ ok: true, className: c, content: "" })
      };

      const mfg = createEdaManufactureService(workDir, mockCli, engine);

      // 1) 通过规则管理器设定功率网默认 32 mil 线宽 + 铺铜 SMD 发散/通孔直连
      const ruleRes = await mfg.managePcbRules("rules-buck", {
        action: "configure",
        clearanceMil: 7,
        copperClearanceMil: 12,
        trackRules: [{ name: "PowerRail", nets: ["VIN_12V", "VOUT_5V"], minMil: 20, defaultMil: 32, maxMil: 80 }],
        copperZoneRules: [{ padConnection: "spoke", multiLayerPadConnection: "direct", spokeWidthMil: 12, clearanceMil: 12 }]
      });
      assert.equal(ruleRes.ok, true);
      assert.ok(capturedRulesArgs && capturedRulesArgs["clearanceMil"] === 7);

      // 2) 默认自动布线（netclass_astar 优先）应自动采纳刚刚配置的 32 mil 功率线宽规则
      const routeRes = await mfg.runClientAutoRoute("rules-buck");
      assert.equal(routeRes.ok, false, "磁盘仍未记录模拟客户端返回的铜线");
      const voutWidths = routedTracksPayload.filter((t) => t.net === "VOUT_5V" || t.net === "VIN_12V").map((t) => t.widthMil);
      assert.ok(
        voutWidths.some((w) => w === 32),
        `netclass_astar 应同步采用 eda_pcb_rules 设定的 32mil 线宽，实际=${JSON.stringify(voutWidths)}`
      );

      // 3) 铺铜管理器支持指定发散/直连与桥宽
      const pourRes = await mfg.createAndRebuildPour("rules-buck", {
        net: "GND",
        layers: [1, 2],
        fillMethod: "solid",
        padConnection: "spoke",
        multiLayerPadConnection: "direct",
        spokeWidthMil: 12,
        clearanceMil: 12,
        preserveSilos: false
      });
      assert.equal(pourRes.ok, true);
      assert.equal(pourRes.padConnection, "spoke");
      assert.equal(pourRes.multiLayerPadConnection, "direct");
      assert.equal(capturedPourArgs?.["padConnection"], "spoke");
      assert.equal(capturedPourArgs?.["multiLayerPadConnection"], "direct");
      assert.equal(capturedPourArgs?.["spokeWidthMil"], 12);

      // 4) 权威设计规范知识库完整覆盖四大领域
      const allRules = formatDesignRules("all");
      assert.ok(allRules.includes("原理图规范") && allRules.includes("电源类 PCB 规范") && allRules.includes("信号与混合信号") && allRules.includes("铺铜"));
      assert.match(allRules, /clearExisting=true 会删除全部既有走线和过孔/);
      assert.match(allRules, /路由失败不得以清空铜线重试/);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
