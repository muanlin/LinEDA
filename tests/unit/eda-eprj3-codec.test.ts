import test from "node:test";
import assert from "node:assert/strict";
import {
  appendRecordsToDocument,
  parseV3LogText,
  serializeV3LogRecord
} from "../../src/eda/eprj3/log-codec.ts";
import {
  asPcbMil,
  asSheetUnit,
  footprintPadToPcb,
  milToMm,
  milToSheetUnit,
  mmToMil,
  pcbPoint,
  sheetPoint,
  sheetUnitToMil,
  symbolPinToSheet
} from "../../src/eda/eprj3/units.ts";

test("Phase 2: V3 日志编解码与无损回放", async (t) => {
  await t.test("正确解析多文档切片、局部字段更新与 ||| 墓碑删除", () => {
    const sample = [
      '{"type":"DOCHEAD","ticket":1}||{"docType":"SCH_PAGE","uuid":"page-1"}|',
      '{"type":"META","ticket":2,"id":"META"}||{"title":"P1"}|',
      '{"type":"COMPONENT","ticket":3,"id":"c1"}||{"x":100,"y":200,"rotation":0,"locked":false}|',
      '{"type":"COMPONENT","ticket":4,"id":"c1"}||{"x":150}|',
      '{"type":"WIRE","ticket":5,"id":"w1"}||{"line":[[0,0,10,0]]}|',
      '{"type":"WIRE","ticket":6,"id":"w1"}|||',
      '{"type":"DOCHEAD","ticket":1}||{"docType":"SYMBOL","uuid":"sym-1"}|',
      '{"type":"PIN","ticket":2,"id":"p1"}||{"x":-20,"y":0}|'
    ].join("\n");

    const parsed = parseV3LogText(sample);
    assert.equal(parsed.documents.length, 2);
    assert.equal(parsed.maxTicket, 6);

    const page = parsed.documents[0]!;
    assert.equal(page.docType, "SCH_PAGE");
    assert.equal(page.uuid, "page-1");

    // 局部更新合并：x 变为 150，原 y=200 与 rotation=0 完整保留
    const c1 = page.activeRecords.get("c1");
    assert.ok(c1);
    assert.equal(c1.body["x"], 150);
    assert.equal(c1.body["y"], 200);
    assert.equal(c1.body["rotation"], 0);
    assert.equal(c1.ticket, 4);

    // 墓碑删除：w1 不再存在于有效记录中
    assert.equal(page.activeRecords.has("w1"), false);

    // 嵌入式 SYMBOL 子文档独立切片
    const sym = parsed.documents[1]!;
    assert.equal(sym.docType, "SYMBOL");
    assert.equal(sym.uuid, "sym-1");
    assert.ok(sym.activeRecords.has("p1"));
  });

  await t.test("appendRecordsToDocument 保留原文档全部未改行字节且递增分配 ticket", () => {
    const original = [
      '{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","uuid":"pcb-1"}|',
      '{"type":"COMPONENT","ticket":10,"id":"u1"}||{"x":500,"y":500,"angle":0,"locked":false}|',
      '{"type":"DOCHEAD","ticket":1}||{"docType":"FOOTPRINT","uuid":"fp-1"}|',
      '{"type":"PAD","ticket":2,"id":"pad1"}||{"num":"1","centerX":0,"centerY":0}|'
    ].join("\n");

    const logFile = parseV3LogText(original);
    const updatedText = appendRecordsToDocument(logFile, 0, [
      { type: "COMPONENT", id: "u1", body: { x: 600, y: 550 } },
      { type: "LINE", id: "trk1", body: { netName: "3V3", layerId: 1, width: 12 } }
    ]);

    const reparsed = parseV3LogText(updatedText);
    assert.equal(reparsed.documents.length, 2);
    // 原始第 2 行与嵌入式 FOOTPRINT 完整保留
    assert.equal(
      reparsed.rawLines[1],
      '{"type":"COMPONENT","ticket":10,"id":"u1"}||{"x":500,"y":500,"angle":0,"locked":false}|'
    );
    assert.equal(
      reparsed.rawLines[reparsed.rawLines.length - 1],
      '{"type":"PAD","ticket":2,"id":"pad1"}||{"num":"1","centerX":0,"centerY":0}|'
    );
    // 回放后 u1 位置已更新且新走线存在
    const pcbDoc = reparsed.documents[0]!;
    assert.equal(pcbDoc.activeRecords.get("u1")?.body["x"], 600);
    assert.equal(pcbDoc.activeRecords.get("u1")?.body["y"], 550);
    assert.equal(pcbDoc.activeRecords.get("u1")?.ticket, 11);
    assert.equal(pcbDoc.activeRecords.get("trk1")?.ticket, 12);

    // 序列化墓碑行格式校验
    assert.equal(
      serializeV3LogRecord({ type: "LINE", ticket: 13, id: "trk1" }, null),
      '{"type":"LINE","ticket":13,"id":"trk1"}|||'
    );
  });
});

test("Phase 2: 双尺度强类型坐标换算与 2D 逆时针旋转变换", () => {
  // 1 sheet unit = 10 mil; 25.4 mm = 1000 mil
  assert.equal(sheetUnitToMil(asSheetUnit(25)), asPcbMil(250));
  assert.equal(milToSheetUnit(asPcbMil(250)), asSheetUnit(25));
  assert.equal(mmToMil(25.4), asPcbMil(1000));
  assert.equal(milToMm(asPcbMil(1000)), 25.4);

  // 原理图引脚旋转（90° CCW: (20, 0) -> (0, 20)）
  const p90 = symbolPinToSheet(sheetPoint(100, 200), sheetPoint(20, 0), 90, false);
  assert.deepEqual(p90, sheetPoint(100, 220));

  // 原理图水平镜像 + 90° CCW: (20, 0) -> (-20, 0) -> (0, -20)
  const pMir90 = symbolPinToSheet(sheetPoint(100, 200), sheetPoint(20, 0), 90, true);
  assert.deepEqual(pMir90, sheetPoint(100, 180));

  // PCB 顶层焊盘 90° CCW 旋转: (30, 0) -> (0, 30)
  const padTop = footprintPadToPcb(pcbPoint(500, 400), pcbPoint(30, 0), 90, 1);
  assert.deepEqual(padTop, pcbPoint(500, 430));

  // PCB 底层焊盘近似 X 镜像 + 0°: (30, 10) -> (-30, 10)
  const padBot = footprintPadToPcb(pcbPoint(500, 400), pcbPoint(30, 10), 0, 2);
  assert.deepEqual(padBot, pcbPoint(470, 410));
});
