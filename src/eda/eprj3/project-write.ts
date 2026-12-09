import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveSafeWritePath } from "lincode/workspace";
import { loadEprj3Project, type LoadedEprj3Project } from "./project-loader.ts";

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
    throw new Error(`目标工程已存在 '${projectDir}'：请使用增量 Patch，或显式传 overwrite=true`);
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

/** Build and read back an isolated project before replacing any live project entries. */
export async function publishEprj3Build<T>(
  workspaceRoot: string,
  projectDirInput: string,
  overwrite: boolean,
  build: (stagedProject: string) => Promise<T>
): Promise<{ readonly loaded: LoadedEprj3Project; readonly result: T }> {
  const projectDir = await resolveSafeWritePath(workspaceRoot, projectDirInput);
  return withProjectWrite(projectDir, async () => {
    const original = await projectSnapshot(projectDir, await existingProjectEntries(projectDir, overwrite));
    const stageParent = await resolveSafeWritePath(workspaceRoot,
      join(existsSync(projectDir) ? projectDir : dirname(projectDir), ".lineda-build-"));
    await mkdir(dirname(stageParent), { recursive: true });
    const stage = await mkdtemp(stageParent);
    const candidate = join(stage, "project");
    const backup = join(stage, "backup");
    let preserveStage = false;
    try {
      const result = await build(candidate);
      const staged = await loadEprj3Project(workspaceRoot, candidate);
      if (staged.sheets.length === 0 || staged.pcbs.length === 0) {
        throw new Error("暂存工程回读失败：缺少原理图图页或 PCB 文档");
      }

      const current = await existingProjectEntries(projectDir, overwrite);
      const safeProjectDir = await resolveSafeWritePath(workspaceRoot, projectDir);
      if (safeProjectDir !== projectDir) throw new Error(`工程目标路径在构建期间已改变：'${projectDir}'`);
      if (await projectSnapshot(projectDir, current) !== original) {
        throw new Error(`目标工程在构建期间已改变，发布已中止：'${projectDir}'`);
      }
      const next = await readdir(candidate);
      await mkdir(projectDir, { recursive: true });
      await mkdir(backup);
      const backedUp: string[] = [];
      const published: string[] = [];
      try {
        for (const name of current) {
          await renameResilient(join(projectDir, name), join(backup, name));
          backedUp.push(name);
        }
        for (const name of next.filter(isProjectEntry)) {
          await renameResilient(join(candidate, name), join(projectDir, name));
          published.push(name);
        }
        return { loaded: await loadEprj3Project(workspaceRoot, projectDir), result };
      } catch (err: unknown) {
        const failures: unknown[] = [];
        for (const name of published.reverse()) {
          await renameResilient(join(projectDir, name), join(candidate, name)).catch((error: unknown) => failures.push(error));
        }
        for (const name of backedUp.reverse()) {
          await renameResilient(join(backup, name), join(projectDir, name)).catch((error: unknown) => failures.push(error));
        }
        if (failures.length > 0) {
          preserveStage = true;
          throw new AggregateError([err, ...failures], `工程发布与回滚失败，恢复文件保存在 '${stage}'`);
        }
        throw err;
      }
    } finally {
      if (!preserveStage) await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  });
}
