/**
 * LinEDA - P22 Web 前端 ESM 辅助模块纯单元测试 (formatters.js)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import {
  filterModalItems,
  formatArgsPreview,
  formatModelDisplayName,
  formatThinkingLabel,
  isToolExpandable,
  isToolGroupCollapsed,
  mergeSlashCommandLists,
  resolveToolDisplay
  // @ts-expect-error 纯浏览器 ESM JS 模块，无 .d.ts 声明文件
} from "../../src/web/public/formatters.js";

test("P22 Web 前端 ESM 纯函数单元测试 (formatters.js)", () => {
  assert.equal(formatModelDisplayName("deepseek:deepseek-flash"), "DeepSeek-V4.1-Flash-1017");
  assert.equal(formatModelDisplayName("openai:gpt-4o-mini"), "GPT 4o Mini");
  assert.equal(formatModelDisplayName(""), "LinEDA");

  assert.deepEqual(formatThinkingLabel("high"), { text: "思考: 高", isDefault: false });
  assert.deepEqual(formatThinkingLabel(undefined), { text: "默认", isDefault: true });

  const preview = formatArgsPreview(JSON.stringify({ path: "src/index.ts", text: "a".repeat(60) }));
  assert.match(preview, /path: src\/index\.ts/);
  assert.match(preview, /\.\.\./);

  const editDisplay = resolveToolDisplay({
    name: "edit_file",
    rawArguments: JSON.stringify({ path: "foo.ts", target: "oldLine", replacement: "newLine" }),
    argsPreview: "foo.ts"
  });
  assert.equal(editDisplay.headerArgs, "foo.ts");
  assert.equal(editDisplay.colorizeDiff, true);
  assert.equal(editDisplay.expandableText, "- oldLine\n+ newLine");

  assert.equal(
    isToolExpandable({ name: "edit_file", status: "ok", rawArguments: JSON.stringify({ path: "a", target: "x" }) }),
    true
  );
  assert.equal(isToolExpandable({ name: "edit_file", status: "running", rawArguments: "{}" }), false);

  const group3 = [{ callId: "c1" }, { callId: "c2" }, { callId: "c3" }];
  assert.equal(isToolGroupCollapsed(group3, new Set(), new Set()), true);
  assert.equal(isToolGroupCollapsed(group3, new Set(), new Set(["c1"])), false);

  const items = [
    { id: "h1", label: "Group", isHeader: true },
    { id: "m1", label: "DeepSeek-V4", description: "fast model" },
    { id: "m2", label: "Claude", description: "sonnet" }
  ];
  assert.equal(filterModalItems(items, "").length, 3);
  const filtered = filterModalItems(items, "fast");
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, "m1");

  const merged = mergeSlashCommandLists([{ name: "custom-cmd", description: "扩展命令" }], "/hooks") as Array<{
    name: string;
  }>;
  assert.ok(merged.some((c) => c.name === "/hooks"));
});

test("Web 前端 ESM 静态完整性守卫：零未定义标识符、零缺失导出与零失效 DOM ID", () => {
  const publicDir = resolve(process.cwd(), "src/web/public");
  const jsFiles = readdirSync(publicDir)
    .filter((f) => f.endsWith(".js"))
    .map((f) => join(publicDir, f));

  const program = ts.createProgram(jsFiles, {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"]
  });

  // 2304: Cannot find name, 2305: Module has no exported member, 2552: Did you mean, 2588: Cannot assign to const
  const fatalCodes = new Set([2304, 2305, 2552, 2588]);
  const violations: string[] = [];
  for (const d of ts.getPreEmitDiagnostics(program)) {
    if (!fatalCodes.has(d.code)) continue;
    const pos = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : null;
    const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
    violations.push(`${d.file?.fileName ?? "unknown"}:${pos ? pos.line + 1 : 0} [TS${d.code}] ${msg}`);
  }
  assert.deepEqual(violations, [], `Web 前端存在未定义标识符或缺失导入:\n${violations.join("\n")}`);

  const html = readFileSync(join(publicDir, "index.html"), "utf8");
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
  const missingIds: string[] = [];
  for (const file of jsFiles) {
    const code = readFileSync(file, "utf8");
    for (const m of code.matchAll(/\$\("([^"]+)"\)/g)) {
      if (!htmlIds.has(m[1]!)) {
        missingIds.push(`${file} -> #${m[1]}`);
      }
    }
  }
  assert.deepEqual(missingIds, [], `Web 前端引用了 index.html 中不存在的 DOM ID:\n${missingIds.join("\n")}`);
});
