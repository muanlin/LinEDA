/**
 * LinCode - 框架模块清单（Framework Manifest）与下游子集锁文件模型
 *
 * 职责：
 * 1. 定义上游 `lincode-manifest.json` 结构与运行时校验；
 * 2. 静态扫描 `src/` 与 `bin/` 自动推导模块文件清单、SHA-256 哈希与模块间依赖闭包；
 * 3. 定义下游衍生项目 `.lincode/framework-lock.json` 结构、路径映射与安全校验。
 */

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { PLUGIN_API_VERSION } from "../contracts/plugin.ts";
import { parseSemver } from "../core/shared/semver.ts";

export const MANIFEST_FILENAME = "lincode-manifest.json";
export const MANIFEST_SCHEMA_VERSION = 1;
export const FRAMEWORK_LOCK_REL_PATH = ".lincode/framework-lock.json";
export const UPDATE_CACHE_REL_PATH = ".lincode/update-cache.json";
export const UPDATE_STAGING_REL_DIR = ".lincode/update-staging";
export const UPDATE_BACKUP_REL_DIR = ".lincode/update-backup";
export const DEFAULT_GITHUB_REPO = "muanlin/LinCode";

export interface FrameworkModuleEntry {
  readonly description: string;
  readonly requires: readonly string[];
  readonly files: readonly string[];
}

export interface ManifestFileEntry {
  readonly module: string;
  readonly sha256: string;
  readonly size: number;
}

export interface FrameworkManifest {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly generatedAt: string;
  readonly minNodeVersion: string;
  readonly pluginApiVersion: string;
  readonly repo: string;
  readonly modules: Readonly<Record<string, FrameworkModuleEntry>>;
  readonly files: Readonly<Record<string, ManifestFileEntry>>;
}

export interface ManagedFileRecord {
  readonly sha256: string;
  readonly module: string;
}

export interface FrameworkLockUpstream {
  readonly repo: string;
  readonly channel?: "stable" | "main" | undefined;
  readonly mirrorBaseUrl?: string | undefined;
}

export interface FrameworkLockFile {
  readonly schemaVersion: 1;
  readonly upstream: FrameworkLockUpstream;
  readonly installMode: "full" | "subset";
  readonly version: string;
  readonly rootMapping?: Readonly<Record<string, string>> | undefined;
  readonly modules: readonly string[];
  readonly exclude?: readonly string[] | undefined;
  readonly managedFiles: Readonly<Record<string, ManagedFileRecord>>;
  readonly updatedAt?: string | undefined;
}

const MODULE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  kernel: "微内核、契约层、SDK 与零依赖公共基础设施",
  config: "JSON/YAML 配置解析、工作区安全合并与 CLI 参数解析",
  diagnostics: "环境与配置离线自检诊断模块 (--doctor)",
  updater: "GitHub 版本探测、全量/子集差量更新与快照回滚引擎",
  model: "模型提供商底层客户端与流式解析",
  context: "上下文窗口组装、压缩策略、项目记忆与附件处理",
  storage: "JSONL 持久化存储、轨迹记录与会话分叉",
  tools: "工具执行流水线、命令守卫、审批哈希与文档引擎",
  ui: "交互弹窗状态机与无头 CLI 运行器",
  subagent: "子代理编排、预算隔离与外部 CLI 适配",
  rag: "本地混合检索与索引引擎",
  web: "Web UI HTTP/SSE 服务、安全鉴权与前端静态资源",
  eval: "离线 Agent 评测 Harness",
  app: "全量应用组合根（catalog / bootstrap / bin 入口）"
};

/** 仅用于生成清单的静态文件扩展名白名单 */
const TRACKED_WEB_PUBLIC_EXTS = new Set([".html", ".js", ".css", ".svg", ".json"]);

/** 计算内容 SHA-256 十六进制摘要 */
export function computeSha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** 规范化相对路径为 POSIX 分隔符 */
export function toPosixRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** 严格校验相对路径，阻止绝对路径、盘符、空字符与 `..` 目录穿越 */
export function assertSafeRelativePath(relPath: string, label = "路径"): string {
  const normalized = toPosixRelPath(relPath.trim());
  if (
    normalized === "" ||
    relPath.includes("\0") ||
    isAbsolute(relPath) ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.startsWith("/") ||
    normalized.split("/").includes("..")
  ) {
    throw new Error(`安全校验拒绝: 非法${label} '${relPath}'（禁止绝对路径或目录穿越）`);
  }
  return normalized;
}

/** 将 LinCode 源码路径归类到对应的逻辑模块 ID */
export function classifyFileToModule(relPath: string): string | undefined {
  const norm = toPosixRelPath(relPath);
  if (
    norm.startsWith("src/core/") ||
    norm.startsWith("src/contracts/") ||
    norm.startsWith("src/runtime/") ||
    norm === "src/sdk.ts" ||
    norm === "src/version.ts"
  ) {
    return "kernel";
  }
  if (norm.startsWith("src/config/")) return "config";
  if (norm.startsWith("src/diagnostics/")) return "diagnostics";
  if (norm.startsWith("src/updater/")) return "updater";
  if (norm.startsWith("src/model/")) return "model";
  if (norm.startsWith("src/context/")) return "context";
  if (norm.startsWith("src/storage/")) return "storage";
  if (norm.startsWith("src/tools/")) return "tools";
  if (norm.startsWith("src/ui/") || norm.startsWith("src/cli/")) return "ui";
  if (norm.startsWith("src/subagent/")) return "subagent";
  if (norm.startsWith("src/rag/")) return "rag";
  if (norm.startsWith("src/web/")) return "web";
  if (norm.startsWith("src/eval/")) return "eval";
  if (norm === "src/catalog.ts" || norm === "src/bootstrap.ts" || norm === "bin/lincode.ts") {
    return "app";
  }
  if (norm.startsWith("src/plugins/")) {
    const rest = norm.slice("src/plugins/".length);
    const segments = rest.split("/");
    const first = segments[0];
    if (!first) return undefined;
    if (segments.length > 1) {
      return `plugin:${first}`;
    }
    const baseName = first.replace(/\.ts$/, "");
    // 合并同归属模板辅助文件到 plugin-builder 模块
    if (baseName === "plugin-builder-templates") {
      return "plugin:plugin-builder";
    }
    return `plugin:${baseName}`;
  }
  return undefined;
}

async function walkFilesRecursive(dir: string, predicate: (rel: string) => boolean, rootDir: string): Promise<string[]> {
  const results: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    const rel = toPosixRelPath(relative(rootDir, full));
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") {
        continue;
      }
      results.push(...(await walkFilesRecursive(full, predicate, rootDir)));
    } else if (entry.isFile() && predicate(rel)) {
      results.push(rel);
    }
  }
  return results;
}

function extractRelativeImportTargets(relPath: string, content: string): string[] {
  const targets: string[] = [];
  const staticRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\bfrom\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  const baseDir = dirname(relPath);
  for (const re of [staticRe, dynamicRe]) {
    for (const match of content.matchAll(re)) {
      const spec = match[1];
      if (!spec || !spec.startsWith(".")) {
        continue;
      }
      const joined = toPosixRelPath(
        relative("/__root__", resolve("/__root__", baseDir, spec))
      );
      targets.push(joined);
    }
  }
  return targets;
}

/**
 * 扫描 LinCode 仓库源码并自动构建完整的 `FrameworkManifest`（含每个文件的 SHA-256 与模块依赖闭包）。
 */
export async function buildFrameworkManifest(
  rootDir: string,
  options?: { generatedAt?: string | undefined; repo?: string | undefined }
): Promise<FrameworkManifest> {
  const pkgRaw = await readFile(resolve(rootDir, "package.json"), "utf-8");
  const pkg = JSON.parse(pkgRaw) as {
    version?: unknown;
    engines?: { node?: unknown };
    repository?: { url?: unknown } | string;
  };
  const version = typeof pkg.version === "string" && parseSemver(pkg.version) ? pkg.version.trim() : "0.0.0";
  const rawNodeEngine = typeof pkg.engines?.node === "string" ? pkg.engines.node : ">=24.0.0";
  const minNodeMatch = /(\d+\.\d+\.\d+)/.exec(rawNodeEngine);
  const minNodeVersion = minNodeMatch?.[1] ?? "24.0.0";

  let repo = options?.repo ?? DEFAULT_GITHUB_REPO;
  if (!options?.repo) {
    const repoUrl = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    if (typeof repoUrl === "string") {
      const m = /github\.com[:/]([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(repoUrl.trim());
      if (m?.[1]) {
        repo = m[1];
      }
    }
  }

  const srcFiles = await walkFilesRecursive(
    resolve(rootDir, "src"),
    (rel) => {
      if (rel.endsWith(".ts")) return true;
      if (rel.startsWith("src/web/public/")) {
        const dotIdx = rel.lastIndexOf(".");
        return dotIdx >= 0 && TRACKED_WEB_PUBLIC_EXTS.has(rel.slice(dotIdx).toLowerCase());
      }
      return false;
    },
    rootDir
  );
  const binFiles = await walkFilesRecursive(
    resolve(rootDir, "bin"),
    (rel) => rel === "bin/lincode.ts",
    rootDir
  );

  const allFiles = [...srcFiles, ...binFiles].sort();
  const filesMap: Record<string, ManifestFileEntry> = {};
  const moduleFilesMap = new Map<string, string[]>();
  const moduleDepsMap = new Map<string, Set<string>>();

  for (const relPath of allFiles) {
    const modId = classifyFileToModule(relPath);
    if (!modId) {
      continue;
    }
    const buf = await readFile(resolve(rootDir, relPath));
    filesMap[relPath] = {
      module: modId,
      sha256: computeSha256(buf),
      size: buf.byteLength
    };
    const list = moduleFilesMap.get(modId) ?? [];
    list.push(relPath);
    moduleFilesMap.set(modId, list);
    if (!moduleDepsMap.has(modId)) {
      moduleDepsMap.set(modId, new Set<string>());
    }
  }

  // 静态扫描每个 .ts 文件的相对 import，精确推导模块间依赖
  for (const relPath of Object.keys(filesMap)) {
    if (!relPath.endsWith(".ts")) {
      continue;
    }
    const fromMod = filesMap[relPath]!.module;
    const text = await readFile(resolve(rootDir, relPath), "utf-8");
    const deps = moduleDepsMap.get(fromMod)!;
    for (const target of extractRelativeImportTargets(relPath, text)) {
      const targetEntry = filesMap[target] ?? filesMap[`${target}.ts`] ?? filesMap[`${target}/index.ts`];
      if (targetEntry && targetEntry.module !== fromMod) {
        deps.add(targetEntry.module);
      }
    }
  }

  const modules: Record<string, FrameworkModuleEntry> = {};
  for (const modId of Array.from(moduleFilesMap.keys()).sort()) {
    const files = (moduleFilesMap.get(modId) ?? []).sort();
    const requires = Array.from(moduleDepsMap.get(modId) ?? []).sort();
    const description =
      MODULE_DESCRIPTIONS[modId] ??
      (modId.startsWith("plugin:")
        ? `内置插件 ${modId.slice("plugin:".length)}`
        : `框架模块 ${modId}`);
    modules[modId] = {
      description,
      requires,
      files
    };
  }

  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    version,
    generatedAt: options?.generatedAt ?? new Date().toISOString(),
    minNodeVersion,
    pluginApiVersion: PLUGIN_API_VERSION,
    repo,
    modules,
    files: filesMap
  };
}

function asRecord(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  return raw as Record<string, unknown>;
}

/** 运行时严格校验远程或本地读取的 `lincode-manifest.json` */
export function validateFrameworkManifest(raw: unknown): FrameworkManifest {
  const obj = asRecord(raw, "框架清单");
  if (obj["schemaVersion"] !== MANIFEST_SCHEMA_VERSION) {
    throw new Error(`不支持的框架清单 schemaVersion: ${String(obj["schemaVersion"])}`);
  }
  if (typeof obj["version"] !== "string" || !parseSemver(obj["version"])) {
    throw new Error(`框架清单 version 非法: '${String(obj["version"])}'`);
  }
  const generatedAt = typeof obj["generatedAt"] === "string" ? obj["generatedAt"] : "";
  const minNodeVersion = typeof obj["minNodeVersion"] === "string" ? obj["minNodeVersion"] : "24.0.0";
  const pluginApiVersion = typeof obj["pluginApiVersion"] === "string" ? obj["pluginApiVersion"] : PLUGIN_API_VERSION;
  const repo = typeof obj["repo"] === "string" && obj["repo"].trim() !== "" ? obj["repo"].trim() : DEFAULT_GITHUB_REPO;

  const rawModules = asRecord(obj["modules"], "框架清单 modules");
  const modules: Record<string, FrameworkModuleEntry> = {};
  for (const [modId, rawMod] of Object.entries(rawModules)) {
    const modObj = asRecord(rawMod, `框架清单 modules['${modId}']`);
    if (!Array.isArray(modObj["files"]) || !modObj["files"].every((f) => typeof f === "string")) {
      throw new Error(`框架清单 modules['${modId}'].files 必须是字符串数组`);
    }
    const reqList = Array.isArray(modObj["requires"]) ? modObj["requires"] : [];
    if (!reqList.every((r) => typeof r === "string")) {
      throw new Error(`框架清单 modules['${modId}'].requires 必须是字符串数组`);
    }
    const safeFiles = (modObj["files"] as string[]).map((f) =>
      assertSafeRelativePath(f, `清单模块 '${modId}' 文件路径`)
    );
    modules[modId] = {
      description: typeof modObj["description"] === "string" ? modObj["description"] : modId,
      requires: reqList as string[],
      files: safeFiles
    };
  }

  const rawFiles = asRecord(obj["files"], "框架清单 files");
  const files: Record<string, ManifestFileEntry> = {};
  for (const [filePath, rawEntry] of Object.entries(rawFiles)) {
    const safePath = assertSafeRelativePath(filePath, "清单文件路径");
    const entryObj = asRecord(rawEntry, `框架清单 files['${safePath}']`);
    if (typeof entryObj["module"] !== "string" || entryObj["module"].trim() === "") {
      throw new Error(`框架清单 files['${safePath}'].module 必须是非空字符串`);
    }
    if (typeof entryObj["sha256"] !== "string" || !/^[a-f0-9]{64}$/i.test(entryObj["sha256"])) {
      throw new Error(`框架清单 files['${safePath}'].sha256 必须是合法的 64 位 SHA-256 哈希`);
    }
    const size = typeof entryObj["size"] === "number" && Number.isFinite(entryObj["size"]) && entryObj["size"] >= 0
      ? entryObj["size"]
      : 0;
    files[safePath] = {
      module: entryObj["module"].trim(),
      sha256: entryObj["sha256"].toLowerCase(),
      size
    };
  }

  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    version: obj["version"].trim(),
    generatedAt,
    minNodeVersion,
    pluginApiVersion,
    repo,
    modules,
    files
  };
}

/** 运行时严格校验下游项目的 `.lincode/framework-lock.json` */
export function validateFrameworkLock(raw: unknown): FrameworkLockFile {
  const obj = asRecord(raw, "框架锁文件");
  if (obj["schemaVersion"] !== MANIFEST_SCHEMA_VERSION) {
    throw new Error(`不支持的框架锁文件 schemaVersion: ${String(obj["schemaVersion"])}`);
  }
  const upstreamObj = asRecord(obj["upstream"], "框架锁文件 upstream");
  if (typeof upstreamObj["repo"] !== "string" || upstreamObj["repo"].trim() === "") {
    throw new Error("框架锁文件 upstream.repo 必须是非空字符串");
  }
  const channel = upstreamObj["channel"];
  if (channel !== undefined && channel !== "stable" && channel !== "main") {
    throw new Error(`框架锁文件 upstream.channel 非法: '${String(channel)}'`);
  }
  const mirrorBaseUrl =
    typeof upstreamObj["mirrorBaseUrl"] === "string" && upstreamObj["mirrorBaseUrl"].trim() !== ""
      ? upstreamObj["mirrorBaseUrl"].trim()
      : undefined;

  const installMode = obj["installMode"];
  if (installMode !== "full" && installMode !== "subset") {
    throw new Error(`框架锁文件 installMode 必须是 'full' 或 'subset'`);
  }
  if (typeof obj["version"] !== "string" || !parseSemver(obj["version"])) {
    throw new Error(`框架锁文件 version 非法: '${String(obj["version"])}'`);
  }
  if (!Array.isArray(obj["modules"]) || !obj["modules"].every((m) => typeof m === "string" && m.trim() !== "")) {
    throw new Error("框架锁文件 modules 必须是非空字符串数组");
  }

  let rootMapping: Record<string, string> | undefined;
  if (obj["rootMapping"] !== undefined) {
    const rawMap = asRecord(obj["rootMapping"], "框架锁文件 rootMapping");
    rootMapping = {};
    for (const [fromPrefix, toPrefix] of Object.entries(rawMap)) {
      if (typeof toPrefix !== "string") {
        throw new Error(`框架锁文件 rootMapping['${fromPrefix}'] 必须是字符串`);
      }
      const safeFrom = assertSafeRelativePath(fromPrefix, "rootMapping 源前缀");
      const safeTo = toPrefix.trim() === "" ? "" : assertSafeRelativePath(toPrefix, "rootMapping 目标前缀");
      rootMapping[safeFrom.endsWith("/") ? safeFrom : `${safeFrom}/`] =
        safeTo === "" ? "" : safeTo.endsWith("/") ? safeTo : `${safeTo}/`;
    }
  }

  let exclude: string[] | undefined;
  if (obj["exclude"] !== undefined) {
    if (!Array.isArray(obj["exclude"]) || !obj["exclude"].every((e) => typeof e === "string")) {
      throw new Error("框架锁文件 exclude 必须是字符串数组");
    }
    exclude = (obj["exclude"] as string[]).map((e) => toPosixRelPath(e.trim())).filter(Boolean);
  }

  const rawManaged = obj["managedFiles"] !== undefined ? asRecord(obj["managedFiles"], "框架锁文件 managedFiles") : {};
  const managedFiles: Record<string, ManagedFileRecord> = {};
  for (const [filePath, rawRec] of Object.entries(rawManaged)) {
    const safePath = assertSafeRelativePath(filePath, "锁文件受管路径");
    const rec = asRecord(rawRec, `框架锁文件 managedFiles['${safePath}']`);
    if (typeof rec["sha256"] !== "string" || !/^[a-f0-9]{64}$/i.test(rec["sha256"])) {
      throw new Error(`框架锁文件 managedFiles['${safePath}'].sha256 非法`);
    }
    if (typeof rec["module"] !== "string" || rec["module"].trim() === "") {
      throw new Error(`框架锁文件 managedFiles['${safePath}'].module 非法`);
    }
    managedFiles[safePath] = {
      sha256: rec["sha256"].toLowerCase(),
      module: rec["module"].trim()
    };
  }

  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    upstream: {
      repo: upstreamObj["repo"].trim(),
      ...(channel ? { channel } : {}),
      ...(mirrorBaseUrl ? { mirrorBaseUrl } : {})
    },
    installMode,
    version: obj["version"].trim(),
    ...(rootMapping ? { rootMapping } : {}),
    modules: (obj["modules"] as string[]).map((m) => m.trim()),
    ...(exclude && exclude.length > 0 ? { exclude } : {}),
    managedFiles,
    ...(typeof obj["updatedAt"] === "string" ? { updatedAt: obj["updatedAt"] } : {})
  };
}

/**
 * 计算所选模块的传递依赖闭包，确保子集更新不会遗漏新增的底层依赖模块。
 */
export function resolveModuleClosure(
  manifest: FrameworkManifest,
  selectedModules: readonly string[]
): {
  resolvedModules: string[];
  addedDependencies: string[];
  unknownModules: string[];
} {
  const initialSet = new Set(selectedModules);
  const visited = new Set<string>();
  const addedDependencies: string[] = [];
  const unknownModules: string[] = [];

  const visit = (modId: string): void => {
    if (visited.has(modId)) {
      return;
    }
    const entry = manifest.modules[modId];
    if (!entry) {
      if (!unknownModules.includes(modId)) {
        unknownModules.push(modId);
      }
      return;
    }
    visited.add(modId);
    if (!initialSet.has(modId)) {
      addedDependencies.push(modId);
    }
    for (const dep of entry.requires) {
      visit(dep);
    }
  };

  for (const modId of selectedModules) {
    visit(modId);
  }

  return {
    resolvedModules: Array.from(visited).sort(),
    addedDependencies: addedDependencies.sort(),
    unknownModules: unknownModules.sort()
  };
}

function matchesExcludePattern(filePath: string, pattern: string): boolean {
  const normFile = toPosixRelPath(filePath);
  const normPat = toPosixRelPath(pattern);
  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    return normFile === prefix || normFile.startsWith(`${prefix}/`);
  }
  if (normPat.endsWith("/*")) {
    const prefix = normPat.slice(0, -2);
    if (!normFile.startsWith(`${prefix}/`)) return false;
    return !normFile.slice(prefix.length + 1).includes("/");
  }
  return normFile === normPat;
}

/** 展开指定模块集合对应的全部上游文件路径（应用 exclude 过滤） */
export function expandModuleFiles(
  manifest: FrameworkManifest,
  modules: readonly string[],
  exclude?: readonly string[]
): string[] {
  const fileSet = new Set<string>();
  for (const modId of modules) {
    const mod = manifest.modules[modId];
    if (!mod) continue;
    for (const filePath of mod.files) {
      if (exclude?.some((pat) => matchesExcludePattern(filePath, pat))) {
        continue;
      }
      fileSet.add(filePath);
    }
  }
  return Array.from(fileSet).sort();
}

/** 根据 rootMapping 将上游相对路径映射到本地项目相对路径 */
export function mapUpstreamToLocalPath(
  upstreamRelPath: string,
  rootMapping?: Readonly<Record<string, string>>
): string {
  const norm = assertSafeRelativePath(upstreamRelPath, "上游文件路径");
  if (!rootMapping) {
    return norm;
  }
  // 最长前缀优先匹配
  const entries = Object.entries(rootMapping).sort((a, b) => b[0].length - a[0].length);
  for (const [fromPrefix, toPrefix] of entries) {
    const normFrom = fromPrefix.endsWith("/") ? fromPrefix : `${fromPrefix}/`;
    if (norm.startsWith(normFrom)) {
      const rest = norm.slice(normFrom.length);
      const mapped = toPrefix === "" ? rest : `${toPrefix.endsWith("/") ? toPrefix : `${toPrefix}/`}${rest}`;
      return assertSafeRelativePath(mapped, "映射后的本地文件路径");
    }
  }
  return norm;
}
