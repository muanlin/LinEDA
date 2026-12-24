/**
 * LinEDA - EDA 域零依赖包根定位工具
 *
 * 以 LinEDA 自身模块 URL 定位官方 Skill 资产等随包资源，
 * 同时兼容源码直跑（`src/eda/...`）与编译产物（`dist/src/eda/...`、`dist/bin/...`）。
 * 不依赖宿主框架内部文件，供独立 LinCode 宿主装配时同样可用。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as nodeSea from "node:sea";
import { fileURLToPath } from "node:url";

interface SeaRuntimeLike {
  isSea?: () => boolean;
}

export function isSeaExecutable(): boolean {
  try {
    const api = nodeSea as unknown as SeaRuntimeLike;
    return typeof api.isSea === "function" && api.isSea() === true;
  } catch {
    return false;
  }
}

function readPackageName(pkgPath: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf-8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "name" in parsed &&
      typeof parsed.name === "string"
    ) {
      return parsed.name;
    }
  } catch {
    // 忽略损坏的中间 package.json，继续向上查找
  }
  return undefined;
}

/**
 * 从调用方模块 URL 向上探测 LinEDA 包根目录（包含 `package.json` 且 name 为 `lineda` 或首个含 package.json 的祖先目录）。
 * 在 Node.js SEA 单文件运行态返回可执行文件所在目录（用于定位同目录 `vendor/` 资产）。
 */
export function resolveLinEdaPackageRoot(fromMetaUrl: string): string {
  if (isSeaExecutable()) {
    return dirname(process.execPath);
  }
  let cursor = dirname(fileURLToPath(fromMetaUrl));
  let firstPkgDir: string | undefined;

  for (let depth = 0; depth < 6; depth += 1) {
    const pkgPath = join(cursor, "package.json");
    if (existsSync(pkgPath)) {
      firstPkgDir ??= cursor;
      if (readPackageName(pkgPath) === "lineda") {
        return cursor;
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  return firstPkgDir ?? resolve(dirname(fileURLToPath(fromMetaUrl)), "..", "..");
}