import assert from "node:assert/strict";
import { test } from "node:test";
import type { DesignSpec } from "../../src/eda/contracts/eda.ts";
import { autoPlacePcb } from "../../src/eda/design/auto-place.ts";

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
