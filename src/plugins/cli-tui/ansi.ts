/**
 * LinEDA Official Plugin (cli-tui) - ANSI 样式、备用屏幕与终端宽度工具
 *
 * 零外部依赖，支持备用屏幕缓冲区 (Alternate Screen Buffer)、终端标题与 CJK 宽度计算。
 */

export const BG_PANEL_CODE = "\x1b[48;5;235m";
export const FG_PANEL_CODE = "\x1b[38;5;235m";
export const PLAN_THEME_COLOR = "38;5;75";
export const BUILD_THEME_COLOR = "38;5;141";

export interface AnsiStyle {
  readonly enabled: boolean;
  bold(text: string): string;
  dim(text: string): string;
  accent(text: string): string;
  blue(text: string): string;
  purple(text: string): string;
  cyan(text: string): string;
  green(text: string): string;
  red(text: string): string;
  yellow(text: string): string;
  gray(text: string): string;
  muted(text: string): string;
  light(text: string): string;
  brightWhite(text: string): string;
  bgPanel(text: string): string;
  /**
   * 在深色卡片背景中安全渲染内含 ANSI 样式的文本，防止内部 \x1b[0m 洗掉背景色。
   */
  cardRow(barColorCode: string, content: string, innerWidth: number): string;
  /**
   * 卡片顶部 0.5 字符高边界（下半块 ▄，不含宽蓝色缺口）。
   */
  cardHalfTop(innerWidth: number, barColorCode?: string): string;
  /**
   * 卡片底部 0.5 字符高边界（上半块 ▀），下方自带 0.5 字符透明间距。
   */
  cardHalfBottom(innerWidth: number, barColorCode?: string): string;
  /**
   * 渲染带前景与背景的双像素半块字符（用于 3D 阴影像素 Logo）。
   */
  pixel(fgCode: string, bgCode: string | null, ch: string): string;
}

function wrap(enabled: boolean, code: string, text: string): string {
  if (!enabled || text.length === 0) {
    return text;
  }
  return `\x1b[${code}m${text}\x1b[0m`;
}

export function createAnsiStyle(enabled: boolean): AnsiStyle {
  return {
    enabled,
    bold: (t) => wrap(enabled, "1", t),
    dim: (t) => wrap(enabled, "2", t),
    accent: (t) => wrap(enabled, "38;5;209", t),
    blue: (t) => wrap(enabled, PLAN_THEME_COLOR, t),
    purple: (t) => wrap(enabled, BUILD_THEME_COLOR, t),
    cyan: (t) => wrap(enabled, "36", t),
    green: (t) => wrap(enabled, "32", t),
    red: (t) => wrap(enabled, "31", t),
    yellow: (t) => wrap(enabled, "33", t),
    gray: (t) => wrap(enabled, "90", t),
    muted: (t) => wrap(enabled, "38;5;245", t),
    light: (t) => wrap(enabled, "38;5;252", t),
    brightWhite: (t) => wrap(enabled, "97", t),
    bgPanel: (t) => wrap(enabled, "48;5;235", t),
    cardRow(barColorCode: string, content: string, innerWidth: number): string {
      const padded = padDisplayEnd(content, innerWidth);
      if (!enabled) {
        return `┃ ${padded} `;
      }
      const preserved = padded.replaceAll("\x1b[0m", `\x1b[0m${BG_PANEL_CODE}`);
      return `\x1b[${barColorCode};48;5;235m▌\x1b[0m${BG_PANEL_CODE} ${preserved} \x1b[0m`;
    },
    cardHalfTop(innerWidth: number, barColorCode = PLAN_THEME_COLOR): string {
      return this.cardRow(barColorCode, "", innerWidth);
    },
    cardHalfBottom(innerWidth: number, barColorCode = PLAN_THEME_COLOR): string {
      return this.cardRow(barColorCode, "", innerWidth);
    },
    pixel(fgCode: string, bgCode: string | null, ch: string): string {
      if (!enabled) {
        return ch;
      }
      if (bgCode) {
        return `\x1b[${fgCode};${bgCode}m${ch}\x1b[0m`;
      }
      return `\x1b[${fgCode}m${ch}\x1b[0m`;
    }
  };
}

export const ANSI_CLEAR_LINE = "\r\x1b[2K";
export const ANSI_CLEAR_SCREEN = "\x1b[2J\x1b[H";
export const ANSI_SYNC_START = "\x1b[?2026h";
export const ANSI_SYNC_END = "\x1b[?2026l";
export const ANSI_ENTER_ALT_SCREEN = "\x1b[?1049h\x1b[2J\x1b[H";
export const ANSI_EXIT_ALT_SCREEN = "\x1b[?1049l";
export const ANSI_HIDE_CURSOR = "\x1b[?25l";
export const ANSI_SHOW_CURSOR = "\x1b[?25h";
export const ANSI_ENABLE_MOUSE = "\x1b[?1000h\x1b[?1006h";
export const ANSI_DISABLE_MOUSE = "\x1b[?1006l\x1b[?1000l";

export function moveTo(row: number, col: number): string {
  return `\x1b[${Math.max(1, row)};${Math.max(1, col)}H`;
}

export function setTerminalTitle(title: string): string {
  return `\x1b]0;${title}\x07`;
}

const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

export function charDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x2fffd)
  ) {
    return 2;
  }
  return 1;
}

/**
 * 计算终端显示宽度（CJK 全角字符计为 2 列）。
 */
export function displayWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    width += charDisplayWidth(ch);
  }
  return width;
}

export function padDisplayEnd(text: string, targetWidth: number): string {
  const w = displayWidth(text);
  if (w >= targetWidth) {
    return text;
  }
  return text + " ".repeat(targetWidth - w);
}

function isBreakAfterChar(ch: string, cw: number): boolean {
  if (cw === 2) {
    return true;
  }
  return ch === " " || ch === "\t" || ch === "," || ch === ";" || ch === "/" || ch === "|";
}

/**
 * 按终端显示宽度安全换行（优先在空格、标点、斜杠与 CJK 字符边界断行，避免英文单词/标识符腰斩）。
 */
export function wrapDisplayLines(text: string, maxWidth: number): string[] {
  const width = Math.max(10, maxWidth);
  const rawLines = text.split(/\r?\n/);
  const result: string[] = [];

  for (const rawLine of rawLines) {
    if (rawLine === "") {
      result.push("");
      continue;
    }
    let current = "";
    let currentWidth = 0;
    let inEscape = false;
    let lastBreakIdx = -1;

    for (const ch of rawLine) {
      if (ch === "\x1b") {
        inEscape = true;
        current += ch;
        continue;
      }
      if (inEscape) {
        current += ch;
        if (ch === "m") {
          inEscape = false;
        }
        continue;
      }
      const cw = charDisplayWidth(ch);
      if (currentWidth + cw > width && current.length > 0) {
        if (lastBreakIdx > 0) {
          const head = current.slice(0, lastBreakIdx).replace(/[ \t]+$/, "");
          const tail = current.slice(lastBreakIdx).replace(/^[ \t]+/, "") + ch;
          if (head.length > 0) {
            result.push(head);
            current = tail;
            currentWidth = displayWidth(current);
            lastBreakIdx = isBreakAfterChar(ch, cw) ? current.length : -1;
            continue;
          }
        }
        result.push(current);
        current = ch === " " ? "" : ch;
        currentWidth = current === "" ? 0 : cw;
        lastBreakIdx = -1;
      } else {
        current += ch;
        currentWidth += cw;
        if (isBreakAfterChar(ch, cw)) {
          lastBreakIdx = current.length;
        }
      }
    }
    result.push(current);
  }

  return result;
}
