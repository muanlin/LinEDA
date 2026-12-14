/** 只读重放会话 8df2 的落盘差异。无需 CLI，不创建或修改工程。 */
import assert from "node:assert/strict";
import { loadEprj3Project } from "../src/eda/eprj3/project-loader.ts";
import { extractProjectGeometry } from "../src/eda/eprj3/geometry.ts";
import { autoRoutePcbGeometry, type AutoRoutePcbResult } from "../src/eda/design/auto-route.ts";
import { projectCopper, recoverRouteGaps } from "../src/eda/design/route-readback.ts";
import { runLocalDrcGate } from "../src/eda/verify/local-drc.ts";
import type { Eprj3PcbGeometry } from "../src/eda/contracts/eda.ts";

const project = await loadEprj3Project(process.cwd(), "output/BreathingLight_555");
const geometry = extractProjectGeometry(project);
const board = geometry.pcbs[0]!;
assert.deepEqual([board.tracks.length, board.vias.length], [350, 52], "工程已变化，请使用原会话样本");
const records = project.pcbs[0]!.mainDoc.activeRecords;
// 2349..2684 是首批 LINE/VIA，第二批从 2686 开始。只在内存中拆分。
const first = {
  ...board,
  tracks: board.tracks.filter((t) => records.get(t.recordId)!.ticket <= 2684),
  vias: board.vias.filter((v) => records.get(v.recordId)!.ticket <= 2684)
};
assert.deepEqual([first.tracks.length, first.vias.length], [289, 47]);
const empty = { ...board, tracks: [], vias: [] };
const plan = autoRoutePcbGeometry(empty, {
  clearanceMil: 8,
  netTrackWidthsMil: Object.fromEntries(["VBUS", "BAT", "VSYS", "VLOAD"].map((net) =>
    [net, { minMil: 8, defaultMil: 24 }]))
});
function inspect(name: string, base: Eprj3PcbGeometry, route: AutoRoutePcbResult) {
  assert.ok(route.ok, route.unroutedNets.join(", "));
  const pcb = projectCopper(base, [
    ...route.tracks.map((t) => ({ op: "add_track" as const, ...t })),
    ...route.vias.map((v) => ({ op: "add_via" as const, ...v }))
  ]);
  const findings = runLocalDrcGate({ ...geometry, pcbs: [pcb] }, { checkRouted: true, minClearanceMil: 8 });
  const errors = findings.filter((f) => f.severity === "error");
  console.log(name, { addedTracks: route.tracks.length, addedVias: route.vias.length,
    errors: errors.length, warnings: findings.length - errors.length });
  assert.deepEqual(errors.map((f) => f.message), []);
}
inspect("重新规划", empty, plan);
inspect("首批缺口恢复", first, recoverRouteGaps(first, plan));
// 反事实对照：原第二批在两个端点旁叠加了锐角线。仅从内存投影排除这两个新增对象。
const redundant = new Set(["d46dac31b50e2a84", "421457f3a3892327"]);
for (const id of redundant) assert.ok(records.get(id)!.ticket >= 2686);
const candidate = { ...board, tracks: board.tracks.filter((t) => !redundant.has(t.recordId)) };
inspect("末次落盘修复候选", candidate, recoverRouteGaps(candidate, plan));
