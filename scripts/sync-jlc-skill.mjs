#!/usr/bin/env node
/**
 * LinEDA - 一键同步嘉立创官方 easyeda-eprj3-skill 上游代码
 *
 * 用法：
 *   node scripts/sync-jlc-skill.mjs [--ref <branch-or-tag>] [--repo <git-url>]
 *
 * 将上游官方代码完整同步到 `vendor/easyeda-eprj3-skill/`（零改动保留官方脚本、模板、文档与 Recipe），
 * 并自动更新 `UPSTREAM.json` 元数据。
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const targetDir = join(repoRoot, "vendor", "easyeda-eprj3-skill");

const argv = process.argv.slice(2);
let upstreamRepo = "https://github.com/easyeda/easyeda-eprj3-skill.git";
let ref;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--repo" && argv[i + 1]) {
    upstreamRepo = argv[++i];
  } else if (argv[i] === "--ref" && argv[i + 1]) {
    ref = argv[++i];
  }
}

const stageDir = mkdtempSync(join(tmpdir(), "lineda-jlc-skill-sync-"));
try {
  const cloneArgs = ["clone", "--depth", "1"];
  if (ref) cloneArgs.push("--branch", ref);
  cloneArgs.push(upstreamRepo, stageDir);
  console.log(`[sync-jlc-skill] Cloning ${upstreamRepo}${ref ? ` (${ref})` : ""}...`);
  execFileSync("git", cloneArgs, { stdio: "inherit" });

  const commit = execFileSync("git", ["-C", stageDir, "rev-parse", "HEAD"], {
    encoding: "utf8"
  }).trim();
  const pkg = JSON.parse(readFileSync(join(stageDir, "package.json"), "utf8"));

  rmSync(join(stageDir, ".git"), { recursive: true, force: true });
  rmSync(targetDir, { recursive: true, force: true });
  cpSync(stageDir, targetDir, { recursive: true });

  const meta = {
    name: pkg.name || "easyeda-eprj3-skill",
    upstreamRepo,
    version: pkg.version || "unknown",
    commit,
    license: pkg.license || "MIT",
    syncedAt: new Date().toISOString().slice(0, 10),
    note: "本目录完整保留上游 easyeda-eprj3-skill 原始代码与模板，零改动移植；请通过 `npm run skill:sync` 跟随上游更新，所有 LinCode 适配逻辑均位于 src/eda/skill/jlc-skill-adapter.ts 与 src/eda/plugins/jlc-skill.ts。"
  };
  writeFileSync(join(targetDir, "UPSTREAM.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  console.log(`[sync-jlc-skill] Synced ${meta.name}@${meta.version} (${commit.slice(0, 10)}) -> ${targetDir}`);
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}
