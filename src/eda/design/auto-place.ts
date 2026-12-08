/**
 * LinEDA - 紧凑矩形 PCB 自动无碰撞排布器 (auto-place)
 *
 * 当 `DesignSpec.pcb.autoPlace` 启用时运行：
 * - 依据电源/信号流向启发式排序（输入端子 → 输入滤波 → 主控 IC/电感/续流管 → 控制外围 → 输出滤波 → 指示/输出端子）；
 * - 依据每个封装真实焊盘包围盒尺寸（含非对称偏移）执行 2D 行架式紧凑排布，避让 `locked: true` 固定器件；
 * - 确保同面器件零重叠（消减 D013）、全焊盘距板边 >= marginMil（消减 D014）、器件间留足安全距（消减 D004）。
 */

import type {
  DesignComponentSpec,
  DesignPcbPlaceSpec,
  DesignSpec
} from "../../contracts/services/eda.ts";
import { footprintPadToPcb, mmToMil, normalizeAngleDeg, pcbPoint, roundCoord } from "../eprj3/units.ts";
import { resolveFootprintPads } from "./presets.ts";

interface LocalFootprintBox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly width: number;
  readonly height: number;
}

interface PlacedRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

const INPUT_NET_RE = /^(vin|vbus|\+?12v|\+?24v|v_?in|dc_?in)$/i;
const OUTPUT_NET_RE = /^(vout|\+?5v|\+?3v3|\+?3\.3v|v_?out)$/i;
const CONTROL_NET_RE = /^(boot|bst|rt|freq|ss|en|fb|comp|pg|p_?good)$/i;

function computeLocalFootprintBox(comp: DesignComponentSpec, angle = 0, layerId = 1): LocalFootprintBox {
  const pads = resolveFootprintPads(comp.footprint, comp.customPads);
  const normAngle = normalizeAngleDeg(angle);
  const swapWH = normAngle === 90 || normAngle === 270;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const zero = pcbPoint(0, 0);

  for (const pad of pads) {
    const abs = footprintPadToPcb(zero, pcbPoint(pad.x, pad.y), angle, layerId);
    const hw = (swapWH ? pad.height : pad.width) / 2;
    const hh = (swapWH ? pad.width : pad.height) / 2;
    if (abs.x - hw < minX) minX = abs.x - hw;
    if (abs.x + hw > maxX) maxX = abs.x + hw;
    if (abs.y - hh < minY) minY = abs.y - hh;
    if (abs.y + hh > maxY) maxY = abs.y + hh;
  }

  if (!Number.isFinite(minX)) {
    return { minX: -20, minY: -20, maxX: 20, maxY: 20, width: 40, height: 40 };
  }

  // 在纯焊盘包围盒外追加 18 mil 丝印/封装体安全余量，避免相邻封装丝印框紧贴或压字
  const bodyPad = 18;
  return {
    minX: roundCoord(minX - bodyPad, 2),
    minY: roundCoord(minY - bodyPad, 2),
    maxX: roundCoord(maxX + bodyPad, 2),
    maxY: roundCoord(maxY + bodyPad, 2),
    width: roundCoord(maxX - minX + bodyPad * 2, 2),
    height: roundCoord(maxY - minY + bodyPad * 2, 2)
  };
}

function getCompFlowPriority(
  comp: DesignComponentSpec,
  netsByRef: ReadonlyMap<string, ReadonlySet<string>>
): number {
  const refUpper = comp.ref.toUpperCase();
  const symUpper = comp.symbol.toUpperCase();
  const nets = netsByRef.get(comp.ref) ?? new Set<string>();
  const hasInput = [...nets].some((n) => INPUT_NET_RE.test(n));
  const hasOutput = [...nets].some((n) => OUTPUT_NET_RE.test(n));
  const hasControl = [...nets].some((n) => CONTROL_NET_RE.test(n));
  const isLed = symUpper === "LED" || refUpper.startsWith("LED") || comp.value.toUpperCase().includes("LED");

  if (refUpper.startsWith("J") && hasInput && !hasOutput) return 0;
  if (refUpper.startsWith("C") && hasInput && !hasControl) return 1;
  if (refUpper.startsWith("U")) return 2;
  if (refUpper.startsWith("L")) return 3;
  if (refUpper.startsWith("D") && !isLed) return 3;
  if (hasControl) return 4;
  if (refUpper.startsWith("C") && hasOutput) return 5;
  if (isLed || [...nets].some((n) => /led/i.test(n))) return 6;
  if (refUpper.startsWith("J") || refUpper.startsWith("TP")) return 7;
  return 6;
}

function rectsOverlapWithGap(a: PlacedRect, b: PlacedRect, gap: number): boolean {
  const effGap = Math.max(0, gap - 0.05);
  return (
    a.minX < b.maxX + effGap &&
    a.maxX + effGap > b.minX &&
    a.minY < b.maxY + effGap &&
    a.maxY + effGap > b.minY
  );
}

/**
 * 若 `spec.pcb?.autoPlace` 为真或配置对象，为所有未锁定器件生成紧凑无重叠、不越框的 PCB 坐标。
 */
export function autoPlacePcb(spec: DesignSpec): DesignSpec {
  const autoPlaceCfg = spec.pcb?.autoPlace;
  if (!spec.pcb || !autoPlaceCfg) {
    return spec;
  }

  const requestedMargin =
    typeof autoPlaceCfg === "object" && typeof autoPlaceCfg.marginMil === "number"
      ? Math.max(14, autoPlaceCfg.marginMil)
      : 80;
  const requestedClearance =
    typeof autoPlaceCfg === "object" && typeof autoPlaceCfg.clearanceMil === "number"
      ? Math.max(10, autoPlaceCfg.clearanceMil)
      : 65;

  const boardMinX = roundCoord(spec.board.originXMil ?? 0);
  const boardMinY = roundCoord(spec.board.originYMil ?? 0);
  const boardW = mmToMil(spec.board.widthMm);
  const boardH = mmToMil(spec.board.heightMm);
  const boardMaxX = roundCoord(boardMinX + boardW);
  const boardMaxY = roundCoord(boardMinY + boardH);

  // 统计每个器件连接的网络集合用于按功率流向排序
  const netsByRef = new Map<string, Set<string>>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    for (const ep of members) {
      const ref = ep.split(".")[0];
      if (!ref) continue;
      const set = netsByRef.get(ref) ?? new Set<string>();
      set.add(netName);
      netsByRef.set(ref, set);
    }
  }

  // 保留 locked: true 器件（以及若已有部分放置且并非全量器件，则保留已有放置并仅排布缺失器件）
  const existingPlaces = spec.pcb.place ?? [];
  const existingByRef = new Map(existingPlaces.map((p) => [p.ref, p]));
  const hasSubsetOnly =
    existingPlaces.length > 0 && existingPlaces.length < spec.components.length;

  const fixedPlaces: DesignPcbPlaceSpec[] = [];
  const fixedRefs = new Set<string>();
  const compByRef = new Map(spec.components.map((c) => [c.ref, c]));

  for (const p of existingPlaces) {
    if (p.locked === true || hasSubsetOnly) {
      fixedPlaces.push(p);
      fixedRefs.add(p.ref);
    }
  }

  const toPlaceComps = spec.components
    .filter((c) => !fixedRefs.has(c.ref))
    .sort((a, b) => {
      const pa = getCompFlowPriority(a, netsByRef);
      const pb = getCompFlowPriority(b, netsByRef);
      if (pa !== pb) return pa - pb;
      return a.ref.localeCompare(b.ref, "en", { numeric: true });
    });

  if (toPlaceComps.length === 0) {
    return spec;
  }

  const fixedRects: PlacedRect[] = [];
  for (const fp of fixedPlaces) {
    const comp = compByRef.get(fp.ref);
    if (!comp) continue;
    const layerId = fp.layer === "bottom" ? 2 : 1;
    if (layerId !== 1) continue;
    const local = computeLocalFootprintBox(comp, fp.angle ?? 0, layerId);
    fixedRects.push({
      minX: fp.xMil + local.minX,
      minY: fp.yMil + local.minY,
      maxX: fp.xMil + local.maxX,
      maxY: fp.yMil + local.maxY
    });
  }

  // 尝试由宽松到紧凑的边距/间距梯度，确保充裕板框留足布线与丝印通道、紧密板框也能零重叠零出框排下
  const attempts: readonly (readonly [number, number])[] = [
    [requestedMargin, requestedClearance],
    [Math.min(requestedMargin, 60), Math.min(requestedClearance, 45)],
    [Math.min(requestedMargin, 40), Math.min(requestedClearance, 30)],
    [Math.min(requestedMargin, 22), Math.min(requestedClearance, 20)],
    [Math.min(requestedMargin, 16), Math.min(requestedClearance, 14)],
    [14, 10]
  ];

  let bestPlacements: DesignPcbPlaceSpec[] | undefined;

  for (const [margin, gap] of attempts) {
    const usableMinX = boardMinX + margin;
    const usableMaxX = boardMaxX - margin;
    const usableMinY = boardMinY + margin;
    const usableMaxY = boardMaxY - margin;

    const placedRects: PlacedRect[] = [...fixedRects];
    const generated: { comp: DesignComponentSpec; box: LocalFootprintBox; rect: PlacedRect; angle: number }[] = [];

    let cursorX = usableMinX;
    let cursorY = usableMaxY; // 从上方行向下排布（Y 向上）
    let rowHeight = 0;
    let allFit = true;

    for (const comp of toPlaceComps) {
      const prevAngle = existingByRef.get(comp.ref)?.angle ?? 0;
      const box = computeLocalFootprintBox(comp, prevAngle, 1);

      let placedThis = false;
      for (let guard = 0; guard < 200; guard += 1) {
        if (cursorX + box.width > usableMaxX + 0.05) {
          // 换行（若本行尚未放入任何器件且单个器件宽度超过板宽则直接判失败）
          if (rowHeight <= 0 && cursorX <= usableMinX + 0.05) {
            allFit = false;
            break;
          }
          cursorX = usableMinX;
          cursorY = roundCoord(cursorY - Math.max(rowHeight, 40) - gap, 2);
          rowHeight = 0;
        }
        const rect: PlacedRect = {
          minX: cursorX,
          maxX: cursorX + box.width,
          minY: cursorY - box.height,
          maxY: cursorY
        };
        if (rect.minY < usableMinY - 0.01) {
          allFit = false;
          break;
        }
        const conflict = placedRects.find((r) => rectsOverlapWithGap(rect, r, gap));
        if (conflict) {
          cursorX = roundCoord(conflict.maxX + gap, 2);
          continue;
        }
        placedRects.push(rect);
        generated.push({ comp, box, rect, angle: prevAngle });
        cursorX = roundCoord(rect.maxX + gap, 2);
        if (box.height > rowHeight) {
          rowHeight = box.height;
        }
        placedThis = true;
        break;
      }

      if (!placedThis) {
        allFit = false;
        break;
      }
    }

    if (allFit) {
      // 垂直居中优化（若无固定件冲突，把整体行群移至板框纵向居中）
      let usedMinY = Number.POSITIVE_INFINITY;
      let usedMaxY = Number.NEGATIVE_INFINITY;
      for (const g of generated) {
        if (g.rect.minY < usedMinY) usedMinY = g.rect.minY;
        if (g.rect.maxY > usedMaxY) usedMaxY = g.rect.maxY;
      }
      let shiftY = 0;
      if (fixedRects.length === 0 && Number.isFinite(usedMinY)) {
        const usedMidY = (usedMinY + usedMaxY) / 2;
        const boardMidY = (usableMinY + usableMaxY) / 2;
        shiftY = roundCoord(boardMidY - usedMidY, 2);
      }

      bestPlacements = [
        ...fixedPlaces,
        ...generated.map((g) => ({
          ref: g.comp.ref,
          xMil: roundCoord(g.rect.minX - g.box.minX, 2),
          yMil: roundCoord(g.rect.minY + shiftY - g.box.minY, 2),
          ...(g.angle !== 0 ? { angle: g.angle } : {}),
          layer: "top" as const
        }))
      ];
      break;
    }
  }

  if (!bestPlacements) {
    // 若板框确实过小无法全放入，保留原样让 PRE006 / D014 明确提示扩大板框
    return spec;
  }

  return {
    ...spec,
    pcb: {
      ...spec.pcb,
      place: bestPlacements
    }
  };
}
