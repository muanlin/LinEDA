import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { appendFile, copyFile, cp, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { UpdateRelease } from "./releases.ts";

const run = promisify(execFile);
const ENTRY = "dist/bin/lineda.js";
const SOURCE_ENTRY = "bin/lineda.ts";

export interface InstallUpdate {
  readonly appRoot: string;
  readonly installedVersion: string;
  readonly archive: string;
  readonly release: UpdateRelease;
}

export interface InstallFrameworkUpdate {
  readonly kind: "framework";
  readonly appRoot: string;
  readonly installedVersion: string;
  readonly installedFrameworkVersion: string;
  readonly frameworkVersion: string;
  readonly archive: string;
  readonly sha256: string;
}

type ScheduledUpdate = InstallUpdate | InstallFrameworkUpdate;

export function installedPrefix(appRoot: string): string | undefined {
  const parent = dirname(appRoot);
  if (basename(appRoot) !== "lineda" || basename(parent) !== "node_modules") return undefined;
  const globalRoot = dirname(parent);
  if (process.platform !== "win32" && basename(globalRoot) !== "lib") return undefined;
  const prefix = process.platform === "win32" ? globalRoot : dirname(globalRoot);
  const shim = process.platform === "win32" ? join(prefix, "lineda.cmd") : join(prefix, "bin", "lineda");
  return existsSync(shim) ? prefix : undefined;
}

export async function npmCli(): Promise<string> {
  const candidates = [
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")
  ];
  for (const dir of (process.env["PATH"] ?? "").split(delimiter).filter(Boolean)) {
    if (process.platform === "win32") candidates.push(join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
    else {
      const candidate = await realpath(join(dir, "npm")).catch(() => undefined);
      if (candidate && basename(candidate) === "npm-cli.js") candidates.push(candidate);
    }
  }
  const path = candidates.find(existsSync);
  if (!path) throw new Error("未找到当前 Node.js 的 npm-cli.js");
  return path;
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (const wait of [0, 100, 300, 700, 1500]) {
    if (wait) await delay(wait);
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (wait === 1500 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function checkPackage(app: string, workDir: string, release: Pick<UpdateRelease, "version" | "lincodeVersion">, source = false): Promise<void> {
  const meta: { name?: unknown; version?: unknown; bin?: { lineda?: unknown } } =
    JSON.parse(await readFile(join(app, "package.json"), "utf8"));
  const runtime: { name?: unknown; version?: unknown } = JSON.parse(await readFile(join(app, "node_modules/lincode/package.json"), "utf8"));
  if (meta.name !== "lineda" || meta.version !== release.version || runtime.name !== "lincode" || runtime.version !== release.lincodeVersion ||
      (meta.bin?.lineda !== ENTRY && meta.bin?.lineda !== `./${ENTRY}`)) {
    throw new Error("安装包入口、版本或内置 LinCode 与更新清单不匹配");
  }
  const entry = source ? ["--conditions=lineda-source", join(app, SOURCE_ENTRY)] : [join(app, ENTRY)];
  const options = { cwd: workDir, timeout: 20_000, windowsHide: true };
  const banner = await run(process.execPath, [...entry, "--version"], options);
  if (banner.stdout.trim() !== `LinEDA v${release.version} (LinCode runtime v${release.lincodeVersion})`) {
    throw new Error("更新后的版本横幅与发布清单不匹配");
  }
  const result = await run(process.execPath, [...entry,
    "--config", join(app, "configs", "eda-mock-tui.yaml"), "--no-local-config", "--no-update-check", "--print", "你好"
  ], { ...options, env: { ...process.env, LINEDA_DEFAULT_PROFILE: "mock" } });
  if (!result.stdout.includes("已就绪 LinEDA")) throw new Error("更新后 Mock 启动检查失败");
}

export async function installUpdate(update: InstallUpdate): Promise<void> {
  const appRoot = await realpath(update.appRoot);
  if (!installedPrefix(appRoot)) throw new Error("只支持替换已验证的 npm 全局 LinEDA 安装，源码目录请通过 Git 更新");
  if (update.release.compatibility?.windows !== true || update.release.compatibility.linux !== true) {
    throw new Error("LinEDA 安装包缺少 Windows 和 Linux 兼容验收记录");
  }
  if (Number(process.versions.node.split(".")[0]) < update.release.minNodeMajor) {
    throw new Error(`新版需要 Node.js ${update.release.minNodeMajor} 或更高版本`);
  }
  if (createHash("sha256").update(await readFile(update.archive)).digest("hex") !== update.release.sha256) {
    throw new Error("安装包 SHA-256 校验失败");
  }
  const parent = dirname(appRoot);
  const lockPath = join(parent, ".lineda-update.lock");
  const lock = await open(lockPath, "wx").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new Error("已有 LinEDA 更新进程占用该 npm 前缀");
    throw error;
  });
  let stage: string | undefined;
  let keepBackup = false;
  try {
    const current: { name?: unknown; version?: unknown } = JSON.parse(await readFile(join(appRoot, "package.json"), "utf8"));
    if (current.name !== "lineda" || current.version !== update.installedVersion) {
      throw new Error("安装位置或原版本已变化，请重新检查更新");
    }
    stage = await mkdtemp(join(parent, ".lineda-stage-"));
    const stagingPrefix = join(stage, "prefix");
    await run(process.execPath, [await npmCli(), "install", "--global", "--prefix", stagingPrefix,
      "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", join(stage, "npm-cache"),
      update.archive], { cwd: stage, timeout: 180_000, windowsHide: true });
    const stagedApp = join(stagingPrefix, ...(process.platform === "win32" ? [] : ["lib"]), "node_modules", "lineda");
    await checkPackage(stagedApp, stage, update.release);
    const packagedOutput = await lstat(join(stagedApp, "output")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (packagedOutput) throw new Error("LinEDA 安装包包含用户工程目录 output，已中止更新");
    await copyFile(join(appRoot, ".env"), join(stagedApp, ".env"), constants.COPYFILE_EXCL)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });

    const backup = join(stage, "previous");
    await renameWithRetry(appRoot, backup);
    let newInstalled = false;
    try {
      await renameWithRetry(stagedApp, appRoot);
      newInstalled = true;
      await checkPackage(appRoot, stage, update.release);
      const savedOutput = join(backup, "output");
      const existingOutput = await lstat(savedOutput).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (existingOutput) await renameWithRetry(savedOutput, join(appRoot, "output"));
    } catch (error) {
      try {
        if (newInstalled) await renameWithRetry(appRoot, join(stage, "failed"));
        await renameWithRetry(backup, appRoot);
      } catch (rollbackError) {
        keepBackup = true;
        throw new Error(`升级和回滚失败，旧包保留于 ${backup}。${messageOf(error)}；${messageOf(rollbackError)}`);
      }
      throw new Error(`升级失败，已恢复 LinEDA v${update.installedVersion}。${messageOf(error)}`);
    }
  } finally {
    await lock.close();
    await rm(lockPath, { force: true });
    if (stage && !keepBackup) await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

export async function installFrameworkUpdate(update: InstallFrameworkUpdate): Promise<void> {
  const app = await realpath(update.appRoot);
  const source = !installedPrefix(app);
  if (source && !existsSync(join(app, SOURCE_ENTRY))) throw new Error("无法识别 LinEDA 源码目录或全局安装");
  if (!/^\d+\.\d+\.\d+$/.test(update.frameworkVersion)) throw new Error("无效的 LinCode 正式版本");
  if (createHash("sha256").update(await readFile(update.archive)).digest("hex") !== update.sha256) {
    throw new Error("LinCode 候选包 SHA-256 校验失败");
  }
  const stagingRoot = source ? app : dirname(app);
  const lockPath = join(stagingRoot, ".lineda-update.lock");
  const lock = await open(lockPath, "wx");
  let stage: string | undefined;
  let keepBackup = false;
  const undo: (() => Promise<void>)[] = [];
  try {
    const appPackage = join(app, "package.json");
    const appLock = join(app, "package-lock.json");
    const oldPackage = await readFile(appPackage, "utf8");
    const sourceLock = source ? await readFile(appLock, "utf8") : undefined;
    const packageMeta: { name?: unknown; version?: unknown; dependencies?: Record<string, unknown> } = JSON.parse(oldPackage);
    const runtime = join(app, "node_modules", "lincode");
    const oldRuntime: { name?: unknown; version?: unknown } = JSON.parse(await readFile(join(runtime, "package.json"), "utf8"));
    if (packageMeta.name !== "lineda" || packageMeta.version !== update.installedVersion ||
        oldRuntime.name !== "lincode" || oldRuntime.version !== update.installedFrameworkVersion ||
        update.frameworkVersion === oldRuntime.version) throw new Error("安装位置或版本已变化，请重新检查");
    if (sourceLock !== undefined) {
      const dependency = packageMeta.dependencies?.["lincode"];
      const lock: { packages?: Record<string, { dependencies?: Record<string, unknown>; version?: unknown; resolved?: unknown }> } =
        JSON.parse(sourceLock);
      const lockedRuntime = lock.packages?.["node_modules/lincode"];
      // 本地临时构建包可以带后缀；以 npm 锁定的路径和版本为准，不从文件名推断版本。
      if (typeof dependency !== "string" || !/^file:deps\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.tgz$/.test(dependency) ||
          lock.packages?.[""]?.dependencies?.["lincode"] !== dependency ||
          lockedRuntime?.resolved !== dependency || lockedRuntime?.version !== oldRuntime.version ||
          !existsSync(join(app, dependency.slice("file:".length)))) {
        throw new Error("项目的 LinCode 依赖声明、锁文件或已安装版本不一致，或本地依赖包缺失，请先同步依赖");
      }
    }

    stage = await mkdtemp(join(stagingRoot, ".lineda-framework-stage-"));
    const probe = join(stage, "probe");
    await mkdir(probe);
    const npm = await npmCli();
    const cache = join(dirname(update.archive), "npm-cache");
    const npmFlags = ["--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", cache];
    await run(process.execPath, [npm, "install", "--prefix", probe, "--no-save", "--install-strategy", "nested",
      ...npmFlags, update.archive], { cwd: stage, timeout: 120_000, windowsHide: true });
    for (const name of ["configs", "vendor", ...(source ? ["bin", "src"] : ["dist"])]) {
      await cp(join(app, name), join(probe, name), { recursive: true });
    }
    const probePackage = join(probe, "package.json");
    await writeFile(probePackage, oldPackage);
    const expected = { version: update.installedVersion, lincodeVersion: update.frameworkVersion };
    await checkPackage(probe, stage, expected, source);

    if (sourceLock !== undefined) {
      const archiveName = `lincode-${update.frameworkVersion}.tgz`;
      const targetArchive = join(app, "deps", archiveName);
      await mkdir(join(probe, "deps"));
      await copyFile(update.archive, join(probe, "deps", archiveName));
      const deps = { ...packageMeta.dependencies, lincode: `file:deps/${archiveName}` };
      await writeFile(probePackage, JSON.stringify({ ...packageMeta, dependencies: deps }, null, 2) + "\n");
      const probeLock = join(probe, "package-lock.json");
      await writeFile(probeLock, sourceLock);
      await run(process.execPath, [npm, "install", "--package-lock-only", ...npmFlags], { cwd: probe, timeout: 120_000, windowsHide: true });
      if (await readFile(appPackage, "utf8") !== oldPackage || await readFile(appLock, "utf8") !== sourceLock) {
        throw new Error("项目依赖文件在验收期间已变化，请重新检查");
      }
      try {
        await copyFile(update.archive, targetArchive, constants.COPYFILE_EXCL);
        undo.push(() => rm(targetArchive, { force: true }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" ||
            createHash("sha256").update(await readFile(targetArchive)).digest("hex") !== update.sha256) throw error;
      }
      await replace(probePackage, appPackage, join(stage, "previous-package.json"));
      await replace(probeLock, appLock, join(stage, "previous-package-lock.json"));
    }
    await replace(join(probe, "node_modules", "lincode"), runtime, join(stage, "previous-lincode"));
    await checkPackage(app, stage, expected, source);
  } catch (error) {
    const failures: string[] = [];
    for (const restore of undo.reverse()) {
      try { await restore(); } catch (rollbackError) { failures.push(messageOf(rollbackError)); }
    }
    if (failures.length > 0) {
      keepBackup = true;
      throw new Error(`框架更新失败，回滚未完成，备份保留在 ${stage}。${messageOf(error)}。${failures.join("；")}`);
    }
    throw new Error(`框架更新未生效，保留原 LinCode v${update.installedFrameworkVersion}。${messageOf(error)}`);
  } finally {
    await lock.close();
    await rm(lockPath, { force: true }).catch(() => {});
    if (stage && !keepBackup) await rm(stage, { recursive: true, force: true }).catch(() => {});
  }

  async function replace(candidate: string, target: string, backup: string): Promise<void> {
    await renameWithRetry(target, backup);
    let moved = false;
    undo.push(async () => {
      if (moved) await renameWithRetry(target, candidate);
      await renameWithRetry(backup, target);
    });
    await renameWithRetry(candidate, target);
    moved = true;
  }
}

export async function scheduleInstall(update: ScheduledUpdate): Promise<string> {
  if (!("kind" in update) && !installedPrefix(update.appRoot)) throw new Error("整包更新适用于全局安装");
  const stage = dirname(update.archive);
  const source = fileURLToPath(import.meta.url);
  const worker = join(stage, source.endsWith(".ts") ? "install.ts" : "install.mjs");
  const log = join(stage, "update.log");
  await copyFile(source, worker);
  await writeFile(log, "等待 LinEDA 退出后开始离线验收和安装。\n");
  const child = spawn(process.execPath, [worker, "--install-worker", JSON.stringify(update), String(process.pid), log], {
    cwd: tmpdir(), detached: true, stdio: "ignore", windowsHide: true
  });
  await new Promise<void>((done, reject) => { child.once("spawn", done); child.once("error", reject); });
  child.unref();
  return log;
}

async function workerMain(): Promise<void> {
  const update: ScheduledUpdate = JSON.parse(process.argv[3] ?? "");
  const parent = Number(process.argv[4]);
  const log = process.argv[5]!;
  try {
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        process.kill(parent, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
        throw error;
      }
      if (Date.now() >= deadline) throw new Error("原 LinEDA 会话未退出，安装未开始");
      await delay(250);
    }
    await appendFile(log, "LinEDA 已退出，正在离线验收并安装。\n");
    if ("kind" in update) {
      await installFrameworkUpdate(update);
      await appendFile(log, `已升级 LinCode 到 v${update.frameworkVersion}，LinEDA 保持 v${update.installedVersion}\n`);
    } else {
      await installUpdate(update);
      await appendFile(log, `已升级到 LinEDA v${update.release.version}，内置 LinCode v${update.release.lincodeVersion}\n`);
    }
  } catch (error) {
    process.exitCode = 1;
    await appendFile(log, `${messageOf(error)}\n`);
  } finally {
    await rm(update.archive, { force: true }).catch(() => {});
  }
}

if (process.argv[2] === "--install-worker" && resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  void workerMain().catch(() => { process.exitCode = 1; });
}
