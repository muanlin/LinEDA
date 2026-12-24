import assert from "node:assert/strict";
import { test } from "node:test";
import type { DesignSpec } from "../../src/eda/contracts/eda.ts";
import { autoPlacePcb } from "../../src/eda/design/auto-place.ts";
import { planDesignSpec } from "../../src/eda/design/project-builder.ts";
import { autoWireSchematic } from "../../src/eda/design/auto-wire.ts";

test("多页工程的同页 SLOW_TIMING 标签不占跨页菱形，密脚左侧保留出线", () => {
  const spec: DesignSpec = {
    projectName: "Timing", sheets: ["P1", "P3"], board: { widthMm: 40, heightMm: 30, layers: 2 },
    components: ["U2", "U3"].map(ref => ({ ref, value: "555", symbol: "IC", footprint: "SOIC8",
      customPins: [10, 0, -10].map((y, i) => ({ number: String(i + 1), name: "P" + i,
        x: -50, y, rotation: 180, length: 10 })) })),
    nets: { SLOW_TIMING: ["U2.2", "U3.2"] },
    sch: { autoWire: true, autoPlaceGroups: [["U2"], ["U3"]], wires: [],
      place: [{ ref: "U2", sheet: "P3", x: 200, y: 680 }, { ref: "U3", sheet: "P3", x: 600, y: 680 }] }
  };
  const result = autoWireSchematic(spec);
  assert.equal(result.sch.flags?.filter(f => f.net === "SLOW_TIMING").length, 2);
  assert.ok(result.sch.wires.some(w => w.points.some(([x, y]) => x === 150 && y === 680)));
});

test("紧约束按真实外框精修，锁定点和用户间距保持不变，缺少落点不派生距离误报", () => {
  const anchor = { ref: "X1", xMil: 200, yMil: 250, locked: true };
  const proximity = ["X2", "X3"].map(ref => ({ ref, nearRef: "X1", maxDistanceMil: 40, pin: "1", nearPin: "1" }));
  const spec: DesignSpec = {
    projectName: "Sensor", board: { widthMm: 24, heightMm: 20, layers: 2 },
    components: ["X1", "X2", "X3"].map(ref => ({ ref, value: "PAD", symbol: "PAD", footprint: "LAND",
      customPins: [{ number: "1", name: "A", x: 0, y: 0 }],
      customPads: [{ number: "1", x: 0, y: 0, width: 24, height: 24 }] })),
    nets: { SIG: ["X1.1", "X2.1", "X3.1"] }, sch: { place: [], wires: [] },
    pcb: { place: [anchor], autoPlace: { proximity } }
  };
  const placed = autoPlacePcb(spec).pcb!.place;
  assert.deepEqual(placed[0], anchor);
  assert.equal(placed.length, 3);
  for (const p of placed.slice(1)) {
    const d = Math.hypot(p.xMil - anchor.xMil, p.yMil - anchor.yMil);
    assert.ok(d >= 34 && d <= 40);
  }
  const strict = planDesignSpec({ ...spec, pcb: { place: [anchor], autoPlace: { proximity, clearanceMil: 20 } } });
  assert.ok(strict.errors.some(e => e.code === "PRE009"));
  const small = planDesignSpec({ ...spec, board: { widthMm: 1, heightMm: 1 }, pcb: { place: [], autoPlace: { proximity } } });
  assert.ok(small.errors.some(e => e.code === "PRE018" && e.fixHint?.includes("patch.board")));
  assert.ok(!small.errors.some(e => e.code === "PRE009"));
  assert.ok(small.errors.some(e => e.code === "PRE002"), "保留独立的原理图错误");
});

test("互联功能组在疏板上靠近，孤立功能组保留空间", () => {
  const pins = [
    { number: "1", name: "A", x: -40, y: 0 },
    { number: "2", name: "B", x: 40, y: 0 }
  ];
  const spec: DesignSpec = {
    projectName: "Topology",
    board: { widthMm: 80, heightMm: 45, layers: 2 },
    components: [1, 2, 3].map((i) => ({
      ref: `U${i}`, value: "IC", symbol: "IC", footprint: "SOIC8", customPins: pins
    })),
    nets: {},
    sch: { place: [], wires: [], autoPlaceGroups: [["U1"], ["U2"], ["U3"]] },
    pcb: { autoPlace: true, place: [] }
  };
  const distance = (input: DesignSpec, a: string, b: string): number => {
    const places = new Map(autoPlacePcb(input).pcb!.place.map((p) => [p.ref, p]));
    const first = places.get(a)!, second = places.get(b)!;
    return Math.hypot(first.xMil - second.xMil, first.yMil - second.yMil);
  };
  const linked = { ...spec, nets: { LINK: ["U1.1", "U3.1"] } };
  assert.ok(distance(linked, "U1", "U3") < distance(spec, "U1", "U3") / 2);
  assert.ok(distance(linked, "U1", "U3") < distance(linked, "U1", "U2") + 150);
});
