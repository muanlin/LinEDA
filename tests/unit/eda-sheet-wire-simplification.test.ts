import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { simplifySheetWires, chooseNetLabelAlign } from "../../src/eda/shared/sch-labels.ts";

describe("原理图同网导线合并", () => {
  it("合并首尾相接并去除折返重叠", () => {
    const result = simplifySheetWires([
      { sheet: "P1", net: "GATE2", points: [[0, 0], [20, 0], [10, 0]] },
      { sheet: "P1", net: "GATE2", points: [[20, 0], [40, 0]] }
    ], new Map());
    assert.equal(result.length, 1);
    assert.equal(result[0]?.net, "GATE2");
    assert.deepEqual(result[0]?.points, [[0, 0], [40, 0]]);
  });

  it("保留分叉、引脚和独立分量的网络名", () => {
    const result = simplifySheetWires([
      { sheet: "P1", net: "P_GATE", points: [[0, 0], [40, 0]] },
      { sheet: "P1", net: "P_GATE", points: [[20, 0], [20, 20]] },
      { sheet: "P1", net: "P_GATE", points: [[80, 0], [100, 0]] },
      { sheet: "P2", net: "P_GATE", points: [[0, 0], [40, 0]] }
    ], new Map([["P1", [[10, 0] as const]]]));
    assert.equal(result.length, 6);
    assert.ok(result.every((w) => w.net === "P_GATE"));
    assert.ok(result.some((w) => w.sheet === "P1" && w.points[0]?.[0] === 80));
  });

  it("网标方向避开已有位号占位", () => {
    assert.notEqual(chooseNetLabelAlign(0, 0, "N_TH1", "LEFT_BOTTOM", [
      { minX: 0, maxX: 40, minY: 0, maxY: 10 }
    ]), "LEFT_BOTTOM");
  });
});
