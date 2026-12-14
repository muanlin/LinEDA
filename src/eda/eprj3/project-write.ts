import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isInsideRoot, resolveSafeExistingPath, resolveSafeWritePath } from "lincode/workspace";
import { assertProjectOutputName, drawingExportDir, newProjectOutputDir, projectOutputDir } from "../shared/project-output.ts";
import { assertNotOfflineDraft, OFFLINE_DRAFT_MARKER, readDesignSnapshot, saveDesignSnapshot } from "./project-metadata.ts";
import { loadEprj3Project, summarizeLoadedProject, type LoadedEprj3Project } from "./project-loader.ts";

const pendingWrites = new Map<string, Promise<void>>();

/** Serialize local writers that refer to the same canonical project directory. */
export async function withProjectWrite<T>(projectDir: string, run: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? projectDir.toLowerCase() : projectDir;
  const previous = pendingWrites.get(key);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  pendingWrites.set(key, pending);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (pendingWrites.get(key) === pending) pendingWrites.delete(key);
  }
}

const RETRYABLE_RENAME_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_RETRY_DELAYS_MS: readonly number[] = [200, 400, 800, 1600, 3200, 5000];

function errorCodeOf(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const code = (err as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Windows 目录 rename 韧性重试：客户端无头会话关闭后句柄释放是异步的，
 * 发布紧接着 rename 暂存目录会撞锁报 EPERM（2026-12-09 mode='client' 发布失败根因）。
 * 此处按指数退避等待句柄释放；错误码不可重试或目标路径已存在时立即失败，避免掩盖真实错误。
 */
export async function renameResilient(
  from: string,
  to: string,
  renameImpl: (from: string, to: string) => Promise<void> = rename
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(from, to);
      return;
    } catch (err: unknown) {
      const code = errorCodeOf(err);
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (code === undefined || !RETRYABLE_RENAME_CODES.has(code) || delay === undefined || existsSync(to)) {
        throw err;
      }
      await new Promise((resolveSleep) => setTimeout(resolveSleep, delay));
    }
  }
}

const isProjectEntry = (name: string): boolean =>
  /\.eprj3$/i.test(name) || ["sch", "pcb", "panel"].includes(name.toLowerCase());

async function existingProjectEntries(projectDir: string, overwrite: boolean): Promise<string[]> {
  if (!existsSync(projectDir)) return [];
  const entries = (await readdir(projectDir)).filter(isProjectEntry);
  if (entries.length > 0 && !overwrite) {
    throw new Error(`目标工程已存在 '${projectDir}'：请使用客户端工具修改已有工程，或显式传 overwrite=true 重建`);
  }
  return entries;
}

async function projectSnapshot(projectDir: string, entries: readonly string[]): Promise<string> {
  const revisions: string[] = [];
  const visit = async (name: string): Promise<void> => {
    const path = join(projectDir, name);
    const stat = await lstat(path, { bigint: true });
    revisions.push(JSON.stringify([name, String(stat.ino), String(stat.size), String(stat.mtimeNs)]));
    if (stat.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) await visit(join(name, entry));
    }
  };
  for (const name of [...entries].sort()) await visit(name);
  return revisions.join("\n");
}

const PUBLISH_RECEIPT = "publish.json";

interface ClientPublishReceipt {
  readonly projectDir: string;
  readonly overwrite: boolean;
  readonly original: string;
  readonly digest: string;
}

class PublishPendingError extends Error {
  readonly stageDir: string;

  constructor(stageDir: string, cause: unknown) {
    super(
      `嘉立创客户端已保存，工程发布失败：${cause instanceof Error ? cause.message : String(cause)}。已保留暂存成果，请调用 eda_project_retry_publish(${JSON.stringify({ stageDir })}) 重试发布。`,
      { cause }
    );
    this.stageDir = stageDir;
  }
}

async function moveProjectEntry(from: string, to: string): Promise<void> {
  const present = await lstat(to).catch((err: unknown) => {
    if (errorCodeOf(err) !== "ENOENT") throw err;
    return undefined;
  });
  if (present) throw new Error(`工程发布路径已存在：${to}`);
  await renameResilient(from, to);
}

/** 只复制已落盘的工程。先在同级目录回读副本，再整体发布，避免暴露半成品。 */
export async function copyEprj3Project(workspaceRoot: string, projectDir: string, targetDir: string) {
  const root = await resolveSafeExistingPath(workspaceRoot, ".");
  const source = await resolveSafeExistingPath(root, projectDir);
  const target = await resolveSafeWritePath(root, targetDir);
  if (relative(resolve(root, projectDir), source) || relative(resolve(root, targetDir), target)) {
    throw new Error("复制工程的路径不能经过符号链接或目录联接");
  }
  assertProjectOutputName(basename(target));
  if (relative(projectOutputDir(root, target), target) || isInsideRoot(source, target)) {
    throw new Error("副本必须是源工程以外的新目录 output/<副本名>");
  }
  if (existsSync(target)) throw new Error(`副本目标已存在：${target}`);
  return withProjectWrite(source, () => withProjectWrite(target, async () => {
    if (!(await readdir(source)).some((name) => name.endsWith(".eprj3"))) {
      throw new Error("源目录下未找到 .eprj3 工程索引文件");
    }
    await mkdir(dirname(target), { recursive: true });
    const stage = await mkdtemp(join(dirname(target), ".lineda-copy-"));
    const candidate = join(stage, "project");
    try {
      await cp(source, candidate, {
        recursive: true, force: false, errorOnExist: true,
        async filter(path) {
          const entry = await lstat(path);
          if (!entry.isDirectory() && !entry.isFile()) throw new Error(`工程包含链接或非普通文件：${path}`);
          await resolveSafeExistingPath(root, path);
          return true;
        }
      });
      const loaded = await loadEprj3Project(root, candidate);
      if (!loaded.sheets.length && !loaded.pcbs.length) throw new Error("源工程缺少原理图或 PCB 文档");
      // 设计快照按工程路径和图纸内容索引；仅沿用与副本内容匹配的设计。
      const design = await readDesignSnapshot(root, { ...loaded, projectDir: source });
      const copy = { ...loaded, projectDir: target, manifestPath: join(target, basename(loaded.manifestPath)) };
      const summary = summarizeLoadedProject(copy);
      await moveProjectEntry(candidate, target);
      if (design) await saveDesignSnapshot(root, copy, design).catch(() => undefined);
      return { summary, design };
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }));
}

async function verifyPublishCandidate(workspaceRoot: string, candidate: string): Promise<void> {
  const loaded = await loadEprj3Project(workspaceRoot, candidate);
  if (loaded.sheets.length === 0 || loaded.pcbs.length === 0) {
    throw new Error("暂存工程回读失败：缺少原理图图页或 PCB 文档");
  }
}

async function projectDigest(projectDir: string): Promise<string> {
  const digest = createHash("sha256");
  const visit = async (name: string): Promise<void> => {
    const path = join(projectDir, name);
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      digest.update(JSON.stringify(["dir", name]));
      for (const entry of (await readdir(path)).sort()) await visit(join(name, entry));
    } else if (stat.isFile()) {
      const content = await readFile(path);
      digest.update(JSON.stringify(["file", name, content.length]));
      digest.update(content);
    } else {
      throw new Error(`暂存工程包含链接或非普通文件：${path}`);
    }
  };
  for (const name of (await readdir(projectDir)).filter(isProjectEntry).sort()) await visit(name);
  return digest.digest("hex");
}

async function targetEntries(projectDir: string, overwrite: boolean, clientBuild: boolean): Promise<string[]> {
  const entries = await existingProjectEntries(projectDir, overwrite);
  if (clientBuild && existsSync(join(projectDir, OFFLINE_DRAFT_MARKER))) entries.push(OFFLINE_DRAFT_MARKER);
  return entries;
}

async function replaceProjectEntries(
  workspaceRoot: string,
  projectDir: string,
  source: string,
  backup: string,
  current: readonly string[]
): Promise<LoadedEprj3Project> {
  const next = (await readdir(source)).filter(isProjectEntry);
  // 发布清单放在最后，避免新工程在图纸就位之前被客户端发现。
  next.sort((a, b) => Number(a.toLowerCase().endsWith(".eprj3")) - Number(b.toLowerCase().endsWith(".eprj3")));
  await mkdir(backup);
  const created = await mkdir(projectDir, { recursive: true });
  const backedUp: string[] = [];
  const published: string[] = [];
  try {
    for (const name of current) {
      await moveProjectEntry(join(projectDir, name), join(backup, name));
      backedUp.push(name);
    }
    for (const name of next) {
      await moveProjectEntry(join(source, name), join(projectDir, name));
      published.push(name);
    }
    // 原生目录整目录切换，交付物随旧目录备份后再归还。
    for (const kind of ["sch", "pcb"] as const) {
      const path = drawingExportDir(kind);
      const saved = join(backup, path);
      if (!existsSync(saved)) continue;
      await cp(saved, join(projectDir, path), {
        recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true,
        filter: (entry) => !/\.(?:esch2|ecfg|evar|epcb2)$/iu.test(entry)
      });
    }
    return await loadEprj3Project(workspaceRoot, projectDir);
  } catch (err: unknown) {
    const failures: unknown[] = [];
    for (const name of published.reverse()) {
      await moveProjectEntry(join(projectDir, name), join(source, name)).catch((error: unknown) => failures.push(error));
    }
    for (const name of backedUp.reverse()) {
      await moveProjectEntry(join(backup, name), join(projectDir, name)).catch((error: unknown) => failures.push(error));
    }
    if (failures.length > 0) {
      throw new AggregateError([err, ...failures], `工程发布与回滚失败，恢复文件保存在 '${dirname(backup)}'`);
    }
    if (created) await rmdir(projectDir).catch(() => {});
    throw err;
  }
}

async function publishVerifiedClientCopy(
  workspaceRoot: string,
  stageDir: string,
  receipt: ClientPublishReceipt
): Promise<LoadedEprj3Project> {
  const { projectDir, original, overwrite, digest } = receipt;
  const candidate = join(stageDir, "project");
  if (!(await lstat(candidate)).isDirectory()) throw new Error("暂存工程目录无效");
  assertNotOfflineDraft(candidate);
  if (await projectDigest(candidate) !== digest) throw new Error("已验证的暂存工程内容已改变");

  const attempt = await mkdtemp(join(stageDir, "publish-"));
  let preserveAttempt = false;
  try {
    const copy = join(attempt, "project");
    await mkdir(copy);
    for (const name of (await readdir(candidate)).filter(isProjectEntry)) {
      await cp(join(candidate, name), join(copy, name), { recursive: true, force: false, errorOnExist: true });
    }
    if (await projectDigest(copy) !== digest) throw new Error("发布副本与已验证的暂存工程不一致");

    const current = await targetEntries(projectDir, overwrite, true);
    if (await resolveSafeWritePath(workspaceRoot, projectDir) !== projectDir ||
        await projectSnapshot(projectDir, current) !== original) {
      throw new Error(`目标工程在构建或等待重试期间已改变：${projectDir}`);
    }
    try {
      return await replaceProjectEntries(workspaceRoot, projectDir, copy, join(attempt, "backup"), current);
    } catch (err: unknown) {
      preserveAttempt = err instanceof AggregateError;
      throw err;
    }
  } finally {
    if (!preserveAttempt) await rm(attempt, { recursive: true, force: true }).catch(() => {});
  }
}

/** Retry a previously verified client build without opening the client or accepting a new destination. */
export async function retryEprj3Publication(workspaceRoot: string, stageDirInput: string, asNew = false): Promise<LoadedEprj3Project> {
  const stageDir = await resolveSafeExistingPath(workspaceRoot, stageDirInput);
  if (!/^\.lineda-build-[a-z0-9]{6}$/i.test(basename(stageDir))) throw new Error("无效的工程发布暂存目录");
  const file = join(stageDir, PUBLISH_RECEIPT);
  if (!(await lstat(file)).isFile()) throw new Error("暂存目录没有可重试的客户端发布凭据");
  const raw: unknown = JSON.parse(await readFile(file, "utf-8"));
  if (!raw || typeof raw !== "object" ||
      !("projectDir" in raw) || typeof raw.projectDir !== "string" ||
      !("overwrite" in raw) || typeof raw.overwrite !== "boolean" ||
      !("original" in raw) || typeof raw.original !== "string" ||
      !("digest" in raw) || typeof raw.digest !== "string" || !/^[a-f0-9]{64}$/.test(raw.digest)) {
    throw new Error("客户端发布凭据无效");
  }
  const projectDir = await resolveSafeWritePath(workspaceRoot, raw.projectDir);
  if (projectDir !== raw.projectDir ||
      ![projectDir, dirname(projectDir)].includes(dirname(stageDir))) {
    throw new Error("暂存目录与原发布目标不匹配");
  }
  const receipt = { projectDir, overwrite: raw.overwrite, original: raw.original, digest: raw.digest };
  return withProjectWrite(projectDir, async () => {
    if (!existsSync(file)) throw new Error("客户端发布凭据已消耗或不存在");
    if (asNew) {
      const target = await newProjectOutputDir(workspaceRoot, basename(projectDir) + "_recovered");
      await mkdir(dirname(target), { recursive: true });
      await mkdir(target);
      try {
        return await withProjectWrite(target, () => publishVerifiedClientCopy(workspaceRoot, stageDir, {
          projectDir: target, original: "", overwrite: false, digest: receipt.digest
        }));
      } catch (error) {
        await rmdir(target).catch(() => {});
        throw error;
      }
    }
    try {
      const loaded = await publishVerifiedClientCopy(workspaceRoot, stageDir, receipt);
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      return loaded;
    } catch (err: unknown) {
      throw new PublishPendingError(stageDir, err);
    }
  });
}

/** Build and read back an isolated project before replacing any live project entries. */
export async function publishEprj3Build<T>(
  workspaceRoot: string,
  projectDirInput: string,
  overwrite: boolean,
  build: (stagedProject: string) => Promise<T>,
  clientBuild = false
): Promise<{ readonly loaded: LoadedEprj3Project; readonly result: T }> {
  const projectDir = await resolveSafeWritePath(workspaceRoot, projectDirInput);
  return withProjectWrite(projectDir, async () => {
    const original = await projectSnapshot(projectDir, await targetEntries(projectDir, overwrite, clientBuild));
    const stageParent = await resolveSafeWritePath(workspaceRoot,
      join(existsSync(projectDir) ? projectDir : dirname(projectDir), ".lineda-build-"));
    await mkdir(dirname(stageParent), { recursive: true });
    const stage = await mkdtemp(stageParent);
    const candidate = join(stage, "project");
    let preserveStage = false;
    try {
      const result = await build(candidate);
      const digest = clientBuild ? await projectDigest(candidate) : undefined;
      await verifyPublishCandidate(workspaceRoot, candidate);
      if (digest !== undefined) {
        assertNotOfflineDraft(candidate);
        const receipt: ClientPublishReceipt = { projectDir, overwrite, original, digest };
        preserveStage = true;
        await writeFile(join(stage, PUBLISH_RECEIPT), JSON.stringify(receipt), { flag: "wx" });
        try {
          const loaded = await publishVerifiedClientCopy(workspaceRoot, stage, receipt);
          preserveStage = false;
          return { loaded, result };
        } catch (err: unknown) {
          throw new PublishPendingError(stage, err);
        }
      }

      const current = await existingProjectEntries(projectDir, overwrite);
      const safeProjectDir = await resolveSafeWritePath(workspaceRoot, projectDir);
      if (safeProjectDir !== projectDir) throw new Error(`工程目标路径在构建期间已改变：'${projectDir}'`);
      if (await projectSnapshot(projectDir, current) !== original) {
        throw new Error(`目标工程在构建期间已改变，发布已中止：'${projectDir}'`);
      }
      try {
        const loaded = await replaceProjectEntries(workspaceRoot, projectDir, candidate, join(stage, "backup"), current);
        return { loaded, result };
      } catch (err: unknown) {
        preserveStage = err instanceof AggregateError;
        throw err;
      }
    } finally {
      if (!preserveStage) await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  });
}
