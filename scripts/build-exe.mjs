/**
 * LinEDA - 单文件 Windows / 跨平台可执行程序构建脚本 (Node.js 24 Native SEA)
 *
 * 流程：
 * 1. 同步 configs/*.yaml 预设；
 * 2. 使用 esbuild 将 bin/lineda-sea.ts（含 LinCode 宿主 + 全部 EDA 插件）打包为单文件 CJS；
 * 3. 收集 package.json、lincode/package.json、configs/* 与 LinCode Web UI 静态资源（含 LinEDA favicon）作为 SEA 内嵌资产；
 * 4. 调用 `node --experimental-sea-config` 生成 SEA Blob；
 * 5. 复制当前 node.exe 并通过 postject 注入 Blob，产出 `dist/lineda-win-x64.exe`（及 `dist/lineda.exe`）；
 * 6. 执行 `--version` 冒烟验证。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const seaWorkDir = resolve(rootDir, "dist-sea");
const distDir = resolve(rootDir, "dist");

function runStep(cmd, args, label) {
  const res = spawnSync(cmd, args, { cwd: rootDir, stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`${label} 失败 (exit code ${res.status ?? "unknown"})`);
  }
}

function collectAssets() {
  const lincodeRoot = resolve(rootDir, "node_modules", "lincode");
  const assets = {
    "package.json": resolve(rootDir, "package.json")
  };

  const lincodePkg = resolve(lincodeRoot, "package.json");
  if (existsSync(lincodePkg)) {
    assets["lincode-package.json"] = lincodePkg;
  }

  const lincodeManifest = resolve(lincodeRoot, "lincode-manifest.json");
  if (existsSync(lincodeManifest)) {
    assets["lincode-manifest.json"] = lincodeManifest;
  }

  const configsDir = resolve(rootDir, "configs");
  if (existsSync(configsDir)) {
    for (const file of readdirSync(configsDir)) {
      if (file.endsWith(".json") || file.endsWith(".yaml") || file.endsWith(".yml")) {
        const abs = join(configsDir, file);
        if (statSync(abs).isFile()) {
          assets[`configs/${file}`] = abs;
        }
      }
    }
  }

  // 从 lincode 运行时依赖内嵌 Web UI 静态资源到标准 SEA 键 `src/web/public/*`
  const webPublicDir = resolve(lincodeRoot, "dist", "src", "web", "public");
  if (!existsSync(webPublicDir)) {
    throw new Error(`未找到 LinCode Web UI 静态目录: ${webPublicDir}，请先执行 npm install`);
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const rel = relative(webPublicDir, abs).replace(/\\/g, "/");
        assets[`src/web/public/${rel}`] = abs;
      }
    }
  };
  walk(webPublicDir);

  // 用 LinEDA 品牌图标覆盖默认 favicon.svg
  const linedaLogoSvg = resolve(rootDir, "assets", "brand", "logo.svg");
  if (existsSync(linedaLogoSvg)) {
    assets["src/web/public/favicon.svg"] = linedaLogoSvg;
  }

  return assets;
}

async function main() {
  // 1. 校验配置预设同步
  runStep(process.execPath, [resolve(rootDir, "scripts", "sync-configs.mjs"), "--check"], "校验配置预设同步");

  if (existsSync(seaWorkDir)) {
    rmSync(seaWorkDir, { recursive: true, force: true });
  }
  mkdirSync(seaWorkDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });

  // 2. esbuild 打包单文件 CJS（附带 import.meta.url CJS 兼容垫片）
  const bundlePath = resolve(seaWorkDir, "lineda.cjs");
  console.log("[build:exe] 正在打包 LinEDA 单文件脚本（LinCode 宿主 + 全部 EDA 插件）...");
  await esbuild.build({
    entryPoints: [resolve(rootDir, "bin", "lineda-sea.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    outfile: bundlePath,
    sourcemap: false,
    minify: false,
    logLevel: "warning",
    define: {
      "import.meta.url": "__linedaImportMetaUrl"
    },
    banner: {
      js: 'const __linedaImportMetaUrl = require("node:url").pathToFileURL(__filename).href;'
    },
    external: []
  });

  // 3. 写入 sea-config.json 并生成 SEA Blob
  const blobPath = resolve(seaWorkDir, "sea-prep.blob");
  const assets = collectAssets();
  const seaConfigPath = resolve(seaWorkDir, "sea-config.json");
  writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: blobPath,
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: true,
        assets
      },
      null,
      2
    ),
    "utf-8"
  );

  console.log(`[build:exe] 正在生成 SEA Blob（含 ${Object.keys(assets).length} 个内嵌资产）...`);
  runStep(process.execPath, ["--experimental-sea-config", seaConfigPath], "生成 SEA Blob");

  // 4. 复制 node 可执行文件并注入 SEA Blob
  const ext = process.platform === "win32" ? ".exe" : "";
  const platformTag = process.platform === "win32" ? "win" : process.platform;
  const outName = `lineda-${platformTag}-${process.arch}${ext}`;
  const outPath = resolve(distDir, outName);
  const aliasPath = resolve(distDir, `lineda${ext}`);

  copyFileSync(process.execPath, outPath);

  if (process.platform === "darwin") {
    runStep("codesign", ["--remove-signature", outPath], "移除 macOS 签名");
  }

  const postjectBin = resolve(rootDir, "node_modules", "postject", "dist", "cli.js");
  const postjectArgs = [
    postjectBin,
    outPath,
    "NODE_SEA_BLOB",
    blobPath,
    "--sentinel-fuse",
    "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"
  ];
  if (process.platform === "darwin") {
    postjectArgs.push("--macho-segment-name", "NODE_SEA");
  }

  console.log(`[build:exe] 正在注入 SEA Blob -> ${outName} ...`);
  runStep(process.execPath, postjectArgs, "postject 注入 SEA Blob");

  if (process.platform === "darwin") {
    runStep("codesign", ["--sign", "-", outPath], "macOS Ad-hoc 签名");
  }

  copyFileSync(outPath, aliasPath);

  // 5. 清理中间构建目录
  rmSync(seaWorkDir, { recursive: true, force: true });

  // 6. 冒烟验证
  console.log("[build:exe] 正在冒烟验证可执行文件...");
  const smoke = spawnSync(outPath, ["--version"], { encoding: "utf-8" });
  if (smoke.status !== 0) {
    throw new Error(`冒烟验证失败: ${smoke.stderr || smoke.stdout}`);
  }
  const sizeMb = (statSync(outPath).size / (1024 * 1024)).toFixed(1);
  console.log(`[build:exe] ✓ 构建成功: ${outPath} (${sizeMb} MB)`);
  console.log(`[build:exe] ✓ 快捷副本: ${aliasPath}`);
  console.log(`[build:exe] ✓ --version 输出: ${smoke.stdout.trim()}`);
}

main().catch((err) => {
  console.error(`[build:exe] 失败: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
