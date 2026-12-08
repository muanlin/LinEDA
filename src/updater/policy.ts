/**
 * LinCode - 更新策略决策器与结构化诊断错误 (Update Policy & Diagnostics)
 *
 * 参考 OpenCode `updater-action.ts` 与 `UpgradeError` 设计：
 * 1. 纯函数 `decideUpdateAction` 独立判定 `none | notify | auto | blocked-major`，与 IO 解耦；
 * 2. `UpdateError` 统一携带标题、脱色精简输出（最后 12 行 / 2000 字符）、建议命令与重试指引；
 * 3. `conciseOutputDetail` 自动剥离 VT/ANSI 控制字符与 `\r` 进度条噪声。
 */

import { stripVTControlCharacters } from "node:util";
import {
  classifySemverUpgrade,
  compareSemver,
  normalizeSemver,
  type SemverUpgradeKind
} from "../core/shared/semver.ts";

export type UpdatePolicyMode = "auto" | "notify" | "off";

export type UpdateDecisionKind = "none" | "notify" | "auto" | "blocked-major";

export interface UpdateDecisionInput {
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly policy: UpdatePolicyMode;
  readonly allowMajor?: boolean | undefined;
  /** 显式通过 --target 指定版本时，允许同主版本任意切换（含回退/定点版本） */
  readonly explicitTarget?: boolean | undefined;
}

export interface UpdateDecision {
  readonly action: UpdateDecisionKind;
  readonly upgradeKind: SemverUpgradeKind;
  readonly normalizedCurrent?: string | undefined;
  readonly normalizedTarget?: string | undefined;
  readonly isDowngrade: boolean;
}

export interface UpdateErrorDetails {
  readonly title: string;
  readonly detail: string;
  readonly command?: string | undefined;
  readonly retry: string;
}

export class UpdateError extends Error {
  readonly title: string;
  readonly detail: string;
  readonly command?: string | undefined;
  readonly retry: string;

  constructor(input: UpdateErrorDetails, options?: ErrorOptions) {
    super(input.detail, options);
    this.name = "UpdateError";
    this.title = input.title;
    this.detail = input.detail;
    this.command = input.command;
    this.retry = input.retry;
  }
}

/**
 * 清理子进程标准输出/错误流：剥离 ANSI 转义序列与 `\r` 进度条噪声，
 * 默认保留最后 12 行非空内容且上限 2000 字符。
 */
export function conciseOutputDetail(
  input: string,
  maxLines = 12,
  maxChars = 2_000
): string | undefined {
  const lines = stripVTControlCharacters(input)
    .trim()
    .replaceAll("\r", "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return undefined;
  }
  const tail = lines.slice(-maxLines).join("\n");
  const clipped = tail.length > maxChars;
  const detail = clipped ? `…${tail.slice(-(maxChars - 1))}` : tail;
  if (lines.length <= maxLines && !clipped) {
    return detail;
  }
  return `${detail}\n\n（输出已截断，仅保留最后 ${maxLines} 行）`;
}

/**
 * 格式化结构化更新错误为可读多行文本（供 CLI 与 TUI/Web 弹窗复用）。
 */
export function formatUpdateErrorLines(error: UpdateErrorDetails): string[] {
  const lines: string[] = [`错误: ${error.title}`, `详情: ${error.detail}`];
  if (error.command) {
    lines.push(`命令: ${error.command}`);
  }
  lines.push(`建议: ${error.retry}`);
  return lines;
}

/**
 * 纯函数更新动作决策器：
 * - `policy === "off"` 或版本非法/完全相同时返回 `"none"`；
 * - 非显式目标模式下，仅当目标版本严格高于当前版本才触发更新；
 * - 跨主版本更新在未启用 `allowMajor` 时返回 `"blocked-major"`。
 */
export function decideUpdateAction(input: UpdateDecisionInput): UpdateDecision {
  const normalizedCurrent = normalizeSemver(input.currentVersion);
  const normalizedTarget = normalizeSemver(input.targetVersion);
  if (input.policy === "off" || !normalizedCurrent || !normalizedTarget) {
    return {
      action: "none",
      upgradeKind: "none",
      normalizedCurrent,
      normalizedTarget,
      isDowngrade: false
    };
  }

  const cmp = compareSemver(normalizedTarget, normalizedCurrent);
  if (cmp === 0) {
    return {
      action: "none",
      upgradeKind: "none",
      normalizedCurrent,
      normalizedTarget,
      isDowngrade: false
    };
  }

  const isDowngrade = cmp < 0;
  if (isDowngrade && !input.explicitTarget) {
    return {
      action: "none",
      upgradeKind: "none",
      normalizedCurrent,
      normalizedTarget,
      isDowngrade: true
    };
  }

  const upgradeKind = isDowngrade
    ? classifySemverUpgrade(normalizedTarget, normalizedCurrent)
    : classifySemverUpgrade(normalizedCurrent, normalizedTarget);

  if (upgradeKind === "major" && !input.allowMajor) {
    return {
      action: "blocked-major",
      upgradeKind,
      normalizedCurrent,
      normalizedTarget,
      isDowngrade
    };
  }

  return {
    action: input.policy,
    upgradeKind,
    normalizedCurrent,
    normalizedTarget,
    isDowngrade
  };
}
