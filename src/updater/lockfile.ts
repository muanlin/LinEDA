/**
 * LinCode - 跨进程更新互斥锁 (Cross-Process Update Lock)
 *
 * 参考 OpenCode `EffectFlock("cli-upgrade")` 设计，以零外部依赖实现跨进程文件锁：
 * - 防止同时打开多个终端/Web 实例时并发触发自动更新或回滚造成文件损坏；
 * - 锁文件记录 `{ pid, startedAt, operation }`，自动探测并清理崩溃进程遗留的陈旧锁；
 * - 无论正常完成还是异常抛出均在 `finally` 中释放锁。
 */

import { existsSync } from "node:fs";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { UpdateError } from "./policy.ts";

export const UPDATE_LOCK_REL_PATH = ".lincode/update.lock";

export interface UpdateLockMetadata {
  readonly pid: number;
  readonly startedAt: number;
  readonly operation: string;
}

export interface UpdateLockOptions {
  /** 等待其他更新进程释放锁的最长时间（毫秒，默认 15s） */
  readonly waitTimeoutMs?: number | undefined;
  /** 锁文件超过该时长未释放时视为陈旧锁（毫秒，默认 15 分钟） */
  readonly staleAfterMs?: number | undefined;
  /** 轮询间隔（毫秒，默认 120ms） */
  readonly pollIntervalMs?: number | undefined;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM 表示进程存活但无权发信号；ESRCH 表示进程已不存在
    return code === "EPERM";
  }
}

async function readLockMetadata(lockPath: string): Promise<UpdateLockMetadata | undefined> {
  try {
    const raw = JSON.parse(await readFile(lockPath, "utf-8")) as Partial<UpdateLockMetadata>;
    if (
      typeof raw.pid === "number" &&
      typeof raw.startedAt === "number" &&
      typeof raw.operation === "string"
    ) {
      return { pid: raw.pid, startedAt: raw.startedAt, operation: raw.operation };
    }
  } catch {
    // 锁文件可能正在写入或已损坏
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

/**
 * 在跨进程互斥锁保护下执行更新或回滚操作。
 */
export async function withUpdateLock<T>(
  projectRoot: string,
  operation: string,
  fn: () => Promise<T>,
  options: UpdateLockOptions = {}
): Promise<T> {
  const lockPath = resolve(projectRoot, UPDATE_LOCK_REL_PATH);
  const waitTimeoutMs = Math.max(0, options.waitTimeoutMs ?? 15_000);
  const staleAfterMs = Math.max(1_000, options.staleAfterMs ?? 15 * 60_000);
  const pollIntervalMs = Math.max(20, options.pollIntervalMs ?? 120);
  const deadline = Date.now() + waitTimeoutMs;

  await mkdir(dirname(lockPath), { recursive: true });

  let acquired = false;
  let lastOwner: UpdateLockMetadata | undefined;

  while (!acquired) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        const meta: UpdateLockMetadata = {
          pid: process.pid,
          startedAt: Date.now(),
          operation
        };
        await handle.writeFile(`${JSON.stringify(meta, null, 2)}\n`, "utf-8");
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        throw err;
      }

      const existing = await readLockMetadata(lockPath);
      lastOwner = existing;
      const isStale =
        existing !== undefined &&
        (Date.now() - existing.startedAt > staleAfterMs || !isProcessAlive(existing.pid));

      if (isStale) {
        await rm(lockPath, { force: true }).catch(() => {});
        continue;
      }

      if (Date.now() >= deadline) {
        const ownerDesc = existing
          ? `PID ${existing.pid} (${existing.operation})`
          : "另一 LinCode 进程";
        throw new UpdateError({
          title: "已有另一更新任务正在运行",
          detail: `等待更新锁超时：${ownerDesc} 正持有 ${UPDATE_LOCK_REL_PATH}。`,
          retry: `请等待该进程完成后重试；如确认已异常退出，可删除 ${lockPath} 后重新执行更新。`
        });
      }

      await sleep(pollIntervalMs);
    }
  }

  try {
    return await fn();
  } finally {
    // 仅清理仍归属本进程的锁文件，避免误删后续获锁者的锁
    if (existsSync(lockPath)) {
      const current = await readLockMetadata(lockPath);
      if (!current || current.pid === process.pid) {
        await rm(lockPath, { force: true }).catch(() => {});
      }
    }
  }
}
