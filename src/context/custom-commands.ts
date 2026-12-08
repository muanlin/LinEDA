/**
 * LinEDA - P27 自定义工作区斜杠命令加载器 (`.lineda/commands/*.md`)
 *
 * 将工作区 `.lineda/commands/<name>.md` 注册为可复用的 `/name` Prompt 模板命令：
 * - 复用 `resolveSafeExistingPath` 防路径穿越与符号链接逃逸；
 * - 支持可选 YAML Frontmatter `description` 字段与首行摘要提取；
 * - 支持 `$ARGUMENTS` 与 `$1`–`$9` 位置参数替换；若模板未显式引用占位符且传入参数，则附加到末尾。
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { resolveSafeExistingPath } from "../tools/path-guard.ts";

const VALID_CMD_NAME = /^[a-z0-9][a-z0-9_-]*$/i;
const MAX_CUSTOM_CMD_BYTES = 64 * 1024;

export interface CustomMarkdownCommandSpec {
  name: string;
  description: string;
  usage: string;
  template: string;
  sourceRelPath: string;
}

function parseMarkdownFrontmatter(raw: string): {
  description?: string | undefined;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(normalized);
  let body = normalized;
  let description: string | undefined;

  if (fmMatch) {
    const header = fmMatch[1] ?? "";
    body = fmMatch[2] ?? "";
    for (const line of header.split("\n")) {
      const m = /^description\s*:\s*(.+)$/i.exec(line.trim());
      if (m?.[1]) {
        description = m[1].trim().replace(/^["']|["']$/g, "");
        break;
      }
    }
  }

  if (!description) {
    for (const line of body.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        description = trimmed.slice(0, 64);
        break;
      }
    }
  }

  return {
    description,
    body: body.trim()
  };
}

/** 根据 `$ARGUMENTS` / `$1..$9` 渲染模板提示词 */
export function renderCustomCommandTemplate(
  template: string,
  args: readonly string[],
  rawArgs: string
): string {
  const hasPlaceholder = /\$ARGUMENTS|\$[1-9]/.test(template);
  let rendered = template.replace(/\$ARGUMENTS/g, rawArgs);
  rendered = rendered.replace(/\$([1-9])/g, (_, digit: string) => {
    const idx = Number(digit) - 1;
    return args[idx] ?? "";
  });

  const trimmed = rendered.trim();
  if (!hasPlaceholder && rawArgs.trim() !== "") {
    return `${trimmed}\n\n附加参数: ${rawArgs.trim()}`;
  }
  return trimmed;
}

/** 扫描并解析 `<workspaceDir>/.lineda/commands/*.md` 自定义斜杠命令 */
export async function loadCustomMarkdownCommands(
  workspaceDir: string
): Promise<CustomMarkdownCommandSpec[]> {
  let safeDir: string;
  try {
    safeDir = await resolveSafeExistingPath(workspaceDir, ".lineda/commands");
  } catch {
    return [];
  }

  let entries;
  try {
    entries = await readdir(safeDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const mdFiles = entries
    .filter((e) => e.name.toLowerCase().endsWith(".md"))
    .sort((a, b) => a.name.localeCompare(b.name));

  const specs: CustomMarkdownCommandSpec[] = [];
  for (const entry of mdFiles) {
    const baseName = entry.name.slice(0, -3);
    if (!VALID_CMD_NAME.test(baseName)) {
      continue;
    }
    const relPath = `.lineda/commands/${entry.name}`;
    let safeFile: string;
    try {
      safeFile = await resolveSafeExistingPath(workspaceDir, relPath);
      const st = await stat(safeFile);
      if (!st.isFile() || st.size > MAX_CUSTOM_CMD_BYTES) {
        continue;
      }
    } catch {
      continue;
    }

    const raw = await readFile(safeFile, "utf8");
    if (raw.includes("\0")) {
      continue;
    }
    const parsed = parseMarkdownFrontmatter(raw);
    if (!parsed.body) {
      continue;
    }
    const cmdName = `/${baseName.toLowerCase()}`;
    specs.push({
      name: cmdName,
      description: parsed.description ? `[自定义] ${parsed.description}` : `[自定义] 来自 ${relPath}`,
      usage: `${cmdName} [参数]`,
      template: parsed.body,
      sourceRelPath: relPath
    });
  }

  return specs;
}
