/**
 * LinCode - 三方哈希差量更新计划器 (Update Diff Planner)
 *
 * 仅针对当前项目订阅的模块（及其传递依赖闭包）展开目标文件集，
 * 通过比对 `remoteSha256`、`localSha256` 与 `lockSha256` 精准划分：
 * - `unchanged`：本地与远程一致，直接跳过不下载；
 * - `add`：订阅模块新增的文件；
 * - `update`：本地未修改且远程已更新，可安全快进；
 * - `delete`：上游已移除且本地未修改的旧受管文件；
 * - `conflict`：本地有自定义修改且远程也存在差异，严禁静默覆盖。
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { classifySemverUpgrade, type SemverUpgradeKind } from "../core/shared/semver.ts";
import {
  computeSha256,
  expandModuleFiles,
  mapUpstreamToLocalPath,
  resolveModuleClosure,
  type FrameworkLockFile,
  type FrameworkManifest
} from "./manifest.ts";

export type FileActionKind = "add" | "update" | "delete" | "conflict" | "unchanged";

export type UpdateConflictStrategy =
  | "write-upstream-sidecar"
  | "skip"
  | "keep-local"
  | "use-upstream";

export interface PlannedFileOperation {
  readonly upstreamPath: string;
  readonly localRelPath: string;
  readonly module: string;
  readonly action: FileActionKind;
  readonly remoteSha256?: string | undefined;
  readonly localSha256?: string | undefined;
  readonly lockSha256?: string | undefined;
  readonly size?: number | undefined;
  readonly reason?: string | undefined;
}

export interface UpdatePlanSummary {
  readonly add: number;
  readonly update: number;
  readonly delete: number;
  readonly conflict: number;
  readonly unchanged: number;
  readonly totalDownloadBytes: number;
  readonly totalManagedInScope: number;
  readonly skippedOutsideScope: number;
}

export interface UpdatePlan {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly targetTag: string;
  readonly installMode: "full" | "subset";
  readonly upgradeKind: SemverUpgradeKind;
  readonly resolvedModules: readonly string[];
  readonly addedDependencyModules: readonly string[];
  readonly unknownModules: readonly string[];
  readonly operations: readonly PlannedFileOperation[];
  readonly summary: UpdatePlanSummary;
}

export async function planManifestUpdate(options: {
  readonly projectRoot: string;
  readonly lock: FrameworkLockFile;
  readonly manifest: FrameworkManifest;
  readonly targetTag: string;
  readonly allowDelete?: boolean | undefined;
}): Promise<UpdatePlan> {
  const absRoot = resolve(options.projectRoot);
  const { lock, manifest } = options;
  const allowDelete = options.allowDelete !== false;

  const selectedModules =
    lock.installMode === "full"
      ? Object.keys(manifest.modules).sort()
      : lock.modules;

  const { resolvedModules, addedDependencies, unknownModules } = resolveModuleClosure(
    manifest,
    selectedModules
  );

  const targetUpstreamFiles = expandModuleFiles(manifest, resolvedModules, lock.exclude);
  const targetSet = new Set(targetUpstreamFiles);
  const operations: PlannedFileOperation[] = [];

  for (const upstreamPath of targetUpstreamFiles) {
    const remoteEntry = manifest.files[upstreamPath];
    if (!remoteEntry) {
      continue;
    }
    const localRelPath = mapUpstreamToLocalPath(upstreamPath, lock.rootMapping);
    const localAbsPath = resolve(absRoot, localRelPath);
    const lockRecord = lock.managedFiles[upstreamPath];
    const lockSha = lockRecord?.sha256;

    if (!existsSync(localAbsPath)) {
      operations.push({
        upstreamPath,
        localRelPath,
        module: remoteEntry.module,
        action: "add",
        remoteSha256: remoteEntry.sha256,
        lockSha256: lockSha,
        size: remoteEntry.size,
        reason: lockSha ? "受管文件在本地缺失，重新补齐" : "模块新增框架文件"
      });
      continue;
    }

    const localBuf = await readFile(localAbsPath);
    const localSha = computeSha256(localBuf);

    if (localSha === remoteEntry.sha256) {
      operations.push({
        upstreamPath,
        localRelPath,
        module: remoteEntry.module,
        action: "unchanged",
        remoteSha256: remoteEntry.sha256,
        localSha256: localSha,
        lockSha256: lockSha,
        size: remoteEntry.size
      });
      continue;
    }

    if (lockSha !== undefined && localSha === lockSha) {
      operations.push({
        upstreamPath,
        localRelPath,
        module: remoteEntry.module,
        action: "update",
        remoteSha256: remoteEntry.sha256,
        localSha256: localSha,
        lockSha256: lockSha,
        size: remoteEntry.size,
        reason: "本地未修改，快进同步上游版本"
      });
      continue;
    }

    operations.push({
      upstreamPath,
      localRelPath,
      module: remoteEntry.module,
      action: "conflict",
      remoteSha256: remoteEntry.sha256,
      localSha256: localSha,
      lockSha256: lockSha,
      size: remoteEntry.size,
      reason:
        lockSha === undefined
          ? "本地文件无基准锁哈希且内容与上游存在差异"
          : "本地已自定义修改该框架文件，同时上游发布了新变更"
    });
  }

  // 检查原受管文件中已从订阅模块移除的废弃文件
  if (allowDelete) {
    for (const [upstreamPath, lockRecord] of Object.entries(lock.managedFiles)) {
      if (targetSet.has(upstreamPath)) {
        continue;
      }
      const localRelPath = mapUpstreamToLocalPath(upstreamPath, lock.rootMapping);
      const localAbsPath = resolve(absRoot, localRelPath);
      if (!existsSync(localAbsPath)) {
        continue;
      }
      const localSha = computeSha256(await readFile(localAbsPath));
      if (localSha === lockRecord.sha256) {
        operations.push({
          upstreamPath,
          localRelPath,
          module: lockRecord.module,
          action: "delete",
          localSha256: localSha,
          lockSha256: lockRecord.sha256,
          reason: "上游该模块已移除此废弃文件且本地未修改"
        });
      } else {
        operations.push({
          upstreamPath,
          localRelPath,
          module: lockRecord.module,
          action: "conflict",
          localSha256: localSha,
          lockSha256: lockRecord.sha256,
          reason: "上游已移除该文件，但本地包含自定义修改"
        });
      }
    }
  }

  let add = 0;
  let update = 0;
  let del = 0;
  let conflict = 0;
  let unchanged = 0;
  let totalDownloadBytes = 0;

  for (const op of operations) {
    if (op.action === "add") {
      add += 1;
      totalDownloadBytes += op.size ?? 0;
    } else if (op.action === "update") {
      update += 1;
      totalDownloadBytes += op.size ?? 0;
    } else if (op.action === "delete") {
      del += 1;
    } else if (op.action === "conflict") {
      conflict += 1;
      totalDownloadBytes += op.size ?? 0;
    } else {
      unchanged += 1;
    }
  }

  const totalManifestFiles = Object.keys(manifest.files).length;
  return {
    fromVersion: lock.version,
    toVersion: manifest.version,
    targetTag: options.targetTag,
    installMode: lock.installMode,
    upgradeKind: classifySemverUpgrade(lock.version, manifest.version),
    resolvedModules,
    addedDependencyModules: addedDependencies,
    unknownModules,
    operations,
    summary: {
      add,
      update,
      delete: del,
      conflict,
      unchanged,
      totalDownloadBytes,
      totalManagedInScope: targetUpstreamFiles.length,
      skippedOutsideScope: Math.max(0, totalManifestFiles - targetUpstreamFiles.length)
    }
  };
}
