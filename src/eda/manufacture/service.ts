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
  EdaScreenshotItem,
  EdaScreenshotOptions,
  EdaScreenshotResult,
  Eprj3EngineService,
  JlcCliService
} from "../../contracts/services/eda.ts";
import { resolveSafeWritePath } from "../../core/shared/path-guard.ts";
import { autoRoutePcbGeometry } from "../design/auto-route.ts";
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
  for (let i = 0; i < 15; i++) {
    await eda.dmt_Project.waitForReady().catch(() => {});
    const arr = await fn().catch(() => []);
    if (Array.isArray(arr) && arr.length > 0) return arr;
    await new Promise((r) => setTimeout(r, 200));
  }
  return [];
}
`;

const CLIENT_NETLIST_SCRIPT = `
${WAIT_LIST_HELPER}
const pages = await waitList(() => eda.dmt_Schematic.getAllSchematicPagesInfo());
for (const p of pages) {
  const tabId = await eda.dmt_EditorControl.openDocument(p.uuid).catch(() => null);
  if (tabId && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 300));
}
if (pages.length > 0) {
  await eda.dmt_EditorControl.openDocument(pages[pages.length - 1].uuid).catch(() => null);
}
await new Promise((r) => setTimeout(r, 800));
let rawFile = null;
try {
  rawFile = await eda.sch_ManufactureData.getNetlistFile("sch", "JLCEDA");
} catch {
  rawFile = await eda.sch_ManufactureData.getNetlistFile("EasyEDA").catch(() => null);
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
  const tabId = await eda.dmt_EditorControl.openDocument(p.uuid).catch(() => null);
  if (tabId && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    await eda.dmt_EditorControl.waitForDocumentReady(tabId).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 300));
}
await eda.dmt_EditorControl.openDocument(pages[pages.length - 1].uuid).catch(() => null);
await new Promise((r) => setTimeout(r, 900));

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
if (pcbs.length > 0 && eda.pcb_Drc && typeof eda.pcb_Drc.check === "function") {
  const pcbTab = await eda.dmt_EditorControl.openDocument(pcbs[0].uuid).catch(() => null);
  if (pcbTab && typeof eda.dmt_EditorControl.waitForDocumentReady === "function") {
    await eda.dmt_EditorControl.waitForDocumentReady(pcbTab).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 1000));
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
const hasHardError = hasSchHardError || !pcbPassed || violations.some((v) => v && v.type !== "warn" && v.severity !== "warning");
return { passed: allPassed && pcbPassed && !hasHardError, schPassed: allPassed && !hasSchHardError, pcbPassed, violations, checkedPages: pages.length };
`;

const CLIENT_POUR_SCRIPT = `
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
const { net, layers, outline } = __CLI__.args;
const [x1, y1, x2, y2] = outline;
const minX = Math.min(x1, x2);
const maxY = Math.max(y1, y2);
const w = Math.abs(x2 - x1);
const h = Math.abs(y2 - y1);
const pourName = net + " pour";
const pours = [];
let anyFilled = false;
for (const layerId of layers) {
  // 嘉立创EDA PCB 坐标系 Y 轴向上，"R" 矩形原语格式为 ["R", leftX, topY, width, height, 0, 0]（从 topY 向下延伸 height）
  const poly =
    eda.pcb_MathPolygon && typeof eda.pcb_MathPolygon.createPolygon === "function"
      ? eda.pcb_MathPolygon.createPolygon(["R", minX, maxY, w, h, 0, 0])
      : ["R", minX, maxY, w, h, 0, 0];
  const created = await eda.pcb_PrimitivePour.create(net, layerId, poly, "solid", false, pourName, 5, 10, false);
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
  if (filled) anyFilled = true;
  pours.push({ layerId, id, filled });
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
return { rebuilt: anyFilled, layers, net, pours };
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
await new Promise((r) => setTimeout(r, 1500));
if (typeof eda.pcb_Document.autoRouting !== "function") {
  throw new Error("当前客户端版本未暴露 eda.pcb_Document.autoRouting API，请使用手工/增量走线或客户端界面自动布线");
}
const beforeLines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])).length;
const ret = await eda.pcb_Document.autoRouting();
await new Promise((r) => setTimeout(r, 1500));
let afterLines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])).length;
for (let i = 0; i < 10 && afterLines <= beforeLines; i += 1) {
  await new Promise((r) => setTimeout(r, 600));
  afterLines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])).length;
}
if (__CLI__.args.save !== false && typeof eda.pcb_Document.save === "function") {
  await eda.pcb_Document.save().catch(() => {});
}
return { routed: afterLines > beforeLines || ret === true, saved: __CLI__.args.save !== false, beforeLines, afterLines };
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
const tabId = await eda.dmt_EditorControl.openDocument(p.uuid);
await new Promise((r) => setTimeout(r, 1200));
let imgData = null;
try {
  const png = await eda.sch_ManufactureData.getPngFile(p.name || "sheet");
  const isZip = png && typeof png === "object" && (String(png.type || "").includes("zip") || String(png.name || "").endsWith(".zip"));
  if (png && !isZip) {
    imgData = await toBase64(png);
  }
} catch {}
if (!imgData) {
  const fallback = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tabId).catch(() => null);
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
const tabId = await eda.dmt_EditorControl.openDocument(b.uuid);
await new Promise((r) => setTimeout(r, 1200));
if (eda.pcb_Document && typeof eda.pcb_Document.zoomToBoardOutline === "function") {
  await eda.pcb_Document.zoomToBoardOutline().catch(() => {});
}
await new Promise((r) => setTimeout(r, 900));
const img = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tabId).catch(() => null);
const imgData = await toBase64(img);
return { captured: [{ kind: "pcb", title: b.name || "pcb", base64: imgData }] };
`;

const CLIENT_EXPORT_MFG_SCRIPT = `
await eda.dmt_Project.waitForReady().catch(() => {});
const { includeGerber, includeBom, includeCpl } = __CLI__.args;
const files = [];
if (includeGerber && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getGerberFile === "function") {
  await eda.pcb_ManufactureData.getGerberFile();
  files.push("gerber.zip");
}
if (includeBom && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getBomFile === "function") {
  await eda.pcb_ManufactureData.getBomFile();
  files.push("bom.csv");
}
if (includeCpl && eda.pcb_ManufactureData && typeof eda.pcb_ManufactureData.getPickAndPlaceFile === "function") {
  await eda.pcb_ManufactureData.getPickAndPlaceFile();
  files.push("cpl.csv");
}
return { files };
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
        const msg =
          typeof item["message"] === "string" && item["message"].trim() !== ""
            ? item["message"]
            : prims
              ? `${ruleStr}: ${prims.length} 个图元受影响（示例: ${prims
                  .slice(0, 3)
                  .map((p) => (isRecord(p) ? String(p["name"] ?? p["primitiveId"] ?? "") : String(p)))
                  .join(", ")}）`
              : JSON.stringify(item);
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

      await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_POUR_SCRIPT, {
          args: { net: req.net, layers: req.layers, outline }
        });
        if (!res.ok) {
          throw new Error(`铺铜创建与填充重建失败: ${res.error?.message ?? "未知错误"}`);
        }
      });

      return {
        ok: true,
        net: req.net,
        layers: req.layers,
        rebuilt: true,
        message: `已在层 [${req.layers.join(", ")}] 创建网络 '${req.net}' 铺铜并完成填充重建（请在客户端复核孤岛与散热焊盘连接）`
      };
    },

    async runClientAutoRoute(
      projectDir: string,
      options?: { readonly save?: boolean | undefined }
    ): Promise<EdaAutoRouteResult> {
      const save = options?.save !== false;
      let resValue: unknown;
      let clientAutoRouteErr: string | undefined;
      try {
        resValue = await runIsolatedHeadless(cli, projectDir, async (sess) => {
          const res = await cli.invokeSession(sess.sessionId, CLIENT_AUTOROUTE_SCRIPT, {
            args: { save },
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
      const clientRouted =
        clientAutoRouteErr === undefined &&
        (afterLines !== undefined ? afterLines > beforeLines : val["routed"] !== false);

      if (clientRouted) {
        return {
          ok: true,
          saved: save,
          warnings: [
            "客户端自动布线生成的铜线直接写入 .epcb2，不在 DesignSpec 中；后续切勿使用 overwrite=true 全量重建以免清空布线，并请运行 eda_verify_drc (checkRouted=true) 复核。"
          ],
          message: `客户端自动布线完成${afterLines !== undefined ? `（走线数 ${beforeLines} -> ${afterLines}）` : ""} (saved=${save})`
        };
      }

      // 嘉立创无头客户端云端自动布线未产出走线时，自动启用 LinEDA 内置双层正交 A* 布线器并原生写入客户端
      const geom = await eprj3.queryGeometry(projectDir);
      const pcb = geom.pcbs[0];
      if (!pcb) {
        return {
          ok: false,
          saved: false,
          warnings: ["工程中未找到 PCB 文档，无法执行本地双层正交自动布线回退"],
          message: "客户端自动布线未生成新走线，且本地回退未找到 PCB"
        };
      }
      const routed = autoRoutePcbGeometry(pcb);
      if (routed.tracks.length === 0 && routed.vias.length === 0) {
        return {
          ok: false,
          saved: false,
          warnings: [
            `客户端自动布线与内置双层路由器均未生成新走线（未布通网络: ${routed.unroutedNets.join(", ") || "无"}）`
          ],
          message: "自动布线未生成走线，请检查板框尺寸或器件间距"
        };
      }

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

      const warnings = [
        "嘉立创无头客户端内置自动布线返回 0 走线，已自动切换 LinEDA 确定性双层正交布线器并原生写入 .epcb2；后续切勿 overwrite=true 重建，请跑 eda_verify_drc (checkRouted=true) 复核。"
      ];
      if (routed.unroutedNets.length > 0) {
        warnings.push(`尚有未完全布通网络: ${routed.unroutedNets.join(", ")}，请用 eda_project_patch 增量补齐`);
      }

      return {
        ok: routed.ok && applied.totalTracks > 0,
        saved: save,
        warnings,
        message: `内置双层正交布线完成并原生写入客户端：${routed.routedNets.length}/${routed.routedNets.length + routed.unroutedNets.length} 网络连通，新增 ${applied.totalTracks} 段走线、${applied.totalVias} 颗过孔（含 ${routed.thermalViasAdded} 颗 EP 散热过孔）`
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

      // 2. 经客户端无头会话触发原生 Gerber / BOM / CPL 导出
      const cliVal = await runIsolatedHeadless(cli, projectDir, async (sess) => {
        const res = await cli.invokeSession(sess.sessionId, CLIENT_EXPORT_MFG_SCRIPT, {
          args: { includeGerber, includeBom, includeCpl, outDir: safeOutDir },
          timeoutMs: 180_000
        });
        if (!res.ok) {
          throw new Error(`客户端制造文件导出失败: ${res.error?.message ?? "未知错误"}`);
        }
        return res.value;
      });

      if (isRecord(cliVal) && Array.isArray(cliVal["files"])) {
        for (const f of cliVal["files"]) {
          if (typeof f === "string" && f.trim() !== "") {
            exportedFiles.push(join(safeOutDir, f.trim()));
          }
        }
      }

      warnings.push(
        "投产前务必在嘉立创EDA专业版客户端与 Gerber 查看器中人工核对丝印、开窗、阻焊桥、板框槽孔与 SMT 极性方向。"
      );

      return {
        ok: true,
        outDir: safeOutDir,
        exportedFiles,
        warnings
      };
    }
  };
}
