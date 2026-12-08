/**
 * LinEDA - 声明式插件市场清单解析器 (只读)
 *
 * 读取本地配置的 JSON/YAML 市场清单文件，探测本地 node_modules 安装状态与 apiVersion 兼容性。
 */

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, resolve } from "node:path";
import {
  PLUGIN_PERMISSION_TIER_RANK,
  type PluginMarketCatalogEntry,
  type PluginPermissionTier
} from "../contracts/services.ts";
import { assertValidNpmPackageName } from "../core/shared/npm-name.ts";
import { resolveSafeExistingPath } from "../core/shared/path-guard.ts";
import { parseYaml } from "../core/shared/yaml-parser.ts";
import { isApiVersionCompatible } from "./package-loader.ts";

export async function loadPluginMarketCatalog(
  rootDir: string,
  manifestPaths: readonly string[]
): Promise<PluginMarketCatalogEntry[]> {
  const entries: PluginMarketCatalogEntry[] = [];
  const req = createRequire(resolve(rootDir, "package.json"));

  for (const rawPath of manifestPaths) {
    const safePath = await resolveSafeExistingPath(rootDir, rawPath);
    const content = await readFile(safePath, "utf-8");
    const ext = extname(safePath).toLowerCase();
    const parsed: unknown =
      ext === ".yaml" || ext === ".yml" ? parseYaml(content) : JSON.parse(content);

    if (typeof parsed !== "object" || parsed === null) {
      throw new Error(`插件市场清单 '${rawPath}' 根节点必须是对象`);
    }
    const list = (parsed as { plugins?: unknown }).plugins;
    if (!Array.isArray(list)) {
      throw new Error(`插件市场清单 '${rawPath}' 必须包含 plugins 数组`);
    }

    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const r = item as Record<string, unknown>;
      const id = typeof r["id"] === "string" ? r["id"].trim() : "";
      const packageName = typeof r["packageName"] === "string" ? r["packageName"].trim() : "";
      if (!id || !packageName) continue;
      assertValidNpmPackageName(packageName);

      const version = typeof r["version"] === "string" ? r["version"] : "0.0.0";
      const apiVersion = typeof r["apiVersion"] === "string" ? r["apiVersion"] : "1.0";
      const tierRaw = r["permissionTier"];
      const permissionTier: PluginPermissionTier =
        typeof tierRaw === "string" && Object.hasOwn(PLUGIN_PERMISSION_TIER_RANK, tierRaw)
          ? (tierRaw as PluginPermissionTier)
          : "workspace-write";
      const description = typeof r["description"] === "string" ? r["description"] : "";
      const tags = Array.isArray(r["tags"])
        ? r["tags"].filter((t): t is string => typeof t === "string")
        : undefined;

      let installed = false;
      let installedVersion: string | undefined;
      try {
        const pkgJsonPath = req.resolve(`${packageName}/package.json`);
        const pkgRaw = JSON.parse(await readFile(pkgJsonPath, "utf-8")) as { version?: unknown };
        installed = true;
        installedVersion = typeof pkgRaw.version === "string" ? pkgRaw.version : undefined;
      } catch {
        installed = false;
      }

      const compatible = isApiVersionCompatible(apiVersion);
      entries.push({
        id,
        packageName,
        version,
        apiVersion,
        permissionTier,
        description,
        tags,
        installed,
        installedVersion,
        compatible,
        compatibilityIssue: compatible ? undefined : `apiVersion '${apiVersion}' 与当前宿主不兼容`
      });
    }
  }

  return entries;
}
