/**
 * LinEDA - 离线与运行期自检诊断器 (doctor)
 *
 * 检查 Node 运行时版本、模型 API Key 环境变量就绪状态（绝不输出明文密钥）、
 * 工作区 `.lineda/config.{yaml,yml,json}` 安全合并结果与关键配置摘要。
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { AppConfig } from "../config/app-config.ts";
import {
  findWorkspaceConfigFile,
  loadWorkspaceConfigFile,
  mergeWorkspaceAppConfig
} from "../config/workspace-config.ts";
import { APP_VERSION } from "../version.ts";

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

export interface DoctorReport {
  version: string;
  nodeVersion: string;
  workspaceDir: string;
  generatedAt: string;
  ok: boolean;
  checks: readonly DoctorCheckItem[];
}

const API_KEY_ENV_NAMES = [
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "ZHIPU_API_KEY",
  "GLM_API_KEY",
  "XFYUN_API_KEY"
] as const;

export async function runDoctorDiagnostics(options: {
  workspaceDir?: string | undefined;
  baseConfig?: AppConfig | undefined;
}): Promise<DoctorReport> {
  const workspaceDir = resolve(options.workspaceDir ?? process.cwd());
  const checks: DoctorCheckItem[] = [];

  // 1. Node.js 版本检查 (>= 24)
  const majorStr = process.versions.node.split(".")[0] ?? "0";
  const major = Number.parseInt(majorStr, 10);
  checks.push({
    id: "node-version",
    label: "Node.js 运行环境",
    status: Number.isFinite(major) && major >= 24 ? "ok" : "fail",
    detail:
      Number.isFinite(major) && major >= 24
        ? `v${process.versions.node}（满足 >= 24.0.0）`
        : `v${process.versions.node}（要求 >= 24.0.0）`
  });

  // 2. API Key 环境变量就绪检查（仅检查是否存在非空值，绝不回传任何片段）
  const configuredKeys = API_KEY_ENV_NAMES.filter((k) => {
    const val = process.env[k];
    return typeof val === "string" && val.trim() !== "";
  });
  checks.push({
    id: "api-keys",
    label: "模型 API Key 环境",
    status: configuredKeys.length > 0 ? "ok" : "warn",
    detail:
      configuredKeys.length > 0
        ? `已就绪 ${configuredKeys.length} 项 (${configuredKeys.join(", ")})`
        : "未检测到真实模型 API Key（可使用 Mock 预设或通过 /models 配置）"
  });

  // 3. 工作区局部配置文件安全校验
  const wsPath = await findWorkspaceConfigFile(workspaceDir);
  if (!wsPath) {
    checks.push({
      id: "workspace-config",
      label: "工作区配置 (.lineda/config.*)",
      status: "ok",
      detail: "未发现项目级覆盖配置（使用全局/预设配置）"
    });
  } else {
    try {
      const wsConfig = await loadWorkspaceConfigFile(wsPath);
      if (options.baseConfig) {
        mergeWorkspaceAppConfig(options.baseConfig, wsConfig);
      } else {
        mergeWorkspaceAppConfig({ plugins: [] }, wsConfig);
      }
      checks.push({
        id: "workspace-config",
        label: "工作区配置 (.lineda/config.*)",
        status: "ok",
        detail: `${wsPath}（通过安全边界校验）`
      });
    } catch (err: unknown) {
      checks.push({
        id: "workspace-config",
        label: "工作区配置 (.lineda/config.*)",
        status: "fail",
        detail: err instanceof Error ? err.message : String(err)
      });
    }
  }

  // 4. 工作区本地插件目录扫描提示
  const localPluginsDir = resolve(workspaceDir, ".lineda", "plugins");
  checks.push({
    id: "local-plugins-dir",
    label: "本地插件目录 (.lineda/plugins)",
    status: "ok",
    detail: existsSync(localPluginsDir) ? `已存在 (${localPluginsDir})` : "尚未创建（按需自动发现）"
  });

  const hasFail = checks.some((c) => c.status === "fail");
  return {
    version: APP_VERSION,
    nodeVersion: `v${process.versions.node}`,
    workspaceDir,
    generatedAt: new Date().toISOString(),
    ok: !hasFail,
    checks
  };
}

export function formatDoctorReportLines(report: DoctorReport): string[] {
  const lines: string[] = [
    `LinEDA Doctor v${report.version} (${report.nodeVersion})`,
    `工作目录: ${report.workspaceDir}`,
    ""
  ];
  for (const item of report.checks) {
    const icon = item.status === "ok" ? "✓" : item.status === "warn" ? "!" : "✗";
    lines.push(`  [${icon}] ${item.label}: ${item.detail}`);
  }
  lines.push("");
  lines.push(report.ok ? "诊断结论: 关键运行条件正常。" : "诊断结论: 存在阻断性问题，请先处理 [✗] 项。");
  return lines;
}
