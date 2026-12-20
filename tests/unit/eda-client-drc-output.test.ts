import assert from "node:assert/strict";
import test from "node:test";
import type { EdaClientDrcResult } from "../../src/eda/contracts/eda.ts";
import { compactClientDrc } from "../../src/eda/plugins/manufacture.ts";

test("客户端 DRC 压缩重复网格项并保留计数和其他违规", () => {
  const result: EdaClientDrcResult = {
    ok: false,
    errorCount: 21,
    warningCount: 0,
    violations: [
      ...Array.from({ length: 20 }, (_, i) => ({
        rule: "NETOBJECTONGRID", severity: "error" as const, message: `网格 ${i}`
      })),
      { rule: "CLEARANCE", severity: "error", message: "间距" }
    ]
  };
  const compact = compactClientDrc(result);
  assert.equal(result.violations.length, 21);
  assert.equal(compact.violations.length, 4);
  assert.equal(compact.errorCount, 21);
  assert.equal(compact.violations[3]?.rule, "CLEARANCE");
  assert.ok("gridSummary" in compact);
  assert.equal(compact.gridSummary.count, 20);
});
