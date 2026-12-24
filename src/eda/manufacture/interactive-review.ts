/**
 * LinEDA - 零依赖交互式原理图/PCB HTML 审阅器与审查报告生成器 (interactive-review)
 *
 * 借鉴离线矢量审阅与双向定位思路，基于 `Eprj3GeometryReport` 与 `EdaVerifyReport` 生成两个单文件 HTML：
 * - `preview.html`：多页原理图 + PCB 矢量 SVG 审阅器，支持缩放平移、功能分区跳转、位号/网络自动补全搜索、
 *   点击器件/网络双向高亮、以及 URL Hash 定位（`#part=U1` / `#net=VBUS` / `#pcb&part=U1`）；
 * - `review.html`：结构化校验与交付审阅报告，每个诊断项的位号与网络名自动生成指向 `preview.html` 的深链。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { resolveSafeWritePath } from "lincode/workspace";
import type {
  DesignSchGroupBoxSpec,
  DesignSpec,
  EdaDeliveryReport,
  EdaVerifyFinding,
  EdaVerifyGate,
  EdaVerifyReport,
  Eprj3GeometryReport,
  Eprj3PcbGeometry,
  Eprj3SchComponentGeometry,
  Eprj3SheetGeometry
} from "../contracts/eda.ts";
import { isGroundNet, isPowerNetName } from "../shared/net-semantics.ts";

export interface InteractivePreviewOptions {
  readonly designSpec?: DesignSpec | undefined;
  readonly verifyReport?: EdaVerifyReport | undefined;
  readonly title?: string | undefined;
  readonly reviewLink?: string | undefined;
}

export interface InteractiveReviewOptions {
  readonly geometry?: Eprj3GeometryReport | undefined;
  readonly deliveryReport?: EdaDeliveryReport | undefined;
  readonly previewLink?: string | undefined;
}

interface ViewerPinItem {
  readonly x: number;
  readonly y: number;
  readonly net: string | null;
  readonly num: string;
  readonly name: string;
}

interface ViewerPartItem {
  readonly ref: string;
  readonly value: string;
  readonly device: string;
  readonly footprint?: string | undefined;
  readonly lcsc?: string | undefined;
  readonly box: readonly [number, number, number, number];
  readonly pins: readonly ViewerPinItem[];
}

interface ViewerFrameItem {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly title: string;
}

interface ViewerViewData {
  readonly id: string;
  readonly label: string;
  readonly kind: "sch" | "pcb";
  readonly width: number;
  readonly height: number;
  readonly svg: string;
  readonly parts: readonly ViewerPartItem[];
  readonly wires: readonly string[];
  readonly frames: readonly ViewerFrameItem[];
}

const BLUE = "#124e7e";
const TEAL = "#08696b";
const INK = "#18344b";
const MUTED = "#476378";
const PIN_COL = "#b4252c";
const WIRE_COL = "#087447";
const PWR_COL = "#993a30";

function escHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

function fmt(n: number): string {
  const rounded = Math.round(n * 100) / 100;
  return Number.isFinite(rounded) ? String(rounded) : "0";
}

function estimateTextUnits(text: string): number {
  let sum = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 65;
    if (code >= 0x2e80) sum += 1.0;
    else if ("il.: |!".includes(ch)) sum += 0.34;
    else sum += 0.64;
  }
  return Math.max(1, sum);
}

function refPrefix(ref: string): string {
  const m = /^[A-Za-z]+/.exec(ref.trim());
  return m ? m[0].toUpperCase() : "";
}

function isPowerLike(net: string): boolean {
  return isGroundNet(net) || isPowerNetName(net);
}

function buildPinNetMapFromSpec(spec: DesignSpec | undefined): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!spec) return map;
  for (const [netName, members] of Object.entries(spec.nets)) {
    for (const member of members) {
      map.set(member, netName);
    }
  }
  return map;
}

function buildNcSetFromSpec(spec: DesignSpec | undefined): ReadonlySet<string> {
  const set = new Set<string>();
  if (!spec) return set;
  for (const comp of spec.components) {
    for (const pin of comp.ncPins ?? []) {
      set.add(`${comp.ref}.${pin}`);
    }
  }
  return set;
}

function buildSheetPinNetLookup(
  sheet: Eprj3SheetGeometry,
  specPinNet: ReadonlyMap<string, string>
): ReadonlyMap<string, string> {
  const map = new Map<string, string>(specPinNet);
  const eps = 1.0;
  for (const comp of sheet.components) {
    if (comp.kind !== "component") continue;
    for (const pin of comp.pins) {
      const key = `${comp.designator}.${pin.number}`;
      if (pin.netName && pin.netName.trim() !== "") {
        map.set(key, pin.netName.trim());
        continue;
      }
      if (map.has(key)) continue;
      // 回退：从接触该引脚的命名导线或全局电源/端口符号推断网络名
      for (const flag of sheet.components) {
        if ((flag.kind === "power" || flag.kind === "port") && flag.globalNet) {
          if (Math.hypot(pin.sheetAt.x - flag.origin.x, pin.sheetAt.y - flag.origin.y) <= eps) {
            map.set(key, flag.globalNet);
            break;
          }
        }
      }
      if (map.has(key)) continue;
      for (const wire of sheet.wires) {
        if (!wire.netName) continue;
        const hit = wire.segments.some((seg) => {
          const minX = Math.min(seg.start.x, seg.end.x) - eps;
          const maxX = Math.max(seg.start.x, seg.end.x) + eps;
          const minY = Math.min(seg.start.y, seg.end.y) - eps;
          const maxY = Math.max(seg.start.y, seg.end.y) + eps;
          if (pin.sheetAt.x < minX || pin.sheetAt.x > maxX || pin.sheetAt.y < minY || pin.sheetAt.y > maxY) {
            return false;
          }
          const dx = seg.end.x - seg.start.x;
          const dy = seg.end.y - seg.start.y;
          const len = Math.hypot(dx, dy);
          if (len < 1e-4) return Math.hypot(pin.sheetAt.x - seg.start.x, pin.sheetAt.y - seg.start.y) <= eps;
          return Math.abs((pin.sheetAt.x - seg.start.x) * dy - (pin.sheetAt.y - seg.start.y) * dx) / len <= eps;
        });
        if (hit) {
          map.set(key, wire.netName);
          break;
        }
      }
    }
  }
  return map;
}

function drawSvgText(
  lines: string[],
  x: number,
  y: number,
  value: string,
  opts?: {
    readonly size?: number;
    readonly color?: string;
    readonly align?: "start" | "middle" | "end";
    readonly bold?: boolean;
    readonly limit?: number;
  }
): void {
  if (!value) return;
  let size = opts?.size ?? 10;
  if (opts?.limit && opts.limit > 0) {
    size = Math.min(size, opts.limit / estimateTextUnits(value));
  }
  const color = opts?.color ?? INK;
  const align = opts?.align ?? "start";
  const weight = opts?.bold ? 700 : 400;
  lines.push(
    `<text x="${fmt(x)}" y="${fmt(y + size * 0.34)}" fill="${color}" text-anchor="${align}" font-size="${fmt(size)}" font-weight="${weight}">${escHtml(value)}</text>`
  );
}

function renderSchematicView(
  sheet: Eprj3SheetGeometry,
  index: number,
  spec: DesignSpec | undefined,
  specPinNet: ReadonlyMap<string, string>,
  ncPins: ReadonlySet<string>
): ViewerViewData {
  const compSpecByRef = new Map((spec?.components ?? []).map((c) => [c.ref, c] as const));
  const sheetGroups: readonly DesignSchGroupBoxSpec[] = (spec?.sch.groups ?? []).filter(
    (g) => !g.sheet || g.sheet === sheet.sheetName
  );
  const pinNetLookup = buildSheetPinNetLookup(sheet, specPinNet);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const expand = (x: number, y: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  for (const c of sheet.components) {
    if (c.kind === "frame") continue;
    expand(c.bbox.minX, c.bbox.minY);
    expand(c.bbox.maxX, c.bbox.maxY);
    for (const p of c.pins) expand(p.sheetAt.x, p.sheetAt.y);
  }
  for (const w of sheet.wires) {
    for (const s of w.segments) {
      expand(s.start.x, s.start.y);
      expand(s.end.x, s.end.y);
    }
  }
  for (const g of sheetGroups) {
    expand(g.x, g.y);
    expand(g.x + g.width, g.y + g.height);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 1170;
    maxY = 825;
  }

  const pad = 65;
  const originX = Math.floor(minX - pad);
  const originY = Math.floor(minY - pad);
  const viewW = Math.max(400, Math.ceil(maxX - minX + pad * 2));
  const viewH = Math.max(300, Math.ceil(maxY - minY + pad * 2));
  const sx = (x: number): number => x - originX;
  const sy = (y: number): number => viewH - (y - originY);

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fmt(viewW)} ${fmt(viewH)}" width="${fmt(viewW)}" height="${fmt(viewH)}" font-family="Arial, 'Microsoft YaHei', sans-serif" stroke-linejoin="round">`
  );
  lines.push(`<rect x="0" y="0" width="${fmt(viewW)}" height="${fmt(viewH)}" fill="#ffffff"/>`);
  lines.push(
    `<rect x="8" y="8" width="${fmt(viewW - 16)}" height="${fmt(viewH - 16)}" fill="none" stroke="#688495" stroke-width="1.2"/>`
  );

  // 1. 功能分区框
  const frames: ViewerFrameItem[] = [];
  for (let fi = 0; fi < sheetGroups.length; fi += 1) {
    const g = sheetGroups[fi]!;
    const fx = sx(g.x);
    const fy = sy(g.y + g.height);
    const fw = g.width;
    const fh = g.height;
    frames.push({ x: fx, y: fy, w: fw, h: fh, title: g.title });
    const isPowerGroup = /供电|充电|稳压|电源|电流|电池|LDO|POWER|BUCK/i.test(g.title);
    const stroke = isPowerGroup ? TEAL : BLUE;
    const headerBg = isPowerGroup ? "#e9f5f2" : "#edf4fa";
    lines.push(`<rect x="${fmt(fx)}" y="${fmt(fy)}" width="${fmt(fw)}" height="${fmt(fh)}" fill="#ffffff" stroke="${stroke}" stroke-width="1.2"/>`);
    lines.push(`<rect x="${fmt(fx + 0.6)}" y="${fmt(fy + 0.6)}" width="${fmt(Math.max(1, fw - 1.2))}" height="24" fill="${headerBg}"/>`);
    lines.push(`<rect x="${fmt(fx)}" y="${fmt(fy)}" width="30" height="25" fill="${stroke}"/>`);
    drawSvgText(lines, fx + 15, fy + 12.5, String(fi + 1).padStart(2, "0"), { size: 10, color: "#ffffff", align: "middle", bold: true });
    drawSvgText(lines, fx + 38, fy + 12.5, g.title, { size: 11, color: stroke, align: "start", bold: true, limit: Math.max(40, fw - 46) });
  }

  // 2. 导线与节点射线统计（用于精确绘制三路以上红点连接）
  const wireNets: string[] = [];
  const nodeRays = new Map<string, Set<string>>();
  const pinCountsAtNode = new Map<string, number>();
  const nodeCoords = new Map<string, readonly [number, number]>();
  const nKey = (net: string, x: number, y: number): string => `${net}::${Math.round(x * 2) / 2},${Math.round(y * 2) / 2}`;

  for (const w of sheet.wires) {
    const net = w.netName?.trim() || `WIRE_${w.recordId}`;
    const idx = wireNets.length;
    wireNets.push(net);
    lines.push(`<g data-wire="${idx}" data-net="${escHtml(net)}"><title>${escHtml(net)}</title>`);
    const endpoints: Array<readonly [number, number]> = [];
    for (const seg of w.segments) {
      const x1 = sx(seg.start.x);
      const y1 = sy(seg.start.y);
      const x2 = sx(seg.end.x);
      const y2 = sy(seg.end.y);
      lines.push(`<path d="M${fmt(x1)} ${fmt(y1)}L${fmt(x2)} ${fmt(y2)}" fill="none" stroke="${WIRE_COL}" stroke-width="1.35"/>`);
      endpoints.push([seg.start.x, seg.start.y], [seg.end.x, seg.end.y]);
    }
    for (const [ex, ey] of endpoints) {
      const key = nKey(net, ex, ey);
      nodeCoords.set(key, [sx(ex), sy(ey)]);
      const rays = nodeRays.get(key) ?? new Set<string>();
      for (const seg of w.segments) {
        const minSx = Math.min(seg.start.x, seg.end.x) - 0.5;
        const maxSx = Math.max(seg.start.x, seg.end.x) + 0.5;
        const minSy = Math.min(seg.start.y, seg.end.y) - 0.5;
        const maxSy = Math.max(seg.start.y, seg.end.y) + 0.5;
        if (ex >= minSx && ex <= maxSx && ey >= minSy && ey <= maxSy) {
          for (const pt of [seg.start, seg.end]) {
            if (Math.hypot(pt.x - ex, pt.y - ey) > 0.25) {
              const rx = Math.sign(pt.x - ex);
              const ry = Math.sign(pt.y - ey);
              rays.add(`${rx},${ry}`);
            }
          }
        }
      }
      nodeRays.set(key, rays);
    }
    // 非电源/地网络在最长线段中点标注紧凑网名，便于人工读图
    if (w.netName && !isPowerLike(w.netName) && w.segments.length > 0) {
      let longest = w.segments[0]!;
      let bestLen = 0;
      for (const seg of w.segments) {
        const len = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y);
        if (len > bestLen) {
          bestLen = len;
          longest = seg;
        }
      }
      if (bestLen >= 12) {
        const mx = sx((longest.start.x + longest.end.x) / 2);
        const my = sy((longest.start.y + longest.end.y) / 2) - 5;
        drawSvgText(lines, mx, my, w.netName, { size: 7.8, color: BLUE, align: "middle", bold: true });
      }
    }
    lines.push("</g>");
  }

  // 3. 电源/地/端口符号
  for (const c of sheet.components) {
    if (c.kind !== "power" && c.kind !== "port") continue;
    const net = c.globalNet?.trim() || c.designator;
    const fx = sx(c.origin.x);
    const fy = sy(c.origin.y);
    const idx = wireNets.length;
    wireNets.push(net);
    lines.push(`<g data-wire="${idx}" data-net="${escHtml(net)}"><title>${escHtml(net)}</title>`);
    if (c.kind === "power" && isGroundNet(net)) {
      lines.push(`<path d="M${fmt(fx)} ${fmt(fy)}L${fmt(fx)} ${fmt(fy + 6)}" fill="none" stroke="${PIN_COL}" stroke-width="1.2"/>`);
      lines.push(`<path d="M${fmt(fx - 7)} ${fmt(fy + 6)}L${fmt(fx + 7)} ${fmt(fy + 6)}" fill="none" stroke="${PIN_COL}" stroke-width="1.3"/>`);
      lines.push(`<path d="M${fmt(fx - 4.5)} ${fmt(fy + 8.8)}L${fmt(fx + 4.5)} ${fmt(fy + 8.8)}" fill="none" stroke="${PIN_COL}" stroke-width="1.2"/>`);
      lines.push(`<path d="M${fmt(fx - 2)} ${fmt(fy + 11.6)}L${fmt(fx + 2)} ${fmt(fy + 11.6)}" fill="none" stroke="${PIN_COL}" stroke-width="1.1"/>`);
      if (net.toUpperCase() !== "GND") {
        drawSvgText(lines, fx, fy + 18, net, { size: 7.5, color: PWR_COL, align: "middle", bold: true });
      }
    } else if (c.kind === "power") {
      lines.push(`<path d="M${fmt(fx)} ${fmt(fy)}L${fmt(fx)} ${fmt(fy - 9)}" fill="none" stroke="${PIN_COL}" stroke-width="1.2"/>`);
      lines.push(`<path d="M${fmt(fx - 6)} ${fmt(fy - 9)}L${fmt(fx + 6)} ${fmt(fy - 9)}" fill="none" stroke="${PIN_COL}" stroke-width="1.5"/>`);
      drawSvgText(lines, fx, fy - 15, net, { size: 8.5, color: "#1859b4", align: "middle", bold: true });
    } else {
      lines.push(`<circle cx="${fmt(fx)}" cy="${fmt(fy)}" r="2.6" fill="#0d9488"/>`);
      drawSvgText(lines, fx + 5, fy, net, { size: 8, color: TEAL, align: "start", bold: true });
    }
    lines.push("</g>");
  }

  // 4. 常规元件
  const parts: ViewerPartItem[] = [];
  const drawComponent = (c: Eprj3SchComponentGeometry): void => {
    const partIdx = parts.length;
    const compSpec = compSpecByRef.get(c.designator);
    const l = sx(c.bbox.minX);
    const r = sx(c.bbox.maxX);
    const t = sy(c.bbox.maxY);
    const b = sy(c.bbox.minY);
    const prefix = refPrefix(c.designator);

    const viewerPins: ViewerPinItem[] = c.pins.map((p) => {
      const key = `${c.designator}.${p.number}`;
      const isNc = ncPins.has(key);
      const net = isNc ? null : (pinNetLookup.get(key) ?? null);
      if (net) {
        const nk = nKey(net, p.sheetAt.x, p.sheetAt.y);
        pinCountsAtNode.set(nk, (pinCountsAtNode.get(nk) ?? 0) + 1);
      }
      return {
        x: sx(p.sheetAt.x),
        y: sy(p.sheetAt.y),
        net,
        num: p.number,
        name: p.name
      };
    });

    const titleSummary = [c.designator, c.value, compSpec?.lcsc, c.deviceName].filter(Boolean).join(" · ");
    lines.push(`<g data-part="${partIdx}" data-ref="${escHtml(c.designator)}"><title>${escHtml(titleSummary)}</title>`);

    const isTwoPinAligned =
      viewerPins.length === 2 &&
      (Math.abs(viewerPins[0]!.x - viewerPins[1]!.x) <= 1 || Math.abs(viewerPins[0]!.y - viewerPins[1]!.y) <= 1);

    if (isTwoPinAligned && (prefix === "R" || prefix === "C" || prefix === "L")) {
      const p0 = viewerPins[0]!;
      const p1 = viewerPins[1]!;
      const d = Math.hypot(p1.x - p0.x, p1.y - p0.y) / 2;
      const vertical = Math.abs(p0.x - p1.x) <= 1;
      const mx = (p0.x + p1.x) / 2;
      const my = (p0.y + p1.y) / 2;
      const k = Math.min(d * 0.72, prefix === "C" ? 2.5 : prefix === "L" ? 13 : 9);
      lines.push(`<g transform="translate(${fmt(mx)} ${fmt(my)}) rotate(${vertical ? 90 : 0})">`);
      lines.push(`<path d="M${fmt(-d)} 0L${fmt(-k)} 0M${fmt(k)} 0L${fmt(d)} 0" fill="none" stroke="${PIN_COL}" stroke-width="1.2"/>`);
      if (prefix === "C") {
        lines.push(`<path d="M${fmt(-k)} -7L${fmt(-k)} 7M${fmt(k)} -7L${fmt(k)} 7" fill="none" stroke="${PIN_COL}" stroke-width="1.6"/>`);
      } else if (prefix === "L") {
        const step = k / 2;
        lines.push(`<path d="M${fmt(-k)} 0 a${fmt(step / 2)} 4 0 0 1 ${fmt(step)} 0 a${fmt(step / 2)} 4 0 0 1 ${fmt(step)} 0 a${fmt(step / 2)} 4 0 0 1 ${fmt(step)} 0 a${fmt(step / 2)} 4 0 0 1 ${fmt(step)} 0" fill="none" stroke="${PIN_COL}" stroke-width="1.2"/>`);
      } else {
        lines.push(`<rect x="${fmt(-k)}" y="-3.8" width="${fmt(2 * k)}" height="7.6" fill="#ffffff" stroke="${PIN_COL}" stroke-width="1.2"/>`);
      }
      lines.push("</g>");
    } else if (isTwoPinAligned && (prefix === "D" || prefix === "LED")) {
      const p0 = viewerPins[0]!;
      const p1 = viewerPins[1]!;
      const d = Math.hypot(p1.x - p0.x, p1.y - p0.y) / 2;
      const angle = (Math.atan2(p1.y - p0.y, p1.x - p0.x) * 180) / Math.PI;
      const mx = (p0.x + p1.x) / 2;
      const my = (p0.y + p1.y) / 2;
      const k = Math.min(d * 0.58, 5.5);
      lines.push(`<g transform="translate(${fmt(mx)} ${fmt(my)}) rotate(${fmt(angle)})">`);
      lines.push(`<path d="M${fmt(-d)} 0L${fmt(-k)} 0M${fmt(k)} 0L${fmt(d)} 0" fill="none" stroke="${PIN_COL}" stroke-width="1.2"/>`);
      lines.push(`<path d="M${fmt(-k)} -6L${fmt(k)} 0L${fmt(-k)} 6Z" fill="#ffffff" stroke="${PIN_COL}" stroke-width="1.2"/>`);
      lines.push(`<path d="M${fmt(k)} -6L${fmt(k)} 6" fill="none" stroke="${PIN_COL}" stroke-width="1.5"/>`);
      if (prefix === "LED") {
        lines.push(`<path d="M0 -7l4.5 -5m-2.5 0.8l2.5 -0.8 -0.4 2.5M4 -5l4.5 -5m-2.5 0.8l2.5 -0.8 -0.4 2.5" fill="none" stroke="${PIN_COL}" stroke-width="0.9"/>`);
      }
      lines.push("</g>");
    } else {
      const bw = Math.max(10, r - l);
      const bh = Math.max(10, b - t);
      lines.push(`<rect x="${fmt(l)}" y="${fmt(t)}" width="${fmt(bw)}" height="${fmt(bh)}" fill="#fffef7" stroke="${PIN_COL}" stroke-width="1.2"/>`);
      for (const vp of viewerPins) {
        // 引脚短线连到本体最近边
        const cx = Math.max(l, Math.min(r, vp.x));
        const cy = Math.max(t, Math.min(b, vp.y));
        if (Math.hypot(vp.x - cx, vp.y - cy) > 0.5) {
          lines.push(`<path d="M${fmt(vp.x)} ${fmt(vp.y)}L${fmt(cx)} ${fmt(cy)}" fill="none" stroke="${PIN_COL}" stroke-width="1.1"/>`);
        }
        lines.push(`<circle cx="${fmt(vp.x)}" cy="${fmt(vp.y)}" r="1.7" fill="${PIN_COL}"/>`);
        if (viewerPins.length >= 3) {
          const onLeft = vp.x <= l + 1;
          const onRight = vp.x >= r - 1;
          if (onLeft || onRight) {
            drawSvgText(lines, onLeft ? l + 3 : r - 3, vp.y, vp.name || vp.num, {
              size: 7,
              color: INK,
              align: onLeft ? "start" : "end",
              limit: Math.max(12, bw / 2 - 4)
            });
            drawSvgText(lines, (vp.x + cx) / 2, vp.y - 3.6, vp.num, { size: 6.2, color: MUTED, align: "middle" });
          } else {
            drawSvgText(lines, vp.x + 3, (vp.y + cy) / 2, vp.num, { size: 6.2, color: MUTED, align: "start" });
          }
        }
      }
    }

    // NC 绿色叉号
    for (const vp of viewerPins) {
      if (vp.net === null && ncPins.has(`${c.designator}.${vp.num}`)) {
        lines.push(
          `<path d="M${fmt(vp.x - 3.5)} ${fmt(vp.y - 3.5)}L${fmt(vp.x + 3.5)} ${fmt(vp.y + 3.5)}M${fmt(vp.x + 3.5)} ${fmt(vp.y - 3.5)}L${fmt(vp.x - 3.5)} ${fmt(vp.y + 3.5)}" fill="none" stroke="#239451" stroke-width="1.1"/>`
        );
      }
    }

    const labelX = (l + r) / 2;
    const labelY = t - 8;
    drawSvgText(lines, labelX, labelY - 6, c.designator, { size: 8.8, color: BLUE, align: "middle", bold: true });
    drawSvgText(lines, labelX, labelY + 3, c.value, { size: 7.8, color: INK, align: "middle", limit: Math.max(48, r - l + 30) });
    lines.push("</g>");

    parts.push({
      ref: c.designator,
      value: c.value,
      device: c.deviceName || compSpec?.device || "",
      ...(compSpec?.footprint ? { footprint: compSpec.footprint } : {}),
      ...(compSpec?.lcsc ? { lcsc: compSpec.lcsc } : {}),
      box: [l, t, r, b],
      pins: viewerPins
    });
  };

  for (const c of sheet.components) {
    if (c.kind === "component") drawComponent(c);
  }

  // 5. 导线三路以上连接红点
  for (const [key, rays] of nodeRays.entries()) {
    const degree = rays.size + (pinCountsAtNode.get(key) ?? 0);
    if (degree >= 3) {
      const pt = nodeCoords.get(key);
      if (pt) {
        lines.push(`<circle cx="${fmt(pt[0])}" cy="${fmt(pt[1])}" r="2.2" fill="#c83426"/>`);
      }
    }
  }

  lines.push("</svg>");
  return {
    id: `sch-${index}-${sheet.sheetName}`,
    label: `原理图 · ${sheet.sheetName}`,
    kind: "sch",
    width: viewW,
    height: viewH,
    svg: lines.join("\n"),
    parts,
    wires: wireNets,
    frames
  };
}

function renderPcbView(pcb: Eprj3PcbGeometry, index: number, spec: DesignSpec | undefined): ViewerViewData {
  const compSpecByRef = new Map((spec?.components ?? []).map((c) => [c.ref, c] as const));
  let minX = pcb.outline?.bbox.minX ?? Number.POSITIVE_INFINITY;
  let minY = pcb.outline?.bbox.minY ?? Number.POSITIVE_INFINITY;
  let maxX = pcb.outline?.bbox.maxX ?? Number.NEGATIVE_INFINITY;
  let maxY = pcb.outline?.bbox.maxY ?? Number.NEGATIVE_INFINITY;
  const expand = (x: number, y: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const c of pcb.components) {
    expand(c.bbox.minX, c.bbox.minY);
    expand(c.bbox.maxX, c.bbox.maxY);
  }
  for (const t of pcb.tracks) {
    expand(t.start.x, t.start.y);
    expand(t.end.x, t.end.y);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 1200;
    maxY = 800;
  }

  const pad = 120;
  const originX = Math.floor(minX - pad);
  const originY = Math.floor(minY - pad);
  const viewW = Math.max(400, Math.ceil(maxX - minX + pad * 2));
  const viewH = Math.max(300, Math.ceil(maxY - minY + pad * 2));
  const sx = (x: number): number => x - originX;
  const sy = (y: number): number => viewH - (y - originY);

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fmt(viewW)} ${fmt(viewH)}" width="${fmt(viewW)}" height="${fmt(viewH)}" font-family="Arial, 'Microsoft YaHei', sans-serif" stroke-linecap="round" stroke-linejoin="round">`
  );
  lines.push(`<rect x="0" y="0" width="${fmt(viewW)}" height="${fmt(viewH)}" fill="#0f171e"/>`);

  if (pcb.outline) {
    const ox = sx(pcb.outline.bbox.minX);
    const oy = sy(pcb.outline.bbox.maxY);
    const ow = pcb.outline.bbox.maxX - pcb.outline.bbox.minX;
    const oh = pcb.outline.bbox.maxY - pcb.outline.bbox.minY;
    const rx = pcb.outline.cornerRadiusMil ?? 0;
    lines.push(
      `<rect x="${fmt(ox)}" y="${fmt(oy)}" width="${fmt(ow)}" height="${fmt(oh)}" rx="${fmt(rx)}" fill="#122e24" stroke="#facc15" stroke-width="6"/>`
    );
  }

  const wireNets: string[] = [];
  // 先画底层走线，再画顶层走线
  for (const layerPass of [2, 1] as const) {
    const layerTag = layerPass === 2 ? "bottom" : "top";
    const stroke = layerPass === 2 ? "#38bdf8" : "#ef4444";
    lines.push(`<g data-layer="${layerTag}">`);
    for (const tr of pcb.tracks) {
      if ((tr.layerId === 2 ? 2 : 1) !== layerPass) continue;
      const idx = wireNets.length;
      wireNets.push(tr.netName);
      lines.push(
        `<g data-wire="${idx}" data-net="${escHtml(tr.netName)}"><title>${escHtml(tr.netName)} · L${tr.layerId} · ${fmt(tr.width)} mil</title>` +
          `<path d="M${fmt(sx(tr.start.x))} ${fmt(sy(tr.start.y))}L${fmt(sx(tr.end.x))} ${fmt(sy(tr.end.y))}" fill="none" stroke="${stroke}" stroke-width="${fmt(Math.max(4, tr.width))}"/></g>`
      );
    }
    lines.push("</g>");
  }

  // 器件外框、焊盘与位号
  const parts: ViewerPartItem[] = [];
  for (const c of pcb.components) {
    const partIdx = parts.length;
    const compSpec = compSpecByRef.get(c.designator);
    const l = sx(c.bbox.minX);
    const r = sx(c.bbox.maxX);
    const t = sy(c.bbox.maxY);
    const b = sy(c.bbox.minY);
    const pins: ViewerPinItem[] = c.pads.map((padItem) => ({
      x: sx(padItem.pcbAt.x),
      y: sy(padItem.pcbAt.y),
      net: padItem.netName?.trim() ? padItem.netName.trim() : null,
      num: padItem.number,
      name: padItem.number
    }));

    lines.push(
      `<g data-part="${partIdx}" data-ref="${escHtml(c.designator)}"><title>${escHtml(`${c.designator} · ${c.value} · ${c.footprintName}`)}</title>`
    );
    lines.push(
      `<rect data-layer="silk" x="${fmt(l)}" y="${fmt(t)}" width="${fmt(Math.max(4, r - l))}" height="${fmt(Math.max(4, b - t))}" fill="none" stroke="#cbd5e1" stroke-width="3" stroke-dasharray="10 6"/>`
    );
    for (const padItem of c.pads) {
      const px = sx(padItem.pcbAt.x);
      const py = sy(padItem.pcbAt.y);
      const pw = Math.max(4, padItem.width);
      const ph = Math.max(4, padItem.height);
      const fill = padItem.layerId === 11 ? "#f59e0b" : padItem.layerId === 2 ? "#3b82f6" : "#f87171";
      const deg = -(c.angle + (padItem.padAngleDeg ?? 0));
      lines.push(
        `<g transform="translate(${fmt(px)} ${fmt(py)}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-pw / 2)}" y="${fmt(-ph / 2)}" width="${fmt(pw)}" height="${fmt(ph)}" rx="2" fill="${fill}" fill-opacity="0.9"/>` +
          (padItem.holeDiameter && padItem.holeDiameter > 0
            ? `<circle cx="0" cy="0" r="${fmt(padItem.holeDiameter / 2)}" fill="#0f171e"/>`
            : "") +
          "</g>"
      );
    }
    const labelSize = Math.max(18, Math.min(34, Math.min(viewW, viewH) * 0.028));
    drawSvgText(lines, (l + r) / 2, t - labelSize * 0.55, c.designator, {
      size: labelSize,
      color: "#f1f5f9",
      align: "middle",
      bold: true
    });
    lines.push("</g>");

    parts.push({
      ref: c.designator,
      value: c.value,
      device: compSpec?.device ?? "",
      footprint: c.footprintName,
      ...(compSpec?.lcsc ? { lcsc: compSpec.lcsc } : {}),
      box: [l, t, r, b],
      pins
    });
  }

  // 过孔
  for (const via of pcb.vias) {
    const idx = wireNets.length;
    wireNets.push(via.netName);
    const vx = sx(via.center.x);
    const vy = sy(via.center.y);
    lines.push(
      `<g data-wire="${idx}" data-net="${escHtml(via.netName)}"><title>Via · ${escHtml(via.netName)}</title>` +
        `<circle cx="${fmt(vx)}" cy="${fmt(vy)}" r="${fmt(Math.max(4, via.viaDiameter / 2))}" fill="#fbbf24"/>` +
        `<circle cx="${fmt(vx)}" cy="${fmt(vy)}" r="${fmt(Math.max(2, via.holeDiameter / 2))}" fill="#0f171e"/></g>`
    );
  }

  lines.push("</svg>");
  return {
    id: `pcb-${index}-${pcb.pcbName}`,
    label: `PCB · ${pcb.pcbName}`,
    kind: "pcb",
    width: viewW,
    height: viewH,
    svg: lines.join("\n"),
    parts,
    wires: wireNets,
    frames: []
  };
}

/** 生成零依赖交互式原理图/PCB HTML 审阅器 */
export function renderInteractivePreviewHtml(
  geometry: Eprj3GeometryReport,
  options?: InteractivePreviewOptions
): string {
  const spec = options?.designSpec;
  const specPinNet = buildPinNetMapFromSpec(spec);
  const ncPins = buildNcSetFromSpec(spec);
  const views: ViewerViewData[] = [];
  for (let i = 0; i < geometry.sheets.length; i += 1) {
    views.push(renderSchematicView(geometry.sheets[i]!, i, spec, specPinNet, ncPins));
  }
  for (let i = 0; i < geometry.pcbs.length; i += 1) {
    views.push(renderPcbView(geometry.pcbs[i]!, i, spec));
  }

  const title = options?.title ?? geometry.projectName;
  const vr = options?.verifyReport;
  const statusText = vr
    ? vr.ok
      ? `离线校验通过 · ${vr.warningCount} 项提醒`
      : `离线校验存在 ${vr.errorCount} 项阻断 · ${vr.warningCount} 项提醒`
    : "离线几何交互审阅";
  const reviewLink = options?.reviewLink ?? "review.html";

  const payload = safeJsonForScript({
    projectName: title,
    views: views.map((v) => ({
      id: v.id,
      label: v.label,
      kind: v.kind,
      width: v.width,
      height: v.height,
      parts: v.parts,
      wires: v.wires,
      frames: v.frames
    }))
  });

  const svgHostHtml = views
    .map(
      (v, idx) =>
        `<div class="view-pane" data-view-index="${idx}"${idx === 0 ? "" : ' style="display:none"'}>${v.svg}</div>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title)} · LinEDA 交互式审阅</title>
<style>
*{box-sizing:border-box}
body{margin:0;height:100vh;height:100dvh;display:flex;flex-direction:column;background:#e9eff3;color:#16354c;font:14px Arial,"Microsoft YaHei",sans-serif}
header,nav,footer{display:flex;align-items:center;gap:.55rem;flex-wrap:wrap;background:#fff;padding:10px 18px}
header{padding-bottom:6px;border-bottom:1px solid #e2eaf0}
header strong{font-size:18px}
header em{margin-left:auto;color:#904513;font-size:12px;font-style:normal;background:#fff4e8;border-radius:4px;padding:4px 9px}
header a{color:#124e7e;font-weight:600;text-decoration:none}
header a:hover{text-decoration:underline}
header span,nav span{font-size:12px;color:#51687a}
nav span{margin-left:auto}
button,select,input{color:inherit;background:#fff;font:inherit;border:1px solid #b7cbd6;padding:.38rem .62rem;border-radius:5px}
button,select{cursor:pointer}
button:hover,select:hover{background:#e8f3fa}
form{display:flex;gap:.35rem}
input{width:190px}
form button{background:#124e7e;color:#fff;border-color:#124e7e}
form button:hover{background:#0e3d63}
.layer-bar{display:none;align-items:center;gap:.5rem;font-size:12px}
.layer-bar.show{display:flex}
main{flex:1;min-height:0;overflow:hidden;padding:8px;border-block:1px solid #ccdae4;position:relative}
.view-pane{width:100%;height:100%}
main svg{width:100%;height:100%;display:block;touch-action:none;user-select:none;cursor:grab}
main svg:active{cursor:grabbing}
[data-wire],[data-part]{cursor:pointer}
[data-wire].hot path{stroke:#f76b09 !important;stroke-width:3.2 !important}
[data-wire].hot circle{stroke:#f76b09 !important;stroke-width:3 !important}
[data-wire].hot text{fill:#c84a09 !important}
footer{overflow:auto;max-height:22vh;line-height:1.5;font-size:13px}
footer strong{color:#9d4216}
#links{display:flex;flex-wrap:wrap;gap:4px}
#links button{padding:2px 7px;font-size:12px}
#links span{padding:2px 6px;font-size:12px;color:#51687a;background:#f3f6f8;border-radius:4px}
@media(max-width:850px){header,nav,footer{gap:4px;padding:6px 8px}nav span,header span{display:none}input{width:140px}main{padding:2px}}
@media print{header,nav,footer{display:none}main{padding:0;border:none}}
</style>
</head>
<body>
<header>
  <strong>${escHtml(title)}</strong>
  <span id="stats"></span>
  <em>${escHtml(statusText)} · 离线几何示意</em>
  <a href="${escHtml(reviewLink)}">校验报告</a>
</header>
<nav>
  <select aria-label="视图切换" id="viewSel"></select>
  <select aria-label="功能分区" id="frameSel"></select>
  <button id="reset">重置</button>
  <button aria-label="缩小" id="minus">−</button>
  <button aria-label="放大" id="plus">＋</button>
  <form id="finder"><input aria-label="位号或网络名" id="field" placeholder="输入位号或网络名" list="opts"><datalist id="opts"></datalist><button>查找</button></form>
  <button id="clear">清除高亮</button>
  <div class="layer-bar" id="layerBar">
    <label><input type="checkbox" id="chkTop" checked> Top</label>
    <label><input type="checkbox" id="chkBot" checked> Bottom</label>
    <label><input type="checkbox" id="chkSilk" checked> Silk</label>
  </div>
  <span>单击器件或连线 · 双击分区放大 · 滚轮缩放 · 拖动平移</span>
</nav>
<main>${svgHostHtml || '<p style="padding:20px">当前工程暂无可预览的原理图或 PCB 几何。</p>'}</main>
<footer aria-live="polite"><strong id="title"></strong><span id="detail"></span><div id="links"></div></footer>
<script>
'use strict';
const bundle=${payload};
const $=id=>document.getElementById(id);
const panes=[...document.querySelectorAll('.view-pane')];
const viewSel=$('viewSel'), frameSel=$('frameSel'), field=$('field'), layerBar=$('layerBar');
let activeIdx=0, box=[0,0,1000,800], drag=null, clickTimer=null, priorBox=null;

const allPartRefs=new Map();
const allNetNames=new Map();
const viewIndex=bundle.views.map((v,idx)=>{
  const svg=panes[idx].querySelector('svg');
  const ns=svg.namespaceURI;
  const overlay=document.createElementNS(ns,'g');
  overlay.setAttribute('pointer-events','none');
  svg.append(overlay);
  const parts=new Map();
  const nets=new Map();
  for(const p of v.parts){
    parts.set(p.ref,p);
    if(!allPartRefs.has(p.ref)) allPartRefs.set(p.ref,[]);
    allPartRefs.get(p.ref).push(idx);
    for(const pin of p.pins){
      if(pin.net){
        if(!nets.has(pin.net)) nets.set(pin.net,[]);
        nets.get(pin.net).push([p,pin.num,pin.x,pin.y]);
        if(!allNetNames.has(pin.net)) allNetNames.set(pin.net,[]);
        if(!allNetNames.get(pin.net).includes(idx)) allNetNames.get(pin.net).push(idx);
      }
    }
  }
  for(const wNet of v.wires){
    if(wNet && !allNetNames.has(wNet)) allNetNames.set(wNet,[idx]);
  }
  return {v,svg,ns,overlay,parts,nets};
});

const allKeys=[...new Set([...allPartRefs.keys(),...allNetNames.keys()])].sort();
for(const k of allKeys) $('opts').append(new Option(k,k));
bundle.views.forEach((v,i)=>viewSel.add(new Option(v.label,String(i))));

function cur(){return viewIndex[activeIdx];}
function setBox(next){
  const c=cur();
  if(!c)return;
  box=next;
  c.svg.setAttribute('viewBox',next.join(' '));
}
function promptText(t,msg){
  $('title').textContent=t;
  $('detail').textContent=msg;
  $('links').replaceChildren();
}
function addBtn(label,fn){
  const b=document.createElement('button');
  b.textContent=label;
  b.onclick=fn;
  $('links').append(b);
}
function addMark(tag,attrs){
  const c=cur();
  if(!c)return;
  const el=document.createElementNS(c.ns,tag);
  for(const [k,v] of Object.entries(attrs)) el.setAttribute(k,String(v));
  c.overlay.append(el);
}
function frameOfPart(c,p){
  const cx=(p.box[0]+p.box[2])/2, cy=(p.box[1]+p.box[3])/2;
  return c.v.frames.findIndex(f=>f.x<=cx&&cx<=f.x+f.w&&f.y<=cy&&cy<=f.y+f.h)+1;
}
function focusFrame(i){
  const c=cur();
  if(!c)return;
  frameSel.value=String(i);
  if(!i) return setBox([0,0,c.v.width,c.v.height]);
  const f=c.v.frames[i-1];
  if(!f) return setBox([0,0,c.v.width,c.v.height]);
  setBox([f.x-10,f.y-10,f.w+20,f.h+20]);
}
function clearHighlight(){
  clearTimeout(clickTimer);
  field.value='';
  for(const item of viewIndex){
    item.overlay.replaceChildren();
    item.svg.querySelectorAll('.hot').forEach(g=>g.classList.remove('hot'));
  }
  promptText('审阅提示','选择视图/分区或搜索位号、网络名。按 Esc 恢复全页。离线几何示意不能替代客户端原生 DRC。');
}
function switchView(idx,keepHighlight){
  if(idx<0||idx>=viewIndex.length)return;
  activeIdx=idx;
  panes.forEach((p,i)=>{p.style.display=i===idx?'':'none';});
  viewSel.value=String(idx);
  const c=cur();
  frameSel.replaceChildren();
  frameSel.add(new Option(c.v.frames.length?'全页 · '+c.v.frames.length+' 个分区':'全页视图','0'));
  c.v.frames.forEach((f,i)=>frameSel.add(new Option(String(i+1).padStart(2,'0')+' '+f.title,String(i+1))));
  frameSel.style.display=c.v.frames.length?'':'none';
  layerBar.classList.toggle('show',c.v.kind==='pcb');
  $('stats').textContent=c.v.label+' / '+c.parts.size+' 个位号 / '+c.nets.size+' 个网络';
  setBox([0,0,c.v.width,c.v.height]);
  if(!keepHighlight) clearHighlight();
}
function selectPart(ref,preferKind){
  const indices=allPartRefs.get(ref);
  if(!indices||!indices.length)return;
  let target=indices.includes(activeIdx)?activeIdx:indices[0];
  if(preferKind){
    const matched=indices.find(i=>viewIndex[i].v.kind===preferKind);
    if(matched!==undefined) target=matched;
  }
  if(target!==activeIdx) switchView(target,true);
  clearHighlight();
  field.value=ref;
  const c=cur(), p=c.parts.get(ref);
  if(!p)return;
  if(c.v.frames.length) focusFrame(frameOfPart(c,p));
  else {
    const pad=Math.max(40,Math.max(p.box[2]-p.box[0],p.box[3]-p.box[1])*2.2);
    setBox([p.box[0]-pad,p.box[1]-pad,(p.box[2]-p.box[0])+pad*2,(p.box[3]-p.box[1])+pad*2]);
  }
  const strokeW=c.v.kind==='pcb'?6:2.2;
  addMark('rect',{x:p.box[0]-strokeW*2,y:p.box[1]-strokeW*2,width:(p.box[2]-p.box[0])+strokeW*4,height:(p.box[3]-p.box[1])+strokeW*4,rx:3,fill:'#ffc65c','fill-opacity':.22,stroke:'#e07921','stroke-width':strokeW});
  const meta=[p.value,p.lcsc,p.footprint,p.device].filter(Boolean);
  promptText(ref,meta.join(' / '));
  for(const pin of p.pins){
    const txt=pin.num+(pin.name&&pin.name!==pin.num?' '+pin.name:'')+' → '+(pin.net===null?'NC':pin.net);
    if(pin.net===null){
      const sp=document.createElement('span');sp.textContent=txt;$('links').append(sp);
    } else {
      addBtn(txt,()=>selectNet(pin.net));
    }
  }
  if(indices.length>1){
    for(const otherIdx of indices){
      if(otherIdx!==activeIdx) addBtn('切到 '+viewIndex[otherIdx].v.label,()=>selectPart(ref,viewIndex[otherIdx].v.kind));
    }
  }
}
function selectNet(netName){
  const indices=allNetNames.get(netName);
  if(!indices||!indices.length)return;
  const target=indices.includes(activeIdx)?activeIdx:indices[0];
  if(target!==activeIdx) switchView(target,true);
  clearHighlight();
  field.value=netName;
  const c=cur();
  const targets=c.nets.get(netName)||[];
  if(c.v.frames.length){
    const fs=new Set(targets.map(t=>frameOfPart(c,t[0])).filter(x=>x>0));
    focusFrame(fs.size===1?[...fs][0]:0);
  } else {
    setBox([0,0,c.v.width,c.v.height]);
  }
  promptText(netName,targets.length+' 个端点 · 点击端点跳到所在器件');
  c.svg.querySelectorAll('[data-wire]').forEach(g=>{
    g.classList.toggle('hot',g.dataset.net===netName);
  });
  const dotR=c.v.kind==='pcb'?12:3.6;
  for(const [p,num,x,y] of targets){
    addMark('circle',{cx:x,cy:y,r:dotR,fill:'#f36519'});
    addBtn(p.ref+'.'+num,()=>selectPart(p.ref));
  }
}
function doSearch(){
  const q=field.value.trim();
  if(!q)return;
  const exact=allKeys.find(k=>k.toUpperCase()===q.toUpperCase());
  if(exact){
    if(allPartRefs.has(exact)&&allNetNames.has(exact)){
      clearHighlight();
      promptText(exact,'位号与网络名同名，请选择');
      addBtn('器件 '+exact,()=>selectPart(exact));
      addBtn('网络 '+exact,()=>selectNet(exact));
      return;
    }
    return allPartRefs.has(exact)?selectPart(exact):selectNet(exact);
  }
  const matches=allKeys.filter(k=>k.toUpperCase().includes(q.toUpperCase()));
  clearHighlight();
  field.value=q;
  promptText('查找',matches.length?'请选择匹配项':'未找到匹配位号或网络');
  for(const k of matches.slice(0,40)) addBtn(k,()=>{field.value=k;doSearch();});
}
function clientToSvg(e){
  const c=cur();
  return new DOMPoint(e.clientX,e.clientY).matrixTransform(c.svg.getScreenCTM().inverse());
}
function zoom(scale,center){
  const c=cur();
  if(!c)return;
  const [x,y,w,h]=box;
  const p=center||{x:x+w/2,y:y+h/2};
  const k=Math.min((c.v.width*1.4)/w,Math.max(60/w,scale));
  setBox([p.x+(x-p.x)*k,p.y+(y-p.y)*k,w*k,h*k]);
}

viewIndex.forEach((item,idx)=>{
  const svg=item.svg;
  svg.addEventListener('wheel',e=>{if(idx!==activeIdx)return;e.preventDefault();zoom(e.deltaY<0?0.84:1/0.84,clientToSvg(e));},{passive:false});
  svg.ondblclick=e=>{
    if(idx!==activeIdx||!item.v.frames.length)return;
    clearTimeout(clickTimer);
    const p=clientToSvg(e);
    const hit=item.v.frames.findIndex(f=>f.x<=p.x&&p.x<=f.x+f.w&&f.y<=p.y&&p.y<=f.y+f.h)+1;
    focusFrame(hit);
  };
  svg.onpointerdown=e=>{
    if(idx!==activeIdx||e.button!==0||!e.isPrimary)return;
    svg.setPointerCapture(e.pointerId);
    drag=[e.clientX,e.clientY,box,svg.getScreenCTM().a,e.target.closest('[data-part],[data-wire]')];
  };
  svg.onpointermove=e=>{
    if(!drag||!e.isPrimary)return;
    const [u,v,[x,y,w,h],s]=drag;
    setBox([x-(e.clientX-u)/s,y-(e.clientY-v)/s,w,h]);
  };
  svg.onpointerup=e=>{
    if(drag&&Math.hypot(e.clientX-drag[0],e.clientY-drag[1])<4&&drag[4]){
      const g=drag[4];
      clearTimeout(clickTimer);
      clickTimer=setTimeout(()=>{
        if(g.hasAttribute('data-part')) selectPart(g.dataset.ref);
        else selectNet(g.dataset.net);
      },180);
    }
    drag=null;
  };
  svg.onpointercancel=svg.onlostpointercapture=()=>{drag=null;};
});

$('finder').onsubmit=e=>{e.preventDefault();doSearch();};
viewSel.onchange=()=>switchView(Number(viewSel.value),false);
frameSel.onchange=()=>focusFrame(Number(frameSel.value));
$('clear').onclick=clearHighlight;
$('reset').onclick=()=>{clearHighlight();focusFrame(0);};
$('plus').onclick=()=>zoom(0.8);
$('minus').onclick=()=>zoom(1.25);
for(const [id,layer] of [['chkTop','top'],['chkBot','bottom'],['chkSilk','silk']]){
  $(id).onchange=e=>{
    const c=cur();
    if(!c)return;
    c.svg.querySelectorAll('[data-layer="'+layer+'"]').forEach(el=>{el.style.display=e.target.checked?'':'none';});
  };
}
window.onkeydown=e=>{if(e.key==='Escape')$('reset').click();};
window.onbeforeprint=()=>{const c=cur();if(!c)return;priorBox=box;setBox([0,0,c.v.width,c.v.height]);c.overlay.style.display='none';};
window.onafterprint=()=>{const c=cur();if(!c)return;if(priorBox)setBox(priorBox);c.overlay.style.display='';};

function applyHash(){
  const params=new URLSearchParams(location.hash.replace(/^#/,''));
  const sheet=params.get('sheet');
  if(params.has('pcb')){
    const pi=viewIndex.findIndex(item=>item.v.kind==='pcb');
    if(pi>=0) switchView(pi,true);
  } else if(sheet){
    const si=viewIndex.findIndex(item=>item.v.kind==='sch'&&item.v.label.endsWith(sheet));
    if(si>=0) switchView(si,true);
  }
  const part=params.get('part');
  const net=params.get('net');
  if(part&&allPartRefs.has(part)) selectPart(part,params.has('pcb')?'pcb':undefined);
  else if(net&&allNetNames.has(net)) selectNet(net);
}
if(viewIndex.length){switchView(0,false);applyHash();}
window.addEventListener('hashchange',applyHash);
</script>
</body>
</html>
`;
}

function collectKnownTargets(geometry: Eprj3GeometryReport | undefined): {
  readonly refs: ReadonlySet<string>;
  readonly nets: ReadonlySet<string>;
  readonly pcbRefs: ReadonlySet<string>;
} {
  const refs = new Set<string>();
  const nets = new Set<string>();
  const pcbRefs = new Set<string>();
  if (!geometry) return { refs, nets, pcbRefs };
  for (const s of geometry.sheets) {
    for (const c of s.components) {
      if (c.kind === "component") refs.add(c.designator);
      if (c.globalNet) nets.add(c.globalNet);
      for (const p of c.pins) {
        if (p.netName) nets.add(p.netName);
      }
    }
    for (const w of s.wires) {
      if (w.netName) nets.add(w.netName);
    }
  }
  for (const pcb of geometry.pcbs) {
    for (const c of pcb.components) {
      refs.add(c.designator);
      pcbRefs.add(c.designator);
      for (const pad of c.pads) {
        if (pad.netName) nets.add(pad.netName);
      }
    }
    for (const t of pcb.tracks) {
      if (t.netName) nets.add(t.netName);
    }
  }
  return { refs, nets, pcbRefs };
}

function renderObjectTag(
  obj: string,
  gate: EdaVerifyGate,
  targets: ReturnType<typeof collectKnownTargets>,
  previewLink: string
): string {
  const trimmed = obj.trim();
  const baseRef = trimmed.includes(".") ? trimmed.slice(0, trimmed.indexOf(".")) : trimmed;
  const preferPcb = gate === "drc" && targets.pcbRefs.has(baseRef);
  if (targets.refs.has(baseRef)) {
    const hash = preferPcb ? `pcb=1&part=${encodeURIComponent(baseRef)}` : `part=${encodeURIComponent(baseRef)}`;
    return `<a class="tag" href="${escHtml(`${previewLink}#${hash}`)}">${escHtml(trimmed)}</a>`;
  }
  if (targets.nets.has(trimmed)) {
    const hash = gate === "drc" ? `pcb=1&net=${encodeURIComponent(trimmed)}` : `net=${encodeURIComponent(trimmed)}`;
    return `<a class="tag" href="${escHtml(`${previewLink}#${hash}`)}">${escHtml(trimmed)}</a>`;
  }
  return `<span class="tag">${escHtml(trimmed)}</span>`;
}

function renderFindingRow(
  finding: EdaVerifyFinding,
  targets: ReturnType<typeof collectKnownTargets>,
  previewLink: string
): string {
  const loc = finding.location
    ? `${finding.location.file ?? ""}${finding.location.x !== undefined && finding.location.y !== undefined ? ` (${fmt(finding.location.x)}, ${fmt(finding.location.y)})` : ""}`.trim()
    : "";
  const tags = (finding.objects ?? []).map((o) => renderObjectTag(o, finding.gate, targets, previewLink)).join("");
  return `<div class="row">
  <div><code>${escHtml(finding.gate.toUpperCase())} / ${escHtml(finding.code)}</code>${loc ? `<div class="loc">${escHtml(loc)}</div>` : ""}</div>
  <div>
    <div>${escHtml(finding.message)}</div>
    ${tags ? `<div class="tags">${tags}</div>` : ""}
    ${finding.fixHint ? `<p class="hint">建议：${escHtml(finding.fixHint)}</p>` : ""}
  </div>
</div>`;
}

/** 生成与 `preview.html` 双向联动的 HTML 校验/交付审阅报告 */
export function renderInteractiveReviewHtml(
  verifyReport: EdaVerifyReport,
  options?: InteractiveReviewOptions
): string {
  const previewLink = options?.previewLink ?? "preview.html";
  const delivery = options?.deliveryReport;
  const targets = collectKnownTargets(options?.geometry);
  const errors = verifyReport.findings.filter((f) => f.severity === "error");
  const warnings = verifyReport.findings.filter((f) => f.severity === "warning");
  const infos = verifyReport.findings.filter((f) => f.severity === "info");

  const statusKind = !verifyReport.ok || delivery?.ok === false ? "bad" : warnings.length > 0 ? "pending" : "safe";
  const statusLabel = delivery
    ? delivery.ok
      ? "校验通过 · 投产待人工放行 (review-pending)"
      : `交付阻塞 · ${(delivery.blockers ?? []).join("；") || "存在阻断项"}`
    : verifyReport.ok
      ? "离线校验通过 · 请结合客户端复核"
      : "离线校验存在阻断错误";

  const gatePills = verifyReport.gatesExecuted
    .map((g) => {
      const c = verifyReport.countsByGate[g];
      const cls = c.errors > 0 ? "pill bad" : c.warnings > 0 ? "pill pending" : "pill safe";
      return `<span class="${cls}">${escHtml(g.toUpperCase())}: ${c.errors}E / ${c.warnings}W</span>`;
    })
    .join("");

  const sections: string[] = [];
  if (errors.length > 0) {
    sections.push(
      `<details open><summary>阻断错误 · ${errors.length}</summary>${errors.map((f) => renderFindingRow(f, targets, previewLink)).join("")}</details>`
    );
  }
  if (warnings.length > 0) {
    sections.push(
      `<details open><summary>风险与排版告警 · ${warnings.length}</summary>${warnings.map((f) => renderFindingRow(f, targets, previewLink)).join("")}</details>`
    );
  }
  if (infos.length > 0) {
    sections.push(
      `<details><summary>提示信息 · ${infos.length}</summary>${infos.map((f) => renderFindingRow(f, targets, previewLink)).join("")}</details>`
    );
  }
  if (verifyReport.verifiedLocally.length > 0) {
    sections.push(
      `<section><h2>本地离线已证明</h2><ul>${verifyReport.verifiedLocally.map((x) => `<li>${escHtml(x)}</li>`).join("")}</ul></section>`
    );
  }
  const mustVerify = delivery?.mustVerifyInClient ?? verifyReport.mustVerifyInClient;
  if (mustVerify.length > 0) {
    sections.push(
      `<section><h2>仍须嘉立创EDA客户端与人工复核</h2><ul>${mustVerify.map((x) => `<li>${escHtml(x)}</li>`).join("")}</ul></section>`
    );
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(verifyReport.projectName)} · LinEDA 校验审阅报告</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f3f6f8;color:#1d3545;font:15px/1.6 "Microsoft YaHei",Arial,sans-serif}
main{max-width:1180px;padding:24px 3vw 56px;margin:auto}
h1{font-size:clamp(22px,3vw,28px);margin:4px 0}
h2,summary{font-size:17px;margin:0 0 10px;font-weight:700}
summary{cursor:pointer}
header{display:flex;gap:14px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-bottom:16px}
small,code{font:12px/1.5 ui-monospace,Consolas,monospace;color:#536a7a;overflow-wrap:anywhere}
a{color:#075b86;text-decoration:none}
a:hover{text-decoration:underline}
a.primary{display:inline-block;background:#124e72;border-radius:6px;padding:9px 15px;color:#fff;font-weight:600}
.status{padding:12px 16px;border-left:5px solid currentColor;font-weight:700;border-radius:4px}
.bad{color:#a22c21;background:#fff0ec}
.safe{color:#006656;background:#e4f4ef}
.pending{color:#805006;background:#fff5dc}
.pills{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.pill{padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600}
section,details{margin-top:16px;border:1px solid #dae3e9;border-radius:10px;padding:15px 18px;background:#fff}
ul{padding-left:1.3em;margin:0}
li+li{margin-top:4px}
.row{display:grid;grid-template-columns:minmax(150px,22%) 1fr;gap:14px;border-top:1px solid #e4ebef;padding:11px 0;overflow-wrap:anywhere}
.loc{font-size:12px;color:#536a7a;margin-top:3px}
.tags{margin-top:5px}
.tag{border:1px solid #c5dae7;border-radius:4px;display:inline-block;background:#f3f9fc;padding:1px 7px;font-size:13px;margin:3px 5px 0 0}
.hint{margin:5px 0 0;color:#506a79;font-size:13px}
@media(max-width:720px){.row{grid-template-columns:1fr;gap:4px}}
</style>
</head>
<body>
<main>
  <header>
    <div><small>LinEDA · 交互式校验与交付审阅</small><h1>${escHtml(verifyReport.projectName)}</h1></div>
    <nav><a class="primary" href="${escHtml(previewLink)}">查看交互式图纸 ↗</a></nav>
  </header>
  <div class="status ${statusKind}">${escHtml(statusLabel)} · ${errors.length} 项错误 / ${warnings.length} 项警告</div>
  <div class="pills">${gatePills}</div>
  ${sections.join("\n")}
</main>
</body>
</html>
`;
}

export async function writeInteractiveReviewBundle(
  reportDir: string,
  geometry: Eprj3GeometryReport,
  verifyReport: EdaVerifyReport,
  options?: {
    readonly designSpec?: DesignSpec | undefined;
    readonly deliveryReport?: EdaDeliveryReport | undefined;
  }
): Promise<{ readonly previewPath: string; readonly reviewPath: string }> {
  await mkdir(reportDir, { recursive: true });
  const previewPath = await resolveSafeWritePath(reportDir, "preview.html");
  const reviewPath = await resolveSafeWritePath(reportDir, "review.html");
  const previewHtml = renderInteractivePreviewHtml(geometry, {
    designSpec: options?.designSpec,
    verifyReport,
    reviewLink: "review.html"
  });
  const reviewHtml = renderInteractiveReviewHtml(verifyReport, {
    geometry,
    deliveryReport: options?.deliveryReport,
    previewLink: "preview.html"
  });
  await writeFile(previewPath, previewHtml, "utf8");
  await writeFile(reviewPath, reviewHtml, "utf8");
  return { previewPath, reviewPath };
}
