/** 隔离重放真实 555 工程快照。prepare 创建独立目录，client 仅在该目录重建与验证。 */
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createJlcCliService } from "../src/eda/cli/session-pool.ts";
import { createEdaLibraryService } from "../src/eda/cli/library.ts";
import { onlyImportChanges, routeAndReviewDesign } from "../src/eda/workflow/orchestrator.ts";
import { boardSnapshot, changedBoardFields } from "../src/eda/shared/board-snapshot.ts";
import { createEdaVerifyService } from "../src/eda/verify/service.ts";
import { createEdaManufactureService } from "../src/eda/manufacture/service.ts";
import { createEprj3EngineService } from "../src/eda/eprj3/service.ts";
import { loadEprj3Project } from "../src/eda/eprj3/project-loader.ts";
import { readDesignSnapshot } from "../src/eda/eprj3/project-metadata.ts";
import { extractProjectGeometry } from "../src/eda/eprj3/geometry.ts";
import { materializeDesignSpec, checkMaterializedDesign } from "../src/eda/design/project-builder.ts";
import { validateDesignSpec } from "../src/eda/design/spec-validator.ts";
import { footprintPadToPcb, pcbPoint } from "../src/eda/eprj3/units.ts";
import type { DesignSpec, Eprj3PlanReport } from "../src/eda/contracts/eda.ts";

function measure(spec: DesignSpec) {
  const places = new Map((spec.pcb?.place ?? []).map((p) => [p.ref, p]));
  const pads = new Map<string, ReturnType<typeof pcbPoint>>();
  for (const c of spec.components) {
    const p = places.get(c.ref);
    if (!p) continue;
    for (const pad of c.customPads ?? []) pads.set(`${c.ref}.${pad.number}`, footprintPadToPcb(
      pcbPoint(p.xMil, p.yMil), pcbPoint(pad.x, pad.y), p.angle ?? 0, p.layer === "bottom" ? 2 : 1));
  }
  return Object.entries(spec.nets).flatMap(([net, pins]) => {
    const pairs = pins.flatMap((a, i) => pins.slice(i + 1).flatMap((b) => {
      const ra = a.split(".")[0]!, rb = b.split(".")[0]!;
      if (!(/^[RC]\d+\./.test(a) && /^[URC]\d+\./.test(b) || /^[RC]\d+\./.test(b) && /^[URC]\d+\./.test(a)) || ra === rb) return [];
      const p = pads.get(a), q = pads.get(b);
      return p && q ? [{ net, a, b, distanceMil: Math.round(Math.hypot(p.x - q.x, p.y - q.y) * 100) / 100 }] : [];
    }));
    return pairs;
  });
}

const root = process.cwd();
const action = process.argv[2];
if (action === "prepare") {
  const sourceArg = process.argv[3], projectArg = process.argv[4];
  if (!sourceArg || !projectArg) throw new Error("用法 prepare <sourceRoot> <project> [ring|row]");
  const source = resolve(sourceArg);
  const project = await loadEprj3Project(source, projectArg);
  const original = await readDesignSnapshot(source, project);
  if (!original?.pcb) throw new Error("真实工程设计快照不可用");
  const style = process.argv[5] === "ring" ? "ring" : process.argv[5] === "row" ? "row" : undefined;
  const input = { ...original, sch: original.sch?.autoWire ? { ...original.sch, place: [], wires: [], flags: [], groups: [] } : original.sch,
    pcb: { ...original.pcb, autoPlace: { ...(typeof original.pcb.autoPlace === "object" ? original.pcb.autoPlace : {}),
      ...(style ? { emitterArrayStyle: style } : {}) }, place: original.pcb.place.filter((p) => p.locked), tracks: [], vias: [] } };
  const trials: NonNullable<Eprj3PlanReport["placementTrials"]>[number][] = [];
  const design = materializeDesignSpec(input, trials);
  const report = checkMaterializedDesign(input, design, trials);
  const dir = await mkdtemp(join(root, "output", "client-555-check-"));
  await mkdir(join(dir, ".lineda", "cache"), { recursive: true });
  await copyFile(join(source, ".lineda", "cache", "lcsc-geometry-cache.json"), join(dir, ".lineda", "cache", "lcsc-geometry-cache.json"));
  await writeFile(join(dir, "input.json"), JSON.stringify(input, null, 2));
  await writeFile(join(dir, "design.json"), JSON.stringify(design, null, 2));
  await writeFile(join(dir, "baseline.json"), JSON.stringify({ source: project.projectDir, style: style ?? "auto", report, trials,
    distances: { before: measure(original), after: measure(design) },
    sourceGeometry: extractProjectGeometry(project).pcbs.map((p) => ({ components: p.components.length, tracks: p.tracks.length, vias: p.vias.length })) }, null, 2));
  console.log(JSON.stringify({ dir, ok: report.ok, errors: report.errors, trials }, null, 2));
} else if (action === "metrics") {
  const dir = resolve(process.argv[3] ?? "");
  const source = process.argv[4], projectDir = process.argv[5];
  if (!dir.startsWith(resolve(root, "output", "client-555-check-")) || !source || !projectDir) throw new Error("用法 metrics <测试目录> <sourceRoot> <project>");
  const original = await readDesignSnapshot(resolve(source), await loadEprj3Project(resolve(source), projectDir));
  if (!original) throw new Error("真实工程设计快照不可用");
  const design = validateDesignSpec(JSON.parse(await readFile(join(dir, "design.json"), "utf8")));
  const metrics = { before: measure(original), after: measure(design) };
  await writeFile(join(dir, "metrics.json"), JSON.stringify(metrics, null, 2));
  console.log(JSON.stringify({ dir, pairs: metrics.after.length }));
} else if (action === "client" || action === "inspect" || action === "sync") {
  const dir = resolve(process.argv[3] ?? "");
  if (!dir.startsWith(resolve(root, "output", "client-555-check-")) || !/^client-555-check-[a-z0-9]{6}$/i.test(dir.slice(resolve(root, "output").length + 1))) throw new Error("仅允许隔离测试目录");
  const baseline: unknown = JSON.parse(await readFile(join(dir, "baseline.json"), "utf8"));
  if (!baseline || typeof baseline !== "object" || !("report" in baseline) || !baseline.report ||
      typeof baseline.report !== "object" || !("ok" in baseline.report) || baseline.report.ok !== true) {
    throw new Error("离线预检未通过，禁止客户端构建");
  }
  const raw: unknown = JSON.parse(await readFile(join(dir, "design.json"), "utf8"));
  const spec = validateDesignSpec(raw);
  const cli = createJlcCliService({ workspaceRoot: dir });
  try {
    const doctor = await cli.doctor({ bootIfDisconnected: true });
    if (!doctor.ok) throw new Error(doctor.message);
    const library = createEdaLibraryService(cli, { cacheFilePath: join(dir, ".lineda", "cache", "lcsc-geometry-cache.json") });
    const engine = createEprj3EngineService(dir, { getCli: () => cli, getLibrary: () => library });
    const service = createEdaManufactureService(dir, cli, engine);
    const verify = createEdaVerifyService(dir);
    if (!service.runClientPcbDrc || !service.queryClientRatlines) throw new Error("客户端检查接口不可用");
    let route: unknown;
    if (action === "client") {
      const input: unknown = JSON.parse(await readFile(join(dir, "input.json"), "utf8"));
      const built = await engine.buildDesign(input, { projectDir: "project", mode: "client" });
      await writeFile(join(dir, "build-result.json"), JSON.stringify(built, null, 2));
      if (!built.ok || !built.written) throw new Error("客户端构建未通过，见 build-result.json");
      const audit = await verify.verifyProject("project", { gates: ["erc", "netlist"], designSpec: spec });
      await writeFile(join(dir, "audit-result.json"), JSON.stringify(audit, null, 2));
      if (!audit.ok) throw new Error("布线前检查失败，见 audit-result.json");
      const rules = typeof spec.pcb?.autoPlace === "object" ? spec.pcb.autoPlace : undefined;
      route = await routeAndReviewDesign(engine, service, "project", rules?.trackRules ?? [], rules?.routeClearanceMil);
      await writeFile(join(dir, "route-result.json"), JSON.stringify(route, null, 2));
    } else {
      route = JSON.parse(await readFile(join(dir, "route-result.json"), "utf8"));
    }
    if (action === "sync") {
      const previous: unknown = JSON.parse(await readFile(join(dir, "client-result.json"), "utf8"));
      if (!previous || typeof previous !== "object" || !("netlist" in previous) ||
          !previous.netlist || typeof previous.netlist !== "object" || !("ok" in previous.netlist) ||
          previous.netlist.ok !== true || !("mismatches" in previous.netlist) ||
          !Array.isArray(previous.netlist.mismatches) || previous.netlist.mismatches.length ||
          !route || typeof route !== "object" || !("routingVerified" in route) || route.routingVerified !== true ||
          !service.syncSchematicToPcb) throw new Error("同步前缺少布线和网表验收证据");
      const readBoard = async () => {
        const { pcbs } = await engine.queryGeometry("project");
        if (pcbs.length !== 1 || !pcbs[0]) throw new Error("无法唯一回读 PCB");
        return boardSnapshot(pcbs[0]);
      };
      const lines = await service.queryClientRatlines("project");
      if (!lines.ok || lines.total !== 0 || lines.hasMore ||
          !onlyImportChanges(await service.runClientPcbDrc("project")) ||
          !(await verify.verifyProject("project", { designSpec: spec, drcRules: { checkRouted: true } })).ok) {
        throw new Error("未满足仅剩 Import Changes 的同步条件");
      }
      const before = await readBoard();
      await writeFile(join(dir, "before-sync.json"), JSON.stringify({ before, previous }), { flag: "wx" });
      const sync = await service.syncSchematicToPcb("project");
      const after = await readBoard();
      const changed = changedBoardFields(before, after);
      await writeFile(join(dir, "after-sync.json"), JSON.stringify({ sync, after, changed }));
      if (!sync.ok || !sync.saved || !sync.imported || changed.length) throw new Error("同步未确认或几何变化：" + changed.join(","));
    }
    const verified = await verify.verifyProject("project", { designSpec: spec, drcRules: { checkRouted: true } });
    await writeFile(join(dir, "verify-result.json"), JSON.stringify(verified, null, 2));
    const drc = await service.runClientPcbDrc("project");
    await writeFile(join(dir, "drc-result.json"), JSON.stringify(drc, null, 2));
    const ratlines = await service.queryClientRatlines("project");
    await writeFile(join(dir, "ratlines-result.json"), JSON.stringify(ratlines, null, 2));
    const screenshot = await service.captureScreenshots("project", { outDir: join(dir, "screenshots"), doc: "pcb" });
    await writeFile(join(dir, "screenshot-result.json"), JSON.stringify(screenshot, null, 2));
    const netlist = await service.exportClientNetlist("project");
    const actual = new Map(Object.entries(netlist.nets).flatMap(([net, pins]) => pins.map((pin) => [pin, net] as const)));
    const mismatches = Object.entries(spec.nets).flatMap(([net, pins]) => pins.filter((pin) => actual.get(pin) !== net)
      .map((pin) => ({ pin, expected: net, actual: actual.get(pin) ?? null })));
    const loaded = await loadEprj3Project(dir, "project");
    const outline = loaded.pcbs[0]?.mainDoc.activeList.filter((r) => r.type === "POLY" && r.body["polyType"] === "BOARD_OUTLINE");
    const result = { doctor, route, netlist: { ok: netlist.ok, mismatches }, drc, ratlines, screenshot, outline: outline?.map((r) => r.body["path"]) };
    await writeFile(join(dir, "client-result.json"), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ dir, route, netlistMismatches: mismatches.length, drc: { ok: drc.ok, errors: drc.errorCount, warnings: drc.warningCount },
      ratlines: ratlines.total, screenshot, outline: result.outline }, null, 2));
  } finally { await cli.closeAllSessions(); }
} else throw new Error("用法 prepare | client | inspect | sync | metrics");
