/** 只读重放 443b 的原始失败样本。以下投影仅验证 PCB 写入几何，不作为可交付电路。 */
import assert from "node:assert/strict";
import type { Eprj3PcbGeometry } from "../src/eda/contracts/eda.ts";
import { autoRoutePcbGeometry, type AutoRoutePcbResult } from "../src/eda/design/auto-route.ts";
import { runPrewriteConnectivityGate } from "../src/eda/design/connectivity-gate.ts";
import { isRouteTrackCovered, prepareRouteTracks, projectCopper, recoverRouteGaps } from "../src/eda/design/route-readback.ts";
import { extractProjectGeometry } from "../src/eda/eprj3/geometry.ts";
import { loadEprj3Project } from "../src/eda/eprj3/project-loader.ts";
import { readDesignSnapshot } from "../src/eda/eprj3/project-metadata.ts";
import { checkPcbCopperConnectivity, runLocalDrcGate } from "../src/eda/verify/local-drc.ts";

const root = process.cwd();
const project = await loadEprj3Project(root, "output/555_Breathing_Light_3");
const spec = await readDesignSnapshot(root, project);
const rules = spec?.pcb?.autoPlace;
assert.ok(spec && typeof rules === "object" && rules.trackRules && rules.routeClearanceMil, "缺少 443b 原始设计快照");
const issues = runPrewriteConnectivityGate(spec, true).errors;
assert.deepEqual(issues.filter((e) => e.code === "PRE022").map((e) => e.net).sort(),
  ["BAT-", "CHG_LED_ANODE", "CHG_LED_CATH", "LED_VCC"]);
console.log("原网表被预检拦截", issues.map((e) => [e.code, e.net, e.ref, e.pin]));

const geometry = extractProjectGeometry(project);
const disk = geometry.pcbs[0]!;
const empty = { ...disk, tracks: [], vias: [] };
const options = {
  clearanceMil: rules.routeClearanceMil,
  netTrackWidthsMil: Object.fromEntries(rules.trackRules.flatMap((r) =>
    r.nets.map((net) => [net, { minMil: r.minMil, defaultMil: r.defaultMil }])))
};
const plan = autoRoutePcbGeometry(empty, options);
assert.ok(plan.ok);
assert.deepEqual([plan.tracks.length, plan.vias.length], [228, 33]);
const records = project.pcbs[0]!.mainDoc.activeRecords;
// 原日志首批为 LINE 2384–2590、VIA 2591–2623，增量 LINE 从 2625 开始。
const first = { ...disk, tracks: disk.tracks.filter((t) => records.get(t.recordId)!.ticket <= 2590) };
assert.deepEqual([first.tracks.length, disk.tracks.length, disk.vias.length], [207, 221, 33]);
const missing = plan.tracks.filter((t) => !isRouteTrackCovered(t, first.tracks));
const tracks = prepareRouteTracks(empty, plan.tracks, plan.vias);
const split = plan.tracks.filter((t) => !tracks.some((s) => s.layerId === t.layerId && s.net === t.net &&
  s.startX === t.startX && s.startY === t.startY && s.endX === t.endX && s.endY === t.endY));
assert.equal(missing.length, 21);
assert.deepEqual(split, missing);
assert.deepEqual(prepareRouteTracks(empty, tracks, plan.vias), tracks);

function verify(board: Eprj3PcbGeometry, delta: AutoRoutePcbResult) {
  assert.ok(delta.ok);
  const projected = projectCopper(board, [
    ...delta.vias.map((v) => ({ op: "add_via" as const, ...v })),
    ...delta.tracks.map((t) => ({ op: "add_track" as const, ...t }))
  ]);
  const findings = runLocalDrcGate({ ...geometry, pcbs: [projected] },
    { checkRouted: true, minClearanceMil: options.clearanceMil }, project);
  assert.deepEqual(findings.filter((f) => f.severity === "error"), []);
  return projected;
}
const projected = verify(empty, { ...plan, tracks });
assert.ok(plan.tracks.every((t) => isRouteTrackCovered(t, projected.tracks)));
verify(first, recoverRouteGaps(first, { ...plan, tracks }));
console.log("首批原计划", plan.tracks.length, "未覆盖且需拆分", split.length, "拆分后", tracks.length, "过孔", plan.vias.length);

const repair = recoverRouteGaps(first, plan);
verify(first, repair);
const unmatched = repair.tracks.filter((t) => !isRouteTrackCovered(t, disk.tracks));
assert.deepEqual(unmatched.map((t) => [t.net, t.layerId, t.startX, t.startY, t.endX, t.endY, t.widthMil]), [
  ["GND", 2, 360, 240, 430, 240, 16], ["GND", 2, 430, 240, 710, 240, 16]
]);
assert.deepEqual(checkPcbCopperConnectivity(disk).map((f) => f.objects?.[0]), ["GND"]);
const delta = recoverRouteGaps(disk, plan);
assert.deepEqual(delta.tracks, unmatched);
verify(disk, delta);
console.log("原文件仍断网。仅在内存中补齐两段后，本地 PCB 连通性及 DRC 无错误。未调用客户端。");
