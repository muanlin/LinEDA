import { readZipBuffer } from "lincode/documents";
import type { Eprj3SheetGeometry } from "../contracts/eda.ts";
import { hasVisiblePngContent } from "./png-check.ts";

type Sheet = Pick<Eprj3SheetGeometry, "schematicName" | "sheetName">;
type Page = Sheet & { index: number; uuid: string };
type Method = "png" | "zip" | "viewport" | "region";
type Frame = { bytes: Buffer; uuid: string; method: Method };

// 客户端返回的图页顺序不一定和磁盘一致。同名页只能由所属原理图区分。
function matchPages(sheets: readonly Sheet[], listing: unknown[]) {
  const pages: Page[] = [];
  for (const raw of listing) {
    if (!raw || typeof raw !== "object" || !("uuid" in raw) || typeof raw.uuid !== "string" || !raw.uuid ||
        !("name" in raw) || typeof raw.name !== "string") continue;
    const parent = "schematicName" in raw ? raw.schematicName : undefined;
    const matches = sheets.flatMap((s, i) => s.sheetName === raw.name && (!parent || parent === s.schematicName) ? [i] : []);
    if (matches.length !== 1) continue;
    const index = matches[0]!;
    pages.push({ ...sheets[index]!, index, uuid: raw.uuid });
  }
  return pages.filter(p => pages.filter(q => q.index === p.index || q.uuid === p.uuid).length === 1);
}

// 只用压缩包内的文件名辨认页面，绝不将其用作落盘路径或按条目序号猜页。
function archivePages(bytes: Buffer, pages: Page[]) {
  const files = readZipBuffer(bytes, { maxTotalUncompressedBytes: 48 * 1024 * 1024 });
  const result = new Map<number, Buffer[]>();
  for (const [path, data] of files) {
    const name = path.split(/[\\/]/).at(-1)!;
    if (!/\.png$/i.test(name)) continue;
    const stem = name.slice(0, -4);
    const exported = /^SCH_(.+?)_(\d+)-(.+)_\d{4}-\d{2}-\d{2}$/.exec(stem);
    const matches = pages.filter(p => exported
      ? p.schematicName === exported[1] && p.sheetName === exported[3]
      : p.sheetName === stem || p.uuid === stem);
    if (matches.length !== 1) continue;
    const index = matches[0]!.index;
    const candidates = result.get(index) ?? [];
    candidates.push(data);
    result.set(index, candidates);
  }
  return result;
}

export async function captureSchematicPages(
  sheets: readonly Sheet[], listing: unknown[], region: boolean,
  fetch: (uuid: string, viewport: boolean) => Promise<Buffer>
) {
  const pages = matchPages(sheets, listing);
  const frames = new Map<number, Frame>();
  const errors = new Map<number, string>();
  const archives = new Set<string>();
  const accept = (p: Page, bytes: Buffer, method: Method) => {
    if (!hasVisiblePngContent(bytes)) throw new Error(method + " 空白或无效 PNG（" + bytes.length + " 字节）");
    frames.set(p.index, { bytes, uuid: p.uuid, method });
    errors.delete(p.index);
  };
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
  for (const page of pages) {
    if (frames.has(page.index)) continue;
    if (!archives.has(page.schematicName)) {
      try {
        const bytes = await fetch(page.uuid, false);
        if (!region && bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) {
          archives.add(page.schematicName);
          const group = pages.filter(p => p.schematicName === page.schematicName);
          const entries = archivePages(bytes, group);
          for (const p of group) {
            if (frames.has(p.index)) continue;
            const candidates = entries.get(p.index);
            if (candidates?.length !== 1) {
              errors.set(p.index, "ZIP 中缺页或页名不唯一");
              continue;
            }
            try { accept(p, candidates[0]!, "zip"); }
            catch (err) { errors.set(p.index, message(err)); }
          }
        } else accept(page, bytes, region ? "region" : "png");
      } catch (err) { errors.set(page.index, message(err)); }
    }
    if (frames.has(page.index)) continue;
    try { accept(page, await fetch(page.uuid, true), "viewport"); }
    catch (err) { errors.set(page.index, (errors.get(page.index) ?? "原生导出缺页") + "；视口补拍失败：" + message(err)); }
  }
  return { frames, errors };
}
