/**
 * LinEDA - 客户端复核、铺铜、截图与制造文件导出领域服务 (manufacture)
 *
 * 通过 `JlcCliService` 无头会话驱动嘉立创EDA专业版官方 Extension API，
 * 结合 `Eprj3EngineService` 提供结构化几何锚点（供多模态视觉自检）与离线 BOM 兜底导出。
 */

import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { plannedGroundNet } from "../shared/pcb-geometry.ts";
import { boardSnapshot, changedBoardFields, layoutSnapshot } from "../shared/board-snapshot.ts";
import type {
  EdaAutoRouteResult,
  EdaClientDfmIssue,
  EdaClientDfmResult,
  EdaClientDrcResult,
  EdaClientDrcViolation,
  EdaClientNetlistResult,
  EdaCopperPourRequest,
  EdaCopperPourResult,
  EdaManufactureExportOptions,
  EdaManufactureExportResult,
  EdaManufactureService,
  EdaPcbAutoLayoutRequest,
  EdaPcbAutoLayoutResult,
  EdaPcbExchangeImportRequest,
  EdaPcbExchangeImportResult,
  EdaPcbFanoutRequest,
  EdaPcbFanoutResult,
  EdaPcbImportChangesResult,
  EdaPcbRatlinesResult,
  EdaPcbRulesConfigRequest,
  EdaPcbRulesResult,
  EdaPcbStackupRequest,
  EdaPcbStackupResult,
  EdaPcbTransactionRequest,
  EdaPcbTransactionResult,
  EdaPcbTransactionOp,
  EdaSchAutoLayoutRequest,
  EdaSchAutoLayoutResult,
  EdaSchComponentEditRequest,
  EdaSchComponentEditResult,
  EdaSchMarkNcItem,
  EdaSchMarkNcResult,
  EdaScreenshotItem,
  EdaScreenshotOptions,
  EdaScreenshotResult,
  Eprj3EngineService,
  Eprj3PcbGeometry,
  JlcCliService
} from "../contracts/eda.ts";
import { resolveSafeExistingPath, resolveSafeWritePath } from "lincode/workspace";
import { autoRoutePcbGeometry, planRatlineRepair, pruneSignalBranches, routeFailureFacts } from "../design/auto-route.ts";
import { connectorMouth, reversedMouth, findPlacementRepair } from "../design/auto-place.ts";
import { changedEdgePlacements, localHeading } from "../design/edge-access.ts";
import {
  isRouteTrackCovered, isRouteViaPresent, POSITION_TOLERANCE_MIL, SLOT_CLEARANCE_MIL,
  prepareRouteTracks, prepareTransactionOps, projectCopper, recoverRouteGaps, trackSlotConflict, uncoveredRouteSegments, viaSlotConflict
} from "../design/route-readback.ts";
import { withProjectWrite } from "../eprj3/project-write.ts";
import { loadEprj3Project } from "../eprj3/project-loader.ts";
import { drawingExportDir, projectOutputDir } from "../shared/project-output.ts";
import { checkPcbCopperConnectivity, checkPourEvidence, checkTrackViaClearance, runLocalDrcGate } from "../verify/local-drc.ts";
import { parseBoardOutline } from "../eprj3/geometry.ts";
import { annotateRatlines } from "../design/ratline-annotation.ts";
import { renderOfflinePcbPng, renderOfflineSchematicPng } from "./offline-preview.ts";
import { computeNormalizedCropRect, cropPngRegion, hasVisiblePngContent } from "./png-check.ts";
import { captureSchematicPages } from "./schematic-capture.ts";
import { createRouteStateStore, type PendingRouteRecord } from "./route-state.ts";

const RENDER_CRASH_RE =
  /session render died|session render is gone|render-process-gone|command-space-missing|GPU process launch failed|Network service crashed|打开可见观战窗口失败/i;

/** 默认使用独立无头会话执行；但若已开启 Live Watch（可见窗口已打开同一工程），改为复用附着会话避免双开同一 .eprj3 导致截图/导出阻塞超时。
 *  仅当 readOnly=true（只读校验/截图/查询）且 Live Watch 附着窗口因渲染进程 OOM/崩溃中断时，自动切独立无头会话补跑一次，绝不重放任何写入操作。 */
async function runIsolatedHeadless<T>(
  cli: JlcCliService,
  projectDir: string,
  fn: (session: { readonly sessionId: string }) => Promise<T>,
  readOnly = false
): Promise<T> {
  const runFreshHeadless = async (): Promise<T> => {
    const session = await cli.openHeadlessSession(projectDir);
    try {
      return await fn(session);
    } finally {
      await cli.closeSession(session.sessionId).catch(() => {});
    }
  };
  if (typeof cli.isLiveWatchEnabled === "function" && cli.isLiveWatchEnabled()) {
    try {
      return await cli.withHeadlessSession(projectDir, fn);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (readOnly && RENDER_CRASH_RE.test(msg)) {
        await cli.cleanupOrphanHeadlessSessions?.().catch(() => 0);
        return runFreshHeadless();
      }
      throw err;
    }
  }
  return runFreshHeadless();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeTransactionOp(op: EdaPcbTransactionOp | undefined, origIndex: number): string {
  if (!op) return `operations[${origIndex}]`;
  if (op.op === "add_via") return `operations[${origIndex}] (${op.net} 过孔 @(${op.xMil},${op.yMil}))`;
  if (op.op === "add_track") {
    return `operations[${origIndex}] (${op.net} L${op.layerId} (${op.startX},${op.startY})→(${op.endX},${op.endY}))`;
  }
  return `operations[${origIndex}] (${op.op})`;
}

function transactionDiskMismatches(
  operations: readonly EdaPcbTransactionOp[],
  board: Eprj3PcbGeometry
): string[] {
  const issues: string[] = [];
  const lastClear = operations.findLastIndex((op) => op.op === "clear_routing");
  const tail = operations.slice(lastClear + 1);
  const deletedTrackIds = new Set<string>();
  const deletedViaIds = new Set<string>();
  const tracks: Extract<EdaPcbTransactionOp, { op: "add_track" }>[] = [];
  const vias: Extract<EdaPcbTransactionOp, { op: "add_via" }>[] = [];
  for (const op of tail) {
    if (op.op === "delete_track") {
      for (const id of op.ids) deletedTrackIds.add(id);
    } else if (op.op === "delete_via") {
      for (const id of op.ids) deletedViaIds.add(id);
    } else if (op.op === "delete_net_routing") {
      const netSet = new Set(op.nets);
      for (let i = tracks.length - 1; i >= 0; i -= 1) {
        if (netSet.has(tracks[i]!.net)) tracks.splice(i, 1);
      }
      for (let i = vias.length - 1; i >= 0; i -= 1) {
        if (netSet.has(vias[i]!.net)) vias.splice(i, 1);
      }
    } else if (op.op === "add_track") {
      tracks.push(op);
    } else if (op.op === "add_via") {
      vias.push(op);
    }
  }
  for (const id of deletedTrackIds) {
    if (board.tracks.some((t) => t.recordId === id)) {
      issues.push(`删除的走线 '${id}' 仍残留在磁盘中`);
    }
  }
  for (const id of deletedViaIds) {
    if (board.vias.some((v) => v.recordId === id)) {
      issues.push(`删除的过孔 '${id}' 仍残留在磁盘中`);
    }
  }
  if (lastClear >= 0) {
    const knownTracks = tracks.map((op) => ({
      netName: op.net, layerId: op.layerId, width: op.widthMil,
      start: { x: op.startX, y: op.startY }, end: { x: op.endX, y: op.endY }
    }));
    const remainingTracks = board.tracks.filter((t) =>
      uncoveredRouteSegments({
        net: t.netName, layerId: t.layerId, widthMil: t.width, startX: t.start.x, startY: t.start.y,
        endX: t.end.x, endY: t.end.y
      }, knownTracks).length > 0);
    const remainingVias = board.vias.filter((v) => !vias.some((op) => isRouteViaPresent(op, [v])));
    if (remainingTracks.length || remainingVias.length) issues.push("清空后仍有未确认的原走线或过孔");
  }
  for (const t of tracks) {
    if (isRouteTrackCovered(t, board.tracks)) continue;
    const actual = board.tracks
      .filter((candidate) => candidate.netName === t.net && candidate.layerId === t.layerId)
      .slice(0, 3)
      .map((candidate) => ({
        widthMil: candidate.width,
        start: candidate.start,
        end: candidate.end
      }));
    issues.push(
      `V555 走线回读不匹配；期望 ${JSON.stringify({
        net: t.net, layerId: t.layerId, widthMil: t.widthMil,
        start: { x: t.startX, y: t.startY }, end: { x: t.endX, y: t.endY }
      })}；实际同网同层几何 ${JSON.stringify(actual)}`
    );
  }
  for (const via of vias) {
    if (!isRouteViaPresent(via, board.vias)) {
      const actual = board.vias
        .filter((candidate) => candidate.netName === via.net)
        .slice(0, 3)
        .map((candidate) => ({
          center: candidate.center,
          holeDiameter: candidate.holeDiameter,
          viaDiameter: candidate.viaDiameter
        }));
      issues.push(
        `V555 过孔回读不匹配；期望 ${JSON.stringify({
          net: via.net, center: { x: via.xMil, y: via.yMil },
          holeDiameter: via.holeMil, viaDiameter: via.diameterMil
        })}；实际同网几何 ${JSON.stringify(actual)}`
      );
    }
  }
  const moves = Map.groupBy(operations.filter((op) => op.op === "move_component"), (op) => op.ref);
  for (const [ref, changes] of moves) {
    const component = board.components.find((candidate) => candidate.designator === ref);
    const close = (actual: number, expected: number | undefined) =>
      expected === undefined || Math.abs(actual - expected) <= POSITION_TOLERANCE_MIL;
    const angle = changes.findLast((op) => op.angle !== undefined)?.angle;
    const layer = changes.findLast((op) => op.layer !== undefined)?.layer;
    if (!component ||
        !close(component.origin.x, changes.findLast((op) => op.xMil !== undefined)?.xMil) ||
        !close(component.origin.y, changes.findLast((op) => op.yMil !== undefined)?.yMil) ||
        (angle !== undefined && Math.abs(((component.angle - angle) % 360 + 540) % 360 - 180) > POSITION_TOLERANCE_MIL) ||
        (layer && component.layerId !== (layer === "top" ? 1 : 2))) {
      issues.push(
        `V555 器件 ${ref} 回读不匹配；期望 ${JSON.stringify({
          x: changes.findLast((op) => op.xMil !== undefined)?.xMil,
          y: changes.findLast((op) => op.yMil !== undefined)?.yMil,
          angle,
          layer
        })}；实际 ${JSON.stringify(component ? {
          origin: component.origin, angle: component.angle, layerId: component.layerId
        } : null)}`
      );
    }
  }
  return issues;
}

function transactionGeometrySnapshot(board: Eprj3PcbGeometry): string {
  return JSON.stringify(boardSnapshot(board));
}

function rollbackDiskMismatch(expected: Eprj3PcbGeometry, actual: Eprj3PcbGeometry): string {
  const changed = changedBoardFields(boardSnapshot(expected), boardSnapshot(actual));
  return "V555 回滚后磁盘几何未恢复，差异字段 " + changed.join("、");
}

const WAIT_LIST_HELPER = `
async function waitList(fn) {
  for (let i = 0; i < 35; i++) {
    await eda.dmt_Project.waitForReady(undefined, 500).catch(() => {});
    const arr = await fn().catch(() => []);
    if (Array.isArray(arr) && arr.length > 0) return arr;
    await new Promise((r) => setTimeout(r, 300));
  }
  return [];
}
async function openAndActivateDoc(uuid, expectedDocType) {
  const isTargetActive = async () => {
    if (
      expectedDocType === undefined ||
      !eda.dmt_SelectControl ||
      typeof eda.dmt_SelectControl.getCurrentDocumentInfo !== "function"
    ) {
      return null;
    }
    const info = await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => null);
    if (info && info.documentType === expectedDocType && (!uuid || info.uuid === uuid)) {
      return info.tabId || true;
    }
    return null;
  };
  // 若可见观战窗口已停留在目标文档页，直接返回，避免 waitForDocumentReady 空等 15s×6
  const alreadyActive = await isTargetActive();
  if (alreadyActive) return alreadyActive;

  let lastTabId = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const tabId = await eda.dmt_EditorControl.openDocument(uuid).catch(() => null);
    if (tabId) {
      lastTabId = tabId;
      const activeNow = await isTargetActive();
      if (activeNow) return tabId || activeNow;
      if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
        await Promise.race([
          eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {}),
          new Promise((r) => setTimeout(r, 4_000))
        ]);
      }
    }
    await new Promise((r) => setTimeout(r, 350));
    const activeAfter = await isTargetActive();
    if (activeAfter) return tabId || activeAfter;
    if (expectedDocType === undefined && tabId) return tabId;
  }
  return lastTabId;
}
`;

const CLIENT_NETLIST_SCRIPT = `
${WAIT_LIST_HELPER}
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
for (const p of pages) {
  await openAndActivateDoc(p.uuid, 1);
}
if (pages.length > 0) {
  await openAndActivateDoc(pages[pages.length - 1].uuid, 1);
}
if (eda.sch_Document && typeof eda.sch_Document.waitForAllDocsConsistent === "function") {
  await eda.sch_Document.waitForAllDocsConsistent().catch(() => {});
}
await new Promise((r) => setTimeout(r, 600));
let rawFile = null;
try {
  rawFile = await eda.sch_ManufactureData.getNetlistFile("sch", "JLCEDA");
} catch {
  rawFile = await eda.sch_ManufactureData.getNetlistFile("sch", "EasyEDA").catch(() => null);
}
let rawText = null;
if (typeof rawFile === "string") {
  rawText = rawFile;
} else if (rawFile && typeof rawFile.text === "function") {
  rawText = await rawFile.text();
}
return { raw: rawText };
`;

const CLIENT_SCH_DRC_SCRIPT = `
${WAIT_LIST_HELPER}
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
if (pages.length === 0) {
  throw new Error("工程中未找到原理图页");
}
for (const p of pages) {
  await openAndActivateDoc(p.uuid, 1);
}
await openAndActivateDoc(pages[pages.length - 1].uuid, 1);
if (eda.sch_Document && typeof eda.sch_Document.waitForAllDocsConsistent === "function") {
  await eda.sch_Document.waitForAllDocsConsistent().catch(() => {});
}
await new Promise((r) => setTimeout(r, 600));

const violations = [];
let allPassed = true;
const result = await eda.sch_Drc.check(true, false, true).catch(() => eda.sch_Drc.check(false, false, true));
if (result === false) {
  allPassed = false;
} else if (Array.isArray(result)) {
  for (const item of result) {
    if (typeof item === "string") {
      violations.push({ type: "error", rule: "CLIENT_DRC", message: item, primitives: [] });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const prims = Array.isArray(item.primitives) ? item.primitives : [];
    const hasMsg = typeof item.message === "string" && item.message.trim() !== "";
    if (prims.length === 0 && !hasMsg) continue;
    violations.push({
      type: item.type || "error",
      rule: item.rule || "CLIENT_DRC",
      net: item.net || undefined,
      message: hasMsg ? item.message : undefined,
      designator: prims.find((x) => x && x.designator)?.designator || undefined,
      primitives: prims.map((x) => ({
        name: (x && x.name) || null,
        designator: (x && x.designator) || null,
        sheet: (x && x.sheet) || null,
        primitiveId: (x && x.primitiveId) || null
      }))
    });
  }
} else if (result && typeof result === "object" && Array.isArray(result.violations)) {
  for (const item of result.violations) violations.push(item);
}
const recognized = typeof result === "boolean" || Array.isArray(result) ||
  (result && typeof result === "object" && (typeof result.passed === "boolean" || Array.isArray(result.violations)));
const hasHardError = violations.some((v) => v && v.type !== "warn" && v.severity !== "warning");
return { recognized: Boolean(recognized), passed: allPassed && result?.passed !== false && !hasHardError, violations, checkedPages: pages.length };
`;

const CLIENT_PCB_RULES_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) {
  throw new Error("工程中未找到 PCB 文档");
}
const tabId = await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
if (tabId && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
  await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {});
}
await new Promise((r) => setTimeout(r, 900));

const MIL_TO_MM = 0.0254;
const modeToInt = (m) => (m === "direct" ? 1 : m === "none" ? 2 : 0);
const intToMode = (n) => (n === 1 ? "direct" : n === 2 ? "none" : "spoke");
const req = __CLI__.args || {};
const cur = await eda.pcb_Drc.getCurrentRuleConfiguration();
if (!cur || !cur.config) {
  throw new Error("无法读取当前 PCB 设计规则配置");
}
const cfg = cur.config;

const summarize = async (cfg = cur.config) => {
  const netRules = await eda.pcb_Drc.getNetRules().catch(() => []);
  const trackRules = {};
  const trackObj = (cfg.Physics && cfg.Physics.Track) || {};
  for (const [k, v] of Object.entries(trackObj)) {
    const d = v && v.form && v.form.data && v.form.data["1"];
    if (d) {
      trackRules[k] = {
        default: Boolean(v.isSetDefault),
        minMil: Number((Number(d.minValue || 0) / MIL_TO_MM).toFixed(2)),
        defaultMil: Number((Number(d.defaultValue || 0) / MIL_TO_MM).toFixed(2)),
        maxMil: Number((Number(d.maxValue || 0) / MIL_TO_MM).toFixed(2))
      };
    }
  }
  const copperRules = {};
  const czObj = (cfg.Plane && cfg.Plane["Copper Zone"]) || {};
  for (const [k, v] of Object.entries(czObj)) {
    const f = v && v.form;
    const s = f && f.singleLayerPadModel && f.singleLayerPadModel.data && f.singleLayerPadModel.data["1"];
    const m = f && f.multiLayerPadModel && f.multiLayerPadModel.data && f.multiLayerPadModel.data["1"];
    if (s || m) {
      copperRules[k] = {
        default: Boolean(v.isSetDefault),
        padConnection: s ? intToMode(s.connectMode) : "spoke",
        multiLayerPadConnection: m ? intToMode(m.connectMode) : "spoke",
        spokeWidthMil: s ? Number((Number(s.lineWidth || 0.254) / MIL_TO_MM).toFixed(2)) : 10,
        clearanceMil: s ? Number((Number(s.lineClearance || 0.254) / MIL_TO_MM).toFixed(2)) : 10,
        spokeAngleDeg: s ? Number(s.lineAngle || 90) : 90
      };
    }
  }
  const netClasses = [];
  const netBindings = {};
  for (const entry of Array.isArray(netRules) ? netRules : []) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "netClass") {
      netClasses.push({
        name: entry.name,
        nets: Array.isArray(entry.sub) ? entry.sub.map((s) => s.name) : [],
        trackRule: entry.Track || "default",
        copperZoneRule: entry["Copper Zone"] || "default"
      });
    } else if (entry.type === "net" && ((entry.Track && entry.Track !== "default") || (entry["Copper Zone"] && entry["Copper Zone"] !== "default"))) {
      netBindings[entry.name] = { trackRule: entry.Track || "default", copperZoneRule: entry["Copper Zone"] || "default" };
    }
  }
  return { ruleConfigName: cur.name || "default", trackRules, copperRules, netClasses, netBindings };
};

if (req.action === "get") {
  return { ok: true, action: "get", ...(await summarize()) };
}

const appliedTrackRules = [];
const appliedCopperRules = [];

const safeSpacingObj = cfg.Spacing && cfg.Spacing["Safe Spacing"];
if (safeSpacingObj && (typeof req.clearanceMil === "number" || typeof req.copperClearanceMil === "number" || typeof req.boardEdgeClearanceMil === "number")) {
  const defKey = Object.keys(safeSpacingObj).find((k) => safeSpacingObj[k] && safeSpacingObj[k].isSetDefault) || Object.keys(safeSpacingObj)[0];
  const spRule = defKey ? safeSpacingObj[defKey] : null;
  const tbl = spRule && spRule.tables && spRule.tables["1"] && spRule.tables["1"].content;
  if (Array.isArray(tbl)) {
    const copperIdx = Array.isArray(spRule.row) ? spRule.row.indexOf("Copper/Plane Zone") : 7;
    const outlineIdx = Array.isArray(spRule.row) ? spRule.row.indexOf("Board Outline") : 11;
    for (let r = 0; r < tbl.length; r += 1) {
      const row = tbl[r];
      if (!Array.isArray(row)) continue;
      for (let c = 0; c < row.length; c += 1) {
        if (typeof req.copperClearanceMil === "number" && (r === copperIdx || c === copperIdx)) {
          row[c] = Number((req.copperClearanceMil * MIL_TO_MM).toFixed(4));
        } else if (typeof req.boardEdgeClearanceMil === "number" && (r === outlineIdx || c === outlineIdx)) {
          row[c] = Number((req.boardEdgeClearanceMil * MIL_TO_MM).toFixed(4));
        } else if (typeof req.clearanceMil === "number" && r < 7 && c < 7) {
          row[c] = Number((req.clearanceMil * MIL_TO_MM).toFixed(4));
        }
      }
    }
  }
}

if (req.viaRule && cfg.Physics && cfg.Physics["Via Size"] && cfg.Physics["Via Size"].viaSize && cfg.Physics["Via Size"].viaSize.form) {
  const vf = cfg.Physics["Via Size"].viaSize.form;
  if (typeof req.viaRule.holeMinMil === "number") vf.viaInnerdiameterMin = Number((req.viaRule.holeMinMil * MIL_TO_MM).toFixed(4));
  if (typeof req.viaRule.holeDefaultMil === "number") vf.viaInnerdiameterDefault = Number((req.viaRule.holeDefaultMil * MIL_TO_MM).toFixed(4));
  if (typeof req.viaRule.outerMinMil === "number") vf.viaOuterdiameterMin = Number((req.viaRule.outerMinMil * MIL_TO_MM).toFixed(4));
  if (typeof req.viaRule.outerDefaultMil === "number") vf.viaOuterdiameterDefault = Number((req.viaRule.outerDefaultMil * MIL_TO_MM).toFixed(4));
}

const trackBindings = new Map();
if (Array.isArray(req.trackRules) && cfg.Physics && cfg.Physics.Track) {
  for (const tr of req.trackRules) {
    if (!tr || typeof tr.name !== "string" || !tr.name.trim()) continue;
    const rName = tr.name.trim();
    const minMm = Number((Math.max(5, Number(tr.minMil || 6)) * MIL_TO_MM).toFixed(4));
    const defMm = Number((Math.max(Number(tr.minMil || 6), Number(tr.defaultMil || 10)) * MIL_TO_MM).toFixed(4));
    const maxMm = Number((Math.max(Number(tr.defaultMil || 10), Number(tr.maxMil || 100)) * MIL_TO_MM).toFixed(4));
    cfg.Physics.Track[rName] = {
      editName: rName,
      unit: "mm",
      isSetDefault: false,
      form: { status: 1, data: { "1": { minValue: minMm, defaultValue: defMm, maxValue: maxMm } } }
    };
    appliedTrackRules.push(rName);
    if (Array.isArray(tr.nets) && tr.nets.length > 0) {
      for (const n of tr.nets) trackBindings.set(String(n), rName);
    }
  }
}

const copperBindings = new Map();
if (Array.isArray(req.copperZoneRules) && cfg.Plane && cfg.Plane["Copper Zone"]) {
  for (const cr of req.copperZoneRules) {
    if (!cr) continue;
    const smdMode = modeToInt(cr.padConnection);
    const thtMode = modeToInt(cr.multiLayerPadConnection || cr.padConnection);
    const spokeW = Number((Number(cr.spokeWidthMil || 10) * MIL_TO_MM).toFixed(4));
    const clrMm = Number((Number(cr.clearanceMil || 10) * MIL_TO_MM).toFixed(4));
    const angle = cr.spokeAngleDeg === 45 ? 45 : 90;
    const trkMode = cr.trackConnection === "spoke" ? 1 : 0;
    const formObj = {
      singleLayerPadModel: { status: 1, data: { "1": { connectMode: smdMode, lineClearance: clrMm, lineWidth: spokeW, lineAngle: angle } } },
      multiLayerPadModel: { status: 1, data: { "1": { connectMode: thtMode, lineClearance: clrMm, lineWidth: spokeW, lineAngle: angle } } },
      trackConnectModel: { status: 1, data: { "1": { trackConnectMode: trkMode } } }
    };
    const hasNets = Array.isArray(cr.nets) && cr.nets.length > 0;
    if (!hasNets) {
      const defKey = Object.keys(cfg.Plane["Copper Zone"]).find((k) => cfg.Plane["Copper Zone"][k] && cfg.Plane["Copper Zone"][k].isSetDefault) || "copperRegion";
      cfg.Plane["Copper Zone"][defKey] = { editName: defKey, unit: "mm", isSetDefault: true, form: formObj };
      appliedCopperRules.push(defKey + "(" + cr.padConnection + "/" + (cr.multiLayerPadConnection || cr.padConnection) + ")");
    } else {
      const rName = (typeof cr.name === "string" && cr.name.trim()) ? cr.name.trim() : "Copper_" + cr.padConnection;
      cfg.Plane["Copper Zone"][rName] = { editName: rName, unit: "mm", isSetDefault: false, form: formObj };
      appliedCopperRules.push(rName + "(" + cr.padConnection + "/" + (cr.multiLayerPadConnection || cr.padConnection) + ")");
      for (const n of cr.nets) copperBindings.set(String(n), rName);
    }
  }
}

if (await eda.pcb_Drc.overwriteCurrentRuleConfiguration(cfg) === false) throw new Error("PCB 设计规则写入失败");

if (Array.isArray(req.trackRules) && typeof eda.pcb_Drc.createNetClass === "function") {
  for (const tr of req.trackRules) {
    if (!tr || !tr.name || !Array.isArray(tr.nets) || tr.nets.length === 0) continue;
    await eda.pcb_Drc.createNetClass(tr.name.trim(), tr.nets.map(String), null).catch(() => {});
  }
}
if (trackBindings.size > 0 || copperBindings.size > 0) {
  const netRules = await eda.pcb_Drc.getNetRules();
  if (Array.isArray(netRules) && netRules.length > 0) {
    const applyToNetEntry = (entry) => {
      if (!entry || typeof entry !== "object" || typeof entry.name !== "string") return;
      const tRule = trackBindings.get(entry.name);
      if (tRule) entry.Track = tRule;
      const cRule = copperBindings.get(entry.name);
      if (cRule) entry["Copper Zone"] = cRule;
    };
    for (const entry of netRules) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.type === "netClass") {
        if (Array.isArray(req.trackRules)) {
          const matchedTr = req.trackRules.find((tr) => tr && tr.name && tr.name.trim() === entry.name);
          if (matchedTr) entry.Track = matchedTr.name.trim();
        }
        if (Array.isArray(entry.sub)) {
          for (const sub of entry.sub) {
            applyToNetEntry(sub);
            if (copperBindings.has(sub.name)) {
              entry["Copper Zone"] = copperBindings.get(sub.name);
            }
          }
        }
      } else if (entry.type === "net") {
        applyToNetEntry(entry);
      }
    }
    if (await eda.pcb_Drc.overwriteNetRules(netRules) === false) throw new Error("PCB 网络规则写入失败");
  } else {
    throw new Error("PCB 网络规则为空，无法绑定规则");
  }
}

if (
  (appliedCopperRules.length > 0 || typeof req.copperClearanceMil === "number") &&
  eda.pcb_PrimitivePour &&
  typeof eda.pcb_PrimitivePour.getAll === "function" &&
  typeof eda.pcb_PrimitivePour.rebuildAllCopperRegions === "function"
) {
  const existingPours = await eda.pcb_PrimitivePour.getAll().catch(() => []);
  if (Array.isArray(existingPours) && existingPours.length > 0) {
    await eda.pcb_PrimitivePour.rebuildAllCopperRegions().catch(() => {});
  }
}

const appliedDiffPairs = [];
if (Array.isArray(req.differentialPairs) && eda.pcb_Drc && typeof eda.pcb_Drc.createDifferentialPair === "function") {
  for (const dp of req.differentialPairs) {
    if (!dp || !dp.name || !dp.positiveNet || !dp.negativeNet) continue;
    try {
      await eda.pcb_Drc.createDifferentialPair(dp.name, dp.positiveNet, dp.negativeNet);
      appliedDiffPairs.push(dp.name);
    } catch {}
  }
}

const appliedEqualLengthGroups = [];
if (Array.isArray(req.equalLengthGroups) && eda.pcb_Drc && typeof eda.pcb_Drc.createEqualLengthNetGroup === "function") {
  for (const eg of req.equalLengthGroups) {
    if (!eg || !eg.name || !Array.isArray(eg.nets)) continue;
    try {
      await eda.pcb_Drc.createEqualLengthNetGroup(eg.name, eg.nets);
      if (typeof eda.pcb_Drc.addNetToEqualLengthNetGroup === "function") {
        for (const n of eg.nets) {
          await eda.pcb_Drc.addNetToEqualLengthNetGroup(eg.name, n).catch(() => {});
        }
      }
      appliedEqualLengthGroups.push(eg.name);
    } catch {}
  }
}

let appliedKeepoutCount = 0;
if (
  Array.isArray(req.keepoutRegions) &&
  eda.pcb_PrimitiveRegion &&
  typeof eda.pcb_PrimitiveRegion.create === "function"
) {
  const kindToRules = (kind) => {
    if (kind === "track") return [5];
    if (kind === "copper") return [6, 7, 8];
    if (kind === "via") return [5];
    return [2, 5, 6, 7, 8];
  };
  for (const kr of req.keepoutRegions) {
    if (!kr || !Array.isArray(kr.layers) || !Array.isArray(kr.outlineMil) || kr.outlineMil.length !== 4) continue;
    const [ox1, oy1, ox2, oy2] = kr.outlineMil;
    const lx = Math.min(ox1, ox2);
    const ty = Math.max(oy1, oy2);
    const rw = Math.abs(ox2 - ox1);
    const rh = Math.abs(oy2 - oy1);
    if (rw <= 5 || rh <= 5) continue;
    const poly =
      eda.pcb_MathPolygon && typeof eda.pcb_MathPolygon.createPolygon === "function"
        ? eda.pcb_MathPolygon.createPolygon(["R", lx, ty, rw, rh, 0, 0])
        : ["R", lx, ty, rw, rh, 0, 0];
    const rTypes = kindToRules(kr.kind || "all");
    for (const lid of kr.layers) {
      try {
        await eda.pcb_PrimitiveRegion.create(lid, poly, rTypes, "LinEDA_Keepout_" + String(lid), 10, false);
        appliedKeepoutCount += 1;
      } catch {}
    }
  }
}

const current = await eda.pcb_Drc.getCurrentRuleConfiguration();
if (!current || !current.config) throw new Error("PCB 规则写入后无法回读");
const verified = await summarize(current.config);
for (const rule of req.trackRules || []) {
  const name = rule.name.trim();
  const actual = verified.trackRules[name];
  if (!actual || !(Math.abs(actual.minMil - rule.minMil) <= 0.01 && Math.abs(actual.defaultMil - rule.defaultMil) <= 0.01)) {
    throw new Error("PCB 线宽回读与请求不一致: " + name);
  }
  for (const net of rule.nets) {
    const direct = verified.netBindings[net]?.trackRule;
    const bound = direct && direct !== "default" ? direct : verified.netClasses.find(c => c.nets.includes(net))?.trackRule;
    if (bound !== name) throw new Error("PCB 线宽规则未确认绑定: " + net + " -> " + name);
  }
}
if (await eda.pcb_Document.save() === false) throw new Error("PCB 规则保存失败");
return {
  ok: true,
  action: "configure",
  appliedTrackRules,
  appliedCopperRules,
  appliedDiffPairs,
  appliedEqualLengthGroups,
  appliedKeepoutCount,
  ...verified
};
`;

const CLIENT_POUR_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length !== 1) throw new Error("铺铜要求工程中恰有一张 PCB");
if (!await openAndActivateDoc(pcbs[0].uuid, 3)) throw new Error("目标 PCB 未就绪，停止铺铜");
await new Promise((r) => setTimeout(r, 800));
const {
  net,
  layers,
  outline,
  fillMethod,
  preserveSilos,
  priority,
  lineWidthMil,
  padConnection,
  multiLayerPadConnection,
  spokeWidthMil,
  spokeAngleDeg,
  clearanceMil,
  replaceExisting = true
} = __CLI__.args;

const MIL_TO_MM = 0.0254;
const modeToInt = (m) => (m === "direct" ? 1 : m === "none" ? 2 : 0);
if (
  eda.pcb_Drc &&
  typeof eda.pcb_Drc.getCurrentRuleConfiguration === "function" &&
  (padConnection || multiLayerPadConnection || typeof spokeWidthMil === "number" || typeof clearanceMil === "number" || typeof spokeAngleDeg === "number")
) {
  const cur = await eda.pcb_Drc.getCurrentRuleConfiguration().catch(() => null);
  if (cur && cur.config) {
    const cfg = cur.config;
    if (cfg.Plane && cfg.Plane["Copper Zone"]) {
      const defKey = Object.keys(cfg.Plane["Copper Zone"]).find((k) => cfg.Plane["Copper Zone"][k] && cfg.Plane["Copper Zone"][k].isSetDefault) || "copperRegion";
      const targetCz = cfg.Plane["Copper Zone"][defKey];
      if (targetCz && targetCz.form) {
        const s = targetCz.form.singleLayerPadModel && targetCz.form.singleLayerPadModel.data && targetCz.form.singleLayerPadModel.data["1"];
        const m = targetCz.form.multiLayerPadModel && targetCz.form.multiLayerPadModel.data && targetCz.form.multiLayerPadModel.data["1"];
        if (s) {
          if (padConnection) s.connectMode = modeToInt(padConnection);
          if (typeof spokeWidthMil === "number") s.lineWidth = Number((spokeWidthMil * MIL_TO_MM).toFixed(4));
          if (typeof clearanceMil === "number") s.lineClearance = Number((clearanceMil * MIL_TO_MM).toFixed(4));
          if (spokeAngleDeg === 45 || spokeAngleDeg === 90) s.lineAngle = spokeAngleDeg;
        }
        if (m) {
          const effMulti = multiLayerPadConnection || padConnection;
          if (effMulti) m.connectMode = modeToInt(effMulti);
          if (typeof spokeWidthMil === "number") m.lineWidth = Number((spokeWidthMil * MIL_TO_MM).toFixed(4));
          if (typeof clearanceMil === "number") m.lineClearance = Number((clearanceMil * MIL_TO_MM).toFixed(4));
          if (spokeAngleDeg === 45 || spokeAngleDeg === 90) m.lineAngle = spokeAngleDeg;
        }
      }
    }
    if (typeof clearanceMil === "number" && cfg.Spacing && cfg.Spacing["Safe Spacing"]) {
      const defKey = Object.keys(cfg.Spacing["Safe Spacing"]).find((k) => cfg.Spacing["Safe Spacing"][k] && cfg.Spacing["Safe Spacing"][k].isSetDefault) || Object.keys(cfg.Spacing["Safe Spacing"])[0];
      const spRule = defKey ? cfg.Spacing["Safe Spacing"][defKey] : null;
      const tbl = spRule && spRule.tables && spRule.tables["1"] && spRule.tables["1"].content;
      const copperIdx = spRule && Array.isArray(spRule.row) ? spRule.row.indexOf("Copper/Plane Zone") : 7;
      if (Array.isArray(tbl) && copperIdx >= 0) {
        const clrMm = Number((clearanceMil * MIL_TO_MM).toFixed(4));
        for (let r = 0; r < tbl.length; r += 1) {
          const row = tbl[r];
          if (!Array.isArray(row)) continue;
          for (let c = 0; c < row.length; c += 1) {
            if (r === copperIdx || c === copperIdx) row[c] = clrMm;
          }
        }
      }
    }
    if (await eda.pcb_Drc.overwriteCurrentRuleConfiguration(cfg) === false) throw new Error("铺铜规则写入失败");
  }
}

const [x1, y1, x2, y2] = outline;
if (Math.abs(x2 - x1) <= 20 || Math.abs(y2 - y1) <= 20) throw new Error("铺铜矩形尺寸过小");
const pourName = net + " pour";
const effFill = fillMethod === "45grid" || fillMethod === "90grid" ? fillMethod : "solid";
const effSilos = preserveSilos === true;
const effPrio = typeof priority === "number" ? priority : 5;
const effLineW = typeof lineWidthMil === "number" ? lineWidthMil : 10;
let removedPreviousCount = 0;
if (
  replaceExisting !== false &&
  eda.pcb_PrimitivePour &&
  typeof eda.pcb_PrimitivePour.getAll === "function" &&
  typeof eda.pcb_PrimitivePour.delete === "function"
) {
  const existingPours = await eda.pcb_PrimitivePour.getAll();
  const targetLayerSet = new Set(layers);
  for (const item of Array.isArray(existingPours) ? existingPours : []) {
    if (!item) continue;
    const pid =
      typeof item.getState_PrimitiveId === "function"
        ? item.getState_PrimitiveId()
        : item.primitiveId;
    const pLayer =
      typeof item.getState_Layer === "function"
        ? item.getState_Layer()
        : item.layer;
    const pNet =
      typeof item.getState_Net === "function"
        ? item.getState_Net()
        : item.net;
    if (pid && targetLayerSet.has(pLayer) && pNet === net) {
      if (await eda.pcb_PrimitivePour.delete(pid) === false) throw new Error("无法清理同网旧铺铜");
      removedPreviousCount += 1;
    }
  }
  if (removedPreviousCount > 0) {
    await new Promise((r) => setTimeout(r, 300));
  }
}
const pours = [];
const tryCreateAndFill = async (layerId, bx1, by1, bx2, by2) => {
  const lMinX = Math.min(bx1, bx2);
  const lMaxY = Math.max(by1, by2);
  const lW = Math.abs(bx2 - bx1);
  const lH = Math.abs(by2 - by1);
  if (lW <= 20 || lH <= 20) return { id: null, filled: false };
  // 嘉立创EDA PCB 坐标系 Y 轴向上，"R" 矩形原语格式为 ["R", leftX, topY, width, height, 0, 0]（从 topY 向下延伸 height）
  const poly =
    eda.pcb_MathPolygon && typeof eda.pcb_MathPolygon.createPolygon === "function"
      ? eda.pcb_MathPolygon.createPolygon(["R", lMinX, lMaxY, lW, lH, 0, 0])
      : ["R", lMinX, lMaxY, lW, lH, 0, 0];
  const created = await eda.pcb_PrimitivePour.create(net, layerId, poly, effFill, effSilos, pourName, effPrio, effLineW, false);
  const id = created && typeof created.getState_PrimitiveId === "function" ? created.getState_PrimitiveId() : null;
  let filled = false;
  if (id && typeof eda.pcb_PrimitivePour.get === "function") {
    try {
      await new Promise((r) => setTimeout(r, 500));
      const border = await eda.pcb_PrimitivePour.get(id);
      if (border && typeof border.rebuildCopperRegion === "function") {
        const poured = await border.rebuildCopperRegion();
        filled = Boolean(poured);
      }
    } catch {}
  }
  return { id, filled };
};
for (const layerId of layers) {
  const attempt = await tryCreateAndFill(layerId, x1, y1, x2, y2);
  pours.push({ layerId, id: attempt.id, filled: attempt.filled });
}
let rebuilt = pours.length > 0 && pours.every((p) => p.filled);
if (!rebuilt) {
  if (typeof eda.pcb_PrimitivePour.rebuildAllCopperRegions === "function") {
    rebuilt = await eda.pcb_PrimitivePour.rebuildAllCopperRegions() !== false;
  } else if (typeof eda.pcb_PrimitivePour.rebuildCopperRegion === "function") {
    rebuilt = await eda.pcb_PrimitivePour.rebuildCopperRegion() !== false;
  }
}
if (await eda.pcb_Document.save() === false) throw new Error("铺铜保存失败");
return { rebuilt, removedPreviousCount, layers, net, fillMethod: effFill, pours };
`;

const PCB_COMMAND_GROUP_HELPER = `
const document = eda.pcb_Document;
const messageOf = (err) => String((err && err.message) || err);
async function requireSuccess(label, call) {
  if (typeof call !== "function") throw new Error("当前客户端未暴露 " + label + " API");
  const result = await call.call(document);
  if (result === false || result === null || result?.ok === false || result?.success === false) {
    throw new Error(label + " 返回失败");
  }
  return result;
}
async function beginGroup(name) {
  if (!document || typeof document.beginCommandGroup !== "function" ||
      typeof document.commitCommandGroup !== "function" || typeof document.rollbackCommandGroup !== "function") {
    throw new Error("当前客户端不支持完整的 PCB 命令组事务");
  }
  const result = await requireSuccess("beginCommandGroup", () => document.beginCommandGroup(name));
  const id = result?.groupId;
  if (typeof id !== "string" || !id.trim()) throw new Error("beginCommandGroup 未返回有效 groupId，已停止写入");
  return id;
}
function commitGroup(id) {
  return requireSuccess("commitCommandGroup", () => document.commitCommandGroup(id));
}
function rollbackGroup(id) {
  return requireSuccess("rollbackCommandGroup", () => document.rollbackCommandGroup(id));
}
`;

const PCB_COPPER_WRITE_HELPER = `
const POSITION_TOLERANCE_MIL = ${POSITION_TOLERANCE_MIL};
${uncoveredRouteSegments.toString()}
${isRouteTrackCovered.toString()}
${isRouteViaPresent.toString()}
const lines = eda.pcb_PrimitiveLine;
const holes = eda.pcb_PrimitiveVia;
async function readTracks() {
  const all = await lines.getAll().catch(() => null);
  return (Array.isArray(all) ? all : []).map((line) => ({
    netName: line.getState_Net(), layerId: line.getState_Layer(), width: line.getState_LineWidth(),
    start: { x: line.getState_StartX(), y: line.getState_StartY() },
    end: { x: line.getState_EndX(), y: line.getState_EndY() }
  }));
}
async function readVias() {
  const all = await holes.getAll().catch(() => null);
  return (Array.isArray(all) ? all : []).map((via) => ({
    netName: via.getState_Net(), center: { x: via.getState_X(), y: via.getState_Y() },
    holeDiameter: via.getState_HoleDiameter(), viaDiameter: via.getState_Diameter()
  }));
}
function trackLabel(track) {
  return "走线 " + track.net + " L" + track.layerId + " (" + track.startX + "," + track.startY +
    ")→(" + track.endX + "," + track.endY + ")";
}
function viaLabel(via) {
  return "过孔 " + via.net + " (" + via.xMil + "," + via.yMil + ")";
}
async function createTrack(t) {
  const result = await requireSuccess(trackLabel(t),
    () => eda.pcb_PrimitiveLine.create(t.net, t.layerId, t.startX, t.startY, t.endX, t.endY, t.widthMil));
  const id = result?.getState_PrimitiveId?.();
  if (!id && !isRouteTrackCovered(t, await readTracks())) throw new Error(trackLabel(t) + " 未出现在客户端");
  return id;
}
async function createVia(v) {
  const result = await requireSuccess(viaLabel(v),
    () => eda.pcb_PrimitiveVia.create(v.net, v.xMil, v.yMil, v.holeMil, v.diameterMil));
  const id = result?.getState_PrimitiveId?.();
  if (!id && !isRouteViaPresent(v, await readVias())) throw new Error(viaLabel(v) + " 未出现在客户端");
  return id;
}
async function netHasRatlines(net) {
  if (!eda.pcb_Document || typeof eda.pcb_Document.getRatlines !== "function") return true;
  const rl = await eda.pcb_Document.getRatlines({ net, limit: 50 }).catch(() => null);
  if (!Array.isArray(rl) && !(rl && Array.isArray(rl.items))) throw new Error("客户端未返回有效飞线列表");
  const items = Array.isArray(rl) ? rl : rl.items;
  return items.length > 0 || Boolean(rl.hasMore) || (rl.total !== undefined && rl.total !== 0);
}
async function verifyCopper(tracks, vias, tolerateMissing = false) {
  // 客户端 getAll() 异步持久化可能滞后于刚创建的图元，先延时重试再判缺失，避免假性回读失败。
  const READBACK_ATTEMPTS = 4;
  const READBACK_DELAY_MS = 250;
  let missingTracks = tracks;
  let missingVias = vias;
  for (let attempt = 0; attempt < READBACK_ATTEMPTS; attempt++) {
    const actualTracks = tracks.length ? await readTracks() : [];
    const actualVias = vias.length ? await readVias() : [];
    missingTracks = tracks.filter((track) => !isRouteTrackCovered(track, actualTracks));
    missingVias = vias.filter((via) => !isRouteViaPresent(via, actualVias));
    if (!missingTracks.length && !missingVias.length) return [];
    if (attempt < READBACK_ATTEMPTS - 1) await new Promise((r) => setTimeout(r, READBACK_DELAY_MS));
  }
  // 图元缺失但其网络已无飞线（如短走线被铺铜吸收/合并）视为电气连通，不判失败；
  // 无法查询飞线时保守视为未连通，保持原有严格回读语义
  const netCache = new Map();
  const stillUnconnected = async (net) => {
    if (!netCache.has(net)) netCache.set(net, await netHasRatlines(net));
    return netCache.get(net);
  };
  const unconfirmed = [];
  for (const track of missingTracks) {
    if (await stillUnconnected(track.net)) {
      // 整批布线时个别走线未写入不应让其余已写入的走线一起回滚，交由调用方按缺口继续处理
      if (!tolerateMissing) throw new Error(trackLabel(track) + " 未通过提交前回读（重试 " + READBACK_ATTEMPTS + " 次仍缺失，可能被焊盘/禁布区阻挡或几何被客户端规范化）");
      unconfirmed.push(trackLabel(track));
    }
  }
  for (const via of missingVias) {
    if (await stillUnconnected(via.net)) {
      if (!tolerateMissing) throw new Error(viaLabel(via) + " 未通过提交前回读（重试 " + READBACK_ATTEMPTS + " 次仍缺失）");
      unconfirmed.push(viaLabel(via));
    }
  }
  return unconfirmed;
}
async function readRollbackGeometry(operations) {
  const refs = new Set(operations.filter((op) => op.op === "move_component").map((op) => op.ref));
  const components = [];
  if (refs.size) {
    for (const component of await eda.pcb_PrimitiveComponent.getAll()) {
      const ref = typeof component?.getState_Designator === "function"
        ? String(component.getState_Designator() || "") : "";
      if (!refs.has(ref)) continue;
      const state = { ref };
      for (const [key, method] of [
        ["x", "getState_X"], ["y", "getState_Y"], ["angle", "getState_Rotation"], ["layer", "getState_Layer"]
      ]) {
        if (typeof component?.[method] === "function") state[key] = component[method]();
      }
      components.push(state);
    }
  }
  return { tracks: await readTracks(), vias: await readVias(), components };
}
async function waitForPcbPersist() {
  if (typeof eda.sch_SourceDocument?.waitForPersistReady === "function") {
    const project = await eda.dmt_Project.getCurrentProjectInfo?.();
    if (!project?.uuid) throw new Error("无法确认落盘目标工程 UUID");
    const result = await eda.sch_SourceDocument.waitForPersistReady({ projectId: project.uuid, timeoutMs: 8000 });
    if (result?.ok !== true) {
      throw new Error("落盘未确认：" + (result?.error?.code || "无有效回执") + " " + (result?.error?.message || ""));
    }
  }
}
`;

const CLIENT_AUTOROUTE_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) {
  throw new Error("工程中未找到 PCB 文档");
}
const tabId = await openAndActivateDoc(pcbs[0].uuid, 3);
if (!tabId) {
  throw new Error("目标 PCB 文档多次打开仍未就绪，已停止写入；请确认嘉立创EDA客户端已打开该工程 PCB 图页后重试");
}
await new Promise((r) => setTimeout(r, 1200));

const {
  save = true,
  clearExisting = false,
  fanoutFinePitch = false,
  useUltraFast = false,
  netTrackWidthsMil = null,
  clearanceMil = null
} = __CLI__.args || {};
${PCB_COMMAND_GROUP_HELPER}

const terminalJobState = /^(completed|failed|canceled)$/;
async function pollJob(jobId, maxWaitMs) {
  const deadline = Date.now() + maxWaitMs;
  do {
    const status = await document.getAutoJobStatus(jobId);
    if (terminalJobState.test(status?.state)) return status;
    await new Promise((r) => setTimeout(r, 800));
  } while (Date.now() < deadline);
}
async function waitForJob(jobId, maxWaitMs) {
  let failure;
  let status;
  try {
    status = await pollJob(jobId, maxWaitMs);
    failure = new Error("客户端布线作业超时");
  } catch (error) {
    failure = error;
  }
  if (status?.state === "completed") return;
  if (status) {
    const detail = status.error?.message;
    throw new Error("客户端布线作业未完成（" + status.state + "）" + (detail ? "：" + detail : ""));
  }
  try {
    const stopped = await document.cancelAutoJob(jobId);
    // 作业可能已在超时与取消之间进入终态，仍需查询确认。
    status = await pollJob(jobId, 8000);
    if (!status) throw new Error("作业未进入终态（cancelAutoJob=" + stopped + "）");
  } catch (error) {
    throw new Error(messageOf(failure) + "；无法确认作业已停止（jobId=" + jobId + "）：" + messageOf(error));
  }
  throw failure;
}

if (typeof document.startAutoRouting === "function" &&
    (typeof document.getAutoJobStatus !== "function" || typeof document.cancelAutoJob !== "function")) {
  throw new Error("客户端缺少作业状态或取消接口");
}
const groupId = await beginGroup("LinEDA_AutoRoute");
let groupOpen = true;
try {
  if (clearExisting) {
    await requireSuccess("clearRouting", document.clearRouting);
    await new Promise((r) => setTimeout(r, 500));
  }

  let fanoutApplied = false;
  if (fanoutFinePitch && typeof eda.pcb_Document.fanout === "function") {
    const comps = await eda.pcb_PrimitiveComponent.getAll();
    const fineIds = [];
    for (const c of comps || []) {
      const id = c?.getState_PrimitiveId?.();
      if (!id) continue;
      const pins = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id);
      if (Array.isArray(pins) && pins.length >= 6) fineIds.push(id);
    }
    if (fineIds.length > 0) {
      const fanout = await document.fanout({ componentIds: fineIds, fanoutType: "Outward" });
      if (fanout?.accepted !== true) throw new Error("客户端拒绝扇出作业");
      if (fanout.jobId) await waitForJob(fanout.jobId, 30_000);
      fanoutApplied = true;
    }
  }

  const beforeLines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])).length;
  let ret = false;
  let usedEngine = "classic";

  if (typeof document.startAutoRouting === "function") {
    usedEngine = useUltraFast ? "ultra_fast" : "classic";
    const classes = [];
    if (netTrackWidthsMil && typeof netTrackWidthsMil === "object") {
      const grouped = new Map();
      for (const [net, cfg] of Object.entries(netTrackWidthsMil)) {
        if (!cfg || typeof cfg.defaultMil !== "number") continue;
        const key = String(cfg.defaultMil) + "_" + String(cfg.minMil || 8);
        if (!grouped.has(key)) grouped.set(key, { width: cfg.defaultMil, minWidth: cfg.minMil || 8, nets: [] });
        grouped.get(key).nets.push(net);
      }
      let idx = 1;
      for (const grp of grouped.values()) {
        classes.push({
          name: "NetClass_" + idx,
          nets: grp.nets,
          trackWidth: grp.width,
          ...(typeof clearanceMil === "number" ? { clearance: clearanceMil } : {})
        });
        idx += 1;
      }
    }
    const props = {
      ...(useUltraFast ? { optimization: "ULTRA_FAST" } : {}),
      existingPrimitiveMode: clearExisting ? "REMOVE" : "KEEP",
      ...(useUltraFast && classes.length > 0 ? { engineConfig: { classes } } : {})
    };
    const job = await document.startAutoRouting(props);
    if (typeof job?.jobId !== "string" || !job.jobId) throw new Error("客户端未返回布线作业 ID");
    await waitForJob(job.jobId, 100_000);
    ret = true;
  }

  if (!ret) {
    if (typeof eda.pcb_Document.autoRouting !== "function") {
      throw new Error("当前客户端版本未暴露 eda.pcb_Document.autoRouting / startAutoRouting API");
    }
    usedEngine = "classic";
    ret = await eda.pcb_Document.autoRouting();
  }

  await new Promise((r) => setTimeout(r, 1200));
  let afterLines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])).length;
  for (let i = 0; i < 8 && afterLines <= beforeLines; i += 1) {
    await new Promise((r) => setTimeout(r, 600));
    afterLines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])).length;
  }
  let ratlinesRemaining = null;
  if (typeof eda.pcb_Document.getRatlines === "function") {
    try {
      const rl = await eda.pcb_Document.getRatlines();
      if (Array.isArray(rl)) ratlinesRemaining = rl.length;
      else if (rl && (rl.hasMore || (rl.total === 0 && rl.items?.length))) ratlinesRemaining = null;
      else if (rl && typeof rl.total === "number") ratlinesRemaining = rl.total;
      else if (rl && Array.isArray(rl.items)) ratlinesRemaining = rl.items.length;
    } catch {}
  }
  const routed = afterLines > beforeLines || ret === true;
  if (groupOpen) {
    if (!routed || ratlinesRemaining !== 0 || save === false) {
      await rollbackGroup(groupId);
      groupOpen = false;
      return { routed: routed && ratlinesRemaining === 0, saved: false, usedEngine, fanoutApplied, ratlinesRemaining, beforeLines, afterLines };
    }
    await commitGroup(groupId);
    groupOpen = false;
  }
  const saved = save !== false && routed && ratlinesRemaining === 0;
  if (saved) await requireSuccess("save", document.save);
  return {
    routed,
    saved,
    usedEngine,
    fanoutApplied,
    ratlinesRemaining,
    beforeLines,
    afterLines
  };
} catch (error) {
  if (groupOpen) {
    try {
      await rollbackGroup(groupId);
    } catch (rollbackError) {
      throw new Error(messageOf(error) + "；回滚失败，PCB 状态待核对：" + messageOf(rollbackError));
    }
  }
  throw error;
}
`;

function buildApplyRoutesScript(payload: unknown): string {
  return `
${WAIT_LIST_HELPER}
${PCB_COMMAND_GROUP_HELPER}
${PCB_COPPER_WRITE_HELPER}
const { tracks, vias, save, clearExisting } = ${JSON.stringify(payload)};
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) {
  throw new Error("工程中未找到 PCB 文档");
}
const tabId = await openAndActivateDoc(pcbs[0].uuid, 3);
if (!tabId) {
  throw new Error("目标 PCB 文档多次打开仍未就绪，已停止写入；请确认嘉立创EDA客户端已打开该工程 PCB 图页后重试");
}
await new Promise((r) => setTimeout(r, 800));
const groupId = await beginGroup("LinEDA_ApplyRoutes");
let groupOpen = true;
let committed = false;
let saved = false;
const primitiveIds = [];
try {
  if (clearExisting) await requireSuccess("clearRouting", document.clearRouting);
  // 先放置跨层节点，再接入已按交点拆分的铜线。
  for (const v of vias) primitiveIds.push(await createVia(v));
  for (const t of tracks) primitiveIds.push(await createTrack(t));
  // 个别走线未被客户端写入时保留其余走线，由调用方按剩余缺口继续处理
  const unconfirmed = await verifyCopper(tracks, vias, true);
  if (save) {
    await commitGroup(groupId);
    committed = true;
  }
  else await rollbackGroup(groupId);
  groupOpen = false;
  if (save) {
    if (
      eda.pcb_PrimitivePour &&
      typeof eda.pcb_PrimitivePour.getAll === "function" &&
      typeof eda.pcb_PrimitivePour.rebuildAllCopperRegions === "function"
    ) {
      const existingPours = await eda.pcb_PrimitivePour.getAll().catch(() => []);
      if (Array.isArray(existingPours) && existingPours.length > 0) {
        await eda.pcb_PrimitivePour.rebuildAllCopperRegions().catch(() => {});
      }
    }
    await requireSuccess("save", document.save);
    await waitForPcbPersist();
    saved = true;
  }
  let clientMissingTracks;
  if (saved) {
    try {
      const current = await readTracks();
      clientMissingTracks = tracks.filter((t) => !isRouteTrackCovered(t, current)).length;
    } catch { /* 保存后诊断失败时仍须回读磁盘，不能重放已提交的写入 */ }
  }
  return { tracks: tracks.length, vias: vias.length, committed, saved, primitiveIds, unconfirmed, clientMissingTracks, errors: [] };
} catch (error) {
  // 出错不再整批回滚：已成功写入的走线保留并提交，由调用方按剩余飞线继续补线。
  // 试画（save=false）与清空重布（clearExisting）除外：这两种情况失败时恢复到写入前的状态。
  // 需要放弃整批时由调用方显式撤销（eda_pcb_transaction action='undo'）。
  if (groupOpen && save && !clearExisting) {
    try {
      await commitGroup(groupId);
      committed = true;
      groupOpen = false;
      if (save) {
        await requireSuccess("save", document.save);
        await waitForPcbPersist();
        saved = true;
      }
      return { rolledBack: false, committed, saved, primitiveIds, errors: [messageOf(error)] };
    } catch (commitError) {
      if (committed) return { committed, saved, errors: [messageOf(error), messageOf(commitError)] };
      try {
        await rollbackGroup(groupId);
        return { rolledBack: true, committed, saved, errors: [messageOf(error) + "；提交已写入部分失败：" + messageOf(commitError)] };
      } catch (rollbackError) {
        throw new Error(messageOf(error) + "；回滚失败，PCB 状态待核对：" + messageOf(rollbackError));
      }
    }
  }
  if (groupOpen) {
    await rollbackGroup(groupId);
    return { rolledBack: true, committed, saved, errors: [messageOf(error)] };
  }
  return { committed, saved, errors: [messageOf(error)] };
}
`;
}

const TO_BASE64_HELPER = `
async function toBase64(data) {
  if (!data) return null;
  if (typeof data === "string") return data;
  if (typeof data.arrayBuffer === "function") {
    const ab = await data.arrayBuffer();
    const bytes = new Uint8Array(ab);
    if (bytes.length === 0) return null;
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
    }
    return btoa(bin);
  }
  return null;
}
`;

const CLIENT_PCB_DRC_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) throw new Error("工程中未找到 PCB 文档");
await openAndActivateDoc(pcbs[0].uuid, 3);
await new Promise((r) => setTimeout(r, 900));
if (!eda.pcb_Drc) throw new Error("当前客户端未暴露 eda.pcb_Drc API");
let res = null;
if (typeof eda.pcb_Drc.checkDetailed === "function") {
  res = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
} else if (typeof eda.pcb_Drc.check === "function") {
  const passed = await eda.pcb_Drc.check(false, false, true);
  const cached = typeof eda.pcb_Drc.getDrcResult === "function" ? await eda.pcb_Drc.getDrcResult().catch(() => null) : null;
  res = Array.isArray(cached) ? { list: cached } : cached && typeof cached === "object" ? cached : {};
  if (typeof passed === "boolean") res = { ...res, passed };
}
return res;
`;

const CLIENT_PCB_DFM_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) throw new Error("工程中未找到 PCB 文档");
await openAndActivateDoc(pcbs[0].uuid, 3);
await new Promise((r) => setTimeout(r, 900));
if (!eda.pcb_Dfm) {
  return { available: false, issues: [], failedItems: 0, warnings: ["当前客户端未暴露 eda.pcb_Dfm API"] };
}
let available = true;
let availReason = "";
if (typeof eda.pcb_Dfm.getDfmAvailability === "function") {
  const av = await eda.pcb_Dfm.getDfmAvailability().catch(() => null);
  if (av && typeof av === "object" && av.available === false) {
    available = false;
    availReason = String(av.reason || av.message || "DFM 检查当前不可用");
  } else if (av === false) {
    available = false;
    availReason = "DFM 检查当前不可用";
  }
}
if (!available) {
  return { available: false, issues: [], failedItems: 0, warnings: [availReason] };
}
const rules = __CLI__.args && Array.isArray(__CLI__.args.rules) && __CLI__.args.rules.length > 0 ? __CLI__.args.rules : undefined;
const result = await eda.pcb_Dfm.checkDfm(rules ? { rules } : undefined);
return { available: true, ...(result && typeof result === "object" ? result : {}) };
`;

const CLIENT_PCB_STACKUP_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) throw new Error("工程中未找到 PCB 文档");
await openAndActivateDoc(pcbs[0].uuid, 3);
await new Promise((r) => setTimeout(r, 800));
if (!eda.pcb_Layer) throw new Error("当前客户端未暴露 eda.pcb_Layer API");
const { action = "get", copperLayers } = __CLI__.args || {};
if (action === "configure" && typeof copperLayers === "number") {
  if (typeof eda.pcb_Layer.setTheNumberOfCopperLayers !== "function") {
    throw new Error("当前客户端未暴露 eda.pcb_Layer.setTheNumberOfCopperLayers");
  }
  await eda.pcb_Layer.setTheNumberOfCopperLayers(copperLayers);
  await new Promise((r) => setTimeout(r, 500));
  if (eda.pcb_Document && typeof eda.pcb_Document.save === "function") {
    await eda.pcb_Document.save().catch(() => {});
  }
}
const stackup = typeof eda.pcb_Layer.getStackup === "function" ? await eda.pcb_Layer.getStackup().catch(() => null) : null;
const allLayers = typeof eda.pcb_Layer.getAllLayers === "function" ? await eda.pcb_Layer.getAllLayers().catch(() => []) : [];
const stackupCopper =
  stackup && Array.isArray(stackup.layers)
    ? stackup.layers.filter((l) => {
        const k = String((l && (l.kind || l.type)) || "").toLowerCase();
        return k === "copper" || k.includes("copper") || k.includes("signal") || k.includes("plane");
      }).length
    : 0;
const copperCount = Array.isArray(allLayers)
  ? allLayers.filter((l) => l && l.use === true && typeof l.id === "number" && (l.id === 1 || l.id === 2 || (l.id >= 15 && l.id <= 46))).length
  : undefined;
return {
  action,
  copperLayerCount: stackupCopper || copperCount,
  totalThickness: stackup && typeof stackup.totalThickness === "number" ? stackup.totalThickness : undefined,
  unit: stackup && typeof stackup.unit === "string" ? stackup.unit : undefined,
  layers: stackup && Array.isArray(stackup.layers) ? stackup.layers : allLayers
};
`;

const CLIENT_PCB_FANOUT_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) throw new Error("工程中未找到 PCB 文档");
await openAndActivateDoc(pcbs[0].uuid, 3);
await new Promise((r) => setTimeout(r, 800));
if (!eda.pcb_Document || typeof eda.pcb_Document.fanout !== "function") {
  throw new Error("当前客户端未暴露 eda.pcb_Document.fanout API");
}
const {
  refs = [],
  bgaFanoutDirect = "45",
  fanoutOuter2Rows = false,
  trackWidthMil,
  viaHoleMil,
  viaOuterMil,
  save = true
} = __CLI__.args || {};
const allComps = eda.pcb_PrimitiveComponent && typeof eda.pcb_PrimitiveComponent.getAll === "function"
  ? await eda.pcb_PrimitiveComponent.getAll().catch(() => [])
  : [];
const wantSet = new Set(Array.isArray(refs) ? refs.map((r) => String(r).trim()).filter(Boolean) : []);
const targetIds = [];
const targetRefs = [];
for (const c of allComps || []) {
  const id = c && typeof c.getState_PrimitiveId === "function" ? c.getState_PrimitiveId() : null;
  const des = c && typeof c.getState_Designator === "function" ? String(c.getState_Designator() || "") : "";
  if (!id) continue;
  if (wantSet.size > 0) {
    if (wantSet.has(des)) {
      targetIds.push(id);
      targetRefs.push(des);
    }
  } else {
    const pins = eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId
      ? await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id).catch(() => [])
      : [];
    if (Array.isArray(pins) && pins.length >= 8) {
      targetIds.push(id);
      targetRefs.push(des || id);
    }
  }
}
if (targetIds.length === 0) {
  return { accepted: false, targetRefs: [], message: "未匹配到需要扇出的器件（请通过 refs 显式指定位号，或确认 PCB 中存在 >=8 引脚的多脚 IC）" };
}
const fanoutOpts = {
  componentIds: targetIds,
  fanoutType: "BGA",
  operationType: "Add",
  bgaFanoutDirect,
  fanoutOuter2Rows: Boolean(fanoutOuter2Rows),
  ...(typeof trackWidthMil === "number" ? { track: { widthRuleType: "Custom", width: trackWidthMil } } : {}),
  ...(typeof viaHoleMil === "number" || typeof viaOuterMil === "number"
    ? {
        via: {
          type: "Through",
          sizeType: "Custom",
          ...(typeof viaHoleMil === "number" ? { insideDiameter: viaHoleMil } : {}),
          ...(typeof viaOuterMil === "number" ? { outsideDiameter: viaOuterMil } : {})
        }
      }
    : {})
};
const res = await eda.pcb_Document.fanout(fanoutOpts);
if (res && res.jobId && typeof eda.pcb_Document.getAutoJobStatus === "function") {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const st = await eda.pcb_Document.getAutoJobStatus(res.jobId).catch(() => null);
    if (!st || st.state === "SUCCEEDED" || st.state === "COMPLETED" || st.state === "DONE" || st.state === "FAILED" || st.state === "CANCELLED") {
      break;
    }
    await new Promise((r) => setTimeout(r, 800));
  }
}
if (save !== false && typeof eda.pcb_Document.save === "function") {
  await eda.pcb_Document.save().catch(() => {});
}
return {
  accepted: Boolean(res && res.accepted !== false),
  jobId: res && res.jobId ? String(res.jobId) : undefined,
  targetRefs
};
`;

const CLIENT_PCB_RATLINES_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) throw new Error("工程中未找到 PCB 文档");
await openAndActivateDoc(pcbs[0].uuid, 3);
await new Promise((r) => setTimeout(r, 800));
if (!eda.pcb_Document || typeof eda.pcb_Document.getRatlines !== "function") {
  throw new Error("当前客户端未暴露 eda.pcb_Document.getRatlines API");
}
const { net, limit = 200 } = __CLI__.args || {};
const rl = await eda.pcb_Document.getRatlines({
  ...(net ? { net } : {}),
  limit
});
if (!Array.isArray(rl) && !(rl && Array.isArray(rl.items))) throw new Error("客户端未返回有效飞线列表");
if (rl.total !== undefined && !Number.isSafeInteger(rl.total)) throw new Error("客户端飞线数量无效");
const items = Array.isArray(rl) ? rl : rl.items;
const total = rl && typeof rl.total === "number" ? rl.total : items.length;
const hasMore = Boolean(rl.hasMore) || total > Math.min(items.length, limit);
const unroutedSet = new Set();
for (const it of items) {
  if (it && typeof it.net === "string" && it.net.trim()) unroutedSet.add(it.net.trim());
  else if (it && typeof it.netName === "string" && it.netName.trim()) unroutedSet.add(it.netName.trim());
}
const netLengths = {};
if (eda.pcb_Net && typeof eda.pcb_Net.getNetLength === "function") {
  const queryNets = net ? [net] : Array.from(unroutedSet).slice(0, 20);
  for (const n of queryNets) {
    const len = await eda.pcb_Net.getNetLength(n).catch(() => null);
    if (typeof len === "number" && Number.isFinite(len)) netLengths[n] = len;
  }
}
return { total, hasMore, unroutedNets: Array.from(unroutedSet), netLengths, items: items.slice(0, limit) };
`;

const CLIENT_SCH_EDIT_COMPONENT_SCRIPT = `
${WAIT_LIST_HELPER}
const req = __CLI__.args || {};
const schs = await waitList(() => eda.dmt_Schematic.getAllSchematicsInfo());
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
if (!schs.length || !pages.length) throw new Error("工程中未找到原理图或图页");
const sch = schs[0];
const projectId = sch.parentProjectUuid;
const page = req.pageName ? pages.find((p) => p.name === req.pageName) : pages[0];
if (!page) throw new Error("未找到指定原理图页 '" + req.pageName + "'");
const tabId = await eda.dmt_EditorControl.openDocument(page.uuid);
if (!tabId || !await eda.dmt_EditorControl.waitForDocumentReady(tabId)) {
  throw new Error("原理图页面未就绪：" + page.name);
}
async function saveSchematicEdit() {
  if (eda.sch_SourceDocument && typeof eda.sch_SourceDocument.waitForPersistReady === "function") {
    await eda.sch_SourceDocument.waitForPersistReady();
  }
  if (await eda.sch_Document.save() === false) throw new Error("原理图原地修改后保存返回 false");
}
if (!eda.sch_SourcePrimitiveComponent || typeof eda.sch_SourcePrimitiveComponent.get !== "function") {
  throw new Error("当前客户端未暴露 eda.sch_SourcePrimitiveComponent Source API");
}
const got = await eda.sch_SourcePrimitiveComponent.get({
  projectId,
  schematicName: sch.name,
  pageName: page.name,
  designator: req.designator
});
const detail = got && got.ok !== false ? (got.value || got) : null;
const primitiveId = detail && (detail.primitiveId || detail.id);
if (!primitiveId) {
  throw new Error("未在原理图页 '" + page.name + "' 中找到位号 '" + req.designator + "'");
}
if (req.action === "replace") {
  if (typeof eda.sch_SourcePrimitiveComponent.replace !== "function") {
    throw new Error("当前客户端未暴露 eda.sch_SourcePrimitiveComponent.replace API");
  }
  const sys = await eda.lib_LibrariesList.getSystemLibraryUuid();
  let targetName = req.deviceName || "";
  let targetLib = sys;
  if (req.lcsc && eda.lib_Device) {
    let found = [];
    if (typeof eda.lib_Device.getByLcscIds === "function") {
      found = await eda.lib_Device.getByLcscIds(req.lcsc, sys, true).catch(() => []);
    }
    if ((!Array.isArray(found) || !found.length) && typeof eda.lib_Device.searchByProperties === "function") {
      found = await eda.lib_Device.searchByProperties({ supplierId: req.lcsc }, sys).catch(() => []);
    }
    if (Array.isArray(found) && found.length > 0 && found[0]) {
      targetName = found[0].name || targetName;
      targetLib = found[0].libraryUuid || sys;
    }
  }
  if (!targetName) {
    throw new Error("未能在官方库解析到目标替换器件（lcsc=" + String(req.lcsc || "") + ", deviceName=" + String(req.deviceName || "") + "）");
  }
  const rep = await eda.sch_SourcePrimitiveComponent.replace({
    projectId,
    schematicName: sch.name,
    pageName: page.name,
    primitiveId,
    libraryUuid: targetLib,
    name: targetName
  });
  if (!rep || rep.ok === false) {
    throw new Error("replace 失败: " + String(rep && rep.error ? rep.error.message || rep.error : "unknown"));
  }
  await saveSchematicEdit();
  return { ok: true, action: "replace", designator: req.designator, primitiveId, targetDevice: targetName };
}
const updPayload = {
  projectId,
  schematicName: sch.name,
  pageName: page.name,
  primitiveId,
  ...(typeof req.x === "number" ? { x: req.x } : {}),
  ...(typeof req.y === "number" ? { y: req.y } : {}),
  ...(typeof req.rotation === "number" ? { rotation: req.rotation } : {}),
  ...(typeof req.mirror === "boolean" ? { mirror: req.mirror } : {}),
  ...(req.newDesignator ? { designator: req.newDesignator } : {})
};
const upd = await eda.sch_SourcePrimitiveComponent.update(updPayload);
if (!upd || upd.ok === false) {
  throw new Error("update 失败: " + String(upd && upd.error ? upd.error.message || upd.error : "unknown"));
}
await saveSchematicEdit();
return { ok: true, action: "update", designator: req.newDesignator || req.designator, primitiveId };
`;

const CLIENT_SCH_AUTO_LAYOUT_SCRIPT = `
${WAIT_LIST_HELPER}
const req = __CLI__.args || {};
const schs = await waitList(() => eda.dmt_Schematic.getAllSchematicsInfo());
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
if (!schs.length || !pages.length) throw new Error("工程中未找到原理图或图页");
const sch = schs[0];
const page = req.pageName ? (pages.find((p) => p.name === req.pageName) || pages[0]) : pages[0];
const projectId = sch.parentProjectUuid;

if (req.action === "list_groups") {
  if (!eda.sch_SourceDocument || typeof eda.sch_SourceDocument.getFunctionGroups !== "function") {
    throw new Error("当前客户端未暴露 sch_SourceDocument.getFunctionGroups API");
  }
  const r = await eda.sch_SourceDocument.getFunctionGroups({
    projectId,
    schematicName: sch.name,
    pageName: page.name
  });
  const groups = r && r.ok !== false && Array.isArray(r.value) ? r.value : Array.isArray(r) ? r : [];
  return { ok: true, action: "list_groups", groups };
}

if (req.action === "transform_group") {
  if (!eda.sch_SourceDocument || typeof eda.sch_SourceDocument.transformFunctionGroup !== "function") {
    throw new Error("当前客户端未暴露 sch_SourceDocument.transformFunctionGroup API");
  }
  const r = await eda.sch_SourceDocument.transformFunctionGroup({
    projectId,
    schematicName: sch.name,
    pageName: page.name,
    groupId: req.groupId,
    ...(typeof req.dx === "number" ? { dx: req.dx } : {}),
    ...(typeof req.dy === "number" ? { dy: req.dy } : {}),
    ...(typeof req.rotation === "number" ? { rotation: req.rotation } : {})
  });
  if (!r || r.ok === false) {
    throw new Error("transformFunctionGroup 失败: " + String(r && r.error ? r.error.message || r.error : "unknown"));
  }
  if (typeof eda.sch_SourceDocument.waitForPersistReady === "function") {
    await eda.sch_SourceDocument.waitForPersistReady().catch(() => {});
  }
  if (req.save !== false) await eda.sch_Document.save().catch(() => {});
  return { ok: true, action: "transform_group", movedMembers: r.value && typeof r.value.count === "number" ? r.value.count : undefined };
}

await openAndActivateDoc(page.uuid, 1);
await new Promise((r) => setTimeout(r, 700));
if (req.action === "auto_layout" || req.action === "both") {
  if (!eda.sch_Document || typeof eda.sch_Document.autoLayout !== "function") {
    throw new Error("当前客户端未暴露 sch_Document.autoLayout API");
  }
  await eda.sch_Document.autoLayout();
  await new Promise((r) => setTimeout(r, 600));
}
if (req.action === "auto_routing" || req.action === "both") {
  if (!eda.sch_Document || typeof eda.sch_Document.autoRouting !== "function") {
    throw new Error("当前客户端未暴露 sch_Document.autoRouting API");
  }
  await eda.sch_Document.autoRouting();
  await new Promise((r) => setTimeout(r, 600));
}
if (req.save !== false && eda.sch_Document && typeof eda.sch_Document.save === "function") {
  await eda.sch_Document.save().catch(() => {});
}
return { ok: true, action: req.action };
`;

const CLIENT_PCB_AUTO_LAYOUT_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (!pcbs.length) throw new Error("工程中未找到 PCB 文档");
await openAndActivateDoc(pcbs[0].uuid, 3);
await new Promise((r) => setTimeout(r, 900));
const { save = true, timeoutMs = 120000 } = __CLI__.args || {};
let jobId = undefined;
if (eda.pcb_Document && typeof eda.pcb_Document.startAutoLayout === "function") {
  const handle = await eda.pcb_Document.startAutoLayout();
  jobId = handle && handle.jobId ? String(handle.jobId) : undefined;
  if (jobId && typeof eda.pcb_Document.getAutoJobStatus === "function") {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const st = await eda.pcb_Document.getAutoJobStatus(jobId).catch(() => null);
      if (!st || st.state === "SUCCEEDED" || st.state === "COMPLETED" || st.state === "DONE" || st.state === "FAILED" || st.state === "CANCELLED") {
        break;
      }
      await new Promise((r) => setTimeout(r, 800));
    }
  }
} else if (eda.pcb_Document && typeof eda.pcb_Document.autoLayout === "function") {
  await eda.pcb_Document.autoLayout();
} else {
  throw new Error("当前客户端未暴露 pcb_Document.startAutoLayout / autoLayout API");
}
await new Promise((r) => setTimeout(r, 600));
if (save !== false && typeof eda.pcb_Document.save === "function") {
  await eda.pcb_Document.save().catch(() => {});
}
return { ok: true, saved: save !== false, ...(jobId ? { jobId } : {}) };
`;

const CLIENT_PCB_TRANSACTION_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (!pcbs.length) throw new Error("工程中未找到 PCB 文档");
const tabId = await openAndActivateDoc(pcbs[0].uuid, 3);
if (!tabId) {
  throw new Error("目标 PCB 文档多次打开仍未就绪，已停止写入；请确认嘉立创EDA客户端已打开该工程 PCB 图页后重试");
}
const { action = "execute", name = "LinEDA_Tx", operations = [], rollbackOnError = true, save = true } = __CLI__.args || {};
${PCB_COMMAND_GROUP_HELPER}
${PCB_COPPER_WRITE_HELPER}

async function readForDeletion(api) {
  if (typeof api?.getAll !== "function" || typeof api.delete !== "function") {
    throw new Error("当前客户端无法核对并删除目标图元");
  }
  const items = await api.getAll();
  if (!Array.isArray(items) || items.some((item) => !item?.getState_PrimitiveId?.())) {
    throw new Error("客户端未返回有效图元列表，未执行删除");
  }
  return items;
}

const errors = [];
let appliedCount = 0;
const appliedIndexes = [];
const primitiveIds = [];
const tracks = [];
const vias = [];
let rolledBack = false;
let rollbackConfirmed = false;
let rollbackExpected;
let rollbackActual;
let committed = false;
let saved = false;
if (action === "undo" || action === "redo") {
  const method = action === "undo" ? "undoLastCommandGroup" : "redoLastCommandGroup";
  try {
    await requireSuccess(method, document?.[method]);
    committed = true;
    appliedCount = 1;
    if (save !== false) {
      await requireSuccess("save", document.save);
      await waitForPcbPersist();
      saved = true;
    }
  } catch (error) {
    errors.push(messageOf(error));
  }
  return { ok: errors.length === 0, action, appliedCount, rolledBack, committed, saved, errors };
}
const allComps = eda.pcb_PrimitiveComponent && typeof eda.pcb_PrimitiveComponent.getAll === "function"
  ? await eda.pcb_PrimitiveComponent.getAll().catch(() => [])
  : [];
const compIdByRef = new Map();
for (const c of allComps || []) {
  const id = c && typeof c.getState_PrimitiveId === "function" ? c.getState_PrimitiveId() : null;
  const des = c && typeof c.getState_Designator === "function" ? String(c.getState_Designator() || "") : "";
  if (id && des) compIdByRef.set(des, id);
}

if (operations.length === 0) throw new Error("execute 至少需要一项 PCB 操作");
rollbackExpected = await readRollbackGeometry(operations);
const groupId = await beginGroup(name);
for (const [index, op] of operations.entries()) {
  try {
    if (op.op === "move_component") {
      const id = compIdByRef.get(op.ref);
      if (!id) throw new Error("未找到 PCB 器件 '" + op.ref + "'");
      const patch = {};
      if (typeof op.xMil === "number") patch.x = op.xMil;
      if (typeof op.yMil === "number") patch.y = op.yMil;
      if (typeof op.angle === "number") patch.rotation = op.angle;
      if (op.layer === "bottom") patch.layer = 2;
      else if (op.layer === "top") patch.layer = 1;
      await requireSuccess("move_component", () => eda.pcb_PrimitiveComponent.modify(id, patch));
    } else if (op.op === "add_track") {
      primitiveIds.push(await createTrack(op));
      tracks.push(op);
    } else if (op.op === "add_via") {
      primitiveIds.push(await createVia(op));
      vias.push(op);
    } else if (op.op === "delete_track" || op.op === "delete_via") {
      const api = op.op === "delete_track" ? eda.pcb_PrimitiveLine : eda.pcb_PrimitiveVia;
      const existing = await readForDeletion(api);
      const live = new Set(existing.map((item) => item.getState_PrimitiveId()));
      const ids = [...new Set(op.ids)];
      const missing = ids.filter((id) => !live.has(id));
      if (!ids.length || missing.length) {
        throw new Error("未找到目标图元 " + missing.slice(0, 3).join(",") + "，先用 eda_geometry_query 核对当前 ID");
      }
      await requireSuccess(op.op, () => api.delete(ids));
    } else if (op.op === "delete_net_routing") {
      const netSet = new Set(op.nets || []);
      const idsForNet = (items) => items.filter((item) => netSet.has(String(item.getState_Net() || "")))
        .map((item) => item.getState_PrimitiveId());
      const lineIds = idsForNet(await readForDeletion(eda.pcb_PrimitiveLine));
      const viaIds = idsForNet(await readForDeletion(eda.pcb_PrimitiveVia));
      if (lineIds.length) {
        await requireSuccess("delete_net_tracks", () => eda.pcb_PrimitiveLine.delete(lineIds));
      }
      if (viaIds.length) {
        await requireSuccess("delete_net_vias", () => eda.pcb_PrimitiveVia.delete(viaIds));
      }
      for (let i = tracks.length - 1; i >= 0; i -= 1) {
        if (netSet.has(tracks[i].net)) tracks.splice(i, 1);
      }
      for (let i = vias.length - 1; i >= 0; i -= 1) {
        if (netSet.has(vias[i].net)) vias.splice(i, 1);
      }
    } else if (op.op === "move_silkscreen") {
      const compId = compIdByRef.get(op.ref);
      if (!compId) throw new Error("未找到 PCB 器件 '" + op.ref + "'");
      if (!eda.pcb_PrimitiveAttribute || typeof eda.pcb_PrimitiveAttribute.getAll !== "function" || typeof eda.pcb_PrimitiveAttribute.modify !== "function") {
        throw new Error("当前客户端未暴露 eda.pcb_PrimitiveAttribute.getAll/modify");
      }
      const attrs = await eda.pcb_PrimitiveAttribute.getAll(compId).catch(() => []);
      const target = (attrs || []).find((a) => a && typeof a.getState_Key === "function" && a.getState_Key() === "Designator");
      if (!target) throw new Error("未找到器件 '" + op.ref + "' 的 Designator 丝印属性");
      const attrPatch = { x: op.xMil, y: op.yMil };
      if (typeof op.angle === "number") attrPatch.rotation = op.angle;
      await requireSuccess("move_silkscreen", () => eda.pcb_PrimitiveAttribute.modify(target.getState_PrimitiveId(), attrPatch));
    } else if (op.op === "clear_routing") {
      await requireSuccess("clearRouting", document.clearRouting);
      tracks.length = 0;
      vias.length = 0;
    } else {
      throw new Error("未知 PCB 事务操作 '" + op.op + "'");
    }
    appliedCount += 1;
    appliedIndexes.push(index);
  } catch (e) {
    errors.push("operations[" + index + "] " + op.op + ": " + messageOf(e));
    if (rollbackOnError) break;
  }
}

if (appliedCount > 0 && (errors.length === 0 || !rollbackOnError)) {
  try {
    // 手动补线时个别走线未被客户端写入，其余走线仍然提交，不整批回滚
    const unconfirmed = await verifyCopper(tracks, vias, true);
    for (const item of unconfirmed) errors.push(item + " 未能写入（可能被焊盘、禁布区或已有铜线阻挡）");
    await commitGroup(groupId);
    committed = true;
  } catch (error) {
    errors.push("提交失败：" + messageOf(error));
  }
}
if (!committed) {
  try {
    await rollbackGroup(groupId);
    rolledBack = true;
    appliedCount = 0;
    await new Promise((r) => setTimeout(r, 350));
    rollbackActual = await readRollbackGeometry(operations);
    rollbackConfirmed = JSON.stringify(rollbackActual) === JSON.stringify(rollbackExpected);
    if (!rollbackConfirmed) errors.push("回滚后画布几何仍有残留，磁盘状态待隔离会话关闭后复核");
  } catch (error) {
    errors.push("回滚失败，PCB 状态待核对：" + messageOf(error));
  }
} else {
  // 若本批事务改动了铜皮/走线/过孔/器件且板上已有铺铜，提交后自动重建铺铜，避免旧铺铜与新走线产生大面积间距违例
  const copperChanged = operations.some((op) =>
    op && (
      op.op === "add_track" ||
      op.op === "add_via" ||
      op.op === "delete_track" ||
      op.op === "delete_via" ||
      op.op === "delete_net_routing" ||
      op.op === "clear_routing" ||
      op.op === "move_component"
    )
  );
  if (
    copperChanged &&
    eda.pcb_PrimitivePour &&
    typeof eda.pcb_PrimitivePour.getAll === "function" &&
    typeof eda.pcb_PrimitivePour.rebuildAllCopperRegions === "function"
  ) {
    const existingPours = await eda.pcb_PrimitivePour.getAll().catch(() => []);
    if (Array.isArray(existingPours) && existingPours.length > 0) {
      await eda.pcb_PrimitivePour.rebuildAllCopperRegions().catch(() => {});
    }
  }
  if (save !== false) {
    try {
      await requireSuccess("save", document.save);
      await waitForPcbPersist();
      saved = true;
    } catch (error) {
      errors.push("已提交命令组，但保存失败：" + messageOf(error));
    }
  }
}
return { ok: committed && errors.length === 0, action: "execute", groupId, appliedCount, appliedIndexes,
  primitiveIds, rolledBack, rollbackConfirmed, rollbackExpected, rollbackActual, committed, saved, errors };
`;

const CLIENT_PCB_IMPORT_EXCHANGE_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (!pcbs.length) throw new Error("工程中未找到 PCB 文档");
await openAndActivateDoc(pcbs[0].uuid, 3);
await new Promise((r) => setTimeout(r, 800));
const { format, filename, contentText, save = true } = __CLI__.args || {};
const mime = format === "ses" ? "text/plain" : "application/json";
const fileObj = new File([String(contentText || "")], String(filename || "import.dat"), { type: mime });
let imported = false;
if (format === "ses") {
  if (typeof eda.pcb_Document.importAutoRouteSesFile !== "function") {
    throw new Error("当前客户端未暴露 pcb_Document.importAutoRouteSesFile");
  }
  imported = Boolean(await eda.pcb_Document.importAutoRouteSesFile(fileObj));
} else if (format === "route_json") {
  if (typeof eda.pcb_Document.importAutoRouteJsonFile !== "function") {
    throw new Error("当前客户端未暴露 pcb_Document.importAutoRouteJsonFile");
  }
  imported = Boolean(await eda.pcb_Document.importAutoRouteJsonFile(fileObj));
} else if (format === "layout_json") {
  if (typeof eda.pcb_Document.importAutoLayoutJsonFile !== "function") {
    throw new Error("当前客户端未暴露 pcb_Document.importAutoLayoutJsonFile");
  }
  imported = Boolean(await eda.pcb_Document.importAutoLayoutJsonFile(fileObj));
} else {
  throw new Error("不支持的导入格式: " + String(format));
}
if (imported && save !== false && typeof eda.pcb_Document.save === "function") {
  await eda.pcb_Document.save().catch(() => {});
}
return { ok: imported, saved: imported && save !== false };
`;

const CLIENT_LIST_SCH_PAGES_SCRIPT = `
${WAIT_LIST_HELPER}
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
const parents = await eda.dmt_Schematic.getAllSchematicsInfo().catch(() => []);
return pages.map(p => ({ name: p.name, uuid: p.uuid,
  schematicName: parents.find(s => s.uuid === (p.parentSchematicUuid || p.schematicUuid))?.name }));
`;

const CLIENT_SCREENSHOT_SCH_PAGE_SCRIPT = `
${WAIT_LIST_HELPER}
${TO_BASE64_HELPER}
const { pageUuid, region, viewport } = __CLI__.args;
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
const p = pages.find(page => page.uuid === pageUuid);
if (!p) throw new Error("未找到目标原理图页 " + pageUuid);
const tabId = await openAndActivateDoc(p.uuid, 1);
if (!tabId) throw new Error("目标原理图页未打开: " + p.name);
if (typeof tabId === "string" && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
  await Promise.race([
    eda.dmt_EditorControl.waitForDocumentReady(tabId),
    new Promise((_, reject) => setTimeout(() => reject(new Error("原理图页渲染超时")), 12000))
  ]);
}
if (eda.sch_Document && typeof eda.sch_Document.waitForAllDocsConsistent === "function") {
  await eda.sch_Document.waitForAllDocsConsistent();
}
if (eda.dmt_SelectControl && typeof eda.dmt_SelectControl.getCurrentDocumentInfo === "function") {
  const active = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (!active || active.uuid !== p.uuid || active.documentType !== 1) throw new Error("目标原理图页未激活: " + p.name);
}
let file;
if (viewport) {
  const tab = typeof tabId === "string" ? tabId : undefined;
  const editor = eda.dmt_EditorControl;
  if (region) {
    if (!await editor.zoomToRegion(region.minX, region.maxX, region.maxY, region.minY, tab)) throw new Error("无法定位指定区域");
  } else if (typeof editor.zoomToAllPrimitives === "function") {
    await editor.zoomToAllPrimitives(tab);
  }
  await new Promise(r => setTimeout(r, 700));
  file = await editor.getCurrentRenderedAreaImage(tab);
} else if (region) {
  if (typeof eda.sch_Document?.renderRegion !== "function") throw new Error("当前客户端不支持 renderRegion");
  const schs = await waitList(() => eda.dmt_Schematic.getAllSchematicsInfo());
  const parent = p.parentSchematicUuid || p.schematicUuid;
  const sch = parent ? schs.find(s => s.uuid === parent) : schs.length === 1 ? schs[0] : undefined;
  if (!sch) throw new Error("无法确定图页所属原理图");
  const result = await eda.sch_Document.renderRegion({
    projectId: sch.parentProjectUuid, schematicName: sch.name, pageName: p.name,
    region, width: 1800, format: "png"
  });
  if (!result?.ok) throw new Error(result?.error?.message || "区域渲染失败");
  file = result.value;
} else {
  file = await eda.sch_ManufactureData.getPngFile(p.name, { width: 2400 }).catch(() => null)
    ?? await eda.sch_ManufactureData.getPngFile(p.name);
}
if (typeof eda.dmt_SelectControl?.getCurrentDocumentInfo === "function") {
  const active = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (active?.uuid !== p.uuid || active.documentType !== 1) throw new Error("截图期间图页发生切换");
}
const base64 = await toBase64(file);
if (!base64) throw new Error("客户端未返回图像数据");
return { captured: [{ kind: "sch", title: p.name, pageUuid: p.uuid, base64 }] };
`;

const CLIENT_SCREENSHOT_PCB_SCRIPT = `
${WAIT_LIST_HELPER}
${TO_BASE64_HELPER}
const { region } = __CLI__.args || {};
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (!pcbs.length) throw new Error("工程中未找到 PCB 文档");
const b = pcbs[0];
const tabId = await openAndActivateDoc(b.uuid, 3);
await new Promise((r) => setTimeout(r, 800));
if (
  region &&
  typeof region.minX === "number" &&
  eda.dmt_EditorControl &&
  typeof eda.dmt_EditorControl.zoomToRegion === "function"
) {
  await eda.dmt_EditorControl.zoomToRegion(region.minX, region.maxX, region.maxY, region.minY, typeof tabId === "string" ? tabId : undefined).catch(() => {});
} else if (eda.pcb_Document && typeof eda.pcb_Document.zoomToBoardOutline === "function") {
  await eda.pcb_Document.zoomToBoardOutline().catch(() => {});
}
await new Promise((r) => setTimeout(r, 700));
const img = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(typeof tabId === "string" ? tabId : undefined).catch(() => null);
const imgData = await toBase64(img);
return { captured: [{ kind: "pcb", title: (b.name || "pcb") + (region ? "_region" : ""), base64: imgData }] };
`;

const CLIENT_SCREENSHOT_PCB_PREVIEW_SCRIPT = `
${WAIT_LIST_HELPER}
${TO_BASE64_HELPER}
const { mode = "pcb_2d", views3d = ["top", "iso"] } = __CLI__.args || {};
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (!pcbs.length) throw new Error("工程中未找到 PCB 文档");
const b = pcbs[0];
const captured = [];
if (mode === "pcb_2d") {
  if (!eda.dmt_EditorControl || typeof eda.dmt_EditorControl.openPcb2DPreview !== "function") {
    throw new Error("当前客户端未暴露 openPcb2DPreview API");
  }
  const tabId = await eda.dmt_EditorControl.openPcb2DPreview(b.uuid);
  if (tabId && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    await Promise.race([eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {}), new Promise((r) => setTimeout(r, 15_000))]);
  }
  await new Promise((r) => setTimeout(r, 1500));
  const img = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(typeof tabId === "string" ? tabId : undefined).catch(() => null);
  const b64 = await toBase64(img);
  if (b64) captured.push({ kind: "pcb_2d", title: (b.name || "pcb") + "_2d", base64: b64 });
} else if (mode === "pcb_3d") {
  if (!eda.dmt_EditorControl || typeof eda.dmt_EditorControl.openPcb3DPreview !== "function") {
    throw new Error("当前客户端未暴露 openPcb3DPreview API");
  }
  const tabId = await eda.dmt_EditorControl.openPcb3DPreview(b.uuid);
  if (tabId && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    await Promise.race([eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {}), new Promise((r) => setTimeout(r, 18_000))]);
  }
  await new Promise((r) => setTimeout(r, 2000));
  const baseCam = eda.pcb_3DPreview && typeof eda.pcb_3DPreview.getCamera === "function"
    ? await eda.pcb_3DPreview.getCamera().catch(() => null)
    : null;
  const target = (baseCam && baseCam.target) || { x: 0, y: 0, z: 0 };
  const basePos = (baseCam && baseCam.position) || { x: 0, y: 0, z: 200 };
  const dist = Math.max(50, Math.hypot(basePos.x - target.x, basePos.y - target.y, basePos.z - target.z));
  for (const view of Array.isArray(views3d) && views3d.length > 0 ? views3d : ["top"]) {
    if (eda.pcb_3DPreview && typeof eda.pcb_3DPreview.setCamera === "function") {
      if (view === "top") {
        await eda.pcb_3DPreview.setCamera({ target, position: { x: target.x, y: target.y, z: target.z + dist }, up: { x: 0, y: 1, z: 0 } }).catch(() => {});
      } else if (view === "bottom") {
        await eda.pcb_3DPreview.setCamera({ target, position: { x: target.x, y: target.y, z: target.z - dist }, up: { x: 0, y: 1, z: 0 } }).catch(() => {});
      } else {
        await eda.pcb_3DPreview.setCamera({ target, position: { x: target.x + dist * 0.55, y: target.y - dist * 0.65, z: target.z + dist * 0.65 }, up: { x: 0, y: 0, z: 1 } }).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 900));
    }
    const img = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(typeof tabId === "string" ? tabId : undefined).catch(() => null);
    const b64 = await toBase64(img);
    if (b64) captured.push({ kind: "pcb_3d", title: (b.name || "pcb") + "_3d_" + String(view), base64: b64 });
  }
}
return { captured };
`;

const CLIENT_EXPORT_MFG_SCRIPT = `
${WAIT_LIST_HELPER}
${TO_BASE64_HELPER}
const {
  includeGerber,
  includeBom,
  includeCpl,
  includeSchPdf,
  includeSchSvg,
  includePcbPdf,
  includeStep3d,
  includeIbom,
  includeDsn,
  includeOdb,
  includeIpcD356A
} = __CLI__.args;
const items = [];
const errors = [];
const INLINE_BUDGET = 4_500_000;
let inlineUsed = 0;
const chunkStore = (globalThis.__LINEDA_MFG_CHUNKS__ = globalThis.__LINEDA_MFG_CHUNKS__ || {});
let chunkSeq = 0;

const captureFile = async (key, defaultFilename, fn) => {
  try {
    const file = await fn();
    const base64 = await toBase64(file);
    if (!base64) {
      errors.push(key + ": 客户端返回空文件数据");
      return;
    }
    const rawName = file && typeof file === "object" && typeof file.name === "string" && file.name.trim() ? file.name.trim() : "";
    const ext = rawName && rawName.includes(".") ? rawName.slice(rawName.lastIndexOf(".")).toLowerCase() : "";
    const filename = ext && !defaultFilename.endsWith(ext)
      ? defaultFilename.replace(/\\.[^.]+$/, "") + ext
      : defaultFilename;
    if (inlineUsed + base64.length <= INLINE_BUDGET) {
      inlineUsed += base64.length;
      items.push({ key, filename, base64 });
    } else {
      chunkSeq += 1;
      const chunkId = "mfg_" + Date.now() + "_" + chunkSeq;
      chunkStore[chunkId] = base64;
      items.push({ key, filename, chunkId, totalLength: base64.length });
    }
  } catch (e) {
    errors.push(key + ": " + String((e && e.message) || e));
  }
};

const needPcb = Boolean(includeGerber || includeBom || includeCpl || includePcbPdf || includeStep3d || includeIbom || includeDsn || includeOdb || includeIpcD356A);
if (needPcb) {
  const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
  if (pcbs.length === 0) {
    errors.push("pcb: 工程中未找到 PCB 文档");
  } else {
    await openAndActivateDoc(pcbs[0].uuid, 3);
    await new Promise((r) => setTimeout(r, 800));
    if (includeGerber && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getGerberFile === "function") {
      await captureFile("gerber", "gerber.zip", () => eda.pcb_ManufactureData.getGerberFile("gerber"));
    }
    if (includeBom && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getBomFile === "function") {
      await captureFile("bom", "bom.csv", async () => {
        try {
          const csvFile = await eda.pcb_ManufactureData.getBomFile("bom", "csv");
          if (csvFile) return csvFile;
        } catch {}
        return eda.pcb_ManufactureData.getBomFile("bom", "xlsx");
      });
    }
    if (includeCpl && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getPickAndPlaceFile === "function") {
      await captureFile("cpl", "cpl.csv", async () => {
        try {
          const csvFile = await eda.pcb_ManufactureData.getPickAndPlaceFile("cpl", "csv");
          if (csvFile) return csvFile;
        } catch {}
        return eda.pcb_ManufactureData.getPickAndPlaceFile("cpl", "xlsx");
      });
    }
    if (includePcbPdf && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getPdfFile === "function") {
      await captureFile("pcbPdf", "pcb_layout.pdf", () => eda.pcb_ManufactureData.getPdfFile("pcb_layout", "paged"));
    }
    if (includeStep3d && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.get3DFile === "function") {
      await captureFile("step3d", "board_3d.step", () => eda.pcb_ManufactureData.get3DFile("board_3d", "step"));
    }
    if (includeIbom && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getInteractiveBomFile === "function") {
      await captureFile("ibom", "ibom.html", () => eda.pcb_ManufactureData.getInteractiveBomFile("ibom"));
    }
    if (includeDsn && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getDsnFile === "function") {
      await captureFile("dsn", "board.dsn", () => eda.pcb_ManufactureData.getDsnFile("board"));
    }
    if (includeOdb && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getOpenDatabaseDoublePlusFile === "function") {
      await captureFile("odb", "odb_plus_plus.zip", () => eda.pcb_ManufactureData.getOpenDatabaseDoublePlusFile("odb_plus_plus"));
    }
    if (includeIpcD356A && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getIpcD356AFile === "function") {
      await captureFile("ipcD356A", "ipc_d_356a.ipc", () => eda.pcb_ManufactureData.getIpcD356AFile("ipc_d_356a"));
    }
  }
}

const needSch = Boolean(includeSchPdf || includeSchSvg);
if (needSch) {
  const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
  if (pages.length === 0) {
    errors.push("sch: 工程中未找到原理图页");
  } else {
    await openAndActivateDoc(pages[0].uuid, 1);
    if (eda.sch_Document && typeof eda.sch_Document.waitForAllDocsConsistent === "function") {
      await eda.sch_Document.waitForAllDocsConsistent().catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 600));
    if (includeSchPdf && eda.sch_ManufactureData && typeof eda.sch_ManufactureData.getExportDocumentFile === "function") {
      await captureFile("schPdf", "schematic.pdf", () =>
        eda.sch_ManufactureData.getExportDocumentFile("schematic", "PDF", undefined, "All Schematic")
      );
    }
    if (includeSchSvg && eda.sch_ManufactureData && typeof eda.sch_ManufactureData.getSvgFile === "function") {
      await captureFile("schSvg", "schematic_svg.svg", () =>
        eda.sch_ManufactureData.getSvgFile("schematic_svg")
      );
    }
  }
}
return { items, errors };
`;

const CLIENT_READ_EXPORT_CHUNK_SCRIPT = `
const { chunkId, offset, length, release } = __CLI__.args;
const store = globalThis.__LINEDA_MFG_CHUNKS__ || {};
const data = typeof store[chunkId] === "string" ? store[chunkId] : "";
const slice = data.slice(offset || 0, (offset || 0) + (length || 4_000_000));
if (release) {
  delete store[chunkId];
}
return { slice, totalLength: data.length };
`;

function csvEscape(val: string): string {
  if (/[",\r\n]/.test(val)) {
    return `"${val.replaceAll('"', '""')}"`;
  }
  return val;
}

async function publishExportFile(outDir: string, name: string, content: Buffer | string): Promise<string> {
  const path = await resolveSafeWritePath(outDir, name);
  const pending = await resolveSafeWritePath(outDir, `.lineda-export-${randomBytes(8).toString("hex")}`);
  try {
    await writeFile(pending, content, { flag: "wx" });
    await rename(pending, path);
    return path;
  } finally {
    await unlink(pending).catch(() => {});
  }
}

function parseDelimitedRow(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === "\"") {
        if (line[i + 1] === "\"") {
          cur += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === "\"") {
      inQuotes = true;
    } else if (ch === delimiter) {
      cells.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

/** 解析嘉立创客户端导出的 UTF-8 BOM（TSV/CSV），检出 0 库存或未返回库存的器件并输出投产前库存预警 */
export function parseExportedBomStock(csvText: string): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  const cleaned = csvText.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) return out;
  const headerLine = lines[0]!;
  const delimiter = headerLine.includes("\t") ? "\t" : ",";
  const headers = parseDelimitedRow(headerLine, delimiter).map((h) => h.trim());
  const stockCol = headers.findIndex((h) => /^(lcsc\s*stock|stock|库存)$/i.test(h));
  const partCol = headers.findIndex((h) => /^(supplier\s*part|lcsc(\s*part)?|立创编号)$/i.test(h));
  if (stockCol < 0 || partCol < 0) return out;
  for (let i = 1; i < lines.length; i += 1) {
    const cells = parseDelimitedRow(lines[i]!, delimiter);
    const part = (cells[partCol] ?? "").trim().toUpperCase();
    const stockRaw = (cells[stockCol] ?? "").trim().replace(/,/g, "");
    if (!/^C\d{3,}$/.test(part) || !/^\d+(\.\d+)?$/.test(stockRaw)) continue;
    const stock = Math.floor(Number(stockRaw));
    if (Number.isFinite(stock) && stock >= 0) {
      out.set(part, stock);
    }
  }
  return out;
}

export function auditExportedBomStock(csvText: string): readonly string[] {
  const cleaned = csvText.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) return [];
  const headerLine = lines[0]!;
  const delimiter = headerLine.includes("\t") ? "\t" : ",";
  const headers = parseDelimitedRow(headerLine, delimiter).map((h) => h.trim());
  const findCol = (re: RegExp): number => headers.findIndex((h) => re.test(h));
  const stockCol = findCol(/^(lcsc\s*stock|stock|库存)$/i);
  if (stockCol < 0) return [];
  const designatorCol = findCol(/^(designator|位号)$/i);
  const commentCol = findCol(/^(comment|value|device|name)$/i);
  const partCol = findCol(/^(supplier\s*part|lcsc(\s*part)?|立创编号)$/i);
  const addBomCol = findCol(/^add\s*into\s*bom$/i);

  const zeroStock: string[] = [];
  const unknownStock: string[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = parseDelimitedRow(lines[i]!, delimiter);
    if (addBomCol >= 0) {
      const addVal = (cells[addBomCol] ?? "").trim().toLowerCase();
      if (addVal === "no" || addVal === "false" || addVal === "0") continue;
    }
    const designator = (designatorCol >= 0 ? cells[designatorCol] : "")?.trim() ?? "";
    const comment = (commentCol >= 0 ? cells[commentCol] : "")?.trim() ?? "";
    const part = (partCol >= 0 ? cells[partCol] : "")?.trim() ?? "";
    if (!designator && !comment && !part) continue;
    const stockRaw = (cells[stockCol] ?? "").trim();
    const meta = [comment, part].filter((s) => s !== "").join(", ");
    const label = designator ? (meta ? `${designator} (${meta})` : designator) : meta;
    if (stockRaw === "") {
      unknownStock.push(label);
    } else if (/^-?\d+(\.\d+)?$/.test(stockRaw) && Number(stockRaw) <= 0) {
      zeroStock.push(label);
    }
  }
  const out: string[] = [];
  if (zeroStock.length > 0) {
    out.push(`BOM 库存预警（0 库存，投产前请替换现货基础库料）：${zeroStock.join("、")}`);
  }
  if (unknownStock.length > 0) {
    out.push(`BOM 库存未返回（请核对立创商城现货与停产状态）：${unknownStock.join("、")}`);
  }
  return out;
}

function manufacturingSubdir(kind: string): string {
  if (kind === "bom" || kind === "ibom") return "bom";
  return drawingExportDir(kind === "schPdf" || kind === "schSvg" ? "sch" : "pcb");
}

export function createEdaManufactureService(
  workspaceRoot: string,
  cli: JlcCliService,
  eprj3: Eprj3EngineService
): EdaManufactureService {
  // 持久化经 eda_pcb_rules 配置的线宽/间距规则与待核对布线回执，支持跨进程中断恢复
  const routeState = createRouteStateStore(workspaceRoot);
  function assertRouteSettled(path: string): void {
    if (routeState.hasPendingRoute(path)) {
      throw new Error("上一批布线落盘待核对，停止改板。先用 eda_pcb_autoroute(verifyOnly=true) 回读。");
    }
  }
  const lastExports = new Map<string, { readonly fingerprint: string; readonly result: EdaManufactureExportResult }>();
  const lastSchDrc = new Map<string, { readonly fingerprint: string; readonly result: EdaClientDrcResult }>();
  const lastPcbDrc = new Map<string, { readonly fingerprint: string; readonly result: EdaClientDrcResult }>();
  const lastRatlines = new Map<string, { readonly fingerprint: string; readonly result: EdaPcbRatlinesResult }>();
  const lastFullScreenshots = new Map<
    string,
    { readonly fingerprint: string; readonly outDir: string; readonly images: readonly EdaScreenshotItem[] }
  >();
  // 只读交付作用域：允许同一次 generateDeliveryReport 内的多个未命中缓存只读操作复用同一无头会话，作用域退出时必然关闭
  interface ScopedReadSession {
    readonly projectDir: string;
    sessionId?: string | undefined;
    depth: number;
  }
  const activeReadScopes = new Map<string, ScopedReadSession>();

  async function runScopedReadOnly<T>(
    projectDir: string,
    fn: (session: { readonly sessionId: string }) => Promise<T>
  ): Promise<T> {
    const scopeKey = await resolveSafeExistingPath(workspaceRoot, projectDir).catch(() => projectDir);
    const scope = activeReadScopes.get(scopeKey);
    if (!scope || (typeof cli.isLiveWatchEnabled === "function" && cli.isLiveWatchEnabled())) {
      return runIsolatedHeadless(cli, projectDir, fn, true);
    }
    if (!scope.sessionId) {
      const opened = await cli.openHeadlessSession(projectDir);
      scope.sessionId = opened.sessionId;
    }
    try {
      return await fn({ sessionId: scope.sessionId });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (RENDER_CRASH_RE.test(msg)) {
        const brokenId = scope.sessionId;
        scope.sessionId = undefined;
        await cli.closeSession(brokenId).catch(() => {});
        await cli.cleanupOrphanHeadlessSessions?.().catch(() => 0);
        const reopened = await cli.openHeadlessSession(projectDir);
        scope.sessionId = reopened.sessionId;
        return await fn({ sessionId: scope.sessionId });
      }
      throw err;
    }
  }

  async function fingerprintProject(projectDir: string): Promise<string> {
    const loaded = await loadEprj3Project(workspaceRoot, projectDir);
    const paths = [loaded.manifestPath, ...loaded.sheets.map((item) => item.absPath),
      ...loaded.pcbs.map((item) => item.absPath)].sort();
    const digests = await Promise.all(paths.map(async (path) =>
      createHash("sha256").update(await readFile(path)).digest("hex")
    ));
    return createHash("sha256").update(JSON.stringify([paths, digests])).digest("hex");
  }

  /** 安全指纹读取：若单测使用无磁盘 .eprj3 的 mock 工程则返回 undefined，跳过缓存直走原路径。 */
  async function safeProjectCacheContext(
    projectDir: string
  ): Promise<{ readonly key: string; readonly fingerprint: string } | undefined> {
    try {
      const key = await resolveSafeExistingPath(workspaceRoot, projectDir);
      const fingerprint = await fingerprintProject(projectDir);
      return { key, fingerprint };
    } catch {
      return undefined;
    }
  }

  function layoutKey(board: Eprj3PcbGeometry): string {
    return createHash("sha256").update(JSON.stringify([board.relPath, layoutSnapshot(board)])).digest("hex");
  }

  const service: EdaManufactureService = {
    fingerprintProject,
    async withReadOnlySessionScope<T>(projectDir: string, fn: () => Promise<T>): Promise<T> {
      const scopeKey = await resolveSafeExistingPath(workspaceRoot, projectDir).catch(() => projectDir);
      const existing = activeReadScopes.get(scopeKey);
      if (existing) {
        existing.depth += 1;
        try {
          return await fn();
        } finally {
          existing.depth -= 1;
        }
      }
      const scope: ScopedReadSession = { projectDir, depth: 1 };
      activeReadScopes.set(scopeKey, scope);
      try {
        return await fn();
      } finally {
        activeReadScopes.delete(scopeKey);
        if (scope.sessionId) {
          await cli.closeSession(scope.sessionId).catch(() => {});
          scope.sessionId = undefined;
        }
      }
    },
    assertScriptAllowed(path) {
      if (path) assertRouteSettled(path);
      else if (routeState.hasAnyPendingRoute()) throw new Error("布线落盘待核对，禁止停服或执行无工程上下文的 CLI 脚本");
    },
    async exportClientNetlist(projectDir: string): Promise<EdaClientNetlistResult> {
      const value = await runScopedReadOnly(projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_NETLIST_SCRIPT);
        if (!res.ok) {
          throw new Error(`客户端网表导出失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      const parts: { readonly ref: string; readonly name: string; readonly device?: string | undefined; readonly footprint?: string | undefined }[] = [];
      const nets: Record<string, readonly string[]> = {};

      if (isRecord(value)) {
        // 1. 解析嘉立创官方 JLCEDA JSON 网表（{ raw: '{"components":{...}}' }）
        if (typeof value["raw"] === "string" && value["raw"].trim() !== "") {
          try {
            const parsed = JSON.parse(value["raw"]) as unknown;
            if (isRecord(parsed) && isRecord(parsed["components"])) {
              const netMembers = new Map<string, Set<string>>();
              for (const compRaw of Object.values(parsed["components"])) {
                if (!isRecord(compRaw)) continue;
                const props = isRecord(compRaw["props"]) ? compRaw["props"] : {};
                const ref =
                  typeof props["Designator"] === "string" ? props["Designator"].trim() : "";
                if (!ref) continue;
                const name =
                  typeof props["Name"] === "string" && props["Name"].trim() !== ""
                    ? props["Name"].trim()
                    : typeof props["Value"] === "string" && props["Value"].trim() !== ""
                      ? props["Value"].trim()
                      : ref;
                const device =
                  typeof props["DeviceName"] === "string" && props["DeviceName"].trim() !== ""
                    ? props["DeviceName"].trim()
                    : undefined;
                const footprint =
                  typeof props["FootprintName"] === "string" && props["FootprintName"].trim() !== ""
                    ? props["FootprintName"].trim()
                    : undefined;
                parts.push({
                  ref,
                  name,
                  ...(device ? { device } : {}),
                  ...(footprint ? { footprint } : {})
                });

                const pinMap = isRecord(compRaw["pinInfoMap"]) ? compRaw["pinInfoMap"] : {};
                for (const [pinNum, pinInfo] of Object.entries(pinMap)) {
                  if (!isRecord(pinInfo) || typeof pinInfo["net"] !== "string") continue;
                  const netName = pinInfo["net"].trim();
                  if (!netName) continue;
                  let set = netMembers.get(netName);
                  if (!set) {
                    set = new Set<string>();
                    netMembers.set(netName, set);
                  }
                  set.add(`${ref}.${pinNum}`);
                }
              }
              for (const [netName, members] of netMembers.entries()) {
                nets[netName] = [...members].sort();
              }
            }
          } catch {
            // 非 JSON 网表格式，回退读取下方结构化字段
          }
        }

        // 2. 兼容已结构化的 { parts, nets } 响应（含测试桩）
        if (parts.length === 0 && Array.isArray(value["parts"])) {
          for (const p of value["parts"]) {
            if (!isRecord(p) || typeof p["ref"] !== "string") continue;
            parts.push({
              ref: p["ref"],
              name: typeof p["name"] === "string" ? p["name"] : p["ref"],
              ...(typeof p["device"] === "string" ? { device: p["device"] } : {}),
              ...(typeof p["footprint"] === "string" ? { footprint: p["footprint"] } : {})
            });
          }
        }
        if (Object.keys(nets).length === 0 && isRecord(value["nets"])) {
          for (const [k, v] of Object.entries(value["nets"])) {
            if (Array.isArray(v)) {
              nets[k] = v.map((x) => String(x));
            }
          }
        }
      }

      return { ok: true, parts, nets };
    },

    async runClientSchDrc(projectDir: string): Promise<EdaClientDrcResult> {
      const cacheCtx = await safeProjectCacheContext(projectDir);
      if (cacheCtx) {
        const hit = lastSchDrc.get(cacheCtx.key);
        if (hit && hit.fingerprint === cacheCtx.fingerprint && hit.result.status !== "unavailable") {
          return hit.result;
        }
      }
      const value = await runScopedReadOnly(projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_SCH_DRC_SCRIPT);
        if (!res.ok) {
          throw new Error(`客户端原理图 DRC 执行失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      const violations: EdaClientDrcViolation[] = [];
      let errorCount = 0;
      let warningCount = 0;

      const rawList =
        isRecord(value) && Array.isArray(value["violations"])
          ? value["violations"]
          : Array.isArray(value)
            ? value
            : [];

      for (const item of rawList) {
        if (!isRecord(item)) continue;
        const rawType = typeof item["type"] === "string" ? item["type"] : "";
        const sev =
          item["severity"] === "warning" || rawType.toLowerCase().includes("warn")
            ? "warning"
            : "error";
        if (sev === "error") errorCount += 1;
        else warningCount += 1;
        const ruleStr =
          typeof item["rule"] === "string" && item["rule"].trim() !== ""
            ? item["rule"]
            : rawType || "CLIENT_DRC";
        const prims = Array.isArray(item["primitives"]) ? item["primitives"] : undefined;
        const rawMsg =
          typeof item["message"] === "string" && item["message"].trim() !== ""
            ? item["message"]
            : prims
              ? `${ruleStr}: ${prims.length} 个图元受影响（示例: ${prims
                  .slice(0, 3)
                  .map((p) => (isRecord(p) ? String(p["name"] ?? p["primitiveId"] ?? "") : String(p)))
                  .join(", ")}）`
              : JSON.stringify(item);
        const msg =
          sev === "warning" && ruleStr.toUpperCase() === "ATTRMATCHCODE"
            ? `${rawMsg}（属性匹配警告：请对照库料号、标称值与封装，不能仅凭显示名称判定无影响）`
            : rawMsg;
        violations.push({
          rule: ruleStr,
          severity: sev,
          message: msg,
          ...(typeof item["net"] === "string" ? { net: item["net"] } : {}),
          ...(typeof item["designator"] === "string" ? { designator: item["designator"] } : {})
        });
      }

      const explicitFailed = isRecord(value) && value["passed"] === false;
      if (explicitFailed && errorCount === 0) {
        errorCount = 1;
        violations.push({
          rule: "CLIENT_SCH_DRC",
          severity: "error",
          message: "嘉立创EDA客户端原理图 DRC 返回未通过（passed=false），请在客户端原理图 DRC 面板查看明细。"
        });
      }

      const recognized = Array.isArray(value) || (isRecord(value) && value["recognized"] !== false &&
        (typeof value["passed"] === "boolean" || Array.isArray(value["violations"])));
      const result: EdaClientDrcResult = {
        ok: recognized && errorCount === 0,
        status: !recognized ? "unavailable" : errorCount === 0 ? "passed" : "failed",
        errorCount,
        warningCount,
        violations
      };
      if (cacheCtx && result.status !== "unavailable") {
        lastSchDrc.set(cacheCtx.key, { fingerprint: cacheCtx.fingerprint, result });
      }
      return result;
    },

    async runClientPcbDrc(projectDir: string): Promise<EdaClientDrcResult> {
      const cacheCtx = await safeProjectCacheContext(projectDir);
      if (cacheCtx) {
        const hit = lastPcbDrc.get(cacheCtx.key);
        if (hit && hit.fingerprint === cacheCtx.fingerprint && hit.result.status !== "unavailable") {
          return hit.result;
        }
      }
      const value = await runScopedReadOnly(projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_PCB_DRC_SCRIPT, {
          timeoutMs: 120_000
        });
        if (!res.ok) {
          throw new Error(`客户端 PCB DRC 执行失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      const violations: EdaClientDrcViolation[] = [];
      let errorCount = 0;
      let warningCount = 0;

      const collectItems = (raw: unknown): unknown[] => {
        if (Array.isArray(raw)) return raw;
        if (!isRecord(raw)) return [];
        for (const k of ["violations", "items", "list", "errors", "details"]) {
          const list = raw[k];
          if (Array.isArray(list) && list.length > 0) return list;
        }
        if (Array.isArray(raw["groups"])) {
          const out: unknown[] = [];
          for (const g of raw["groups"]) {
            if (isRecord(g) && Array.isArray(g["items"])) {
              out.push(...g["items"]);
            }
          }
          return out;
        }
        return [];
      };

      for (const item of collectItems(value)) {
        if (!isRecord(item)) continue;
        const sevRaw = String(item["severity"] ?? item["level"] ?? item["type"] ?? "error").toLowerCase();
        const sev: "error" | "warning" = sevRaw.includes("warn") ? "warning" : "error";
        if (sev === "error") errorCount += 1;
        else warningCount += 1;
        const ruleStr =
          typeof item["rule"] === "string"
            ? item["rule"]
            : typeof item["ruleName"] === "string"
              ? item["ruleName"]
              : typeof item["errorType"] === "string"
                ? item["errorType"]
                : "PCB_DRC";
        const msg =
          typeof item["message"] === "string"
            ? item["message"]
            : typeof item["description"] === "string"
              ? item["description"]
              : typeof item["errorObj"] === "string"
                ? `${ruleStr}: ${item["errorObj"]}`
                : typeof item["errorType"] === "string" && item["obj1Type"]
                  ? `${item["errorType"]} / ${String(item["obj1Type"])}${item["obj2Type"] ? " / " + String(item["obj2Type"]) : ""}`
                  : JSON.stringify(item);
        const net =
          typeof item["net"] === "string"
            ? item["net"]
            : typeof item["netName"] === "string"
              ? item["netName"]
              : undefined;
        const designator =
          typeof item["designator"] === "string" ? item["designator"] : undefined;
        const position = isRecord(item["position"]) ? item["position"] : undefined;
        const x = position?.["x"];
        const y = position?.["y"];
        const objects = [1, 2].flatMap((index) => {
          const id = item[`obj${index}`];
          const type = item[`obj${index}Type`];
          return typeof id === "string" && id ? [{ id, type: typeof type === "string" ? type : undefined }] : [];
        });
        const layerIds = Array.isArray(item["layerIds"]) ? item["layerIds"].filter(
          (id: unknown): id is number => typeof id === "number" && Number.isInteger(id)) : [];
        violations.push({
          rule: ruleStr,
          severity: sev,
          message: msg,
          ...(typeof item["errorType"] === "string" ? { category: item["errorType"] } : {}),
          ...(objects.length ? { objects } : {}),
          ...(layerIds.length ? { layerIds } : {}),
          ...(typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)
            ? { nativePosition: { x, y } } : {}),
          ...(typeof item["minDistance"] === "number" && Number.isFinite(item["minDistance"])
            ? { nativeDistance: item["minDistance"] } : {}),
          ...(typeof item["clearance"] === "number" && Number.isFinite(item["clearance"])
            ? { nativeClearance: item["clearance"] } : {}),
          ...(net ? { net } : {}),
          ...(designator ? { designator } : {})
        });
      }

      const record = isRecord(value) ? value : undefined;
      const state = typeof record?.["state"] === "string" ? record["state"].toLowerCase() : undefined;
      const reportedErrors = Math.max(Number(record?.["errorCount"] ?? 0) || 0, Number(record?.["failedItems"] ?? 0) || 0);
      const hasUnreportedIssues = typeof record?.["totalCount"] === "number" &&
        record["totalCount"] > violations.length;
      const failed = record?.["passed"] === false || state === "failed" || state === "error" || reportedErrors > 0;
      const passed = (state !== undefined ? state === "passed" : record?.["passed"] === true) && !hasUnreportedIssues;
      if ((failed || hasUnreportedIssues) && errorCount === 0) {
        errorCount = 1;
        violations.push({
          rule: "CLIENT_PCB_DRC",
          severity: "error",
          message: "嘉立创EDA客户端 PCB DRC 返回失败或有未返回的违规明细，请在客户端 PCB DRC 面板核对。"
        });
      }

      const result: EdaClientDrcResult = {
        ok: passed && errorCount === 0,
        status: errorCount > 0 ? "failed" : passed ? "passed" : "unavailable",
        errorCount,
        warningCount,
        violations
      };
      if (cacheCtx && result.status !== "unavailable") {
        lastPcbDrc.set(cacheCtx.key, { fingerprint: cacheCtx.fingerprint, result });
      }
      return result;
    },

    async runClientDfm(
      projectDir: string,
      options?: { readonly rules?: readonly string[] | undefined }
    ): Promise<EdaClientDfmResult> {
      const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_PCB_DFM_SCRIPT, {
          args: { ...(options?.rules ? { rules: options.rules } : {}) },
          timeoutMs: 120_000
        });
        if (!res.ok) {
          throw new Error(`客户端 DFM 检查执行失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      }, true);

      const rec = isRecord(value) ? value : {};
      const available = rec["available"] !== false;
      const failedItems = typeof rec["failedItems"] === "number" ? rec["failedItems"] : 0;
      const warnings = Array.isArray(rec["warnings"])
        ? rec["warnings"].map((w) => String(w))
        : [];
      const issues: EdaClientDfmIssue[] = [];
      let errorCount = 0;
      let warningCount = 0;

      if (Array.isArray(rec["issues"])) {
        for (const raw of rec["issues"]) {
          if (!isRecord(raw)) continue;
          const sevRaw = String(raw["severity"] ?? raw["level"] ?? "warning").toLowerCase();
          const severity: "error" | "warning" | "info" =
            sevRaw.includes("err") || sevRaw.includes("fatal")
              ? "error"
              : sevRaw.includes("info")
                ? "info"
                : "warning";
          if (severity === "error") errorCount += 1;
          else if (severity === "warning") warningCount += 1;
          const rule =
            typeof raw["rule"] === "string"
              ? raw["rule"]
              : typeof raw["ruleName"] === "string"
                ? raw["ruleName"]
                : "DFM";
          const message =
            typeof raw["message"] === "string"
              ? raw["message"]
              : typeof raw["description"] === "string"
                ? raw["description"]
                : JSON.stringify(raw);
          const net = typeof raw["net"] === "string" ? raw["net"] : undefined;
          const layer = typeof raw["layer"] === "string" ? raw["layer"] : undefined;
          issues.push({
            rule,
            severity,
            message,
            ...(net ? { net } : {}),
            ...(layer ? { layer } : {})
          });
        }
      }

      return {
        ok: available && errorCount === 0 && failedItems === 0,
        available,
        errorCount,
        warningCount,
        failedItems,
        issues,
        warnings,
        message: !available
          ? `客户端 DFM 不可用: ${warnings.join("; ") || "请检查客户端环境"}`
          : `客户端 DFM 检查完成（错误 ${errorCount}，警告 ${warningCount}，失败规则 ${failedItems}）`
      };
    },

    async managePcbStackup(
      projectDir: string,
      req: EdaPcbStackupRequest
    ): Promise<EdaPcbStackupResult> {
      if (req.action === "configure") assertRouteSettled(await resolveSafeWritePath(workspaceRoot, projectDir));
      const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_PCB_STACKUP_SCRIPT, {
          args: {
            action: req.action,
            ...(req.copperLayers !== undefined ? { copperLayers: req.copperLayers } : {})
          },
          timeoutMs: 60_000
        });
        if (!res.ok) {
          throw new Error(`PCB 叠层管理失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      const rec = isRecord(value) ? value : {};
      const layers = Array.isArray(rec["layers"])
        ? rec["layers"].filter((x): x is Record<string, unknown> => isRecord(x))
        : [];
      const copperLayerCount =
        typeof rec["copperLayerCount"] === "number" ? rec["copperLayerCount"] : req.copperLayers;
      const totalThickness =
        typeof rec["totalThickness"] === "number" ? rec["totalThickness"] : undefined;
      const unit = typeof rec["unit"] === "string" ? rec["unit"] : undefined;
      return {
        ok: true,
        action: req.action,
        ...(copperLayerCount !== undefined ? { copperLayerCount } : {}),
        ...(totalThickness !== undefined ? { totalThickness } : {}),
        ...(unit ? { unit } : {}),
        layers,
        message:
          req.action === "configure"
            ? `已将 PCB 铜箔层数配置为 ${copperLayerCount ?? req.copperLayers ?? "?"} 层（叠层条目 ${layers.length}）`
            : `已读取 PCB 物理叠层（铜箔 ${copperLayerCount ?? "?"} 层，总厚 ${totalThickness ?? "未知"}${unit ?? ""}）`
      };
    },

    async runClientFanout(
      projectDir: string,
      req: EdaPcbFanoutRequest = {}
    ): Promise<EdaPcbFanoutResult> {
      assertRouteSettled(await resolveSafeWritePath(workspaceRoot, projectDir));
      const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_PCB_FANOUT_SCRIPT, {
          args: {
            ...(req.refs ? { refs: req.refs } : {}),
            ...(req.bgaFanoutDirect ? { bgaFanoutDirect: req.bgaFanoutDirect } : {}),
            ...(req.fanoutOuter2Rows !== undefined ? { fanoutOuter2Rows: req.fanoutOuter2Rows } : {}),
            ...(typeof req.trackWidthMil === "number" ? { trackWidthMil: req.trackWidthMil } : {}),
            ...(typeof req.viaHoleMil === "number" ? { viaHoleMil: req.viaHoleMil } : {}),
            ...(typeof req.viaOuterMil === "number" ? { viaOuterMil: req.viaOuterMil } : {}),
            save: req.save !== false
          },
          timeoutMs: 120_000
        });
        if (!res.ok) {
          throw new Error(`PCB 官方批量扇出失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      const rec = isRecord(value) ? value : {};
      const accepted = rec["accepted"] === true;
      const jobId = typeof rec["jobId"] === "string" ? rec["jobId"] : undefined;
      const targetRefs = Array.isArray(rec["targetRefs"])
        ? rec["targetRefs"].map((r) => String(r))
        : [];
      const customMsg = typeof rec["message"] === "string" ? rec["message"] : undefined;
      return {
        ok: accepted,
        accepted,
        ...(jobId ? { jobId } : {}),
        targetRefs,
        message:
          customMsg ??
          (accepted
            ? `官方 PCB 批量扇出已完成（器件: ${targetRefs.join(", ")}${jobId ? `, jobId=${jobId}` : ""}）`
            : `未执行扇出（目标器件: ${targetRefs.join(", ") || "无"}）`)
      };
    },

    async queryClientRatlines(
      projectDir: string,
      options?: { readonly net?: string | undefined; readonly limit?: number | undefined; readonly planRepair?: boolean }
    ): Promise<EdaPcbRatlinesResult> {
      const cacheCtx = await safeProjectCacheContext(projectDir);
      const ratlineCacheKey = cacheCtx
        ? `${cacheCtx.key}|${options?.net ?? ""}|${options?.limit ?? ""}|${options?.planRepair ? "1" : "0"}`
        : undefined;
      if (cacheCtx && ratlineCacheKey) {
        const hit =
          lastRatlines.get(ratlineCacheKey) ??
          (!options?.net && !options?.planRepair
            ? lastRatlines.get(`${cacheCtx.key}|||0`)
            : undefined);
        if (hit && hit.fingerprint === cacheCtx.fingerprint && hit.result.ok && (!hit.result.hasMore || hit.result.total === 0)) {
          return hit.result;
        }
      }
      const value = await runScopedReadOnly(projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_PCB_RATLINES_SCRIPT, {
          args: {
            ...(options?.net ? { net: options.net } : {}),
            ...(typeof options?.limit === "number" ? { limit: options.limit } : {})
          },
          timeoutMs: 60_000
        });
        if (!res.ok) {
          throw new Error(`客户端飞线查询失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      const rec = isRecord(value) ? value : {};
      const total = rec["total"];
      if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 ||
          !Array.isArray(rec["items"]) || total < rec["items"].length || (total === 0 && rec["hasMore"])) {
        throw new Error("客户端飞线结果无效，不能判定已连通");
      }
      const hasMore = rec["hasMore"] === true || total > rec["items"].length;
      const unroutedNets = Array.isArray(rec["unroutedNets"])
        ? rec["unroutedNets"].map((n) => String(n))
        : [];
      const items = Array.isArray(rec["items"])
        ? rec["items"].filter((x): x is Record<string, unknown> => isRecord(x))
        : [];
      const rawLens = isRecord(rec["netLengths"]) ? rec["netLengths"] : undefined;
      // 用本地几何标注每个端点，省去模型从坐标反推焊盘、层与补线参数的推理
      const geometry = total ? await eprj3.queryGeometry(projectDir).catch(() => undefined) : undefined;
      const board = geometry?.pcbs.length === 1 ? geometry.pcbs[0] : undefined;
      const connections = annotateRatlines(items, board, options?.planRepair);
      const operations = options?.planRepair && options.net && board && !hasMore && total > 0 &&
          connections.length === total && connections.every(c => c.net === options.net)
        ? planRatlineRepair(board, connections, routeState.getRouteOptions(await resolveSafeWritePath(workspaceRoot, projectDir)))
        : [];
      let netLengths: Record<string, number> | undefined;
      if (rawLens) {
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(rawLens)) {
          if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
        }
        if (Object.keys(out).length > 0) netLengths = out;
      }
      const result: EdaPcbRatlinesResult = {
        ok: true,
        total,
        hasMore,
        unroutedNets,
        ...(netLengths ? { netLengths } : {}),
        items,
        ...(connections.length > 0 ? { connections } : {}),
        ...(operations.length > 0 ? { operations } : {}),
        message:
          total === 0
            ? `${options?.net ?? "当前 PCB"} 查询范围内飞线为 0，仍须复核铺铜、网表与 DRC`
            : `PCB 当前剩余 ${total} 条未连飞线，${hasMore || unroutedNets.length > 12 ? "部分" : ""}涉及网络：${unroutedNets.slice(0, 12).join(", ") || "(未知)"}。` +
              (operations.length ? "operations 仅补所列飞线，核对规则并 dryRun 通过后原样提交一次，不要改用整网 route_net。再回读并复查飞线与 DRC。"
                : options?.planRepair ? "未得到完整可用路径，核对端点、障碍与规则，禁止直连飞线或盲加过孔。"
                : "仅对单个未连网络指定 net 与 planRepair=true 请求局部寻路，禁止直连飞线。先完成走线再铺铜，重铺后重新检查飞线与 DRC。")
      };
      if (cacheCtx && ratlineCacheKey) {
        lastRatlines.set(ratlineCacheKey, { fingerprint: cacheCtx.fingerprint, result });
      }
      return result;
    },

    async managePcbRules(
      projectDir: string,
      req: EdaPcbRulesConfigRequest
    ): Promise<EdaPcbRulesResult> {
      const resolvedKey = await resolveSafeWritePath(workspaceRoot, projectDir);
      if (req.action === "configure") assertRouteSettled(resolvedKey);
      const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_PCB_RULES_SCRIPT, {
          args: {
            action: req.action,
            ...(req.trackRules ? { trackRules: req.trackRules } : {}),
            ...(req.copperZoneRules ? { copperZoneRules: req.copperZoneRules } : {}),
            ...(typeof req.clearanceMil === "number" ? { clearanceMil: req.clearanceMil } : {}),
            ...(typeof req.copperClearanceMil === "number" ? { copperClearanceMil: req.copperClearanceMil } : {}),
            ...(typeof req.boardEdgeClearanceMil === "number" ? { boardEdgeClearanceMil: req.boardEdgeClearanceMil } : {}),
            ...(req.viaRule ? { viaRule: req.viaRule } : {}),
            ...(req.differentialPairs ? { differentialPairs: req.differentialPairs } : {}),
            ...(req.equalLengthGroups ? { equalLengthGroups: req.equalLengthGroups } : {}),
            ...(req.keepoutRegions ? { keepoutRegions: req.keepoutRegions } : {})
          }
        });
        if (!res.ok) {
          throw new Error(`PCB 规则管理器操作失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      if (!isRecord(value) || value["ok"] === false) throw new Error("PCB 规则管理器未返回有效结果");
      if (req.action === "configure") {
        const applied = value["appliedTrackRules"];
        for (const rule of req.trackRules ?? []) {
          if (!Array.isArray(applied) || !applied.includes(rule.name.trim())) {
            throw new Error(`PCB 线宽规则未应用: ${rule.name}`);
          }
        }
        const prev = routeState.getRouteOptions(resolvedKey);
        const netTrackWidthsMil: Record<string, { readonly defaultMil: number; readonly minMil: number }> = {
          ...(prev?.netTrackWidthsMil ?? {})
        };
        for (const tr of req.trackRules ?? []) {
          for (const net of tr.nets) {
            netTrackWidthsMil[net] = { defaultMil: tr.defaultMil, minMil: tr.minMil };
          }
        }
        const nextClearance = req.clearanceMil ?? prev?.clearanceMil;
        const nextEdge = req.boardEdgeClearanceMil ?? prev?.boardEdgeMarginMil;
        const nextViaHole = req.viaRule?.holeDefaultMil ?? req.viaRule?.holeMinMil ?? prev?.viaHoleMil;
        const nextViaOuter = req.viaRule?.outerDefaultMil ?? req.viaRule?.outerMinMil ?? prev?.viaDiameterMil;
        await routeState.saveRouteOptions(resolvedKey, {
          ...(Object.keys(netTrackWidthsMil).length > 0 ? { netTrackWidthsMil } : {}),
          ...(typeof nextClearance === "number" ? { clearanceMil: nextClearance } : {}),
          ...(typeof nextEdge === "number" ? { boardEdgeMarginMil: nextEdge } : {}),
          ...(typeof nextViaHole === "number" ? { viaHoleMil: nextViaHole } : {}),
          ...(typeof nextViaOuter === "number" ? { viaDiameterMil: nextViaOuter } : {})
        });
      }

      const rec = value;
      const ruleConfigName =
        typeof rec["ruleConfigName"] === "string" ? rec["ruleConfigName"] : undefined;
      const appliedTrackRules = Array.isArray(rec["appliedTrackRules"])
        ? rec["appliedTrackRules"].filter((x): x is string => typeof x === "string")
        : undefined;
      const appliedCopperRules = Array.isArray(rec["appliedCopperRules"])
        ? rec["appliedCopperRules"].filter((x): x is string => typeof x === "string")
        : undefined;
      const appliedDiffPairs = Array.isArray(rec["appliedDiffPairs"])
        ? rec["appliedDiffPairs"].filter((x): x is string => typeof x === "string")
        : undefined;
      const appliedEqualLengthGroups = Array.isArray(rec["appliedEqualLengthGroups"])
        ? rec["appliedEqualLengthGroups"].filter((x): x is string => typeof x === "string")
        : undefined;
      const appliedKeepoutCount =
        typeof rec["appliedKeepoutCount"] === "number" ? rec["appliedKeepoutCount"] : undefined;
      const summary: Record<string, unknown> = {};
      if (rec["trackRules"] !== undefined) summary["trackRules"] = rec["trackRules"];
      if (rec["copperRules"] !== undefined) summary["copperRules"] = rec["copperRules"];
      if (rec["netClasses"] !== undefined) summary["netClasses"] = rec["netClasses"];
      if (rec["netBindings"] !== undefined) summary["netBindings"] = rec["netBindings"];

      return {
        ok: true,
        action: req.action,
        ...(ruleConfigName ? { ruleConfigName } : {}),
        ...(appliedTrackRules ? { appliedTrackRules } : {}),
        ...(appliedCopperRules ? { appliedCopperRules } : {}),
        ...(appliedDiffPairs && appliedDiffPairs.length > 0 ? { appliedDiffPairs } : {}),
        ...(appliedEqualLengthGroups && appliedEqualLengthGroups.length > 0 ? { appliedEqualLengthGroups } : {}),
        ...(appliedKeepoutCount && appliedKeepoutCount > 0 ? { appliedKeepoutCount } : {}),
        summary,
        message:
          req.action === "get"
            ? `已读取客户端 PCB 设计规则配置（${ruleConfigName ?? "default"}）`
            : `已更新客户端 PCB 设计规则（线宽规则: ${appliedTrackRules?.length ?? 0} 项，铺铜连接规则: ${appliedCopperRules?.length ?? 0} 项${appliedDiffPairs?.length ? `，差分对: ${appliedDiffPairs.length}` : ""}${appliedEqualLengthGroups?.length ? `，等长组: ${appliedEqualLengthGroups.length}` : ""}${appliedKeepoutCount ? `，禁布区: ${appliedKeepoutCount}` : ""}）并已同步至规则布线器`
      };
    },

    async createAndRebuildPour(
      projectDir: string,
      req: EdaCopperPourRequest
    ): Promise<EdaCopperPourResult> {
      assertRouteSettled(await resolveSafeWritePath(workspaceRoot, projectDir));
      let outline = req.outlineMil;
      if (!outline) {
        const geom = await eprj3.queryGeometry(projectDir);
        const box = geom.pcbs[0]?.outline?.bbox;
        if (!box) {
          throw new Error("未指定铺铜边界 outlineMil，且 PCB 中未检测到板框轮廓");
        }
        outline = [box.minX + 15, box.minY + 15, box.maxX - 15, box.maxY - 15];
      }

      const fillMethod = req.fillMethod ?? "solid";
      const padConnection = req.padConnection ?? "spoke";
      const multiLayerPadConnection = req.multiLayerPadConnection ?? padConnection;
      const replaceExisting = req.replaceExisting !== false;

      const pourValue = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_POUR_SCRIPT, {
          args: {
            net: req.net,
            layers: req.layers,
            outline,
            fillMethod,
            preserveSilos: req.preserveSilos === true,
            priority: req.priority ?? 5,
            lineWidthMil: req.lineWidthMil ?? 10,
            replaceExisting,
            ...(req.padConnection ? { padConnection: req.padConnection } : {}),
            ...(req.multiLayerPadConnection ? { multiLayerPadConnection: req.multiLayerPadConnection } : {}),
            ...(typeof req.spokeWidthMil === "number" ? { spokeWidthMil: req.spokeWidthMil } : {}),
            ...(req.spokeAngleDeg ? { spokeAngleDeg: req.spokeAngleDeg } : {}),
            ...(typeof req.clearanceMil === "number" ? { clearanceMil: req.clearanceMil } : {})
          }
        });
        if (!res.ok) {
          throw new Error(`铺铜创建与填充重建失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      const removedPreviousCount =
        isRecord(pourValue) && typeof pourValue["removedPreviousCount"] === "number"
          ? pourValue["removedPreviousCount"]
          : 0;

      const rebuilt = isRecord(pourValue) && pourValue["rebuilt"] === true;
      const pours = isRecord(pourValue) && Array.isArray(pourValue["pours"]) ? pourValue["pours"].filter(isRecord) : [];
      const issues: string[] = [];
      if (rebuilt && pours.length) {
        const board = (await loadEprj3Project(workspaceRoot, projectDir)).pcbs[0];
        if (!board) throw new Error("铺铜后无法回读 PCB，停止写入");
        const records = board.mainDoc.activeRecords;
        const evidence = checkPourEvidence(records, parseBoardOutline(board)?.bbox);
        for (const layer of req.layers) {
          const id: unknown = pours.find((p) => p["layerId"] === layer)?.["id"];
          const rec = typeof id === "string" ? records.get(id) : undefined;
          if (rec?.type !== "POUR" || rec.body["netName"] !== req.net || rec.body["layerId"] !== layer) {
            issues.push(`L${layer} 未确认目标网络铺铜`);
          } else issues.push(...evidence.filter((f) => f.objects?.includes(rec.id)).map((f) => f.message));
        }
      } else issues.push("未取得完整铺铜重建回执");
      const ok = !issues.length && req.layers.length > 0;
      return {
        ok,
        net: req.net,
        layers: req.layers,
        rebuilt,
        ...(removedPreviousCount > 0 ? { removedPreviousCount } : {}),
        fillMethod,
        padConnection,
        multiLayerPadConnection,
        message: (removedPreviousCount ? `已清理 ${removedPreviousCount} 块同层旧铺铜。` : "") +
          (ok ? `已回读 ${req.net} 层 [${req.layers.join(", ")}] 非空填充，仍需客户端复核孤岛和 DRC` :
            `${issues.join("；")}。停止重复铺铜，请在客户端核对填充和保存状态。`)
      };
    },

    async editSchComponent(
      projectDir: string,
      req: EdaSchComponentEditRequest
    ): Promise<EdaSchComponentEditResult> {
      const projectKey = await resolveSafeWritePath(workspaceRoot, projectDir);
      const value = await withProjectWrite(projectKey, () => runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_SCH_EDIT_COMPONENT_SCRIPT, {
          args: { ...req },
          timeoutMs: 90_000
        });
        if (!res.ok) {
          throw new Error(`原理图器件 ${req.action} 失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      }));
      const rec = isRecord(value) ? value : {};
      const primitiveId = typeof rec["primitiveId"] === "string" ? rec["primitiveId"] : undefined;
      const targetDevice = typeof rec["targetDevice"] === "string" ? rec["targetDevice"] : undefined;
      return {
        ok: rec["ok"] !== false,
        action: req.action,
        designator: typeof rec["designator"] === "string" ? rec["designator"] : req.designator,
        ...(primitiveId ? { primitiveId } : {}),
        ...(targetDevice ? { targetDevice } : {}),
        message:
          req.action === "replace"
            ? `已原地替换原理图器件 '${req.designator}' -> '${targetDevice ?? req.lcsc ?? req.deviceName ?? ""}'`
            : `已更新原理图器件 '${req.designator}' 的坐标/朝向属性`
      };
    },

    async markSchNcPins(
      projectDir: string,
      items: readonly EdaSchMarkNcItem[],
      options?: { readonly syncToPcb?: boolean | undefined }
    ): Promise<EdaSchMarkNcResult> {
      if (!items.length) {
        return { ok: true, marked: 0, failed: [], saved: false, message: "未提供需要标注的引脚" };
      }
      const projectKey = await resolveSafeWritePath(workspaceRoot, projectDir);
      const syncToPcb = options?.syncToPcb === true;
      if (syncToPcb) assertRouteSettled(projectKey);
      const script = `
${WAIT_LIST_HELPER}
const items = __CLI__.args.items || [];
const syncToPcb = Boolean(__CLI__.args.syncToPcb);
if (!eda.sch_PrimitivePin || typeof eda.sch_PrimitivePin.modify !== "function") {
  throw new Error("当前客户端未暴露 eda.sch_PrimitivePin.modify API");
}
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
if (!pages.length) throw new Error("工程中未找到原理图页");
const out = { marked: 0, failed: [], saved: false, syncedToPcb: false };
const pageComps = new Map();
for (const page of pages) {
  await openAndActivateDoc(page.uuid, 3);
  await new Promise((r) => setTimeout(r, 700));
  let comps = [];
  for (let i = 0; i < 10 && !comps.length; i += 1) {
    try { comps = await eda.sch_PrimitiveComponent.getAll(); } catch { comps = []; }
    if (!comps.length) await new Promise((r) => setTimeout(r, 400));
  }
  pageComps.set(page.name, { page, comps });
}
const touchedPages = new Set();
for (const item of items) {
  const noConnected = item.noConnected !== false;
  let found = null;
  for (const [pageName, entry] of pageComps) {
    if (item.pageName && pageName !== item.pageName) continue;
    const comp = entry.comps.find((c) => {
      const d = c && typeof c.getState_Designator === "function" ? String(c.getState_Designator()) : "";
      return d === item.designator || d.startsWith(item.designator + ".");
    });
    if (comp) { found = { page: entry.page, comp }; break; }
  }
  if (!found) {
    out.failed.push(item.designator + ": component not found");
    continue;
  }
  await openAndActivateDoc(found.page.uuid, 3);
  await new Promise((r) => setTimeout(r, 400));
  const id = typeof found.comp.getState_PrimitiveId === "function" ? found.comp.getState_PrimitiveId() : found.comp.primitiveId;
  const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id).catch(() => []);
  for (const num of item.pins || []) {
    const pin = (pins || []).find((p) => {
      const pn = p && typeof p.getState_PinNumber === "function" ? p.getState_PinNumber() : p && p.pinNumber;
      return String(pn) === String(num);
    });
    const pinId = pin && (typeof pin.getState_PrimitiveId === "function" ? pin.getState_PrimitiveId() : pin.primitiveId);
    if (!pin || !pinId) {
      out.failed.push(item.designator + "." + String(num) + ": pin not found");
      continue;
    }
    try {
      await eda.sch_PrimitivePin.modify(pinId, { noConnected });
      out.marked += 1;
      touchedPages.add(found.page.uuid);
    } catch (e) {
      out.failed.push(item.designator + "." + String(num) + ": " + String((e && e.message) || e));
    }
  }
}
for (const pageUuid of touchedPages) {
  await openAndActivateDoc(pageUuid, 3);
  await new Promise((r) => setTimeout(r, 300));
  await eda.sch_Document.save();
}
out.saved = touchedPages.size > 0;
if (syncToPcb && out.saved) {
  const schs = await waitList(() => eda.dmt_Schematic.getAllSchematicsInfo());
  const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
  if (schs.length && pcbs.length) {
    await openAndActivateDoc(pcbs[0].uuid, 3);
    await new Promise((r) => setTimeout(r, 700));
    out.syncedToPcb = Boolean(await eda.pcb_Document.importChanges(schs[0].uuid, true));
    await new Promise((r) => setTimeout(r, 800));
    await eda.pcb_Document.save();
  }
}
return out;
`;
      const value = await withProjectWrite(projectKey, () => runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, script, {
          args: { items, syncToPcb },
          timeoutMs: 120_000
        });
        if (!res.ok) {
          throw new Error(`原理图原地标注 NC 失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      }));
      const rec = isRecord(value) ? value : {};
      const marked = typeof rec["marked"] === "number" ? rec["marked"] : 0;
      const failed = Array.isArray(rec["failed"]) ? rec["failed"].map(String) : [];
      const saved = rec["saved"] === true;
      const syncedToPcb = rec["syncedToPcb"] === true;
      return {
        ok: failed.length === 0 && marked > 0,
        marked,
        failed,
        saved,
        ...(syncToPcb ? { syncedToPcb } : {}),
        message: failed.length === 0
          ? `已在原理图原地标注 ${marked} 个引脚 NC 状态并保存${syncedToPcb ? "，且已同步至 PCB（保留已有铜线）" : ""}`
          : `已标注 ${marked} 个引脚，${failed.length} 项失败：${failed.slice(0, 4).join("；")}`
      };
    },

    async syncSchematicToPcb(
      projectDir: string,
      options?: { readonly schematicName?: string | undefined }
    ): Promise<EdaPcbImportChangesResult> {
      const projectKey = await resolveSafeWritePath(workspaceRoot, projectDir);
      assertRouteSettled(projectKey);
      const script = `
${WAIT_LIST_HELPER}
const schematicName = __CLI__.args.schematicName || "";
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
for (const page of pages) {
  await openAndActivateDoc(page.uuid, 3);
  await new Promise((r) => setTimeout(r, 400));
}
const schs = await waitList(() => eda.dmt_Schematic.getAllSchematicsInfo());
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (!schs.length) throw new Error("工程中未找到原理图文档");
if (!pcbs.length) throw new Error("工程中未找到 PCB 文档");
const sch = (schematicName && schs.find((s) => s.name === schematicName)) || schs[0];
await openAndActivateDoc(pcbs[0].uuid, 3);
await new Promise((r) => setTimeout(r, 800));
const imported = Boolean(await eda.pcb_Document.importChanges(sch.uuid, true));
await new Promise((r) => setTimeout(r, 1200));
const saved = Boolean(await eda.pcb_Document.save());
await new Promise((r) => setTimeout(r, 500));
return { imported, saved };
`;
      const value = await withProjectWrite(projectKey, () => runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, script, {
          args: { schematicName: options?.schematicName ?? "" },
          timeoutMs: 120_000
        });
        if (!res.ok) {
          throw new Error(`原理图同步到 PCB（importChanges）失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      }));
      const rec = isRecord(value) ? value : {};
      const imported = rec["imported"] === true;
      const saved = rec["saved"] === true;
      const geom = await eprj3.queryGeometry(projectDir).catch(() => undefined);
      const pcb = geom?.pcbs[0];
      return {
        ok: imported && saved,
        imported,
        saved,
        ...(pcb ? {
          componentCount: pcb.components.length,
          trackCount: pcb.tracks.length,
          viaCount: pcb.vias.length
        } : {}),
        message: imported && saved
          ? `已原地执行原理图→PCB 同步并保存（保留 ${pcb?.components.length ?? 0} 器件、${pcb?.tracks.length ?? 0} 走线、${pcb?.vias.length ?? 0} 过孔）。注意：按嘉立创客户端 4.1.94+ 已知特性，已布线板卡仍可能保留 Import Changes 徽章，请以 eda_verify_netlist 与 eda_pcb_ratlines 零飞线为准，严禁为此重建。`
          : "原理图→PCB 同步未确认成功，请核对原理图 DRC 与客户端保存状态"
      };
    },

    async runSchAutoLayout(
      projectDir: string,
      req: EdaSchAutoLayoutRequest
    ): Promise<EdaSchAutoLayoutResult> {
      const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_SCH_AUTO_LAYOUT_SCRIPT, {
          args: { ...req },
          timeoutMs: 120_000
        });
        if (!res.ok) {
          throw new Error(`原理图原生 ${req.action} 失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });
      const rec = isRecord(value) ? value : {};
      const groups = Array.isArray(rec["groups"])
        ? rec["groups"].filter((x): x is Record<string, unknown> => isRecord(x))
        : undefined;
      const movedMembers = typeof rec["movedMembers"] === "number" ? rec["movedMembers"] : undefined;
      return {
        ok: rec["ok"] !== false,
        action: req.action,
        ...(groups ? { groups } : {}),
        ...(movedMembers !== undefined ? { movedMembers } : {}),
        message:
          req.action === "list_groups"
            ? `已读取原理图功能分组（共 ${groups?.length ?? 0} 组）`
            : `已完成原理图官方 ${req.action} 操作`
      };
    },

    async runPcbAutoLayout(
      projectDir: string,
      req: EdaPcbAutoLayoutRequest = {}
    ): Promise<EdaPcbAutoLayoutResult> {
      assertRouteSettled(await resolveSafeWritePath(workspaceRoot, projectDir));
      const save = req.save !== false;
      const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_PCB_AUTO_LAYOUT_SCRIPT, {
          args: { save, ...(typeof req.timeoutMs === "number" ? { timeoutMs: req.timeoutMs } : {}) },
          timeoutMs: (req.timeoutMs ?? 120_000) + 30_000
        });
        if (!res.ok) {
          throw new Error(`PCB 官方自动布局失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });
      const rec = isRecord(value) ? value : {};
      const jobId = typeof rec["jobId"] === "string" ? rec["jobId"] : undefined;
      return {
        ok: rec["ok"] !== false,
        saved: rec["saved"] !== false && save,
        ...(jobId ? { jobId } : {}),
        message: `PCB 官方自动布局已完成${jobId ? ` (jobId=${jobId})` : ""}`
      };
    },

    async runPcbTransaction(
      projectDir: string,
      req: EdaPcbTransactionRequest
    ): Promise<EdaPcbTransactionResult> {
      if (req.action === "execute" && !req.operations?.length) {
        throw new Error("execute 至少需要一项 PCB 操作");
      }
      const projectKey = await resolveSafeWritePath(workspaceRoot, projectDir);
      return withProjectWrite(projectKey, async () => {
        if (req.dryRun !== true) assertRouteSettled(projectKey);
        const original = (await eprj3.queryGeometry(projectDir)).pcbs[0];
        if (!original) throw new Error("工程中未找到 PCB 文档");
        if (req.expectedBoard && JSON.stringify(original) !== JSON.stringify(req.expectedBoard)) {
          throw new Error("候选试布后 PCB 已变化，取消器件移动，需重新回读");
        }
        const cachedRouteOpts = routeState.getRouteOptions(projectKey);
        const clearance = Math.max(SLOT_CLEARANCE_MIL, cachedRouteOpts?.boardEdgeMarginMil ?? 0);
        const copperClearance = cachedRouteOpts?.clearanceMil ?? 6;
        const rawOps = req.operations ?? [];
        const resolvedOps: EdaPcbTransactionOp[] = [];
        const resolvedOrigIndexMap: number[] = [];
        let routingBoard = original;
        for (let ri = 0; ri < rawOps.length; ri += 1) {
          const op = rawOps[ri]!;
          if (op.op !== "route_net") {
            resolvedOps.push(op);
            resolvedOrigIndexMap.push(ri);
            routingBoard = projectCopper(routingBoard, [op]);
            continue;
          }
          const minimum = cachedRouteOpts?.netTrackWidthsMil?.[op.net]?.minMil ?? 0;
          const minW = op.minWidthMil ?? Math.max(minimum, Math.min(op.widthMil, 10));
          if (minW < minimum || op.widthMil < minW) {
            throw new Error(`operations[${ri}] (route_net ${op.net}) 线宽不得低于原网络规则 ${minimum} mil，默认线宽不得低于最小线宽。`);
          }
          const routed = autoRoutePcbGeometry(routingBoard, {
            onlyNet: op.net,
            clearanceMil: copperClearance,
            boardEdgeMarginMil: clearance,
            ...(cachedRouteOpts?.viaHoleMil !== undefined ? { viaHoleMil: cachedRouteOpts.viaHoleMil } : {}),
            ...(cachedRouteOpts?.viaDiameterMil !== undefined ? { viaDiameterMil: cachedRouteOpts.viaDiameterMil } : {}),
            netTrackWidthsMil: {
              [op.net]: { defaultMil: op.widthMil, minMil: minW }
            }
          });
          if (!routed.ok || !routed.routedNets.includes(op.net)) {
            throw new Error(
              `operations[${ri}] (route_net ${op.net}) 未找到无冲突路径；请核对该网是否已连通，或先用 delete_net_routing 腾出周边拥堵通道后重试。`
            );
          }
          const genOps: EdaPcbTransactionOp[] = [
            ...routed.tracks.map((t) => ({ op: "add_track" as const, ...t })),
            ...routed.vias.map((v) => ({ op: "add_via" as const, ...v }))
          ];
          for (const g of genOps) {
            resolvedOps.push(g);
            resolvedOrigIndexMap.push(ri);
          }
          routingBoard = projectCopper(routingBoard, genOps);
        }
        const prepared = prepareTransactionOps(original, resolvedOps);
        const operations = prepared.operations;
        const origIndexes = prepared.origIndexes.map((idx) => resolvedOrigIndexMap[idx] ?? idx);
        if (req.action === "execute" && operations.length === 0) {
          return {
            ok: true,
            action: "execute",
            appliedCount: 0,
            rolledBack: false,
            committed: true,
            saved: true,
            confirmedCount: 0,
            errors: [],
            message:
              prepared.skippedDuplicates > 0
                ? `所提交走线或过孔均已被同网现有铜层覆盖（自动跳过 ${prepared.skippedDuplicates} 项重复），无需重复写入。`
                : "无需执行的有效 PCB 操作。"
          };
        }
        const moves = Map.groupBy(operations.filter((op) => op.op === "move_component"), (op) => op.ref);
        if (moves.size && original.outline) {
          for (const [ref, changes] of moves) {
            const current = original.components.find((c) => c.designator === ref);
            if (!current) continue;
            const mouth = connectorMouth({ footprint: current.footprintName,
              customPads: current.pads.map((pad) => ({ number: pad.number, x: pad.local.x, y: pad.local.y })) });
            const layer = changes.findLast((op) => op.layer)?.layer ?? (current.isBottomLayer ? "bottom" : "top");
            if (mouth === undefined) continue;
            const angle = changes.findLast((op) => op.angle !== undefined)?.angle ?? current.angle;
            const x = changes.findLast((op) => op.xMil !== undefined)?.xMil ?? current.origin.x;
            const y = changes.findLast((op) => op.yMil !== undefined)?.yMil ?? current.origin.y;
            if (reversedMouth(localHeading(mouth, layer === "bottom"), angle, x, y, original.outline.bbox)) {
              throw new Error(`PRE009 ${ref} 移动后插口朝板内。封装本地开口 ${mouth}°，目标旋转 ${angle}°，移至对边时须旋转 180° 并复核口面位置`);
            }
          }
        }
        const moveWithSlots = operations.find((op) => op.op === "move_component" &&
          original.slots?.some(({ id }) => original.components.some((c) => c.designator === op.ref && id.startsWith(c.recordId + ":"))));
        if (moveWithSlots && operations.some((op) => op.op === "add_track" || op.op === "add_via")) {
          throw new Error("带机械开槽的器件移动后需重新回读位置，请单独提交移动，再布线");
        }
        for (const [index, op] of operations.entries()) {
          const origIdx = origIndexes[index] ?? index;
          if (op.op === "add_track" && op.layerId !== 1 && op.layerId !== 2 && (op.layerId < 15 || op.layerId > 46)) {
            throw new Error(`${describeTransactionOp(op, origIdx)} 需要铜层 ID`);
          }
          if (op.op === "add_track" && op.widthMil < (cachedRouteOpts?.netTrackWidthsMil?.[op.net]?.minMil ?? 0)) {
            throw new Error(`${describeTransactionOp(op, origIdx)} 线宽低于已配置的网络规则`);
          }
          const slot = op.op === "add_track" ? trackSlotConflict(op, original.slots, clearance) :
            op.op === "add_via" ? viaSlotConflict(op, original.slots, clearance) : undefined;
          if (slot) throw new Error(`${describeTransactionOp(op, origIdx)} 与机械开槽 ${slot.id} 的间距不足 ${clearance} mil`);
        }
        const projected = projectCopper(original, operations);
        if (moves.size) {
          const conflicts = changedEdgePlacements(projected, eprj3.getCachedDesignSpec?.(projectDir));
          if (conflicts.length) throw new Error(conflicts[0]!.code + " " + conflicts[0]!.message);
        }
        const enrichOpRefs = (msg: string): string =>
          msg.replace(/operations\[(\d+)\]/g, (_m, rawIdx: string) => {
            const k = Number(rawIdx);
            return describeTransactionOp(operations[k], origIndexes[k] ?? k);
          });
        const projectedFindings = runLocalDrcGate(
          { projectName: "", projectDir, sheets: [], pcbs: [projected] },
          { minClearanceMil: copperClearance, checkRouted: false }
        );
        const moveConflicts = projectedFindings.filter((f) =>
          f.severity === "error" && ["D013", "D014", "D004", "D002", "D010"].includes(f.code) &&
          f.objects?.some((id) => moves.has(id.split(".")[0]!)));
        const previewDrcFindings = projectedFindings.filter(
          (f) =>
            moveConflicts.includes(f) || ((f.code === "D002" || f.code === "D010" || f.code === "D012" || f.code === "D017") &&
            Boolean(f.objects?.some((id) => id.startsWith("operations["))))
        );
        const drcNotices = previewDrcFindings.slice(0, 12).map((f) => `[${f.code}] ${enrichOpRefs(f.message)}`);
        if (req.dryRun === true) {
          return {
            ok: drcNotices.length === 0,
            action: req.action,
            dryRun: true,
            appliedCount: 0,
            rolledBack: false,
            committed: false,
            saved: false,
            ...(drcNotices.length > 0 ? { drcNotices } : {}),
            errors: drcNotices,
            message:
              drcNotices.length === 0
                ? `离线试算通过（共 ${operations.length} 项标准化操作，0 新增间距/锐角违例），未写入画布。`
                : `离线试算发现 ${previewDrcFindings.length} 处新增间距/锐角违例（未写入画布），请按 drcNotices 调整坐标后再提交。`
          };
        }
        if (moveConflicts.length) throw new Error(`[${moveConflicts[0]!.code}] ${moveConflicts[0]!.message}`);
        const newConflict = checkTrackViaClearance(projected, copperClearance)
          .find((finding) => finding.objects?.some((id) => id.startsWith("operations[")));
        if (newConflict) {
          throw new Error(enrichOpRefs(newConflict.message));
        }
        const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
          const res = await cli.invokeSession(sess.sessionId, CLIENT_PCB_TRANSACTION_SCRIPT, {
            args: { action: req.action, name: req.name, operations, rollbackOnError: req.rollbackOnError !== false, save: req.save !== false },
            timeoutMs: 120_000
          });
          if (!res.ok) throw new Error(`PCB 事务命令组 ${req.action} 失败: ${res.error?.message ?? "未知错误"}`);
          return res.value;
        });
        const rec = isRecord(value) ? value : {};
        const groupId = typeof rec["groupId"] === "string" ? rec["groupId"] : undefined;
        const appliedCount = typeof rec["appliedCount"] === "number" ? rec["appliedCount"] : 0;
        const rolledBack = rec["rolledBack"] === true;
        const errors = Array.isArray(rec["errors"]) ? rec["errors"].map(String) : [];
        const committed = rec["committed"] === true;
        const rollbackConfirmed = rolledBack && rec["rollbackConfirmed"] === true;
        let saved = false;
        let diskConfirmed: boolean | undefined;
        if (rolledBack) {
          diskConfirmed = false;
          let diskMismatch = "回滚命令组已关闭隔离会话，但无法回读目标 PCB";
          for (const waitMs of [0, 400, 1000]) {
            if (waitMs) await delay(waitMs);
            try {
              const board = (await eprj3.queryGeometry(projectDir)).pcbs.find((item) => item.relPath === original.relPath);
              if (!board) throw new Error("无法从磁盘回读目标 PCB");
              if (transactionGeometrySnapshot(original) === transactionGeometrySnapshot(board)) {
                diskConfirmed = true;
                break;
              }
              diskMismatch = rollbackDiskMismatch(original, board);
            } catch (error: unknown) {
              diskMismatch = error instanceof Error ? error.message : String(error);
            }
          }
          if (!diskConfirmed) errors.push(diskMismatch);
        }
        if (committed && rec["saved"] === true && req.save !== false) {
          const applied = Array.isArray(rec["appliedIndexes"])
            ? rec["appliedIndexes"].flatMap((i: unknown) => typeof i === "number" && operations[i] ? [operations[i]] : [])
            : [];
          let mismatches: string[] = [];
          for (const waitMs of [0, 400, 1000]) {
            if (waitMs) await delay(waitMs);
            try {
              const board = (await eprj3.queryGeometry(projectDir)).pcbs.find((item) => item.relPath === original.relPath);
              if (!board) throw new Error("无法从磁盘回读目标 PCB");
              mismatches = req.action === "execute"
                ? applied.length === appliedCount && appliedCount > 0
                  ? transactionDiskMismatches(applied, board) : ["缺少客户端操作索引，无法核对落盘"]
                : JSON.stringify(original) === JSON.stringify(board) ? ["磁盘未确认撤销或重做后的变化"] : [];
            } catch (error: unknown) {
              mismatches = [error instanceof Error ? error.message : String(error)];
            }
            if (!mismatches.length) { saved = true; break; }
          }
          errors.push(...mismatches);
        }
        const ok = rec["ok"] === true && committed && (req.save === false || saved) && errors.length === 0;
        const message = rolledBack
          ? rollbackConfirmed && diskConfirmed
            ? `PCB 事务失败；命令组回滚已由画布和磁盘回读确认：${errors.join("；")}`
            : `PCB 事务回滚未确认（画布=${rollbackConfirmed ? "一致" : "有残留或不可读"}，磁盘=${diskConfirmed ? "一致" : "不一致或不可读"}）；隔离会话已关闭，必须复核工程状态：${errors.join("；")}`
          : ok
            ? `PCB 事务 ${req.action} 完成（${saved ? "磁盘确认" : "客户端确认"} ${appliedCount} 项）`
            : `PCB 事务 ${req.action} 未完成：${errors.join("；") || "缺少提交或保存确认"}`;
        return {
          ok, action: req.action, ...(groupId ? { groupId } : {}), appliedCount, rolledBack,
          ...(rolledBack ? { rollbackConfirmed, diskConfirmed } : {}), committed, saved,
          ...(saved ? { confirmedCount: appliedCount } : {}),
          ...(drcNotices.length > 0 ? { drcNotices } : {}),
          errors,
          message
        };
      });
    },

    async importPcbExchangeFile(
      projectDir: string,
      req: EdaPcbExchangeImportRequest
    ): Promise<EdaPcbExchangeImportResult> {
      assertRouteSettled(await resolveSafeWritePath(workspaceRoot, projectDir));
      const absPath = await resolveSafeExistingPath(workspaceRoot, req.filePath);
      const contentText = await readFile(absPath, "utf-8");
      const save = req.save !== false;
      const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_PCB_IMPORT_EXCHANGE_SCRIPT, {
          args: {
            format: req.format,
            filename: basename(absPath),
            contentText,
            save
          },
          timeoutMs: 120_000
        });
        if (!res.ok) {
          throw new Error(`导入外部 ${req.format} 文件失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });
      const rec = isRecord(value) ? value : {};
      const ok = rec["ok"] === true;
      return {
        ok,
        format: req.format,
        filePath: absPath,
        saved: ok && save,
        message: ok
          ? `已成功导入外部 ${req.format} 文件 (${basename(absPath)}) 至 PCB`
          : `导入外部 ${req.format} 文件未生效，请检查文件格式与网络名是否与当前 PCB 匹配`
      };
    },

    async runClientAutoRoute(
      projectDir: string,
      options?: {
        readonly save?: boolean | undefined;
        readonly strategy?: "netclass_astar" | "client" | "client_ultrafast" | "auto" | undefined;
        readonly clearExisting?: boolean | undefined;
        readonly fanoutFinePitch?: boolean | undefined;
        readonly signal?: AbortSignal | undefined;
        readonly verifyOnly?: boolean | undefined;
        readonly resumePending?: boolean | undefined;
        readonly acknowledgePartial?: boolean | undefined;
        readonly forceClearPending?: boolean | undefined;
        readonly gndPlanePourPlanned?: boolean | undefined;
      }
    ): Promise<EdaAutoRouteResult> {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const save = options?.save !== false;
      // 默认策略为 "netclass_astar"（自研优先）：先采用 LinEDA 规则驱动双层正交 A* 布线器
      // （功率加粗、敏感 FB 避让 SW、自动 EP 散热过孔、24mil 合规过孔），再经官方 API 原生写入客户端；
      // 嘉立创自带自动布线（client_ultrafast / client）偏机械，保留为显式可选策略，或作为 auto 降级兜底。
      const resume = options?.resumePending === true;
      const acknowledgePartial = options?.acknowledgePartial === true;
      const forceClearPending = options?.forceClearPending === true;
      if (resume && (options?.verifyOnly || options?.clearExisting || !save ||
          options?.strategy === "client" || options?.strategy === "client_ultrafast")) {
        throw new Error("resumePending 只支持保存增量规则布线，不能清空铜线或与 verifyOnly 同用");
      }
      if (acknowledgePartial && (!options?.verifyOnly || resume || options?.clearExisting)) {
        throw new Error("acknowledgePartial 仅允许配合 verifyOnly=true 使用，用于确认已保存的部分落盘并解除待核对锁");
      }
      if (forceClearPending && (!options?.verifyOnly || resume || options?.clearExisting)) {
        throw new Error("forceClearPending 仅允许配合 verifyOnly=true 使用，用于在人工确认客户端状态后清理崩溃遗留的待核对锁");
      }
      const strategy = resume ? "netclass_astar" : options?.strategy ?? "netclass_astar";
      const clearExisting = options?.clearExisting === true;
      const fanoutFinePitch = options?.fanoutFinePitch === true;
      const resolvedRouteKey = await resolveSafeWritePath(workspaceRoot, projectDir);
      return withProjectWrite(resolvedRouteKey, async () => {
        signal?.throwIfAborted();
        const cachedRules = routeState.getRouteOptions(resolvedRouteKey);
        let resumeSnapshot: string | undefined;
        const verifyPendingRoute = async (
          pending: PendingRouteRecord,
          allowResume = false,
          allowAcknowledgePartial = false,
          allowForceClear = false
        ): Promise<EdaAutoRouteResult> => {
          let missingTracks = pending.plan.tracks.length;
          let missingVias = pending.plan.vias.length;
          let readbackError: string | undefined;
          let disconnected: string[] = [];
          let gapDetails: string[] = [];
          const waits = [0, 400, 1000];
          for (const waitMs of waits) {
            signal?.throwIfAborted();
            if (waitMs) await delay(waitMs, undefined, { signal });
            try {
              const geometry = await eprj3.queryGeometry(projectDir);
              const board = geometry.pcbs.find((pcb) => pcb.relPath === pending.relPath);
              if (!board) throw new Error("无法回读目标 PCB");
              if (layoutKey(board) !== pending.layout) throw new Error("布局、焊盘或网络已变化，禁止续写旧批次");
              missingTracks = pending.plan.tracks.filter((track) => !isRouteTrackCovered(track, board.tracks)).length;
              missingVias = pending.plan.vias.filter((via) => !isRouteViaPresent(via, board.vias)).length;
              readbackError = undefined;
              if (missingTracks || missingVias) {
                if (waitMs !== waits.at(-1)) continue;
                resumeSnapshot = transactionGeometrySnapshot(board);
                disconnected = checkPcbCopperConnectivity(board).map((f) => f.objects?.[0] ?? "")
                  .filter((net) => net !== pending.planeNet);
                gapDetails = pending.plan.tracks.flatMap((t) => uncoveredRouteSegments(t, board.tracks))
                  .filter((t) => !disconnected.length || disconnected.includes(t.net))
                  .slice(0, 3).map((t) =>
                    `磁盘未覆盖 ${t.net} L${t.layerId} (${t.startX},${t.startY}) → (${t.endX},${t.endY})，宽 ${t.widthMil} mil`);
                // 仅接受已保存、无缺过孔且客户端真实飞线/DRC 通过的替代线形：
                // 若启用了双层板 GND 铺铜计划（pending.planeNet），此时尚未铺铜，客户端仅剩 planeNet 飞线
                // 且所有非 planeNet 信号网（含本地 AABB 误报的 disconnected）在客户端均已 0 飞线，应放行进入后续铺铜与复核。
                const allowPlaneOnlyRatlines = Boolean(pending.planeNet);
                if ((!allowPlaneOnlyRatlines && disconnected.length) || missingVias || !pending.savedConfirmed ||
                    pending.clientError || !pending.plan.ok || geometry.pcbs.length !== 1 ||
                    !service.queryClientRatlines || !service.runClientPcbDrc || !board.tracks.length) continue;
                const tooThin = board.tracks.some((t) =>
                  t.width + 0.0001 < (cachedRules?.netTrackWidthsMil?.[t.netName]?.minMil ?? 0));
                const localErrors = runLocalDrcGate(geometry, {
                  checkRouted: !allowPlaneOnlyRatlines, minClearanceMil: cachedRules?.clearanceMil
                }).filter((f) => f.severity === "error");
                if (tooThin || localErrors.some((f) => f.code !== "D012")) continue;
                const lines = await service.queryClientRatlines(projectDir, { limit: 100 });
                const nonPlaneUnrouted = lines.unroutedNets.filter((net) => !pending.planeNet || net !== pending.planeNet);
                const clientCleared = allowPlaneOnlyRatlines
                  ? (lines.ok && !lines.hasMore && lines.total === lines.items.length && nonPlaneUnrouted.length === 0 &&
                    lines.items.every((line) => line.net === pending.planeNet))
                  : (lines.ok && lines.total === 0 && !lines.hasMore && lines.unroutedNets.length === 0);
                if (!clientCleared) continue;
                signal?.throwIfAborted();
                const drc = await service.runClientPcbDrc(projectDir);
                const clientErrors = drc.violations.filter((v) => v.severity === "error");
                const repairRequired = localErrors.length > 0 || !drc.ok || drc.errorCount > 0;
                if ((drc.status !== undefined && drc.status !== (drc.ok ? "passed" : "failed")) ||
                    drc.ok !== (drc.errorCount === 0) || clientErrors.length !== drc.errorCount || (repairRequired && (
                  !allowPlaneOnlyRatlines || disconnected.length || pending.unconfirmed ||
                  clientErrors.some((v) => !(v.category === "No Connection" && (!v.net || v.net === pending.planeNet)) &&
                    !(v.rule === "Import Changes" && v.category === "Netlist Error"))
                ))) continue;
                const latest = (await eprj3.queryGeometry(projectDir)).pcbs[0];
                if (!latest || layoutKey(latest) !== pending.layout ||
                    transactionGeometrySnapshot(latest) !== transactionGeometrySnapshot(board)) {
                  throw new Error("复核期间 PCB 已变化");
                }
                await routeState.deletePendingRoute(resolvedRouteKey);
                // 保存已核实与 DRC 通过是两件事。允许按实际铜线局部修正，不把待铺铜视作交付通过。
                if (repairRequired) {
                  if (!localErrors.length && pending.planeNet &&
                      (lines.total > 0 || clientErrors.every(v => v.rule === "Import Changes" && v.category === "Netlist Error"))) {
                    return {
                      ok: false, saved: true, committed: true, persistence: "saved", strategy: "netclass_astar",
                      pendingPlaneNet: pending.planeNet, missingTracks, missingVias,
                      ratlinesRemaining: lines.total, unroutedNets: lines.unroutedNets,
                      message: "替代铜线已保存，非地网飞线已清零，仍须铺铜并复核客户端 DRC。",
                      warnings: clientErrors.map(v => v.message),
                      nextStep: "按原计划铺铜后重新检查飞线、网表和客户端 DRC，勿补重复线。"
                    };
                  }
                  // 仅建议能消除全部锐角且不破坏信号连通性的单段删除，实际写入仍走事务预检。
                  const candidate = localErrors[0]?.objects?.slice(0, 2).find((id) => {
                    const track = board.tracks.find((t) => t.recordId === id);
                    if (!track || track.locked || track.netName === pending.planeNet ||
                        !localErrors.every((f) => f.objects?.slice(0, 2).includes(id))) return false;
                    const projected = { ...board, tracks: board.tracks.filter((t) => t.recordId !== id) };
                    return !runLocalDrcGate({ ...geometry, pcbs: [projected] }, {
                      checkRouted: true, minClearanceMil: cachedRules?.clearanceMil
                    }).some((f) => f.severity === "error" && !(f.code === "D011" && f.objects?.[0] === pending.planeNet));
                  });
                  const suggestion = candidate
                    ? `本地模拟可消除 D012，先用 eda_pcb_transaction(dryRun=true) 预检 ${JSON.stringify({ op: "delete_track", ids: [candidate] })}，确认无误后提交并复查连通性。`
                    : localErrors.length ? "用 eda_pcb_transaction 局部修正 D012 锐角。" : "";
                  return {
                    ok: false, saved: true, committed: true, persistence: "saved", strategy: "netclass_astar",
                    missingTracks, missingVias, ratlinesRemaining: lines.total, unroutedNets: lines.unroutedNets,
                    message: "已确认替代铜线落盘，信号网连通，仍需局部复核与铺铜",
                    warnings: [...gapDetails, ...localErrors.map((f) => "[" + f.code + "] " + f.message), ...new Set(clientErrors.map((v) => v.message))],
                    nextStep: `先用 eda_verify_netlist 核对逐脚网表；${suggestion}勿补重复线。确认仅余 ${pending.planeNet} 飞线后用 eda_pcb_pour 双面铺铜，再复核飞线、客户端 DRC 和 eda_verify_all。`
                  };
                }
                return {
                  ok: true, saved: true, committed: true, persistence: "saved", strategy: "netclass_astar",
                  missingTracks, missingVias, ratlinesRemaining: allowPlaneOnlyRatlines ? lines.total : 0, unroutedNets: nonPlaneUnrouted,
                  warnings: [`原计划 ${missingTracks} 段未逐条匹配，已由客户端真实飞线与 PCB DRC 复核通过`],
                  message: allowPlaneOnlyRatlines
                    ? `替代路径已由客户端飞线（仅剩待铺铜 ${pending.planeNet}）与 PCB DRC 复核通过`
                    : "替代路径通过本地连通性、线宽、客户端飞线及 PCB DRC 复核"
                };
              }
              if (pending.clientError && !pending.savedConfirmed) {
                if (allowForceClear) {
                  await routeState.deletePendingRoute(resolvedRouteKey);
                  return {
                    ok: false, saved: null, committed: pending.committed, persistence: "saved",
                    strategy: "netclass_astar", missingTracks, missingVias, unroutedNets: disconnected,
                    warnings: [pending.clientError, "已按 forceClearPending 清理崩溃遗留待核对锁，请立即复核客户端飞线与 DRC。"],
                    message: "已按人工确认清理崩溃遗留待核对锁（磁盘已覆盖原计划铜线）。",
                    nextStep: "请立即运行 eda_pcb_ratlines 与 eda_client_drc 复核客户端状态。"
                  };
                }
                return {
                  ok: false, saved: null, committed: pending.committed, persistence: "pending",
                  strategy: "netclass_astar", stalled: true, canResume: false, missingTracks, missingVias,
                  message: "磁盘覆盖已匹配，但客户端未确认保存，停止写入。",
                  warnings: [pending.clientError], nextStep: "请在客户端复核保存、飞线和 DRC，禁止重发；人工确认状态后可用 verifyOnly=true + forceClearPending=true 解除崩溃遗留锁。"
                };
              }
              const warnings = checkPcbCopperConnectivity(board)
                .filter((f) => !pending.planeNet || f.objects?.[0] !== pending.planeNet).map((finding) => finding.message);
              const ok = pending.plan.ok && warnings.length === 0 && !pending.clientError && !pending.unconfirmed;
              if (pending.clientError) warnings.push(pending.clientError);
              if (pending.unconfirmed) warnings.push(`客户端有 ${pending.unconfirmed} 项未确认，请复核实际飞线和网表`);
              await routeState.deletePendingRoute(resolvedRouteKey);
              return {
                ok, saved: true, committed: pending.committed,
                ...(pending.unconfirmed ? { unconfirmed: pending.unconfirmed } : {}),
                persistence: "verified", strategy: "netclass_astar", tracksAdded: pending.plan.tracks.length,
                viasAdded: pending.plan.vias.length, routedNets: pending.plan.routedNets,
                unroutedNets: pending.plan.unroutedNets, warnings, message: pending.planeNet
                  ? `走线已回读，${pending.planeNet} 仍须铺铜后核对飞线和 DRC` : "规则驱动布线已在磁盘回读确认"
              };
            } catch (error: unknown) {
              readbackError = error instanceof Error ? error.message : String(error);
            }
          }
          // 同一批次的重复回读不计为一次修复。只有确认部分落盘才允许一次增量写入。
          const previous = pending.previous;
          const stalledNow = previous !== undefined && !readbackError &&
            missingTracks >= (previous.missingTracks ?? 0) && missingVias >= (previous.missingVias ?? 0);
          const partial = missingTracks < pending.plan.tracks.length || missingVias < pending.plan.vias.length;
          const canResume = !previous && partial && pending.savedConfirmed === true && !readbackError &&
            !pending.clientError && disconnected.length > 0;
          const canAcknowledge = pending.savedConfirmed === true && !readbackError && !pending.clientError;
          if (allowForceClear) {
            if (readbackError) {
              return {
                ok: false, saved: null, committed: pending.committed, persistence: "pending",
                strategy: "netclass_astar", stalled: true, canResume: false,
                message: "磁盘回读失败，无法清理崩溃遗留待核对锁。",
                warnings: [...[pending.clientError, readbackError].filter((err) => err !== undefined), ...gapDetails],
                nextStep: "请先确认工程文件可读后，再运行 verifyOnly=true 回读。"
              };
            }
            await routeState.deletePendingRoute(resolvedRouteKey);
            return {
              ok: false, saved: pending.savedConfirmed === true ? true : null, committed: pending.committed, persistence: "saved",
              strategy: "netclass_astar", missingTracks, missingVias, unroutedNets: disconnected,
              clientMissingTracks: pending.clientMissingTracks,
              diskMissingBeforeClose: pending.diskMissingBeforeClose,
              warnings: [...(pending.clientError ? [pending.clientError] : []), ...gapDetails],
              message: `已按人工确认清理崩溃遗留待核对锁（未确认走线 ${missingTracks} 条、过孔 ${missingVias} 个）`,
              nextStep: "已解除待核对锁，禁止盲目重发整板布线。请立即核对 eda_pcb_ratlines、网表与客户端 DRC，再按需局部补线。"
            };
          }
          if (allowAcknowledgePartial) {
            if (!canAcknowledge) {
              return {
                ok: false, saved: null, committed: pending.committed, persistence: "pending",
                strategy: "netclass_astar", stalled: true, canResume: false,
                ...(readbackError ? {} : { missingTracks, missingVias, unroutedNets: disconnected }),
                message: "保存未确认或存在磁盘/客户端异常，无法解除落盘待核对锁。",
                warnings: [...[pending.clientError, readbackError].filter((err) => err !== undefined), ...gapDetails],
                nextStep: "客户端保存状态不明，请在客户端核对保存后再调用 verifyOnly=true 回读。"
              };
            }
            await routeState.deletePendingRoute(resolvedRouteKey);
            return {
              ok: false, saved: true, committed: true, persistence: "saved",
              strategy: "netclass_astar", missingTracks, missingVias, unroutedNets: disconnected,
              clientMissingTracks: pending.clientMissingTracks,
              diskMissingBeforeClose: pending.diskMissingBeforeClose,
              warnings: gapDetails,
              message: `已确认部分落盘状态并解除待核对锁（未确认走线 ${missingTracks} 条、过孔 ${missingVias} 个）`,
              nextStep: "已解除待核对锁，禁止重发整板布线。请直接调用 eda_pcb_ratlines(net, planRepair=true) 与 eda_pcb_transaction 局部补齐断网，随后铺铜并复核飞线与客户端 DRC。"
            };
          }
          const nextStep = canResume
            ? "磁盘仅覆盖部分铜线，先查飞线和网表；确有缺口可用 resumePending=true 增量补线一次，或由主模型用 verifyOnly=true + acknowledgePartial=true 解除锁后直接局部补线。"
            : canAcknowledge
              ? "客户端已确认保存且磁盘状态可读，但仍有缺口。主模型可调用 eda_pcb_autoroute(verifyOnly=true, acknowledgePartial=true) 解除待核对锁，随后直接用 eda_pcb_ratlines + eda_pcb_transaction 局部补线并铺铜复验。"
              : "停止写入，报告缺段、过孔及未连网络。仅在客户端状态变化后用 verifyOnly=true 回读，禁止重发或绕过保护。";
          if (allowResume && canResume) {
            let ratlineErr: string | undefined;
            const lines = await service.queryClientRatlines?.(projectDir, { limit: 100 }).catch((e: unknown) => {
              ratlineErr = e instanceof Error ? e.message : String(e);
              return undefined;
            });
            signal?.throwIfAborted();
            let confirmed = !!lines?.ok && lines.total > 0;
            for (const net of disconnected) {
              if (!confirmed) break;
              if (lines?.unroutedNets.includes(net)) continue;
              // 全板列表可能被待铺铜的地网占满或未展开指定网络；直接按网络查询确认断网。
              const scoped = net
                ? await service.queryClientRatlines?.(projectDir, { net, limit: 100 }).catch(() => undefined) : undefined;
              signal?.throwIfAborted();
              confirmed = scoped?.ok === true && scoped.total > 0 && scoped.unroutedNets.includes(net);
            }
            if (!confirmed || !lines) {
              const detail = ratlineErr ? `（飞线查询异常：${ratlineErr}）`
                : lines ? `（客户端飞线总数=${lines.total}，涉及=[${lines.unroutedNets.slice(0, 8).join(",")}]，磁盘断网=[${disconnected.join(",")}]）`
                : "";
              return {
                ok: false, saved: null, persistence: "pending", stalled: true, canResume: false,
                missingTracks, missingVias, ratlinesRemaining: lines?.total, unroutedNets: disconnected,
                message: "客户端飞线与磁盘断网未能相互印证，未写入" + detail, warnings: [],
                nextStep: "停止写入，报告飞线和落盘差异"
              };
            }
            const message = `上一批已部分落盘（未确认走线 ${missingTracks} 条、过孔 ${missingVias} 个），仅恢复原计划缺口`;
            return {
              ok: false, saved: null, committed: true, persistence: "partial", strategy: "netclass_astar",
              missingTracks, missingVias, ratlinesRemaining: lines.total, message, warnings: [message]
            };
          }
          const message = readbackError ? "落盘待核对：磁盘回读失败，缺口未知" :
            `落盘待核对：未确认走线 ${missingTracks} 条、过孔 ${missingVias} 个。${stalledNow ? "增量补线未减少缺口。" : ""}`;
          return {
            ok: false, saved: null, committed: pending.committed, persistence: "pending",
            strategy: "netclass_astar", ...(readbackError ? {} : { missingTracks, missingVias }), message,
            canResume, ...(readbackError ? {} : { unroutedNets: disconnected }),
            clientMissingTracks: pending.clientMissingTracks,
            diskMissingBeforeClose: pending.diskMissingBeforeClose,
            ...(pending.unconfirmed !== undefined ? { unconfirmed: pending.unconfirmed } : {}),
            ...(!canResume ? { stalled: true } : {}),
            nextStep,
            warnings: [...[pending.clientError, readbackError].filter((err) => err !== undefined),
              ...(readbackError ? [] : gapDetails)]
          };
        };
        const pendingRoute = await routeState.getPendingRoute(resolvedRouteKey);
        let resumed: EdaAutoRouteResult | undefined;
        if (pendingRoute) {
          const checked = await verifyPendingRoute(pendingRoute, resume, acknowledgePartial, forceClearPending);
          if (checked.persistence !== "partial") return checked;
          resumed = checked;
        } else if (options?.verifyOnly || resume || acknowledgePartial || forceClearPending) {
          return { ok: false, saved: false, warnings: [], message: "当前工程没有待核对的布线批次" };
        }

        const runClientBuiltinRoute = async (useUltraFast: boolean): Promise<EdaAutoRouteResult> => {
          let resValue: unknown;
          let clientAutoRouteErr: string | undefined;
          try {
            resValue = await runIsolatedHeadless(cli, projectDir, async (sess) => {
              signal?.throwIfAborted();
              const res = await cli.invokeSession(sess.sessionId, CLIENT_AUTOROUTE_SCRIPT, {
                args: {
                  save,
                  clearExisting,
                  fanoutFinePitch,
                  useUltraFast,
                  ...(cachedRules?.netTrackWidthsMil ? { netTrackWidthsMil: cachedRules.netTrackWidthsMil } : {}),
                  ...(typeof cachedRules?.clearanceMil === "number" ? { clearanceMil: cachedRules.clearanceMil } : {})
                },
                timeoutMs: 175_000,
                signal
              });
              signal?.throwIfAborted();
              if (!res.ok) {
                throw new Error(res.error?.message ?? "未知错误");
              }
              return res.value;
            });
          } catch (err: unknown) {
            signal?.throwIfAborted();
            clientAutoRouteErr = err instanceof Error ? err.message : String(err);
          }

          const val = isRecord(resValue) ? resValue : {};
          const afterLines = typeof val["afterLines"] === "number" ? val["afterLines"] : undefined;
          const beforeLines = typeof val["beforeLines"] === "number" ? val["beforeLines"] : 0;
          const fanoutApplied = val["fanoutApplied"] === true;
          const ratlinesRemaining =
            typeof val["ratlinesRemaining"] === "number" ? val["ratlinesRemaining"] : undefined;
          const requestedStrategy = useUltraFast ? "client_ultrafast" : "client";
          const usedStrategy = val["usedEngine"] === "ultra_fast" ? "client_ultrafast" :
            val["usedEngine"] === "classic" ? "client" : undefined;
          const clientRouted = clientAutoRouteErr === undefined && val["routed"] === true;
          const saved = val["saved"] === true;

          if (clientRouted) {
            return {
              ok: ratlinesRemaining === 0 && (!save || saved),
              saved,
              strategy: usedStrategy,
              requestedStrategy,
              ...(afterLines !== undefined ? { tracksAdded: Math.max(0, afterLines - beforeLines) } : {}),
              ...(fanoutApplied ? { fanoutApplied: true } : {}),
              ...(ratlinesRemaining !== undefined ? { ratlinesRemaining } : {}),
              warnings: [
                ...(ratlinesRemaining && ratlinesRemaining > 0
                  ? [`客户端自动布线后尚余 ${ratlinesRemaining} 条未连飞线，请结合 eda_geometry_query(detail='routing') 与 eda_pcb_transaction 在客户端局部补线`]
                  : []),
                ...(ratlinesRemaining === undefined ? ["客户端未确认剩余飞线数量，布通状态待复核"] : []),
                ...(saved ? ["铜线已保存至 .epcb2，请运行 eda_verify_drc (checkRouted=true) 与 eda_client_drc 复核。"] : [])
              ],
              message: `客户端原生自动布线（引擎=${usedStrategy}${fanoutApplied ? ", 已执行细间距扇出" : ""}${afterLines !== undefined ? `, 走线数 ${beforeLines} -> ${afterLines}` : ""}${ratlinesRemaining !== undefined ? `, 剩余飞线 ${ratlinesRemaining}` : ""}） (saved=${saved})`
            };
          }
          return {
            ok: false,
            saved: false,
            strategy: usedStrategy,
            requestedStrategy,
            ...(fanoutApplied ? { fanoutApplied: true } : {}),
            ...(ratlinesRemaining !== undefined ? { ratlinesRemaining } : {}),
            warnings: [clientAutoRouteErr ?? "客户端自带自动布线未生成新走线"],
            message: `客户端自带自动布线未生成新走线${clientAutoRouteErr ? `: ${clientAutoRouteErr}` : ""}`
          };
        };

        if (strategy === "client" || strategy === "client_ultrafast") {
          return runClientBuiltinRoute(strategy === "client_ultrafast");
        }

        // 默认（netclass_astar / auto）：优先采用 LinEDA 规则驱动双层正交 A* 布线器
        // （功率网 36→20mil 宽线、敏感 FB 远离 SW、自动 EP 散热过孔），再经官方 API 原生写入客户端
        const geom = await eprj3.queryGeometry(projectDir);
        const pcb = geom.pcbs[0];
        if (pendingRoute && (!pcb || layoutKey(pcb) !== pendingRoute.layout ||
            transactionGeometrySnapshot(pcb) !== resumeSnapshot)) {
          throw new Error("补线前布局或铜线已变化，禁止续写旧批次");
        }
        if (!pcb) {
          return {
            ok: false,
            saved: false,
            strategy,
            warnings: ["工程中未找到 PCB 文档，无法执行布线"],
            message: "工程中未找到 PCB 文档，无法执行布线"
          };
        }

        const baseline = clearExisting ? { ...pcb, tracks: [], vias: [] } : pcb;
        const planeNet = pendingRoute ? pendingRoute.planeNet
          : options?.gndPlanePourPlanned ? plannedGroundNet(pcb) : undefined;
        const effectiveRouteOpts =
          planeNet
            ? { ...(cachedRules ?? {}), gndPlanePourPlanned: true }
            : cachedRules;
        const plan = pendingRoute ? recoverRouteGaps(pcb, pendingRoute.plan, planeNet) : autoRoutePcbGeometry(baseline, effectiveRouteOpts);
        const routed = pendingRoute ? plan : {
          ...plan, tracks: pruneSignalBranches(baseline, prepareRouteTracks(baseline, plan.tracks, plan.vias), plan.vias)
        };
        signal?.throwIfAborted();
        const hasNewCopper = routed.tracks.length > 0 || routed.vias.length > 0;
        if (save && !resumed && !routed.ok) {
          const design = eprj3.getCachedDesignSpec?.(projectDir);
          const movable = eprj3.getAutoPlacedRefs?.(projectDir);
          const placementRepair = !clearExisting && design && movable && cachedRules
            ? findPlacementRepair(pcb, design, movable, routed.unroutedNets, effectiveRouteOpts ?? cachedRules, signal) : undefined;
          const blocked = pcb.components
            .filter((part) => pcb.slots?.some((slot) => slot.id.startsWith(part.recordId + ":")))
            .flatMap((part) => part.pads
              .filter((pad) => pad.netName && routed.unroutedNets.includes(pad.netName))
              .map((pad) => `${part.designator}.${pad.number}`));
          const warnings = blocked.length ? [
            `未布通网络涉及带孔槽封装的焊盘 ${blocked.slice(0, 12).join("、")}，检查出线空间、插口朝向与真实机械孔。`
          ] : [];
          return {
            ok: false, saved: false, committed: false, strategy, unroutedNets: routed.unroutedNets, warnings,
            ...(placementRepair ? { placementRepair } : !clearExisting && !pcb.tracks.length && !pcb.vias.length
              ? { stalled: true, canResume: false } : {}),
            message: `写入前试布未通过：${routed.unroutedNets.join("、")}。未写入任何铜线，无需 resumePending。` +
              routeFailureFacts(pcb, routed.unroutedNets, effectiveRouteOpts),
            nextStep: pcb.hasPours
              ? "已存在铺铜。本地连通性只计走线与过孔，不能用铺铜后零飞线推断重布后仍连通。停止写入，核对填充、飞线与客户端 DRC。"
              : "回到布局核对封装、出线空间及布线约束。禁止按飞线直连、删除孔槽或放宽电气下限。"
          };
        }
        if (hasNewCopper) {
          const projected = projectCopper(baseline, [
            ...routed.tracks.map((track) => ({ op: "add_track" as const, ...track })),
            ...routed.vias.map((via) => ({ op: "add_via" as const, ...via }))
          ]);
          const violations = runLocalDrcGate({ ...geom, pcbs: [projected] }, {
            checkRouted: save, minClearanceMil: cachedRules?.clearanceMil
          }).filter((f) => {
            if (f.severity !== "error") return false;
            if (planeNet && f.code === "D011" && f.objects?.[0] === planeNet) {
              return false;
            }
            return f.code === "D011" || Boolean(f.objects?.some((id) => id.startsWith("operations[")));
          });
          // 走线合并可能改变宽度和中心线。按最终提交几何复核机械孔槽，包括增量补线。
          const clearance = Math.max(SLOT_CLEARANCE_MIL, cachedRules?.boardEdgeMarginMil ?? 0);
          const conflicts = violations.map((f) => f.message);
          for (const item of [...routed.tracks, ...routed.vias]) {
            const slot = "widthMil" in item ? trackSlotConflict(item, baseline.slots, clearance)
              : viaSlotConflict(item, baseline.slots, clearance);
            if (slot) conflicts.push(`${item.net} 与机械开槽 ${slot.id} 的间距不足 ${clearance} mil`);
          }
          if (conflicts.length) {
            return { ...resumed, ok: false, saved: resumed ? null : false, strategy,
              ...(resumed ? { persistence: "pending" as const, stalled: true, canResume: false } : {}),
              warnings: conflicts.slice(0, 6),
              message: `写入前检测到 ${conflicts.length} 处铜线冲突，未提交` };
          }
        }
        if (resumed && (!hasNewCopper || !routed.ok)) {
          return { ...resumed, persistence: "pending", stalled: true, canResume: false,
            message: "无法生成完整增量方案，未写入", nextStep: "停止写入，报告未连网络", unroutedNets: routed.unroutedNets };
        }
        if ((!hasNewCopper && !routed.ok) || (clearExisting && !routed.ok)) {
          if (strategy === "auto") return runClientBuiltinRoute(true);
          const message = `规则驱动布线方案未完成，未布通网络：${routed.unroutedNets.join(", ")}`;
          return { ...resumed, ok: false, saved: false, strategy, unroutedNets: routed.unroutedNets,
            warnings: [...(resumed?.warnings ?? []), message], message };
        }

        if (!hasNewCopper) {
          const warnings = checkPcbCopperConnectivity(pcb).map((finding) => finding.message);
          return {
            ok: routed.ok && warnings.length === 0, saved: false, strategy: "netclass_astar",
            tracksAdded: 0, viasAdded: 0, routedNets: routed.routedNets, unroutedNets: routed.unroutedNets,
            warnings: [...(resumed?.warnings ?? []), ...warnings], message: "无需新增走线或过孔"
          };
        }

        const pending: PendingRouteRecord = {
          relPath: pcb.relPath, layout: layoutKey(pcb), plan: routed, previous: resumed, planeNet
        };
        const code = buildApplyRoutesScript({ tracks: routed.tracks, vias: routed.vias, save, clearExisting });
        try {
          const result = await runIsolatedHeadless(cli, projectDir, async (sess) => {
            signal?.throwIfAborted();
            if (save) await routeState.savePendingRoute(resolvedRouteKey, pending);
            const receipt = await cli.invokeSession(sess.sessionId, code, { timeoutMs: 175_000, signal });
            // 不在 save 回执到达后立即销毁无头窗口。先让本批图元落盘，再独立执行关窗后的回读。
            if (save && receipt.ok && isRecord(receipt.value) && receipt.value["saved"] === true) {
              for (const wait of [0, 400, 1000]) {
                if (wait) await delay(wait, undefined, { signal });
                const current = await eprj3.queryGeometry(projectDir).catch(() => undefined);
                const board = current?.pcbs.find((item) => item.relPath === pending.relPath);
                if (!board) continue;
                pending.diskMissingBeforeClose = routed.tracks.filter((t) => !isRouteTrackCovered(t, board.tracks)).length;
                if (!pending.diskMissingBeforeClose && routed.vias.every((v) => isRouteViaPresent(v, board.vias))) break;
              }
            }
            return receipt;
          });
          signal?.throwIfAborted();
          const value = isRecord(result.value) ? result.value : {};
          const errors = Array.isArray(value["errors"]) ? value["errors"].map(String) : [];
          if (typeof value["committed"] === "boolean") pending.committed = value["committed"];
          if (value["saved"] === true && pending.committed === true) pending.savedConfirmed = true;
          const unconfirmed = value["unconfirmed"];
          if (typeof value["clientMissingTracks"] === "number") pending.clientMissingTracks = value["clientMissingTracks"];
          if (Array.isArray(unconfirmed)) pending.unconfirmed = unconfirmed.length;
          else if (typeof unconfirmed === "number") pending.unconfirmed = unconfirmed;
          if (value["rolledBack"] === true) {
            if (pendingRoute) await routeState.savePendingRoute(resolvedRouteKey, pendingRoute);
            else await routeState.deletePendingRoute(resolvedRouteKey);
          } else if (save) {
            await routeState.savePendingRoute(resolvedRouteKey, pending);
          }
          if (!result.ok || errors.length || (save && (!pending.committed || value["rolledBack"] === true)) || value["tracks"] !== routed.tracks.length ||
              value["vias"] !== routed.vias.length || value["saved"] !== save) {
            throw new Error(result.error?.message ?? (errors.join("；") || "客户端未确认全部走线、过孔与保存状态"));
          }
          if (save) return verifyPendingRoute(pending);
          return {
            ok: routed.ok, saved: false, strategy: "netclass_astar", tracksAdded: 0, viasAdded: 0,
            routedNets: routed.routedNets, unroutedNets: routed.unroutedNets, warnings: [],
            message: "布线预演已结束，试画已回滚"
          };
        } catch (error: unknown) {
          signal?.throwIfAborted();
          const detail = error instanceof Error ? error.message : String(error);
          if (routeState.peekPendingRoute(resolvedRouteKey) === pending) {
            pending.clientError = detail;
            await routeState.savePendingRoute(resolvedRouteKey, pending).catch(() => {});
            return verifyPendingRoute(pending);
          }
          return { ok: false, saved: false, strategy: "netclass_astar", warnings: [detail], message: "规则驱动布线失败：" + detail };
        }
      });
    },

    async captureScreenshots(
      projectDir: string,
      options: EdaScreenshotOptions
    ): Promise<EdaScreenshotResult> {
      const doc = options.doc ?? "both";
      const geom = await eprj3.queryGeometry(projectDir);
      const safeOutDir = await resolveSafeWritePath(workspaceRoot,
        options.outDir ?? projectOutputDir(workspaceRoot, projectDir));
      const screenshotDir = async (kind: EdaScreenshotItem["kind"]): Promise<string> => {
        const dir = options.outDir !== undefined ? safeOutDir : await resolveSafeWritePath(safeOutDir,
          drawingExportDir(kind === "sch" ? "sch" : "pcb"));
        await mkdir(dir, { recursive: true });
        return dir;
      };
      await mkdir(safeOutDir, { recursive: true });
      const schAnchor = geom.sheets
        .map((s) => `${s.sheetName}: ${s.components.filter((c) => c.kind === "component").length} 元件, ${s.wires.length} 导线`)
        .join("; ");
      const pcbAnchor = geom.pcbs
        .map((p) => `${p.pcbName}: ${p.components.length} 器件, ${p.tracks.length} 走线, ${p.vias.length} 过孔`)
        .join("; ");

      const images: EdaScreenshotItem[] = [];
      const seenKeys = new Set<string>();
      const capturedSheetIndexes = new Set<number>();
      const pushCapturedValue = async (rawVal: unknown, defaultKind: "sch" | "pcb"): Promise<void> => {
        const list: unknown[] =
          isRecord(rawVal) && Array.isArray(rawVal["captured"])
            ? rawVal["captured"]
            : isRecord(rawVal) && typeof rawVal["base64"] === "string"
              ? [{ kind: defaultKind, title: rawVal["name"] ?? defaultKind, base64: rawVal["base64"] }]
              : [];

        for (let i = 0; i < list.length; i += 1) {
          const item = list[i];
          if (!isRecord(item)) continue;
          const rawKind = item["kind"];
          const kind: EdaScreenshotItem["kind"] =
            rawKind === "pcb_3d"
              ? "pcb_3d"
              : rawKind === "pcb_2d"
                ? "pcb_2d"
                : rawKind === "pcb"
                  ? "pcb"
                  : "sch";
          const title =
            typeof item["title"] === "string" && item["title"].trim() !== ""
              ? item["title"].trim()
              : `${kind}-${i + 1}`;
          const pageId = kind === "sch" && typeof item["pageUuid"] === "string" ? item["pageUuid"] : undefined;
          const dedupKey = `${kind}:${pageId ?? title}`;
          if (seenKeys.has(dedupKey)) continue;
          const safeName = (pageId ? `${title}_${pageId}` : title).replace(/[^A-Za-z0-9_.-]/g, "_");
          const dir = await screenshotDir(kind);
          const filePath = await resolveSafeWritePath(dir, `${kind}_${safeName}.png`);

          if (typeof item["base64"] === "string" && item["base64"].trim() !== "") {
            const cleanB64 = item["base64"].replace(/^data:image\/\w+;base64,/, "");
            const buf = Buffer.from(cleanB64, "base64");
            if (!hasVisiblePngContent(buf)) continue;
            await writeFile(filePath, buf);
          } else if (typeof item["filePath"] === "string" && item["filePath"].trim() !== "") {
            const clientFilePath = await resolveSafeExistingPath(dir, item["filePath"]);
            if (!hasVisiblePngContent(await readFile(clientFilePath))) continue;
            seenKeys.add(dedupKey);
            images.push({
              kind,
              source: "client",
              title,
              filePath: clientFilePath,
              anchorSummary: kind === "sch" ? schAnchor : pcbAnchor
            });
            continue;
          } else {
            continue;
          }

          seenKeys.add(dedupKey);
          images.push({
            kind,
            source: "client",
            title,
            filePath,
            anchorSummary: kind === "sch" ? schAnchor : pcbAnchor
          });
        }
      };

      const wantSch = doc === "sch" || doc === "both" || doc === "all";
      const wantPcb = doc === "pcb" || doc === "both" || doc === "all";
      const wantPcb2d = doc === "pcb_2d" || doc === "all";
      const wantPcb3d = doc === "pcb_3d" || doc === "all";

      const computeSchCanvasBounds = (sheetIdx: number) => {
        const sheet = geom.sheets[sheetIdx];
        if (!sheet) return { minX: 0, minY: 0, maxX: 1169, maxY: 827 };
        let minX = 0, minY = 0, maxX = 1169, maxY = 827;
        for (const c of sheet.components) {
          if (c.origin.x < minX) minX = c.origin.x;
          if (c.origin.x > maxX) maxX = c.origin.x;
          if (c.origin.y < minY) minY = c.origin.y;
          if (c.origin.y > maxY) maxY = c.origin.y;
        }
        for (const w of sheet.wires) {
          for (const seg of w.segments) {
            for (const pt of [seg.start, seg.end]) {
              if (pt.x < minX) minX = pt.x;
              if (pt.x > maxX) maxX = pt.x;
              if (pt.y < minY) minY = pt.y;
              if (pt.y > maxY) maxY = pt.y;
            }
          }
        }
        return { minX, minY, maxX, maxY };
      };
      const computePcbCanvasBounds = () => {
        const ob = geom.pcbs[0]?.outline;
        if (ob && ob.widthMil > 0 && ob.heightMil > 0) {
          const padX = ob.widthMil * 0.05;
          const padY = ob.heightMil * 0.05;
          return {
            minX: ob.bbox.minX - padX,
            minY: ob.bbox.minY - padY,
            maxX: ob.bbox.maxX + padX,
            maxY: ob.bbox.maxY + padY
          };
        }
        return undefined;
      };

      // 同指纹全图客户端截图缓存复用：避免同一未修改工程重复冷启客户端，同时为 region 局部放大提供 0 冷启精确裁切源图
      const cacheCtx = await safeProjectCacheContext(projectDir);
      const screenshotCacheKey = cacheCtx ? `${cacheCtx.key}|${safeOutDir}` : undefined;
      const cachedFull = screenshotCacheKey ? lastFullScreenshots.get(screenshotCacheKey) : undefined;
      const validCachedImages: EdaScreenshotItem[] = [];
      if (cacheCtx && cachedFull && cachedFull.fingerprint === cacheCtx.fingerprint) {
        for (const img of cachedFull.images) {
          if (img.source !== "client") continue;
          const exists = await access(img.filePath).then(() => true, () => false);
          if (exists) validCachedImages.push(img);
        }
      }

      const cachedSchImages = validCachedImages.filter((img) => img.kind === "sch");
      const cachedPcbImages = validCachedImages.filter((img) => img.kind === "pcb");
      const cachedPcb2dImages = validCachedImages.filter((img) => img.kind === "pcb_2d");
      const cachedPcb3dImages = validCachedImages.filter((img) => img.kind === "pcb_3d");

      // 无 region 请求：若本次请求的全部文档类型均已在同指纹缓存中存在有效原生 PNG，直接命中返回
      if (!options.region && validCachedImages.length > 0) {
        const schReady = !wantSch || cachedSchImages.length >= geom.sheets.length;
        const pcbReady = !wantPcb || cachedPcbImages.length >= geom.pcbs.length;
        const pcb2dReady = !wantPcb2d || cachedPcb2dImages.length > 0;
        const pcb3dReady = !wantPcb3d || cachedPcb3dImages.length > 0;
        if (schReady && pcbReady && pcb2dReady && pcb3dReady) {
          const reused: EdaScreenshotItem[] = [
            ...(wantSch ? cachedSchImages : []),
            ...(wantPcb ? cachedPcbImages : []),
            ...(wantPcb2d ? cachedPcb2dImages : []),
            ...(wantPcb3d ? cachedPcb3dImages : [])
          ];
          return { ok: reused.length > 0, outDir: safeOutDir, images: reused };
        }
      }

      // 带 region 局部放大请求：优先基于同指纹高分辨率全图 PNG 精确裁切放大（零冷启且杜绝客户端 zoomToRegion 失效返回全图）
      if (options.region && !wantPcb2d && !wantPcb3d && validCachedImages.length > 0) {
        const croppedImages: EdaScreenshotItem[] = [];
        let canSatisfySch = !wantSch;
        let canSatisfyPcb = !wantPcb;
        if (wantSch && cachedSchImages.length >= geom.sheets.length && geom.sheets.length > 0) {
          let allCropped = true;
          for (let i = 0; i < geom.sheets.length; i += 1) {
            const srcImg = cachedSchImages[i];
            const rect = computeNormalizedCropRect(computeSchCanvasBounds(i), options.region);
            if (!srcImg || !rect) { allCropped = false; break; }
            const cropped = cropPngRegion(await readFile(srcImg.filePath), rect);
            if (!cropped || !hasVisiblePngContent(cropped)) { allCropped = false; break; }
            const baseStem = basename(srcImg.filePath, ".png");
            const outPath = await resolveSafeWritePath(await screenshotDir("sch"), `${baseStem}_region.png`);
            await writeFile(outPath, cropped);
            croppedImages.push({ ...srcImg, filePath: outPath, captureMethod: "region" });
          }
          canSatisfySch = allCropped;
        }
        if (wantPcb && cachedPcbImages.length >= geom.pcbs.length && geom.pcbs.length > 0) {
          const pcbBounds = computePcbCanvasBounds();
          const rect = pcbBounds ? computeNormalizedCropRect(pcbBounds, options.region) : undefined;
          let allCropped = Boolean(rect);
          if (rect) {
            for (const srcImg of cachedPcbImages) {
              const cropped = cropPngRegion(await readFile(srcImg.filePath), rect);
              if (!cropped || !hasVisiblePngContent(cropped)) { allCropped = false; break; }
              const baseStem = basename(srcImg.filePath, ".png");
              const outPath = await resolveSafeWritePath(await screenshotDir("pcb"), `${baseStem}_region.png`);
              await writeFile(outPath, cropped);
              croppedImages.push({ ...srcImg, filePath: outPath, captureMethod: "region" });
            }
          }
          canSatisfyPcb = allCropped;
        }
        if (canSatisfySch && canSatisfyPcb && croppedImages.length > 0) {
          return { ok: true, outDir: safeOutDir, images: croppedImages };
        }
      }

      // 对齐官方 scripts/eda.js：将原理图逐页截图、PCB 画布与 2D/3D 预览拆分为独立轻调用，避免单次重脚本超时
      let schErrors = new Map<number, string>();
      let schCaptureError: string | undefined;
      let pcbCaptureError: string | undefined;
      try {
        await runScopedReadOnly(projectDir, async (sess) => {
          if (wantSch) {
            try {
              const listRes = await cli.invokeSession(sess.sessionId, CLIENT_LIST_SCH_PAGES_SCRIPT, {
                timeoutMs: 45_000
              });
              if (!listRes.ok || !Array.isArray(listRes.value)) {
                throw new Error("无法读取客户端原理图页列表");
              }
              const captured = await captureSchematicPages(geom.sheets, listRes.value, !!options.region, async (pageUuid, viewport) => {
                const response = await cli.invokeSession(sess.sessionId, CLIENT_SCREENSHOT_SCH_PAGE_SCRIPT, {
                  args: { pageUuid, viewport, ...(options.region ? { region: options.region } : {}) }, timeoutMs: 90_000
                });
                if (!response.ok) throw new Error(response.error?.message ?? "原理图截图调用失败");
                const value = response.value;
                const item: unknown = isRecord(value) && Array.isArray(value.captured) ? value.captured[0] : value;
                if (!isRecord(item) || (item.kind !== undefined && item.kind !== "sch") ||
                    (item.pageUuid !== undefined && item.pageUuid !== pageUuid)) throw new Error("返回图页与请求不一致");
                if (typeof item.base64 === "string") return Buffer.from(item.base64.replace(/^data:[^,]+;base64,/i, ""), "base64");
                if (typeof item.filePath === "string") return readFile(await resolveSafeExistingPath(await screenshotDir("sch"), item.filePath));
                throw new Error("原理图导出无图像数据");
              });
              schErrors = captured.errors;
              for (const [index, sheet] of geom.sheets.entries()) {
                const frame = captured.frames.get(index);
                if (!frame) continue;
                let finalBytes = frame.bytes;
                let finalMethod = frame.method;
                // 若带 region 且客户端 renderRegion 失败回退为全图 viewport，自动做确定性像素裁切放大
                if (options.region && frame.method !== "region") {
                  const rect = computeNormalizedCropRect(computeSchCanvasBounds(index), options.region);
                  const cropped = rect ? cropPngRegion(frame.bytes, rect) : undefined;
                  if (cropped && hasVisiblePngContent(cropped)) {
                    finalBytes = cropped;
                    finalMethod = "region";
                  }
                }
                const safeName = (sheet.sheetName + "_" + frame.uuid).replace(/[^A-Za-z0-9_.-]/g, "_");
                const path = await resolveSafeWritePath(await screenshotDir("sch"), "sch_" + safeName + (options.region ? "_region" : "") + ".png");
                await writeFile(path, finalBytes);
                images.push({ kind: "sch", title: sheet.sheetName, source: "client", filePath: path,
                  anchorSummary: schAnchor, captureMethod: finalMethod });
                capturedSheetIndexes.add(index);
              }
            } catch (err: unknown) {
              schCaptureError = err instanceof Error ? err.message : String(err);
            }
          }

          if (wantPcb && !images.some((img) => img.kind === "pcb")) {
            try {
              const pcbRes = await cli.invokeSession(sess.sessionId, CLIENT_SCREENSHOT_PCB_SCRIPT, {
                args: {
                  outDir: await screenshotDir("pcb"),
                  ...(options.region ? { region: options.region } : {})
                },
                timeoutMs: 90_000
              });
              if (!pcbRes.ok) {
                throw new Error(pcbRes.error?.message ?? "PCB 截图调用失败");
              }
              await pushCapturedValue(pcbRes.value, "pcb");
            } catch (err: unknown) {
              pcbCaptureError = err instanceof Error ? err.message : String(err);
            }
          }

          if (wantPcb2d) {
            try {
              const res2d = await cli.invokeSession(sess.sessionId, CLIENT_SCREENSHOT_PCB_PREVIEW_SCRIPT, {
                args: { mode: "pcb_2d" },
                timeoutMs: 90_000
              });
              if (res2d.ok) {
                await pushCapturedValue(res2d.value, "pcb");
              }
            } catch {
              // 2D 预览在部分无头显卡环境下可能不可用，忽略不阻断主截图
            }
          }

          if (wantPcb3d) {
            try {
              const res3d = await cli.invokeSession(sess.sessionId, CLIENT_SCREENSHOT_PCB_PREVIEW_SCRIPT, {
                args: { mode: "pcb_3d", views3d: options.views3d ?? ["top", "iso"] },
                timeoutMs: 120_000
              });
              if (res3d.ok) {
                await pushCapturedValue(res3d.value, "pcb");
              }
            } catch {
              // 3D WebGL 预览在无 GPU 无头环境可能不可用，忽略不阻断主截图
            }
          }
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!schCaptureError) schCaptureError = msg;
        if (!pcbCaptureError) pcbCaptureError = msg;
      }

      // 若 Live Watch 可见窗口在原理图截图后渲染进程 OOM/崩溃导致仅 PCB 截图缺失，切独立无头会话补拍一次 PCB 原生截图
      if (wantPcb && !images.some((img) => img.kind === "pcb") && pcbCaptureError && RENDER_CRASH_RE.test(pcbCaptureError)) {
        try {
          await cli.cleanupOrphanHeadlessSessions?.().catch(() => 0);
          const fresh = await cli.openHeadlessSession(projectDir);
          try {
            const pcbRes = await cli.invokeSession(fresh.sessionId, CLIENT_SCREENSHOT_PCB_SCRIPT, {
              args: {
                outDir: await screenshotDir("pcb"),
                ...(options.region ? { region: options.region } : {})
              },
              timeoutMs: 90_000
            });
            if (pcbRes.ok) {
              await pushCapturedValue(pcbRes.value, "pcb");
              if (images.some((img) => img.kind === "pcb")) {
                pcbCaptureError = undefined;
              }
            }
          } finally {
            await cli.closeSession(fresh.sessionId).catch(() => {});
          }
        } catch {
          // 补拍失败时沿用下方离线预览降级并保留原错误诊断
        }
      }

      // 若客户端无头模式未产出原理图或 PCB 图像，仅对缺失的一侧降级为离线几何渲染 PNG 预览（显式标注来源）
      const hasPcbImg = images.some((img) => img.kind === "pcb");
      const pcbFallbackNote = pcbCaptureError
        ? `[离线几何渲染预览（客户端 PCB 截图不可用: ${pcbCaptureError}）]`
        : "[离线几何渲染预览（无头客户端未返回 PCB 帧，真实丝印/3D/铺铜仍需在客户端复核）]";

      if (wantSch) {
        for (const [index, sheet] of geom.sheets.entries()) {
          if (capturedSheetIndexes.has(index)) continue;
          const reason = schErrors.get(index) ?? schCaptureError ?? "客户端图页无法与工程唯一匹配";
          const safeName = sheet.sheetName.replace(/[^A-Za-z0-9_.-]/g, "_");
          const filePath = await resolveSafeWritePath(await screenshotDir("sch"), `sch_${safeName}_offline.png`);
          await writeFile(filePath, renderOfflineSchematicPng(sheet));
          images.push({
            kind: "sch",
            source: "offline",
            title: `${sheet.sheetName} (offline preview)`,
            filePath,
            anchorSummary: `[离线几何渲染预览（客户端原理图截图不可用: ${reason}）] ${schAnchor}`
          });
        }
      }

      if (wantPcb && !hasPcbImg) {
        for (const pcb of geom.pcbs) {
          const safeName = pcb.pcbName.replace(/[^A-Za-z0-9_.-]/g, "_");
          const filePath = await resolveSafeWritePath(await screenshotDir("pcb"), `pcb_${safeName}_offline.png`);
          await writeFile(filePath, renderOfflinePcbPng(pcb));
          images.push({
            kind: "pcb",
            source: "offline",
            title: `${pcb.pcbName} (offline preview)`,
            filePath,
            anchorSummary: `${pcbFallbackNote} ${pcbAnchor}`
          });
        }
      }

      if (!options.region && cacheCtx && screenshotCacheKey) {
        const clientImages = images.filter((img) => img.source === "client");
        if (clientImages.length > 0) {
          const merged = new Map<string, EdaScreenshotItem>();
          for (const prev of validCachedImages) merged.set(`${prev.kind}:${prev.filePath}`, prev);
          for (const cur of clientImages) merged.set(`${cur.kind}:${cur.filePath}`, cur);
          lastFullScreenshots.set(screenshotCacheKey, {
            fingerprint: cacheCtx.fingerprint,
            outDir: safeOutDir,
            images: [...merged.values()]
          });
        }
      }

      return {
        ok: images.length > 0,
        outDir: safeOutDir,
        images
      };
    },

    async getLastManufacturingExport(projectDir): Promise<EdaManufactureExportResult | undefined> {
      const entry = lastExports.get(await resolveSafeExistingPath(workspaceRoot, projectDir));
      if (!entry || entry.fingerprint !== await fingerprintProject(projectDir)) return undefined;
      const current = await Promise.all(Object.values(entry.result.nativeArtifacts ?? {}).map(async (artifact) => {
        const path = await resolveSafeExistingPath(entry.result.outDir, artifact.path).catch(() => undefined);
        if (!path) return false;
        const digest = await readFile(path).then((content) => createHash("sha256").update(content).digest("hex"),
          () => undefined);
        return digest === artifact.sha256;
      }));
      return current.every(Boolean) ? entry.result : undefined;
    },

    async exportManufacturingPackage(
      projectDir: string,
      options: EdaManufactureExportOptions
    ): Promise<EdaManufactureExportResult> {
      assertRouteSettled(await resolveSafeWritePath(workspaceRoot, projectDir));
      const includeGerber = options.includeGerber !== false;
      const includeBom = options.includeBom !== false;
      const includeCpl = options.includeCpl !== false;
      const includeSchPdf = options.includeSchPdf === true;
      const includeSchSvg = options.includeSchSvg === true;
      const includePcbPdf = options.includePcbPdf === true;
      const includeStep3d = options.includeStep3d === true;
      const includeIbom = options.includeIbom === true;
      const includeDsn = options.includeDsn === true;
      const includeOdb = options.includeOdb === true;
      const includeIpcD356A = options.includeIpcD356A === true;
      if (includeGerber || includeOdb) {
        const project = await loadEprj3Project(workspaceRoot, projectDir);
        const errors = project.pcbs.flatMap((pcb) =>
          checkPourEvidence(pcb.mainDoc.activeRecords, parseBoardOutline(pcb)?.bbox)
        ).filter((finding) => finding.severity === "error");
        if (errors.length) throw new Error(errors.map((finding) => finding.message).join("；"));
      }
      const requested = Object.entries({
        gerber: includeGerber, bom: includeBom, cpl: includeCpl, schPdf: includeSchPdf,
        schSvg: includeSchSvg, pcbPdf: includePcbPdf, step3d: includeStep3d, ibom: includeIbom,
        dsn: includeDsn, odb: includeOdb, ipcD356A: includeIpcD356A
      }).filter(([, enabled]) => enabled).map(([kind]) => kind);
      const projectKey = await resolveSafeExistingPath(workspaceRoot, projectDir);
      const fingerprint = await fingerprintProject(projectDir);
      const prevEntry = lastExports.get(projectKey);
      const prevSameFp = prevEntry && prevEntry.fingerprint === fingerprint ? prevEntry.result : undefined;
      if (prevEntry && prevEntry.fingerprint !== fingerprint) {
        lastExports.delete(projectKey);
      }

      const safeOutDir = await resolveSafeWritePath(workspaceRoot,
        options.outDir ?? projectOutputDir(workspaceRoot, projectKey));
      await mkdir(safeOutDir, { recursive: true });
      const artifactDir = async (kind: string): Promise<string> => {
        if (options.outDir !== undefined) return safeOutDir;
        const dir = await resolveSafeWritePath(safeOutDir, manufacturingSubdir(kind));
        await mkdir(dir, { recursive: true });
        return dir;
      };

      const exportedFiles: string[] = [];
      const warnings: string[] = [];

      // 1. 生成确定性离线 BOM & CPL 摘要 CSV（源自 .eprj3 真实几何，便于立创 SMT 核对）
      if (includeBom) {
        const geom = await eprj3.queryGeometry(projectDir);
        const bomLines = ["Designator,Value,Footprint,Layer,X_mil,Y_mil,Angle"];
        const pcb = geom.pcbs[0];
        if (pcb) {
          for (const c of pcb.components) {
            bomLines.push(
              [
                csvEscape(c.designator),
                csvEscape(c.value),
                csvEscape(c.footprintName),
                c.layerId === 2 ? "Bottom" : "Top",
                String(c.origin.x),
                String(c.origin.y),
                String(c.angle)
              ].join(",")
            );
          }
        }
        exportedFiles.push(await publishExportFile(await artifactDir("bom"), "bom_offline_audit.csv", `${bomLines.join("\n")}\n`));
      }

      // 2. 经客户端无头会话分批触发原生导出（核心制板包 gerber/bom/cpl 与重型图纸/3D PDF 隔离调用，避免单个 PDF 渲染超时拖垮核心制板包）
      //    超过 4.5MB 的大文件（如 3D STEP 模型）自动在同一会话内分片拉取，规避客户端 8MB 单次 invoke 返回上限
      const exportBatches: Array<{ readonly label: string; readonly args: Record<string, boolean>; readonly timeoutMs: number }> = [];
      if (includeGerber || includeBom || includeCpl) {
        exportBatches.push({
          label: "gerber/bom/cpl",
          args: { includeGerber, includeBom, includeCpl },
          timeoutMs: 180_000
        });
      }
      if (includeSchPdf || includeSchSvg) {
        exportBatches.push({
          label: "schPdf/schSvg",
          args: { includeSchPdf, includeSchSvg },
          timeoutMs: 180_000
        });
      }
      if (includePcbPdf) {
        exportBatches.push({
          label: "pcbPdf",
          args: { includePcbPdf },
          timeoutMs: 180_000
        });
      }
      if (includeStep3d || includeIbom || includeDsn || includeOdb || includeIpcD356A) {
        exportBatches.push({
          label: "step3d/ibom/dsn/odb/ipcD356A",
          args: { includeStep3d, includeIbom, includeDsn, includeOdb, includeIpcD356A },
          timeoutMs: 240_000
        });
      }
      const cliVal = exportBatches.length === 0 ? undefined : await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const CHUNK_SIZE = 4_000_000;
        const hydratedItems: unknown[] = [];
        const errors: unknown[] = [];
        const baseFlags = {
          includeGerber: false, includeBom: false, includeCpl: false,
          includeSchPdf: false, includeSchSvg: false, includePcbPdf: false,
          includeStep3d: false, includeIbom: false, includeDsn: false,
          includeOdb: false, includeIpcD356A: false
        };
        for (const batch of exportBatches) {
          const res = await cli.invokeSession(sess.sessionId, CLIENT_EXPORT_MFG_SCRIPT, {
            args: { ...baseFlags, ...batch.args, outDir: safeOutDir },
            timeoutMs: batch.timeoutMs
          }).catch((err: unknown) => ({ ok: false as const, error: { message: err instanceof Error ? err.message : String(err) }, value: undefined }));
          if (!res.ok) {
            errors.push(`${batch.label}: 客户端制造文件导出失败: ${res.error?.message ?? "未知错误"}`);
            continue;
          }
          const val = res.value;
          if (!isRecord(val)) continue;
          if (Array.isArray(val["errors"])) errors.push(...val["errors"]);
          if (!Array.isArray(val["items"])) continue;
          for (const rawItem of val["items"]) {
            if (!isRecord(rawItem)) continue;
            const chunkId = typeof rawItem["chunkId"] === "string" ? rawItem["chunkId"] : undefined;
            const totalLength = typeof rawItem["totalLength"] === "number" ? rawItem["totalLength"] : 0;
            if (chunkId && Number.isSafeInteger(totalLength) && totalLength > 0) {
              const parts: string[] = [];
              for (let offset = 0; offset < totalLength; offset += CHUNK_SIZE) {
                const isLast = offset + CHUNK_SIZE >= totalLength;
                const length = Math.min(CHUNK_SIZE, totalLength - offset);
                const cRes = await cli.invokeSession(sess.sessionId, CLIENT_READ_EXPORT_CHUNK_SCRIPT, {
                  args: { chunkId, offset, length, release: isLast },
                  timeoutMs: 60_000
                }).catch((err: unknown) => {
                  errors.push(`${String(rawItem["key"])}: ${err instanceof Error ? err.message : String(err)}`);
                  return undefined;
                });
                if (!cRes?.ok || !isRecord(cRes.value) || cRes.value["totalLength"] !== totalLength ||
                    typeof cRes.value["slice"] !== "string" || cRes.value["slice"].length !== length) {
                  break;
                }
                parts.push(cRes.value["slice"]);
              }
              const base64 = parts.join("");
              if (base64.length === totalLength) {
                hydratedItems.push({ ...rawItem, base64 });
              } else {
                errors.push(`${String(rawItem["key"])}: 分块下载不完整`);
              }
            } else {
              hydratedItems.push(rawItem);
            }
          }
        }
        return { items: hydratedItems, errors };
      }).catch((err: unknown) => {
        warnings.push(`客户端制造导出未完成：${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      });

      const exportedKinds = new Set<string>();
      const nativeArtifacts: Record<string, { path: string; sha256: string }> = {};
      const clientErrors: string[] = [];
      if (isRecord(cliVal)) {
        if (Array.isArray(cliVal["items"])) {
          for (const rawItem of cliVal["items"]) {
            if (!isRecord(rawItem)) continue;
            const key = rawItem["key"];
            if (typeof key !== "string" || !requested.includes(key) || exportedKinds.has(key)) continue;
            const rawName = typeof rawItem["filename"] === "string" ? rawItem["filename"].trim() : "";
            const base64 = typeof rawItem["base64"] === "string" ? rawItem["base64"].trim() : "";
            if (!rawName || !base64) continue;
            const safeName = rawName.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/[. ]+$/, "");
            const rawBuf = Buffer.from(base64, "base64");
            if (!safeName || rawBuf.length === 0 || rawBuf.toString("base64") !== base64) {
              clientErrors.push(`${key}: 文件名或 Base64 内容无效`);
              continue;
            }
            // 嘉立创EDA专业版 CSV 导出（BOM/CPL）实际使用 UTF-16LE（0xFF 0xFE BOM），统一转为 UTF-8 便于下游工具与审阅读取
            const content = safeName.toLowerCase().endsWith(".csv") && rawBuf[0] === 0xff && rawBuf[1] === 0xfe
              ? rawBuf.subarray(2).toString("utf16le") : rawBuf;
            try {
              const dir = await artifactDir(key);
              const path = await resolveSafeWritePath(dir, safeName);
              if (exportedFiles.some((file) => process.platform === "win32" ? file.toLowerCase() === path.toLowerCase() : file === path)) {
                throw new Error(`导出文件名重复 '${safeName}'`);
              }
              const publishedPath = await publishExportFile(dir, safeName, content);
              exportedFiles.push(publishedPath);
              nativeArtifacts[key] = { path: publishedPath, sha256: createHash("sha256").update(content).digest("hex") };
              exportedKinds.add(key);
              if (key === "bom") {
                const bomText = typeof content === "string" ? content : content.toString("utf-8");
                warnings.push(...auditExportedBomStock(bomText));
                // 将嘉立创真实 BOM 导出的现货/0库存实测数据回写到几何缓存，供后续预检 PRE024 拦截 0 库存料号
                const stockByLcsc = parseExportedBomStock(bomText);
                if (stockByLcsc.size > 0) {
                  try {
                    const cachePath = await resolveSafeExistingPath(workspaceRoot, ".lineda/cache/lcsc-geometry-cache.json");
                    const parsed: unknown = JSON.parse(await readFile(cachePath, "utf-8"));
                    if (isRecord(parsed) && isRecord(parsed["entries"])) {
                      let dirty = false;
                      for (const entry of Object.values(parsed["entries"])) {
                        if (!isRecord(entry) || !isRecord(entry["device"])) continue;
                        const sid = typeof entry["device"]["supplierId"] === "string"
                          ? entry["device"]["supplierId"].trim().toUpperCase()
                          : "";
                        const liveStock = sid ? stockByLcsc.get(sid) : undefined;
                        if (liveStock !== undefined && entry["device"]["stock"] !== liveStock) {
                          entry["device"]["stock"] = liveStock;
                          entry["stockUpdatedAt"] = Date.now();
                          dirty = true;
                        }
                      }
                      if (dirty) {
                        await writeFile(cachePath, `${JSON.stringify({ ...parsed, updatedAt: new Date().toISOString() }, null, 2)}\n`, "utf-8");
                      }
                    }
                  } catch {
                    // 缓存文件不存在或只读时忽略，不阻断 BOM 导出
                  }
                }
              }
            } catch (err: unknown) {
              clientErrors.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
        if (Array.isArray(cliVal["errors"])) {
          for (const errItem of cliVal["errors"]) {
            if (typeof errItem === "string" && errItem.trim() !== "") {
              clientErrors.push(errItem.trim());
            }
          }
        }
      }

      for (const errMsg of clientErrors) {
        warnings.push(`客户端单项导出失败: ${errMsg}`);
      }

      const missingArtifacts = requested.filter((kind) => !exportedKinds.has(kind));
      if (missingArtifacts.length > 0) warnings.push(`缺少客户端制造产物：${missingArtifacts.join(", ")}`);

      warnings.push(
        "投产前务必在嘉立创EDA专业版客户端与 Gerber 查看器中人工核对丝印、开窗、阻焊桥、板框槽孔与 SMT 极性方向。"
      );

      const sameProject = fingerprint === await fingerprintProject(projectDir);
      if (!sameProject) {
        warnings.push("导出期间工程源文件有变化，请在当前工程上重新导出。");
        lastExports.delete(projectKey);
      }
      const result: EdaManufactureExportResult = {
        ok: missingArtifacts.length === 0 && sameProject,
        missingArtifacts,
        outDir: safeOutDir,
        exportedFiles,
        nativeArtifacts,
        warnings
      };
      if (requested.length > 0 && sameProject) {
        // 同指纹下增量合并已验证的原生产物（例如先导 gerber/bom/cpl 成功，再单独补导可选 pcbPdf 失败时，保留先前已校验的制板包）
        const mergedNativeArtifacts: Record<string, { readonly path: string; readonly sha256: string }> = {
          ...(prevSameFp?.nativeArtifacts ?? {}),
          ...nativeArtifacts
        };
        const mergedFiles: string[] = [];
        const seenFiles = new Set<string>();
        for (const f of [...(prevSameFp?.exportedFiles ?? []), ...exportedFiles]) {
          const norm = process.platform === "win32" ? f.toLowerCase() : f;
          if (!seenFiles.has(norm)) {
            seenFiles.add(norm);
            mergedFiles.push(f);
          }
        }
        const mergedMissing = [
          ...new Set([
            ...(prevSameFp?.missingArtifacts ?? []),
            ...missingArtifacts
          ])
        ].filter((kind) => !mergedNativeArtifacts[kind]);
        const mergedWarnings = [
          ...new Set([
            ...(prevSameFp?.warnings ?? []).filter((w) => !w.startsWith("缺少客户端制造产物：")),
            ...warnings.filter((w) => !w.startsWith("缺少客户端制造产物："))
          ])
        ];
        if (mergedMissing.length > 0) {
          mergedWarnings.push(`缺少客户端制造产物：${mergedMissing.join(", ")}`);
        }
        const cachedResult: EdaManufactureExportResult = {
          ok: mergedMissing.length === 0,
          missingArtifacts: mergedMissing,
          outDir: safeOutDir,
          exportedFiles: mergedFiles,
          nativeArtifacts: mergedNativeArtifacts,
          warnings: mergedWarnings
        };
        lastExports.set(projectKey, { fingerprint, result: cachedResult });
      }
      return result;
    }
  };
  return service;
}
