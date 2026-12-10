/**
 * LinEDA TUI 欢迎页 Logo，沿用 1.1.1 的半块字模与阴影配色。
 */

import { definePlugin, PLUGIN_API_VERSION, TuiLogoKey } from "lincode/sdk";

function buildLogoLines(useColor: boolean): readonly string[] {
  const pixel = (foreground: string, background: string | null, glyph: string): string => {
    if (!useColor) {
      return glyph;
    }
    const color = background ? `${foreground};${background}` : foreground;
    return `\x1b[${color}m${glyph}\x1b[0m`;
  };

  const linGlyphs = [
    ["MM....", "MM....", "MM....", "MM....", "MM....", "MM....", "MMSSSS", "MMMMMM"],
    ["MMMMMM", "SSMMSS", "..MM..", "..MM..", "..MM..", "..MM..", "SSMMSS", "MMMMMM"],
    ["MM..MM", "MMM.MM", "MMMMMM", "MM.MMM", "MM..MM", "MM..MM", "MM..MM", "MM..MM"]
  ];

  const edaGlyphs = [
    ["MMMMMM", "MMSSSS", "MM....", "MMMMM.", "MMSSSS", "MM....", "MMSSSS", "MMMMMM"],
    ["MMMMM.", "MMSSMM", "MM..MM", "MM..MM", "MM..MM", "MM..MM", "MMSSMM", "MMMMM."],
    [".MMMM.", "MMSSMM", "MM..MM", "MMMMMM", "MMSSMM", "MM..MM", "MM..MM", "MM..MM"]
  ];

  const renderGroup = (glyphs: string[][], fgMain: string): string[] => {
    const fgShadow = "38;5;238";
    const bgShadow = "48;5;238";
    const rows: string[] = ["", "", "", ""];

    for (let g = 0; g < glyphs.length; g++) {
      const bitmap = glyphs[g]!;
      const w = bitmap[0]!.length;
      for (let tr = 0; tr < 4; tr++) {
        const topRow = bitmap[tr * 2]!;
        const botRow = bitmap[tr * 2 + 1]!;
        let seg = "";
        for (let c = 0; c < w; c++) {
          const t = topRow[c]!;
          const b = botRow[c]!;
          if (t === "M" && b === "M") {
            seg += pixel(fgMain, null, "█");
          } else if (t === "S" && b === "S") {
            seg += pixel(fgShadow, null, "█");
          } else if (t === "M" && b === "S") {
            seg += pixel(fgMain, bgShadow, "▀");
          } else if (t === "S" && b === "M") {
            seg += pixel(fgMain, bgShadow, "▄");
          } else if (t === "M" && b === ".") {
            seg += pixel(fgMain, null, "▀");
          } else if (t === "." && b === "M") {
            seg += pixel(fgMain, null, "▄");
          } else if (t === "S" && b === ".") {
            seg += pixel(fgShadow, null, "▀");
          } else if (t === "." && b === "S") {
            seg += pixel(fgShadow, null, "▄");
          } else {
            seg += " ";
          }
        }
        rows[tr] += (g > 0 ? " " : "") + seg;
      }
    }
    return rows;
  };

  const leftRows = renderGroup(linGlyphs, "38;5;246");
  const rightRows = renderGroup(edaGlyphs, "97");
  return [0, 1, 2, 3].map((i) => `${leftRows[i]!} ${rightRows[i]!}`);
}

export default definePlugin({
  id: "lineda-tui-logo",
  version: "0.1.0",
  apiVersion: PLUGIN_API_VERSION,
  provides: [TuiLogoKey],

  activate(ctx) {
    const colorLines = buildLogoLines(true);
    const plainLines = buildLogoLines(false);
    ctx.provide(TuiLogoKey, {
      renderLines: (useColor) => useColor ? colorLines : plainLines
    });
  }
});
