/** 只读重放 835b 写入前 VBUS 失败。使用实际 PCB 与原规则，不调用客户端。 */
import assert from "node:assert/strict";
import { autoRoutePcbGeometry } from "../src/eda/design/auto-route.ts";
import {
  isRouteTrackCovered, prepareRouteTracks, projectCopper, SLOT_CLEARANCE_MIL, trackSlotConflict, viaSlotConflict
} from "../src/eda/design/route-readback.ts";
import { extractProjectGeometry } from "../src/eda/eprj3/geometry.ts";
import { loadEprj3Project } from "../src/eda/eprj3/project-loader.ts";
import { readDesignSnapshot } from "../src/eda/eprj3/project-metadata.ts";
import { segmentToSegmentDist, segmentToSlotDist } from "../src/eda/shared/pcb-geometry.ts";
import { runLocalDrcGate } from "../src/eda/verify/local-drc.ts";

const root = process.cwd();
const project = await loadEprj3Project(root, "output/555_Breathing_Light_4");
const rules = (await readDesignSnapshot(root, project))?.pcb?.autoPlace;
assert.ok(typeof rules === "object" && rules.trackRules && rules.routeClearanceMil, "缺少 835b 原始设计快照");
const geometry = extractProjectGeometry(project);
const board = geometry.pcbs[0]!;
assert.deepEqual([board.components.length, board.tracks.length, board.vias.length], [25, 0, 0]);
const slots = board.slots ?? [];
assert.deepEqual(slots.map((s) => s.circle?.radiusMil), [11.811, 11.811]);
const options = {
  clearanceMil: rules.routeClearanceMil,
  netTrackWidthsMil: Object.fromEntries(rules.trackRules.flatMap((r) =>
    r.nets.map((net) => [net, { minMil: r.minMil, defaultMil: r.defaultMil }])))
};
assert.equal(options.clearanceMil, 6.5);
const boxes = slots.map(({ id, bbox }) => ({ id, bbox }));
const control = autoRoutePcbGeometry({ ...board, slots: boxes }, options);
assert.deepEqual(control.unroutedNets, ["VBUS"]);
console.log("仅保留孔外接框时未连", control.unroutedNets);

const plan = autoRoutePcbGeometry(board, options);
assert.ok(plan.ok);
assert.deepEqual(plan.unroutedNets, []);
const tracks = prepareRouteTracks(board, plan.tracks, plan.vias);
assert.deepEqual(prepareRouteTracks(board, tracks, plan.vias), tracks);
for (const t of tracks) {
  const rule = options.netTrackWidthsMil[t.net];
  assert.ok(rule && t.widthMil >= rule.minMil, t.net);
  assert.ok(!trackSlotConflict(t, slots));
}
assert.ok(plan.vias.every((v) => !viaSlotConflict(v, slots)));
const projected = projectCopper(board, [
  ...plan.vias.map((v) => ({ op: "add_via" as const, ...v })),
  ...tracks.map((t) => ({ op: "add_track" as const, ...t }))
]);
assert.ok(plan.tracks.every((t) => isRouteTrackCovered(t, projected.tracks)));
const findings = runLocalDrcGate({ ...geometry, pcbs: [projected] },
  { checkRouted: true, minClearanceMil: options.clearanceMil }, project);
assert.deepEqual(findings.filter((f) => f.severity === "error"), []);
const vbus = tracks.filter((t) => t.net === "VBUS");
const cc2 = tracks.filter((t) => t.net === "CC2");
const gap = Math.min(...vbus.flatMap((t) => cc2.filter((c) => c.layerId === t.layerId).map((c) =>
  segmentToSegmentDist(t.startX, t.startY, t.endX, t.endY, c.startX, c.startY, c.endX, c.endY)
    - (t.widthMil + c.widthMil) / 2)));
const holeGap = Math.min(...tracks.flatMap((t) => slots.map((s) =>
  segmentToSlotDist(t.startX, t.startY, t.endX, t.endY, s) - t.widthMil / 2)));
assert.ok(Number.isFinite(gap) && gap >= options.clearanceMil);
assert.ok(Number.isFinite(holeGap) && holeGap >= SLOT_CLEARANCE_MIL);
const repeat = autoRoutePcbGeometry(projected, options);
assert.deepEqual([repeat.ok, repeat.tracks.length, repeat.vias.length], [true, 0, 0]);
console.log("网络", plan.routedNets.length, "计划段", plan.tracks.length, "拆分后", tracks.length, "过孔", plan.vias.length);
console.log("最小铜边间距（mil）VBUS 与 CC2", gap.toFixed(3), "走线与机械孔", holeGap.toFixed(3));
console.log("内存投影连通且本地 PCB DRC 无错误。未写入工程，未验证客户端落盘。");
