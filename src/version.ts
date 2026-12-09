/**
 * LinEDA - 产品版本号统一读取入口
 *
 * 从根目录 package.json 读取 version，确保 --version、欢迎页与诊断界面版本始终同步。
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveLinEdaPackageRoot } from "./eda/shared/package-root.ts";

function readPackageVersion(): string {
  const pkgPath = resolve(resolveLinEdaPackageRoot(import.meta.url), "package.json");
  try {
    const raw = readFileSync(pkgPath, "utf-8");
    const pkg = JSON.parse(raw) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim() !== "") {
      return pkg.version.trim();
    }
  } catch {
    // 兜底返回未知版本，避免初始化阶段阻断启动
  }
  return "0.0.0-unknown";
}

export const APP_VERSION = readPackageVersion();