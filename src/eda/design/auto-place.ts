/**
 * LinEDA - 连通性驱动 + 功能分区 + 短走线 PCB 布局引擎 (auto-place)
 *
 * 替代简单顺序行排布，依据真实电路网络拓扑与硬件 Layout 工程规范执行 2D 布局：
 * 1. **真实封装外框**：合并真实焊盘包围盒与官方 `footprintBBox`（加丝印安全余量），彻底避免大端子/功率电感压周边器件丝印；
 * 2. **功能与板边分区**：输入接口靠左板边、输出接口靠右板边、主控 IC 居中偏左、功率与信号沿「左输入 → 中功率核心 → 右输出」自然流动；
 * 3. **热回路优先与同网引力**：按网络权重动态排序（`SW`/`BOOT` 最高权紧贴主控，`VIN` 滤波紧靠主控 VIN，`VOUT` 滤波紧靠电感输出，`FB` 反馈紧靠 FB 引脚并主动远离 `SW` 噪声节点）；
 * 4. **引脚级 4 角度螺旋搜索 + 局部精调**：对 `0°/90°/180°/270°` 与邻居贴边/螺旋候选点评估真实焊盘间加权曼哈顿线长（HPWL），在零重叠（D013）、不越框（D014）前提下实现最短走线。
 */

import type {
  BoundingBox2D,
  DesignComponentSpec,
  DesignPadSpec,
  DesignPcbPlaceSpec,
  Eprj3PcbGeometry,
  Eprj3PlanReport,
  DesignSpec
} from "../contracts/eda.ts";
import { isGroundNet } from "../shared/pcb-geometry.ts";
import { collectSemanticPowerNets } from "../shared/net-semantics.ts";
import { runLocalDrcGate } from "../verify/local-drc.ts";
import { projectCopper } from "./route-readback.ts";
import { autoRoutePcbGeometry, VIA_DIAMETER_MIL, type AutoRoutePcbOptions } from "./auto-route.ts";
import { asPcbMil, footprintPadToPcb, mmToMil, normalizeAngleDeg, padBounds, pcbPoint, roundCoord } from "../eprj3/units.ts";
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

interface PlacedPadInfo {
  readonly ref: string;
  readonly padNumber: string;
  readonly net: string;
  readonly x: number;
  readonly y: number;
}

interface PlacedState {
  readonly comp: DesignComponentSpec;
  readonly xMil: number;
  readonly yMil: number;
  readonly angle: number;
  readonly layer: "top" | "bottom";
  readonly locked: boolean;
  readonly box: LocalFootprintBox;
  readonly rect: PlacedRect;
  readonly pads: readonly PlacedPadInfo[];
}

const INPUT_NET_RE = /^(vin|vbus|\+?12v|\+?24v|v_?in|dc_?in|vin_[a-z0-9]+)$/i;
const OUTPUT_NET_RE = /^(vout|\+?5v|\+?3v3|\+?3\.3v|v_?out|vout_[a-z0-9]+)$/i;
const SW_NET_RE = /^(sw|lx|ph|switch|sw_[a-z0-9]+)$/i;
const BOOT_NET_RE = /^(boot|bst|btst|boot_[a-z0-9]+)$/i;
const SENSITIVE_NET_RE = /^(fb|comp|vref|vsense|rt|freq|ss|en|pg|p_?good|fb_[a-z0-9]+)$/i;
const BATTERY_NET_RE = /^(bat|vbat|vbatt|batt|battery|cell)(\d*|_.*)?$/i;
const CONNECTOR_HINT_RE = /usb|conn|header|hdr|jack|socket|terminal|jst|wafer|pinheader|\bph\d|\bxh\d|\bsm\d/i;

/**
 * 判断器件是否为对外接口/连接器（应靠板边放置、插口朝板外）。
 * 依据位号前缀（J/CN/P+数字）与符号/封装/器件描述中的接口关键词，
 * 不依赖网络名，避免电池接口（BAT）等未被输入/输出网络正则覆盖的连接器漏判。
 */
export function isConnectorComponent(comp: DesignComponentSpec): boolean {
  const refUpper = comp.ref.toUpperCase();
  if (refUpper.startsWith("J") || refUpper.startsWith("CN") || /^P(?:\d|_)/.test(refUpper)) return true;
  const descriptor = [comp.symbol, comp.value, comp.device ?? "", comp.footprint].join(" ");
  return CONNECTOR_HINT_RE.test(descriptor);
}

/** 已对照工程封装与 3D 图的卧贴插座。PCB 回读没有料号，须匹配完整封装名及本地焊脚排方向。 */
export function connectorMouth(part: {
  readonly footprint: string;
  readonly lcsc?: string | undefined;
  readonly customPads?: readonly Pick<DesignPadSpec, "number" | "y">[] | undefined;
}): 90 | 270 | undefined {
  const pads = part.customPads ?? [];
  const matches = (id: string, name: string) => (!part.lcsc || part.lcsc === id) && part.footprint === name;
  if (matches("C47647", "CONN-SMD_2P-P2.00_PH2.0-SPWB") && pads.length === 4 &&
      ["1", "2"].every((n) => pads.some((p) => p.number === n && p.y < 0)) &&
      ["3", "4"].every((n) => pads.some((p) => p.number === n && p.y > 0))) return 90;
  const usb = matches("C165948", "USB-C_SMD-TYPE-C-31-M-12_1");
  const xh = matches("C2830182", "CONN-SMD_2P-P2.54-H");
  if (!usb && !xh) return undefined;
  const contacts = pads.filter((p) => usb ? /^[AB]\d/i.test(p.number) : /^[12]$/.test(p.number));
  return contacts.length === (usb ? 12 : 2) && contacts.every((p) => p.y > 0) && pads.some((p) => p.y < 0) ? 270 : undefined;
}

/** 计算已知侧插口连接器从插口面延伸至对应板边的插拔通道矩形。 */
export function connectorMouthCorridor(
  mouth: 90 | 270,
  angle: number,
  rect: BoundingBox2D,
  board: BoundingBox2D
): BoundingBox2D | undefined {
  const heading = normalizeAngleDeg(mouth + angle);
  if (heading === 180) {
    return rect.minX > board.minX + 0.5
      ? { minX: board.minX, minY: rect.minY, maxX: rect.minX, maxY: rect.maxY }
      : undefined;
  }
  if (heading === 0) {
    return board.maxX > rect.maxX + 0.5
      ? { minX: rect.maxX, minY: rect.minY, maxX: board.maxX, maxY: rect.maxY }
      : undefined;
  }
  if (heading === 270) {
    return rect.minY > board.minY + 0.5
      ? { minX: rect.minX, minY: board.minY, maxX: rect.maxX, maxY: rect.minY }
      : undefined;
  }
  if (heading === 90) {
    return board.maxY > rect.maxY + 0.5
      ? { minX: rect.minX, minY: rect.maxY, maxX: rect.maxX, maxY: board.maxY }
      : undefined;
  }
  return undefined;
}

/** 用插口方向所指板边与对边的距离判断是否反插，角落允许任一相邻板边。 */
export function reversedMouth(mouth: number, angle: number, x: number, y: number, board: BoundingBox2D): boolean {
  const heading = normalizeAngleDeg(mouth + angle);
  const dx = x - (board.minX + board.maxX) / 2;
  const dy = y - (board.minY + board.maxY) / 2;
  if (heading === 0 || heading === 180) return heading === 0 ? dx < 0 : dx > 0;
  if (heading === 90 || heading === 270) return heading === 90 ? dy < 0 : dy > 0;
  return false;
}

function getNetWeight(netName: string): number {
  if (SW_NET_RE.test(netName)) return 14;
  if (BOOT_NET_RE.test(netName)) return 12;
  if (SENSITIVE_NET_RE.test(netName)) return 9;
  if (isGroundNet(netName)) return 0.35;
  if (INPUT_NET_RE.test(netName) || OUTPUT_NET_RE.test(netName)) return 5.5;
  return 6.5;
}

export function computeLocalFootprintBox(
  comp: DesignComponentSpec,
  pads: readonly DesignPadSpec[],
  angle = 0,
  layerId = 1,
  reserveSpace = true
): LocalFootprintBox {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const zero = pcbPoint(0, 0);

  for (const pad of pads) {
    const abs = footprintPadToPcb(zero, pcbPoint(pad.x, pad.y), angle, layerId);
    const box = padBounds(abs, pad.width, pad.height, angle + (pad.padAngleDeg ?? 0));
    minX = Math.min(minX, box.minX);
    minY = Math.min(minY, box.minY);
    maxX = Math.max(maxX, box.maxX);
    maxY = Math.max(maxY, box.maxY);
  }

  // 合并来自官方库封装几何的真实外框 footprintBBox（彻底避免大螺钉端子/功率电感压丝印）
  const fb: BoundingBox2D | undefined = comp.footprintBBox;
  if (fb) {
    for (const x of [fb.minX, fb.maxX]) for (const y of [fb.minY, fb.maxY]) {
      const c = footprintPadToPcb(zero, pcbPoint(x, y), angle, layerId);
      minX = Math.min(minX, c.x);
      maxX = Math.max(maxX, c.x);
      if (c.y < minY) minY = c.y;
      if (c.y > maxY) maxY = c.y;
    }
  }

  if (!Number.isFinite(minX)) {
    return { minX: -20, minY: -20, maxX: 20, maxY: 20, width: 40, height: 40 };
  }

  // 焊盘/封装外框外追加丝印与装配安全余量
  const bodyPad = reserveSpace ? (fb ? 12 : 18) : 0;
  return {
    minX: roundCoord(minX - bodyPad, 2),
    minY: roundCoord(minY - bodyPad, 2),
    maxX: roundCoord(maxX + bodyPad, 2),
    maxY: roundCoord(maxY + bodyPad, 2),
    width: roundCoord(maxX - minX + bodyPad * 2, 2),
    height: roundCoord(maxY - minY + bodyPad * 2, 2)
  };
}

function computePlacedPads(
  comp: DesignComponentSpec,
  pads: readonly DesignPadSpec[],
  padNetMap: ReadonlyMap<string, string>,
  xMil: number,
  yMil: number,
  angle: number,
  layerId: number
): readonly PlacedPadInfo[] {
  const origin = pcbPoint(xMil, yMil);
  return pads.map((pad) => {
    const abs = footprintPadToPcb(origin, pcbPoint(pad.x, pad.y), angle, layerId);
    return {
      ref: comp.ref,
      padNumber: pad.number,
      net: padNetMap.get(`${comp.ref}.${pad.number}`) ?? "",
      x: roundCoord(abs.x, 2),
      y: roundCoord(abs.y, 2)
    };
  });
}

function rectFor(xMil: number, yMil: number, box: LocalFootprintBox): PlacedRect {
  return {
    minX: roundCoord(xMil + box.minX, 2),
    minY: roundCoord(yMil + box.minY, 2),
    maxX: roundCoord(xMil + box.maxX, 2),
    maxY: roundCoord(yMil + box.maxY, 2)
  };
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

function rectInsideUsable(
  r: PlacedRect,
  usableMinX: number,
  usableMinY: number,
  usableMaxX: number,
  usableMaxY: number
): boolean {
  return (
    r.minX >= usableMinX - 0.05 &&
    r.maxX <= usableMaxX + 0.05 &&
    r.minY >= usableMinY - 0.05 &&
    r.maxY <= usableMaxY + 0.05
  );
}

type FunctionalRole =
  | "input_conn"
  | "output_conn"
  | "main_ic"
  | "power_inductor"
  | "power_diode"
  | "boot_cap"
  | "input_cap"
  | "feedback"
  | "output_cap"
  | "indicator"
  | "other";

/** 仅在实际回读的空板上为拥堵焊盘让出通道。保持机械件不动，每个候选独立试布。 */
export function findPlacementRepair(
  pcb: Eprj3PcbGeometry, spec: DesignSpec, movable: readonly string[], failed: readonly string[],
  rules: AutoRoutePcbOptions, signal?: AbortSignal
) {
  const cfg = spec.pcb?.autoPlace;
  const outline = pcb.outline;
  if (typeof cfg !== "object" || !cfg.trialRoute || !movable.length || !outline || pcb.hasBottomLayerComponents ||
      pcb.hasPours || pcb.tracks.length || pcb.vias.length || (spec.board.layers ?? 2) !== 2 ||
      outline.polygon.length !== 4 || outline.polygon.some(({ x, y }) =>
        ![outline.bbox.minX, outline.bbox.maxX].includes(x) || ![outline.bbox.minY, outline.bbox.maxY].includes(y))) return;
  if (pcb.components.length !== spec.components.length) return;
  const specs = new Map(spec.components.map((c) => [c.ref, c]));
  const placements = new Map(spec.pcb?.place.map((p) => [p.ref, p]));
  const restricted = new Set([
    ...(spec.pcb?.edgeAccess ?? []).map((p) => p.ref),
    ...(cfg.proximity ?? []).flatMap((p) => [p.ref, p.nearRef])
  ]);
  const boxes = new Map<string, BoundingBox2D>();
  for (const c of pcb.components) {
    const part = specs.get(c.designator), p = placements.get(c.designator);
    if (!part || !p || Math.hypot(p.xMil - c.origin.x, p.yMil - c.origin.y) > 0.05 ||
        normalizeAngleDeg(p.angle ?? 0) !== normalizeAngleDeg(c.angle)) return;
    const box = rectFor(c.origin.x, c.origin.y, computeLocalFootprintBox(part, part.customPads ?? [], c.angle, c.layerId, false));
    boxes.set(c.designator, {
      minX: Math.min(box.minX, c.bbox.minX), maxX: Math.max(box.maxX, c.bbox.maxX),
      minY: Math.min(box.minY, c.bbox.minY), maxY: Math.max(box.maxY, c.bbox.maxY)
    });
  }
  const involved = pcb.components.filter((c) => c.pads.some((p) => p.netName && failed.includes(p.netName)));
  const anchored = involved.filter((c) => c.locked || !movable.includes(c.designator) ||
    placements.get(c.designator)?.locked || isConnectorComponent(specs.get(c.designator)!) ||
    pcb.slots?.some((s) => s.id.startsWith(c.recordId + ":")));
  const pairs = anchored.flatMap((anchor) => involved.filter((c) =>
    !anchored.includes(c) && !restricted.has(c.designator) &&
    c.pads.some((p) => p.netName && failed.includes(p.netName) && anchor.pads.some((q) => q.netName === p.netName))
  ).map((part) => {
    const a = boxes.get(anchor.designator)!, b = boxes.get(part.designator)!;
    const dx = Math.max(a.minX - b.maxX, b.minX - a.maxX, 0);
    const dy = Math.max(a.minY - b.maxY, b.minY - a.maxY, 0);
    return { part, box: b, distance: Math.hypot(dx, dy), horizontal: dx >= dy,
      direction: dx >= dy ? Math.sign(part.origin.x - anchor.origin.x) : Math.sign(part.origin.y - anchor.origin.y) };
  })).sort((a, b) => a.distance - b.distance);
  const margin = Math.max(14, cfg.marginMil ?? 14), gap = Math.max(10, cfg.clearanceMil ?? 10);
  const edge = outline.bbox;
  const tried = new Set<string>();
  // 以一至两个过孔外径为让位目标，向上对齐到 5 mil 网格。
  const pitch = Math.ceil((rules.viaDiameterMil ?? VIA_DIAMETER_MIL) / 5) * 5;
  for (const step of [pitch, 2 * pitch]) for (const { part, box, horizontal, direction } of pairs) {
    if (!direction) continue;
    const dx = horizontal ? step * direction : 0, dy = horizontal ? 0 : step * direction;
    const shifted = { minX: box.minX + dx, minY: box.minY + dy, maxX: box.maxX + dx, maxY: box.maxY + dy };
    if (!rectInsideUsable(shifted, edge.minX + margin, edge.minY + margin, edge.maxX - margin, edge.maxY - margin) ||
        pcb.components.some((c) => c !== part && rectsOverlapWithGap(shifted, boxes.get(c.designator)!, gap)) ||
        pcb.slots?.some((s) => rectsOverlapWithGap(shifted, s.bbox, gap))) continue;
    const key = JSON.stringify([part.designator, dx, dy]);
    if (tried.has(key)) continue;
    if (tried.size === 3) return;
    tried.add(key);
    signal?.throwIfAborted();
    const origin = pcbPoint(part.origin.x + dx, part.origin.y + dy);
    const candidate = { ...pcb, components: pcb.components.map((c) => c !== part ? c : {
      ...part, origin, bbox: shifted, pads: part.pads.map((p) => ({ ...p, pcbAt: pcbPoint(p.pcbAt.x + dx, p.pcbAt.y + dy) }))
    }) };
    const route = autoRoutePcbGeometry(candidate, rules);
    if (!route.ok) continue;
    const projected = projectCopper(candidate, [
      ...route.tracks.map((t) => ({ op: "add_track" as const, ...t })),
      ...route.vias.map((v) => ({ op: "add_via" as const, ...v }))
    ]);
    const findings = runLocalDrcGate({ projectName: spec.projectName, projectDir: "", sheets: [], pcbs: [projected] },
      { checkRouted: true, minClearanceMil: rules.clearanceMil });
    if (!findings.some((f) => f.severity === "error")) {
      return { op: "move_component" as const, ref: part.designator, xMil: origin.x, yMil: origin.y };
    }
  }
}

function classifyComponentRole(
  comp: DesignComponentSpec,
  netsByRef: ReadonlyMap<string, ReadonlySet<string>>
): FunctionalRole {
  const refUpper = comp.ref.toUpperCase();
  const symUpper = comp.symbol.toUpperCase();
  const valUpper = comp.value.toUpperCase();
  const nets = netsByRef.get(comp.ref) ?? new Set<string>();
  const hasInput = [...nets].some((n) => INPUT_NET_RE.test(n));
  const hasOutput = [...nets].some((n) => OUTPUT_NET_RE.test(n));
  const hasSw = [...nets].some((n) => SW_NET_RE.test(n));
  const hasBoot = [...nets].some((n) => BOOT_NET_RE.test(n));
  const hasSensitive = [...nets].some((n) => SENSITIVE_NET_RE.test(n));
  const isLed =
    symUpper.includes("LED") ||
    refUpper.startsWith("LED") ||
    valUpper.includes("LED") ||
    [...nets].some((n) => /led/i.test(n));

  const hasBattery = [...nets].some((n) => BATTERY_NET_RE.test(n));
  const isConn = isConnectorComponent(comp) ||
    (refUpper.startsWith("P") && (hasInput || hasOutput || hasBattery));
  if (isConn) {
    // 连接器一律锚定板边、插口朝板外：纯输出接口靠右板边，其余（含电池/电源输入）靠左板边
    return hasOutput && !hasInput && !hasBattery ? "output_conn" : "input_conn";
  }
  if (refUpper.startsWith("U")) return "main_ic";
  if (refUpper.startsWith("L")) return "power_inductor";
  if (refUpper.startsWith("D") && hasSw && !isLed) return "power_diode";
  if (refUpper.startsWith("C") && hasBoot) return "boot_cap";
  if (refUpper.startsWith("C") && hasInput && !hasOutput && !hasSw) return "input_cap";
  if (hasSensitive && !refUpper.startsWith("U")) return "feedback";
  if (refUpper.startsWith("C") && hasOutput && !hasInput) return "output_cap";
  if (isLed) return "indicator";
  return "other";
}

function anchorRoleOrder(role: FunctionalRole): number {
  switch (role) {
    case "input_conn":
      return 0;
    case "output_conn":
      return 1;
    case "main_ic":
      return 2;
    case "power_inductor":
      return 3;
    case "power_diode":
      return 4;
    case "boot_cap":
      return 5;
    case "input_cap":
      return 6;
    case "feedback":
      return 7;
    case "output_cap":
      return 8;
    case "indicator":
      return 9;
    default:
      return 10;
  }
}

/**
 * 若 `spec.pcb?.autoPlace` 为真或配置对象，基于真实网络连接图与功能分区生成短走线、零重叠、不越框的 PCB 坐标。
/**
 * 按 IPC-7351 Level B 与双层板布线余量（目标单面器件占地率 ~24%–30%）测算紧凑推荐板框尺寸。
 */
export function recommendCompactBoardSizeMm(spec: DesignSpec): {
  readonly widthMm: number;
  readonly heightMm: number;
  readonly componentAreaMm2: number;
  readonly currentUtilization: number;
} {
  let compAreaMil2 = 0;
  let maxCompWMil = 0;
  let maxCompHMil = 0;
  for (const c of spec.components) {
    const pads = resolveFootprintPads(c.footprint, c.customPads);
    const box = computeLocalFootprintBox(c, pads, 0, 1);
    compAreaMil2 += box.width * box.height;
    maxCompWMil = Math.max(maxCompWMil, box.width);
    maxCompHMil = Math.max(maxCompHMil, box.height);
  }
  const compAreaMm2 = compAreaMil2 * 0.0254 * 0.0254;
  const currentAreaMm2 = Math.max(1, spec.board.widthMm * spec.board.heightMm);
  const currentUtilization = compAreaMm2 / currentAreaMm2;
  // 双层板甜点区：单面器件占地 ~24%（为顶层通道、双面 GND 铺铜与缝合过孔保留 ~76% 铜皮空间）
  const targetDensity = (spec.board.layers ?? 2) >= 4 ? 0.34 : 0.24;
  const targetAreaMm2 = Math.max(480, compAreaMm2 / targetDensity);
  const rawAspect = spec.board.widthMm / Math.max(1, spec.board.heightMm);
  const aspect = Math.max(1.25, Math.min(1.75, Number.isFinite(rawAspect) ? rawAspect : 1.5));
  const minW = Math.max(26, Math.ceil((maxCompWMil * 0.0254 + 18) / 2) * 2);
  const minH = Math.max(20, Math.ceil((maxCompHMil * 0.0254 + 14) / 2) * 2);
  const rawW = Math.sqrt(targetAreaMm2 * aspect);
  const rawH = targetAreaMm2 / rawW;
  const widthMm = Math.max(minW, Math.ceil(rawW / 2) * 2);
  const heightMm = Math.max(minH, Math.ceil(rawH / 2) * 2);
  return {
    widthMm,
    heightMm,
    componentAreaMm2: roundCoord(compAreaMm2, 1),
    currentUtilization: roundCoord(currentUtilization, 4)
  };
}

/**
 * 确定性连通性驱动 PCB 自动布局。
 */
export function autoPlacePcb(
  spec: DesignSpec,
  trials?: NonNullable<Eprj3PlanReport["placementTrials"]>[number][]
): DesignSpec {
  const autoPlaceCfg = spec.pcb?.autoPlace;
  if (!spec.pcb || !autoPlaceCfg) {
    return spec;
  }
  const compactBoardRequested = typeof autoPlaceCfg === "object" && autoPlaceCfg.compactBoard === true;
  const existingPlacesInitial = spec.pcb.place ?? [];
  let effectiveWidthMm = spec.board.widthMm;
  let effectiveHeightMm = spec.board.heightMm;
  if (compactBoardRequested && existingPlacesInitial.length === 0) {
    const rec = recommendCompactBoardSizeMm(spec);
    if (spec.board.widthMm * spec.board.heightMm > rec.widthMm * rec.heightMm * 1.15) {
      effectiveWidthMm = Math.min(spec.board.widthMm, rec.widthMm);
      effectiveHeightMm = Math.min(spec.board.heightMm, rec.heightMm);
    }
  }
  const trialRoute = typeof autoPlaceCfg === "object" && autoPlaceCfg.trialRoute === true &&
    !!autoPlaceCfg.trackRules?.length && !!autoPlaceCfg.routeClearanceMil &&
    (spec.board.layers ?? 2) === 2 && !spec.pcb.tracks?.length && !spec.pcb.vias?.length;
  const proximity = typeof autoPlaceCfg === "object" ? autoPlaceCfg.proximity ?? [] : [];

  const requestedMargin =
    typeof autoPlaceCfg === "object" && typeof autoPlaceCfg.marginMil === "number"
      ? Math.max(14, autoPlaceCfg.marginMil)
      : 40;
  const requestedClearance =
    typeof autoPlaceCfg === "object" && typeof autoPlaceCfg.clearanceMil === "number"
      ? Math.max(10, autoPlaceCfg.clearanceMil)
      : 28;

  const boardMinX = roundCoord(spec.board.originXMil ?? 0);
  const boardMinY = roundCoord(spec.board.originYMil ?? 0);
  const boardW = mmToMil(effectiveWidthMm);
  const boardH = mmToMil(effectiveHeightMm);
  const boardMaxX = roundCoord(boardMinX + boardW);
  const boardMaxY = roundCoord(boardMinY + boardH);

  // 构建 ref -> nets 与 ref.pin -> net 映射
  const netsByRef = new Map<string, Set<string>>();
  const padNetMap = new Map<string, string>();
  const refsByNet = new Map<string, Set<string>>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    const netRefs = refsByNet.get(netName) ?? new Set<string>();
    for (const ep of members) {
      const dotIdx = ep.indexOf(".");
      if (dotIdx <= 0) continue;
      const ref = ep.slice(0, dotIdx);
      const pin = ep.slice(dotIdx + 1);
      padNetMap.set(`${ref}.${pin}`, netName);
      const set = netsByRef.get(ref) ?? new Set<string>();
      set.add(netName);
      netsByRef.set(ref, set);
      netRefs.add(ref);
    }
    refsByNet.set(netName, netRefs);
  }

  const existingPlaces = spec.pcb.place ?? [];
  const existingByRef = new Map(existingPlaces.map((p) => [p.ref, p]));
  const hasSubsetOnly =
    existingPlaces.length > 0 && existingPlaces.length < spec.components.length;

  const compByRef = new Map(spec.components.map((c) => [c.ref, c]));
  const padsByRef = new Map<string, readonly DesignPadSpec[]>();
  const roleByRef = new Map<string, FunctionalRole>();
  for (const c of spec.components) {
    padsByRef.set(c.ref, resolveFootprintPads(c.footprint, c.customPads));
    roleByRef.set(c.ref, classifyComponentRole(c, netsByRef));
  }

  // 功能组只提供软约束。优先把同组电源旁路电容的非地端对准 IC 的真实供电脚。
  const groupOf = new Map(spec.sch.autoPlaceGroups?.flatMap((refs, i) => refs.map((ref) => [ref, i] as const)));
  // 独立发光区：识别受开关管（Q*）或 PWM/呼吸输出驱动的主发光 LED（支持单灯与多灯并联呼吸阵列），
  // 排除充电 IC 的状态指示灯（连接 CHRG/STDBY 等充电状态网）。
  const emitters = new Set<string>();
  const lightStage = new Set<string>();
  const emitterList: string[] = [];
  const netRefSets = Object.entries(spec.nets).map(([netName, pins]) => ({
    netName,
    refs: new Set(pins.map((pin) => pin.split(".")[0]!))
  }));
  const isChargeStatusNet = (netName: string): boolean => /(?:CHRG|STDBY|CHG_LED|CHARGE|DONE)/i.test(netName);
  const emitterResistorMap = new Map<string, string>();
  for (const c of spec.components) {
    const ledMarker = [c.footprint, c.symbol, c.value, c.device ?? ""].join(" ");
    if (!/LED|白光|发光/i.test(ledMarker) || !/^(?:D|LED)(?:\d|_)/i.test(c.ref)) continue;
    const ledNets = netRefSets.filter((n) => n.refs.has(c.ref));
    if (ledNets.some((n) => isChargeStatusNet(n.netName))) continue;
    let matchedResistor: string | undefined;
    let matchedDriver: string | undefined;
    for (const n of ledNets) {
      for (const r of n.refs) {
        if (/^Q(?:\d|_)/i.test(r)) matchedDriver = r;
        if (/^R(?:\d|_)/i.test(r) && n.refs.size <= 4) matchedResistor = r;
      }
    }
    if (!matchedDriver && matchedResistor) {
      for (const n of netRefSets) {
        if (!n.refs.has(matchedResistor)) continue;
        for (const r of n.refs) {
          if (/^Q(?:\d|_)/i.test(r)) matchedDriver = r;
        }
      }
    }
    if (!matchedDriver) continue;
    emitters.add(c.ref);
    emitterList.push(c.ref);
    lightStage.add(c.ref);
    groupOf.set(c.ref, -1);
    if (matchedResistor) {
      lightStage.add(matchedResistor);
      emitterResistorMap.set(matchedResistor, c.ref);
      groupOf.set(matchedResistor, -1);
    }
    lightStage.add(matchedDriver);
    groupOf.set(matchedDriver, -1);
  }
  const emitterRank = new Map(emitterList.map((ref, idx) => [ref, idx] as const));
  const proximityConstrainedRefs = new Set<string>();
  for (const pr of proximity) {
    proximityConstrainedRefs.add(pr.ref);
  }
  const semanticPowerNets = collectSemanticPowerNets(spec);
  // 全局跨组识别去耦/滤波电容（不再受限于同一 sch.autoPlaceGroups 分组），同时覆盖电源脚与 CONT/VREF/COMP 滤波脚
  const bypass = new Map<string, { ref: string; pin: string; net: string }>();
  const BYPASS_TARGET_PIN_RE = /^(?:VCC|VDD|VIN|VBUS|AVDD|DVDD|PVIN|AVCC|DVCC|CONT|1\/CONT|2\/CONT|VREF|COMP|BYP|CAP)$/i;
  for (const comp of spec.components) {
    const ref = comp.ref;
    const nets = netsByRef.get(ref);
    if (!/^C(?:\d|_)/i.test(ref) || nets?.size !== 2 || ![...nets].some(isGroundNet)) continue;
    const net = [...nets].find((n) => !isGroundNet(n));
    if (!net) continue;
    const refGroup = groupOf.get(ref);
    const allSupplies = spec.components.flatMap((peer) =>
      roleByRef.get(peer.ref) !== "main_ic"
        ? []
        : (peer.customPins ?? [])
            .filter(
              (p) =>
                BYPASS_TARGET_PIN_RE.test(p.name?.trim() ?? "") &&
                padNetMap.get(`${peer.ref}.${p.number}`) === net
            )
            .map((p) => ({
              ref: peer.ref,
              pin: p.number,
              net,
              sameGroup: refGroup !== undefined && groupOf.get(peer.ref) === refGroup
            }))
    );
    const sameGroupMatches = allSupplies.filter((s) => s.sameGroup);
    const chosen = sameGroupMatches.length === 1
      ? sameGroupMatches[0]
      : allSupplies.length === 1
        ? allSupplies[0]
        : undefined;
    if (chosen) bypass.set(ref, { ref: chosen.ref, pin: chosen.pin, net: chosen.net });
  }
  // 接口终端/IC 专属 2 脚无源件（如 USB-C CC1/CC2 下拉电阻、TP4056 PROG 电阻、晶振负载电容）：优先紧随锚点放置
  const dedicatedAnchorPassive = new Set<string>();
  for (const comp of spec.components) {
    if (!/^[RCL](?:\d|_)/i.test(comp.ref)) continue;
    const nets = netsByRef.get(comp.ref);
    if (!nets || nets.size > 2) continue;
    for (const n of nets) {
      if (isGroundNet(n) || semanticPowerNets.has(n)) continue;
      const peers = refsByNet.get(n);
      if (!peers || peers.size !== 2) continue;
      for (const peerRef of peers) {
        if (peerRef === comp.ref) continue;
        const peerRole = roleByRef.get(peerRef);
        if (peerRole === "input_conn" || peerRole === "output_conn" || peerRole === "main_ic") {
          dedicatedAnchorPassive.add(comp.ref);
        }
      }
    }
  }
  const fixedPlaces: DesignPcbPlaceSpec[] = [];
  const fixedRefs = new Set<string>();
  for (const p of existingPlaces) {
    if (p.locked === true || hasSubsetOnly) {
      fixedPlaces.push(p);
      fixedRefs.add(p.ref);
    }
  }
  const mainIcRefs = spec.components
    .filter((c) => roleByRef.get(c.ref) === "main_ic")
    .map((c) => c.ref)
    .sort((a, b) => (groupOf.get(a) ?? 99) - (groupOf.get(b) ?? 99) || a.localeCompare(b));
  const mainIcRank = new Map(mainIcRefs.map((ref, idx) => [ref, idx] as const));
  const inputConnRefs = spec.components
    .filter((c) => !fixedRefs.has(c.ref) && roleByRef.get(c.ref) === "input_conn")
    .map((c) => c.ref)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const inputConnRank = new Map(inputConnRefs.map((ref, idx) => [ref, idx] as const));
  const outputConnRefs = spec.components
    .filter((c) => !fixedRefs.has(c.ref) && roleByRef.get(c.ref) === "output_conn")
    .map((c) => c.ref)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const outputConnRank = new Map(outputConnRefs.map((ref, idx) => [ref, idx] as const));

  const unplacedAll = spec.components.filter((c) => !fixedRefs.has(c.ref));
  if (unplacedAll.length === 0 && !trialRoute) {
    return spec;
  }

  const sharedNetWeight = (refA: string, refB: string): number => {
    const netsA = netsByRef.get(refA);
    const netsB = netsByRef.get(refB);
    if (!netsA || !netsB) return 0;
    let w = 0;
    for (const n of netsA) {
      if (netsB.has(n)) {
        // 按 VLSI Clique 模型对高扇出网络做 1/(fanout-1) 度归一化，防止 9 脚电源网淹没 2 脚关键接口/设定网（如 CC1/CC2/PROG）
        const fanout = Math.max(2, refsByNet.get(n)?.size ?? 2);
        const degreeFactor = 1 / (fanout - 1);
        const pointToPointBoost = fanout === 2 && !isGroundNet(n) && !semanticPowerNets.has(n) ? 1.8 : 1;
        w += getNetWeight(n) * degreeFactor * pointToPointBoost;
      }
    }
    return w;
  };

  // 多个主控功能组分散到板面，未含主控的组按非电源网络连接归属到最近的主控组。
  const icGroups = [...new Set(mainIcRefs.flatMap((ref) => {
    const group = groupOf.get(ref);
    return group === undefined || group < 0 ? [] : [group];
  }))].sort((a, b) => a - b);
  const groupCenters = new Map<number, { x: number; y: number }>();
  if (icGroups.length >= 2) {
    const columns = Math.min(icGroups.length, Math.ceil(Math.sqrt(icGroups.length * boardW / boardH)));
    const rows = Math.ceil(icGroups.length / columns);
    icGroups.forEach((group, index) => {
      const row = Math.floor(index / columns);
      const col = row % 2 === 0 ? index % columns : columns - 1 - index % columns;
      groupCenters.set(group, {
        x: boardMinX + boardW * ((col + 0.5) / columns),
        y: boardMinY + boardH * ((row + 0.5) / rows + (rows === 1 ? (col % 2 === 0 ? -0.14 : 0.14) : 0))
      });
    });
    // 按实际占板面积估计组所需空间，互联组在空间允许时靠近。
    const groupRefs = new Map(icGroups.map((group) => [
      group, [...groupOf].filter(([, g]) => g === group).map(([ref]) => ref)
    ] as const));
    const spacing = Math.sqrt(boardW * boardH / Math.max(1, spec.components.length));
    const radii = new Map(icGroups.map((group) => {
      const area = (groupRefs.get(group) ?? []).reduce((sum, ref) => {
        const comp = compByRef.get(ref);
        if (!comp) return sum;
        const box = computeLocalFootprintBox(comp, padsByRef.get(ref) ?? [], 0, 1);
        return sum + box.width * box.height;
      }, 0);
      return [group, Math.sqrt(area / Math.PI) + spacing * 0.2] as const;
    }));
    const links = new Map<string, number>();
    for (let i = 0; i < icGroups.length; i++) {
      for (let j = i + 1; j < icGroups.length; j++) {
        const a = icGroups[i]!, b = icGroups[j]!;
        let weight = 0;
        for (const ra of groupRefs.get(a) ?? []) for (const rb of groupRefs.get(b) ?? []) {
          for (const net of netsByRef.get(ra) ?? []) {
            const fanout = refsByNet.get(net)?.size ?? 2;
            if (!isGroundNet(net) && netsByRef.get(rb)?.has(net) && (!semanticPowerNets.has(net) || fanout <= 8)) {
              weight += getNetWeight(net) * (semanticPowerNets.has(net) ? 0.45 : 1) / Math.max(1, fanout - 1);
            }
          }
        }
        links.set(`${a}/${b}`, weight);
      }
    }
    const seeds = new Map([...groupCenters].map(([group, p]) => [group, { ...p }]));
    for (let iteration = 0; iteration < 48; iteration++) {
      const forces = new Map(icGroups.map((g) => [g, { x: 0, y: 0 }]));
      for (let i = 0; i < icGroups.length; i++) for (let j = i + 1; j < icGroups.length; j++) {
        const a = icGroups[i]!, b = icGroups[j]!;
        const pa = groupCenters.get(a)!, pb = groupCenters.get(b)!;
        const dx = pb.x - pa.x, dy = pb.y - pa.y, distance = Math.max(1, Math.hypot(dx, dy));
        const desired = radii.get(a)! + radii.get(b)!;
        const weight = links.get(`${a}/${b}`) ?? 0;
        const force = Math.min(1, weight / 3) * Math.max(0, distance - desired)
          - Math.max(0, desired - distance);
        const fa = forces.get(a)!, fb = forces.get(b)!;
        fa.x += force * dx / distance; fa.y += force * dy / distance;
        fb.x -= force * dx / distance; fb.y -= force * dy / distance;
      }
      for (const group of icGroups) {
        const p = groupCenters.get(group)!, seed = seeds.get(group)!, f = forces.get(group)!;
        p.x = Math.max(boardMinX, Math.min(boardMaxX, p.x + 0.16 * (f.x + 0.04 * (seed.x - p.x))));
        p.y = Math.max(boardMinY, Math.min(boardMaxY, p.y + 0.16 * (f.y + 0.04 * (seed.y - p.y))));
      }
    }
    const otherGroups = [...new Set([...groupOf.values()])].filter((group) => group >= 0 && !groupCenters.has(group));
    for (const group of otherGroups) {
      let bestGroup: number | undefined;
      let bestWeight = 0;
      for (const icGroup of icGroups) {
        let weight = 0;
        for (const [ref, g] of groupOf) {
          if (g !== group) continue;
          for (const icRef of mainIcRefs.filter((r) => groupOf.get(r) === icGroup)) {
            for (const net of netsByRef.get(ref) ?? []) {
              if (!isGroundNet(net) && !semanticPowerNets.has(net) && netsByRef.get(icRef)?.has(net)) {
                weight += getNetWeight(net) / Math.max(1, (refsByNet.get(net)?.size ?? 2) - 1);
              }
            }
          }
        }
        if (weight > bestWeight) { bestWeight = weight; bestGroup = icGroup; }
      }
      if (bestGroup !== undefined) groupCenters.set(group, groupCenters.get(bestGroup)!);
    }
  }

  // 计算当前未摆器件与已摆集合之间的引力强度（用于热回路优先顺序）
  const affinityToPlaced = (ref: string, placedMap: ReadonlyMap<string, PlacedState>): number => {
    let total = 0;
    for (const pRef of placedMap.keys()) {
      total += sharedNetWeight(ref, pRef);
    }
    return total;
  };

  // 只收紧默认布局留白，用户显式指定的最小边距和间距不能放宽。
  const minMargin = typeof autoPlaceCfg === "object" ? Math.max(14, autoPlaceCfg.marginMil ?? 14) : 14;
  const minGap = typeof autoPlaceCfg === "object" ? autoPlaceCfg.clearanceMil ?? 10 : 10;
  const rotateIc = trialRoute && unplacedAll.some((part) =>
    roleByRef.get(part.ref) === "main_ic" && existingByRef.get(part.ref)?.angle === undefined);
  const attempts = [
    [requestedMargin, requestedClearance, 0],
    [requestedMargin, requestedClearance, 90],
    [48, 36, 0], [34, 26, 0], [22, 18, 0], [16, 14, 0], [14, 10, 0],
    [requestedMargin, requestedClearance, 180]
  ] as const;
  let bestPlacements: DesignPcbPlaceSpec[] | undefined;
  let bestProximityDeficit = Number.POSITIVE_INFINITY;
  let bestRoute: { errors: number; missing: number; vias: number; length: number } | undefined;
  let trialCount = 0;
  const tried = new Set<string>();

  // 试布与实际布线共用 A*。试算几何只存在于内存，绝不把候选铜线写入设计。
  const evaluate = (placements: ReadonlyMap<string, PlacedState>) => {
    const board: Eprj3PcbGeometry = {
      pcbName: spec.projectName, relPath: "", warnings: [], tracks: [], vias: [],
      hasBottomLayerComponents: fixedPlaces.some((item) => item.layer === "bottom"),
      outline: { recordId: "outline", widthMil: boardW, heightMil: boardH, polygon: [],
        bbox: { minX: boardMinX, minY: boardMinY, maxX: boardMaxX, maxY: boardMaxY } },
      components: spec.components.map((comp) => {
        const p = placements.get(comp.ref)!;
        const layerId = p.layer === "top" ? 1 : 2;
        return {
          recordId: comp.ref, designator: comp.ref, value: comp.value, footprintName: comp.footprint,
          footprintUuid: "", origin: pcbPoint(p.xMil, p.yMil), angle: p.angle,
          layerId, isBottomLayer: layerId === 2, locked: p.locked,
          bbox: rectFor(p.xMil, p.yMil, computeLocalFootprintBox(comp, padsByRef.get(comp.ref)!, p.angle, layerId, false)),
          pads: padsByRef.get(comp.ref)!.map((pad, i) => {
            const at = p.pads[i]!;
            return {
              padId: `${comp.ref}.${i}`, number: pad.number, netName: at.net,
              layerId: pad.holeDiameter || pad.layerId === 12 ? 12 : layerId, local: pcbPoint(pad.x, pad.y), pcbAt: pcbPoint(at.x, at.y),
              width: asPcbMil(pad.width), height: asPcbMil(pad.height), padAngleDeg: pad.padAngleDeg,
              holeDiameter: pad.holeDiameter ? asPcbMil(pad.holeDiameter) : undefined
            };
          })
        };
      })
    };
    const rules = typeof autoPlaceCfg === "object" ? autoPlaceCfg : undefined;
    const route = autoRoutePcbGeometry(board, {
      clearanceMil: rules?.routeClearanceMil,
      netTrackWidthsMil: Object.fromEntries((rules?.trackRules ?? []).flatMap((rule) =>
        rule.nets.map((net) => [net, { minMil: rule.minMil, defaultMil: rule.defaultMil }])))
    });
    const projected = projectCopper(board, [
      ...route.vias.map((via) => ({ op: "add_via" as const, ...via })),
      ...route.tracks.map((track) => ({ op: "add_track" as const, ...track }))
    ]);
    const findings = runLocalDrcGate({
      projectName: spec.projectName, projectDir: "", sheets: [], pcbs: [projected]
    }, { checkRouted: true, minClearanceMil: rules?.routeClearanceMil });
    const unrouted = new Set(route.unroutedNets);
    const drcErrors: string[] = [];
    for (const finding of findings) {
      if (finding.severity !== "error") continue;
      if (finding.code === "D011" && finding.objects?.[0]) unrouted.add(finding.objects[0]);
      else drcErrors.push(`${finding.code} ${finding.message}`);
    }
    return { ...route, unroutedNets: [...unrouted], drcErrors };
  };

  for (const [marginHint, gapHint, angleOffset] of attempts) {
    // 首选在相同留白下改变未锁定主芯片的出线方向，再尝试更紧凑的布局。
    if (!unplacedAll.length && trialCount) break;
    if (angleOffset && !rotateIc) continue;
    const margin = Math.max(minMargin, Math.min(requestedMargin, marginHint));
    const gap = Math.max(minGap, Math.min(requestedClearance, gapHint));
    const key = `${margin}/${gap}/${angleOffset}`;
    if (tried.has(key)) continue;
    tried.add(key);
    const usableMinX = boardMinX + margin;
    const usableMaxX = boardMaxX - margin;
    const usableMinY = boardMinY + margin;
    const usableMaxY = boardMaxY - margin;
    const usableW = usableMaxX - usableMinX;
    const usableH = usableMaxY - usableMinY;
    if (usableW <= 20 || usableH <= 20) continue;

    const placedMap = new Map<string, PlacedState>();
    for (const fp of fixedPlaces) {
      const comp = compByRef.get(fp.ref);
      if (!comp) continue;
      const pads = padsByRef.get(comp.ref) ?? [];
      const layer = fp.layer ?? "top";
      const layerId = layer === "bottom" ? 2 : 1;
      const angle = fp.angle ?? 0;
      const box = computeLocalFootprintBox(comp, pads, angle, layerId);
      const rect = rectFor(fp.xMil, fp.yMil, box);
      const placedPads = computePlacedPads(comp, pads, padNetMap, fp.xMil, fp.yMil, angle, layerId);
      placedMap.set(comp.ref, {
        comp,
        xMil: fp.xMil,
        yMil: fp.yMil,
        angle,
        layer,
        locked: true,
        box,
        rect,
        pads: placedPads
      });
    }

    const computeIdealTarget = (
      comp: DesignComponentSpec,
      excludeRef?: string
    ): { readonly tx: number; readonly ty: number; readonly swPads: readonly PlacedPadInfo[] } => {
      const role = roleByRef.get(comp.ref) ?? "other";
      const myNets = netsByRef.get(comp.ref) ?? new Set<string>();
      const midY = (usableMinY + usableMaxY) / 2;

      // 区域默认锚点（左输入 → 中主控 → 右电感/输出）
      let zoneX = usableMinX + usableW * 0.5;
      let zoneY = midY;
      let zonePull = 0.25;
      if (role === "input_conn") {
        zoneX = usableMinX + usableW * 0.1;
        const idx = inputConnRank.get(comp.ref);
        zoneY =
          idx !== undefined && inputConnRefs.length >= 2
            ? roundCoord(usableMinY + usableH * ((idx + 0.5) / inputConnRefs.length), 2)
            : midY;
        zonePull = 8;
      } else if (role === "output_conn") {
        zoneX = usableMaxX - usableW * 0.1;
        const idx = outputConnRank.get(comp.ref);
        zoneY =
          idx !== undefined && outputConnRefs.length >= 2
            ? roundCoord(usableMinY + usableH * ((idx + 0.5) / outputConnRefs.length), 2)
            : midY;
        zonePull = 8;
      } else if (role === "main_ic") {
        const icIdx = mainIcRank.get(comp.ref) ?? 0;
        if (mainIcRefs.length >= 2) {
          // 多 IC 设计：当存在独立主发光/视觉展示区时，主控 IC 收敛在左中控制区（0.26..0.52），绝不挤占右侧主功能视觉中心
          const spanStart = emitters.size > 0 ? 0.27 : 0.30;
          const spanEnd = emitterList.length >= 2 ? 0.48 : emitters.size > 0 ? 0.54 : 0.72;
          const t = mainIcRefs.length === 1 ? 0 : icIdx / (mainIcRefs.length - 1);
          zoneX = usableMinX + usableW * (spanStart + t * (spanEnd - spanStart));
          zoneY = midY + usableH * (icIdx % 2 === 0 ? -0.08 : 0.08);
          zonePull = 9;
        } else {
          zoneX = usableMinX + usableW * 0.36;
          zoneY = midY + usableH * 0.06;
          zonePull = 4;
        }
      } else if (role === "input_cap") {
        zoneX = usableMinX + usableW * 0.24;
        zoneY = midY;
        zonePull = 1.2;
      } else if (role === "power_inductor" || role === "power_diode") {
        zoneX = usableMinX + usableW * 0.56;
        zoneY = midY + usableH * 0.08;
        zonePull = 1.2;
      } else if (role === "boot_cap") {
        zoneX = usableMinX + usableW * 0.45;
        zoneY = midY + usableH * 0.22;
        zonePull = 0.6;
      } else if (role === "feedback") {
        zoneX = usableMinX + usableW * 0.44;
        zoneY = midY - usableH * 0.24;
        zonePull = 1.4;
      } else if (role === "output_cap") {
        zoneX = usableMinX + usableW * 0.72;
        zoneY = midY + usableH * 0.04;
        zonePull = 1.2;
      } else if (role === "indicator") {
        zoneX = usableMinX + usableW * 0.8;
        zoneY = midY - usableH * 0.24;
        zonePull = 1.5;
      }

      const groupCenter = groupCenters.get(groupOf.get(comp.ref) ?? -1);
      if (groupCenter && role !== "input_conn" && role !== "output_conn" && !lightStage.has(comp.ref)) {
        zoneX = groupCenter.x;
        zoneY = groupCenter.y;
        zonePull = role === "main_ic" ? 4 : 0.6;
      }
      let sumX = zoneX * zonePull;
      let sumY = zoneY * zonePull;
      let sumW = zonePull;
      const swPads: PlacedPadInfo[] = [];
      const group = groupOf.get(comp.ref);
      const supply = bypass.get(comp.ref);

      for (const [otherRef, st] of placedMap.entries()) {
        if (otherRef === excludeRef || otherRef === comp.ref) continue;
        const otherRole = roleByRef.get(otherRef) ?? "other";
        if (group !== undefined && groupOf.get(otherRef) === group) {
          const pull = otherRole === "main_ic" ? 6 : fixedRefs.has(otherRef) ? 4 : 1;
          sumX += st.xMil * pull;
          sumY += st.yMil * pull;
          sumW += pull;
        }
        for (const pad of st.pads) {
          if (SW_NET_RE.test(pad.net)) {
            swPads.push(pad);
          }
          if (!pad.net || !myNets.has(pad.net)) continue;
          const fanout = Math.max(2, refsByNet.get(pad.net)?.size ?? 2);
          let w = (getNetWeight(pad.net) / (fanout - 1)) * (fanout === 2 && !isGroundNet(pad.net) && !semanticPowerNets.has(pad.net) ? 2.2 : 1);
          if (supply?.ref === otherRef && supply.pin === pad.padNumber) w *= 12;
          // 强约束：去耦输入电容优先吸向主控 IC 的 VIN 焊盘；输出电容优先吸向电感的 VOUT 焊盘
          if (role === "input_cap" && otherRole === "main_ic" && INPUT_NET_RE.test(pad.net)) {
            w *= 3.0;
          } else if (role === "output_cap" && otherRole === "power_inductor" && OUTPUT_NET_RE.test(pad.net)) {
            w *= 2.8;
          } else if (role === "feedback" && otherRole === "main_ic" && SENSITIVE_NET_RE.test(pad.net)) {
            w *= 3.0;
          } else if (role === "power_inductor" && otherRole === "main_ic" && SW_NET_RE.test(pad.net)) {
            w *= 2.5;
          }
          sumX += pad.x * w;
          sumY += pad.y * w;
          sumW += w;
        }
      }

      // 将显式 proximity 距离约束直接纳入理想目标点引力，防止螺旋采样提前剪枝错过近端焊盘导致 PRE009 报错
      for (const constraint of proximity) {
        const forward = constraint.ref === comp.ref;
        const peerRef = forward ? constraint.nearRef : constraint.nearRef === comp.ref ? constraint.ref : undefined;
        if (!peerRef || peerRef === excludeRef) continue;
        const anchor = placedMap.get(peerRef);
        if (!anchor) continue;
        const peerPin = forward ? constraint.nearPin : constraint.pin;
        const peerPad = peerPin ? anchor.pads.find((p) => p.padNumber === peerPin) : undefined;
        const px = peerPad ? peerPad.x : anchor.xMil;
        const py = peerPad ? peerPad.y : anchor.yMil;
        const pullW = 28;
        sumX += px * pullW;
        sumY += py * pullW;
        sumW += pullW;
      }

      if (lightStage.has(comp.ref)) {
        // 突出主发光视觉区：多颗主发光 LED 排成等间距、同朝向、共线对齐的整齐阵列，
        // 配对限流电阻沿平行行一一对齐正上方/正下方，驱动管紧邻阵列中心下方。
        const led = emitters.has(comp.ref);
        const pairedLed = emitterResistorMap.get(comp.ref);
        const hasRightConn = outputConnRefs.length > 0;
        const heroCenterX = usableMinX + usableW * (emitterList.length >= 4 ? 0.72 : emitterList.length >= 2 ? 0.76 : 0.85);
        const heroCenterY = usableMinY + usableH * (hasRightConn ? 0.28 : 0.44);
        if ((led || pairedLed) && emitterList.length >= 2) {
          const targetLed = led ? comp.ref : pairedLed!;
          const idx = emitterRank.get(targetLed) ?? 0;
          const count = emitterList.length;
          const maxSpan = Math.min(usableW * 0.42, (count - 1) * 240);
          const pitch = count > 1 ? Math.max(150, maxSpan / (count - 1)) : 0;
          const startX = heroCenterX - ((count - 1) * pitch) / 2;
          const targetX = startX + idx * pitch;
          const resistorOffsetY = heroCenterY + 145 <= usableMaxY - 70 ? 145 : -145;
          const targetY = led ? heroCenterY : heroCenterY + resistorOffsetY;
          return {
            tx: roundCoord(Math.max(usableMinX + 70, Math.min(usableMaxX - 70, targetX)), 2),
            ty: roundCoord(Math.max(usableMinY + 70, Math.min(usableMaxY - 70, targetY)), 2),
            swPads
          };
        }
        return {
          tx: roundCoord(led ? heroCenterX : heroCenterX, 2),
          ty: roundCoord(led ? heroCenterY : Math.max(usableMinY + 70, heroCenterY - 155), 2),
          swPads
        };
      }
      return {
        tx: roundCoord(Math.max(usableMinX, Math.min(usableMaxX, sumX / sumW)), 2),
        ty: roundCoord(Math.max(usableMinY, Math.min(usableMaxY, sumY / sumW)), 2),
        swPads
      };
    };

    const scoreCandidate = (
      comp: DesignComponentSpec,
      candPads: readonly PlacedPadInfo[],
      candRect: PlacedRect,
      origin: { readonly xMil: number; readonly yMil: number },
      angle: number,
      target: { readonly tx: number; readonly ty: number; readonly swPads: readonly PlacedPadInfo[] },
      excludeRef?: string
    ): number => {
      const role = roleByRef.get(comp.ref) ?? "other";
      const cx = (candRect.minX + candRect.maxX) / 2;
      const cy = (candRect.minY + candRect.maxY) / 2;
      let score = 0;
      if (lightStage.has(comp.ref)) score += (emitters.has(comp.ref) ? 65 : emitterResistorMap.has(comp.ref) ? 28 : 16) * Math.hypot(cx - target.tx, cy - target.ty);
      if (emitters.size) {
        const keepoutMil = outputConnRefs.length > 0 ? 120 : 140;
        for (const [ref, other] of placedMap) {
          if (ref === comp.ref || lightStage.has(ref) === lightStage.has(comp.ref) ||
              !(emitters.has(comp.ref) || emitters.has(ref))) continue;
          const dx = Math.max(0, candRect.minX - other.rect.maxX, other.rect.minX - candRect.maxX);
          const dy = Math.max(0, candRect.minY - other.rect.maxY, other.rect.minY - candRect.maxY);
          score += 60 * Math.max(0, keepoutMil - Math.hypot(dx, dy));
        }
      }

      const group = groupOf.get(comp.ref);
      const supply = bypass.get(comp.ref);
      const capPad = supply && candPads.find((p) => p.net === supply.net);
      const icPad = supply && placedMap.get(supply.ref)?.pads.find((p) => p.padNumber === supply.pin);
      if (capPad && icPad) score += 35 * Math.hypot(capPad.x - icPad.x, capPad.y - icPad.y);
      const groupCenter = groupCenters.get(group ?? -1);
      if (groupCenter && !supply && role !== "main_ic" && role !== "input_conn" && role !== "output_conn" && !lightStage.has(comp.ref)) {
        const distance = Math.hypot(cx - groupCenter.x, cy - groupCenter.y);
        // 组中心仅提供随占板面积变化的软约束，允许相邻组交错靠近。
        score += 0.6 * Math.max(0, distance - Math.sqrt(boardW * boardH / spec.components.length));
      }
      if (group !== undefined) {
        for (const [ref, peer] of placedMap) {
          if (ref === comp.ref) continue;
          const peerGroup = groupOf.get(ref);
          const distance = Math.hypot(cx - peer.xMil, cy - peer.yMil);
          if (peerGroup !== group) continue;
          const pull = Math.min(4, sharedNetWeight(comp.ref, ref)) * 0.6;
          score += pull * distance;
        }
      }

      for (const constraint of proximity) {
        const peer = constraint.ref === comp.ref ? constraint.nearRef :
          constraint.nearRef === comp.ref ? constraint.ref : undefined;
        if (!peer || peer === excludeRef) continue;
        const anchor = placedMap.get(peer);
        if (!anchor) continue;
        const forward = constraint.ref === comp.ref;
        const pin = forward ? constraint.pin : constraint.nearPin;
        const peerPin = forward ? constraint.nearPin : constraint.pin;
        const a = pin ? candPads.find((pad) => pad.padNumber === pin) : { x: origin.xMil, y: origin.yMil };
        const b = peerPin ? anchor.pads.find((pad) => pad.padNumber === peerPin) : { x: anchor.xMil, y: anchor.yMil };
        const distance = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : Number.POSITIVE_INFINITY;
        score += Math.max(0, distance - constraint.maxDistanceMil) * 200;
      }

      // 1. 精确焊盘间加权曼哈顿线长（短走线原则核心目标）
      for (const mp of candPads) {
        if (!mp.net) continue;
        const baseW = getNetWeight(mp.net);
        let bestDist = Number.POSITIVE_INFINITY;
        let sumDist = 0;
        let matchCount = 0;
        for (const [otherRef, st] of placedMap.entries()) {
          if (otherRef === excludeRef || otherRef === comp.ref) continue;
          const otherRole = roleByRef.get(otherRef) ?? "other";
          for (const op of st.pads) {
            if (op.net !== mp.net) continue;
            const d = Math.abs(mp.x - op.x) + Math.abs(mp.y - op.y);
            if (d < bestDist) bestDist = d;
            // 同网多焊盘（如 VIN/VOUT）按优先级加权：主控/电感焊盘权重更高
            let pairMult = 1;
            if (role === "input_cap" && otherRole === "main_ic" && INPUT_NET_RE.test(mp.net)) {
              pairMult = 2.6;
            } else if (role === "output_cap" && otherRole === "power_inductor" && OUTPUT_NET_RE.test(mp.net)) {
              pairMult = 2.4;
            } else if (role === "feedback" && otherRole === "main_ic" && SENSITIVE_NET_RE.test(mp.net)) {
              pairMult = 2.8;
            }
            sumDist += d * pairMult;
            matchCount += pairMult;
          }
        }
        if (matchCount > 0 && Number.isFinite(bestDist)) {
          // 70% 最小邻距（鼓励链式短走线）+ 30% 平均邻距（避免过度偏离其他同网端）
          score += baseW * (bestDist * 0.7 + (sumDist / matchCount) * 0.3);
        }
      }

      // 2. 目标区域亲和力（保证输入靠左板边、输出靠右板边、主控居中偏左）
      const zoneWeight = role === "input_conn" || role === "output_conn" ? 10.0 : role === "main_ic" ? 2.8 : 0.45;
      score += (Math.abs(cx - target.tx) + Math.abs(cy - target.ty)) * zoneWeight;

      // 2b. 板边连接器朝向规范：焊盘朝板内（利于短走线出线）、塑壳出线口朝板外，且引脚排布优先平行于左右板边
      if ((role === "input_conn" || role === "output_conn") && candPads.length > 0) {
        let sumPx = 0;
        let minPx = Number.POSITIVE_INFINITY;
        let maxPx = Number.NEGATIVE_INFINITY;
        let minPy = Number.POSITIVE_INFINITY;
        let maxPy = Number.NEGATIVE_INFINITY;
        for (const p of candPads) {
          sumPx += p.x;
          if (p.x < minPx) minPx = p.x;
          if (p.x > maxPx) maxPx = p.x;
          if (p.y < minPy) minPy = p.y;
          if (p.y > maxPy) maxPy = p.y;
        }
        const avgPx = sumPx / candPads.length;
        const inwardOffset = role === "input_conn" ? avgPx - cx : cx - avgPx;
        // 焊盘偏向板内（inwardOffset > 0）大幅加分；塑壳偏向板内（inwardOffset < 0）重罚
        score -= inwardOffset * 12;
        const padSpanX = maxPx - minPx;
        const padSpanY = maxPy - minPy;
        if (padSpanX > padSpanY + 5) {
          score += 240;
        }
      }

      // 3. 反馈敏感路径抗干扰：远离高速开关节点 SW（防止 FB 紧贴 SW 引入开关纹波）
      if (role === "feedback" && target.swPads.length > 0) {
        let minSwDist = Number.POSITIVE_INFINITY;
        for (const sw of target.swPads) {
          const d = Math.hypot(cx - sw.x, cy - sw.y);
          if (d < minSwDist) minSwDist = d;
        }
        if (minSwDist < 220) {
          score += (220 - minSwDist) * 3.5;
        }
      }

      // 4. 轻微偏好 0°/90° 规整朝向（不压制真实短走线旋转优势）
      if (angle === 180) score += 6;
      else if (angle === 270) score += 8;
      else if (angle === 90) score += 3;

      return score;
    };

    const findBestPlacement = (
      comp: DesignComponentSpec,
      excludeRef?: string
    ): PlacedState | undefined => {
      const pads = padsByRef.get(comp.ref) ?? [];
      const role = roleByRef.get(comp.ref) ?? "other";
      const prevAngle = existingByRef.get(comp.ref)?.angle ?? 0;
      const target = computeIdealTarget(comp, excludeRef);

      const mouth = connectorMouth(comp);
      const candidateAngles: readonly number[] =
        role === "main_ic"
          ? [normalizeAngleDeg(existingByRef.get(comp.ref)?.angle ?? angleOffset)]
          : emitters.has(comp.ref) && emitterList.length >= 2
            ? [0]
            : emitterResistorMap.has(comp.ref) && emitterList.length >= 2
              ? [0, 180]
              : role === "input_conn" || role === "output_conn"
                ? mouth !== undefined ? [normalizeAngleDeg((role === "input_conn" ? 180 : 0) - mouth)] : [normalizeAngleDeg(prevAngle), 0, 90, 180, 270].filter(
                    (v, i, a) => a.indexOf(v) === i
                  )
                : [0, 90, 180, 270];

      const boardBBox: BoundingBox2D = {
        minX: boardMinX,
        minY: boardMinY,
        maxX: boardMaxX,
        maxY: boardMaxY
      };
      const otherEntries: {
        readonly rect: PlacedRect;
        readonly ref: string;
        readonly role: FunctionalRole;
        readonly padCount: number;
      }[] = [];
      const existingCorridors: BoundingBox2D[] = [];
      for (const [oRef, st] of placedMap.entries()) {
        if (oRef === excludeRef || oRef === comp.ref) continue;
        if (st.layer === "top") {
          otherEntries.push({
            rect: st.rect,
            ref: oRef,
            role: roleByRef.get(oRef) ?? "other",
            padCount: st.pads.length
          });
          const otherMouth = connectorMouth(st.comp);
          if (otherMouth !== undefined) {
            const c = connectorMouthCorridor(otherMouth, st.angle, st.rect, boardBBox);
            if (c) existingCorridors.push(c);
          }
        }
      }

      // IPC-7351 Level B 差异化间距：同区小阻容紧凑排布（~16 mil），阻容紧贴所属 IC（~22 mil），跨区与主控间保留清晰隔离带（~34 mil）
      const explicitClearance = typeof autoPlaceCfg === "object" && typeof autoPlaceCfg.clearanceMil === "number";
      const myGroup = groupOf.get(comp.ref);
      const myNetsSet = netsByRef.get(comp.ref);
      const computePairGap = (other: (typeof otherEntries)[number]): number => {
        if (explicitClearance) return gap;
        const otherGroup = groupOf.get(other.ref);
        const sameGroup = myGroup !== undefined && myGroup === otherGroup;
        const isSmallPassive = pads.length <= 3 && role !== "input_conn" && role !== "output_conn";
        const otherSmallPassive = other.padCount <= 3 && other.role !== "input_conn" && other.role !== "output_conn";
        if (sameGroup && isSmallPassive && otherSmallPassive) {
          return Math.max(minGap, Math.min(gap, 24));
        }
        const sharesSignal =
          myNetsSet !== undefined &&
          [...myNetsSet].some((n) => !isGroundNet(n) && netsByRef.get(other.ref)?.has(n));
        if (sharesSignal && (isSmallPassive || otherSmallPassive)) {
          return Math.max(minGap, Math.min(gap, 26));
        }
        const crossZone = myGroup !== undefined && otherGroup !== undefined && myGroup !== otherGroup;
        if (crossZone || (role === "main_ic" && other.role === "main_ic")) {
          return Math.max(gap, 36);
        }
        return gap;
      };

      const violatesCorridors = (rect: PlacedRect, angle: number): boolean => {
        if (existingCorridors.some((c) => rectsOverlapWithGap(rect, c, 0))) return true;
        if (mouth !== undefined) {
          const ownCorridor = connectorMouthCorridor(mouth, angle, rect, boardBBox);
          if (ownCorridor && otherEntries.some((oe) => rectsOverlapWithGap(ownCorridor, oe.rect, 0))) {
            return true;
          }
        }
        return false;
      };

      // 构造候选中心点集合：板边连接器严格沿目标板边采样；普通器件采用目标质心 + 邻居贴边 + 螺旋网格
      const isEdgeConn = role === "input_conn" || role === "output_conn";
      const anchorPoints: [number, number][] = [];
      if (isEdgeConn) {
        const edgeX = role === "input_conn" ? boardMinX : boardMaxX;
        const centerY = target.ty;
        anchorPoints.push([edgeX, roundCoord(centerY, 2)]);
        for (let dy = 20; dy <= usableH; dy += 20) {
          if (centerY + dy <= usableMaxY) anchorPoints.push([edgeX, roundCoord(centerY + dy, 2)]);
          if (centerY - dy >= usableMinY) anchorPoints.push([edgeX, roundCoord(centerY - dy, 2)]);
        }
        anchorPoints.push([edgeX, usableMinY], [edgeX, usableMaxY]);
      } else {
        anchorPoints.push([target.tx, target.ty]);
        const myNets = netsByRef.get(comp.ref) ?? new Set<string>();
        for (const [oRef, st] of placedMap.entries()) {
          if (oRef === excludeRef || oRef === comp.ref) continue;
          const oNets = netsByRef.get(oRef);
          const sharesNonGnd =
            oNets !== undefined && [...myNets].some((n) => !isGroundNet(n) && oNets.has(n));
          const explicitPeer = proximity.some(({ ref, nearRef }) =>
            (ref === comp.ref && nearRef === oRef) || (nearRef === comp.ref && ref === oRef)
          );
          if (!sharesNonGnd && !explicitPeer) continue;
          const ox = (st.rect.minX + st.rect.maxX) / 2;
          const oy = (st.rect.minY + st.rect.maxY) / 2;
          const baseBox = computeLocalFootprintBox(comp, pads, 0, 1);
          const dx = (st.box.width + baseBox.width) / 2 + gap + 2;
          const dy = (st.box.height + baseBox.height) / 2 + gap + 2;
          anchorPoints.push(
            [roundCoord(ox + dx, 2), roundCoord(oy, 2)],
            [roundCoord(ox - dx, 2), roundCoord(oy, 2)],
            [roundCoord(ox, 2), roundCoord(oy + dy, 2)],
            [roundCoord(ox, 2), roundCoord(oy - dy, 2)],
            [roundCoord(ox + dx, 2), roundCoord(oy + dy, 2)],
            [roundCoord(ox + dx, 2), roundCoord(oy - dy, 2)],
            [roundCoord(ox - dx, 2), roundCoord(oy + dy, 2)],
            [roundCoord(ox - dx, 2), roundCoord(oy - dy, 2)]
          );
        }

        const step = Math.max(25, Math.min(45, Math.round(gap)));
        const maxRing = Math.ceil(Math.max(usableW, usableH) / step) + 1;
        for (let ring = 1; ring <= Math.min(maxRing, 24); ring += 1) {
          const d = ring * step;
          for (let k = -ring; k <= ring; k += 1) {
            anchorPoints.push([roundCoord(target.tx + k * step, 2), roundCoord(target.ty + d, 2)]);
            anchorPoints.push([roundCoord(target.tx + k * step, 2), roundCoord(target.ty - d, 2)]);
          }
          for (let k = -ring + 1; k <= ring - 1; k += 1) {
            anchorPoints.push([roundCoord(target.tx + d, 2), roundCoord(target.ty + k * step, 2)]);
            anchorPoints.push([roundCoord(target.tx - d, 2), roundCoord(target.ty + k * step, 2)]);
          }
        }
      }

      let bestState: PlacedState | undefined;
      let bestScore = Number.POSITIVE_INFINITY;

      for (const angle of candidateAngles) {
        const box = computeLocalFootprintBox(comp, pads, angle, 1);
        const halfW = box.width / 2;
        const halfH = box.height / 2;
        const boxCenterOffsetX = (box.minX + box.maxX) / 2;
        const boxCenterOffsetY = (box.minY + box.maxY) / 2;

        // 侧插电源/通信接口（Type-C / PH / XH / JST 等）严格贴近目标板边（16 mil ≈ 0.4 mm），
        // 其余通用板边端子最多缩进 40 mil，不受高 SMD marginMil（如 120 mil）向内推离影响，同时兼顾通孔焊盘出线空间。
        const isFlushSideConn =
          mouth !== undefined ||
          /usb|type[-_ ]?c|\bph[-_ ]?\d|\bxh[-_ ]?\d|jst|wafer/i.test(
            [comp.device, comp.symbol, comp.footprint, comp.value].join(" ")
          );
        const connEdgeMargin = 16;
        const left = isFlushSideConn && role === "input_conn" ? boardMinX + connEdgeMargin : usableMinX;
        const right = isFlushSideConn && role === "output_conn" ? boardMaxX - connEdgeMargin : usableMaxX;
        const edgeBand = isFlushSideConn ? 12 : Math.min(40, usableW * 0.08);
        const minCx =
          role === "output_conn"
            ? Math.max(left + halfW, right - halfW - edgeBand)
            : left + halfW;
        const maxCx =
          role === "input_conn"
            ? Math.min(right - halfW, left + halfW + edgeBand)
            : right - halfW;
        const minCy = usableMinY + halfH;
        const maxCy = usableMaxY - halfH;
        if (minCx > maxCx + 0.05 || minCy > maxCy + 0.05) continue;

        const seenPt = new Set<string>();
        let validFound = 0;
        for (const [rawCx, rawCy] of anchorPoints) {
          const cx = roundCoord(Math.max(minCx, Math.min(maxCx, rawCx)), 2);
          const cy = roundCoord(Math.max(minCy, Math.min(maxCy, rawCy)), 2);
          const ptKey = `${Math.round(cx)}:${Math.round(cy)}`;
          if (seenPt.has(ptKey)) continue;
          seenPt.add(ptKey);

          const xMil = roundCoord(cx - boxCenterOffsetX, 2);
          const yMil = roundCoord(cy - boxCenterOffsetY, 2);
          const rect = rectFor(xMil, yMil, box);
          if (!rectInsideUsable(rect, left, usableMinY, right, usableMaxY)) continue;

          let collides = false;
          for (const oe of otherEntries) {
            if (rectsOverlapWithGap(rect, oe.rect, computePairGap(oe))) {
              collides = true;
              break;
            }
          }
          if (collides || violatesCorridors(rect, angle)) continue;

          const candPads = computePlacedPads(comp, pads, padNetMap, xMil, yMil, angle, 1);
          const sc = scoreCandidate(comp, candPads, rect, { xMil, yMil }, angle, target, excludeRef);
          validFound += 1;
          if (sc < bestScore) {
            bestScore = sc;
            bestState = {
              comp,
              xMil,
              yMil,
              angle,
              layer: "top",
              locked: false,
              box,
              rect,
              pads: candPads
            };
          }
          // 已在局部找到足够多高质量合法点后，剪枝外圈搜索，保持毫秒级响应
          if (validFound >= 36 && seenPt.size >= 80) {
            break;
          }
        }
      }

      // 板边连接器首选板边放不下时，依次尝试其余板边并保持插口朝板外，绝不塞入板内被其他器件遮挡。
      if (!bestState && isEdgeConn) {
        const altEdges: readonly ("bottom" | "top" | "right" | "left")[] =
          role === "input_conn" ? ["bottom", "top", "right"] : ["bottom", "top", "left"];
        const headingOf = { left: 180, right: 0, bottom: 270, top: 90 } as const;
        for (const edge of altEdges) {
          const edgeAngles =
            mouth !== undefined
              ? [normalizeAngleDeg(headingOf[edge] - mouth)]
              : candidateAngles;
          for (const angle of edgeAngles) {
            const box = computeLocalFootprintBox(comp, pads, angle, 1);
            const halfW = box.width / 2;
            const halfH = box.height / 2;
            const offX = (box.minX + box.maxX) / 2;
            const offY = (box.minY + box.maxY) / 2;
            const altFlushSide =
              mouth !== undefined ||
              /usb|type[-_ ]?c|\bph[-_ ]?\d|\bxh[-_ ]?\d|jst|wafer/i.test(
                [comp.device, comp.symbol, comp.footprint, comp.value].join(" ")
              );
            const eLeft = altFlushSide && edge === "left" ? boardMinX + 16 : usableMinX;
            const eRight = altFlushSide && edge === "right" ? boardMaxX - 16 : usableMaxX;
            const eBottom = altFlushSide && edge === "bottom" ? boardMinY + 16 : usableMinY;
            const eTop = altFlushSide && edge === "top" ? boardMaxY - 16 : usableMaxY;
            const horizontalEdge = edge === "bottom" || edge === "top";
            const start = horizontalEdge ? eLeft + halfW : eBottom + halfH;
            const end = horizontalEdge ? eRight - halfW : eTop - halfH;
            if (start > end + 0.05) continue;
            const fixedCoord =
              edge === "left"
                ? eLeft + halfW
                : edge === "right"
                  ? eRight - halfW
                  : edge === "bottom"
                    ? eBottom + halfH
                    : eTop - halfH;
            const samples: number[] = [];
            for (let pos = start; pos <= end + 0.05; pos += 20) samples.push(roundCoord(Math.min(end, pos), 2));
            if (samples[samples.length - 1] !== roundCoord(end, 2)) samples.push(roundCoord(end, 2));
            for (const pos of samples) {
              const cx = horizontalEdge ? pos : fixedCoord;
              const cy = horizontalEdge ? fixedCoord : pos;
              const xMil = roundCoord(cx - offX, 2);
              const yMil = roundCoord(cy - offY, 2);
              const rect = rectFor(xMil, yMil, box);
              if (!rectInsideUsable(rect, eLeft, eBottom, eRight, eTop)) continue;
              if (otherEntries.some((oe) => rectsOverlapWithGap(rect, oe.rect, computePairGap(oe)))) continue;
              if (violatesCorridors(rect, angle)) continue;
              const candPads = computePlacedPads(comp, pads, padNetMap, xMil, yMil, angle, 1);
              const sc = scoreCandidate(comp, candPads, rect, { xMil, yMil }, angle, target, excludeRef);
              if (sc < bestScore) {
                bestScore = sc;
                bestState = {
                  comp,
                  xMil,
                  yMil,
                  angle,
                  layer: "top",
                  locked: false,
                  box,
                  rect,
                  pads: candPads
                };
              }
            }
          }
          if (bestState) break;
        }
      }

      // 极端密集板框兜底：仅对非板边普通器件全板扫描找任意合法空位
      if (!bestState && !isEdgeConn) {
        const fineStep = Math.max(12, Math.floor(gap / 2));
        for (const angle of candidateAngles) {
          const box = computeLocalFootprintBox(comp, pads, angle, 1);
          for (let y = usableMinY - box.minY; y <= usableMaxY - box.maxY + 0.05; y += fineStep) {
            for (let x = usableMinX - box.minX; x <= usableMaxX - box.maxX + 0.05; x += fineStep) {
              const rx = roundCoord(x, 2);
              const ry = roundCoord(y, 2);
              const rect = rectFor(rx, ry, box);
              if (!rectInsideUsable(rect, usableMinX, usableMinY, usableMaxX, usableMaxY)) continue;
              if (otherEntries.some((oe) => rectsOverlapWithGap(rect, oe.rect, computePairGap(oe)))) continue;
              if (violatesCorridors(rect, angle)) continue;
              const candPads = computePlacedPads(comp, pads, padNetMap, rx, ry, angle, 1);
              const sc = scoreCandidate(comp, candPads, rect, { xMil: rx, yMil: ry }, angle, target, excludeRef);
              if (sc < bestScore) {
                bestScore = sc;
                bestState = {
                  comp,
                  xMil: rx,
                  yMil: ry,
                  angle,
                  layer: "top",
                  locked: false,
                  box,
                  rect,
                  pads: candPads
                };
              }
            }
          }
          if (bestState) break;
        }
      }

      return bestState;
    };

    // 动态贪心顺序：先固定锚点（主控 IC、输入/输出端子），再每轮挑选与已摆器件连接权重最高的器件
    const remaining = [...unplacedAll];
    let allFit = true;

    while (remaining.length > 0) {
      remaining.sort((a, b) => {
        const ra = roleByRef.get(a.ref) ?? "other";
        const rb = roleByRef.get(b.ref) ?? "other";
        const aIsAnchor = ra === "main_ic" || ra === "input_conn" || ra === "output_conn";
        const bIsAnchor = rb === "main_ic" || rb === "input_conn" || rb === "output_conn";
        if (aIsAnchor !== bIsAnchor) return aIsAnchor ? -1 : 1;
        if (aIsAnchor && bIsAnchor) {
          const oa = anchorRoleOrder(ra);
          const ob = anchorRoleOrder(rb);
          if (oa !== ob) return oa - ob;
        }
        // 主功能发光器件紧随主控/连接器优先占位，确保对称环形/视觉中心不被零散阻容抢占
        if (emitters.has(a.ref) !== emitters.has(b.ref)) return emitters.has(a.ref) ? -1 : 1;
        const aTight = bypass.has(a.ref) || proximityConstrainedRefs.has(a.ref);
        const bTight = bypass.has(b.ref) || proximityConstrainedRefs.has(b.ref);
        if (aTight !== bTight) return aTight ? -1 : 1;
        if (dedicatedAnchorPassive.has(a.ref) !== dedicatedAnchorPassive.has(b.ref)) {
          return dedicatedAnchorPassive.has(a.ref) ? -1 : 1;
        }
        const affA = affinityToPlaced(a.ref, placedMap);
        const affB = affinityToPlaced(b.ref, placedMap);
        if (Math.abs(affB - affA) > 0.1) return affB - affA;
        const oa = anchorRoleOrder(ra);
        const ob = anchorRoleOrder(rb);
        if (oa !== ob) return oa - ob;
        return a.ref.localeCompare(b.ref, "en", { numeric: true });
      });

      const nextComp = remaining.shift()!;
      const placed = findBestPlacement(nextComp);
      if (!placed) {
        allFit = false;
        break;
      }
      placedMap.set(nextComp.ref, placed);
    }

    if (!allFit) {
      continue;
    }

    // 局部精调轮：在全板器件均就位后，重新评估非板边器件是否能进一步缩短与全部邻居的加权焊盘距离
    // （输入/输出接口始终锚定在左/右板边，绝不被内部引力拉离板边）
    for (const comp of unplacedAll) {
      const current = placedMap.get(comp.ref);
      if (!current || current.locked) continue;
      const role = roleByRef.get(comp.ref) ?? "other";
      if (role === "input_conn" || role === "output_conn") continue;
      const target = computeIdealTarget(comp, comp.ref);
      const currScore = scoreCandidate(comp, current.pads, current.rect, current, current.angle, target, comp.ref);
      const refined = findBestPlacement(comp, comp.ref);
      if (refined) {
        const refScore = scoreCandidate(comp, refined.pads, refined.rect, refined, refined.angle, target, comp.ref);
        if (refScore + 1 < currScore) {
          placedMap.set(comp.ref, refined);
        }
      }
    }

    // 成对交换 + 4 角度协同精调：解决贪心顺序下早期阻容占掉关键近邻黄金槽位导致的跨板长线问题
    const corridors = [...placedMap.values()].flatMap((st) => {
      const mouth = connectorMouth(st.comp);
      if (st.layer !== "top" || mouth === undefined) return [];
      const corridor = connectorMouthCorridor(mouth, st.angle, st.rect,
        { minX: boardMinX, minY: boardMinY, maxX: boardMaxX, maxY: boardMaxY });
      return corridor ? [corridor] : [];
    });
    const swappable = unplacedAll.filter((c) => {
      const st = placedMap.get(c.ref);
      if (!st || st.locked || connectorMouth(c) !== undefined) return false;
      const r = roleByRef.get(c.ref) ?? "other";
      return r !== "input_conn" && r !== "output_conn" && r !== "main_ic" && !lightStage.has(c.ref);
    });
    const pairScore = (refA: string, refB: string): number => {
      const ca = compByRef.get(refA)!;
      const cb = compByRef.get(refB)!;
      const sa = placedMap.get(refA)!;
      const sb = placedMap.get(refB)!;
      return (
        scoreCandidate(ca, sa.pads, sa.rect, sa, sa.angle, computeIdealTarget(ca, refA), refA) +
        scoreCandidate(cb, sb.pads, sb.rect, sb, sb.angle, computeIdealTarget(cb, refB), refB)
      );
    };
    const buildStateAt = (comp: DesignComponentSpec, xMil: number, yMil: number, angle: number): PlacedState => {
      const pads = padsByRef.get(comp.ref) ?? [];
      const box = computeLocalFootprintBox(comp, pads, angle, 1);
      const rect = rectFor(xMil, yMil, box);
      const candPads = computePlacedPads(comp, pads, padNetMap, xMil, yMil, angle, 1);
      return { comp, xMil, yMil, angle, layer: "top", locked: false, box, rect, pads: candPads };
    };
    for (let i = 0; i < swappable.length; i += 1) {
      const ca = swappable[i]!;
      for (let j = i + 1; j < swappable.length; j += 1) {
        const cb = swappable[j]!;
        const sa = placedMap.get(ca.ref)!;
        const sb = placedMap.get(cb.ref)!;
        const before = pairScore(ca.ref, cb.ref);
        const others: PlacedRect[] = [];
        for (const [k, v] of placedMap.entries()) {
          if (k !== ca.ref && k !== cb.ref && v.layer === "top") others.push(v.rect);
        }
        const pickBestAt = (comp: DesignComponentSpec, xMil: number, yMil: number): PlacedState | undefined => {
          let best: PlacedState | undefined;
          let bestSc = Number.POSITIVE_INFINITY;
          const target = computeIdealTarget(comp, comp.ref);
          for (const ang of [0, 90, 180, 270]) {
            const st = buildStateAt(comp, xMil, yMil, ang);
            if (!rectInsideUsable(st.rect, usableMinX, usableMinY, usableMaxX, usableMaxY)) continue;
            if (others.some((or) => rectsOverlapWithGap(st.rect, or, gap))) continue;
            if (corridors.some((c) => rectsOverlapWithGap(st.rect, c, 0))) continue;
            const sc = scoreCandidate(comp, st.pads, st.rect, st, ang, target, comp.ref);
            if (sc < bestSc) {
              bestSc = sc;
              best = st;
            }
          }
          return best;
        };
        const nextA = pickBestAt(ca, sb.xMil, sb.yMil);
        const nextB = pickBestAt(cb, sa.xMil, sa.yMil);
        if (!nextA || !nextB || rectsOverlapWithGap(nextA.rect, nextB.rect, gap)) continue;
        placedMap.set(ca.ref, nextA);
        placedMap.set(cb.ref, nextB);
        const after = pairScore(ca.ref, cb.ref);
        if (after + 15 >= before) {
          placedMap.set(ca.ref, sa);
          placedMap.set(cb.ref, sb);
        }
      }
    }

    const deficit = proximity.reduce((sum, { ref, nearRef, maxDistanceMil, pin, nearPin }) => {
      const a = placedMap.get(ref);
      const b = placedMap.get(nearRef);
      if (!a || !b) return Number.POSITIVE_INFINITY;
      const pointA = pin ? a.pads.find((pad) => pad.padNumber === pin) : { x: a.xMil, y: a.yMil };
      const pointB = nearPin ? b.pads.find((pad) => pad.padNumber === nearPin) : { x: b.xMil, y: b.yMil };
      return pointA && pointB ? sum + Math.max(0, Math.hypot(pointA.x - pointB.x, pointA.y - pointB.y) - maxDistanceMil)
        : Number.POSITIVE_INFINITY;
    }, 0);
    if (bestPlacements && deficit > bestProximityDeficit) continue;
    if (trialRoute && deficit === 0) {
      const route = evaluate(placedMap);
      trialCount++;
      const missing = route.unroutedNets.length;
      const vias = route.vias.length;
      const length = roundCoord(route.tracks.reduce((sum, t) =>
        sum + Math.hypot(t.endX - t.startX, t.endY - t.startY), 0), 2);
      const errors = route.drcErrors.length;
      const selected = !bestRoute || errors < bestRoute.errors || (errors === bestRoute.errors &&
        (missing < bestRoute.missing || (missing === bestRoute.missing &&
          (vias < bestRoute.vias || (vias === bestRoute.vias && length < bestRoute.length)))));
      if (selected && trials) {
        const old = trials.findIndex((item) => item.selected);
        if (old >= 0) trials[old] = { ...trials[old]!, selected: false };
      }
      trials?.push({ marginMil: margin, gapMil: gap, angleOffset, drcErrors: route.drcErrors, unroutedNets: route.unroutedNets, vias, lengthMil: length, selected });
      if (!selected) {
        if (trialCount >= 3) break;
        continue;
      }
      bestRoute = { errors, missing, vias, length };
    } else if (bestPlacements && deficit === bestProximityDeficit) continue;
    bestProximityDeficit = deficit;
    bestPlacements = [
      ...fixedPlaces,
      ...unplacedAll.map((c) => {
        const st = placedMap.get(c.ref)!;
        return {
          ref: c.ref,
          xMil: st.xMil,
          yMil: st.yMil,
          ...(st.angle !== 0 ? { angle: st.angle } : {}),
          layer: st.layer
        };
      })
    ];
    if (deficit === 0 && (!trialRoute || trialCount >= 3 || (bestRoute?.missing === 0 && bestRoute.errors === 0 && bestRoute.vias === 0))) break;
  }

  if (!bestPlacements) {
    return spec;
  }

  return {
    ...spec,
    ...(effectiveWidthMm !== spec.board.widthMm || effectiveHeightMm !== spec.board.heightMm
      ? {
          board: {
            ...spec.board,
            widthMm: effectiveWidthMm,
            heightMm: effectiveHeightMm
          }
        }
      : {}),
    pcb: {
      ...spec.pcb,
      place: bestPlacements
    }
  };
}
