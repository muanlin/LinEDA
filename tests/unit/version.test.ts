import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveLinEdaPackageRoot } from "../../src/core/shared/package-root.ts";
import { APP_VERSION } from "../../src/version.ts";

test("基础包根定位与版本号单一来源", async (t) => {
  await t.test("resolveLinEdaPackageRoot 返回包含 lineda package.json 的项目根目录", () => {
    const pkgRoot = resolveLinEdaPackageRoot(import.meta.url);
    const pkgPath = resolve(pkgRoot, "package.json");
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf-8"));

    assert.ok(
      typeof parsed === "object" &&
        parsed !== null &&
        "name" in parsed &&
        typeof parsed.name === "string"
    );
    assert.equal(parsed.name, "lineda");
  });

  await t.test("APP_VERSION 与根目录 package.json version 一致", () => {
    const pkgRoot = resolveLinEdaPackageRoot(import.meta.url);
    const pkgPath = resolve(pkgRoot, "package.json");
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf-8"));

    assert.ok(
      typeof parsed === "object" &&
        parsed !== null &&
        "version" in parsed &&
        typeof parsed.version === "string"
    );
    assert.equal(APP_VERSION, parsed.version);
  });
});
