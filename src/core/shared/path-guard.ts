/**
 * LinEDA - 共享路径安全守卫 (path-guard)
 *
 * 统一处理：
 * 1. 空字节、Windows UNC 路径 (`\\server\share`)、跨盘符绝对路径
 * 2. `../` 相对跳转越界
 * 3. 符号链接 / Junction 逃逸（对已存在路径或其最近祖先目录做 realpath 校验）
 * 4. 敏感路径拦截（`.env`、`.env.*`（不含 `.env.example`）、`.git/`）
 *
 * 注意：应用层路径校验不能替代操作系统/容器沙箱，面对同进程恶意代码或外部并发替换不构成强隔离。
 */

import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

export function isInsideRoot(realRoot: string, target: string): boolean {
  const rel = relative(realRoot, target);
  if (rel === "") {
    return true;
  }
  return (
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

export function isSensitivePath(realRoot: string, target: string): boolean {
  const rel = relative(realRoot, target).replace(/\\/g, "/");
  const segments = rel.split("/").filter(Boolean);
  if (segments.some((s) => s.toLowerCase() === ".git" || s.toLowerCase() === ".ssh")) {
    return true;
  }
  const file = basename(target).toLowerCase();
  if (file === ".env" || file === ".npmrc" || (file.startsWith(".env.") && file !== ".env.example")) {
    return true;
  }
  return false;
}

function assertBasicPathValid(userPath: string): void {
  if (userPath.includes("\0")) {
    throw new Error("路径非法: 包含空字节");
  }
  if (userPath.startsWith("\\\\") || userPath.startsWith("//")) {
    throw new Error(`权限拒绝: 不允许访问网络 UNC 路径 '${userPath}'`);
  }
}

/**
 * 校验已存在的目标路径（用于 read_file / list_files）
 */
export async function resolveSafeExistingPath(
  rootDir: string,
  userPath: string
): Promise<string> {
  assertBasicPathValid(userPath);
  const resolvedRoot = resolve(rootDir);
  const realRoot = await realpath(resolvedRoot);
  const candidate = resolve(realRoot, userPath);

  // 允许与未展开别名（如 Windows 8.3 短路径 RUNNER~1）一致的前缀进入 realpath 终审
  if (!isInsideRoot(realRoot, candidate) && !isInsideRoot(resolvedRoot, candidate)) {
    throw new Error(`权限拒绝: 路径 '${userPath}' 超出允许的工作目录`);
  }

  const realTarget = await realpath(candidate);
  if (!isInsideRoot(realRoot, realTarget)) {
    throw new Error(`权限拒绝: 符号链接目标 '${userPath}' 超出允许的工作目录`);
  }

  if (isSensitivePath(realRoot, realTarget)) {
    throw new Error(`权限拒绝: 禁止访问敏感路径 '${userPath}'`);
  }

  return realTarget;
}

/**
 * 校验待写入的目标路径（目标文件可能尚未存在，沿最近已存在的祖先目录做 realpath 校验）
 */
export async function resolveSafeWritePath(
  rootDir: string,
  userPath: string
): Promise<string> {
  assertBasicPathValid(userPath);
  const resolvedRoot = resolve(rootDir);
  const realRoot = await realpath(resolvedRoot);
  const candidate = resolve(realRoot, userPath);

  // 允许与未展开别名（如 Windows 8.3 短路径 RUNNER~1）一致的前缀进入 realpath 终审
  if (!isInsideRoot(realRoot, candidate) && !isInsideRoot(resolvedRoot, candidate)) {
    throw new Error(`权限拒绝: 路径 '${userPath}' 超出允许的工作目录`);
  }

  // 向上寻找最近已存在的祖先目录并做 realpath，防止通过符号链接目录写入外部
  let probe = candidate;
  const missingSegments: string[] = [];
  while (true) {
    try {
      const realProbe = await realpath(probe);
      if (!isInsideRoot(realRoot, realProbe)) {
        throw new Error(`权限拒绝: 符号链接目标 '${userPath}' 超出允许的工作目录`);
      }
      const finalTarget = resolve(realProbe, ...missingSegments.reverse());
      if (!isInsideRoot(realRoot, finalTarget)) {
        throw new Error(`权限拒绝: 路径 '${userPath}' 超出允许的工作目录`);
      }
      if (isSensitivePath(realRoot, finalTarget)) {
        throw new Error(`权限拒绝: 禁止写入敏感路径 '${userPath}'`);
      }
      return finalTarget;
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err ? (err as NodeJS.ErrnoException).code : undefined;
      if (code !== "ENOENT") {
        throw err;
      }
      const parent = dirname(probe);
      if (parent === probe) {
        throw new Error(`权限拒绝: 无法解析路径 '${userPath}'`);
      }
      missingSegments.push(basename(probe));
      probe = parent;
    }
  }
}
