/**
 * LinEDA - `.eprj3` 记录级无损增量 Patcher (patcher)
 *
 * 严格遵循增量编辑优先原则：
 * - 不重建清空已有板框、器件与手工走线
 * - 仅在目标 `.esch2` / `.epcb2` 文档块末尾追加单调递增 ticket 的局部更新或 `|||` 墓碑记录
 * - 默认阻止移动 `locked: true` 的 PCB 器件（除非显式传入 `allowMoveLocked: true`）
 * - 写入后立即回读重解析验证文件完整性
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveSafeWritePath } from "../../core/shared/path-guard.ts";
import type {
  Eprj3PatchOperation,
  Eprj3PatchResult
} from "../../contracts/services/eda.ts";
import { appendRecordsToDocument, parseV3LogText } from "./log-codec.ts";
import {
  buildAttrIndex,
  getAttrString,
  loadEprj3Project,
  summarizeLoadedProject,
  type LoadedPcbFile,
  type LoadedSheetFile
} from "./project-loader.ts";
import { roundCoord } from "./units.ts";
import { withProjectWrite } from "./project-write.ts";

function makeRecordId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function findPcbTarget(
  pcbs: readonly LoadedPcbFile[],
  pcbName: string | undefined
): LoadedPcbFile {
  if (pcbs.length === 0) {
    throw new Error("工程中不存在任何 PCB (.epcb2) 文档");
  }
  if (!pcbName) {
    return pcbs[0]!;
  }
  const found = pcbs.find((p) => p.pcbName === pcbName || p.relPath === pcbName);
  if (!found) {
    throw new Error(`未找到目标 PCB 文档 '${pcbName}'`);
  }
  return found;
}

function findSheetTarget(
  sheets: readonly LoadedSheetFile[],
  sheetPath: string | undefined
): LoadedSheetFile {
  if (sheets.length === 0) {
    throw new Error("工程中不存在任何原理图 (.esch2) 文档");
  }
  if (!sheetPath) {
    return sheets[0]!;
  }
  const found = sheets.find((s) => s.relPath === sheetPath || s.sheetName === sheetPath);
  if (!found) {
    throw new Error(`未找到目标原理图文档 '${sheetPath}'`);
  }
  return found;
}

function findComponentByRef(
  doc: LoadedSheetFile["mainDoc"] | LoadedPcbFile["mainDoc"],
  ref: string
): { readonly id: string; readonly locked: boolean; readonly body: Readonly<Record<string, unknown>> } {
  const attrIndex = buildAttrIndex(doc);
  for (const rec of doc.activeList) {
    if (rec.type !== "COMPONENT") continue;
    const designator = getAttrString(attrIndex, rec.id, "Designator");
    if (designator === ref) {
      return { id: rec.id, locked: rec.body["locked"] === true, body: rec.body };
    }
  }
  throw new Error(`未找到位号为 '${ref}' 的器件记录`);
}

interface PendingAppend {
  readonly type: string;
  readonly id?: string | undefined;
  readonly body: Readonly<Record<string, unknown>> | null;
}

/** 对已有 `.eprj3` 工程执行记录级无损增量 Patch，写入后立即回读验收 */
export async function applyEprj3Patch(
  workspaceRoot: string,
  projectDirInput: string,
  operations: readonly Eprj3PatchOperation[]
): Promise<Eprj3PatchResult> {
  const projectDir = await resolveSafeWritePath(workspaceRoot, projectDirInput);
  return withProjectWrite(projectDir, () => patchProjectFiles(workspaceRoot, projectDir, operations));
}

async function patchProjectFiles(
  workspaceRoot: string,
  projectDirInput: string,
  operations: readonly Eprj3PatchOperation[]
): Promise<Eprj3PatchResult> {
  if (operations.length === 0) {
    throw new Error("patchProject 至少需要 1 条有效 Patch 操作");
  }

  const project = await loadEprj3Project(workspaceRoot, projectDirInput);
  const appendsByRelPath = new Map<
    string,
    {
      readonly absPath: string;
      readonly logFile: LoadedSheetFile["logFile"];
      readonly docIndex: number;
      readonly records: PendingAppend[];
    }
  >();

  const queueAppend = (
    file: LoadedSheetFile | LoadedPcbFile,
    record: PendingAppend
  ): void => {
    let bucket = appendsByRelPath.get(file.relPath);
    if (!bucket) {
      bucket = {
        absPath: file.absPath,
        logFile: file.logFile,
        docIndex: file.mainDoc.docIndex,
        records: []
      };
      appendsByRelPath.set(file.relPath, bucket);
    }
    bucket.records.push(record);
  };

  const warnings: string[] = [];
  // 记录同批次内已被更新过的完整 body，确保同一记录被多次增量修改时仍始终写出完整对象（嘉立创客户端压缩回放为全量替换而非浅合并）
  const latestBodyByKey = new Map<string, Record<string, unknown>>();
  const getMergedBaseBody = (
    relPath: string,
    id: string,
    originalBody: Readonly<Record<string, unknown>>
  ): Record<string, unknown> => {
    const key = `${relPath}::${id}`;
    const prev = latestBodyByKey.get(key);
    return prev ? { ...prev } : { ...originalBody };
  };
  const rememberBody = (relPath: string, id: string, nextBody: Record<string, unknown>): void => {
    latestBodyByKey.set(`${relPath}::${id}`, nextBody);
  };

  for (const op of operations) {
    switch (op.op) {
      case "move_pcb_component": {
        const pcb = findPcbTarget(project.pcbs, op.pcbName);
        const comp = findComponentByRef(pcb.mainDoc, op.ref);
        if (comp.locked && !op.allowMoveLocked) {
          throw new Error(
            `器件 '${op.ref}' 已被锁定（locked: true），禁止静默移动；如确需移动请显式设置 allowMoveLocked: true`
          );
        }
        const patchBody = getMergedBaseBody(pcb.relPath, comp.id, comp.body);
        patchBody["x"] = roundCoord(op.xMil);
        patchBody["y"] = roundCoord(op.yMil);
        if (op.angle !== undefined) {
          patchBody["angle"] = roundCoord(op.angle);
        }
        rememberBody(pcb.relPath, comp.id, patchBody);
        queueAppend(pcb, { type: "COMPONENT", id: comp.id, body: patchBody });
        break;
      }

      case "move_sch_component": {
        const sheet = findSheetTarget(project.sheets, op.sheetPath);
        const comp = findComponentByRef(sheet.mainDoc, op.ref);
        const patchBody = getMergedBaseBody(sheet.relPath, comp.id, comp.body);
        patchBody["x"] = roundCoord(op.x);
        patchBody["y"] = roundCoord(op.y);
        if (op.rotation !== undefined) {
          patchBody["rotation"] = roundCoord(op.rotation);
        }
        rememberBody(sheet.relPath, comp.id, patchBody);
        queueAppend(sheet, { type: "COMPONENT", id: comp.id, body: patchBody });
        break;
      }

      case "add_pcb_track": {
        const pcb = findPcbTarget(project.pcbs, op.pcbName);
        queueAppend(pcb, {
          type: "LINE",
          id: makeRecordId("trk"),
          body: {
            partitionId: "",
            groupId: 0,
            netName: op.net,
            layerId: op.layerId,
            startX: roundCoord(op.startXMil),
            startY: roundCoord(op.startYMil),
            endX: roundCoord(op.endXMil),
            endY: roundCoord(op.endYMil),
            width: roundCoord(op.widthMil),
            locked: false,
            zIndex: -1
          }
        });
        break;
      }

      case "add_pcb_via": {
        const pcb = findPcbTarget(project.pcbs, op.pcbName);
        queueAppend(pcb, {
          type: "VIA",
          id: makeRecordId("via"),
          body: {
            partitionId: "",
            groupId: 0,
            netName: op.net,
            ruleName: "viaSize",
            centerX: roundCoord(op.xMil),
            centerY: roundCoord(op.yMil),
            holeDiameter: roundCoord(op.holeMil),
            viaDiameter: roundCoord(op.diameterMil),
            viaType: "NORMAL",
            topSolderExpansion: null,
            bottomSolderExpansion: null,
            unusedInnerLayers: [],
            locked: false,
            zIndex: -1
          }
        });
        break;
      }

      case "update_attr": {
        const target =
          project.sheets.find((s) => s.relPath === op.fileRelPath) ??
          project.pcbs.find((p) => p.relPath === op.fileRelPath);
        if (!target) {
          throw new Error(`未找到目标文件 '${op.fileRelPath}'`);
        }
        const comp = findComponentByRef(target.mainDoc, op.ref);
        const attrIndex = buildAttrIndex(target.mainDoc);
        const existingAttr = attrIndex.get(comp.id)?.get(op.key);
        if (existingAttr) {
          const mergedAttrBody = getMergedBaseBody(target.relPath, existingAttr.id, existingAttr.body);
          mergedAttrBody["value"] = op.value;
          rememberBody(target.relPath, existingAttr.id, mergedAttrBody);
          queueAppend(target, {
            type: "ATTR",
            id: existingAttr.id,
            body: mergedAttrBody
          });
        } else {
          queueAppend(target, {
            type: "ATTR",
            id: makeRecordId("attr"),
            body: {
              parentId: comp.id,
              key: op.key,
              value: op.value,
              valueVisible: op.key === "Designator" || op.key === "Name"
            }
          });
        }
        break;
      }

      case "delete_record": {
        const target =
          project.sheets.find((s) => s.relPath === op.fileRelPath) ??
          project.pcbs.find((p) => p.relPath === op.fileRelPath);
        if (!target) {
          throw new Error(`未找到目标文件 '${op.fileRelPath}'`);
        }
        const existingRecord = target.mainDoc.activeRecords.get(op.recordId);
        if (!existingRecord) {
          warnings.push(`文件 '${op.fileRelPath}' 中记录 '${op.recordId}' 不存在或已被删除，已跳过`);
          break;
        }
        // 强制使用原记录真实类型（如 LINE / VIA / COMPONENT），防止 LLM 传入小写别名 track/via 污染 .epcb2 墓碑记录
        queueAppend(target, {
          type: existingRecord.type,
          id: op.recordId,
          body: null
        });
        break;
      }
    }
  }

  const changes = [];
  for (const [relPath, bucket] of appendsByRelPath) {
    const safeOut = await resolveSafeWritePath(workspaceRoot, bucket.absPath);
    const nextText = appendRecordsToDocument(bucket.logFile, bucket.docIndex, bucket.records);
    parseV3LogText(nextText);
    changes.push({ relPath, safeOut, nextText, original: bucket.logFile.rawText, count: bucket.records.length });
  }

  if (changes.length === 0) {
    return { ok: true, projectDir: project.projectDir, modifiedFiles: [], appliedCount: 0, warnings, summary: summarizeLoadedProject(project) };
  }

  const stage = await mkdtemp(await resolveSafeWritePath(workspaceRoot, join(project.projectDir, ".lineda-patch-")));
  const staged = changes.map((change, index) => ({
    ...change,
    candidate: join(stage, `${index}.new`),
    backup: join(stage, `${index}.original`)
  }));
  const published: typeof staged = [];
  let preserveStage = false;
  try {
    for (const change of staged) {
      await writeFile(change.candidate, change.nextText, { encoding: "utf-8", flag: "wx" });
      await writeFile(change.backup, change.original, { encoding: "utf-8", flag: "wx" });
    }
    for (const change of staged) {
      if (await readFile(change.safeOut, "utf-8") !== change.original) {
        throw new Error(`Patch 冲突：'${change.relPath}' 已被其他进程修改，请重新读取工程`);
      }
      await rename(change.candidate, change.safeOut);
      published.push(change);
    }
    const reloaded = await loadEprj3Project(workspaceRoot, project.projectDir);
    return {
      ok: true,
      projectDir: reloaded.projectDir,
      modifiedFiles: changes.map((change) => change.relPath),
      appliedCount: changes.reduce((count, change) => count + change.count, 0),
      warnings,
      summary: summarizeLoadedProject(reloaded)
    };
  } catch (err: unknown) {
    const failures: unknown[] = [];
    for (const change of published.reverse()) {
      try {
        if (await readFile(change.safeOut, "utf-8") !== change.nextText) {
          throw new Error(`回滚冲突：'${change.relPath}' 在 Patch 后已被修改`);
        }
        await rename(change.backup, change.safeOut);
      } catch (rollbackError: unknown) {
        failures.push(rollbackError);
      }
    }
    if (failures.length > 0) {
      preserveStage = true;
      throw new AggregateError([err, ...failures], `Patch 回滚未完成，原文件备份保存在 '${stage}'`);
    }
    throw err;
  } finally {
    if (!preserveStage) await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}
