/**
 * LinEDA - 架构边界守卫测试 (Architecture Boundaries Contract)
 *
 * 以自动化契约测试强制守护核心分层规则，防止迭代过程中出现逆向依赖、跨插件耦合与契约漂移：
 * 1. `src/contracts/**` 禁止导入自身目录外的任何内部实现；
 * 2. `src/core/**` 禁止导入任何业务或插件模块；
 * 3. `src/runtime/**` 禁止反向依赖 `src/plugins/**`；
 * 4. `src/plugins/<A>` 禁止直接导入 `src/plugins/<B>`（仅允许同插件目录内拆分）；
 * 5. `src/**` 严格 0 处 `any` 类型逃逸；
 * 6. `src/contracts/services.ts` 导出的全部 ServiceKey 必须同步导出于 `src/sdk.ts` 并映射至 `DSH_SERVICE_MAP`。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import * as servicesMod from "../../src/contracts/services.ts";
import * as sdkMod from "../../src/sdk.ts";
import { resolveDshServiceKey } from "../../src/runtime/dsh-compat.ts";
import { CONTRACT_SUMMARY } from "../../src/plugins/plugin-builder-templates.ts";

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

function extractRelativeImports(filePath: string, content: string): string[] {
  const targets: string[] = [];
  const staticRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\bfrom\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    for (const m of content.matchAll(re)) {
      const spec = m[1];
      if (!spec || !spec.startsWith(".")) continue;
      const absTarget = resolve(dirname(filePath), spec);
      targets.push(relative(SRC_DIR, absTarget).replace(/\\/g, "/"));
    }
  }
  return targets;
}

test("架构边界与契约同步守卫", async (t) => {
  const srcFiles = walkTsFiles(SRC_DIR);

  await t.test("1. src/contracts/** 严禁依赖契约层外部模块", () => {
    const violations: string[] = [];
    for (const file of srcFiles) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
      if (!rel.startsWith("contracts/")) continue;
      const content = readFileSync(file, "utf-8");
      for (const target of extractRelativeImports(file, content)) {
        if (!target.startsWith("contracts/")) {
          violations.push(`${rel} -> ${target}`);
        }
      }
    }
    assert.deepEqual(violations, [], `contracts 层存在越界依赖:\n${violations.join("\n")}`);
  });

  await t.test("2. src/core/** 严禁依赖 core 目录外的任何业务实现", () => {
    const violations: string[] = [];
    for (const file of srcFiles) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
      if (!rel.startsWith("core/")) continue;
      const content = readFileSync(file, "utf-8");
      for (const target of extractRelativeImports(file, content)) {
        if (!target.startsWith("core/")) {
          violations.push(`${rel} -> ${target}`);
        }
      }
    }
    assert.deepEqual(violations, [], `core 层存在越界依赖:\n${violations.join("\n")}`);
  });

  await t.test("3. src/runtime/** 仅允许依赖 runtime/contracts/core，严禁跨层依赖 plugins/config/tools", () => {
    const violations: string[] = [];
    for (const file of srcFiles) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
      if (!rel.startsWith("runtime/")) continue;
      const content = readFileSync(file, "utf-8");
      for (const target of extractRelativeImports(file, content)) {
        if (
          !target.startsWith("runtime/") &&
          !target.startsWith("contracts/") &&
          !target.startsWith("core/")
        ) {
          violations.push(`${rel} -> ${target}`);
        }
      }
    }
    assert.deepEqual(violations, [], `runtime 层存在非法跨层依赖:\n${violations.join("\n")}`);
  });

  await t.test("3b. src/eda/** 仅允许依赖 eda/contracts/core，严禁反向依赖 plugins/runtime", () => {
    const violations: string[] = [];
    for (const file of srcFiles) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
      if (!rel.startsWith("eda/")) continue;
      const content = readFileSync(file, "utf-8");
      for (const target of extractRelativeImports(file, content)) {
        if (
          !target.startsWith("eda/") &&
          !target.startsWith("contracts/") &&
          !target.startsWith("core/")
        ) {
          violations.push(`${rel} -> ${target}`);
        }
      }
    }
    assert.deepEqual(violations, [], `eda 领域层存在非法跨层依赖:\n${violations.join("\n")}`);
  });

  await t.test("4. src/plugins/<A> 严禁跨插件直接导入 src/plugins/<B>", () => {
    // 唯一历史豁免：plugin-builder.ts 导入同归属模板文件 plugin-builder-templates.ts
    const allowedInternalHelperPairs = new Set([
      "plugins/plugin-builder.ts -> plugins/plugin-builder-templates.ts"
    ]);
    const violations: string[] = [];
    for (const file of srcFiles) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
      if (!rel.startsWith("plugins/")) continue;
      const fromPlugin = rel.split("/")[1]!.replace(/\.ts$/, "");
      const content = readFileSync(file, "utf-8");
      for (const target of extractRelativeImports(file, content)) {
        if (!target.startsWith("plugins/")) continue;
        const toPlugin = target.split("/")[1]!.replace(/\.ts$/, "");
        if (fromPlugin !== toPlugin) {
          const edge = `${rel} -> ${target}`;
          if (!allowedInternalHelperPairs.has(edge)) {
            violations.push(edge);
          }
        }
      }
    }
    assert.deepEqual(violations, [], `检测到非法跨插件直接导入:\n${violations.join("\n")}`);
  });

  await t.test("5. src/** 保持严格零 any 纪律", () => {
    const anyViolations: string[] = [];
    for (const file of srcFiles) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
      const content = readFileSync(file, "utf-8");
      const matches = content.match(/:\s*any\b|\bas\s+any\b|<any>/g);
      if (matches && matches.length > 0) {
        anyViolations.push(`${rel} (${matches.length} 处)`);
      }
    }
    assert.deepEqual(anyViolations, [], `检测到 any 类型逃逸:\n${anyViolations.join("\n")}`);
  });

  await t.test("6. 全部 ServiceKey 必须同步导出于 sdk.ts、CONTRACT_SUMMARY 与 DSH_SERVICE_MAP", () => {
    const serviceEntries = Object.entries(servicesMod).filter(
      ([name, val]) =>
        name.endsWith("Key") &&
        typeof val === "object" &&
        val !== null &&
        typeof (val as { id?: unknown }).id === "string"
    );

    const uniqueIds = new Set<string>();
    for (const [keyName, keyObj] of serviceEntries) {
      const id = (keyObj as { id: string }).id;
      uniqueIds.add(id);

      assert.equal(
        (sdkMod as Record<string, unknown>)[keyName],
        keyObj,
        `src/sdk.ts 缺少 ServiceKey 导出: ${keyName}`
      );
      assert.equal(
        resolveDshServiceKey(id).id,
        id,
        `DSH_SERVICE_MAP 缺少标准服务 ID 映射: ${id}`
      );
    }

    const summaryIds = new Set(CONTRACT_SUMMARY.serviceKeys.map((item) => item.id));
    for (const id of uniqueIds) {
      assert.ok(summaryIds.has(id), `CONTRACT_SUMMARY.serviceKeys 遗漏了服务 ID: ${id}`);
    }
  });

  await t.test("7. 遗留原型文件已清理且非组合根模块（如 eval/）严禁直连 src/plugins/**", () => {
    assert.equal(existsSync(resolve(SRC_DIR, "loop/agent-loop.ts")), false);
    assert.equal(existsSync(resolve(SRC_DIR, "cli/chat.ts")), false);

    const violations: string[] = [];
    for (const file of srcFiles) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
      if (rel === "catalog.ts" || rel === "bootstrap.ts" || rel.startsWith("plugins/")) continue;
      const content = readFileSync(file, "utf-8");
      for (const target of extractRelativeImports(file, content)) {
        if (target.startsWith("plugins/")) {
          violations.push(`${rel} -> ${target}`);
        }
      }
    }
    assert.deepEqual(violations, [], `非组合根模块存在直连插件:\n${violations.join("\n")}`);
  });
});
