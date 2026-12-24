import assert from "node:assert/strict";
import { test } from "node:test";
import { hasVisiblePngContent } from "../../src/eda/manufacture/png-check.ts";
import { captureSchematicPages } from "../../src/eda/manufacture/schematic-capture.ts";

const VISIBLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGElEQVR4nGNgwAH+4wC41I9qGNUwDDQAAOpJfpCp6deeAAAAAElFTkSuQmCC",
  "base64"
);
const BLANK_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries: ReadonlyArray<readonly [string, Buffer]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const cdSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

test("截图拒绝空白、透明及损坏 PNG，接受可见图形", () => {
  assert.equal(hasVisiblePngContent(VISIBLE_PNG), true);
  assert.equal(hasVisiblePngContent(BLANK_PNG), false);
  assert.equal(hasVisiblePngContent(VISIBLE_PNG.subarray(0, 40)), false);
  assert.equal(hasVisiblePngContent(Buffer.from("invalid")), false);
});

test("多页原理图 ZIP 导出按所属原理图与页名解包，仅导出一次且支持缺页视口补拍", async () => {
  const sheets = [
    { schematicName: "Schematic1", sheetName: "P1" },
    { schematicName: "Schematic1", sheetName: "P2" },
    { schematicName: "Schematic1", sheetName: "P3" }
  ];
  const listing = [
    { name: "P2", uuid: "u2", schematicName: "Schematic1" },
    { name: "P1", uuid: "u1", schematicName: "Schematic1" },
    { name: "P3", uuid: "u3", schematicName: "Schematic1" }
  ];
  const zip = buildStoredZip([
    ["SCH_Schematic1_1-P1_2026-12-23.png", VISIBLE_PNG],
    ["SCH_Schematic1_2-P2_2026-12-23.png", VISIBLE_PNG]
    // P3 intentionally missing from ZIP -> should fall back to viewport
  ]);
  const calls: Array<{ uuid: string; viewport: boolean }> = [];
  const res = await captureSchematicPages(sheets, listing, false, async (uuid, viewport) => {
    calls.push({ uuid, viewport });
    return viewport ? VISIBLE_PNG : zip;
  });
  assert.equal(res.frames.size, 3);
  assert.equal(res.errors.size, 0);
  assert.equal(res.frames.get(0)?.method, "zip");
  assert.equal(res.frames.get(1)?.method, "zip");
  assert.equal(res.frames.get(2)?.method, "viewport");
  assert.deepEqual(calls, [
    { uuid: "u2", viewport: false },
    { uuid: "u3", viewport: true }
  ]);
});

test("多原理图同名页按 schematicName 唯一区分，局部区域失败自动回退视口", async () => {
  const sheets = [
    { schematicName: "Power", sheetName: "P1" },
    { schematicName: "Logic", sheetName: "P1" }
  ];
  const listing = [
    { name: "P1", uuid: "u-pow", schematicName: "Power" },
    { name: "P1", uuid: "u-log", schematicName: "Logic" }
  ];
  const res = await captureSchematicPages(sheets, listing, true, async (uuid, viewport) => {
    if (!viewport && uuid === "u-log") throw new Error("renderRegion 不可用");
    return VISIBLE_PNG;
  });
  assert.equal(res.frames.size, 2);
  assert.equal(res.frames.get(0)?.method, "region");
  assert.equal(res.frames.get(0)?.uuid, "u-pow");
  assert.equal(res.frames.get(1)?.method, "viewport");
  assert.equal(res.frames.get(1)?.uuid, "u-log");
});
