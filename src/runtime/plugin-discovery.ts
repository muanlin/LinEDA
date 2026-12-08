/**
 * LinEDA - 本地插件自动发现与外部模块加载 (plugin-discovery)
 *
 * 扫描配置目录（默认 `.lineda/plugins/*.ts` 及 `<dir>/index.ts`），
 * 通过统一适配器解析 LinEDA 原生定义或 DSH 风格模块，并管理本地插件开关状态。
 */

import { access, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginDefinition } from "../contracts/plugin.ts";
import { isInsideRoot } from "../core/shared/path-guard.ts";
import { adaptPluginModule } from "./dsh-compat.ts";

export interface DiscoveredPluginCandidate {
  fallbackId: string;
  absPath: string;
  relPath: string;
  dir: string;
}

const SUPPORTED_EXTS = [".ts", ".mts", ".mjs", ".js"] as const;
let moduleReloadNonce = 0;

function isIgnoredEntryName(name: string): boolean {
  if (name.startsWith(".") || name.startsWith("_")) {
    return true;
  }
  const lower = name.toLowerCase();
  return (
    lower.endsWith(".d.ts") ||
    lower.endsWith(".test.ts") ||
    lower.endsWith(".test.mts") ||
    lower.endsWith(".test.mjs") ||
    lower.endsWith(".test.js") ||
    lower.endsWith(".spec.ts") ||
    lower.endsWith(".spec.mts") ||
    lower.endsWith(".spec.mjs") ||
    lower.endsWith(".spec.js")
  );
}

function isSupportedPluginFile(name: string): string | undefined {
  if (isIgnoredEntryName(name)) {
    return undefined;
  }
  const ext = extname(name).toLowerCase();
  return (SUPPORTED_EXTS as readonly string[]).includes(ext) ? ext : undefined;
}

function assertInsideRoot(realRoot: string, realTarget: string, rawDir: string): void {
  if (!isInsideRoot(realRoot, realTarget)) {
    throw new Error(`自动发现目录 '${rawDir}' 超出工作区根目录边界`);
  }
}

export async function scanLocalPluginFiles(options: {
  rootDir: string;
  dirs?: readonly string[] | undefined;
}): Promise<{
  scannedDirs: string[];
  candidates: DiscoveredPluginCandidate[];
}> {
  const realRoot = await realpath(options.rootDir);
  const dirs = options.dirs && options.dirs.length > 0 ? options.dirs : [".lineda/plugins"];
  const scannedDirs: string[] = [];
  const candidates: DiscoveredPluginCandidate[] = [];
  const seenAbsPaths = new Set<string>();

  for (const rawDir of dirs) {
    const absDir = resolve(realRoot, rawDir);
    let realDir: string;
    try {
      realDir = await realpath(absDir);
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") {
        continue;
      }
      throw err;
    }

    assertInsideRoot(realRoot, realDir, rawDir);
    scannedDirs.push(relative(realRoot, realDir).replace(/\\/g, "/") || ".");

    const entries = await readdir(realDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (isIgnoredEntryName(entry.name)) {
        continue;
      }

      if (entry.isFile() || entry.isSymbolicLink()) {
        const ext = isSupportedPluginFile(entry.name);
        if (!ext) {
          continue;
        }
        const absPath = resolve(realDir, entry.name);
        let realEntry: string;
        try {
          realEntry = await realpath(absPath);
        } catch {
          continue;
        }
        if (!isInsideRoot(realRoot, realEntry)) {
          continue;
        }
        if (seenAbsPaths.has(realEntry)) {
          continue;
        }
        seenAbsPaths.add(realEntry);
        candidates.push({
          fallbackId: basename(entry.name, ext),
          absPath: realEntry,
          relPath: relative(realRoot, realEntry).replace(/\\/g, "/"),
          dir: rawDir
        });
        continue;
      }

      if (entry.isDirectory()) {
        const subDir = resolve(realDir, entry.name);
        for (const ext of SUPPORTED_EXTS) {
          const indexPath = resolve(subDir, `index${ext}`);
          try {
            await access(indexPath);
            const realEntry = await realpath(indexPath);
            if (!isInsideRoot(realRoot, realEntry)) {
              break;
            }
            if (!seenAbsPaths.has(realEntry)) {
              seenAbsPaths.add(realEntry);
              candidates.push({
                fallbackId: entry.name,
                absPath: realEntry,
                relPath: relative(realRoot, realEntry).replace(/\\/g, "/"),
                dir: rawDir
              });
            }
            break;
          } catch {
            // 尝试下一个扩展名
          }
        }
      }
    }
  }

  return { scannedDirs, candidates };
}

export async function loadExternalPluginModule(
  absPath: string,
  fallbackId: string,
  bustCache = false
): Promise<PluginDefinition<unknown>> {
  const baseUrl = pathToFileURL(absPath).href;
  const modUrl = bustCache
    ? `${baseUrl}?t=${Date.now()}_${++moduleReloadNonce}`
    : baseUrl;
  const mod = (await import(modUrl)) as Record<string, unknown>;
  return adaptPluginModule(mod, fallbackId);
}

export async function loadDisabledPluginIds(
  stateFilePath: string,
  onWarning?: (message: string) => void
): Promise<Set<string>> {
  try {
    const raw = await readFile(stateFilePath, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray((parsed as { disabled?: unknown }).disabled)
    ) {
      const ids = (parsed as { disabled: unknown[] }).disabled.filter(
        (item): item is string => typeof item === "string" && item.trim() !== ""
      );
      return new Set(ids);
    }
    return new Set();
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return new Set();
    }
    const msg = err instanceof Error ? err.message : String(err);
    onWarning?.(`读取插件状态文件 '${stateFilePath}' 失败，已回退为空状态: ${msg}`);
    return new Set();
  }
}

export async function saveDisabledPluginIds(
  stateFilePath: string,
  disabledIds: ReadonlySet<string>
): Promise<void> {
  await mkdir(dirname(stateFilePath), { recursive: true });
  const payload = {
    version: 1,
    disabled: Array.from(disabledIds).sort((a, b) => a.localeCompare(b))
  };
  await writeFile(stateFilePath, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
}
