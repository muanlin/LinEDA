import assert from "node:assert/strict";
import { test } from "node:test";
import type { DesignComponentSpec, DesignSpec, Eprj3PcbGeometry } from "../../src/eda/contracts/eda.ts";
import { autoPlacePcb, findPlacementRepair } from "../../src/eda/design/auto-place.ts";
import { autoRoutePcbGeometry, routeFailureFacts } from "../../src/eda/design/auto-route.ts";
import { projectCopper } from "../../src/eda/design/route-readback.ts";
import { validateDesignSpec } from "../../src/eda/design/spec-validator.ts";
import { asPcbMil, footprintPadToPcb, padBounds, pcbPoint } from "../../src/eda/eprj3/units.ts";
import { segmentToSegmentDist } from "../../src/eda/shared/pcb-geometry.ts";
import { runLocalDrcGate } from "../../src/eda/verify/local-drc.ts";

function part(ref: string, symbol = "RES"): DesignComponentSpec {
  const customPads = [
    { number: "1", x: -35, y: 0, width: 20, height: 24 },
    { number: "2", x: 35, y: 0, width: 20, height: 24 }
  ];
  return { ref, value: symbol, symbol, footprint: symbol, customPads,
    customPins: customPads.map((p) => ({ number: p.number, name: p.number, x: p.x, y: p.y })) };
}

function padPosition(spec: DesignSpec, ref: string, number: string) {
  const placement = spec.pcb?.place.find((p) => p.ref === ref);
  const pad = spec.components.find((c) => c.ref === ref)?.customPads?.find((p) => p.number === number);
  assert.ok(placement && pad, `${ref}.${number}`);
  return footprintPadToPcb(pcbPoint(placement.xMil, placement.yMil), pcbPoint(pad.x, pad.y),
    placement.angle ?? 0, placement.layer === "bottom" ? 2 : 1);
}

test("CC 下拉与 PROG、去耦按真实焊盘贴近锚点", () => {
  const connectorPads = [
    { number: "A5", x: 60, y: -35, width: 16, height: 16 },
    { number: "B5", x: 60, y: 35, width: 16, height: 16 },
    { number: "G", x: -60, y: 0, width: 16, height: 16 }
  ];
  const icPads = [
    { number: "1", x: 60, y: 0, width: 16, height: 16 },
    { number: "2", x: 0, y: 60, width: 16, height: 16 },
    { number: "3", x: -60, y: 0, width: 16, height: 16 },
    { number: "4", x: 0, y: -60, width: 16, height: 16 }
  ];
  const spec: DesignSpec = {
    projectName: "Anchors", board: { widthMm: 50, heightMm: 40 },
    components: [
      { ...part("J1", "CONN"), customPads: connectorPads },
      { ...part("U2", "IC"), customPads: icPads },
      part("R1"), part("R2"), part("R3"), part("C1", "CAP"), part("C2", "CAP")
    ],
    nets: { CC1: ["J1.A5", "R1.1"], CC2: ["J1.B5", "R2.1"], PROG: ["U2.1", "R3.1"],
      VCC: ["U2.2", "C1.1"], VBAT: ["U2.3", "C2.1"], GND: ["J1.G", "U2.4", "R1.2", "R2.2", "R3.2", "C1.2", "C2.2"] },
    sch: { place: [], wires: [] },
    pcb: { autoPlace: true, place: [{ ref: "J1", xMil: 350, yMil: 700, locked: true },
      { ref: "U2", xMil: 1100, yMil: 700, locked: true }] }
  };
  const placed = autoPlacePcb(spec);
  for (const [a, ap, b, limit] of [["J1", "A5", "R1", 120], ["J1", "B5", "R2", 120],
    ["U2", "1", "R3", 110], ["U2", "2", "C1", 110], ["U2", "3", "C2", 110]] as const) {
    const target = padPosition(placed, a, ap), passive = padPosition(placed, b, "1");
    assert.ok(Math.hypot(target.x - passive.x, target.y - passive.y) <= limit,
      `${b} 距锚点过远 ${JSON.stringify({ target, passive, place: placed.pcb?.place.find((p) => p.ref === b) })}`);
  }
  const r1 = placed.pcb?.place.find((p) => p.ref === "R1"), r2 = placed.pcb?.place.find((p) => p.ref === "R2");
  assert.ok(r1 && r2);
  assert.equal(r1.angle ?? 0, r2.angle ?? 0);
  assert.ok(Math.min(Math.abs(r1.xMil - r2.xMil), Math.abs(r1.yMil - r2.yMil)) <= 1, JSON.stringify([r1, r2]));
});

test("串联微模块共享焊盘紧贴且网络身份保持", () => {
  const spec: DesignSpec = {
    projectName: "Pairs", board: { widthMm: 40, heightMm: 30 },
    components: [part("R1"), part("LED1", "LED"), part("R2"), part("LED2", "LED")],
    nets: { VCC: ["R1.1", "R2.1"], A1: ["R1.2", "LED1.1"], A2: ["R2.2", "LED2.1"], GND: ["LED1.2", "LED2.2"] },
    sch: { place: [], wires: [] }, pcb: { autoPlace: true, place: [] }
  };
  const placed = autoPlacePcb(spec);
  for (const [r, led] of [["R1", "LED1"], ["R2", "LED2"]] as const) {
    const a = padPosition(placed, r, "2"), b = padPosition(placed, led, "1");
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) <= 90, `${r} 与 ${led} 的共享焊盘过远`);
    const outerA = padPosition(placed, r, "1"), outerB = padPosition(placed, led, "2");
    const ax = outerA.x - a.x, ay = outerA.y - a.y, bx = outerB.x - b.x, by = outerB.y - b.y;
    assert.ok((ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by)) < -0.99,
      `${r} 与 ${led} 应沿共享焊盘共轴相对`);
  }
  const a1 = padPosition(placed, "R1", "2"), a2 = padPosition(placed, "R2", "2");
  const b1 = padPosition(placed, "LED1", "1"), b2 = padPosition(placed, "LED2", "1");
  assert.ok(Math.abs((a1.x - a2.x) - (b1.x - b2.x)) < 0.1 && Math.abs((a1.y - a2.y) - (b1.y - b2.y)) < 0.1);
  assert.deepEqual(placed.nets, spec.nets);
});

test("三端 RC 滤波联合贴近 IC，保留用户锁定与距离约束", () => {
  const icPads = [
    { number: "1", x: 60, y: -35, width: 18, height: 18 },
    { number: "2", x: 60, y: 35, width: 18, height: 18 },
    { number: "3", x: -60, y: 0, width: 18, height: 18 }
  ];
  const spec: DesignSpec = { projectName: "Filter", board: { widthMm: 45, heightMm: 35 },
    components: [{ ...part("U1", "IC"), customPads: icPads,
      customPins: icPads.map((p) => ({ number: p.number, name: p.number, x: p.x, y: p.y })) },
    part("R1"), part("C1", "CAP"), part("R2"), part("C2", "CAP")],
    nets: { F1: ["U1.1", "R1.2", "C1.1"], F2: ["U1.2", "R2.2", "C2.1"],
      VIN: ["R1.1", "R2.1"], GND: ["U1.3", "C1.2", "C2.2"] },
    sch: { place: [], wires: [] }, pcb: { autoPlace: { proximity: [
      { ref: "R1", nearRef: "U1", pin: "2", nearPin: "1", maxDistanceMil: 150 }
    ] }, place: [{ ref: "U1", xMil: 800, yMil: 700, locked: true }] } };
  const placed = autoPlacePcb(spec);
  for (const i of [1, 2]) {
    const r = padPosition(placed, `R${i}`, "2"), c = padPosition(placed, `C${i}`, "1");
    const u = padPosition(placed, "U1", `${i}`);
    assert.ok(Math.hypot(r.x - c.x, r.y - c.y) <= 90, `RC${i} 共享焊盘 ${JSON.stringify({ r, c, u, place: placed.pcb?.place })}`);
    assert.ok(Math.max(Math.hypot(r.x - u.x, r.y - u.y), Math.hypot(c.x - u.x, c.y - u.y)) <= 150, `RC${i} 贴近 IC`);
  }
  const r1 = padPosition(placed, "R1", "2"), u1 = padPosition(placed, "U1", "1");
  assert.ok(Math.hypot(r1.x - u1.x, r1.y - u1.y) <= 150);
  const lockedR = placed.pcb!.place.find((p) => p.ref === "R1")!;
  const locked = { ...spec, pcb: { ...spec.pcb!, place: [...spec.pcb!.place,
    { ...lockedR, locked: true }] } };
  const again = autoPlacePcb(locked);
  assert.deepEqual(again.pcb!.place.find((p) => p.ref === "R1"), { ...lockedR, locked: true });
  const cr = padPosition(again, "C1", "1");
  assert.ok(Math.hypot(cr.x - r1.x, cr.y - r1.y) <= 90, "锁定 R1 后 C1 仍须靠近共享节点");
});

test("局部三端电源滤波保留 R/C 刚体并贴近 IC 电源脚", () => {
  const icPads = [{ number: "1", x: 60, y: 0, width: 18, height: 18 },
    { number: "2", x: -60, y: 0, width: 18, height: 18 }];
  const spec: DesignSpec = { projectName: "SupplyFilter", board: { widthMm: 45, heightMm: 35 },
    components: [{ ...part("U1", "IC"), customPads: icPads,
      customPins: [{ number: "1", name: "VCC", x: 60, y: 0 }, { number: "2", name: "GND", x: -60, y: 0 }] },
      part("R1"), part("C1", "CAP")],
    nets: { VIN: ["R1.1"], VCC: ["U1.1", "R1.2", "C1.1"], GND: ["U1.2", "C1.2"] },
    sch: { place: [], wires: [] }, pcb: { autoPlace: true, place: [{ ref: "U1", xMil: 800, yMil: 700, locked: true }] } };
  const placed = autoPlacePcb(spec);
  const r = padPosition(placed, "R1", "2"), c = padPosition(placed, "C1", "1"), u = padPosition(placed, "U1", "1");
  assert.ok(Math.hypot(r.x - c.x, r.y - c.y) <= 90);
  assert.ok(Math.hypot(r.x - u.x, r.y - u.y) <= 150 && Math.hypot(c.x - u.x, c.y - u.y) <= 150);
});

function ringSpec(): DesignSpec {
  const components = [part("Q1", "TRANSISTOR")];
  const nets: Record<string, string[]> = { VCC: [], LED_K: ["Q1.1"] };
  for (let i = 1; i <= 8; i++) {
    components.push(part(`R${i}`), part(`LED${i}`, "LED"));
    nets.VCC!.push(`R${i}.1`);
    nets.LED_K!.push(`LED${i}.2`);
    nets[`A${i}`] = [`R${i}.2`, `LED${i}.1`];
  }
  return { projectName: "Ring", board: { widthMm: 65, heightMm: 65 }, components, nets,
    sch: { place: [], wires: [] }, pcb: { autoPlace: true, place: [] } };
}

test("八组主灯默认径向阵列，显式 row 保持行布局", () => {
  const spec = ringSpec();
  const placed = autoPlacePcb(spec);
  const leds = Array.from({ length: 8 }, (_, i) => placed.pcb!.place.find((p) => p.ref === `LED${i + 1}`)!);
  assert.ok(leds.every(Boolean));
  const cx = leds.reduce((sum, p) => sum + p.xMil, 0) / leds.length;
  const cy = leds.reduce((sum, p) => sum + p.yMil, 0) / leds.length;
  const radii = leds.map((p) => Math.hypot(p.xMil - cx, p.yMil - cy));
  assert.ok(Math.min(...radii) > 100);
  assert.ok(Math.max(...radii) - Math.min(...radii) < 3, JSON.stringify(radii));
  const angles = leds.map((p) => (Math.atan2(p.yMil - cy, p.xMil - cx) * 180 / Math.PI + 360) % 360).sort((a, b) => a - b);
  for (let i = 0; i < angles.length; i++) {
    const delta = (angles[(i + 1) % angles.length]! - angles[i]! + 360) % 360;
    assert.ok(Math.abs(delta - 45) < 1, `角间距 ${delta}`);
  }
  for (let i = 1; i <= 8; i++) {
    const a = padPosition(placed, `R${i}`, "2"), b = padPosition(placed, `LED${i}`, "1");
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) <= 90, `第 ${i} 组共享焊盘过远 ${JSON.stringify({ a, b, placements: placed.pcb?.place.filter((p) => p.ref === `R${i}` || p.ref === `LED${i}`) })}`);
  }
  const row = autoPlacePcb({ ...spec, pcb: { autoPlace: { emitterArrayStyle: "row" }, place: [] } });
  assert.notDeepEqual(row.pcb?.place, placed.pcb?.place);
  const rowLeds = row.pcb!.place.filter((p) => /^LED\d+$/.test(p.ref));
  assert.equal(rowLeds.length, 8);
  assert.ok(Math.max(...rowLeds.map((p) => p.yMil)) - Math.min(...rowLeds.map((p) => p.yMil)) <= 1,
    "显式行布局应共线");
});

test("四组主灯显式 ring 与非法配置校验", () => {
  const source = ringSpec();
  const components = source.components.filter((c) => c.ref === "Q1" || /^(?:R|LED)[1-4]$/.test(c.ref));
  const refs = new Set(components.map((c) => c.ref));
  const nets = Object.fromEntries(Object.entries(source.nets).map(([name, pins]) =>
    [name, pins.filter((p) => refs.has(p.split(".")[0]!))] as const).filter(([, pins]) => pins.length));
  const spec: DesignSpec = { ...source, components, nets, pcb: { autoPlace: { emitterArrayStyle: "ring" }, place: [] } };
  const placed = autoPlacePcb(spec).pcb!.place.filter((p) => /^LED\d+$/.test(p.ref));
  assert.equal(placed.length, 4);
  const cx = placed.reduce((sum, p) => sum + p.xMil, 0) / 4;
  const cy = placed.reduce((sum, p) => sum + p.yMil, 0) / 4;
  const radii = placed.map((p) => Math.hypot(p.xMil - cx, p.yMil - cy));
  assert.ok(Math.min(...radii) > 100 && Math.max(...radii) - Math.min(...radii) < 3);
  assert.throws(() => validateDesignSpec({ ...spec, pcb: { autoPlace: { emitterArrayStyle: "spiral" }, place: [] } }), /emitterArrayStyle/);
  for (const radius of [-1, 33]) {
    assert.throws(() => validateDesignSpec({ ...spec, board: { ...spec.board, cornerRadiusMm: radius } }), /cornerRadiusMm/);
  }
});

function ringBoard(spec: DesignSpec): Eprj3PcbGeometry {
  const placed = autoPlacePcb(spec);
  const components = placed.components.map((part) => {
    const p = placed.pcb!.place.find((entry) => entry.ref === part.ref)!;
    const angle = p.angle ?? 0;
    const origin = pcbPoint(p.xMil, p.yMil);
    const pads = part.customPads!.map((pad) => ({
      padId: `${part.ref}.${pad.number}`, number: pad.number, layerId: 1,
      local: pcbPoint(pad.x, pad.y), pcbAt: footprintPadToPcb(origin, pcbPoint(pad.x, pad.y), angle),
      width: asPcbMil(pad.width), height: asPcbMil(pad.height),
      netName: Object.entries(spec.nets).find(([, pins]) => pins.includes(`${part.ref}.${pad.number}`))?.[0]
    }));
    const boxes = pads.map((pad) => padBounds(pad.pcbAt, pad.width, pad.height, angle));
    return { recordId: part.ref, designator: part.ref, value: part.value, footprintName: part.footprint,
      footprintUuid: part.ref, layerId: 1, isBottomLayer: false, locked: false, origin, angle, pads,
      bbox: { minX: Math.min(...boxes.map((b) => b.minX)), minY: Math.min(...boxes.map((b) => b.minY)),
        maxX: Math.max(...boxes.map((b) => b.maxX)), maxY: Math.max(...boxes.map((b) => b.maxY)) } };
  });
  const size = asPcbMil(65 / 0.0254);
  return { pcbName: "Ring", relPath: "", warnings: [], components, tracks: [], vias: [], hasBottomLayerComponents: false,
    outline: { recordId: "outline", bbox: { minX: 0, minY: 0, maxX: size, maxY: size },
      widthMil: size, heightMil: size, polygon: [] } };
}

test("USB 供电焊盘向板内引出，孔槽随封装旋转且保留线宽下限", () => {
  const origin = pcbPoint(700, 1250);
  const pads = [-1, 1].flatMap((side) => [68.9, 94.49, 125.99].map((x, i) => {
    const local = pcbPoint(side * x, 90.05);
    return { padId: String(local.x), number: String(local.x), layerId: 1, local, pcbAt: footprintPadToPcb(origin, local, 0),
      width: asPcbMil(i ? 19.685 : 10.236), height: asPcbMil(45.276), netName: i === 1 ? "USB_5V" : undefined };
  }));
  const slots = [-1, 1].map((side) => {
    const center = pcbPoint(700 + side * 113.78, 1297.74);
    const r = 12.795;
    return { id: "socket:hole" + side + ":0", circle: { center, radiusMil: r },
      bbox: { minX: center.x - r, minY: center.y - r, maxX: center.x + r, maxY: center.y + r } };
  });
  const fixed = { id: "board:0", bbox: { minX: 20, minY: 20, maxX: 40, maxY: 40 } };
  const board: Eprj3PcbGeometry = {
    pcbName: "USB", relPath: "", warnings: [], hasBottomLayerComponents: false, tracks: [], vias: [], slots: [...slots, fixed],
    outline: { recordId: "outline", widthMil: asPcbMil(2165), heightMil: asPcbMil(1377.9528), polygon: [],
      bbox: { minX: 0, minY: 0, maxX: 2165, maxY: 1377.9528 } },
    components: [{ recordId: "socket", designator: "J1", value: "USB", footprintName: "USB", footprintUuid: "",
      origin, angle: 0, layerId: 1, isBottomLayer: false, locked: false, pads,
      bbox: { minX: 564, minY: 1130, maxX: 836, maxY: 1362.688 } }]
  };
  const rules = { clearanceMil: 8, netTrackWidthsMil: { USB_5V: { minMil: 12, defaultMil: 24 } } };
  assert.deepEqual(autoRoutePcbGeometry(board, rules).unroutedNets, ["USB_5V"]);
  assert.match(routeFailureFacts(board, ["USB_5V"], rules), /USB_5V 最小线宽 12 mil，默认 24 mil.*8 mil.*J1.*15.26 mil/);
  const moved = projectCopper(board, [{ op: "move_component", ref: "J1", xMil: 700, yMil: 1165, angle: 180 }]);
  assert.deepEqual(moved.slots?.[0]?.circle?.center, pcbPoint(813.78, 1117.26));
  assert.equal(moved.slots?.[2], fixed);
  assert.equal(board.slots?.[0]?.circle?.center.y, 1297.74);
  const route = autoRoutePcbGeometry(moved, rules);
  assert.ok(route.ok && route.tracks.length && route.tracks.every((t) => t.widthMil >= 12));
  const routed = projectCopper(moved, [...route.tracks.map((t) => ({ op: "add_track" as const, ...t })),
    ...route.vias.map((v) => ({ op: "add_via" as const, ...v }))]);
  assert.deepEqual(runLocalDrcGate({ projectName: "USB", projectDir: "", sheets: [], pcbs: [routed] },
    { checkRouted: true, minClearanceMil: 8 }).filter((f) => f.severity === "error"), []);
});

test("未布通的信号可由异网邻件让位，保护锁定件与显式邻近约束", () => {
  const body = { minX: 0, minY: 0, maxX: 600, maxY: 600 };
  const mk = (ref: string, x: number, y: number, w: number, h: number, netName: string) => {
    const origin = pcbPoint(x, y);
    return { recordId: ref, designator: ref, value: "part", footprintName: "custom", footprintUuid: "",
      layerId: 1, isBottomLayer: false, locked: false, angle: 0, origin, bbox: padBounds(origin, w, h, 0),
      pads: [{ padId: ref, number: "1", netName, pcbAt: origin, local: pcbPoint(0, 0), layerId: 1,
        width: asPcbMil(w), height: asPcbMil(h) }] };
  };
  const x = mk("X8", 300, 555, 20, 45, "DATA");
  const components = [{ ...x, pads: [...x.pads, ...[-32, 32].map((dx) => ({
    ...mk("guard", 300 + dx, 555, 20, 45, "").pads[0]!, netName: undefined, padId: String(dx), number: String(dx), local: pcbPoint(dx, 0)
  }))], bbox: { ...x.bbox, minX: 258, maxX: 342 } }, mk("U4", 300, 120, 35, 35, "DATA"),
    mk("R19", 300, 490, 65, 50, "CTRL")];
  const board: Eprj3PcbGeometry = { pcbName: "Sensor", relPath: "", warnings: [], components, tracks: [], vias: [],
    hasBottomLayerComponents: false, outline: { recordId: "board", bbox: body, widthMil: asPcbMil(600),
      heightMil: asPcbMil(600), polygon: [pcbPoint(0,0), pcbPoint(600,0), pcbPoint(600,600), pcbPoint(0,600)] } };
  const spec: DesignSpec = { projectName: "Sensor", board: { widthMm: 15.24, heightMm: 15.24 },
    components: components.map((c) => ({ ref: c.designator, value: "part", symbol: "PAD", footprint: "custom" })),
    nets: {}, sch: { place: [], wires: [] }, pcb: { autoPlace: { trialRoute: true }, place: components.map((c) =>
      ({ ref: c.designator, xMil: c.origin.x, yMil: c.origin.y, locked: c.designator !== "R19" })) } };
  const rules = { clearanceMil: 8, netTrackWidthsMil: { DATA: { minMil: 12, defaultMil: 12 } } };
  const failed = autoRoutePcbGeometry(board, rules).unroutedNets;
  assert.deepEqual(failed, ["DATA"]);
  const move = findPlacementRepair(board, spec, ["R19"], failed, rules);
  assert.equal(move?.ref, "R19");
  assert.ok(autoRoutePcbGeometry(projectCopper(board, [move!]), rules).ok);
  const constrained = { ...spec, pcb: { ...spec.pcb!, autoPlace: { trialRoute: true,
    proximity: [{ ref: "R19", nearRef: "X8", maxDistanceMil: 100 }] } } };
  assert.equal(findPlacementRepair(board, constrained, ["R19"], failed, rules), undefined);
  assert.equal(findPlacementRepair(board, spec, [], failed, rules), undefined);
});

test("环形预布线尊重跳过网络，保留其余信号", () => {
  const route = autoRoutePcbGeometry(ringBoard(ringSpec()), { skipNets: [" vcc ", "LED_K"] });
  assert.ok(route.ok && route.tracks.length > 0);
  assert.ok(![...route.tracks, ...route.vias].some(t => t.net === "VCC" || t.net === "LED_K"));
});

test("双环母线顶层连通且满足异网间距", () => {
  const board = ringBoard(ringSpec());
  const route = autoRoutePcbGeometry(board);
  assert.ok(route.ok, JSON.stringify(route.unroutedNets));
  const busVias = route.vias.filter((v) => v.net === "VCC" || v.net === "LED_K");
  assert.equal(busVias.length, 0, JSON.stringify(busVias));
  const buses = route.tracks.filter((t) => t.net === "VCC" || t.net === "LED_K");
  assert.ok(buses.length >= 16);
  assert.ok(buses.every((t) => t.layerId === 1));
  for (const net of ["VCC", "LED_K"]) {
    const slanted = buses.filter((t) => t.net === net && Math.abs(t.endX - t.startX) > 10 &&
      Math.abs(t.endY - t.startY) > 10 && Math.hypot(t.endX - t.startX, t.endY - t.startY) > 50);
    assert.ok(slanted.length >= 4, `${net} 应有多边形斜边`);
    const parent = new Map<string, string>();
    const root = (key: string): string => {
      const next = parent.get(key);
      if (!next) { parent.set(key, key); return key; }
      if (next === key) return key;
      const result = root(next);
      parent.set(key, result);
      return result;
    };
    let loop = false;
    for (const t of buses.filter((track) => track.net === net)) {
      const a = root(`${t.startX.toFixed(2)},${t.startY.toFixed(2)}`);
      const b = root(`${t.endX.toFixed(2)},${t.endY.toFixed(2)}`);
      if (a === b) loop = true;
      else parent.set(a, b);
    }
    assert.ok(loop, `${net} 应形成闭合母线`);
  }
  const projected = projectCopper(board, [
    ...route.tracks.map((t) => ({ op: "add_track" as const, ...t })),
    ...route.vias.map((v) => ({ op: "add_via" as const, ...v }))
  ]);
  const errors = runLocalDrcGate({ projectName: "Ring", projectDir: "", sheets: [], pcbs: [projected] },
    { checkRouted: true }).filter((f) => ["D001", "D002", "D003", "D004", "D011", "D012"].includes(f.code));
  assert.deepEqual(errors, []);
});

test("母线被异网铜阻挡时回退并保留原铜与净距", () => {
  const board = ringBoard(ringSpec());
  const pads = board.components.flatMap((c) => c.pads).filter((p) => p.netName === "VCC");
  const a = pads[0]!.pcbAt;
  const b = pads.slice(1).map((p) => p.pcbAt).sort((p, q) =>
    Math.hypot(p.x - a.x, p.y - a.y) - Math.hypot(q.x - a.x, q.y - a.y))[0]!;
  const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const start = pcbPoint(mx - dy / length * 20, my + dx / length * 20);
  const end = pcbPoint(mx + dy / length * 20, my - dx / length * 20);
  const blocked = { ...board, tracks: [{ recordId: "block", netName: "BLOCK", layerId: 1,
    width: asPcbMil(10), start, end, locked: true }] };
  const route = autoRoutePcbGeometry(blocked);
  for (const t of route.tracks.filter((track) => track.layerId === 1)) {
    assert.ok(segmentToSegmentDist(t.startX, t.startY, t.endX, t.endY, start.x, start.y, end.x, end.y) >=
      (t.widthMil + 10) / 2 + 6 - 0.05, `${t.net} 压到阻挡铜线`);
  }
  assert.equal(blocked.tracks.length, 1);
  if (route.ok) {
    const projected = projectCopper(blocked, [
      ...route.tracks.map((t) => ({ op: "add_track" as const, ...t })),
      ...route.vias.map((v) => ({ op: "add_via" as const, ...v }))
    ]);
    assert.deepEqual(runLocalDrcGate({ projectName: "Ring", projectDir: "", sheets: [], pcbs: [projected] },
      { checkRouted: true }).filter((f) => ["D002", "D011"].includes(f.code)), []);
  }
});

test("真实 0603 焊盘旋转不改变同封装净距，实际重叠仍报 D004", () => {
  const board = ringBoard(ringSpec());
  const base = board.components[0]!;
  const origin = pcbPoint(1000, 1000);
  for (const spacing of [59.32, 20]) {
    for (const angle of [0, 45, 90, 135]) {
      const pads = [-spacing / 2, spacing / 2].map((x, i) => ({
        padId: `p${i}`, number: `${i + 1}`, layerId: 1, local: pcbPoint(x, 0),
        pcbAt: footprintPadToPcb(origin, pcbPoint(x, 0), angle),
        width: asPcbMil(31.751), height: asPcbMil(34.016), netName: `N${i}`
      }));
      const pcb = { ...board, components: [{ ...base, origin, angle, pads }] };
      const findings = runLocalDrcGate({ projectName: "0603", projectDir: "", sheets: [], pcbs: [pcb] })
        .filter((f) => f.code === "D004");
      assert.equal(findings.length > 0, spacing === 20, `间距 ${spacing}，旋转 ${angle}`);
    }
  }
});

test("短距离同层正对 CC 优先布线，电源绕行保留 CC 零过孔", () => {
  const board = ringBoard(ringSpec());
  const base = board.components[0]!;
  const components = [["J1", "CC1", 400, 500], ["R1", "CC1", 500, 500],
    ["J2", "VBUS", 450, 400], ["U1", "VBUS", 450, 600]] as const;
  const pcb = { ...board, components: components.map(([ref, net, x, y]) => {
    const origin = pcbPoint(x, y);
    return { ...base, recordId: ref, designator: ref, origin, angle: 0,
      bbox: { minX: x - 10, minY: y - 10, maxX: ref === "R1" ? 580 : x + 10, maxY: y + 10 },
      pads: [{ padId: ref, number: "1", layerId: 1, local: pcbPoint(0, 0), pcbAt: origin,
        width: asPcbMil(20), height: asPcbMil(20), netName: net },
        ...(ref === "R1" ? [{ padId: "R1.2", number: "2", layerId: 1, local: pcbPoint(70, 0),
          pcbAt: pcbPoint(570, 500), width: asPcbMil(20), height: asPcbMil(20), netName: "GND" }] : [])] };
  }) };
  const route = autoRoutePcbGeometry(pcb);
  assert.ok(route.ok, JSON.stringify(route.unroutedNets));
  assert.equal(route.vias.filter((v) => v.net === "CC1").length, 0);
  const cc = route.tracks.filter((t) => t.net === "CC1");
  assert.ok(cc.length && cc.every((t) => t.layerId === 1));
  assert.ok(cc.reduce((n, t) => n + Math.hypot(t.endX - t.startX, t.endY - t.startY), 0) <= 130,
    JSON.stringify(cc));
  const projected = projectCopper(pcb, [...route.tracks.map((t) => ({ op: "add_track" as const, ...t })),
    ...route.vias.map((v) => ({ op: "add_via" as const, ...v }))]);
  assert.deepEqual(runLocalDrcGate({ projectName: "CC", projectDir: "", sheets: [], pcbs: [projected] },
    { checkRouted: true }).filter((f) => ["D002", "D011"].includes(f.code)), []);
});
