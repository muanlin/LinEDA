/**
 * LinEDA - 嘉立创EDA专业版官方两阶段客户端实例化器 (instantiator)
 *
 * 对齐嘉立创官方 `easyeda-eprj3-skill` (2.x) 架构：
 * - 不再手拼空壳 `SYMBOL` / 无丝印裸焊盘 `FOOTPRINT`，而是交由真实客户端完成官方器件实例化：
 *   - 骨架落盘：写入标准 `.eprj3`、`<sch>.ecfg`/`.evar`、A4 图框与 `port`、以及完整层栈/规则/板框 `.epcb2`；
 *   - Session 1：`sch_SourcePrimitiveComponent.add` 放置官方系统库真符号 -> `addNetFlag` 放置电源/地 -> `sch_SourcePrimitiveWire.add` 连线并保存；
 *   - Session 2：打开全部原理图页等待网表就绪 -> `pcb_Document.importChanges(sch.uuid, true)` 自动生成带完整丝印/位号/3D 模型的真实封装与焊盘网表 -> `pcb_PrimitiveComponent.modify` 精准定位 -> 写入显式走线/散热过孔 -> `updateAttribute` 规范位号/型号文字位置 -> `MARK_NC` 标注无连接引脚 -> 保存并清理空壳记录。
 */

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  BoundingBox2D,
  DesignSpec,
  EdaLibraryDeviceGeometry,
  EdaLibraryService,
  Eprj3BuildOptions,
  JlcCliService
} from "../contracts/eda.ts";
import {
  buildClientSkeletonProject,
  computeSchAttrPositions,
  formatCleanDisplayName,
  resolveNonOverlappingSchAttrs,
  type SchAttrItemForAvoidance,
  type WrittenSkeletonInfo
} from "../design/project-builder.ts";
import { computeLocalFootprintBox } from "../design/auto-place.ts";
import { extractProjectGeometry } from "../eprj3/geometry.ts";
import { resolveSymbolPins } from "../design/presets.ts";
import { appendRecordsToDocument } from "../eprj3/log-codec.ts";
import { buildAttrIndex, getAttrString, loadEprj3Project, type LoadedEprj3Project } from "../eprj3/project-loader.ts";
import { publishEprj3Build } from "../eprj3/project-write.ts";
import { computeBBox, roundCoord, sheetPoint, symbolPinToSheet } from "../eprj3/units.ts";

/** 仅在新建工程的顶层重排可见位号。位置使用板坐标，不能跟随封装一起倒转。 */
export function planPcbDesignators(project: LoadedEprj3Project, spec: DesignSpec) {
  const pcb = project.pcbs[0];
  const board = extractProjectGeometry(project).pcbs[0];
  const edge = board?.outline?.bbox;
  if (!pcb || !board || !edge) return [];
  const bodies = new Map<string, BoundingBox2D>();
  for (const c of board.components) {
    if (c.isBottomLayer) continue;
    const part = spec.components.find((p) => p.ref === c.designator);
    if (part?.footprintBBox || part?.customPads?.length) {
      const box = computeLocalFootprintBox(part, part.customPads ?? [], c.angle, c.layerId, false);
      bodies.set(c.recordId, { minX: c.origin.x + box.minX, maxX: c.origin.x + box.maxX,
        minY: c.origin.y + box.minY, maxY: c.origin.y + box.maxY });
    } else if (c.bbox) bodies.set(c.recordId, c.bbox);
  }
  const occupied: BoundingBox2D[] = [...bodies.values(), ...(board.slots ?? []).map((s) => s.bbox)];
  // 把全部顶层焊盘与过孔扩张框纳入避让区，杜绝丝印压焊盘/压过孔
  for (const c of board.components) {
    if (c.isBottomLayer) continue;
    for (const pad of c.pads) {
      if (pad.layerId !== 1 && pad.layerId !== 11 && pad.layerId !== 12) continue;
      const hw = pad.width / 2 + 6;
      const hh = pad.height / 2 + 6;
      occupied.push({
        minX: pad.pcbAt.x - hw,
        minY: pad.pcbAt.y - hh,
        maxX: pad.pcbAt.x + hw,
        maxY: pad.pcbAt.y + hh
      });
    }
  }
  for (const v of board.vias) {
    const r = v.viaDiameter / 2 + 5;
    occupied.push({
      minX: v.center.x - r,
      minY: v.center.y - r,
      maxX: v.center.x + r,
      maxY: v.center.y + r
    });
  }
  const edits = [];
  const attrs = pcb.mainDoc.activeList.filter((r) => r.type === "ATTR" && r.body["key"] === "Designator" &&
    r.body["layerId"] === 3 && r.body["valueVisible"] === true);
  // 长位号先占位。宽度按字符数保守估算；贴边器件优先放板内侧，支持 38/32/26/22 mil 字号阶梯避免保留掉出板边的默认位号。
  attrs.sort((a, b) => String(b.body["value"]).length - String(a.body["value"]).length);
  const edgeMargin = 15;
  for (const { id, body } of attrs) {
    const box = bodies.get(String(body["parentId"]));
    if (!box || body["locked"] || body["mirror"]) continue;
    const cx = (box.minX + box.maxX) / 2, cy = (box.minY + box.maxY) / 2;
    const nearLeft = box.minX - edge.minX < 90;
    const nearRight = edge.maxX - box.maxX < 90;
    search: for (const h of [38, 32, 26, 22]) {
      for (const angle of [0, 90] as const) {
        const textLen = Math.ceil(String(body["value"]).length * h * 0.85);
        const w = angle === 0 ? textLen : h;
        const bh = angle === 0 ? h : textLen;
        for (const offset of [0, -20, 20, -40, 40, -65, 65, -95, 95, -130, 130]) {
          const candidates: readonly (readonly [number, number])[] = nearLeft
            ? [
                [box.maxX + 10, cy - bh / 2 + offset],
                [cx - w / 2 + offset, box.maxY + 10],
                [cx - w / 2 + offset, box.minY - bh - 10],
                [box.minX - w - 10, cy - bh / 2 + offset]
              ]
            : nearRight
              ? [
                  [box.minX - w - 10, cy - bh / 2 + offset],
                  [cx - w / 2 + offset, box.maxY + 10],
                  [cx - w / 2 + offset, box.minY - bh - 10],
                  [box.maxX + 10, cy - bh / 2 + offset]
                ]
              : [
                  [cx - w / 2 + offset, box.maxY + 9],
                  [cx - w / 2 + offset, box.minY - bh - 9],
                  [box.maxX + 9, cy - bh / 2 + offset],
                  [box.minX - w - 9, cy - bh / 2 + offset]
                ];
          for (const [x, y] of candidates) {
            if (x < edge.minX + edgeMargin || y < edge.minY + edgeMargin ||
                x + w > edge.maxX - edgeMargin || y + bh > edge.maxY - edgeMargin ||
                occupied.some((o) => x < o.maxX + 6 && x + w > o.minX - 6 && y < o.maxY + 6 && y + bh > o.minY - 6)) continue;
            occupied.push({ minX: x, minY: y, maxX: x + w, maxY: y + bh });
            edits.push({ type: "ATTR", id, body: { ...body, x: roundCoord(x, 2), y: roundCoord(y, 2),
              origin: "LEFT_BOTTOM", angle, fontSize: h } });
            break search;
          }
        }
      }
    }
  }
  return edits;
}

const READY_HELPER = `
async function waitReady() {
  try { await eda.dmt_Project.waitForReady(); } catch (e) {}
}
async function pagesOf() {
  await waitReady();
  let p = await eda.dmt_Schematic.getAllSchematicPagesInfo();
  for (let i = 0; i < 40 && (!Array.isArray(p) || !p.length); i += 1) {
    await new Promise((r) => setTimeout(r, 750));
    p = await eda.dmt_Schematic.getAllSchematicPagesInfo();
  }
  return Array.isArray(p) ? p : [];
}
async function schsOf() {
  await waitReady();
  let s = await eda.dmt_Schematic.getAllSchematicsInfo();
  for (let i = 0; i < 40 && (!Array.isArray(s) || !s.length); i += 1) {
    await new Promise((r) => setTimeout(r, 750));
    s = await eda.dmt_Schematic.getAllSchematicsInfo();
  }
  return Array.isArray(s) ? s : [];
}
async function pcbsOf() {
  await waitReady();
  let p = await eda.dmt_Pcb.getAllPcbsInfo();
  for (let i = 0; i < 40 && (!Array.isArray(p) || !p.length); i += 1) {
    await new Promise((r) => setTimeout(r, 750));
    p = await eda.dmt_Pcb.getAllPcbsInfo();
  }
  return Array.isArray(p) ? p : [];
}
`;

const PLACE_SYMBOLS_SCRIPT = `
${READY_HELPER}
const plan = __CLI__.args.plan;
const out = { symbols: [] };
const pages = await pagesOf();
const schs = await schsOf();
if (!schs.length || !pages.length) {
  throw new Error("未在骨架工程中找到原理图或图页");
}
const projectId = schs[0].parentProjectUuid;
const sys = await eda.lib_LibrariesList.getSystemLibraryUuid();
async function placeByDeviceUuid(s, page, libraryUuid) {
  if (!s.deviceUuid || !libraryUuid) throw new Error("缺少器件或来源库 UUID");
  const tabId = await eda.dmt_EditorControl.openDocument(page.uuid);
  if (!tabId || !await eda.dmt_EditorControl.waitForDocumentReady(tabId)) {
    throw new Error("原理图页面未就绪：" + page.name);
  }
  const api = eda.sch_PrimitiveComponent;
  // 与 CLI 官方放置示例一致：按器件 UUID 创建，再将位号和完整属性一并写回。
  const component = await api.create(
    { libraryType: "3", libraryUuid, uuid: s.deviceUuid },
    s.x, s.y, s.subPartName, s.rotation || 0, s.isMirror === true, true, true
  );
  const id = component?.getState_PrimitiveId();
  if (!id) throw new Error("按器件 UUID 放置未返回图元 ID");
  const savedProperties = (await api.get(id))?.getState_OtherProperty();
  if (!savedProperties || typeof savedProperties !== "object" || Array.isArray(savedProperties)) {
    throw new Error("按 UUID 放置后无法读取完整器件属性");
  }
  const updated = await api.modify(id, { designator: s.designator, otherProperty: savedProperties });
  if (updated?.getState_Designator() !== s.designator) throw new Error("客户端未确认位号写入");
  const binding = updated.getState_Component();
  if (binding?.uuid !== s.deviceUuid || binding.libraryUuid !== libraryUuid) {
    throw new Error("客户端返回的器件绑定与原始库 UUID 不一致");
  }
  if (await eda.sch_Document.save() === false) throw new Error("按 UUID 放置后原理图保存返回 false");
  return id;
}
for (const s of plan.sch || []) {
  const page = pages.find((p) => p.name === s.pageName);
  const sch = schs.find((x) => x.name === s.schematicName);
  const libraryUuid = !s.libraryUuid || s.libraryUuid === "system" ? sys : s.libraryUuid;
  const identity = [s.lcsc, s.deviceName, "library=" + libraryUuid, "device=" + s.deviceUuid].filter(Boolean).join(" · ");
  try {
    if (!page || !sch) throw new Error("未找到指定原理图或图页：" + s.schematicName + "/" + s.pageName);
    const r = await eda.sch_SourcePrimitiveComponent.add({
      projectId,
      schematicName: sch.name,
      pageName: page.name,
      libraryUuid,
      name: s.deviceName,
      ...(s.subPartName ? { subPartName: s.subPartName } : {}),
      x: s.x,
      y: s.y,
      designator: s.designator,
      rotation: s.rotation || 0,
      ...(s.isMirror === true ? { mirror: true } : {})
    });
    if (r && r.ok !== false) {
      const id = r.primitiveId || r.value?.primitiveId;
      if (!id) throw new Error("按名称放置未返回图元 ID");
      out.symbols.push({ ref: s.designator, ok: true, id });
    } else {
      const error = r?.error;
      const reason = String(error?.message || error || "add failed");
      if (r?.ok !== false || (error?.code !== "DEVICE_NOT_FOUND" &&
          !/来源库中不存在器件|device not found|device .*not found/i.test(reason))) throw new Error(reason);
      try {
        const id = await placeByDeviceUuid(s, page, libraryUuid);
        out.symbols.push({ ref: s.designator, ok: true, id, placedByUuid: true });
      } catch (err) {
        throw new Error(reason + "；按 UUID 放置失败：" + String(err?.message || err));
      }
    }
  } catch (e) {
    out.symbols.push({ ref: s.designator, ok: false, error: identity + "：" + String((e && e.message) || e) });
  }
}
await eda.sch_Document.save().catch(() => {});
await new Promise((r) => setTimeout(r, 500));
return out;
`;

const ADD_FLAGS_SCRIPT = `
${READY_HELPER}
const plan = __CLI__.args.plan;
const schs = await schsOf();
const projectId = schs[0].parentProjectUuid;
const sch = schs.find((x) => x.name === plan.schematicName) || schs[0];
const out = { flags: [] };
for (const f of plan.flags || []) {
  try {
    const r = await eda.sch_SourcePrimitiveComponent.addNetFlag({
      projectId,
      schematicName: sch.name,
      pageName: f.pageName,
      type: f.type || "Power",
      net: f.net,
      x: f.x,
      y: f.y,
      rotation: f.rotation || 0
    });
    const ok = !!(r && r.ok !== false);
    out.flags.push({
      net: f.net,
      ok,
      id: r && r.value && r.value.primitiveId,
      ...(ok ? {} : { error: r && r.error ? String(r.error.message || r.error) : "addNetFlag failed" })
    });
  } catch (e) {
    out.flags.push({ net: f.net, ok: false, error: String((e && e.message) || e) });
  }
}
await eda.sch_Document.save().catch(() => {});
await new Promise((r) => setTimeout(r, 500));
return out;
`;

const ADD_NETLABELS_SCRIPT = `
${READY_HELPER}
const plan = __CLI__.args.plan;
const schs = await schsOf();
const pages = await pagesOf();
const out = { labels: [] };
if (!plan.labels || !plan.labels.length || !schs.length) return out;
const projectId = schs[0].parentProjectUuid;
const sch = schs.find((x) => x.name === plan.schematicName) || schs[0];
const hasSourceApi = Boolean(
  eda.sch_SourcePrimitiveAttribute &&
    typeof eda.sch_SourcePrimitiveAttribute.addNetLabel === "function"
);
if (hasSourceApi) {
  for (const lb of plan.labels) {
    const pageName = lb.pageName || (pages[0] && pages[0].name) || "P1";
    try {
      const r = await eda.sch_SourcePrimitiveAttribute.addNetLabel({
        projectId,
        schematicName: sch.name,
        pageName,
        net: lb.net,
        x: lb.x,
        y: lb.y,
        rotation: lb.rotation || 0,
        mirror: false
      });
      const ok = !!(r && r.ok !== false);
      out.labels.push({
        net: lb.net,
        ok,
        id: r && r.value && r.value.primitiveId,
        ...(ok ? {} : { error: r && r.error ? String(r.error.message || r.error) : "addNetLabel failed" })
      });
    } catch (e) {
      out.labels.push({ net: lb.net, ok: false, error: String((e && e.message) || e) });
    }
  }
  if (eda.sch_SourceDocument && typeof eda.sch_SourceDocument.waitForPersistReady === "function") {
    await eda.sch_SourceDocument.waitForPersistReady().catch(() => {});
  }
  await eda.sch_Document.save().catch(() => {});
  await new Promise((r) => setTimeout(r, 400));
  return out;
}
if (!eda.sch_PrimitiveAttribute || typeof eda.sch_PrimitiveAttribute.createNetLabel !== "function") {
  throw new Error("当前嘉立创EDA客户端未暴露 addNetLabel / createNetLabel API");
}
const byPage = new Map();
for (const lb of plan.labels) {
  const k = lb.pageName || (pages[0] && pages[0].name) || "P1";
  if (!byPage.has(k)) byPage.set(k, []);
  byPage.get(k).push(lb);
}
for (const [pageName, items] of byPage) {
  const page = pages.find((p) => p.name === pageName) || pages[0];
  if (!page) continue;
  const tabId = await eda.dmt_EditorControl.openDocument(page.uuid);
  if (tabId && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 500));
  for (const lb of items) {
    try {
      const created = await eda.sch_PrimitiveAttribute.createNetLabel(lb.x, lb.y, lb.net);
      out.labels.push({ net: lb.net, ok: Boolean(created) });
    } catch (e) {
      out.labels.push({ net: lb.net, ok: false, error: String((e && e.message) || e) });
    }
  }
  await eda.sch_Document.save().catch(() => {});
  await new Promise((r) => setTimeout(r, 400));
}
return out;
`;

const ADD_NETPORTS_SCRIPT = `
${READY_HELPER}
const plan = __CLI__.args.plan;
const pages = await pagesOf();
const out = { ports: [] };
if (!plan.ports || !plan.ports.length) return out;
if (!eda.sch_PrimitiveComponent || typeof eda.sch_PrimitiveComponent.createNetPort !== "function") {
  throw new Error("当前嘉立创EDA客户端未暴露 sch_PrimitiveComponent.createNetPort API");
}
const byPage = new Map();
for (const p of plan.ports) {
  const k = p.pageName || (pages[0] && pages[0].name) || "P1";
  if (!byPage.has(k)) byPage.set(k, []);
  byPage.get(k).push(p);
}
for (const [pageName, items] of byPage) {
  const page = pages.find((p) => p.name === pageName) || pages[0];
  if (!page) continue;
  const tabId = await eda.dmt_EditorControl.openDocument(page.uuid);
  if (tabId && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 600));
  for (const pt of items) {
    try {
      const created = await eda.sch_PrimitiveComponent.createNetPort(
        pt.direction || "BI",
        pt.net,
        pt.x,
        pt.y,
        pt.rotation || 0,
        false
      );
      if (created && typeof created.setState_Name === "function") {
        try {
          created.setState_Name(pt.net);
          if (typeof created.done === "function") await created.done();
        } catch {}
      }
      const id =
        created && typeof created.getState_PrimitiveId === "function"
          ? created.getState_PrimitiveId()
          : created && created.primitiveId
            ? created.primitiveId
            : null;
      const ok = Boolean(created);
      out.ports.push({ net: pt.net, ok, ...(id ? { id } : {}) });
    } catch (e) {
      out.ports.push({ net: pt.net, ok: false, error: String((e && e.message) || e) });
    }
  }
  await eda.sch_Document.save().catch(() => {});
  await new Promise((r) => setTimeout(r, 400));
}
return out;
`;

const STANDARDIZE_AND_VERIFY_SCH_SCRIPT = `
${READY_HELPER}
const plan = __CLI__.args.plan || {};
const pages = await pagesOf();
if (!pages.length) throw new Error("未找到需要保存的原理图页");
const out = {
  saved: true,
  saveError: null,
  unstandardized: [],
  overlaps: 0,
  drcErrors: [],
  drcWarnings: 0
};
for (const p of pages) {
  const tabId = await eda.dmt_EditorControl.openDocument(p.uuid).catch(() => null);
  if (tabId && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 400));
  // 器件标准化属性核验：拦截缺少有效标准器件绑定（Device/Component）的脏元件（如 $1I2/$1I3 异常）
  try {
    const comps = await eda.sch_PrimitiveComponent.getAll().catch(() => []);
    for (const c of comps || []) {
      const cType = c && typeof c.getState_ComponentType === "function" ? String(c.getState_ComponentType() || "") : "";
      if (/netflag|netport|frame|sheet|short/i.test(cType)) continue;
      const des = c && typeof c.getState_Designator === "function" ? String(c.getState_Designator() || "") : "";
      const compMeta = c && typeof c.getState_Component === "function" ? c.getState_Component() : null;
      const hasDevice = Boolean(
        compMeta &&
          (compMeta.uuid || compMeta.deviceUuid || compMeta.libraryUuid || (typeof compMeta === "string" && compMeta.trim()))
      );
      if (des && !des.startsWith("$") && !hasDevice) {
        out.unstandardized.push(des);
      }
    }
  } catch (e) {}
  if (eda.sch_Document && typeof eda.sch_Document.checkComponentOverlaps === "function") {
    try {
      const ov = await eda.sch_Document.checkComponentOverlaps();
      if (Array.isArray(ov)) out.overlaps += ov.length;
    } catch (e) {}
  }
}
if (eda.sch_Document && typeof eda.sch_Document.waitForAllDocsConsistent === "function") {
  await eda.sch_Document.waitForAllDocsConsistent().catch(() => {});
}
try {
  const saveRet = await eda.sch_Document.save();
  if (saveRet === false) {
    out.saved = false;
    out.saveError = "嘉立创EDA客户端原理图保存返回 false（请检查元件器件属性是否异常或未标准化）";
  }
} catch (e) {
  out.saved = false;
  out.saveError = String((e && e.message) || e);
}
if (eda.sch_Drc && typeof eda.sch_Drc.check === "function") {
  try {
    const drc = await eda.sch_Drc.check(true, false, true);
    if (Array.isArray(drc)) {
      for (const v of drc) {
        if (!v || typeof v !== "object") continue;
        const t = String(v.type || v.severity || "").toLowerCase();
        if (t === "fatalerror" || t === "error") {
          const objs = Array.isArray(v.primitives)
            ? v.primitives.map((x) => (x && (x.designator || x.name)) || "").filter(Boolean).join(",")
            : "";
          out.drcErrors.push((v.rule || "SCH_DRC") + (objs ? "(" + objs + ")" : "") + (v.message ? ": " + v.message : ""));
        } else if (t === "warning") {
          out.drcWarnings += 1;
        }
      }
    }
  } catch (e) {}
}
return out;
`;

const SAVE_CLIENT_DOCUMENTS_SCRIPT = `
${READY_HELPER}
const docs = __CLI__.args.pcb ? await pcbsOf() : await pagesOf();
const kind = __CLI__.args.pcb ? "PCB" : "原理图";
if (!docs.length) throw new Error("未找到需要保存的 " + kind + " 文档");
for (const doc of docs) {
  const tabId = await eda.dmt_EditorControl.openDocument(doc.uuid);
  if (!tabId) throw new Error("无法打开 " + kind + " 文档 " + (doc.name || doc.uuid));
  if (typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    await eda.dmt_EditorControl.waitForDocumentReady(tabId);
  }
  const documentApi = __CLI__.args.pcb ? eda.pcb_Document : eda.sch_Document;
  const saved = await documentApi.save();
  if (saved === false) throw new Error(kind + " 保存返回 false：" + (doc.name || doc.uuid));
}
return { documentsSaved: docs.length };
`;

const ADD_GROUP_BOXES_SCRIPT = `
${READY_HELPER}
const plan = __CLI__.args.plan;
const schs = await schsOf();
const pages = await pagesOf();
const out = { boxes: 0, titles: 0, errors: [] };
if (!plan.groups || !plan.groups.length || !schs.length) return out;
const projectId = schs[0].parentProjectUuid;
const sch = schs.find((x) => x.name === plan.schematicName) || schs[0];
const hasRect = Boolean(eda.sch_SourcePrimitiveRectangle && typeof eda.sch_SourcePrimitiveRectangle.add === "function");
const hasText = Boolean(eda.sch_SourcePrimitiveText && typeof eda.sch_SourcePrimitiveText.add === "function");
for (const g of plan.groups) {
  const pageName = g.pageName || (pages[0] && pages[0].name) || "P1";
  if (hasRect) {
    try {
      const r = await eda.sch_SourcePrimitiveRectangle.add({
        projectId,
        schematicName: sch.name,
        pageName,
        x: g.x,
        y: g.y,
        width: g.width,
        height: g.height,
        rotation: 0
      });
      if (r && r.ok !== false) out.boxes += 1;
      else out.errors.push("rect:" + g.title);
    } catch (e) {
      out.errors.push("rect:" + g.title + ":" + String((e && e.message) || e));
    }
  }
  if (hasText && g.title) {
    try {
      const r = await eda.sch_SourcePrimitiveText.add({
        projectId,
        schematicName: sch.name,
        pageName,
        text: g.title,
        x: g.x + 10,
        y: g.y + g.height - 15,
        rotation: 0
      });
      if (r && r.ok !== false) out.titles += 1;
      else out.errors.push("text:" + g.title);
    } catch (e) {
      out.errors.push("text:" + g.title + ":" + String((e && e.message) || e));
    }
  }
}
if (eda.sch_SourceDocument && typeof eda.sch_SourceDocument.waitForPersistReady === "function") {
  await eda.sch_SourceDocument.waitForPersistReady().catch(() => {});
}
await eda.sch_Document.save().catch(() => {});
await new Promise((r) => setTimeout(r, 400));
return out;
`;

const DRAW_WIRES_SCRIPT = `
${READY_HELPER}
const plan = __CLI__.args.plan;
const schs = await schsOf();
const projectId = schs[0].parentProjectUuid;
const sch = schs.find((x) => x.name === plan.schematicName) || schs[0];
const out = { wires: [] };
for (const w of plan.wires || []) {
  const line = Array.isArray(w.points) ? w.points : [];
  if (line.length < 2) continue;
  try {
    const opts = { projectId, schematicName: sch.name, pageName: w.pageName, line };
    // 始终传递 opts.net 确保嘉立创 4.1.126 网表引擎 100% 绑定网络名（绝不产生 $1N* 碎片网），
    // 重复导线标签的隐藏交由 Session 1 落盘后的 polishClientSchematicAfterSession1 将 ATTR.valueVisible 置 false。
    if (w.net) opts.net = w.net;
    const r = await eda.sch_SourcePrimitiveWire.add(opts);
    const wid = r && r.value && r.value.primitiveId;
    const ok = !!(r && r.ok !== false);
    out.wires.push({
      net: w.net || "",
      ok,
      id: wid,
      hideLabel: Boolean(w.hideLabel),
      ...(ok ? {} : { error: r && r.error ? String(r.error.message || r.error) : "wire add failed" })
    });
  } catch (e) {
    out.wires.push({ net: w.net || "", ok: false, error: String((e && e.message) || e) });
  }
}
await eda.sch_Document.save().catch(() => {});
await new Promise((r) => setTimeout(r, 500));
return out;
`;

const IMPORT_PCB_SCRIPT = `
${READY_HELPER}
const plan = __CLI__.args.plan;
const out = { imported: false, schematicParts: 0, created: 0, missing: [], anonNets: [], importError: null };

const pages = await pagesOf();
for (const p of pages) {
  await eda.dmt_EditorControl.openDocument(p.uuid);
  await new Promise((r) => setTimeout(r, 400));
}
if (pages.length) {
  await eda.dmt_EditorControl.openDocument(pages[pages.length - 1].uuid);
}
await new Promise((r) => setTimeout(r, 900));

for (let i = 0; i < 20; i += 1) {
  try {
    const f = await eda.sch_ManufactureData.getNetlistFile("sch", "JLCEDA");
    if (f) {
      const raw = JSON.parse(await f.text());
      const refs = new Set(
        Object.values(raw.components || {})
          .map((c) => c && c.props && c.props.Designator)
          .filter(Boolean)
      );
      const anon = new Set();
      for (const c of Object.values(raw.components || {})) {
        for (const pin of Object.values((c && c.pinInfoMap) || {})) {
          const n = pin && pin.net ? String(pin.net) : "";
          if (/^\\$\\d+N\\d+$/i.test(n)) anon.add(n);
        }
      }
      out.anonNets = Array.from(anon);
      out.schematicParts = refs.size;
      if (refs.size >= (plan.expectedParts || 0)) break;
    }
  } catch (e) {}
  await new Promise((r) => setTimeout(r, 700));
}

const pcbs = await pcbsOf();
if (!pcbs.length) throw new Error("未在工程中找到 PCB 文档");
if (pcbs.length > 1) {
  throw new Error("检测到重复 PCB 文档节点（数量=" + pcbs.length + "），请检查 .eprj3 清单是否存在 UUID 冲突");
}
const pcbTab = await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
if (pcbTab && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
  await eda.dmt_EditorControl.waitForDocumentReady(pcbTab).catch(() => {});
}
await new Promise((r) => setTimeout(r, 1400));
out.pcbOpened = true;

if (
  plan.copperLayers &&
  plan.copperLayers > 2 &&
  eda.pcb_Layer &&
  typeof eda.pcb_Layer.setTheNumberOfCopperLayers === "function"
) {
  try {
    out.stackupSet = Boolean(await eda.pcb_Layer.setTheNumberOfCopperLayers(plan.copperLayers));
    await new Promise((r) => setTimeout(r, 400));
  } catch (e) {
    out.stackupError = String((e && e.message) || e);
  }
}

const schs = await schsOf();
const sch = schs.find((x) => x.name === plan.schematicName) || schs[0];
try {
  out.imported = Boolean(await eda.pcb_Document.importChanges(sch.uuid, true));
} catch (e) {
  out.importError = String((e && e.message) || e);
}
if (!out.imported) {
  try {
    if (pages.length) {
      await eda.dmt_EditorControl.openDocument(pages[0].uuid);
      await new Promise((r) => setTimeout(r, 600));
    }
    const drcRes = await eda.sch_Drc.check(true, false, true).catch(() => null);
    if (Array.isArray(drcRes)) {
      const fatals = drcRes.filter((v) => v && (v.type === "fatalError" || v.type === "error"));
      if (fatals.length > 0) {
        out.importError =
          "原理图存在阻断 importChanges 的客户端 DRC 致命错误: " +
          fatals
            .slice(0, 5)
            .map((v) => v.rule + "(" + (v.primitives || []).map((p) => p.designator || p.name || "").join(",") + ")")
            .join("; ");
      }
    }
  } catch (e) {}
}
await new Promise((r) => setTimeout(r, 1200));

const pollMissing = async (ms) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const all = await eda.pcb_PrimitiveComponent.getAll();
    const have = new Set(
      (all || [])
        .map((c) => (c && typeof c.getState_Designator === "function" ? String(c.getState_Designator()) : ""))
        .filter(Boolean)
    );
    out.missing = (plan.designators || []).filter((d) => !have.has(String(d)));
    if (!out.missing.length || Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 600));
  }
};
await pollMissing(20000);
if (out.missing.length > 0) {
  await new Promise((r) => setTimeout(r, 1500));
  try {
    out.imported = Boolean(await eda.pcb_Document.importChanges(sch.uuid, true));
  } catch (e) {}
  await new Promise((r) => setTimeout(r, 1200));
  await pollMissing(10000);
}
out.created = (plan.designators || []).length - out.missing.length;
await eda.pcb_Document.save().catch(() => {});
return out;
`;

const MOVE_FOOTPRINTS_SCRIPT = `
${READY_HELPER}
const pcbs = await pcbsOf();
await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
await new Promise((r) => setTimeout(r, 700));
const comps = await eda.pcb_PrimitiveComponent.getAll();
const byRef = new Map();
for (const c of comps || []) {
  const ref = c && typeof c.getState_Designator === "function" ? c.getState_Designator() : null;
  if (ref) byRef.set(String(ref), c);
}
const out = { moved: 0, failed: [] };
for (const p of __CLI__.args.moves || []) {
  const c = byRef.get(String(p.designator));
  const id = c && typeof c.getState_PrimitiveId === "function" ? c.getState_PrimitiveId() : null;
  if (!id) {
    out.failed.push({ ref: p.designator, error: "not in PCB after importChanges" });
    continue;
  }
  try {
    const patch = { x: p.x, y: p.y, rotation: p.rotation || 0 };
    if (p.layer === "bottom") patch.layerId = 2;
    await eda.pcb_PrimitiveComponent.modify(id, patch);
    out.moved += 1;
  } catch (e) {
    out.failed.push({ ref: p.designator, error: String((e && e.message) || e) });
  }
}
await eda.pcb_Document.save().catch(() => {});
return out;
`;

const ADD_PCB_GEOM_SCRIPT = `
${READY_HELPER}
const pcbs = await pcbsOf();
await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
await new Promise((r) => setTimeout(r, 500));
const out = { tracks: 0, vias: 0, errors: [] };
for (const t of __CLI__.args.tracks || []) {
  try {
    await eda.pcb_PrimitiveLine.create(t.net, t.layerId, t.x1, t.y1, t.x2, t.y2, t.width);
    out.tracks += 1;
  } catch (e) {
    out.errors.push("track(" + t.net + "): " + String((e && e.message) || e));
  }
}
for (const v of __CLI__.args.vias || []) {
  try {
    await eda.pcb_PrimitiveVia.create(v.net, v.x, v.y, v.hole, v.diameter);
    out.vias += 1;
  } catch (e) {
    out.errors.push("via(" + v.net + "): " + String((e && e.message) || e));
  }
}
await eda.pcb_Document.save().catch(() => {});
return out;
`;

const UPDATE_ATTRS_SCRIPT = `
${READY_HELPER}
const plan = __CLI__.args.plan;
const pages = await pagesOf();
const schs = await schsOf();
const projectId = schs[0].parentProjectUuid;
const sch = schs.find((x) => x.name === plan.schematicName) || schs[0];
const out = { updated: 0, failed: [] };
// 显式切回目标原理图页，确保 sch_Document.save() 持久化而非误存 PCB 页
const openedPages = new Set();
for (const a of plan.attrs || []) {
  try {
    if (!openedPages.has(a.pageName)) {
      const page = pages.find((p) => p.name === a.pageName) || pages[0];
      if (page) {
        await eda.dmt_EditorControl.openDocument(page.uuid).catch(() => {});
        await new Promise((r) => setTimeout(r, 400));
      }
      openedPages.add(a.pageName);
    }
    const g = await eda.sch_SourcePrimitiveComponent.get({
      projectId,
      schematicName: sch.name,
      pageName: a.pageName,
      designator: a.designator
    });
    const detail = g && g.ok !== false ? (g.value || g) : null;
    const id = detail && (detail.primitiveId || detail.id);
    if (!id) {
      out.failed.push({ ref: a.designator, key: a.key, error: "component not found" });
      continue;
    }
    const payload = {
      projectId,
      schematicName: sch.name,
      pageName: a.pageName,
      primitiveId: id,
      key: a.key,
      x: a.x,
      y: a.y,
      rotation: 0,
      valueVisible: true
    };
    if (typeof a.value === "string" && a.value.trim() !== "") {
      payload.value = a.value;
    }
    const r = await eda.sch_SourcePrimitiveComponent.updateAttribute(payload);
    if (r && r.ok !== false) out.updated += 1;
    else out.failed.push({ ref: a.designator, key: a.key, error: "updateAttribute failed" });
  } catch (e) {
    out.failed.push({ ref: a.designator, key: a.key, error: String((e && e.message) || e) });
  }
}
await eda.sch_Document.save().catch(() => {});
await new Promise((r) => setTimeout(r, 500));
return out;
`;

const MARK_NC_SCRIPT = `
${READY_HELPER}
const plan = __CLI__.args.plan;
const pages = await pagesOf();
const out = { marked: 0, failed: [] };
if (!plan.items || !plan.items.length) return out;
if (!eda.sch_PrimitivePin || typeof eda.sch_PrimitivePin.modify !== "function") {
  out.failed.push({ ref: "*", error: "sch_PrimitivePin.modify unavailable" });
  return out;
}
const byPage = new Map();
for (const it of plan.items) {
  const k = it.pageName || (pages[0] && pages[0].name) || "P1";
  if (!byPage.has(k)) byPage.set(k, []);
  byPage.get(k).push(it);
}
for (const [pageName, items] of byPage) {
  const page = pages.find((p) => p.name === pageName) || pages[0];
  if (!page) continue;
  await eda.dmt_EditorControl.openDocument(page.uuid);
  await new Promise((r) => setTimeout(r, 1000));
  let comps = [];
  for (let i = 0; i < 15 && !comps.length; i += 1) {
    try { comps = await eda.sch_PrimitiveComponent.getAll(); } catch (e) { comps = []; }
    if (!comps.length) await new Promise((r) => setTimeout(r, 500));
  }
  for (const it of items) {
    const comp = comps.find((c) => {
      const d = c && typeof c.getState_Designator === "function" ? String(c.getState_Designator()) : "";
      return d === it.designator || d.startsWith(it.designator + ".");
    });
    const id = comp && (typeof comp.getState_PrimitiveId === "function" ? comp.getState_PrimitiveId() : comp.primitiveId);
    if (!id) {
      out.failed.push({ ref: it.designator, error: "component not found" });
      continue;
    }
    const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id).catch(() => []);
    for (const num of it.pins || []) {
      const pin = (pins || []).find((p) => {
        const pn = p && typeof p.getState_PinNumber === "function" ? p.getState_PinNumber() : p && p.pinNumber;
        return String(pn) === String(num);
      });
      const pinId = pin && (typeof pin.getState_PrimitiveId === "function" ? pin.getState_PrimitiveId() : pin.primitiveId);
      if (!pin || !pinId) {
        out.failed.push({ ref: it.designator, pin: String(num), error: "pin not found" });
        continue;
      }
      try {
        await eda.sch_PrimitivePin.modify(pinId, { noConnected: true });
        out.marked += 1;
      } catch (e) {
        out.failed.push({ ref: it.designator, pin: String(num), error: String((e && e.message) || e) });
      }
    }
  }
}
await eda.sch_Document.save().catch(() => {});
await new Promise((r) => setTimeout(r, 500));
return out;
`;

/** 将长数组按 JSON 字符长度分片，规避 Windows 命令行 `--args` 长度限制 */
function chunkByJsonSize<T>(items: readonly T[], budget = 9000): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let size = 2;
  for (const item of items) {
    const len = JSON.stringify(item).length;
    if (current.length > 0 && size + len > budget) {
      chunks.push(current);
      current = [];
      size = 2;
    }
    current.push(item);
    size += len + 1;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

const EMPTY_SHELL_TYPES = new Set(["COMPONENT", "ATTR", "PAD_NET", "RULE_SELECTOR"]);

/** 清理嘉立创客户端在 `.epcb2` 删除/重写后残留的空壳记录，避免离线解析读到幽灵焊盘 */
export async function stripEmptyShells(projectDir: string): Promise<number> {
  let removed = 0;
  const visit = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        await visit(full);
        continue;
      }
      if (!/\.epcb2$/i.test(ent.name)) continue;
      const raw = await readFile(full, "utf-8");
      const lines = raw.split(/\r?\n/);
      const kept: string[] = [];
      for (const line of lines) {
        const sep = line.indexOf("||");
        if (sep > 0) {
          try {
            const head = JSON.parse(line.slice(0, sep)) as { type?: unknown };
            const body = line.slice(sep + 2);
            if (typeof head.type === "string" && EMPTY_SHELL_TYPES.has(head.type) && /^(\{\})?\|*$/.test(body)) {
              removed += 1;
              continue;
            }
          } catch {
            // 非 JSON 记录头，原样保留
          }
        }
        kept.push(line);
      }
      if (kept.length !== lines.length) {
        await writeFile(full, kept.join("\n"), "utf-8");
      }
    }
  };
  await visit(projectDir);
  return removed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type ClientInstantiationResult =
  | { readonly ok: false; readonly notes: readonly string[]; readonly fallbackReason: string }
  | { readonly ok: true; readonly notes: readonly string[]; readonly skeleton: WrittenSkeletonInfo; readonly loaded: LoadedEprj3Project };

export class ClientInstantiationError extends Error {}

/** 为 DesignSpec 中所有器件解析官方系统库元信息（命中缓存零耗时，未命中则批量解析） */
export async function resolveSpecDevicesFromLibrary(
  spec: DesignSpec,
  library: EdaLibraryService
): Promise<{
  readonly resolvedByRef: ReadonlyMap<string, EdaLibraryDeviceGeometry>;
  readonly unresolvedRefs: readonly string[];
}> {
  const resolvedByRef = new Map<string, EdaLibraryDeviceGeometry>();
  const pending: { readonly ref: string; readonly lcsc?: string; readonly name?: string }[] = [];

  for (const comp of spec.components) {
    const lcsc = comp.lcsc?.trim();
    const device = comp.device?.trim();
    const cached =
      library.getCachedGeometry?.({ ...(lcsc ? { lcsc } : {}), ...(device ? { name: device } : {}) }) ??
      (lcsc ? library.getCachedGeometry?.({ lcsc }) : undefined) ??
      (device ? library.getCachedGeometry?.({ name: device }) : undefined);
    if (cached) {
      resolvedByRef.set(comp.ref, cached);
      continue;
    }
    if (lcsc || device) {
      pending.push({ ref: comp.ref, ...(lcsc ? { lcsc } : {}), ...(device ? { name: device } : {}) });
    }
  }

  if (pending.length > 0) {
    // 按 (lcsc|name) 去重后批量解析
    const uniqueKeyToQuery = new Map<string, { readonly lcsc?: string; readonly name?: string }>();
    for (const p of pending) {
      const k = `${p.lcsc ?? ""}::${p.name ?? ""}`;
      if (!uniqueKeyToQuery.has(k)) {
        uniqueKeyToQuery.set(k, { ...(p.lcsc ? { lcsc: p.lcsc } : {}), ...(p.name ? { name: p.name } : {}) });
      }
    }
    const queries = [...uniqueKeyToQuery.values()];
    const byKey = new Map<string, EdaLibraryDeviceGeometry>();
    if (library.resolveDeviceGeometries) {
      // 每次批量最多 16 颗
      for (let i = 0; i < queries.length; i += 16) {
        const batch = queries.slice(i, i + 16);
        const entries = await library.resolveDeviceGeometries(batch);
        for (const ent of entries) {
          if (ent.ok && ent.geometry) {
            const k = `${ent.query.lcsc ?? ""}::${ent.query.name ?? ""}`;
            byKey.set(k, ent.geometry);
          }
        }
      }
    } else {
      for (const q of queries) {
        try {
          const geom = await library.resolveDeviceGeometry(q);
          byKey.set(`${q.lcsc ?? ""}::${q.name ?? ""}`, geom);
        } catch {
          // 忽略单颗解析失败，在 unresolvedRefs 中统一汇报
        }
      }
    }
    for (const p of pending) {
      const k = `${p.lcsc ?? ""}::${p.name ?? ""}`;
      const geom = byKey.get(k);
      if (geom) {
        resolvedByRef.set(p.ref, geom);
      }
    }
  }

  const unresolvedRefs = spec.components
    .filter((c) => !resolvedByRef.has(c.ref))
    .map((c) => c.ref);

  return { resolvedByRef, unresolvedRefs };
}

/** 始终使用独立无头会话执行（绝不附着未刷新的可见桌面窗口，避免两阶段重载失效或旧窗口保存冲掉新工程） */
async function runIsolatedHeadless<T>(
  cli: JlcCliService,
  projectDir: string,
  fn: (session: { readonly sessionId: string }) => Promise<T>
): Promise<T> {
  const session = await cli.openHeadlessSession(projectDir);
  let operationFailure: { readonly error: unknown } | undefined;
  try {
    return await fn(session);
  } catch (err: unknown) {
    operationFailure = { error: err };
    throw err;
  } finally {
    try {
      await cli.closeSession(session.sessionId);
    } catch (closeError: unknown) {
      if (operationFailure) {
        throw new AggregateError([operationFailure.error, closeError], `客户端实例化失败且会话 '${session.sessionId}' 待清理`);
      }
      throw closeError;
    }
  }
}

/**
 * 通过嘉立创EDA专业版客户端执行官方两阶段实例化（真符号、真封装、真丝印、3D 模型与官方网表）。
 */
export async function instantiateDesignInClient(params: {
  readonly cli: JlcCliService;
  readonly library: EdaLibraryService;
  readonly workspaceRoot: string;
  readonly spec: DesignSpec;
  readonly options: Eprj3BuildOptions & { readonly projectDir: string };
  readonly resolvedByRef?: ReadonlyMap<string, EdaLibraryDeviceGeometry> | undefined;
}): Promise<ClientInstantiationResult> {
  const { cli, library, workspaceRoot, spec, options } = params;

  // 1. 解析并确认所有器件均绑定嘉立创官方系统库器件
  let resolvedByRef = params.resolvedByRef;
  if (!resolvedByRef) {
    const res = await resolveSpecDevicesFromLibrary(spec, library);
    if (res.unresolvedRefs.length > 0) {
      return {
        ok: false,
        notes: [],
        fallbackReason: `器件 ${res.unresolvedRefs.join(", ")} 未绑定有效嘉立创官方库型号/LCSC 编号，无法执行官方客户端实例化`
      };
    }
    resolvedByRef = res.resolvedByRef;
  } else {
    const missing = spec.components.filter((c) => !resolvedByRef!.has(c.ref)).map((c) => c.ref);
    if (missing.length > 0) {
      return {
        ok: false,
        notes: [],
        fallbackReason: `器件 ${missing.join(", ")} 缺少官方库解析结果`
      };
    }
  }

  const devices = resolvedByRef;
  const { loaded, result } = await publishEprj3Build(workspaceRoot, options.projectDir, options.overwrite === true,
    (projectDir) => instantiateInStagedProject(cli, workspaceRoot, spec, projectDir, devices).catch((err: unknown) => {
      throw new ClientInstantiationError(err instanceof Error ? err.message : String(err), { cause: err });
    }), true);
  return {
    ok: true,
    notes: result.notes,
    skeleton: { ...result.skeleton, projectDir: loaded.projectDir, manifestPath: loaded.manifestPath },
    loaded
  };
}

async function instantiateInStagedProject(
  cli: JlcCliService,
  workspaceRoot: string,
  spec: DesignSpec,
  projectDir: string,
  resolvedByRef: ReadonlyMap<string, EdaLibraryDeviceGeometry>
): Promise<{ readonly skeleton: WrittenSkeletonInfo; readonly notes: readonly string[] }> {
  const notes: string[] = [];

  // 2. 落盘标准骨架工程（含 A4 图框、port、完整层栈/规则/板框，无空壳占位器件）
  const skeleton = await buildClientSkeletonProject(workspaceRoot, spec, { projectDir });
  const defaultSheet = skeleton.sheetNames[0] ?? "P1";
  const compByRef = new Map(spec.components.map((c) => [c.ref, c]));

  // 构造符号放置计划
  const schItems = spec.sch.place.map((p) => {
    const geom = resolvedByRef.get(p.ref)!;
    return {
      pageName: p.sheet ?? defaultSheet,
      schematicName: skeleton.schematicTitle,
      libraryUuid: geom.device.libraryUuid,
      deviceName: geom.device.name,
      deviceUuid: geom.device.uuid,
      lcsc: geom.device.supplierId ?? compByRef.get(p.ref)?.lcsc,
      designator: p.ref,
      x: roundCoord(p.x, 2),
      y: roundCoord(p.y, 2),
      rotation: roundCoord(p.rotation ?? 0, 2),
      ...(p.isMirror === true ? { isMirror: true } : {})
    };
  });

  const groupBoxItems = (spec.sch.groups ?? []).map((g) => ({
    pageName: g.sheet ?? defaultSheet,
    title: g.title,
    x: roundCoord(g.x, 2),
    y: roundCoord(g.y, 2),
    width: roundCoord(g.width, 2),
    height: roundCoord(g.height, 2)
  }));

  // 构造 Power/Ground 旗标、单页简洁网络标签（NetLabel）与跨页官方网络端口（NetPort）计划：
  // - 同页信号跳线一律用原生 addNetLabel（紧凑蓝色网络标签，杜绝单页原理图出现突兀的红色菱形 NetPort）
  // - 仅多图页跨页网络才使用 createNetPort（并同步显式设置名称可见）
  const flagItems = (spec.sch.flags ?? [])
    .filter((f) => f.kind !== "port")
    .map((f) => ({
      pageName: f.sheet ?? defaultSheet,
      type: f.kind === "ground" ? "Ground" : "Power",
      net: f.net,
      x: roundCoord(f.x, 2),
      y: roundCoord(f.y, 2),
      rotation: roundCoord(f.rotation ?? 0, 2)
    }));

  const rawPortFlags = (spec.sch.flags ?? []).filter((f) => f.kind === "port");
  const pagesByPortNet = new Map<string, Set<string>>();
  for (const f of rawPortFlags) {
    const pName = f.sheet ?? defaultSheet;
    let set = pagesByPortNet.get(f.net);
    if (!set) {
      set = new Set<string>();
      pagesByPortNet.set(f.net, set);
    }
    set.add(pName);
  }
  const hasMultiSheets = (spec.sheets?.length ?? 1) > 1;
  const netLabelItems: {
    readonly pageName: string;
    readonly net: string;
    readonly x: number;
    readonly y: number;
    readonly rotation: number;
  }[] = [];
  const portItems: {
    readonly pageName: string;
    readonly direction: "BI";
    readonly net: string;
    readonly x: number;
    readonly y: number;
    readonly rotation: number;
  }[] = [];
  for (const f of rawPortFlags) {
    const pageName = f.sheet ?? defaultSheet;
    const isCrossSheetPort = hasMultiSheets && (pagesByPortNet.get(f.net)?.size ?? 0) > 1;
    if (isCrossSheetPort) {
      portItems.push({
        pageName,
        direction: "BI",
        net: f.net,
        x: roundCoord(f.x, 2),
        y: roundCoord(f.y, 2),
        rotation: roundCoord(f.rotation ?? 0, 2)
      });
    } else {
      netLabelItems.push({
        pageName,
        net: f.net,
        x: roundCoord(f.x, 2),
        y: roundCoord(f.y, 2),
        rotation: 0
      });
    }
  }

  // 按页对同网导线进行端点连通分量划分：
  // - 连通分量已接同网 Power/Ground/Port 旗标 -> 所有导线隐藏标签（不传 net，依靠旗标自动继承网络，杜绝重复打印）
  // - 无旗标信号网 -> 仅在该连通分量最长的一条主干导线上显示 1 次网络标签，其余分支隐藏，杜绝同一网络多处压字
  const pointOnWireSeg = (
    px: number,
    py: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number
  ): boolean => {
    if (
      px < Math.min(x1, x2) - 0.5 ||
      px > Math.max(x1, x2) + 0.5 ||
      py < Math.min(y1, y2) - 0.5 ||
      py > Math.max(y1, y2) + 0.5
    ) {
      return false;
    }
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return Math.hypot(px - x1, py - y1) <= 0.5;
    return Math.abs((px - x1) * dy - (py - y1) * dx) / len <= 0.5;
  };

  // 先将所有导线在 T 型交点（含同网导线端点、旗标坐标、器件引脚坐标）处拆分为严格端点相接的子段，
  // 确保嘉立创 sch_SourcePrimitiveWire.add 100% 识别电气连通。
  const splitPtsByPageNet = new Map<string, (readonly [number, number])[]>();
  const addSplitPt = (pageName: string, net: string, x: number, y: number): void => {
    const k = `${pageName}::${net}`;
    const list = splitPtsByPageNet.get(k) ?? [];
    list.push([roundCoord(x, 2), roundCoord(y, 2)]);
    splitPtsByPageNet.set(k, list);
  };
  for (const w of spec.sch.wires) {
    if (w.points.length < 2 || !w.net) continue;
    const pageName = w.sheet ?? defaultSheet;
    for (const [x, y] of w.points) addSplitPt(pageName, w.net, x, y);
  }
  for (const f of spec.sch.flags ?? []) {
    addSplitPt(f.sheet ?? defaultSheet, f.net, f.x, f.y);
  }
  const pinPtsByPage = new Map<string, (readonly [number, number])[]>();
  for (const p of spec.sch.place) {
    const comp = compByRef.get(p.ref);
    if (!comp) continue;
    const geom = resolvedByRef.get(p.ref);
    const pins = geom?.pins.length ? geom.pins : resolveSymbolPins(comp.symbol, comp.customPins);
    const pageName = p.sheet ?? defaultSheet;
    const origin = sheetPoint(p.x, p.y);
    const list = pinPtsByPage.get(pageName) ?? [];
    for (const pin of pins) {
      const abs = symbolPinToSheet(origin, sheetPoint(pin.x, pin.y), p.rotation ?? 0, p.isMirror === true);
      list.push([roundCoord(abs.x, 2), roundCoord(abs.y, 2)]);
    }
    pinPtsByPage.set(pageName, list);
  }

  const splitSegment = (
    pageName: string,
    net: string | undefined,
    a: readonly [number, number],
    b: readonly [number, number]
  ): (readonly [readonly [number, number], readonly [number, number]])[] => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 0.1) return [];
    const candidates: (readonly [number, number])[] = [
      ...(net ? splitPtsByPageNet.get(`${pageName}::${net}`) ?? [] : []),
      ...(pinPtsByPage.get(pageName) ?? [])
    ];
    const cuts: { readonly t: number; readonly pt: readonly [number, number] }[] = [];
    for (const [px, py] of candidates) {
      if (!pointOnWireSeg(px, py, a[0], a[1], b[0], b[1])) continue;
      const t = ((px - a[0]) * dx + (py - a[1]) * dy) / (len * len);
      if (t * len > 0.5 && (1 - t) * len > 0.5) {
        cuts.push({ t, pt: [roundCoord(a[0] + dx * t, 2), roundCoord(a[1] + dy * t, 2)] });
      }
    }
    if (cuts.length === 0) return [[a, b]];
    cuts.sort((u, v) => u.t - v.t);
    const ordered: (readonly [number, number])[] = [a];
    for (const c of cuts) {
      const prev = ordered[ordered.length - 1]!;
      if (Math.hypot(c.pt[0] - prev[0], c.pt[1] - prev[1]) > 0.5) {
        ordered.push(c.pt);
      }
    }
    const last = ordered[ordered.length - 1]!;
    if (Math.hypot(b[0] - last[0], b[1] - last[1]) > 0.5) {
      ordered.push(b);
    }
    const segs: (readonly [readonly [number, number], readonly [number, number]])[] = [];
    for (let i = 0; i + 1 < ordered.length; i += 1) {
      segs.push([ordered[i]!, ordered[i + 1]!]);
    }
    return segs;
  };

  const validWires: {
    readonly idx: number;
    readonly pageName: string;
    readonly net?: string | undefined;
    readonly points: readonly (readonly [number, number])[];
    readonly totalLen: number;
  }[] = [];
  const seenSegKey = new Set<string>();
  for (const w of spec.sch.wires) {
    if (w.points.length < 2) continue;
    const pageName = w.sheet ?? defaultSheet;
    const pts = w.points.map(([x, y]) => [roundCoord(x, 2), roundCoord(y, 2)] as const);
    // 仅在真正发生 T 型交点切分时拆分，无分支折线保持单条 WIRE（避免同一条 BOOT/FB 折线被拆成 4 段产生多标签）
    const chainPts: (readonly [number, number])[] = [pts[0]!];
    let hasInteriorSplit = false;
    for (let i = 0; i + 1 < pts.length; i += 1) {
      const subSegs = splitSegment(pageName, w.net, pts[i]!, pts[i + 1]!);
      if (subSegs.length > 1) hasInteriorSplit = true;
      for (const [, sb] of subSegs) {
        chainPts.push(sb);
      }
    }
    if (!hasInteriorSplit && chainPts.length >= 2) {
      let totalLen = 0;
      for (let i = 0; i + 1 < chainPts.length; i += 1) {
        totalLen += Math.hypot(
          chainPts[i + 1]![0] - chainPts[i]![0],
          chainPts[i + 1]![1] - chainPts[i]![1]
        );
      }
      validWires.push({
        idx: validWires.length,
        pageName,
        net: w.net,
        points: chainPts,
        totalLen
      });
    } else {
      for (let i = 0; i + 1 < chainPts.length; i += 1) {
        const sa = chainPts[i]!;
        const sb = chainPts[i + 1]!;
        const k1 = `${pageName}|${w.net ?? ""}|${sa[0]},${sa[1]}-${sb[0]},${sb[1]}`;
        const k2 = `${pageName}|${w.net ?? ""}|${sb[0]},${sb[1]}-${sa[0]},${sa[1]}`;
        if (seenSegKey.has(k1) || seenSegKey.has(k2)) continue;
        seenSegKey.add(k1);
        validWires.push({
          idx: validWires.length,
          pageName,
          net: w.net,
          points: [sa, sb],
          totalLen: Math.hypot(sb[0] - sa[0], sb[1] - sa[1])
        });
      }
    }
  }

  const wireParent = validWires.map((_, i) => i);
  const findWire = (i: number): number => {
    let cur = i;
    while (wireParent[cur] !== cur) cur = wireParent[cur]!;
    wireParent[i] = cur;
    return cur;
  };
  const unionWire = (a: number, b: number): void => {
    const ra = findWire(a);
    const rb = findWire(b);
    if (ra !== rb) wireParent[ra] = rb;
  };

  for (let i = 0; i < validWires.length; i += 1) {
    const wi = validWires[i]!;
    for (let j = i + 1; j < validWires.length; j += 1) {
      const wj = validWires[j]!;
      if (wi.pageName !== wj.pageName || wi.net !== wj.net) continue;
      let touches = false;
      for (const [px, py] of wi.points) {
        for (const [qx, qy] of wj.points) {
          if (Math.hypot(px - qx, py - qy) <= 0.5) {
            touches = true;
            break;
          }
        }
        if (touches) break;
      }
      if (touches) unionWire(i, j);
    }
  }

  // 仅当连通分量端点接触同网旗标/端口时，在 Session 1 后置将导线重复可见标签隐藏（ATTR.value 仍保留完好网络名）
  const compHasFlag = new Set<number>();
  for (let i = 0; i < validWires.length; i += 1) {
    const wi = validWires[i]!;
    if (!wi.net) continue;
    for (const f of spec.sch.flags ?? []) {
      const fPage = f.sheet ?? defaultSheet;
      if (fPage !== wi.pageName || f.net !== wi.net) continue;
      for (const [px, py] of wi.points) {
        if (Math.hypot(f.x - px, f.y - py) <= 0.5) {
          compHasFlag.add(findWire(i));
          break;
        }
      }
    }
  }

  // 每个无旗标信号网连通分量选择最长那一条导线作为唯一可见标签载体
  const bestLabelWireByComp = new Map<number, number>();
  for (let i = 0; i < validWires.length; i += 1) {
    const wi = validWires[i]!;
    if (!wi.net) continue;
    const root = findWire(i);
    if (compHasFlag.has(root)) continue;
    // 每个无旗标信号网连通分量选择最长水平导线作为唯一可见标签载体；
    // 若仅有纯竖直段（如 R9–C5 间的短竖线），不强行显示竖直导线标签以免压住右侧阻容标称值（如 100kΩ）
    const hasHorizontalSeg = (pts: readonly (readonly [number, number])[]): boolean => {
      for (let k = 0; k + 1 < pts.length; k += 1) {
        if (Math.abs(pts[k]![1] - pts[k + 1]![1]) < 0.5 && Math.abs(pts[k]![0] - pts[k + 1]![0]) >= 12) {
          return true;
        }
      }
      return false;
    };
    const horizontal = wi.points.length === 2 && Math.abs(wi.points[0]![1] - wi.points[1]![1]) < 0.5;
    const prevIdx = bestLabelWireByComp.get(root);
    const previous = prevIdx === undefined ? undefined : validWires[prevIdx];
    const prevHorizontal = Boolean(
      previous && previous.points.length === 2 && Math.abs(previous.points[0]![1] - previous.points[1]![1]) < 0.5
    );
    if (!hasHorizontalSeg(wi.points)) continue;
    if (!previous || (horizontal === prevHorizontal ? wi.totalLen > previous.totalLen : horizontal)) {
      bestLabelWireByComp.set(root, i);
    }
  }

  const wireTouchesNetLabel = (w: {
    readonly pageName: string;
    readonly net?: string | undefined;
    readonly points: readonly (readonly [number, number])[];
  }): boolean => {
    if (!w.net || netLabelItems.length === 0) return false;
    return netLabelItems.some(
      (lb) =>
        lb.pageName === w.pageName &&
        lb.net === w.net &&
        w.points.some(([px, py]) => Math.hypot(lb.x - px, lb.y - py) <= 0.5)
    );
  };

  const wireItems = validWires.map((w, i) => {
    const root = findWire(i);
    // addNetLabel 只替代直接接触标签的导线。分支主干仍需显式命名，否则 importChanges 可能分出匿名网。
    const hasOwnNetLabel = wireTouchesNetLabel(w);
    const hideLabel = !w.net || compHasFlag.has(root) || bestLabelWireByComp.get(root) !== i;
    return {
      pageName: w.pageName,
      // 若短导线端点已由官方 addNetLabel 绑定同一网络名，则导线本身不再重复传 net，彻底消除 SW2SW2 双重文字重叠
      ...(w.net && !hasOwnNetLabel ? { net: w.net } : {}),
      hideLabel,
      points: w.points
    };
  });

  // 预计算无重叠位号/简洁标称值位置（供 Session 1 落盘后原生修正 ATTR，消除 ={Value}/超长料号与重复导线标签）
  const rawAttrPlan: SchAttrItemForAvoidance[] = [];
  const obstaclesByPage = new Map<string, BoundingBox2D[]>();
  const compBoxesByPage = new Map<string, BoundingBox2D[]>();
  for (const p of spec.sch.place) {
    const comp = compByRef.get(p.ref);
    if (!comp) continue;
    const geom = resolvedByRef.get(p.ref);
    const pins = geom?.pins.length ? geom.pins : resolveSymbolPins(comp.symbol, comp.customPins);
    const pageName = p.sheet ?? defaultSheet;
    const origin = sheetPoint(p.x, p.y);
    const absPins = pins.map((pin) =>
      symbolPinToSheet(origin, sheetPoint(pin.x, pin.y), p.rotation ?? 0, p.isMirror === true)
    );
    const compBox = computeBBox(absPins, origin);
    const obsList = obstaclesByPage.get(pageName) ?? [];
    obsList.push(compBox);
    obstaclesByPage.set(pageName, obsList);
    const compList = compBoxesByPage.get(pageName) ?? [];
    compList.push(compBox);
    compBoxesByPage.set(pageName, compList);

    const pos = computeSchAttrPositions(p.x, p.y, pins, p.rotation ?? 0, geom?.symbolBBox);
    const cleanName = formatCleanDisplayName(comp.value, geom?.device.name, comp.ref);
    rawAttrPlan.push({
      pageName,
      designator: p.ref,
      key: "Designator",
      value: p.ref,
      x: pos.designator.x,
      y: pos.designator.y,
      align: pos.designator.align
    });
    rawAttrPlan.push({
      pageName,
      designator: p.ref,
      key: "Name",
      value: cleanName,
      x: pos.name.x,
      y: pos.name.y,
      align: pos.name.align
    });
  }
  for (const f of spec.sch.flags ?? []) {
    const pageName = f.sheet ?? defaultSheet;
    const obsList = obstaclesByPage.get(pageName) ?? [];
    const width = Math.max(14, f.net.length * 5.2 + 4);
    const port = f.kind === "port";
    const left = f.rotation === 180;
    const reach = width + (portItems.some((p) => p.net === f.net) ? 45 : 0);
    obsList.push({
      minX: f.x - (port && left ? reach : 16),
      minY: f.y - (f.kind === "ground" ? 28 : 12),
      maxX: f.x + (port && !left ? reach : 16),
      maxY: f.y + (f.kind === "power" ? 28 : 12)
    });
    obstaclesByPage.set(pageName, obsList);
  }
  // 将全部原理图导线线段（含安全边距）与引脚外引区纳入障碍集合，杜绝 Designator/Name 标注压线
  for (const w of spec.sch.wires) {
    if (w.points.length < 2) continue;
    const pageName = w.sheet ?? defaultSheet;
    const obsList = obstaclesByPage.get(pageName) ?? [];
    for (let i = 0; i + 1 < w.points.length; i += 1) {
      const [x1, y1] = w.points[i]!;
      const [x2, y2] = w.points[i + 1]!;
      obsList.push({
        minX: Math.min(x1, x2) - 5,
        minY: Math.min(y1, y2) - 5,
        maxX: Math.max(x1, x2) + 5,
        maxY: Math.max(y1, y2) + 5
      });
    }
    obstaclesByPage.set(pageName, obsList);
  }

  // 为每条需要保留可见 NET 标签的导线计算远离两端引脚与元件本体的干净坐标
  const pickCleanWireLabelPos = (
    pageName: string,
    pts: readonly (readonly [number, number])[],
    netName?: string
  ): { readonly x: number; readonly y: number } | undefined => {
    if (pts.length < 2) return undefined;
    const pagePins = pinPtsByPage.get(pageName) ?? [];
    const pageComps = compBoxesByPage.get(pageName) ?? [];
    const halfW = Math.max(5, Math.min(90, (netName?.length ?? 4) * 2.4));
    const halfH = 4.5;
    let bestPt: { readonly x: number; readonly y: number } | undefined;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let i = 0; i + 1 < pts.length; i += 1) {
      const [x1, y1] = pts[i]!;
      const [x2, y2] = pts[i + 1]!;
      const segLen = Math.hypot(x2 - x1, y2 - y1);
      if (segLen < 8) continue;
      const isHoriz = Math.abs(y1 - y2) <= 0.5;
      const lateralOffsets = isHoriz ? [6, -6] : [halfW + 3, -(halfW + 3)];
      for (const frac of [0.5, 0.35, 0.65, 0.2, 0.8, 0.08, 0.92]) {
        const mx = x1 + (x2 - x1) * frac;
        const myBase = y1 + (y2 - y1) * frac;
        for (const offset of lateralOffsets) {
          const lx = roundCoord(isHoriz ? mx : mx + offset, 2);
          const ly = roundCoord(isHoriz ? myBase + offset : myBase, 2);
          const lMinX = lx - halfW;
          const lMaxX = lx + halfW;
          const lMinY = ly - halfH;
          const lMaxY = ly + halfH;
          let compHits = 0;
          for (const cb of pageComps) {
            const ox = Math.min(lMaxX, cb.maxX) - Math.max(lMinX, cb.minX);
            const oy = Math.min(lMaxY, cb.maxY) - Math.max(lMinY, cb.minY);
            if (ox > 1.5 && oy > 1.5) compHits += 1;
          }
          let minPinDist = Number.POSITIVE_INFINITY;
          for (const [px, py] of pagePins) {
            const d = Math.hypot(lx - px, ly - py);
            if (d < minPinDist) minPinDist = d;
          }
          // 强避开元件本体，其次偏好水平中段、线段较长、远离引脚的空旷位置
          const score =
            -compHits * 200 +
            Math.min(minPinDist, 45) * 2 +
            Math.min(segLen, 120) * 0.4 +
            (isHoriz ? 12 : 0) -
            Math.abs(frac - 0.5) * 10 +
            (offset > 0 ? 1 : 0);
          if (score > bestScore) {
            bestScore = score;
            bestPt = { x: lx, y: ly };
          }
        }
      }
    }
    return bestPt;
  };

  // 先为保留的主干名称留白，再排位号与标称值。端口文字另按实际朝向留白。
  for (const w of wireItems) {
    if (w.hideLabel || !w.net) continue;
    const pos = pickCleanWireLabelPos(w.pageName, w.points, w.net);
    if (!pos) continue;
    const half = Math.max(8, w.net.length * 2.6 + 2);
    obstaclesByPage.get(w.pageName)?.push({ minX: pos.x - half, maxX: pos.x + half, minY: pos.y - 5, maxY: pos.y + 5 });
  }
  const resolvedAttrs = resolveNonOverlappingSchAttrs(rawAttrPlan, obstaclesByPage);

  // 3. Session 1：在官方客户端内放置真符号、电源/地旗标与导线，并保存
  const hiddenWireIdsByPage = new Map<string, Set<string>>();
  const visibleWireLabelPosByPage = new Map<string, Map<string, { readonly x: number; readonly y: number }>>();
  await runIsolatedHeadless(cli, skeleton.projectDir, async (session) => {
    let placedByUuid = 0;
    for (const chunk of chunkByJsonSize(schItems, 9000)) {
      const res = await cli.invokeSession(session.sessionId, PLACE_SYMBOLS_SCRIPT, {
        args: { plan: { sch: chunk } },
        timeoutMs: 180_000
      });
      if (!res.ok) {
        throw new Error(`Session 1 放置官方符号失败: ${res.error?.message ?? "unknown"}`);
      }
      const val = isPlainRecord(res.value) ? res.value : undefined;
      const syms = Array.isArray(val?.["symbols"]) ? val["symbols"] : [];
      if (syms.length !== chunk.length) throw new Error("Session 1 客户端未确认全部器件的放置结果");
      const failed = syms.filter((s) => !isPlainRecord(s) || s["ok"] !== true);
      if (failed.length > 0) {
        const msg = failed
          .map((f) => isPlainRecord(f) ? `${String(f["ref"])}: ${String(f["error"] ?? "failed")}` : "客户端返回无效放置结果")
          .join("; ");
        throw new Error(`Session 1 部分官方符号放置失败: ${msg}`);
      }
      placedByUuid += syms.filter((s) => isPlainRecord(s) && s["placedByUuid"] === true).length;
    }
    notes.push(`Session 1 已通过官方系统库放置 ${schItems.length} 颗真实原理图符号`);
    if (placedByUuid > 0) notes.push(`${placedByUuid} 颗器件在名称查找失败后通过原器件 UUID 放置并保存`);

    for (const chunk of chunkByJsonSize(flagItems, 9000)) {
      const res = await cli.invokeSession(session.sessionId, ADD_FLAGS_SCRIPT, {
        args: { plan: { schematicName: skeleton.schematicTitle, flags: chunk } },
        timeoutMs: 120_000
      });
      if (!res.ok) {
        notes.push(`警告：部分电源/地旗标放置异常: ${res.error?.message ?? "unknown"}`);
      }
    }
    if (flagItems.length > 0) {
      notes.push(`Session 1 已放置 ${flagItems.length} 个官方电源/地网络标识`);
    }

    for (const chunk of chunkByJsonSize(portItems, 9000)) {
      const res = await cli.invokeSession(session.sessionId, ADD_NETPORTS_SCRIPT, {
        args: { plan: { schematicName: skeleton.schematicTitle, ports: chunk } },
        timeoutMs: 120_000
      });
      if (!res.ok) {
        throw new Error(`Session 1 放置官方网络端口失败: ${res.error?.message ?? "unknown"}`);
      }
      const val = isPlainRecord(res.value) ? res.value : undefined;
      const ports = Array.isArray(val?.["ports"]) ? val["ports"] : [];
      const failed = ports.filter((p) => isPlainRecord(p) && p["ok"] === false);
      if (failed.length > 0) {
        const msg = failed
          .map((f) => `${String((f as Record<string, unknown>)["net"])}: ${String((f as Record<string, unknown>)["error"] ?? "failed")}`)
          .join("; ");
        throw new Error(`Session 1 部分官方网络端口放置失败: ${msg}`);
      }
    }
    if (portItems.length > 0) {
      notes.push(`Session 1 已通过官方 createNetPort 放置 ${portItems.length} 个网络端口（零伪造 Device 属性）`);
    }

    for (const chunk of chunkByJsonSize(wireItems, 9000)) {
      const res = await cli.invokeSession(session.sessionId, DRAW_WIRES_SCRIPT, {
        args: { plan: { schematicName: skeleton.schematicTitle, wires: chunk } },
        timeoutMs: 120_000
      });
      if (!res.ok) {
        throw new Error(`Session 1 绘制原理图导线失败: ${res.error?.message ?? "unknown"}`);
      }
      const val = isPlainRecord(res.value) ? res.value : undefined;
      const wireRes = Array.isArray(val?.["wires"]) ? val["wires"] : [];
      for (let wi = 0; wi < wireRes.length; wi += 1) {
        const wr = wireRes[wi];
        const src = chunk[wi];
        if (!isPlainRecord(wr) || typeof wr["id"] !== "string" || !src) continue;
        if (wr["hideLabel"] === true) {
          const set = hiddenWireIdsByPage.get(src.pageName) ?? new Set<string>();
          set.add(wr["id"]);
          hiddenWireIdsByPage.set(src.pageName, set);
        } else {
          const cleanPos = pickCleanWireLabelPos(src.pageName, src.points, src.net);
          if (cleanPos) {
            const posMap =
              visibleWireLabelPosByPage.get(src.pageName) ??
              new Map<string, { readonly x: number; readonly y: number }>();
            posMap.set(wr["id"], cleanPos);
            visibleWireLabelPosByPage.set(src.pageName, posMap);
          }
        }
      }
    }
    notes.push(`Session 1 已绘制 ${wireItems.length} 条端点对齐原理图导线并保存`);

    // 必须在导线落盘之后再放置官方 NetLabel，确保嘉立创网表引擎将 _NETLABEL_ 精确吸附绑定到对应导线（杜绝 $1N* 匿名网）
    for (const chunk of chunkByJsonSize(netLabelItems, 9000)) {
      const res = await cli.invokeSession(session.sessionId, ADD_NETLABELS_SCRIPT, {
        args: { plan: { schematicName: skeleton.schematicTitle, labels: chunk } },
        timeoutMs: 120_000
      });
      if (!res.ok) {
        throw new Error(`Session 1 放置官方网络标签失败: ${res.error?.message ?? "unknown"}`);
      }
      const val = isPlainRecord(res.value) ? res.value : undefined;
      const labels = Array.isArray(val?.["labels"]) ? val["labels"] : [];
      const failed = labels.filter((l) => isPlainRecord(l) && l["ok"] === false);
      if (failed.length > 0) {
        const msg = failed
          .map((f) => `${String((f as Record<string, unknown>)["net"])}: ${String((f as Record<string, unknown>)["error"] ?? "failed")}`)
          .join("; ");
        throw new Error(`Session 1 部分官方网络标签放置失败: ${msg}`);
      }
    }
    if (netLabelItems.length > 0) {
      notes.push(`Session 1 已通过官方 addNetLabel 放置 ${netLabelItems.length} 个简洁同页网络标签（无冗余菱形端口）`);
    }

    if (groupBoxItems.length > 0) {
      const grpRes = await cli.invokeSession(session.sessionId, ADD_GROUP_BOXES_SCRIPT, {
        args: { plan: { schematicName: skeleton.schematicTitle, groups: groupBoxItems } },
        timeoutMs: 60_000
      });
      if (!grpRes.ok || !isPlainRecord(grpRes.value) || grpRes.value["boxes"] !== groupBoxItems.length ||
          grpRes.value["titles"] !== groupBoxItems.length) {
        const reason = grpRes.error?.message ?? (isPlainRecord(grpRes.value) && Array.isArray(grpRes.value["errors"])
          ? grpRes.value["errors"].join("；") : "");
        notes.push(`原理图分区方框或标题未全部确认，请复核客户端截图。 ${reason}`);
      } else {
        notes.push(
          `Session 1 已通过官方 Source API 绘制 ${String(grpRes.value["boxes"] ?? 0)} 个原理图功能分区方框与 ${String(grpRes.value["titles"] ?? 0)} 项区块标题`
        );
      }
    }
  });

  // 3.5 Session 1 后置确定性磁盘修饰（Session 2 打开前生效）：
  // - 隐藏冗余导线可见标签（保持 ATTR.value = net 完好，零破坏网表）；
  // - 将器件 Designator / Name / Value 统一规范到简洁标称值与无重叠坐标（彻底消除 ={Value} / ={Manufacturer Part} 与 L005/L008）。
  try {
    const loadedAfterS1 = await loadEprj3Project(workspaceRoot, skeleton.projectDir);
    let hiddenWireLabels = 0;
    let polishedCompAttrs = 0;
    const attrByPageRef = new Map<string, Map<string, SchAttrItemForAvoidance>>();
    for (const a of resolvedAttrs) {
      const k = `${a.pageName}::${a.designator}`;
      const m = attrByPageRef.get(k) ?? new Map<string, SchAttrItemForAvoidance>();
      m.set(a.key, a);
      attrByPageRef.set(k, m);
    }

    for (const sheet of loadedAfterS1.sheets) {
      const attrIndex = buildAttrIndex(sheet.mainDoc);
      const hiddenWires = hiddenWireIdsByPage.get(sheet.sheetName) ?? new Set<string>();
      const pending: { readonly type: string; readonly id: string; readonly body: Readonly<Record<string, unknown>> }[] = [];

      // (a) 隐藏非主干/已接旗标导线的重复可见 NET 标签；对保留显示的导线标签移至远离引脚的干净中段
      const visibleLabelPosMap = visibleWireLabelPosByPage.get(sheet.sheetName);
      for (const rec of sheet.mainDoc.activeList) {
        if (rec.type !== "ATTR") continue;
        const pid = typeof rec.body["parentId"] === "string" ? rec.body["parentId"] : "";
        const key = typeof rec.body["key"] === "string" ? rec.body["key"] : "";
        if (key !== "NET" && key !== "Net" && key !== "Name") continue;
        // 专业版把同页标签存为 WIRE 的 NET 属性，不能按导线 ID 把显式标签也隐藏。
        const parent = sheet.mainDoc.activeRecords.get(pid);
        const port = key === "Name" && parent?.type === "COMPONENT" &&
          getAttrString(attrIndex, pid, "Description")?.startsWith("Netport-");
        const label = port || (key === "NET" && parent?.type === "WIRE")
          ? rawPortFlags.find((f) => (f.sheet ?? defaultSheet) === sheet.sheetName && f.net === rec.body["value"] &&
            (port ? parent?.body : rec.body)?.["x"] === f.x && (port ? parent?.body : rec.body)?.["y"] === f.y)
          : undefined;
        if (label) {
          pending.push({ type: "ATTR", id: rec.id, body: { ...rec.body, keyVisible: false, valueVisible: true,
            rotation: 0, align: label.rotation === 180 ? "RIGHT_BOTTOM" : "LEFT_BOTTOM" } });
        } else if (hiddenWires.has(pid)) {
          if (rec.body["valueVisible"] !== false) {
            pending.push({
              type: "ATTR",
              id: rec.id,
              body: { ...rec.body, valueVisible: false }
            });
            hiddenWireLabels += 1;
          }
        } else {
          const cleanPos = visibleLabelPosMap?.get(pid);
          if (cleanPos && rec.body["valueVisible"] !== false) {
            pending.push({
              type: "ATTR",
              id: rec.id,
              body: { ...rec.body, x: cleanPos.x, y: cleanPos.y, rotation: 0, align: "CENTER_MIDDLE" }
            });
          }
        }
      }

      // (b) 规范每个放置器件的 Designator / Name / Value 属性与坐标
      for (const compRec of sheet.mainDoc.activeList) {
        if (compRec.type !== "COMPONENT") continue;
        const ref = getAttrString(attrIndex, compRec.id, "Designator");
        if (!ref) continue;
        const planned = attrByPageRef.get(`${sheet.sheetName}::${ref}`);
        if (!planned) continue;
        const desPlan = planned.get("Designator");
        const namePlan = planned.get("Name");
        const childAttrs = attrIndex.get(compRec.id);

        const desAttr = childAttrs?.get("Designator");
        if (desAttr && desPlan) {
          pending.push({
            type: "ATTR",
            id: desAttr.id,
            body: {
              ...desAttr.body,
              x: desPlan.x,
              y: desPlan.y,
              rotation: 0,
              valueVisible: true
            }
          });
          polishedCompAttrs += 1;
        }

        if (namePlan) {
          const valAttr = childAttrs?.get("Value");
          if (valAttr) {
            pending.push({
              type: "ATTR",
              id: valAttr.id,
              body: {
                ...valAttr.body,
                value: namePlan.value
              }
            });
          } else {
            pending.push({
              type: "ATTR",
              id: `${compRec.id}_val_clean`,
              body: {
                parentId: compRec.id,
                key: "Value",
                value: namePlan.value,
                keyVisible: false,
                valueVisible: false,
                yAxisDirection: "up"
              }
            });
          }

          const nameAttr = childAttrs?.get("Name");
          if (nameAttr) {
            pending.push({
              type: "ATTR",
              id: nameAttr.id,
              body: {
                ...nameAttr.body,
                value: namePlan.value,
                x: namePlan.x,
                y: namePlan.y,
                rotation: 0,
                valueVisible: true
              }
            });
            polishedCompAttrs += 1;
          } else {
            pending.push({
              type: "ATTR",
              id: `${compRec.id}_name_clean`,
              body: {
                parentId: compRec.id,
                key: "Name",
                value: namePlan.value,
                x: namePlan.x,
                y: namePlan.y,
                rotation: 0,
                keyVisible: false,
                valueVisible: true,
                yAxisDirection: "up"
              }
            });
            polishedCompAttrs += 1;
          }
        }
      }

      if (pending.length > 0) {
        const mainDocIdx = sheet.logFile.documents.indexOf(sheet.mainDoc);
        if (mainDocIdx >= 0) {
          const updatedRaw = appendRecordsToDocument(sheet.logFile, mainDocIdx, pending);
          await writeFile(sheet.absPath, updatedRaw, "utf-8");
        }
      }
    }
    if (hiddenWireLabels > 0 || polishedCompAttrs > 0) {
      notes.push(
        `Session 1 后置已隐藏 ${hiddenWireLabels} 个冗余导线标签并规范 ${polishedCompAttrs} 项器件位号/标称值属性`
      );
    }
  } catch (err: unknown) {
    notes.push(`警告：Session 1 后置属性修饰异常: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 4. Session 2：重新加载工程，使客户端网表引擎看见 Session 1 全部器件，执行 importChanges + PCB 定位 + 走线/过孔 + NC 标注
  const pcbPlan = (spec.pcb?.place ?? []).map((p) => ({
    designator: p.ref,
    x: roundCoord(p.xMil, 2),
    y: roundCoord(p.yMil, 2),
    rotation: roundCoord(p.angle ?? 0, 2),
    layer: p.layer ?? "top"
  }));

  const ncPlan: { readonly pageName: string; readonly designator: string; readonly pins: readonly string[] }[] = [];
  for (const p of spec.sch.place) {
    const comp = compByRef.get(p.ref);
    if (comp?.ncPins && comp.ncPins.length > 0) {
      ncPlan.push({
        pageName: p.sheet ?? defaultSheet,
        designator: comp.ref,
        pins: [...comp.ncPins]
      });
    }
  }

  const pcbTrackSegs: {
    readonly net: string;
    readonly layerId: number;
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
    readonly width: number;
  }[] = [];
  for (const t of spec.pcb?.tracks ?? []) {
    const layerId = t.layer === "top" ? 1 : t.layer === "bottom" ? 2 : t.layer;
    for (let i = 0; i + 1 < t.points.length; i += 1) {
      const [x1, y1] = t.points[i]!;
      const [x2, y2] = t.points[i + 1]!;
      pcbTrackSegs.push({
        net: t.net,
        layerId,
        x1: roundCoord(x1, 2),
        y1: roundCoord(y1, 2),
        x2: roundCoord(x2, 2),
        y2: roundCoord(y2, 2),
        width: roundCoord(t.widthMil, 2)
      });
    }
  }

  const pcbViaItems = (spec.pcb?.vias ?? []).map((v) => ({
    net: v.net,
    x: roundCoord(v.xMil, 2),
    y: roundCoord(v.yMil, 2),
    hole: roundCoord(v.holeMil, 2),
    diameter: roundCoord(v.diameterMil, 2)
  }));

  await runIsolatedHeadless(cli, skeleton.projectDir, async (session) => {
    // 硬门禁：进入 PCB 同步（importChanges）前，必须先通过原理图器件标准化核验、一致性保存与客户端原理图 DRC
    const stdRes = await cli.invokeSession(session.sessionId, STANDARDIZE_AND_VERIFY_SCH_SCRIPT, {
      args: { plan: { schematicName: skeleton.schematicTitle } },
      timeoutMs: 120_000
    });
    if (!stdRes.ok) {
      throw new Error(`Session 2 原理图标准化与保存门禁执行失败: ${stdRes.error?.message ?? "unknown"}`);
    }
    const stdVal = isPlainRecord(stdRes.value) ? stdRes.value : {};
    if (stdVal["saved"] !== true) {
      throw new Error(
        `原理图客户端保存失败，已阻断进入 PCB 阶段：${String(stdVal["saveError"] ?? "存在异常器件属性")}`
      );
    }
    const unstandardized = Array.isArray(stdVal["unstandardized"])
      ? stdVal["unstandardized"].map(String)
      : [];
    if (unstandardized.length > 0) {
      throw new Error(
        `检测到未完成器件标准化的原理图元件 [${unstandardized.join(", ")}]，已阻断进入 PCB 阶段；请核验 LCSC 编号并重新实例化`
      );
    }
    const schDrcErrors = Array.isArray(stdVal["drcErrors"]) ? stdVal["drcErrors"].map(String) : [];
    if (schDrcErrors.length > 0) {
      throw new Error(
        `客户端原理图 DRC 存在 ${schDrcErrors.length} 项错误，已阻断进入 PCB 阶段：${schDrcErrors.slice(0, 6).join("; ")}`
      );
    }
    const schOverlaps = typeof stdVal["overlaps"] === "number" ? stdVal["overlaps"] : 0;
    notes.push(
      `Session 2 原理图标准化与 DRC 硬门禁通过（save=ok, 0 fatal/error, warnings=${String(stdVal["drcWarnings"] ?? 0)}, overlaps=${schOverlaps}）`
    );

    // 先在 importChanges 之前完成原理图属性规范与 NC 标注并保存，避免导入 PCB 后再改原理图触发 Import Changes / Netlist Error
    const attrPlan = resolvedAttrs.map((a) => ({
      pageName: a.pageName,
      designator: a.designator,
      key: a.key,
      ...(a.key === "Name" ? { value: a.value } : {}),
      x: a.x,
      y: a.y
    }));
    let attrUpdatedTotal = 0;
    let attrFailedTotal = 0;
    for (const chunk of chunkByJsonSize(attrPlan, 9000)) {
      const aRes = await cli.invokeSession(session.sessionId, UPDATE_ATTRS_SCRIPT, {
        args: { plan: { schematicName: skeleton.schematicTitle, attrs: chunk } },
        timeoutMs: 120_000
      });
      if (aRes.ok && isPlainRecord(aRes.value)) {
        attrUpdatedTotal += Number(aRes.value["updated"] ?? 0);
        if (Array.isArray(aRes.value["failed"])) {
          attrFailedTotal += aRes.value["failed"].length;
        }
      }
    }
    if (attrUpdatedTotal > 0 || attrFailedTotal > 0) {
      notes.push(`Session 2 已同步规范 ${attrUpdatedTotal} 项原理图属性（失败 ${attrFailedTotal}）`);
    }

    if (ncPlan.length > 0) {
      const ncRes = await cli.invokeSession(session.sessionId, MARK_NC_SCRIPT, {
        args: { plan: { items: ncPlan } },
        timeoutMs: 120_000
      });
      if (ncRes.ok && isPlainRecord(ncRes.value)) {
        const marked = Number(ncRes.value["marked"] ?? 0);
        const failed = Array.isArray(ncRes.value["failed"]) ? ncRes.value["failed"].length : 0;
        notes.push(`Session 2 已标注 ${marked} 个 NC 无连接引脚（失败 ${failed}）`);
      } else {
        notes.push(`警告：Session 2 NC 引脚标注未确认：${ncRes.error?.message ?? "unknown"}`);
      }
    }

    if (pcbPlan.length > 0) {
      const impRes = await cli.invokeSession(session.sessionId, IMPORT_PCB_SCRIPT, {
        args: {
          plan: {
            schematicName: skeleton.schematicTitle,
            designators: pcbPlan.map((p) => p.designator),
            expectedParts: pcbPlan.length,
            ...(spec.board.layers && spec.board.layers > 2 ? { copperLayers: spec.board.layers } : {})
          }
        },
        timeoutMs: 180_000
      });
      if (!impRes.ok) {
        throw new Error(`Session 2 原理图导入 PCB 失败: ${impRes.error?.message ?? "unknown"}`);
      }
      const impVal = isPlainRecord(impRes.value) ? impRes.value : {};
      const missing = Array.isArray(impVal["missing"]) ? impVal["missing"] : [];
      const anonNets = Array.isArray(impVal["anonNets"]) ? impVal["anonNets"] : [];
      notes.push(
        `Session 2 importChanges 完成（网表器件 ${String(impVal["schematicParts"] ?? 0)}，已创建封装 ${String(impVal["created"] ?? 0)}/${pcbPlan.length}${missing.length > 0 ? `，缺失: ${missing.join(",")}` : ""}${anonNets.length > 0 ? `，检测到匿名网络: ${anonNets.join(",")}` : ""}）`
      );
      if (impVal["importError"]) {
        throw new Error(`Session 2 importChanges 报错: ${String(impVal["importError"])}`);
      }
      if (impVal["created"] !== pcbPlan.length || missing.length > 0) {
        throw new Error(`Session 2 importChanges 未完整导入 PCB 封装（${String(impVal["created"] ?? 0)}/${pcbPlan.length}）：${missing.join(", ")}`);
      }

      let movedTotal = 0;
      for (const chunk of chunkByJsonSize(pcbPlan, 9000)) {
        const mvRes = await cli.invokeSession(session.sessionId, MOVE_FOOTPRINTS_SCRIPT, {
          args: { moves: chunk },
          timeoutMs: 120_000
        });
        const mvVal = isPlainRecord(mvRes.value) ? mvRes.value : {};
        if (!mvRes.ok || mvVal["moved"] !== chunk.length) {
          throw new Error(`Session 2 PCB 定位失败：${mvRes.error?.message ?? JSON.stringify(mvVal)}`);
        }
        movedTotal += chunk.length;
      }
      notes.push(`Session 2 已定位 ${movedTotal}/${pcbPlan.length} 颗官方 PCB 封装（含丝印与 3D 模型）`);

      if (pcbTrackSegs.length > 0 || pcbViaItems.length > 0) {
        const geomRes = await cli.invokeSession(session.sessionId, ADD_PCB_GEOM_SCRIPT, {
          args: { tracks: pcbTrackSegs, vias: pcbViaItems },
          timeoutMs: 120_000
        });
        const geomVal = isPlainRecord(geomRes.value) ? geomRes.value : {};
        if (!geomRes.ok || geomVal["tracks"] !== pcbTrackSegs.length || geomVal["vias"] !== pcbViaItems.length) {
          throw new Error(`Session 2 PCB 走线或过孔绘制失败：${geomRes.error?.message ?? JSON.stringify(geomVal)}`);
        }
        notes.push(`Session 2 已写入 ${pcbTrackSegs.length} 段显式走线与 ${pcbViaItems.length} 颗过孔`);
      }
    }
    for (const pcb of [false, true]) {
      const kind = pcb ? "PCB" : "原理图";
      const expected = pcb ? 1 : skeleton.sheetNames.length;
      const save = await cli.invokeSession(session.sessionId, SAVE_CLIENT_DOCUMENTS_SCRIPT, {
        args: { pcb },
        timeoutMs: 120_000
      });
      if (!save.ok || !isPlainRecord(save.value) || save.value["documentsSaved"] !== expected) {
        throw new Error(`${kind} 客户端最终保存失败：${save.error?.message ?? "客户端未确认全部文档保存"}`);
      }
    }
  });

  // 5. 清理客户端删除/重建封装后残留的空壳记录，并核验 .eprj3 清单无重复工程树节点
  const shellsRemoved = await stripEmptyShells(skeleton.projectDir);
  if (shellsRemoved > 0) {
    notes.push(`已清理 ${shellsRemoved} 条客户端残留空壳记录`);
  }

  const saved = await loadEprj3Project(workspaceRoot, skeleton.projectDir);
  const boardFile = saved.pcbs[0];
  const labels = planPcbDesignators(saved, spec);
  if (boardFile && labels.length) {
    const index = boardFile.logFile.documents.indexOf(boardFile.mainDoc);
    if (index < 0) throw new Error("未找到 PCB 位号所属文档");
    await writeFile(boardFile.absPath, appendRecordsToDocument(boardFile.logFile, index, labels), "utf-8");
    notes.push(`已水平排布 ${labels.length} 个顶层丝印位号，未找到空位的保留原属性`);
  }

  try {
    const manifestRaw = JSON.parse(await readFile(skeleton.manifestPath, "utf-8")) as unknown;
    if (isPlainRecord(manifestRaw) && isPlainRecord(manifestRaw["profile"])) {
      const profile = manifestRaw["profile"];
      const checkDup = (section: string, nameKey: string): string[] => {
        const rec = profile[section];
        if (!isPlainRecord(rec)) return [];
        const seen = new Map<string, number>();
        for (const v of Object.values(rec)) {
          if (!isPlainRecord(v)) continue;
          const n = typeof v[nameKey] === "string" ? v[nameKey] : "";
          if (n) seen.set(n, (seen.get(n) ?? 0) + 1);
        }
        return [...seen.entries()].filter(([, cnt]) => cnt > 1).map(([n, cnt]) => `${section}.${n}(×${cnt})`);
      };
      const dups = [
        ...checkDup("boards", "title"),
        ...checkDup("schematics", "name"),
        ...checkDup("pcbs", "title")
      ];
      if (dups.length > 0) {
        throw new Error(`客户端保存后 .eprj3 清单出现重复工程树节点: ${dups.join(", ")}`);
      }
    }
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes("重复工程树节点")) {
      throw err;
    }
  }

  return { skeleton, notes };
}
