import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const VALID_TIERS = new Set(["readonly", "workspace-write", "exec", "network", "full"]);

function isApiVersionCompatible(declared, host = "1.0") {
  if (typeof declared !== "string") return false;
  const dm = /^(\d+)\.(\d+)$/.exec(declared.trim());
  const hm = /^(\d+)\.(\d+)$/.exec(host.trim());
  if (!dm || !hm) return false;
  return Number(dm[1]) === Number(hm[1]) && Number(dm[2]) <= Number(hm[2]);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidPluginExport(mod) {
  if (!isRecord(mod)) {
    return false;
  }
  const candidates = [mod.default, mod.plugin, mod];
  for (const item of candidates) {
    if (isRecord(item)) {
      if (typeof item.id === "string" && typeof item.activate === "function") {
        return true;
      }
      if (typeof item.apply === "function") {
        return true;
      }
    }
    if (typeof item === "function") {
      try {
        const created = item();
        if (
          isRecord(created) &&
          ((typeof created.id === "string" && typeof created.activate === "function") ||
            typeof created.apply === "function")
        ) {
          return true;
        }
      } catch {
        // 工厂函数需要参数时忽略
      }
    }
  }
  if (typeof mod.createPlugin === "function") {
    try {
      const created = mod.createPlugin();
      if (
        isRecord(created) &&
        ((typeof created.id === "string" && typeof created.activate === "function") ||
          typeof created.apply === "function")
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export async function verifyPluginPackage(pkgDir) {
  const absDir = resolve(pkgDir);
  const pkgJsonPath = resolve(absDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`缺少 package.json: ${pkgJsonPath}`);
  }

  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  } catch (err) {
    throw new Error(`package.json 解析失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!isRecord(pkg)) {
    throw new Error("package.json 根节点必须是对象");
  }
  if (typeof pkg.name !== "string" || pkg.name.trim() === "") {
    throw new Error("package.json 缺少有效的 name 字段");
  }
  if (typeof pkg.version !== "string" || pkg.version.trim() === "") {
    throw new Error("package.json 缺少有效的 version 字段");
  }
  if (pkg.type !== "module") {
    throw new Error(`LinEDA 插件包必须设置 "type": "module"，当前为 ${String(pkg.type)}`);
  }

  const manifest = pkg.lincode;
  if (!isRecord(manifest)) {
    throw new Error("package.json 缺少 lincode 插件清单字段");
  }
  if (!isApiVersionCompatible(manifest.apiVersion)) {
    throw new Error(`不支持的 lincode.apiVersion: ${String(manifest.apiVersion)}（要求 '1.0'）`);
  }
  if (!VALID_TIERS.has(manifest.permissionTier)) {
    throw new Error(
      `非法的 lincode.permissionTier: ${String(manifest.permissionTier)}（可选: readonly / workspace-write / exec / network / full）`
    );
  }

  // 单入口包：lincode.entry 或 main；多入口应用包：exports 中的插件子路径（*/plugins/*）
  let entryRels;
  const singleEntry =
    typeof manifest.entry === "string" && manifest.entry.trim() !== ""
      ? manifest.entry.trim()
      : typeof pkg.main === "string" && pkg.main.trim() !== ""
        ? pkg.main.trim()
        : undefined;
  if (singleEntry) {
    entryRels = [singleEntry];
  } else {
    entryRels = [];
    if (isRecord(pkg.exports)) {
      for (const [subpath, target] of Object.entries(pkg.exports)) {
        if (!subpath.includes("/plugins/")) continue;
        const file = typeof target === "string" ? target : isRecord(target) ? target.default : undefined;
        if (typeof file === "string" && file.trim() !== "") entryRels.push(file.trim());
      }
    }
    if (entryRels.length === 0) {
      throw new Error("缺少 lincode.entry / main 入口，且 exports 中无插件子路径（*/plugins/*）");
    }
  }

  for (const entryRel of entryRels) {
    const entryAbs = resolve(absDir, entryRel);
    const relToRoot = relative(absDir, entryAbs);
    if (relToRoot.startsWith("..") || isAbsolute(relToRoot)) {
      throw new Error(`插件入口路径越界: ${entryRel}`);
    }
    if (!existsSync(entryAbs)) {
      throw new Error(`插件入口文件不存在: ${entryAbs}`);
    }
    const realRoot = realpathSync(absDir);
    const realEntry = realpathSync(entryAbs);
    const realRel = relative(realRoot, realEntry);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      throw new Error(`插件入口符号链接越界: ${entryRel}`);
    }
  }

  // 发布目录禁止携带敏感环境文件；源码仓库形态（含 .gitignore，.env 已被忽略）跳过
  if (!existsSync(resolve(absDir, ".gitignore"))) {
    for (const fileName of readdirSync(absDir)) {
      if (fileName === ".env" || (fileName.startsWith(".env.") && fileName !== ".env.example")) {
        throw new Error(`检测到敏感环境文件 '${fileName}'，禁止包含在插件发布目录中`);
      }
    }
  }

  for (const entryRel of entryRels) {
    const entryAbs = resolve(absDir, entryRel);
    try {
      const mod = await import(`${pathToFileURL(entryAbs).href}?v=${Date.now()}`);
      if (!isValidPluginExport(mod)) {
        throw new Error(`入口模块 '${entryRel}' 未导出合法的 LinCode PluginDefinition 或 DSH apply 插件`);
      }
    } catch (err) {
      const isPeerLincodeMissing =
        err instanceof Error &&
        "code" in err &&
        err.code === "ERR_MODULE_NOT_FOUND" &&
        err.message.includes("package 'lincode'");
      if (!isPeerLincodeMissing) {
        throw err;
      }
      const source = readFileSync(entryAbs, "utf8");
      const hasExport =
        /\bexport\s+default\b/.test(source) ||
        /\bexport\s+(?:async\s+)?function\s+(?:apply|createPlugin)\b/.test(source) ||
        /\bexport\s+(?:const|let)\s+(?:plugin|apply|createPlugin)\b/.test(source);
      if (!hasExport) {
        throw new Error(`入口模块 '${entryRel}' 未导出合法的 LinCode PluginDefinition 或 DSH apply 插件`);
      }
    }
  }

  return {
    name: pkg.name,
    version: pkg.version,
    pluginId: typeof manifest.pluginId === "string" ? manifest.pluginId : pkg.name,
    permissionTier: manifest.permissionTier,
    entry: entryRels.join(", ")
  };
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const targets = process.argv.slice(2);
  if (targets.length === 0) {
    console.error("用法: node scripts/verify-plugin-pkg.mjs <plugin-dir> [...]");
    process.exit(1);
  }
  for (const dir of targets) {
    try {
      const info = await verifyPluginPackage(dir);
      console.log(
        `[plugin:check] OK ${info.name}@${info.version} (id=${info.pluginId}, tier=${info.permissionTier}, entry=${info.entry})`
      );
    } catch (err) {
      console.error(
        `[plugin:check] FAIL ${dir}: ${err instanceof Error ? err.message : String(err)}`
      );
      process.exit(1);
    }
  }
}
