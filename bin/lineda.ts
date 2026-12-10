#!/usr/bin/env node
/**
 * LinEDA - 产品正式入口（lincode/host 薄启动器）
 *
 * - 应用根指向 LinEDA 安装位置，工作区取用户启动目录，状态目录固定 `.lineda`；
 * - 产品级 --version / --help 由 LinEDA 自身输出；
 * - --update / --check-update 路由为 LinCode 依赖更新检查（不自更新框架源码）；
 * - --init-framework-lock / --rollback-update 等源码子集锁与回滚能力委托宿主保留；
 * - 其余启动选项（--config/--print/--web/--continue/--doctor 等）全部委托 lincode/host。
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { runBootstrap } from "lincode/host";
import { resolveLinEdaPackageRoot } from "../src/eda/shared/package-root.ts";
import { APP_VERSION } from "../src/version.ts";

const applicationRootDir = resolveLinEdaPackageRoot(import.meta.url);
const require_ = createRequire(import.meta.url);

function readJsonRecord(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function installedLinCodeVersion(): string {
  try {
    const pkg = readJsonRecord(require_.resolve("lincode/package.json"));
    return typeof pkg["version"] === "string" ? pkg["version"] : "unknown";
  } catch {
    return "unknown";
  }
}

function loadDeepSeekKey(): void {
  const name = "DEEPSEEK_API_KEY";
  if (process.env[name]?.trim()) return;

  const envFiles = new Set([resolve(".env"), resolve(applicationRootDir, ".env")]);
  for (const path of envFiles) {
    if (!existsSync(path)) continue;
    const key = parseEnv(readFileSync(path, "utf-8"))[name]?.trim();
    if (key) {
      process.env[name] = key;
      return;
    }
  }

  const credentials = process.env["LINCODE_CREDENTIALS_PATH"] ||
    resolve(homedir(), ".lincode", "credentials.json");
  try {
    const key = readJsonRecord(credentials)[name];
    if (typeof key === "string" && key.trim()) process.env[name] = key.trim();
  } catch {
    // 模型启动与切换命令会按现有流程提示缺少密钥。
  }
}

function printProductHelp(): void {
  console.log(`LinEDA v${APP_VERSION} - 嘉立创EDA 硬件设计 Agent（LinCode 运行时 v${installedLinCodeVersion()}）

用法: lineda [选项] [提示词]

常用选项:
  --config <path>        指定应用配置（默认 configs/eda-mock-tui.yaml）
  --print [prompt]       无头单轮执行（可附 --image/--file）
  --web [--port <n>]     以 Web 工作台启动
  --continue / -c        续接最近会话（.lineda/sessions）
  --session <id>         指定会话 ID
  --doctor               运行环境诊断
  --check-update         检查 LinCode 依赖更新
  --update               依赖更新检查与升级指引（不自动改动依赖）
  --init-framework-lock  生成源码子集框架锁（开发形态，委托宿主）
  --rollback-update      回滚最近一次框架更新快照（委托宿主）
  --no-update-check      跳过启动期更新检查
  --version / -v         输出版本
  --help / -h            输出本帮助

EDA 配置: configs/eda-{mock-tui,web,deepseek-tui,deepseek-web,benchmark}.yaml
文档: docs/DESIGN_PROPOSAL.md · docs/LINEDA_PLUGIN_MIGRATION_PLAN.md`);
}

/** --update / --check-update：LinCode 依赖更新检查（应用包形态，不自更新框架源码）。 */
async function checkLinCodeDependencyUpdate(): Promise<void> {
  const installed = installedLinCodeVersion();
  const appPkg = readJsonRecord(resolve(applicationRootDir, "package.json"));
  const deps = appPkg["dependencies"];
  const spec =
    typeof deps === "object" && deps !== null && typeof (deps as Record<string, unknown>)["lincode"] === "string"
      ? String((deps as Record<string, unknown>)["lincode"])
      : "(未声明)";
  console.log(`[update] LinEDA v${APP_VERSION} · lincode 依赖声明: ${spec} · 当前安装: v${installed}`);
  let latest: string | undefined;
  try {
    const res = await fetch("https://registry.npmjs.org/lincode/latest", {
      signal: AbortSignal.timeout(8000)
    });
    if (res.ok) {
      const body: unknown = await res.json();
      if (typeof body === "object" && body !== null && typeof (body as Record<string, unknown>)["version"] === "string") {
        latest = String((body as Record<string, unknown>)["version"]);
      }
    }
  } catch {
    // 离线或 registry 不可达时仅报告本地状态
  }
  if (latest !== undefined) {
    if (latest === installed) {
      console.log(`[update] registry 最新版本 v${latest}，已是最新。`);
    } else {
      console.log(`[update] registry 最新版本 v${latest}，当前 v${installed}，可升级。`);
    }
  } else {
    console.log("[update] 未能从 npm registry 取得 lincode 版本（离线或未发布）。");
  }
  console.log(
    "[update] 升级方式：以 LinCode 正式包或经核对的构建包更新 dependencies.lincode 与锁文件" +
      "（开发期替换 deps/lincode-<version>.tgz 后 npm install），再运行 npm run typecheck && npm test 验证。"
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(`LinEDA v${APP_VERSION} (LinCode runtime v${installedLinCodeVersion()})`);
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    printProductHelp();
    return;
  }
  if (argv.includes("--update") || argv.includes("--check-update")) {
    await checkLinCodeDependencyUpdate();
    return;
  }
  loadDeepSeekKey();
  await runBootstrap({
    applicationRootDir,
    workspaceStateDir: ".lineda",
    defaultConfigPath: "configs/eda-mock-tui.yaml"
  });
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[启动失败] ${msg}`);
  process.exitCode = 1;
});
