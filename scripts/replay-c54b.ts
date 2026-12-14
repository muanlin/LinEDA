/** 只读重放 c54b。对照组仅验证几何可布性，绝不向工程写入替代器件。 */
import assert from "node:assert/strict";
import { loadEprj3Project } from "../src/eda/eprj3/project-loader.ts";
import { extractProjectGeometry } from "../src/eda/eprj3/geometry.ts";
import { pcbPoint } from "../src/eda/eprj3/units.ts";
import { autoRoutePcbGeometry } from "../src/eda/design/auto-route.ts";
import { isRouteTrackCovered, projectCopper } from "../src/eda/design/route-readback.ts";
import { runLocalDrcGate } from "../src/eda/verify/local-drc.ts";
import type { BoundingBox2D } from "../src/eda/contracts/eda.ts";

const read = async (name: string) => extractProjectGeometry(await loadEprj3Project(process.cwd(), "output/" + name));
const geometry = await read("Battery_Breathing_Light");
const disk = geometry.pcbs[0]!;
const empty = { ...disk, tracks: [], vias: [] };
const options = { clearanceMil: 8, netTrackWidthsMil: Object.fromEntries(
  ["VBUS", "BAT", "VOUT", "GND"].map((net) => [net, { minMil: 8, defaultMil: 24 }])
) };
const original = autoRoutePcbGeometry(empty, options);
const unmatched = original.tracks.filter((t) => !isRouteTrackCovered(t, disk.tracks));
console.log("原版", original.tracks.length, disk.tracks.length, unmatched.length, original.unroutedNets);
assert.equal(unmatched.length, 39);
assert.deepEqual([...original.unroutedNets].sort(), ["GND", "VBUS"]);

// 保留旧样本接口的焊盘网络与机械孔，绕原点顺时针旋转 90 度。机械适配、屏蔽脚连接与原理图仍需独立复核。
const previous = (await read("BreathingLight_555")).pcbs[0]!;
const part = previous.components.find((c) => c.designator === "J1")!;
assert.equal(part.angle, 0);
assert.match(part.footprintName, /TYPE-C-31-M-12/);
const turn = (x: number, y: number) => pcbPoint(212 + y - part.origin.y, 689 - x + part.origin.x);
function bounds(box: BoundingBox2D) {
  const a = turn(box.maxX, box.minY);
  const b = turn(box.minX, box.maxY);
  return { minX: a.x, minY: a.y, maxX: b.x, maxY: b.y };
}
const target = disk.components.find((c) => c.designator === "J1")!;
const candidate = {
  ...empty,
  slots: [
    ...(disk.slots ?? []).filter((s) => !s.id.startsWith(target.recordId + ":")),
    ...(previous.slots ?? []).filter((s) => s.id.startsWith(part.recordId + ":")).map((s) => ({ ...s, bbox: bounds(s.bbox) }))
  ],
  components: empty.components.map((c) => c !== target ? c : {
    ...part, origin: pcbPoint(212, 689), angle: 270, bbox: bounds(part.bbox),
    pads: part.pads.map((p) => ({ ...p, pcbAt: turn(p.pcbAt.x, p.pcbAt.y) }))
  })
};
const route = autoRoutePcbGeometry(candidate, options);
const projected = projectCopper(candidate, [
  ...route.tracks.map((t) => ({ op: "add_track" as const, ...t })),
  ...route.vias.map((v) => ({ op: "add_via" as const, ...v }))
]);
const findings = runLocalDrcGate({ ...geometry, pcbs: [projected] }, { checkRouted: true, minClearanceMil: 8 });
console.log("对照组", route.tracks.length, route.vias.length, route.unroutedNets, findings.map((f) => f.code));
assert.ok(route.ok);
assert.deepEqual(findings.filter((f) => f.severity === "error"), []);
