#!/usr/bin/env node
/**
 * LinEDA - 产品正式入口（lincode/host 薄启动器）
 *
 * - 应用根指向 LinEDA 安装位置，工作区取用户启动目录，状态目录固定 `.lineda`；
 * - 产品级 --version / --help 由 LinEDA 自身输出；
 * - --update / --check-update 由 LinEDA 自身处理整包更新；
 * - --init-framework-lock / --rollback-update 等源码子集锁与回滚能力委托宿主保留；
 * - 其余启动选项（--config/--print/--web/--continue/--doctor 等）全部委托 lincode/host。
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import * as nodeSea from "node:sea";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { runBootstrap, type ApplicationHostOptions } from "lincode/host";
import { resolveLinEdaPackageRoot } from "../src/eda/shared/package-root.ts";
import {
  BAILIAN_SHARED_DEFAULTS,
  readPersistedBailianModel,
  resolveLinEdaProfile
} from "../src/eda/shared/bailian-config.ts";
import { installedPrefix, installUpdate } from "../src/update/installer.ts";
import { checkForUpdate, downloadRelease, hasProductUpdateAccess } from "../src/update/releases.ts";
import { APP_VERSION } from "../src/version.ts";

const applicationRootDir = resolveLinEdaPackageRoot(import.meta.url);
const require_ = createRequire(import.meta.url);

interface SeaRuntimeLike {
  isSea?: () => boolean;
  getAsset?: (key: string, encoding?: string) => string | ArrayBuffer;
}

function isSeaRuntime(): boolean {
  try {
    const api = nodeSea as unknown as SeaRuntimeLike;
    return typeof api.isSea === "function" && api.isSea() === true;
  } catch {
    return false;
  }
}

function isWritableDirectory(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = resolve(dir, `.write-probe-${process.pid}.tmp`);
    writeFileSync(probe, "ok", "utf-8");
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function resolveLinEdaHomeDir(): string {
  const explicit = process.env["LINEDA_HOME_DIR"]?.trim() || process.env["LINCODE_HOME_DIR"]?.trim();
  let dir = explicit;
  if (!dir) {
    // 优先使用项目本地 .lineda 目录（非只读安装目录时），与桌面端保持统一；不可写时安全回退 ~/.lineda
    const projectLocal = resolve(applicationRootDir, ".lineda");
    const insideNodeModules = /[\\/]node_modules[\\/]/i.test(applicationRootDir);
    if (!insideNodeModules && isWritableDirectory(projectLocal)) {
      dir = projectLocal;
    } else {
      dir = resolve(homedir(), ".lineda");
    }
  }
  if (!process.env["LINCODE_HOME_DIR"]?.trim()) {
    process.env["LINCODE_HOME_DIR"] = dir;
  }
  return dir;
}

function readJsonRecord(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function installedLinCodeVersion(): string {
  if (isSeaRuntime()) {
    try {
      const api = nodeSea as unknown as SeaRuntimeLike;
      const raw = api.getAsset?.("lincode-package.json", "utf8");
      if (raw !== undefined) {
        const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf-8");
        const pkg = JSON.parse(text) as { version?: unknown };
        if (typeof pkg.version === "string" && pkg.version.trim() !== "") return pkg.version.trim();
      }
    } catch {
      // 回退常规解析
    }
  }
  try {
    const pkg = readJsonRecord(require_.resolve("lincode/package.json"));
    return typeof pkg["version"] === "string" ? pkg["version"] : "unknown";
  } catch {
    return "unknown";
  }
}

const KNOWN_PROVIDER_API_KEY_ENVS = [
  BAILIAN_SHARED_DEFAULTS.apiKeyEnvName,
  "DASHSCOPE_API_KEY",
  BAILIAN_SHARED_DEFAULTS.searchApiKeyEnvName,
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "ZHIPU_API_KEY",
  "GLM_API_KEY",
  "XFYUN_API_KEY"
] as const;

function loadModelCredentials(): boolean {
  const linedaHomeDir = resolveLinEdaHomeDir();
  const envFiles = new Set([resolve(".env"), resolve(applicationRootDir, ".env")]);
  const credentialsPath = process.env["LINCODE_CREDENTIALS_PATH"] ||
    resolve(linedaHomeDir, "credentials.json");
  const credentials = (() => {
    try {
      return readJsonRecord(credentialsPath);
    } catch {
      return {};
    }
  })();
  for (const name of KNOWN_PROVIDER_API_KEY_ENVS) {
    if (process.env[name]?.trim()) continue;
    for (const path of envFiles) {
      if (!existsSync(path)) continue;
      const key = parseEnv(readFileSync(path, "utf-8"))[name]?.trim();
      if (key) {
        process.env[name] = key;
        break;
      }
    }
    if (!process.env[name]?.trim()) {
      const key = credentials[name];
      if (typeof key === "string" && key.trim()) process.env[name] = key.trim();
    }
  }
  // 兼容旧版 LinEDA 的 BAILIAN_API_KEY，自动映射到 LinCode 内置 bailian 提供商的 DASHSCOPE_API_KEY（同属阿里云百炼凭据域，不跨厂商代用）
  if (!process.env["DASHSCOPE_API_KEY"]?.trim() && process.env[BAILIAN_SHARED_DEFAULTS.apiKeyEnvName]?.trim()) {
    process.env["DASHSCOPE_API_KEY"] = process.env[BAILIAN_SHARED_DEFAULTS.apiKeyEnvName]!.trim();
  }
  return KNOWN_PROVIDER_API_KEY_ENVS.some((name) => Boolean(process.env[name]?.trim()));
}

function printProductHelp(): void {
  console.log(`LinEDA v${APP_VERSION} - 嘉立创EDA 硬件设计 Agent（LinCode 运行时 v${installedLinCodeVersion()}）

用法: lineda [选项] [提示词]

常用选项:
  --config <path>        指定应用配置（有百炼凭据时默认使用百炼 Flash，可用 LINEDA_DEFAULT_PROFILE 覆盖）
  --framework-files      给默认预设启用通用复制、移动与建目录（含批量操作）
  --patch <path>         叠加自选的 LinCode 插件、工具与规则配置
  --dump-config          打印最终配置与补丁路径后退出
  --no-local-config      忽略工作区 .lineda/config.* 配置
  --print [prompt]       无头单轮执行（可附 --image/--file）
  --web [--port <n>]     以 Web 工作台启动
  --continue / -c        续接最近会话（.lineda/sessions）
  --session <id>         指定会话 ID
  --doctor               运行环境诊断
  --check-update         检查 LinEDA 整包更新
  --update               确认并安装新版 LinEDA（npm 全局安装）
  --init-framework-lock  生成源码子集框架锁（开发形态，委托宿主）
  --rollback-update      回滚最近一次框架更新快照（委托宿主）
  --no-update-check      跳过启动期更新检查
  --version / -v         输出版本
  --help / -h            输出本帮助

EDA 配置: configs/eda-{mock-tui,web,deepseek-tui,deepseek-web,bailian-pro-tui,bailian-pro-web,benchmark}.yaml
文档: docs/DESIGN_PROPOSAL.md · docs/LINEDA_PLUGIN_MIGRATION_PLAN.md`);
}

async function runPackageUpdate(apply: boolean): Promise<void> {
  if (apply && !installedPrefix(applicationRootDir)) {
    throw new Error("整包更新适用于 npm 全局安装。源码目录请通过 Git 更新。");
  }
  const release = await checkForUpdate(APP_VERSION, { force: true });
  if (!release) {
    console.log(`LinEDA v${APP_VERSION}，当前没有可安装的新版。`);
    return;
  }
  console.log(`LinEDA v${APP_VERSION} → v${release.version}，内置 LinCode v${release.lincodeVersion}。`);
  if (!apply) {
    console.log(installedPrefix(applicationRootDir) ? "执行 lineda --update 确认并安装。" : "源码目录请通过 Git 更新。");
    return;
  }
  const archive = await downloadRelease(release);
  try {
    await installUpdate({ appRoot: applicationRootDir, installedVersion: APP_VERSION, archive, release });
    console.log(`已升级到 LinEDA v${release.version}。请重新运行 lineda。`);
  } finally {
    await rm(dirname(archive), { recursive: true, force: true }).catch(() => {});
  }
}

export interface RunLinEdaMainOptions {
  readonly extraBuiltinPlugins?: ApplicationHostOptions["extraBuiltinPlugins"];
}

export async function runLinEdaMain(options: RunLinEdaMainOptions = {}): Promise<void> {
  resolveLinEdaHomeDir();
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
    await runPackageUpdate(argv.includes("--update"));
    return;
  }
  // 由宿主在信任检查后合并；不把外部配置当作应用自带的权限策略。
  const frameworkFiles = argv.indexOf("--framework-files");
  if (frameworkFiles >= 0) {
    if (argv.some((arg) => /^--(?:patch|config)(?:=|$)/.test(arg))) {
      throw new Error("--framework-files 只用于内置预设；自定义 --config 或 --patch 请合并到自己的配置，避免覆盖权限规则。");
    }
    argv.splice(frameworkFiles, 1, "--patch", resolve(applicationRootDir, "configs/framework-files.json"));
  }
  const hasAnyCredential = loadModelCredentials();
  if (argv.includes("--web") && !argv.includes("--no-update-check") && process.stderr.isTTY && !process.env["CI"] &&
      !isSeaRuntime() && installedPrefix(applicationRootDir) && hasProductUpdateAccess()) {
    void checkForUpdate(APP_VERSION).then((release) => {
      if (release) console.error(`LinEDA v${release.version} 可更新。关闭 Web 工作台后运行 lineda --update 确认安装。`);
    }).catch(() => {});
  }
  const persistedModel = readPersistedBailianModel();
  const explicitProfile = process.env["LINEDA_DEFAULT_PROFILE"]?.trim();
  // 默认装配 LinCode 统一 model-manager（独立存储于 ~/.lineda/models.json 与 credentials.json），支持无凭据启动后通过 /models 或 Web 面板在线配置任意提供商；仅显式 LINEDA_DEFAULT_PROFILE=mock 时进入纯 Mock 离线预设。
  const profile = explicitProfile
    ? resolveLinEdaProfile(explicitProfile, hasAnyCredential, persistedModel)
    : (persistedModel && /pro/i.test(persistedModel) ? "bailian-pro" : "bailian-flash");
  const relativeConfigPath = profile === "bailian-pro"
    ? (argv.includes("--web") ? "configs/eda-bailian-pro-web.yaml" : "configs/eda-bailian-pro-tui.yaml")
    : profile === "bailian-flash"
      ? (argv.includes("--web") ? "configs/eda-deepseek-web.yaml" : "configs/eda-deepseek-tui.yaml")
      : (argv.includes("--web") ? "configs/eda-web.yaml" : "configs/eda-mock-tui.yaml");
  const defaultConfigPath = isSeaRuntime() ? `sea:${relativeConfigPath}` : relativeConfigPath;
  await runBootstrap({
    argv,
    applicationRootDir,
    workspaceStateDir: ".lineda",
    defaultConfigPath,
    ...(options.extraBuiltinPlugins ? { extraBuiltinPlugins: options.extraBuiltinPlugins } : {})
  });
}

const isDirectEntry =
  !isSeaRuntime() &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  runLinEdaMain().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[启动失败] ${msg}`);
    process.exitCode = 1;
  });
}
