/** 只读复现 7f20。以落盘位置为基线，快照中的 J2 坐标早于手动移动。 */
import assert from "node:assert/strict";
import { planPcbDesignators } from "../src/eda/cli/instantiator.ts";
import { autoRoutePcbGeometry } from "../src/eda/design/auto-route.ts";
import { connectorMouth, reversedMouth } from "../src/eda/design/auto-place.ts";
import { materializeDesignSpec, checkMaterializedDesign } from "../src/eda/design/project-builder.ts";
import { prepareRouteTracks, projectCopper, trackSlotConflict, viaSlotConflict } from "../src/eda/design/route-readback.ts";
import { extractProjectGeometry } from "../src/eda/eprj3/geometry.ts";
import { appendRecordsToDocument, parseV3LogText } from "../src/eda/eprj3/log-codec.ts";
import { loadEprj3Project } from "../src/eda/eprj3/project-loader.ts";
import { readDesignSnapshot } from "../src/eda/eprj3/project-metadata.ts";
import { runLocalDrcGate } from "../src/eda/verify/local-drc.ts";
import type { Eprj3PcbGeometry } from "../src/eda/contracts/eda.ts";

const root = process.cwd();
const project = await loadEprj3Project(root, "output/555_breathing_light_5");
const original = await readDesignSnapshot(root, project);
assert.ok(original?.pcb);
const before = extractProjectGeometry(project).pcbs[0]!;
const mouth = connectorMouth(original.components.find((c) => c.ref === "J2")!);
assert.equal(mouth, 90);
function inward(board: Eprj3PcbGeometry) {
  const j = board.components.find((c) => c.designator === "J2")!;
  return reversedMouth(mouth!, j.angle, j.origin.x, j.origin.y, board.outline!.bbox);
}
assert.ok(inward(before));
const input = { ...original, sch: { ...original.sch, place: [], groups: [], flags: [], wires: [] },
  pcb: { ...original.pcb, place: original.pcb.place.filter((p) => p.locked) } };
const trials: NonNullable<Parameters<typeof materializeDesignSpec>[1]> = [];
const design = materializeDesignSpec(input, trials);
assert.deepEqual(checkMaterializedDesign(input, design, trials).errors, []);
assert.deepEqual(design.nets, original.nets);
assert.ok(design.sch.flags?.every((f) => f.net !== "VBUS_LED" || f.kind === "port"));

const pcb = project.pcbs[0]!;
const refs = new Map(before.components.map((c) => [c.recordId, c.designator]));
const activeList = pcb.mainDoc.activeList.map((record) => {
  if (record.type !== "COMPONENT") return record;
  const p = design.pcb!.place.find((p) => p.ref === refs.get(record.id))!;
  return { ...record, body: { ...record.body, x: p.xMil, y: p.yMil, angle: p.angle ?? 0 } };
});
const mainDoc = { ...pcb.mainDoc, activeList, activeRecords: new Map(activeList.map((r) => [r.id, r])) };
const model = { ...project, pcbs: [{ ...pcb, mainDoc }] };
const geometry = extractProjectGeometry(model);
// 只复用器件与机械孔槽。原有铜皮和布线属于旧布局。
const board = { ...geometry.pcbs[0]!, tracks: [], vias: [], hasPours: false };
assert.ok(!inward(board));
const labels = planPcbDesignators(model, design);
assert.equal(labels.length, board.components.length);
const index = pcb.logFile.documents.indexOf(pcb.mainDoc);
const doc = parseV3LogText(appendRecordsToDocument(pcb.logFile, index, labels)).documents[index]!;
assert.ok(labels.every((a) => doc.activeRecords.get(a.id)?.body["angle"] === 0));

const cfg = design.pcb!.autoPlace;
assert.ok(typeof cfg === "object" && cfg.trackRules && cfg.routeClearanceMil);
const plan = autoRoutePcbGeometry(board, { clearanceMil: cfg.routeClearanceMil,
  netTrackWidthsMil: Object.fromEntries(cfg.trackRules.flatMap((r) =>
    r.nets.map((n) => [n, { minMil: r.minMil, defaultMil: r.defaultMil }]))) });
assert.ok(plan.ok);
const tracks = prepareRouteTracks(board, plan.tracks, plan.vias);
assert.ok(tracks.every((t) => !trackSlotConflict(t, board.slots)));
assert.ok(plan.vias.every((v) => !viaSlotConflict(v, board.slots)));
const after = projectCopper(board, [
  ...plan.vias.map((v) => ({ op: "add_via" as const, ...v })),
  ...tracks.map((t) => ({ op: "add_track" as const, ...t }))
]);
const drc = runLocalDrcGate({ ...geometry, pcbs: [after] }, { checkRouted: true, minClearanceMil: cfg.routeClearanceMil }, project);
assert.deepEqual(drc.filter((f) => f.severity === "error"), []);

function metrics(pcb: Eprj3PcbGeometry) {
  const led = pcb.components.find((c) => c.designator === "D2")!.bbox!;
  const distance = Math.min(...pcb.components.filter((c) => !["Q2", "R7", "D2"].includes(c.designator)).map((c) => {
    const box = c.bbox!;
    return Math.hypot(Math.max(0, led.minX - box.maxX, box.minX - led.maxX),
      Math.max(0, led.minY - box.maxY, box.minY - led.maxY));
  }));
  const ends = pcb.tracks.flatMap((t) => [t.start, t.end].map((p) => ({
    key: [t.netName, t.layerId, p.x, p.y].join(), dx: t.end.x - t.start.x, dy: t.end.y - t.start.y
  })));
  const corners = [...Map.groupBy(ends, (end) => end.key).values()].filter((pair) =>
    pair.length === 2 && Math.abs(pair[0]!.dx * pair[1]!.dx + pair[0]!.dy * pair[1]!.dy) < 1e-5).length;
  return { ledGapMil: Math.round(distance), corners, vias: pcb.vias.length, tracks: pcb.tracks.length };
}
const old = metrics(before), next = metrics(after);
assert.ok(next.ledGapMil > old.ledGapMil && next.corners < old.corners && next.vias < old.vias);
console.log("7f20 离线试布", plan.routedNets.length, "网，水平位号", labels.length, old, next);
