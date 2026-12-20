/**
 * LinEDA - 原理图原地无损排版精修引擎 (sch-polish)
 *
 * 平移可见元件文字，调整网络名的显示对齐方式，不移动导线、网络锚点或 PCB。
 */

import { writeFile } from "node:fs/promises";
import { chooseNetLabelAlign, estimateLabelBox, groupLabelObstacles } from "../shared/sch-labels.ts";
import type { BoundingBox2D } from "../contracts/eda.ts";
import { appendRecordsToDocument } from "../eprj3/log-codec.ts";
import { buildAttrIndex, getAttrString, loadEprj3Project } from "../eprj3/project-loader.ts";
import { extractProjectGeometry } from "../eprj3/geometry.ts";
import { resolveNonOverlappingSchAttrs, type SchAttrItemForAvoidance } from "./project-builder.ts";

export interface SchPolishChange {
  readonly sheet: string;
  readonly ref: string;
  readonly key: "Designator" | "Name" | "NET";
  readonly align?: string;
  readonly from: { readonly x: number; readonly y: number };
  readonly to: { readonly x: number; readonly y: number };
}

export interface SchPolishResult {
  readonly ok: boolean;
  readonly projectDir: string;
  readonly sheetsUpdated: number;
  readonly attrsMoved: number;
  readonly changes: readonly SchPolishChange[];
  readonly message: string;
}

export async function polishSchematicLabelsInPlace(
  workspaceRoot: string,
  projectDir: string,
  options?: { readonly refs?: readonly string[] | undefined }
): Promise<SchPolishResult> {
  const loaded = await loadEprj3Project(workspaceRoot, projectDir);
  const geometry = extractProjectGeometry(loaded);
  const refFilter = options?.refs?.length ? new Set(options.refs.map((r) => r.trim()).filter(Boolean)) : undefined;

  const rawItems: SchAttrItemForAvoidance[] = [];
  const pendingBySheet = new Map<
    number,
    Array<{ readonly type: string; readonly id: string; readonly body: Readonly<Record<string, unknown>> }>
  >();
  const changes: SchPolishChange[] = [];
  const obstaclesByPage = new Map<string, BoundingBox2D[]>();
  const attrRecordMap = new Map<
    string,
    { readonly sheetIndex: number; readonly id: string; readonly body: Readonly<Record<string, unknown>>; readonly x: number; readonly y: number }
  >();

  for (let si = 0; si < loaded.sheets.length; si += 1) {
    const sheet = loaded.sheets[si]!;
    const sheetGeom = geometry.sheets[si];
    if (!sheetGeom) continue;
    const pageName = sheet.sheetName;
    const obsList: BoundingBox2D[] = [];
    const attrIndex = buildAttrIndex(sheet.mainDoc);

    // 1) 元件本体包围盒纳入障碍
    for (const comp of sheetGeom.components) {
      if (comp.kind === "frame") continue;
      if (comp.kind === "component") {
        obsList.push(comp.bbox);
      } else {
        // 电源/端口旗标：GND 符号向下延伸约 28 单位，Power 旗标向上延伸约 28 单位
        const isGroundFlag = /^(?:GND|AGND|DGND|PGND|VSS)$/i.test((comp.value || comp.designator).trim());
        obsList.push({
          minX: comp.origin.x - 16,
          minY: comp.origin.y - (isGroundFlag ? 28 : 10),
          maxX: comp.origin.x + 16,
          maxY: comp.origin.y + (isGroundFlag ? 10 : 28)
        });
      }
    }

    for (const rec of sheet.mainDoc.activeList) {
      const { dotX1, dotX2, dotY1, dotY2, x, y, value, align, rotation } = rec.body;
      if (rec.type === "RECT" && !rotation && typeof dotX1 === "number" && typeof dotX2 === "number" &&
          typeof dotY1 === "number" && typeof dotY2 === "number") {
        obsList.push(...groupLabelObstacles({
          x: Math.min(dotX1, dotX2), y: Math.min(dotY1, dotY2), title: "",
          width: Math.abs(dotX2 - dotX1), height: Math.abs(dotY2 - dotY1)
        }));
      }
      if (rec.type === "TEXT" && typeof value === "string" && typeof x === "number" && typeof y === "number") {
        obsList.push(estimateLabelBox(x, y, value, typeof align === "string" ? align : "LEFT_BOTTOM",
          typeof rotation === "number" ? rotation : 0));
      }
    }
    // 网络名锚点接触导线，只有器件文字需要额外的导线安全边距。
    const labelObstacles = [...obsList];
    for (const wire of sheetGeom.wires) {
      for (const seg of wire.segments) {
        labelObstacles.push({
          minX: Math.min(seg.start.x, seg.end.x), minY: Math.min(seg.start.y, seg.end.y),
          maxX: Math.max(seg.start.x, seg.end.x), maxY: Math.max(seg.start.y, seg.end.y)
        });
        obsList.push({
          minX: Math.min(seg.start.x, seg.end.x) - 5,
          minY: Math.min(seg.start.y, seg.end.y) - 5,
          maxX: Math.max(seg.start.x, seg.end.x) + 5,
          maxY: Math.max(seg.start.y, seg.end.y) + 5
        });
      }
    }

    // 3) 可见导线网络标签纳入障碍
    for (const rec of sheet.mainDoc.activeList) {
      if (rec.type !== "WIRE") continue;
      const netAttr = attrIndex.get(rec.id)?.get("NET") ?? attrIndex.get(rec.id)?.get("Net");
      if (!netAttr || netAttr.body["valueVisible"] !== true) continue;
      const val = typeof netAttr.body["value"] === "string" ? netAttr.body["value"].trim() : "";
      const ax = typeof netAttr.body["x"] === "number" ? netAttr.body["x"] : undefined;
      const ay = typeof netAttr.body["y"] === "number" ? netAttr.body["y"] : undefined;
      if (!val || ax === undefined || ay === undefined) continue;
      const align = typeof netAttr.body["align"] === "string" ? netAttr.body["align"].toUpperCase() : "CENTER_MIDDLE";
      const rot = typeof netAttr.body["rotation"] === "number" ? ((Math.round(netAttr.body["rotation"]) % 360) + 360) % 360 : 0;
      const next = refFilter || rot || netAttr.body["locked"] === true ? align
        : chooseNetLabelAlign(ax, ay, val, align, labelObstacles);
      if (next !== align) {
        const list = pendingBySheet.get(si) ?? [];
        list.push({ type: "ATTR", id: netAttr.id, body: { ...netAttr.body, align: next } });
        pendingBySheet.set(si, list);
        changes.push({ sheet: pageName, ref: `WIRE:${rec.id}`, key: "NET", align: next,
          from: { x: ax, y: ay }, to: { x: ax, y: ay } });
      }
      const box = estimateLabelBox(ax, ay, val, next, rot);
      labelObstacles.push(box);
      obsList.push(box);
    }

    obstaclesByPage.set(pageName, obsList);

    // 4) 收集全部常规元件的可见 Designator / Name 属性
    const regularIds = new Set(sheetGeom.components.filter((c) => c.kind === "component").map((c) => c.recordId));
    for (const rec of sheet.mainDoc.activeList) {
      if (rec.type !== "COMPONENT" || !regularIds.has(rec.id)) continue;
      const ref = getAttrString(attrIndex, rec.id, "Designator");
      if (!ref) continue;
      const childAttrs = attrIndex.get(rec.id);
      for (const key of ["Designator", "Name"] as const) {
        const attr = childAttrs?.get(key);
        if (!attr || attr.body["valueVisible"] === false) continue;
        const val = typeof attr.body["value"] === "string" ? attr.body["value"].trim() : "";
        const ax = typeof attr.body["x"] === "number" ? attr.body["x"] : undefined;
        const ay = typeof attr.body["y"] === "number" ? attr.body["y"] : undefined;
        if (!val || ax === undefined || ay === undefined) continue;
        const align = typeof attr.body["align"] === "string" ? attr.body["align"] : "CENTER_MIDDLE";
        const rotation = typeof attr.body["rotation"] === "number" ? attr.body["rotation"] : 0;
        if (attr.body["locked"] === true || (refFilter && !refFilter.has(ref))) {
          obsList.push(estimateLabelBox(ax, ay, val, align, rotation));
          continue;
        }
        rawItems.push({ pageName, designator: ref, key, value: val, x: ax, y: ay, align, rotation });
        attrRecordMap.set(`${pageName}::${ref}::${key}`, {
          sheetIndex: si,
          id: attr.id,
          body: attr.body,
          x: ax,
          y: ay
        });
      }
    }
  }

  const resolved = resolveNonOverlappingSchAttrs(rawItems, obstaclesByPage);

  for (const item of resolved) {
    const orig = attrRecordMap.get(`${item.pageName}::${item.designator}::${item.key}`);
    if (!orig) continue;
    if (Math.hypot(item.x - orig.x, item.y - orig.y) < 0.5) continue;
    const list = pendingBySheet.get(orig.sheetIndex) ?? [];
    list.push({
      type: "ATTR",
      id: orig.id,
      body: { ...orig.body, x: item.x, y: item.y }
    });
    pendingBySheet.set(orig.sheetIndex, list);
    changes.push({
      sheet: item.pageName,
      ref: item.designator,
      key: item.key,
      from: { x: orig.x, y: orig.y },
      to: { x: item.x, y: item.y }
    });
  }

  let sheetsUpdated = 0;
  for (const [sheetIndex, records] of pendingBySheet) {
    const sheet = loaded.sheets[sheetIndex]!;
    const updatedText = appendRecordsToDocument(sheet.logFile, sheet.mainDoc.docIndex, records);
    await writeFile(sheet.absPath, updatedText, "utf8");
    sheetsUpdated += 1;
  }

  return {
    ok: true,
    projectDir: loaded.projectDir,
    sheetsUpdated,
    attrsMoved: changes.length,
    changes,
    message:
      changes.length > 0
        ? `已在原理图原地无损微调 ${changes.length} 处文字属性（影响 ${sheetsUpdated} 页），未触碰 PCB 走线与铺铜。`
        : "未找到可自动调整的文字位置，请以 L007 和客户端截图复核为准。"
  };
}
