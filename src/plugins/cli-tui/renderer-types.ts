/**
 * LinEDA Official Plugin (cli-tui) - 渲染器共享类型、常量与辅助函数
 */

import type { ModelUsage, ThinkingLevel } from "../../contracts/model.ts";
import type {
  DialogOption,
  DialogRenderState,
  PermissionPolicyMode,
  RuntimeMode
} from "../../contracts/services.ts";
import { displayWidth, padDisplayEnd } from "./ansi.ts";
import type { SlashCommandItem } from "./commands.ts";

export interface TuiOutput {
  readonly isTTY: boolean;
  readonly columns: number;
  readonly rows?: number | undefined;
  write(text: string): void;
}

export interface BannerInfo {
  modelName: string;
  thinkingLevel?: ThinkingLevel | undefined;
  cwd: string;
  toolNames: readonly string[];
  sessionCount: number;
  mode?: RuntimeMode | undefined;
  permissionMode?: PermissionPolicyMode | undefined;
}

export function formatThinkingLevelLabel(level?: ThinkingLevel): {
  text: string;
  isDefault: boolean;
} {
  switch (level) {
    case "enabled":
      return { text: "思考: 开启", isDefault: false };
    case "disabled":
      return { text: "思考: 关闭", isDefault: false };
    case "low":
      return { text: "思考: 低", isDefault: false };
    case "medium":
      return { text: "思考: 中", isDefault: false };
    case "high":
      return { text: "思考: 高", isDefault: false };
    default:
      return { text: "默认", isDefault: true };
  }
}

const KNOWN_MODEL_TOKENS: Record<string, string> = {
  deepseek: "DeepSeek",
  openai: "OpenAI",
  qwen: "Qwen",
  claude: "Claude",
  gemini: "Gemini",
  gpt: "GPT",
  glm: "GLM"
};

/**
 * 将 `XfyunSpark:spark-x2.6-4b` 等原始模型标识简化为易读展示名称，例如 `Spark X2.6 4b`。
 */
export function formatModelDisplayName(rawName: string): string {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return "LinEDA";
  }
  const colonIdx = trimmed.indexOf(":");
  const core = colonIdx !== -1 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
  if (core.length === 0) {
    return trimmed;
  }
  const coreLower = core.toLowerCase();
  if (
    coreLower === "deepseek-flash" ||
    coreLower === "deepseek-v4-flash" ||
    coreLower === "deepseek-v4.1-flash" ||
    coreLower === "deepseek-v4-flash-vision-exp"
  ) {
    return "DeepSeek-V4.1-Flash-1017";
  }
  if (coreLower === "deepseek-v4-pro") {
    return "DeepSeek-V4-Pro-0813";
  }
  return core
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (KNOWN_MODEL_TOKENS[lower]) {
        return KNOWN_MODEL_TOKENS[lower];
      }
      if (/^\d/.test(part)) {
        return part;
      }
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export interface PermissionMenuOption {
  mode: PermissionPolicyMode;
  icon: string;
  label: string;
  badge?: string | undefined;
  description: string;
}

export const PERMISSION_MENU_OPTIONS: readonly PermissionMenuOption[] = [
  {
    mode: "ask",
    icon: "⚑",
    label: "每次询问",
    badge: "默认",
    description: "写入与命令均弹窗确认"
  },
  {
    mode: "auto-safe",
    icon: "◈",
    label: "自动审批",
    description: "安全写入与只读命令自动放行"
  },
  {
    mode: "allow-all",
    icon: "▲",
    label: "全部允许",
    description: "除高危命令外自动放行"
  },
  {
    mode: "deny-all",
    icon: "⊘",
    label: "严格拦截",
    description: "仅放行只读工具，拦截修改"
  }
];

export interface TurnSummary {
  status: "completed" | "budget_exhausted" | "cancelled";
  steps: number;
  toolCallsExecuted: number;
  usage?: ModelUsage | undefined;
  contextTokens?: number | undefined;
  mode?: RuntimeMode | undefined;
  endReason?: string | undefined;
}

export type ModalRenderState = DialogRenderState;

export interface PromptDockOption {
  id: string;
  label: string;
  description?: string | undefined;
  checked?: boolean | undefined;
  isCustom?: boolean | undefined;
}

export interface PromptDockState {
  kind: "approval" | "question";
  header: string;
  prompt: string;
  detailLines?: readonly string[] | undefined;
  options: readonly PromptDockOption[];
  selectedIndex: number;
  multiple?: boolean | undefined;
  customText?: string | undefined;
  customCursor?: number | undefined;
  isEditingCustom?: boolean | undefined;
  footerHint: string;
}

export interface PromptDockHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  optionRows: Array<{ row: number; index: number }>;
}

export type HitTestResult =
  | { target: "modal_back" }
  | { target: "modal_close" }
  | { target: "modal_action"; key: string }
  | { target: "modal_item"; index: number; item: DialogOption }
  | { target: "modal_box" }
  | { target: "popup_item"; index: number; item: SlashCommandItem }
  | { target: "popup_box" }
  | { target: "perm_item"; index: number; mode: PermissionPolicyMode }
  | { target: "perm_box" }
  | { target: "sidebar_file"; index: number; path: string }
  | { target: "sidebar_diff" }
  | { target: "sidebar_box" }
  | { target: "input_permission" }
  | { target: "input_thinking" }
  | { target: "transcript_tool"; callId: string }
  | { target: "transcript_tool_group"; groupId: string }
  | { target: "jump_latest" }
  | { target: "prompt_dock_item"; index: number }
  | { target: "prompt_dock_box" }
  | { target: "input"; cursorIndex: number }
  | { target: "outside" };

export interface TranscriptToolHitbox {
  callId: string;
  startRow: number;
  endRow: number;
  left: number;
  right: number;
}

export interface TranscriptToolGroupHitbox {
  groupId: string;
  row: number;
  left: number;
  right: number;
}

export interface ModalActionHitbox {
  key: string;
  left: number;
  right: number;
  row: number;
}

export interface ModalHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  backLeft?: number | undefined;
  backRight?: number | undefined;
  closeLeft: number;
  closeRight: number;
  closeRow: number;
  itemStartRow: number;
  startIdx: number;
  visibleItems: readonly DialogOption[];
  actions: readonly ModalActionHitbox[];
}

export interface PopupHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  itemStartRow: number;
  startIdx: number;
  visibleItems: readonly SlashCommandItem[];
}

export interface PermPopupHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  itemStartRow: number;
  rowsPerItem: number;
  options: readonly PermissionMenuOption[];
}

export interface InputHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  textStartCol: number;
  permLeft?: number | undefined;
  permRight?: number | undefined;
  permRow?: number | undefined;
  thinkingLeft?: number | undefined;
  thinkingRight?: number | undefined;
  thinkingRow?: number | undefined;
}

export interface SidebarHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  fileRows: Array<{ row: number; index: number; path: string }>;
  diffStartRow?: number | undefined;
  diffEndRow?: number | undefined;
}

export type TranscriptEntry =
  | { kind: "user"; text: string }
  | { kind: "thinking"; step: number }
  | { kind: "assistant"; text: string }
  | {
      kind: "tool";
      callId: string;
      name: string;
      argsPreview: string;
      rawArguments?: string | undefined;
      status: "running" | "ok" | "error";
      resultPreview?: string | undefined;
      fullOutput?: string | undefined;
      collapsed?: boolean | undefined;
      elapsedMs?: number | undefined;
    }
  | { kind: "turn_summary"; summary: TurnSummary; elapsedSec: string }
  | { kind: "info"; text: string }
  | { kind: "warning"; text: string }
  | { kind: "error"; text: string }
  | { kind: "raw"; text: string };

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const BG_MODAL_SURFACE = "\x1b[48;5;234m";
export const BG_MODAL_SELECTED = "\x1b[48;2;38;51;71m";

export function truncateByDisplayWidth(text: string, maxWidth: number): string {
  if (text.includes("\x1b")) {
    return truncateStyled(text, maxWidth);
  }
  if (displayWidth(text) <= maxWidth) {
    return text;
  }
  if (maxWidth <= 3) {
    return text.slice(0, Math.max(0, maxWidth));
  }
  let acc = "";
  let w = 0;
  for (const ch of text) {
    const cw = displayWidth(ch);
    if (w + cw > maxWidth - 3) {
      return `${acc}...`;
    }
    acc += ch;
    w += cw;
  }
  return acc;
}

export function truncateStyled(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) {
    return text;
  }
  let acc = "";
  let w = 0;
  let inEscape = false;
  for (const ch of text) {
    if (ch === "\x1b") {
      inEscape = true;
      acc += ch;
      continue;
    }
    if (inEscape) {
      acc += ch;
      if (ch === "m") {
        inEscape = false;
      }
      continue;
    }
    const cw = displayWidth(ch);
    if (w + cw > maxWidth - 3) {
      return acc + "...\x1b[0m";
    }
    acc += ch;
    w += cw;
  }
  return acc;
}

export function paintSurfaceRow(
  rawInner: string,
  innerW: number,
  options: {
    colorEnabled: boolean;
    themeBarCode: string;
    bgCode?: string | undefined;
    selectedBar?: boolean | undefined;
  }
): string {
  const bgCode = options.bgCode ?? BG_MODAL_SURFACE;
  const selectedBar = options.selectedBar ?? false;
  const padded = padDisplayEnd(truncateStyled(rawInner, innerW), innerW);
  if (!options.colorEnabled) {
    const prefix = selectedBar ? "▌ " : "  ";
    return `${prefix}${padded}  `;
  }
  const preserved = padded.replaceAll("\x1b[0m", `\x1b[0m${bgCode}`);
  const leftPrefix = selectedBar
    ? `\x1b[${options.themeBarCode}m${bgCode}▌\x1b[0m${bgCode} `
    : `${bgCode}  `;
  return `${leftPrefix}${preserved}  \x1b[0m`;
}

export function formatArgsPreview(rawArguments?: string): string {
  if (!rawArguments) {
    return "";
  }
  const compact = rawArguments.replace(/\s+/g, " ").trim();
  if (compact === "{}" || compact === "") {
    return "";
  }
  return compact.length > 56 ? `${compact.slice(0, 53)}...` : compact;
}

export function truncatePlain(text: string, maxWidth: number): string {
  if (text.length <= maxWidth) {
    return text;
  }
  return `...${text.slice(-(maxWidth - 3))}`;
}

export function sliceTailByWidth(text: string, maxWidth: number): string {
  const chars = [...text];
  let acc = "";
  let w = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i]!;
    const cw = displayWidth(ch);
    if (w + cw > maxWidth) {
      break;
    }
    acc = ch + acc;
    w += cw;
  }
  return acc;
}
