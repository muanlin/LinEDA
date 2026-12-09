/**
 * LinEDA - 客户端复核、铺铜、截图与制造文件导出领域服务 (manufacture)
 *
 * 通过 `JlcCliService` 无头会话驱动嘉立创EDA专业版官方 Extension API，
 * 结合 `Eprj3EngineService` 提供结构化几何锚点（供多模态视觉自检）与离线 BOM 兜底导出。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  EdaAutoRouteResult,
  EdaClientDrcResult,
  EdaClientDrcViolation,
  EdaClientNetlistResult,
  EdaCopperPourRequest,
  EdaCopperPourResult,
  EdaManufactureExportOptions,
  EdaManufactureExportResult,
  EdaManufactureService,
  EdaPcbRulesConfigRequest,
  EdaPcbRulesResult,
  EdaScreenshotItem,
  EdaScreenshotOptions,
  EdaScreenshotResult,
  Eprj3EngineService,
  JlcCliService
} from "../../contracts/services/eda.ts";
import { resolveSafeWritePath } from "../../core/shared/path-guard.ts";
import { autoRoutePcbGeometry, type AutoRoutePcbOptions } from "../design/auto-route.ts";
import { renderOfflinePcbPng, renderOfflineSchematicPng } from "./offline-preview.ts";

/** 使用独立无头会话执行（避免 Live Watch 附着未刷新的桌面窗口导致旧画布覆盖磁盘或截图阻塞） */
async function runIsolatedHeadless<T>(
  cli: JlcCliService,
  projectDir: string,
  fn: (session: { readonly sessionId: string }) => Promise<T>
): Promise<T> {
  const session = await cli.openHeadlessSession(projectDir);
  try {
    return await fn(session);
  } finally {
    await cli.closeSession(session.sessionId).catch(() => {});
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const WAIT_LIST_HELPER = `
async function waitList(fn) {
  for (let i = 0; i < 35; i++) {
    await eda.dmt_Project.waitForReady().catch(() => {});
    const arr = await fn().catch(() => []);
    if (Array.isArray(arr) && arr.length > 0) return arr;
    await new Promise((r) => setTimeout(r, 300));
  }
  return [];
}
async function openAndActivateDoc(uuid, expectedDocType) {
  let lastTabId = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const tabId = await eda.dmt_EditorControl.openDocument(uuid).catch(() => null);
    if (tabId) {
      lastTabId = tabId;
      if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
        await Promise.race([
          eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {}),
          new Promise((r) => setTimeout(r, 15_000))
        ]);
      }
    }
    await new Promise((r) => setTimeout(r, 400));
    if (
      expectedDocType !== undefined &&
      eda.dmt_SelectControl &&
      typeof eda.dmt_SelectControl.getCurrentDocumentInfo === "function"
    ) {
      const info = await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => null);
      if (info && info.documentType === expectedDocType && (!uuid || info.uuid === uuid)) {
        return tabId || info.tabId || true;
      }
    } else if (tabId) {
      return tabId;
    }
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
const hasSchHardError = violations.some((v) => v && v.type !== "warn" && v.severity !== "warning");
let pcbPassed = true;
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo()).catch(() => []);
if (pcbs.length > 0 && eda.pcb_Drc) {
  await openAndActivateDoc(pcbs[0].uuid, 3);
  await new Promise((r) => setTimeout(r, 800));
  let detailed = null;
  if (typeof eda.pcb_Drc.checkDetailed === "function") {
    detailed = await eda.pcb_Drc.checkDetailed({ includeGroups: true }).catch(() => null);
  }
  if (detailed && typeof detailed === "object" && typeof detailed.state === "string") {
    const failedItems = typeof detailed.failedItems === "number" ? detailed.failedItems : 0;
    const totalCount = typeof detailed.totalCount === "number" ? detailed.totalCount : 0;
    const list = Array.isArray(detailed.violations) ? detailed.violations : [];
    if (detailed.state !== "passed" || totalCount > 0 || failedItems > 0 || list.length > 0) {
      pcbPassed = false;
      for (const item of list.slice(0, 30)) {
        if (!item || typeof item !== "object") continue;
        const pos = item.position && typeof item.position === "object"
          ? "(" + Math.round(Number(item.position.x || 0)) + "," + Math.round(Number(item.position.y || 0)) + ")mil"
          : "";
        const distInfo =
          typeof item.minDistance === "number" && typeof item.clearance === "number"
            ? " [实测=" + (item.minDistance * 10).toFixed(2) + "mil < 要求=" + (item.clearance * 10).toFixed(2) + "mil]"
            : "";
        const objs = [item.obj1Type, item.obj2Type].filter(Boolean).join("↔");
        const ruleName = item.ruleName || item.errorType || "CLIENT_PCB_DRC";
        const msg =
          "[PCB] " +
          (item.errorType || ruleName) +
          (objs ? " (" + objs + ")" : "") +
          (pos ? " @" + pos : "") +
          distInfo;
        violations.push({
          type: "error",
          rule: ruleName,
          message: msg,
          primitives: []
        });
      }
      if (list.length === 0) {
        violations.push({
          type: "error",
          rule: "CLIENT_PCB_DRC",
          message: "嘉立创EDA客户端原生 PCB DRC 未通过（state=" + detailed.state + ", totalCount=" + totalCount + ", failedItems=" + failedItems + "）。",
          primitives: []
        });
      }
    }
  } else if (typeof eda.pcb_Drc.check === "function") {
    const pcbRes = await eda.pcb_Drc.check(true, false).catch(() => null);
    if (pcbRes === false) {
      pcbPassed = false;
      violations.push({
        type: "error",
        rule: "CLIENT_PCB_DRC",
        message: "嘉立创EDA客户端原生 PCB DRC 返回未通过（false），存在间距/封装/未连接飞线或铺铜违规，请在客户端 PCB DRC 面板核查明细。",
        primitives: []
      });
    } else if (Array.isArray(pcbRes)) {
      for (const item of pcbRes) {
        if (typeof item === "string") {
          pcbPassed = false;
          violations.push({ type: "error", rule: "CLIENT_PCB_DRC", message: item, primitives: [] });
        } else if (item && typeof item === "object") {
          const prims = Array.isArray(item.primitives) ? item.primitives : [];
          const hasMsg = typeof item.message === "string" && item.message.trim() !== "";
          if (prims.length === 0 && !hasMsg) continue;
          violations.push({
            type: item.type || "error",
            rule: item.rule || "CLIENT_PCB_DRC",
            net: item.net || undefined,
            message: hasMsg ? item.message : undefined,
            primitives: prims
          });
        }
      }
    }
  }
}
const hasHardError = hasSchHardError || !pcbPassed || violations.some((v) => v && v.type !== "warn" && v.severity !== "warning");
return { passed: allPassed && pcbPassed && !hasHardError, schPassed: allPassed && !hasSchHardError, pcbPassed, violations, checkedPages: pages.length };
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

const summarize = async () => {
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

await eda.pcb_Drc.overwriteCurrentRuleConfiguration(cfg);

if (Array.isArray(req.trackRules) && typeof eda.pcb_Drc.createNetClass === "function") {
  for (const tr of req.trackRules) {
    if (!tr || !tr.name || !Array.isArray(tr.nets) || tr.nets.length === 0) continue;
    await eda.pcb_Drc.createNetClass(tr.name.trim(), tr.nets.map(String), null).catch(() => {});
  }
}
if (trackBindings.size > 0 || copperBindings.size > 0) {
  const netRules = await eda.pcb_Drc.getNetRules().catch(() => []);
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
    await eda.pcb_Drc.overwriteNetRules(netRules).catch(() => {});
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

if (eda.pcb_Document && typeof eda.pcb_Document.save === "function") {
  await eda.pcb_Document.save().catch(() => {});
}
return { ok: true, action: "configure", appliedTrackRules, appliedCopperRules, ...(await summarize()) };
`;

const CLIENT_POUR_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) {
  throw new Error("工程中未找到 PCB 文档");
}
await openAndActivateDoc(pcbs[0].uuid, 3);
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
    await eda.pcb_Drc.overwriteCurrentRuleConfiguration(cfg).catch(() => {});
  }
}

const [x1, y1, x2, y2] = outline;
const minX = Math.min(x1, x2);
const maxY = Math.max(y1, y2);
const w = Math.abs(x2 - x1);
const h = Math.abs(y2 - y1);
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
  const existingPours = await eda.pcb_PrimitivePour.getAll().catch(() => []);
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
    if (pid && targetLayerSet.has(pLayer) && (!pNet || pNet === net)) {
      await eda.pcb_PrimitivePour.delete(pid).catch(() => {});
      removedPreviousCount += 1;
    }
  }
  if (removedPreviousCount > 0) {
    await new Promise((r) => setTimeout(r, 300));
  }
}
const pours = [];
let anyFilled = false;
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
  let attempt = await tryCreateAndFill(layerId, x1, y1, x2, y2);
  // 若贴近板边被安全间距规则清零导致 filled=false，按官方 skill 经验内缩 15 mil 重试一次
  if (!attempt.filled && w > 80 && h > 80) {
    if (attempt.id && typeof eda.pcb_PrimitivePour.delete === "function") {
      await eda.pcb_PrimitivePour.delete(attempt.id).catch(() => {});
    }
    const inset = 15;
    attempt = await tryCreateAndFill(layerId, x1 + inset, y1 + inset, x2 - inset, y2 - inset);
  }
  if (attempt.filled) anyFilled = true;
  pours.push({ layerId, id: attempt.id, filled: attempt.filled });
}
if (!anyFilled) {
  if (typeof eda.pcb_PrimitivePour.rebuildAllCopperRegions === "function") {
    await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
    anyFilled = true;
  } else if (typeof eda.pcb_PrimitivePour.rebuildCopperRegion === "function") {
    await eda.pcb_PrimitivePour.rebuildCopperRegion();
    anyFilled = true;
  }
}
if (eda.pcb_Document && typeof eda.pcb_Document.save === "function") {
  await eda.pcb_Document.save().catch(() => {});
}
return { rebuilt: anyFilled, removedPreviousCount, layers, net, fillMethod: effFill, pours };
`;

const CLIENT_AUTOROUTE_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) {
  throw new Error("工程中未找到 PCB 文档");
}
const tabId = await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
if (tabId && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
  await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {});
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

const pollJob = async (jobId, maxWaitMs = 90000) => {
  if (!jobId || typeof eda.pcb_Document.getAutoJobStatus !== "function") return null;
  const deadline = Date.now() + maxWaitMs;
  let lastStatus = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 800));
    lastStatus = await eda.pcb_Document.getAutoJobStatus(jobId).catch(() => null);
    const st = lastStatus && (lastStatus.status || lastStatus.state || "");
    if (/done|finish|complete|success|fail|error|cancel/i.test(String(st))) {
      break;
    }
  }
  return lastStatus;
};

if (clearExisting && typeof eda.pcb_Document.clearRouting === "function") {
  await eda.pcb_Document.clearRouting().catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
}

let fanoutApplied = false;
if (fanoutFinePitch && typeof eda.pcb_Document.fanout === "function") {
  try {
    const comps = await eda.pcb_PrimitiveComponent.getAll().catch(() => []);
    const fineIds = [];
    for (const c of comps || []) {
      const id = c && typeof c.getState_PrimitiveId === "function" ? c.getState_PrimitiveId() : null;
      if (!id) continue;
      const pins = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id).catch(() => []);
      if (Array.isArray(pins) && pins.length >= 6) {
        fineIds.push(id);
      }
    }
    if (fineIds.length > 0) {
      const fRes = await eda.pcb_Document.fanout({ componentIds: fineIds }).catch(() => null);
      if (fRes && fRes.jobId) {
        await pollJob(fRes.jobId, 45000);
        fanoutApplied = true;
      } else if (fRes && fRes.accepted !== false) {
        fanoutApplied = true;
      }
    }
  } catch {}
}

const beforeLines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])).length;
let ret = false;
let usedEngine = "classic";

if (useUltraFast && typeof eda.pcb_Document.startAutoRouting === "function") {
  usedEngine = "ultra_fast";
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
    optimization: "ULTRA_FAST",
    existingPrimitiveMode: clearExisting ? "REMOVE" : "KEEP",
    ...(classes.length > 0 ? { engineConfig: { classes } } : {})
  };
  const job = await eda.pcb_Document.startAutoRouting(props).catch(() => null);
  if (job && job.jobId) {
    await pollJob(job.jobId, 120000);
    ret = true;
  }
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
    else if (rl && typeof rl.total === "number") ratlinesRemaining = rl.total;
    else if (rl && Array.isArray(rl.items)) ratlinesRemaining = rl.items.length;
  } catch {}
}
if (save !== false && typeof eda.pcb_Document.save === "function") {
  await eda.pcb_Document.save().catch(() => {});
}
return {
  routed: afterLines > beforeLines || ret === true,
  saved: save !== false,
  usedEngine,
  fanoutApplied,
  ratlinesRemaining,
  beforeLines,
  afterLines
};
`;

const CLIENT_APPLY_ROUTES_SCRIPT = `
${WAIT_LIST_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (pcbs.length === 0) {
  throw new Error("工程中未找到 PCB 文档");
}
const tabId = await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
if (tabId && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
  await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {});
}
await new Promise((r) => setTimeout(r, 800));
if (__CLI__.args.clearExisting === true && typeof eda.pcb_Document.clearRouting === "function") {
  await eda.pcb_Document.clearRouting().catch(() => {});
  await new Promise((r) => setTimeout(r, 400));
}
const out = { tracks: 0, vias: 0, errors: [] };
for (const t of __CLI__.args.tracks || []) {
  try {
    await eda.pcb_PrimitiveLine.create(t.net, t.layerId, t.startX, t.startY, t.endX, t.endY, t.widthMil);
    out.tracks += 1;
  } catch (e) {
    out.errors.push("track(" + t.net + "): " + String((e && e.message) || e));
  }
}
for (const v of __CLI__.args.vias || []) {
  try {
    await eda.pcb_PrimitiveVia.create(v.net, v.xMil, v.yMil, v.holeMil, v.diameterMil);
    out.vias += 1;
  } catch (e) {
    out.errors.push("via(" + v.net + "): " + String((e && e.message) || e));
  }
}
if (__CLI__.args.save !== false && typeof eda.pcb_Document.save === "function") {
  await eda.pcb_Document.save().catch(() => {});
}
return out;
`;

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

const CLIENT_LIST_SCH_PAGES_SCRIPT = `
${WAIT_LIST_HELPER}
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
return pages.map((p) => ({ name: p.name || "sheet", uuid: p.uuid }));
`;

const CLIENT_SCREENSHOT_SCH_PAGE_SCRIPT = `
${WAIT_LIST_HELPER}
${TO_BASE64_HELPER}
const { pageIndex } = __CLI__.args;
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
const p = pages[pageIndex || 0];
if (!p) throw new Error("未找到目标原理图页 (index=" + String(pageIndex || 0) + ")");
const tabId = await openAndActivateDoc(p.uuid, 1);
if (eda.sch_Document && typeof eda.sch_Document.waitForAllDocsConsistent === "function") {
  await eda.sch_Document.waitForAllDocsConsistent().catch(() => {});
}
await new Promise((r) => setTimeout(r, 700));
let imgData = null;
try {
  let png = await eda.sch_ManufactureData.getPngFile(p.name || "sheet", { width: 2400 }).catch(() => null);
  if (!png) {
    png = await eda.sch_ManufactureData.getPngFile(p.name || "sheet").catch(() => null);
  }
  const isZip = png && typeof png === "object" && (String(png.type || "").includes("zip") || String(png.name || "").endsWith(".zip"));
  if (png && !isZip) {
    imgData = await toBase64(png);
  }
} catch {}
if (!imgData) {
  const fallback = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(typeof tabId === "string" ? tabId : undefined).catch(() => null);
  imgData = await toBase64(fallback);
}
return { captured: [{ kind: "sch", title: p.name || "sheet", base64: imgData }] };
`;

const CLIENT_SCREENSHOT_PCB_SCRIPT = `
${WAIT_LIST_HELPER}
${TO_BASE64_HELPER}
const pcbs = await waitList(() => eda.dmt_Pcb.getAllPcbsInfo());
if (!pcbs.length) throw new Error("工程中未找到 PCB 文档");
const b = pcbs[0];
const tabId = await openAndActivateDoc(b.uuid, 3);
await new Promise((r) => setTimeout(r, 800));
if (eda.pcb_Document && typeof eda.pcb_Document.zoomToBoardOutline === "function") {
  await eda.pcb_Document.zoomToBoardOutline().catch(() => {});
}
await new Promise((r) => setTimeout(r, 700));
const img = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(typeof tabId === "string" ? tabId : undefined).catch(() => null);
const imgData = await toBase64(img);
return { captured: [{ kind: "pcb", title: b.name || "pcb", base64: imgData }] };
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
  includeIbom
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

const needPcb = Boolean(includeGerber || includeBom || includeCpl || includePcbPdf || includeStep3d || includeIbom);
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

export function createEdaManufactureService(
  workspaceRoot: string,
  cli: JlcCliService,
  eprj3: Eprj3EngineService
): EdaManufactureService {
  // 缓存经 eda_pcb_rules 配置的线宽/间距规则，自动同步给 netclass_astar 布线器，保持客户端规则管理器与本地布线器一致
  const routeOptionsByProject = new Map<string, AutoRoutePcbOptions>();

  return {
    async exportClientNetlist(projectDir: string): Promise<EdaClientNetlistResult> {
      const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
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
      const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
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
            ? `${rawMsg}（良性警告：工程显示值精简后与系统库原长名存在差异，不影响网表与制造，无需额外排查）`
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

      return {
        ok: errorCount === 0,
        errorCount,
        warningCount,
        violations
      };
    },

    async managePcbRules(
      projectDir: string,
      req: EdaPcbRulesConfigRequest
    ): Promise<EdaPcbRulesResult> {
      const resolvedKey = await resolveSafeWritePath(workspaceRoot, projectDir);
      const value = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_PCB_RULES_SCRIPT, {
          args: {
            action: req.action,
            ...(req.trackRules ? { trackRules: req.trackRules } : {}),
            ...(req.copperZoneRules ? { copperZoneRules: req.copperZoneRules } : {}),
            ...(typeof req.clearanceMil === "number" ? { clearanceMil: req.clearanceMil } : {}),
            ...(typeof req.copperClearanceMil === "number" ? { copperClearanceMil: req.copperClearanceMil } : {}),
            ...(typeof req.boardEdgeClearanceMil === "number" ? { boardEdgeClearanceMil: req.boardEdgeClearanceMil } : {}),
            ...(req.viaRule ? { viaRule: req.viaRule } : {})
          }
        });
        if (!res.ok) {
          throw new Error(`PCB 规则管理器操作失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      if (req.action === "configure") {
        const prev = routeOptionsByProject.get(resolvedKey);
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
        routeOptionsByProject.set(resolvedKey, {
          ...(Object.keys(netTrackWidthsMil).length > 0 ? { netTrackWidthsMil } : {}),
          ...(typeof nextClearance === "number" ? { clearanceMil: nextClearance } : {}),
          ...(typeof nextEdge === "number" ? { boardEdgeMarginMil: nextEdge } : {}),
          ...(typeof nextViaHole === "number" ? { viaHoleMil: nextViaHole } : {}),
          ...(typeof nextViaOuter === "number" ? { viaDiameterMil: nextViaOuter } : {})
        });
      }

      const rec = isRecord(value) ? value : {};
      const ruleConfigName =
        typeof rec["ruleConfigName"] === "string" ? rec["ruleConfigName"] : undefined;
      const appliedTrackRules = Array.isArray(rec["appliedTrackRules"])
        ? rec["appliedTrackRules"].filter((x): x is string => typeof x === "string")
        : undefined;
      const appliedCopperRules = Array.isArray(rec["appliedCopperRules"])
        ? rec["appliedCopperRules"].filter((x): x is string => typeof x === "string")
        : undefined;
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
        summary,
        message:
          req.action === "get"
            ? `已读取客户端 PCB 设计规则配置（${ruleConfigName ?? "default"}）`
            : `已更新客户端 PCB 设计规则（线宽规则: ${appliedTrackRules?.length ?? 0} 项，铺铜连接规则: ${appliedCopperRules?.length ?? 0} 项）并已同步至规则布线器`
      };
    },

    async createAndRebuildPour(
      projectDir: string,
      req: EdaCopperPourRequest
    ): Promise<EdaCopperPourResult> {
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

      return {
        ok: true,
        net: req.net,
        layers: req.layers,
        rebuilt: true,
        ...(removedPreviousCount > 0 ? { removedPreviousCount } : {}),
        fillMethod,
        padConnection,
        multiLayerPadConnection,
        message: `已在层 [${req.layers.join(", ")}] 创建网络 '${req.net}' 铺铜${removedPreviousCount > 0 ? `（已清理 ${removedPreviousCount} 块同层旧铺铜）` : ""}（填充=${fillMethod}, SMD焊盘=${padConnection}, 通孔/过孔=${multiLayerPadConnection}, 清孤岛=${req.preserveSilos !== true}）并完成填充重建`
      };
    },

    async runClientAutoRoute(
      projectDir: string,
      options?: {
        readonly save?: boolean | undefined;
        readonly strategy?: "netclass_astar" | "client" | "client_ultrafast" | "auto" | undefined;
        readonly clearExisting?: boolean | undefined;
        readonly fanoutFinePitch?: boolean | undefined;
      }
    ): Promise<EdaAutoRouteResult> {
      const save = options?.save !== false;
      const strategy = options?.strategy ?? "netclass_astar";
      const clearExisting = options?.clearExisting === true;
      const fanoutFinePitch = options?.fanoutFinePitch === true;
      const resolvedRouteKey = await resolveSafeWritePath(workspaceRoot, projectDir);
      const cachedRules = routeOptionsByProject.get(resolvedRouteKey);

      const runClientBuiltinRoute = async (useUltraFast: boolean): Promise<EdaAutoRouteResult> => {
        let resValue: unknown;
        let clientAutoRouteErr: string | undefined;
        try {
          resValue = await runIsolatedHeadless(cli, projectDir, async (sess) => {
            const res = await cli.invokeSession(sess.sessionId, CLIENT_AUTOROUTE_SCRIPT, {
              args: {
                save,
                clearExisting,
                fanoutFinePitch,
                useUltraFast,
                ...(cachedRules?.netTrackWidthsMil ? { netTrackWidthsMil: cachedRules.netTrackWidthsMil } : {}),
                ...(typeof cachedRules?.clearanceMil === "number" ? { clearanceMil: cachedRules.clearanceMil } : {})
              },
              timeoutMs: 180_000
            });
            if (!res.ok) {
              throw new Error(res.error?.message ?? "未知错误");
            }
            return res.value;
          });
        } catch (err: unknown) {
          clientAutoRouteErr = err instanceof Error ? err.message : String(err);
        }

        const val = isRecord(resValue) ? resValue : {};
        const afterLines = typeof val["afterLines"] === "number" ? val["afterLines"] : undefined;
        const beforeLines = typeof val["beforeLines"] === "number" ? val["beforeLines"] : 0;
        const fanoutApplied = val["fanoutApplied"] === true;
        const ratlinesRemaining =
          typeof val["ratlinesRemaining"] === "number" ? val["ratlinesRemaining"] : undefined;
        const usedStrategy: "client" | "client_ultrafast" =
          useUltraFast && val["usedEngine"] === "ultra_fast" ? "client_ultrafast" : "client";
        const clientRouted =
          clientAutoRouteErr === undefined &&
          (afterLines !== undefined ? afterLines > beforeLines : val["routed"] !== false);

        if (clientRouted) {
          return {
            ok: ratlinesRemaining === undefined || ratlinesRemaining === 0,
            saved: save,
            strategy: usedStrategy,
            ...(afterLines !== undefined ? { tracksAdded: Math.max(0, afterLines - beforeLines) } : {}),
            ...(fanoutApplied ? { fanoutApplied: true } : {}),
            ...(ratlinesRemaining !== undefined ? { ratlinesRemaining } : {}),
            warnings: [
              ...(ratlinesRemaining && ratlinesRemaining > 0
                ? [`客户端自动布线后尚余 ${ratlinesRemaining} 条未连飞线，请结合 eda_geometry_query(detail='routing') 与 eda_project_patch 局部补线`]
                : []),
              "铜线已直接写入 .epcb2（不在 DesignSpec 中）；后续切勿使用 overwrite=true 全量重建，请运行 eda_verify_drc (checkRouted=true) 与 eda_client_drc 复核。"
            ],
            message: `客户端原生自动布线完成（引擎=${usedStrategy}${fanoutApplied ? ", 已执行细间距扇出" : ""}${afterLines !== undefined ? `, 走线数 ${beforeLines} -> ${afterLines}` : ""}${ratlinesRemaining !== undefined ? `, 剩余飞线 ${ratlinesRemaining}` : ""}） (saved=${save})`
          };
        }
        return {
          ok: false,
          saved: false,
          strategy: usedStrategy,
          ...(fanoutApplied ? { fanoutApplied: true } : {}),
          ...(ratlinesRemaining !== undefined ? { ratlinesRemaining } : {}),
          warnings: [clientAutoRouteErr ?? "客户端自带自动布线未生成新走线"],
          message: `客户端自带自动布线未生成新走线${clientAutoRouteErr ? `: ${clientAutoRouteErr}` : ""}`
        };
      };

      if (strategy === "client" || strategy === "client_ultrafast") {
        return runClientBuiltinRoute(strategy === "client_ultrafast");
      }

      // 若指定 clearExisting=true，先在客户端清空已有旧布线并重新读取几何，杜绝重复调用叠加双倍走线
      if (clearExisting) {
        await runIsolatedHeadless(cli, projectDir, async (sess) => {
          await cli.invokeSession(sess.sessionId, CLIENT_APPLY_ROUTES_SCRIPT, {
            args: { tracks: [], vias: [], save: true, clearExisting: true },
            timeoutMs: 60_000
          });
        }).catch(() => {});
      }

      // 默认（netclass_astar / auto）：优先采用 LinEDA 规则驱动双层正交 A* 布线器
      // （功率网 36→20mil 宽线、敏感 FB 远离 SW、自动 EP 散热过孔），再经官方 API 原生写入客户端
      const geom = await eprj3.queryGeometry(projectDir);
      const pcb = geom.pcbs[0];
      if (!pcb) {
        return {
          ok: false,
          saved: false,
          strategy,
          warnings: ["工程中未找到 PCB 文档，无法执行布线"],
          message: "工程中未找到 PCB 文档，无法执行布线"
        };
      }

      const routed = autoRoutePcbGeometry(pcb, cachedRules);
      let appliedTracks = 0;
      let appliedVias = 0;
      let applyError: string | undefined;

      if (routed.tracks.length > 0 || routed.vias.length > 0) {
        try {
          const applied = await runIsolatedHeadless(cli, projectDir, async (sess) => {
            const chunkSize = 80;
            let totalTracks = 0;
            let totalVias = 0;
            for (let i = 0; i < Math.max(1, routed.tracks.length); i += chunkSize) {
              const trackChunk = routed.tracks.slice(i, i + chunkSize);
              const viaChunk = i === 0 ? routed.vias : [];
              if (trackChunk.length === 0 && viaChunk.length === 0) break;
              const res = await cli.invokeSession(sess.sessionId, CLIENT_APPLY_ROUTES_SCRIPT, {
                args: { tracks: trackChunk, vias: viaChunk, save },
                timeoutMs: 120_000
              });
              if (res.ok && isRecord(res.value)) {
                totalTracks += Number(res.value["tracks"] ?? 0);
                totalVias += Number(res.value["vias"] ?? 0);
              }
            }
            return { totalTracks, totalVias };
          });
          appliedTracks = applied.totalTracks;
          appliedVias = applied.totalVias;
        } catch (err: unknown) {
          applyError = err instanceof Error ? err.message : String(err);
        }
      }

      if (appliedTracks > 0 || (routed.ok && routed.tracks.length === 0 && !applyError)) {
        const warnings: string[] = [
          "规则驱动双层正交布线（功率加粗 + 敏感信号避让 SW）已原生写入 .epcb2；后续切勿使用 overwrite=true 全量重建，请跑 eda_verify_drc (checkRouted=true) 复核。"
        ];
        if (routed.unroutedNets.length > 0) {
          warnings.push(
            `尚有未完全布通网络: ${routed.unroutedNets.join(", ")}，可用 eda_project_patch 增量补齐或调整器件间距`
          );
        }
        return {
          ok: routed.ok,
          saved: save,
          strategy: "netclass_astar",
          tracksAdded: appliedTracks,
          viasAdded: appliedVias,
          routedNets: routed.routedNets,
          unroutedNets: routed.unroutedNets,
          warnings,
          message: `规则驱动双层正交布线完成并原生写入客户端：${routed.routedNets.length}/${routed.routedNets.length + routed.unroutedNets.length} 网络连通，新增 ${appliedTracks} 段走线、${appliedVias} 颗过孔（含 ${routed.thermalViasAdded} 颗 EP 散热过孔）`
        };
      }

      // 仅当 strategy="auto" 或本地原生写入未产出走线时才回退客户端极速自动布线
      if (strategy === "auto" || (appliedTracks === 0 && !applyError)) {
        const fallback = await runClientBuiltinRoute(true);
        if (fallback.ok) {
          return fallback;
        }
      }

      return {
        ok: false,
        saved: false,
        strategy,
        tracksAdded: appliedTracks,
        viasAdded: appliedVias,
        routedNets: routed.routedNets,
        unroutedNets: routed.unroutedNets,
        warnings: [
          ...(applyError ? [`原生写入布线失败: ${applyError}`] : []),
          `规则驱动双层布线未完成（未布通网络: ${routed.unroutedNets.join(", ") || "无"}），请检查板框尺寸或器件间距`
        ],
        message: "规则驱动双层布线未生成有效走线，请检查板框尺寸、器件间距或网络连通性"
      };
    },

    async captureScreenshots(
      projectDir: string,
      options: EdaScreenshotOptions
    ): Promise<EdaScreenshotResult> {
      const doc = options.doc ?? "both";
      const safeOutDir = await resolveSafeWritePath(workspaceRoot, options.outDir);
      await mkdir(safeOutDir, { recursive: true });

      const geom = await eprj3.queryGeometry(projectDir);
      const schAnchor = geom.sheets
        .map((s) => `${s.sheetName}: ${s.components.filter((c) => c.kind === "component").length} 元件, ${s.wires.length} 导线`)
        .join("; ");
      const pcbAnchor = geom.pcbs
        .map((p) => `${p.pcbName}: ${p.components.length} 器件, ${p.tracks.length} 走线, ${p.vias.length} 过孔`)
        .join("; ");

      const images: EdaScreenshotItem[] = [];
      const seenKeys = new Set<string>();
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
          const kind = item["kind"] === "pcb" ? "pcb" : "sch";
          if (doc === "sch" && kind !== "sch") continue;
          if (doc === "pcb" && kind !== "pcb") continue;
          const title =
            typeof item["title"] === "string" && item["title"].trim() !== ""
              ? item["title"].trim()
              : `${kind}-${i + 1}`;
          const dedupKey = `${kind}:${title}`;
          if (seenKeys.has(dedupKey)) continue;
          const safeName = title.replace(/[^A-Za-z0-9_.-]/g, "_");
          const filePath = join(safeOutDir, `${kind}_${safeName}.png`);

          if (typeof item["base64"] === "string" && item["base64"].trim() !== "") {
            const cleanB64 = item["base64"].replace(/^data:image\/\w+;base64,/, "");
            const buf = Buffer.from(cleanB64, "base64");
            if (buf.length === 0) continue;
            await writeFile(filePath, buf);
          } else if (typeof item["filePath"] === "string" && item["filePath"].trim() !== "") {
            seenKeys.add(dedupKey);
            images.push({
              kind,
              title,
              filePath: item["filePath"],
              anchorSummary: kind === "sch" ? schAnchor : pcbAnchor
            });
            continue;
          } else {
            continue;
          }

          seenKeys.add(dedupKey);
          images.push({
            kind,
            title,
            filePath,
            anchorSummary: kind === "sch" ? schAnchor : pcbAnchor
          });
        }
      };

      // 对齐官方 scripts/eda.js：将原理图逐页截图与 PCB 截图拆分为独立轻调用，避免单次重脚本 60s 超时互相拖垮
      let schCaptureError: string | undefined;
      let pcbCaptureError: string | undefined;
      try {
        await runIsolatedHeadless(cli, projectDir, async (sess) => {
          if (doc === "sch" || doc === "both") {
            try {
              const listRes = await cli.invokeSession(sess.sessionId, CLIENT_LIST_SCH_PAGES_SCRIPT, {
                timeoutMs: 45_000
              });
              const pageCount =
                listRes.ok && Array.isArray(listRes.value) && listRes.value.length > 0
                  ? listRes.value.length
                  : Math.max(1, geom.sheets.length);
              for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
                const pageRes = await cli.invokeSession(sess.sessionId, CLIENT_SCREENSHOT_SCH_PAGE_SCRIPT, {
                  args: { pageIndex, outDir: safeOutDir },
                  timeoutMs: 90_000
                });
                if (!pageRes.ok) {
                  throw new Error(pageRes.error?.message ?? "原理图截图调用失败");
                }
                await pushCapturedValue(pageRes.value, "sch");
              }
            } catch (err: unknown) {
              schCaptureError = err instanceof Error ? err.message : String(err);
            }
          }

          if ((doc === "pcb" || doc === "both") && !images.some((img) => img.kind === "pcb")) {
            try {
              const pcbRes = await cli.invokeSession(sess.sessionId, CLIENT_SCREENSHOT_PCB_SCRIPT, {
                args: { outDir: safeOutDir },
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
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!schCaptureError) schCaptureError = msg;
        if (!pcbCaptureError) pcbCaptureError = msg;
      }

      // 若客户端无头模式未产出原理图或 PCB 图像，仅对缺失的一侧降级为离线几何渲染 PNG 预览（显式标注来源）
      const hasSchImg = images.some((img) => img.kind === "sch");
      const hasPcbImg = images.some((img) => img.kind === "pcb");
      const schFallbackNote = schCaptureError
        ? `[离线几何渲染预览（客户端原理图截图不可用: ${schCaptureError}）]`
        : "[离线几何渲染预览（无头客户端未返回原理图帧，真实文字/符号渲染仍需在客户端复核）]";
      const pcbFallbackNote = pcbCaptureError
        ? `[离线几何渲染预览（客户端 PCB 截图不可用: ${pcbCaptureError}）]`
        : "[离线几何渲染预览（无头客户端未返回 PCB 帧，真实丝印/3D/铺铜仍需在客户端复核）]";

      if ((doc === "sch" || doc === "both") && !hasSchImg) {
        for (const sheet of geom.sheets) {
          const safeName = sheet.sheetName.replace(/[^A-Za-z0-9_.-]/g, "_");
          const filePath = join(safeOutDir, `sch_${safeName}_offline.png`);
          await writeFile(filePath, renderOfflineSchematicPng(sheet));
          images.push({
            kind: "sch",
            title: `${sheet.sheetName} (offline preview)`,
            filePath,
            anchorSummary: `${schFallbackNote} ${schAnchor}`
          });
        }
      }

      if ((doc === "pcb" || doc === "both") && !hasPcbImg) {
        for (const pcb of geom.pcbs) {
          const safeName = pcb.pcbName.replace(/[^A-Za-z0-9_.-]/g, "_");
          const filePath = join(safeOutDir, `pcb_${safeName}_offline.png`);
          await writeFile(filePath, renderOfflinePcbPng(pcb));
          images.push({
            kind: "pcb",
            title: `${pcb.pcbName} (offline preview)`,
            filePath,
            anchorSummary: `${pcbFallbackNote} ${pcbAnchor}`
          });
        }
      }

      return {
        ok: images.length > 0,
        outDir: safeOutDir,
        images
      };
    },

    async exportManufacturingPackage(
      projectDir: string,
      options: EdaManufactureExportOptions
    ): Promise<EdaManufactureExportResult> {
      const includeGerber = options.includeGerber !== false;
      const includeBom = options.includeBom !== false;
      const includeCpl = options.includeCpl !== false;
      const includeSchPdf = options.includeSchPdf === true;
      const includeSchSvg = options.includeSchSvg === true;
      const includePcbPdf = options.includePcbPdf === true;
      const includeStep3d = options.includeStep3d === true;
      const includeIbom = options.includeIbom === true;

      const safeOutDir = await resolveSafeWritePath(workspaceRoot, options.outDir);
      await mkdir(safeOutDir, { recursive: true });

      const exportedFiles: string[] = [];
      const warnings: string[] = [];

      // 1. 生成确定性离线 BOM & CPL 摘要 CSV（源自 .eprj3 真实几何，便于立创 SMT 核对）
      const geom = await eprj3.queryGeometry(projectDir);
      if (includeBom) {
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
        const bomPath = join(safeOutDir, "bom_offline_audit.csv");
        await writeFile(bomPath, `${bomLines.join("\n")}\n`, "utf-8");
        exportedFiles.push(bomPath);
      }

      // 2. 经客户端无头会话触发原生 Gerber / BOM / CPL / SCH PDF / SCH SVG / PCB PDF / 3D STEP / iBOM 导出并将 File 数据解码落盘
      //    超过 4.5MB 的大文件（如 3D STEP 模型）自动在同一会话内分片拉取，规避客户端 8MB 单次 invoke 返回上限
      const cliVal = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_EXPORT_MFG_SCRIPT, {
          args: {
            includeGerber,
            includeBom,
            includeCpl,
            includeSchPdf,
            includeSchSvg,
            includePcbPdf,
            includeStep3d,
            includeIbom,
            outDir: safeOutDir
          },
          timeoutMs: 240_000
        });
        if (!res.ok) {
          throw new Error(`客户端制造文件导出失败: ${res.error?.message ?? "未知错误"}`);
        }
        const val = res.value;
        if (isRecord(val) && Array.isArray(val["items"])) {
          const CHUNK_SIZE = 4_000_000;
          const hydratedItems: unknown[] = [];
          for (const rawItem of val["items"]) {
            if (!isRecord(rawItem)) continue;
            const chunkId = typeof rawItem["chunkId"] === "string" ? rawItem["chunkId"] : undefined;
            const totalLength = typeof rawItem["totalLength"] === "number" ? rawItem["totalLength"] : 0;
            if (chunkId && totalLength > 0) {
              const parts: string[] = [];
              for (let offset = 0; offset < totalLength; offset += CHUNK_SIZE) {
                const isLast = offset + CHUNK_SIZE >= totalLength;
                const cRes = await cli.invokeSession(sess.sessionId, CLIENT_READ_EXPORT_CHUNK_SCRIPT, {
                  args: { chunkId, offset, length: CHUNK_SIZE, release: isLast },
                  timeoutMs: 60_000
                });
                if (!cRes.ok || !isRecord(cRes.value) || typeof cRes.value["slice"] !== "string") {
                  break;
                }
                parts.push(cRes.value["slice"]);
              }
              hydratedItems.push({ ...rawItem, base64: parts.join("") });
            } else {
              hydratedItems.push(rawItem);
            }
          }
          return { ...val, items: hydratedItems };
        }
        return val;
      });

      let clientFilesWritten = 0;
      const clientErrors: string[] = [];
      if (isRecord(cliVal)) {
        if (Array.isArray(cliVal["items"])) {
          for (const rawItem of cliVal["items"]) {
            if (!isRecord(rawItem)) continue;
            const rawName = typeof rawItem["filename"] === "string" ? rawItem["filename"].trim() : "";
            const base64 = typeof rawItem["base64"] === "string" ? rawItem["base64"].trim() : "";
            if (!rawName || !base64) continue;
            const safeName = rawName.replace(/[\\/]/g, "_").replace(/[:*?"<>|]/g, "_");
            const rawBuf = Buffer.from(base64, "base64");
            if (rawBuf.length === 0) continue;
            const outPath = join(safeOutDir, safeName);
            // 嘉立创EDA专业版 CSV 导出（BOM/CPL）实际使用 UTF-16LE（0xFF 0xFE BOM），统一转为 UTF-8 便于下游工具与审阅读取
            if (safeName.toLowerCase().endsWith(".csv") && rawBuf.length >= 2 && rawBuf[0] === 0xff && rawBuf[1] === 0xfe) {
              const utf8Text = rawBuf.subarray(2).toString("utf16le");
              await writeFile(outPath, utf8Text, "utf-8");
            } else {
              await writeFile(outPath, rawBuf);
            }
            exportedFiles.push(outPath);
            clientFilesWritten += 1;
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

      const requestedClientCount =
        (includeGerber ? 1 : 0) +
        (includeBom ? 1 : 0) +
        (includeCpl ? 1 : 0) +
        (includeSchPdf ? 1 : 0) +
        (includeSchSvg ? 1 : 0) +
        (includePcbPdf ? 1 : 0) +
        (includeStep3d ? 1 : 0) +
        (includeIbom ? 1 : 0);
      if (requestedClientCount > 0 && clientFilesWritten === 0) {
        warnings.push(
          "客户端原生制造文件（Gerber/BOM/CPL）未能成功落盘，请检查上方客户端错误明细并在嘉立创EDA专业版中人工导出。"
        );
      }

      warnings.push(
        "投产前务必在嘉立创EDA专业版客户端与 Gerber 查看器中人工核对丝印、开窗、阻焊桥、板框槽孔与 SMT 极性方向。"
      );

      return {
        ok: requestedClientCount === 0 || clientFilesWritten > 0,
        outDir: safeOutDir,
        exportedFiles,
        warnings
      };
    }
  };
}
