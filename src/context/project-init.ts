import fs from "node:fs/promises";
import path from "node:path";
import { resolveSafeExistingPath, resolveSafeWritePath } from "../tools/path-guard.ts";

interface PackageSummary {
  name?: string;
  description?: string;
  nodeEngine?: string;
  scripts: Record<string, string>;
}

export interface WriteStarterLinedaResult {
  written: boolean;
  path: string;
  reason?: "exists";
  content: string;
}

const KNOWN_TOP_DIRS = ["src", "tests", "docs", "configs", "scripts", "examples"] as const;
const PRIORITY_SCRIPTS = ["typecheck", "build", "test", "lint", "start", "dev"] as const;

async function readPackageSummary(workspaceDir: string): Promise<PackageSummary | null> {
  try {
    const pkgPath = await resolveSafeExistingPath(workspaceDir, "package.json");
    const raw = JSON.parse(await fs.readFile(pkgPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return null;
    }
    const obj = raw as Record<string, unknown>;
    const scriptsRaw =
      obj.scripts && typeof obj.scripts === "object" && !Array.isArray(obj.scripts)
        ? (obj.scripts as Record<string, unknown>)
        : {};
    const scripts: Record<string, string> = {};
    for (const [key, value] of Object.entries(scriptsRaw)) {
      if (typeof value === "string" && value.trim()) {
        scripts[key] = value.trim();
      }
    }
    const enginesRaw =
      obj.engines && typeof obj.engines === "object" && !Array.isArray(obj.engines)
        ? (obj.engines as Record<string, unknown>)
        : undefined;
    const summary: PackageSummary = { scripts };
    if (typeof obj.name === "string" && obj.name.trim()) {
      summary.name = obj.name.trim();
    }
    if (typeof obj.description === "string" && obj.description.trim()) {
      summary.description = obj.description.trim();
    }
    if (enginesRaw && typeof enginesRaw.node === "string" && enginesRaw.node.trim()) {
      summary.nodeEngine = enginesRaw.node.trim();
    }
    return summary;
  } catch {
    return null;
  }
}

async function existsInWorkspace(workspaceDir: string, relPath: string): Promise<boolean> {
  try {
    await resolveSafeExistingPath(workspaceDir, relPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 扫描当前工作区基础元信息并生成简洁、可直接微调的 LINEDA.md 模板。
 */
export async function generateStarterLinedaMd(workspaceDir: string): Promise<string> {
  const resolvedRoot = path.resolve(workspaceDir);
  const pkg = await readPackageSummary(resolvedRoot);
  const hasTsConfig = await existsInWorkspace(resolvedRoot, "tsconfig.json");
  const presentDirs: string[] = [];
  for (const dir of KNOWN_TOP_DIRS) {
    if (await existsInWorkspace(resolvedRoot, dir)) {
      presentDirs.push(dir);
    }
  }

  const projectTitle = pkg?.name ?? path.basename(resolvedRoot);
  const lines: string[] = [
    `# ${projectTitle} — LINEDA.md`,
    "",
    pkg?.description
      ? pkg.description
      : "当前工作区的 LinEDA 协作规范与项目上下文说明（按需精简或补充）。",
    "",
    "## 环境与栈",
    `- 语言/构建：${hasTsConfig ? "TypeScript (`tsconfig.json`)" : "JavaScript / 通用项目"}`
  ];

  if (pkg?.nodeEngine) {
    lines.push(`- Node.js 要求：\`${pkg.nodeEngine}\``);
  }
  if (presentDirs.length > 0) {
    lines.push(`- 主要目录：${presentDirs.map((dir) => `\`${dir}/\``).join("、")}`);
  }

  const scriptKeys = pkg ? Object.keys(pkg.scripts) : [];
  const selectedScripts: string[] = [];
  for (const key of PRIORITY_SCRIPTS) {
    if (scriptKeys.includes(key)) {
      selectedScripts.push(key);
    }
  }
  for (const key of scriptKeys) {
    if (selectedScripts.length >= 8) break;
    if (!selectedScripts.includes(key)) {
      selectedScripts.push(key);
    }
  }

  lines.push("", "## 常用命令");
  if (selectedScripts.length > 0 && pkg) {
    for (const key of selectedScripts) {
      lines.push(`- \`npm run ${key}\`：\`${pkg.scripts[key]}\``);
    }
  } else {
    lines.push("- 在此补充项目的构建、类型检查与测试命令。");
  }

  lines.push(
    "",
    "## 协作约束",
    "- 只修改与当前任务直接相关的文件，修改前先阅读目标实现与相关测试。",
    "- 完成代码改动后优先运行对应检查与测试命令，如实汇报验证结果与未覆盖范围。",
    "- 不提交或覆盖归属不明的工作区改动。"
  );

  return `${lines.join("\n")}\n`;
}

/**
 * 将模板写入工作区根目录下的 LINEDA.md；若已存在且未传 force，则安全跳过。
 */
export async function writeStarterLinedaMd(
  workspaceDir: string,
  options?: { force?: boolean }
): Promise<WriteStarterLinedaResult> {
  const targetPath = await resolveSafeWritePath(workspaceDir, "LINEDA.md");
  const content = await generateStarterLinedaMd(workspaceDir);
  if (!options?.force && (await existsInWorkspace(workspaceDir, "LINEDA.md"))) {
    return {
      written: false,
      path: targetPath,
      reason: "exists",
      content
    };
  }
  await fs.writeFile(targetPath, content, "utf8");
  return {
    written: true,
    path: targetPath,
    content
  };
}
