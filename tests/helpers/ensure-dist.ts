import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, globSync, statSync } from "node:fs";
import { join } from "node:path";

/** 集成测试加载编译后的插件，内部模块修改也必须触发重建。 */
export function ensureDistBuilt(root: string): void {
  const stale = globSync(["bin/**/*.ts", "src/**/*.ts"], { cwd: root, exclude: ["**/*.d.ts"] }).some((file) => {
    const output = join(root, "dist", file.slice(0, -3) + ".js");
    return !existsSync(output) || statSync(output).mtimeMs < statSync(join(root, file)).mtimeMs;
  });
  if (!stale) return;
  const result = spawnSync(process.execPath, [join(root, "scripts/build.mjs")], { cwd: root, stdio: "inherit" });
  assert.equal(result.status, 0, "dist 构建失败，无法运行集成测试");
}
