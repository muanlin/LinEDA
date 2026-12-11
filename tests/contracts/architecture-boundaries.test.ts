/**
 * LinEDA - 架构边界守卫测试 (Architecture Boundaries Contract)
 *
 * 应用包形态下的分层规则（框架基座由 lincode 运行时依赖提供，仓库内只保留 EDA 领域代码）：
 * 1. `src/eda/**` 的相对导入必须留在 eda/ 内；裸导入仅允许 node:* 与 lincode/*；
 * 2. `src/eda/plugins/<A>` 禁止直接导入 `src/eda/plugins/<B>`（插件隔离，仅允许经契约服务交互）；
 * 3. `src/sdk.ts` 只做再导出，不得包含实现；
 * 4. EDA 契约正典的全部 ServiceKey 必须同步导出于 sdk.ts 且引用相等；
 * 5. `src/**` 严格 0 处 `any` 类型逃逸；
 * 6. `bin/lineda.ts` 只允许依赖 lincode 宿主、EDA 包根辅助、产品版本与更新器。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import * as edaContracts from "../../src/eda/contracts/eda.ts";
import * as sdkMod from "../../src/sdk.ts";

const SRC_DIR = resolve(process.cwd(), "src");

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

function extractImports(filePath: string, content: string): { relativeTargets: string[]; bareSpecifiers: string[] } {
  const relativeTargets: string[] = [];
  const bareSpecifiers: string[] = [];
  const staticRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\bfrom\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    for (const m of content.matchAll(re)) {
      const spec = m[1];
      if (!spec) continue;
      if (spec.startsWith(".")) {
        const absTarget = resolve(dirname(filePath), spec);
        relativeTargets.push(relative(SRC_DIR, absTarget).replace(/\\/g, "/"));
      } else {
        bareSpecifiers.push(spec);
      }
    }
  }
  return { relativeTargets, bareSpecifiers };
}

test("架构边界与契约同步守卫（应用包形态）", async (t) => {
  const srcFiles = walkTsFiles(SRC_DIR);

  await t.test("1. src/eda/** 相对导入必须留在 eda/ 内，裸导入仅允许 node:* 与 lincode/*", () => {
    const violations: string[] = [];
    for (const file of srcFiles) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
      if (!rel.startsWith("eda/")) continue;
      const content = readFileSync(file, "utf-8");
      const { relativeTargets, bareSpecifiers } = extractImports(file, content);
      for (const target of relativeTargets) {
        if (!target.startsWith("eda/")) violations.push(`${rel} -> ${target}`);
      }
      for (const spec of bareSpecifiers) {
        if (!spec.startsWith("node:") && spec !== "lincode" && !spec.startsWith("lincode/")) {
          violations.push(`${rel} -> ${spec}（非 lincode 裸导入）`);
        }
      }
    }
    assert.deepEqual(violations, [], `eda 层存在越界依赖:\n${violations.join("\n")}`);
  });

  await t.test("2. src/eda/plugins/<A> 禁止直接导入 src/eda/plugins/<B>", () => {
    const violations: string[] = [];
    for (const file of srcFiles) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
      const match = /^eda\/plugins\/([^/]+)\.ts$/.exec(rel);
      if (!match) continue;
      const own = match[1];
      const content = readFileSync(file, "utf-8");
      for (const target of extractImports(file, content).relativeTargets) {
        const other = /^eda\/plugins\/([^/]+)\.ts$/.exec(target);
        if (other && other[1] !== own) violations.push(`${rel} -> ${target}`);
      }
    }
    assert.deepEqual(violations, [], `EDA 插件间存在直接耦合:\n${violations.join("\n")}`);
  });

  await t.test("3. src/sdk.ts 只做再导出，不得包含实现", () => {
    const content = readFileSync(resolve(SRC_DIR, "sdk.ts"), "utf-8");
    const stripped = content
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "")
      .trim();
    const lines = stripped.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
    const nonExport = lines.filter((line) => !/^(export|import|\}|\{|\*|type\s)/.test(line) && !line.startsWith("from "));
    // 允许 import type 辅助声明与 export type 别名；禁止函数/类/常量实现
    const impl = nonExport.filter((line) => /^(function|class|const|let|var)\s/.test(line));
    assert.deepEqual(impl, [], `sdk.ts 不应包含实现代码:\n${impl.join("\n")}`);
  });

  await t.test("4. EDA 契约正典的全部 ServiceKey 必须同步导出于 sdk.ts 且引用相等", () => {
    const keys = Object.entries(edaContracts).filter(
      ([name, value]) => name.endsWith("Key") && typeof value === "object" && value !== null && "id" in value
    );
    assert.ok(keys.length >= 7, `EDA 契约服务键数量异常: ${keys.length}`);
    for (const [name, key] of keys) {
      const exported = (sdkMod as Record<string, unknown>)[name];
      assert.equal(exported, key, `sdk.ts 遗漏或漂移了服务键: ${name}`);
    }
  });

  await t.test("5. src/** 严格 0 处 any 类型逃逸", () => {
    const violations: string[] = [];
    const anyRe = /(?::\s*any\b|<any>|as\s+any\b|\bany\[\])/g;
    for (const file of srcFiles) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
      const content = readFileSync(file, "utf-8");
      const stripped = content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      for (const m of stripped.matchAll(anyRe)) {
        violations.push(`${rel}: ${m[0]}`);
      }
    }
    assert.deepEqual(violations, [], `src 存在 any 逃逸:\n${violations.join("\n")}`);
  });

  await t.test("6. bin/lineda.ts 只允许依赖 lincode 宿主、EDA 包根辅助、产品版本与更新器", () => {
    const file = resolve(process.cwd(), "bin", "lineda.ts");
    const content = readFileSync(file, "utf-8");
    const violations: string[] = [];
    const staticRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\bfrom\s+)?["']([^"']+)["']/g;
    const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
    for (const re of [staticRe, dynamicRe]) {
      for (const m of content.matchAll(re)) {
        const spec = m[1];
        if (!spec) continue;
        const ok =
          spec.startsWith("node:") ||
          spec === "lincode" || spec.startsWith("lincode/") ||
          spec === "../src/version.ts" ||
          spec === "../src/update/installer.ts" ||
          spec === "../src/update/releases.ts" ||
          spec === "../src/eda/shared/package-root.ts" ||
          spec === "../src/eda/shared/bailian-config.ts";
        if (!ok) violations.push(spec);
      }
    }
    assert.deepEqual(violations, [], `bin/lineda.ts 存在越界依赖:\n${violations.join("\n")}`);
  });
});
