/** LinEDA 为 .eprj3 管理的离线草稿标记与校验用 DesignSpec 快照。 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveSafeExistingPath, resolveSafeWritePath } from "lincode/workspace";
import type { DesignSpec } from "../contracts/eda.ts";
import { validateDesignSpec } from "../design/spec-validator.ts";
import type { LoadedEprj3Project } from "./project-loader.ts";

/**
 * 离线草稿标记与客户端会话护栏
 *
 * 离线矢量构建（SDK mode='offline'）产出的 `.eprj3` 中，器件/封装绑定为本地合成 UUID，
 * 嘉立创EDA专业版客户端打开时必然报「器件/封装 属性有误」并拒绝保存（2026-12-09 实测）。
 * 因此离线草稿只允许离线校验工具消费，禁止进入客户端会话：
 * - 离线构建写盘成功后在工程目录落 `.lineda-offline-draft.json` 标记；
 * - 客户端无头会话 / 可见观战 / 可见预览打开前检查标记并立即拒绝，指引 mode='client' 重建；
 * - 官方客户端两阶段实例化成功后清除标记（工程已成为真实客户端工程）。
 * 标记为 LinEDA 本地元数据：客户端按 `.eprj3` 清单组织工程树，不读取该点文件。
 */

export const OFFLINE_DRAFT_MARKER = ".lineda-offline-draft.json";

/** 离线构建写盘成功后落标记；reason 记录离线来源，供排错追溯 */
export async function markOfflineDraft(projectDir: string, reason: string): Promise<void> {
  const payload = {
    marker: "lineda-offline-draft",
    version: 1,
    createdAt: new Date().toISOString(),
    reason
  };
  await writeFile(join(projectDir, OFFLINE_DRAFT_MARKER), `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
}

/** 官方客户端实例化成功（或工程被客户端重建）后清除标记 */
export async function clearOfflineDraftMark(projectDir: string): Promise<void> {
  await rm(join(projectDir, OFFLINE_DRAFT_MARKER), { force: true }).catch(() => {});
}

export function isOfflineDraft(projectDir: string): boolean {
  return existsSync(join(projectDir, OFFLINE_DRAFT_MARKER));
}

/** 客户端会话/预览打开前的硬护栏：离线草稿一律拒绝，避免客户端校验报错与保存失败空转 */
export function assertNotOfflineDraft(projectDir: string): void {
  if (!isOfflineDraft(projectDir)) return;
  throw new Error(
    `工程 '${projectDir}' 为离线草稿（器件/封装绑定为离线合成 UUID），嘉立创客户端打开会报「器件/封装 属性有误」并拒绝保存。` +
      `已禁止客户端会话与可见预览打开：请改用 eda_project_build mode='client' 重建真实工程，或仅使用离线校验工具（eda_verify_*）。`
  );
}
// 仅供验证。走线变化后仍需用原网表做比对，但不能将旧 NC 声明套用到修改过的原理图。
function snapshotPath(project: LoadedEprj3Project): string {
  const hash = createHash("sha256").update(JSON.stringify([
    project.projectDir, project.projectName, project.pcbs.map((p) => p.mainDoc.uuid).sort()
  ]));
  for (const sheet of project.sheets.toSorted((a, b) => a.relPath.localeCompare(b.relPath))) {
    hash.update(JSON.stringify(sheet.relPath)).update(sheet.logFile.rawText);
  }
  return join(".lineda", "cache", "designs", hash.digest("hex") + ".json");
}

export async function saveDesignSnapshot(root: string, project: LoadedEprj3Project, spec: DesignSpec): Promise<void> {
  const path = await resolveSafeWritePath(root, snapshotPath(project));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(spec), "utf8");
}

export async function readDesignSnapshot(root: string, project: LoadedEprj3Project): Promise<DesignSpec | undefined> {
  try {
    const path = await resolveSafeExistingPath(root, snapshotPath(project));
    return validateDesignSpec(JSON.parse(await readFile(path, "utf8")));
  } catch {
    // 未命中或校验失败时照常报告缺失的设计证据，不推断 NC。
    return undefined;
  }
}
