import { writeFile } from "node:fs/promises";
import type { DesignSpec } from "../../src/eda/contracts/eda.ts";
import { loadEprj3Project } from "../../src/eda/eprj3/project-loader.ts";
import { appendRecordsToDocument } from "../../src/eda/eprj3/log-codec.ts";

/** 两阶段客户端桩仅模拟位号与落点写盘，让空骨架和真实保存回执可区分。 */
export async function mockClientSave(root: string, dir: string, spec: DesignSpec, pcb: boolean) {
  const loaded = await loadEprj3Project(root, dir);
  for (const doc of pcb ? loaded.pcbs : loaded.sheets) {
    const items = "sheetName" in doc
      ? spec.sch.place.filter(p => (p.sheet ?? "P1") === doc.sheetName)
      : (spec.pcb?.place ?? []).map(p => ({ ref: p.ref, x: p.xMil, y: p.yMil }));
    const records = items.flatMap(({ ref, x, y }) => [
      { type: "COMPONENT", id: ref, body: { x, y } },
      { type: "ATTR", id: ref + "_ref", body: { parentId: ref, key: "Designator", value: ref } }
    ]);
    await writeFile(doc.absPath, appendRecordsToDocument(doc.logFile, doc.logFile.documents.indexOf(doc.mainDoc), records));
  }
}
