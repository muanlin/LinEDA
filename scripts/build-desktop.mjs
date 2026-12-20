/**
 * LinEDA - Windows 桌面端隔离构建脚本 (复用 LinCode 唯一通用 WebView2 宿主)
 *
 * 直接基于 `node_modules/lincode/desktop/LinCode.Desktop/LinCode.Desktop.csproj`
 * 注入 `app-brand.json` 与 `assets/icons/lineda.ico` 编译产出独立 `dist-desktop/LinEDADesktop.exe`，
 * 仓库内零重复 C# 代码；所有中间编译产物写入临时目录，绝不污染 `node_modules/lincode`。
 */

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));
const appVersion = String(pkg.version || "1.0.0").split("-")[0];
const numericVersion = /^\d+\.\d+\.\d+$/.test(appVersion) ? `${appVersion}.0` : "1.0.0.0";
const csprojPath = resolve(rootDir, "node_modules", "lincode", "desktop", "LinCode.Desktop", "LinCode.Desktop.csproj");
const brandConfigPath = resolve(rootDir, "app-brand.json");
const iconPath = resolve(rootDir, "assets", "icons", "lineda.ico");
const outDir = resolve(rootDir, "dist-desktop");
const objDir = resolve(rootDir, "dist-desktop-obj") + "\\";
const binDir = resolve(rootDir, "dist-desktop-bin") + "\\";
const args = new Set(process.argv.slice(2));
const frameworkDependent = args.has("--framework-dependent") || args.has("--no-self-contained");
const selfContained = !frameworkDependent;

if (process.platform !== "win32") {
  console.error("[build:desktop] 当前脚本仅支持在 Windows 平台构建 WebView2 原生宿主。");
  process.exit(1);
}

if (!existsSync(csprojPath)) {
  console.error(`[build:desktop] 未找到 LinCode 通用桌面宿主工程: ${csprojPath}，请先执行 npm install`);
  process.exit(1);
}

if (existsSync(outDir)) {
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.endsWith("-desktop-data")) {
      continue;
    }
    try {
      rmSync(join(outDir, entry.name), { recursive: true, force: true });
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
      if (code === "EPERM" || code === "EBUSY") {
        console.error("[build:desktop] 清理旧产物失败：请先关闭正在运行的 LinEDADesktop.exe 再重试。");
        process.exit(1);
      }
      throw err;
    }
  }
}
if (existsSync(objDir)) {
  rmSync(objDir, { recursive: true, force: true });
}
if (existsSync(binDir)) {
  rmSync(binDir, { recursive: true, force: true });
}

console.log(
  `[build:desktop] 正在基于 LinCode 通用宿主发布 LinEDADesktop.exe (${selfContained ? "self-contained 零依赖" : "framework-dependent 轻量开发"}) -> dist-desktop/ ...`
);
const pub = spawnSync(
  "dotnet",
  [
    "publish",
    csprojPath,
    "-c",
    "Release",
    "-r",
    "win-x64",
    selfContained ? "--self-contained" : "--no-self-contained",
    "-p:PublishSingleFile=true",
    "-p:IncludeNativeLibrariesForSelfExtract=false",
    ...(selfContained ? ["-p:EnableCompressionInSingleFile=true"] : []),
    "-p:AssemblyName=LinEDADesktop",
    "-p:Product=LinEDA",
    `-p:ApplicationIcon=${iconPath}`,
    `-p:BrandConfigPath=${brandConfigPath}`,
    `-p:BaseIntermediateOutputPath=${objDir}`,
    `-p:BaseOutputPath=${binDir}`,
    `-p:Version=${appVersion}`,
    `-p:FileVersion=${numericVersion}`,
    `-p:AssemblyVersion=${numericVersion}`,
    "-p:DebugType=none",
    "-p:AllowedReferenceRelatedFileExtensions=none",
    "-o",
    outDir
  ],
  { cwd: rootDir, stdio: "inherit" }
);

rmSync(objDir, { recursive: true, force: true });
rmSync(binDir, { recursive: true, force: true });

if (pub.status !== 0) {
  console.error(`[build:desktop] dotnet publish 失败 (exit code ${pub.status ?? "unknown"})`);
  process.exit(pub.status ?? 1);
}

const exePath = resolve(outDir, "LinEDADesktop.exe");
console.log("[build:desktop] 正在执行宿主冒烟验证 (--smoke-test) ...");
const smoke = spawnSync(exePath, ["--smoke-test"], { cwd: rootDir, encoding: "utf-8" });
if (smoke.status !== 0) {
  console.error(`[build:desktop] 冒烟验证失败 (exit code ${smoke.status}):\n${smoke.stderr || smoke.stdout}`);
  process.exit(1);
}

console.log("[build:desktop] ✓ 冒烟结果:", smoke.stdout.trim());
console.log("[build:desktop] 产出文件清单:");
let totalBytes = 0;
let fileCount = 0;
function walkSizes(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (dir === outDir && entry.isDirectory() && entry.name.endsWith("-desktop-data")) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSizes(full);
    } else if (entry.isFile()) {
      const size = statSync(full).size;
      totalBytes += size;
      fileCount += 1;
      if (dir === outDir) {
        console.log(`  - ${entry.name} (${(size / 1024).toFixed(1)} KB)`);
      }
    }
  }
}
walkSizes(outDir);
console.log(
  `[build:desktop] ✓ 候选产物就绪: ${exePath}（共 ${fileCount} 个文件，总计 ${(totalBytes / (1024 * 1024)).toFixed(2)} MiB，零重复 C# 代码）`
);
