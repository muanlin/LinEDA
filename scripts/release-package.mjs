import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { compareVersion, releaseAssetName } from "../src/update/releases.ts";

const [mode, version, lincodeVersion] = process.argv.slice(2);
compareVersion(version, version);
compareVersion(lincodeVersion, lincodeVersion);
const pkg = JSON.parse(readFileSync("package.json", "utf8"));

if (mode === "prepare") {
  const dependency = `deps/lincode-${lincodeVersion}.tgz`;
  assert.ok(existsSync(dependency), `缺少 LinCode 运行时 ${dependency}`);
  pkg.version = version;
  pkg.dependencies.lincode = `file:${dependency}`;
  writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
  for (const profile of ["mock", "deepseek", "bailian-pro"]) {
    const path = `configs/eda-${profile}-tui.yaml`;
    const yaml = readFileSync(path, "utf8");
    assert.match(yaml, /^\s+productVersion: \S+$/m);
    writeFileSync(path, yaml.replace(/^(\s+productVersion: )\S+$/m, `$1${version}`));
  }
} else {
  assert.equal(mode, "manifest");
  const runtime = JSON.parse(readFileSync("node_modules/lincode/package.json", "utf8"));
  assert.equal(pkg.version, version);
  assert.equal(runtime.version, lincodeVersion);
  const minNodeMajor = Number(/^>=(\d+)\.0\.0$/.exec(pkg.engines.node)?.[1]);
  assert.ok(Number.isSafeInteger(minNodeMajor) && minNodeMajor >= 24);
  const archive = readFileSync(`release/${releaseAssetName(version)}`);
  const sha256 = createHash("sha256").update(archive).digest("hex");
  writeFileSync("release/lineda-update.json", JSON.stringify({ version, lincodeVersion, minNodeMajor, sha256 }, null, 2) + "\n");
}
