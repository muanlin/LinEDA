import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DesignSpec } from "../../src/eda/contracts/eda.ts";
import { planPcbDesignators } from "../../src/eda/cli/instantiator.ts";
import { autoPlacePcb, computeLocalFootprintBox } from "../../src/eda/design/auto-place.ts";
import { checkEdgeAccess, runPrewriteConnectivityGate } from "../../src/eda/design/connectivity-gate.ts";
import { changedEdgePlacements, connectorProfile, edgeNormal } from "../../src/eda/design/edge-access.ts";
import { buildEprj3Project, materializeDesignSpec, planDesignSpec } from "../../src/eda/design/project-builder.ts";
import { extractProjectGeometry } from "../../src/eda/eprj3/geometry.ts";
import { loadEprj3Project } from "../../src/eda/eprj3/project-loader.ts";
import { aabbGap, asPcbMil, pcbPoint } from "../../src/eda/eprj3/units.ts";
import { runFormatGate } from "../../src/eda/verify/format-gate.ts";
import { runLocalDrcGate } from "../../src/eda/verify/local-drc.ts";

const pads = [
  { number: "1", x: -35, y: 0, width: 20, height: 24 },
  { number: "2", x: 35, y: 0, width: 20, height: 24 }
];
const pins = pads.map((p) => ({ number: p.number, name: p.number, x: p.x, y: p.y }));

test("无料号侧插封装依据触点排与固定脚方向，支持偏心原点、换轴和镜像，歧义时不猜测", () => {
  for (const vertical of [true, false]) for (const sign of [-1, 1]) {
    const pin = (number: string, u: number, v: number) => ({
      number, x: 200 + (vertical ? v * sign : u), y: 300 + (vertical ? u : v * sign)
    });
    const contacts = Array.from({ length: 8 }, (_, i) => pin("A" + i, i * 20, 0));
    const tabs = [pin("MP1", -25, 70), pin("MP2", 165, 70)];
    const expected = vertical ? (sign > 0 ? 0 : 180) : (sign > 0 ? 90 : 270);
    const usb = { footprint: "USB-C_NEW", customPads: [...contacts, ...tabs] };
    assert.equal(connectorProfile(usb)?.outwardAngle, expected);
    assert.equal(connectorProfile({ ...usb, footprint: "USB-C_VERTICAL" }), undefined);
    assert.equal(connectorProfile({ ...usb, customPads: [...usb.customPads, pin("MP3", 165, -20)] }), undefined);
    assert.equal(connectorProfile({ ...usb, customPads: contacts }), undefined);
    const other = { footprint: "FPC_SIDE_ENTRY", customPads: [pin("1", 0, 0), pin("2", 140, 0), ...tabs] };
    assert.equal(connectorProfile(other)?.outwardAngle, expected);
    assert.equal(connectorProfile({ ...other, footprint: "PIN_HEADER" }), undefined);
  }
});

test("卧式接口的数字固定脚须同时满足 NC、面积和跨距，放宽内缩不能掩盖方向错误", () => {
  const mounts = [-90, 90].map((x, i) => ({ number: String(i + 8), x, y: -70, width: 40, height: 50 }));
  const port = { ref: "X7", value: "卧式排线座", symbol: "PORT", footprint: "SOCKET", ncPins: ["8", "9"],
    customPads: [...pads, ...mounts] };
  assert.equal(connectorProfile(port)?.outwardAngle, 270);
  assert.equal(connectorProfile({ ...port, value: "直立插座" }), undefined);
  assert.equal(connectorProfile({ ...port, ncPins: [] }), undefined);
  assert.equal(connectorProfile({ ...port, customPads: [...pads, ...mounts.map(p => ({ ...p, width: 8 }))] }), undefined);
  assert.equal(connectorProfile({ ...port, customPads: [...pads, ...mounts.map(p => ({ ...p, x: p.x / 4 }))] }), undefined);
  const rotated = port.customPads.map(p => ({ ...p, x: -p.y, y: p.x, width: p.height, height: p.width }));
  assert.equal(connectorProfile({ ...port, customPads: rotated })?.outwardAngle, 0);
  const access = { ref: "X7", edge: "bottom" as const, mouthXMil: 0, mouthYMil: -95, outwardAngle: 0, maxInsetMil: 200 };
  const target = { ref: "X7", xMil: 500, yMil: 130, angle: 270, locked: true };
  const spec: DesignSpec = { projectName: "Socket", board: { widthMm: 30, heightMm: 24 }, components: [port],
    sch: { place: [], wires: [] }, nets: {}, pcb: { edgeAccess: [access], place: [target], autoPlace: true } };
  assert.match(checkEdgeAccess(spec)[0]!.message, /outwardAngle 270°.*angle 0°/);
  const bad = checkEdgeAccess({ ...spec, pcb: { edgeAccess: [{ ...access, maxInsetMil: 8 }], place: [], autoPlace: true } }, true);
  assert.equal(bad.length, 1);
  assert.doesNotMatch(bad[0]!.message, /最小内缩/);
  assert.deepEqual(checkEdgeAccess({ ...spec, pcb: { edgeAccess: [{ ...access, outwardAngle: 270, maxInsetMil: 20 }],
    place: [{ ...target, angle: 0, yMil: 111 }] } }), []);
  const actual = { designator: "X7", recordId: "x", value: "", footprintName: port.footprint, footprintUuid: "",
    layerId: 1, isBottomLayer: false, locked: false, origin: pcbPoint(500, 130), angle: 270, pads: [],
    bbox: { minX: 400, minY: 20, maxX: 600, maxY: 240 } };
  const mismatch = changedEdgePlacements({ pcbName: "PCB", relPath: "", components: [actual], warnings: [],
    hasBottomLayerComponents: false, tracks: [], vias: [] }, spec);
  assert.match(mismatch[0]!.message, /outwardAngle 270°/);
});

test("任意封装只给局部口面和板边，宿主求解四边落点，双端信号电路完成试布", () => {
  for (const edge of ["left", "top", "right", "bottom"] as const) {
    const access = { ref: "X7", edge, mouthXMil: 88, mouthYMil: 10, outwardAngle: 0, maxInsetMil: 3 };
    const spec: DesignSpec = {
      projectName: "Signal", board: { widthMm: 31, heightMm: 23, originXMil: -200, originYMil: 300 },
      components: [
        { ref: "X7", value: "port", symbol: "RES", footprint: "unknown", customPads: pads, customPins: pins,
          footprintBBox: { minX: -50, minY: -70, maxX: 90, maxY: 75 } },
        { ref: "R8", value: "10k", symbol: "RES", footprint: "R0603" }
      ],
      nets: { SENSE: ["X7.1", "R8.1"], BIAS: ["X7.2", "R8.2"] },
      sch: { autoWire: true, autoPlaceGroups: [["X7", "R8"]], place: [], wires: [] },
      pcb: { place: [], edgeAccess: [access], autoPlace: { trialRoute: true, routeClearanceMil: 8,
        trackRules: [{ name: "signal", nets: ["SENSE", "BIAS"], minMil: 8, defaultMil: 10 }] } }
    };
    const placed = materializeDesignSpec(spec);
    const port = placed.pcb!.place.find((p) => p.ref === "X7")!;
    assert.equal(port.locked, true);
    assert.equal(port.angle ?? 0, edgeNormal[edge]);
    assert.deepEqual(checkEdgeAccess(placed), []);
    const report = planDesignSpec(spec);
    assert.ok(report.ok, JSON.stringify(report.errors));
    const selected = report.placementTrials?.find((t) => t.selected);
    assert.deepEqual(selected?.unroutedNets, []);
    assert.deepEqual(selected?.drcErrors, []);
    assert.equal(spec.pcb!.place.length, 0);
    const impossible = planDesignSpec({ ...spec, pcb: { ...spec.pcb, edgeAccess: [{ ...access, maxInsetMil: 1 }] } });
    assert.match(impossible.errors[0]!.message, /最小内缩 2 mil/);
    assert.equal(impossible.placementTrials, undefined);
  }
});

test("未收录的底层接口镜像后核对插拔通道，回读旋转或翻层不能放行", () => {
  const port = { ref: "X4", xMil: 130, yMil: 450, layer: "bottom" as const, locked: true };
  const spec: DesignSpec = {
    projectName: "IO", board: { widthMm: 40, heightMm: 30 },
    components: ["X4", "R1"].map((ref) => ({ ref, value: "part", symbol: "RES", footprint: "CUSTOM", customPads: pads, customPins: pins })),
    nets: {}, sch: { place: [], wires: [] }, pcb: { place: [port, { ref: "R1", xMil: 42, yMil: 450, angle: 90, layer: "bottom" }],
      edgeAccess: [{ ref: "X4", edge: "left", mouthXMil: 50, mouthYMil: 0, outwardAngle: 0, maxInsetMil: 85 }] }
  };
  assert.deepEqual(checkEdgeAccess(spec), []);
  assert.ok(runPrewriteConnectivityGate(spec).errors.some((e) => e.code === "PRE016" && e.message.includes("R1")));
  const board = { pcbName: "IO", relPath: "", tracks: [], vias: [], warnings: [], hasBottomLayerComponents: true,
    components: [{ designator: "X4", recordId: "slot", value: "", footprintName: "CUSTOM", footprintUuid: "",
      origin: pcbPoint(130, 450), layerId: 2, isBottomLayer: true, angle: 360, pads: [], locked: false,
      bbox: { minX: 85, minY: 438, maxX: 175, maxY: 462 } }] };
  assert.deepEqual(changedEdgePlacements(board, spec), []);
  const shiftedPad = { padId: "p", number: "1", local: pcbPoint(110, 0), pcbAt: pcbPoint(20, 450),
    width: asPcbMil(20), height: asPcbMil(10), layerId: 2 };
  assert.equal(changedEdgePlacements({ ...board, components: [{ ...board.components[0]!, pads: [shiftedPad] }],
    outline: { recordId: "b", widthMil: asPcbMil(1500), heightMil: asPcbMil(1000), polygon: [],
      bbox: { minX: 0, minY: 0, maxX: 1500, maxY: 1000 } } }, spec)[0]?.code, "PRE006");
  for (const delta of [{ angle: 180 }, { isBottomLayer: false }, { origin: pcbPoint(125, 450) }]) {
    assert.equal(changedEdgePlacements({ ...board, components: [{ ...board.components[0]!, ...delta }] }, spec)[0]?.ref, "X4");
  }
});

test("多接口按指定机械口面分边并保留锁定位置", () => {
  const spec: DesignSpec = {
    projectName: "Edges", board: { widthMm: 45, heightMm: 35, cornerRadiusMm: 2 },
    components: [["J1", "USB-C"], ["J2", "BAT"], ["SW1", "SWITCH"], ["J3", "CONN"]].map(([ref, value]) => ({
      ref: ref!, value: value!, symbol: "CONN", footprint: "custom", customPads: pads, customPins: pins
    })),
    nets: {}, sch: { place: [], wires: [] },
    pcb: { autoPlace: true, place: [{ ref: "J3", xMil: 45 / 0.0254 - 45, yMil: 650, locked: true }],
      edgeAccess: [
        { ref: "J3", edge: "right", mouthXMil: 45, mouthYMil: 0, outwardAngle: 0, maxInsetMil: 5 }
      ] }
  };
  const placed = autoPlacePcb(spec).pcb?.place ?? [];
  assert.equal(placed.length, 4);
  assert.deepEqual(placed.find((p) => p.ref === "J3"), spec.pcb?.place[0]);
  const usb = placed.find((p) => p.ref === "J1"), battery = placed.find((p) => p.ref === "J2"), sw = placed.find((p) => p.ref === "SW1");
  assert.ok(usb && battery && sw);
  assert.ok(usb.xMil < 200, JSON.stringify(usb));
  assert.ok(battery.yMil < 200, JSON.stringify(battery));
  assert.ok(35 / 0.0254 - sw.yMil < 200, JSON.stringify(sw));
  const boxes = placed.map((p) => {
    const component = spec.components.find((c) => c.ref === p.ref)!;
    const box = computeLocalFootprintBox(component, component.customPads ?? [], p.angle ?? 0, 1, false);
    return { minX: p.xMil + box.minX, minY: p.yMil + box.minY, maxX: p.xMil + box.maxX, maxY: p.yMil + box.maxY };
  });
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    assert.ok(aabbGap(boxes[i]!, boxes[j]!) >= 10, "接口封装应保留净距");
  }
});

test("圆角板框与顶层位号离线回读通过格式和铜距检查", async () => {
  const root = await mkdtemp(join(tmpdir(), "lineda-product-layout-"));
  try {
    const spec: DesignSpec = {
      projectName: "Rounded", pcbTitle: "POWER BOARD", board: { widthMm: 35, heightMm: 25, cornerRadiusMm: 2 },
      components: [{ ref: "J1", value: "USB-C", symbol: "RES", footprint: "R0805" },
        { ref: "J2", value: "BAT", symbol: "RES", footprint: "R0805" }],
      nets: { LINK: ["J1.2", "J2.1"], A: ["J1.1"], B: ["J2.2"] },
      sch: { autoWire: true, autoPlaceGroups: [["J1", "J2"]], place: [], wires: [] },
      pcb: { place: [{ ref: "J1", xMil: 250, yMil: 250, angle: 180, locked: true },
        { ref: "J2", xMil: 550, yMil: 250, angle: 90, locked: true }] }
    };
    const result = await buildEprj3Project(root, spec, { projectDir: "project", mode: "offline" });
    assert.ok(result.ok, JSON.stringify(result.plan.errors));
    const project = await loadEprj3Project(root, "project");
    const geometry = extractProjectGeometry(project);
    const outline = geometry.pcbs[0]?.outline;
    assert.ok(outline);
    const path = project.pcbs[0]?.mainDoc.activeList.find((r) => r.id === outline.recordId)?.body["path"];
    assert.ok(Array.isArray(path));
    assert.equal(path.filter((item) => item === "ARC").length, 4);
    assert.deepEqual(path.slice(-2), path.slice(0, 2));
    assert.ok(Math.abs((outline.cornerRadiusMil ?? 0) - 2 / 0.0254) < 0.1);
    assert.deepEqual(runFormatGate(project, geometry).filter((f) => f.severity === "error"), []);
    assert.deepEqual(runLocalDrcGate(geometry, undefined, project).filter((f) => ["D003", "D018"].includes(f.code)), []);
    const labels = planPcbDesignators(project, spec).filter((edit) => edit.type === "ATTR");
    assert.equal(labels.length, 2);
    assert.ok(labels.every((label) => label.body.angle === 0 || label.body.angle === 90));
    const pcb = project.pcbs[0]!;
    const ids = new Set(pcb.mainDoc.activeList.filter((r) => r.type === "ATTR" && r.body["key"] === "Designator").map((r) => r.id));
    for (const hide of [true, false]) {
      const activeList = pcb.mainDoc.activeList.flatMap((r) => !ids.has(r.id) ? [r] :
        hide ? [{ ...r, body: { ...r.body, valueVisible: false } }] : []);
      const changed = { ...project, pcbs: [{ ...pcb, mainDoc: { ...pcb.mainDoc, activeList } }] };
      const recovered = planPcbDesignators(changed, spec).filter((e) => e.type === "ATTR");
      assert.deepEqual(recovered.map((e) => "value" in e.body ? e.body.value : undefined).sort(), ["J1", "J2"], hide ? "恢复隐藏位号" : "恢复缺失位号");
      assert.ok(recovered.every((e) => "valueVisible" in e.body && e.body.valueVisible === true));
      assert.equal(new Set(recovered.map((e) => `${e.body.x},${e.body.y}`)).size, 2);
    }
    const strings = project.pcbs[0]!.mainDoc.activeList.filter((r) => r.type === "STRING").map((r) => r.body["text"]);
    assert.ok(strings.includes("POWER BOARD"), JSON.stringify(strings));
    assert.ok(strings.includes("USB-C"), JSON.stringify(strings));
    const board = geometry.pcbs[0]!;
    const component = board.components[0]!;
    const pad = component.pads[0]!;
    const corner = { ...geometry, pcbs: [{ ...board, components: [{ ...component,
      pads: [{ ...pad, pcbAt: pcbPoint(outline.bbox.minX + 48, outline.bbox.minY + 50) }] }] }] };
    assert.ok(runLocalDrcGate(corner).some((f) => f.code === "D003"), `圆角切除区必须计入板边净距 ${JSON.stringify({ pad, outline })}`);
    const outside = { ...corner, pcbs: [{ ...corner.pcbs[0]!, components: [{ ...component,
      pads: [{ ...pad, pcbAt: pcbPoint(outline.bbox.minX + 25, outline.bbox.minY + 25) }] }] }] };
    assert.ok(runLocalDrcGate(outside).some((f) => f.code === "D003" || f.code === "D014"), "板框圆角外铜皮必须被拦截");
    for (const [dir, boardSpec, expected] of [
      ["default", { widthMm: 35, heightMm: 25 }, 2 / 0.0254],
      ["compact", { widthMm: 35, heightMm: 25 }, 2 / 0.0254],
      ["square", { widthMm: 35, heightMm: 25, cornerRadiusMm: 0 }, 0]
    ] as const) {
      const variant = { ...spec, board: boardSpec, pcb: { ...spec.pcb!, autoPlace: { compactBoard: dir === "compact" } } };
      const built = await buildEprj3Project(root, variant, { projectDir: dir, mode: "offline" });
      assert.ok(built.ok, JSON.stringify(built.plan.errors));
      const readback = extractProjectGeometry(await loadEprj3Project(root, dir));
      assert.ok(Math.abs((readback.pcbs[0]?.outline?.cornerRadiusMil ?? 0) - expected) < 0.1, dir);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
