/**
 * LinEDA - EDA 域零依赖包根定位工具
 *
 * 以 LinEDA 自身模块 URL 定位官方 Skill 资产等随包资源，
 * 同时兼容源码直跑（`src/eda/...`）与编译产物（`dist/src/eda/...`、`dist/bin/...`）。
 * 不依赖宿主框架内部文件，供独立 LinCode 宿主装配时同样可用。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
 */
export function resolveLinEdaPackageRoot(fromMetaUrl: string): string {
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