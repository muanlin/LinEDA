/**
 * LinEDA - 零依赖 npm 插件包名合法性校验
 */

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

export function assertValidNpmPackageName(packageName: string): void {
  if (
    !NPM_PACKAGE_NAME_RE.test(packageName) ||
    packageName.includes("..") ||
    packageName.startsWith("file:") ||
    packageName.startsWith("http:") ||
    packageName.startsWith("https:")
  ) {
    throw new Error(`非法 npm 插件包名: '${packageName}'`);
  }
}
