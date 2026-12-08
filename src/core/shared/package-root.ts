/**
 * LinEDA - 零依赖包根目录与 SDK 入口定位工具
 *
 * 同时兼容源码直跑（`src/...`）与 TypeScript 编译产物（`dist/src/...`、`dist/bin/...`），
 * 避免硬编码固定层级 `..` 导致编译后路径解析断裂。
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

/**
 * 定位当前运行环境对应的 LinEDA SDK 入口绝对路径：
 * 源码态优先返回 `src/sdk.ts`，打包/编译产物态回退至 `dist/src/sdk.js`。
 */
export function resolveLinEdaSdkPath(fromMetaUrl: string): string {
  const pkgRoot = resolveLinEdaPackageRoot(fromMetaUrl);
  const srcSdk = resolve(pkgRoot, "src", "sdk.ts");
  if (existsSync(srcSdk)) {
    return srcSdk;
  }
  return resolve(pkgRoot, "dist", "src", "sdk.js");
}
