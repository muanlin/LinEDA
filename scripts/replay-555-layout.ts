/** 只读重放 835b。机械口面取自封装前缘丝印，仅用于比较布局，须复核机械图。 */
import assert from "node:assert/strict";
import { loadEprj3Project } from "../src/eda/eprj3/project-loader.ts";
import { readDesignSnapshot } from "../src/eda/eprj3/project-metadata.ts";
import { extractProjectGeometry } from "../src/eda/eprj3/geometry.ts";
import { runPrewriteConnectivityGate } from "../src/eda/design/connectivity-gate.ts";
import { materializeDesignSpec, checkMaterializedDesign } from "../src/eda/design/project-builder.ts";
import { autoRoutePcbGeometry } from "../src/eda/design/auto-route.ts";
import { prepareRouteTracks, projectCopper, trackSlotConflict, viaSlotConflict } from "../src/eda/design/route-readback.ts";
import { runLocalDrcGate } from "../src/eda/verify/local-drc.ts";
import type { DesignSpec, Eprj3PlanReport, Eprj3PcbGeometry } from "../src/eda/contracts/eda.ts";

const root = process.cwd();
const project = await loadEprj3Project(root, "output/555_Breathing_Light_4");
const original = await readDesignSnapshot(root, project);
assert.ok(original?.pcb?.edgeAccess && original.sch.autoPlaceGroups);
const baseline = extractProjectGeometry(project).pcbs[0]!;
assert.deepEqual([baseline.components.length, baseline.tracks.length, baseline.vias.length], [25, 0, 0]);
assert.deepEqual(runPrewriteConnectivityGate(original, true).errors.filter((e) => e.code === "PRE009")
  .map((e) => e.ref).sort(), ["J1", "J2"]);

const input = {
  ...original, sch: { ...original.sch, place: [], wires: [], flags: [], groups: [] },
  pcb: { ...original.pcb,
    place: original.pcb.place.filter((p) => p.locked).map((p) => ({
      ...p, angle: 180, yMil: p.ref === "J1" ? 1158 : 1143
    })),
    edgeAccess: original.pcb.edgeAccess.map((a) => ({
      ...a, outwardAngle: 270, mouthYMil: a.ref === "J1" ? -200.555 : -211.3
    }))
  }
};
const trials: NonNullable<Eprj3PlanReport["placementTrials"]>[number][] = [];
const design = materializeDesignSpec(input, trials);
const report = checkMaterializedDesign(input, design, trials);
assert.deepEqual(report.errors, []);
assert.deepEqual(design.nets, original.nets);
assert.ok(design.sch.autoPlaceGroups?.[0]?.includes("R2") && design.sch.autoPlaceGroups[0].includes("R3"));
const rules = design.pcb?.autoPlace;
assert.ok(design.pcb && typeof rules === "object" && rules.trackRules && rules.routeClearanceMil);

// 仅在内存中变换实际 COMPONENT，复用原工程的内嵌焊盘、孔槽与网络。
const pcb = project.pcbs[0]!;
const positions = new Map(design.pcb.place.map((p) => [p.ref, p]));
const refs = new Map(baseline.components.map((c) => [c.recordId, c.designator]));
const activeList = pcb.mainDoc.activeList.map((r) => {
  if (r.type !== "COMPONENT") return r;
  const place = positions.get(refs.get(r.id)!);
  assert.ok(place);
  return { ...r, body: { ...r.body, x: place.xMil, y: place.yMil, angle: place.angle ?? 0 } };
});
const mainDoc = { ...pcb.mainDoc, activeList, activeRecords: new Map(activeList.map((r) => [r.id, r])) };
const geometry = extractProjectGeometry({ ...project, pcbs: [{ ...pcb, mainDoc }] });
const board = geometry.pcbs[0]!;
const plan = autoRoutePcbGeometry(board, {
  clearanceMil: rules.routeClearanceMil,
  netTrackWidthsMil: Object.fromEntries(rules.trackRules.flatMap((r) =>
    r.nets.map((net) => [net, { minMil: r.minMil, defaultMil: r.defaultMil }])))
});
assert.deepEqual(plan.unroutedNets, []);
assert.ok(plan.ok);
const tracks = prepareRouteTracks(board, plan.tracks, plan.vias);
assert.ok(tracks.every((t) => !trackSlotConflict(t, board.slots)));
assert.ok(plan.vias.every((v) => !viaSlotConflict(v, board.slots)));
const projected = projectCopper(board, [
  ...plan.vias.map((v) => ({ op: "add_via" as const, ...v })),
  ...tracks.map((t) => ({ op: "add_track" as const, ...t }))
]);
const findings = runLocalDrcGate({ ...geometry, pcbs: [projected] },
  { checkRouted: true, minClearanceMil: rules.routeClearanceMil }, project);
assert.deepEqual(findings.filter((f) => f.severity === "error"), []);

function lengths(spec: DesignSpec) {
  const lengths = spec.sch.wires.map(({ points }) => points.slice(1).reduce((sum, [x, y], i) =>
    sum + Math.hypot(x - points[i]![0], y - points[i]![1]), 0));
  return [Math.max(...lengths), lengths.reduce((a, b) => a + b, 0)];
}
function distances(pcb: Eprj3PcbGeometry) {
  const component = (ref: string) => pcb.components.find((c) => c.designator === ref)!;
  const pad = (ref: string, pin: string) => component(ref).pads.find((p) => p.number === pin)!.pcbAt;
  const dist = (a: typeof pcb.components[number]["origin"], b: typeof a) => Math.hypot(a.x - b.x, a.y - b.y);
  const groups = design.sch.autoPlaceGroups!.map((refs) => {
    const centers = refs.map((ref) => component(ref).origin);
    const pairs = centers.flatMap((p, i) => centers.slice(i + 1).map((q) => dist(p, q)));
    return pairs.reduce((a, b) => a + b, 0) / pairs.length;
  });
  return [dist(pad("C4", "1"), pad("U2", "14")), dist(pad("C5", "1"), pad("U1", "4")), ...groups].map(Math.round);
}
const before = distances(baseline), after = distances(board);
assert.ok(after.every((v, i) => v < before[i]!));
assert.ok(lengths(design)[0]! <= 240);
console.log("原理图最长路径与总长（10 mil）", lengths(original), lengths(design));
console.log("PCB 去耦焊盘及各组平均中心距离（mil）", before, after);
console.log("离线试布", plan.routedNets.length, "网", tracks.length, "段", plan.vias.length, "过孔", report.warnings.map((w) => w.code));
