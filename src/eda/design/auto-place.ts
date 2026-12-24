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
import { boardCornerRadiusMil, boardEdgeGap, isGroundNet, plannedGroundNet, routeSegmentToAabbDist } from "../shared/pcb-geometry.ts";
import { collectSemanticPowerNets } from "../shared/net-semantics.ts";
import { runLocalDrcGate } from "../verify/local-drc.ts";
import { prepareRouteTracks, projectCopper } from "./route-readback.ts";
import { autoRoutePcbGeometry, pruneSignalBranches, VIA_DIAMETER_MIL, type AutoRoutePcbOptions } from "./auto-route.ts";
import { aabbGap, asPcbMil, footprintPadToPcb, mmToMil, normalizeAngleDeg, padBounds, pcbPoint, rotateCcw2D, roundCoord } from "../eprj3/units.ts";
import { resolveFootprintPads } from "./presets.ts";
import { connectorProfile, edgeNormal, edgeSpacing } from "./edge-access.ts";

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
  /** 本轮联合放置的内部刚体，避免精调拆散。 */
  readonly rigid?: boolean;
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

export function connectorMouth(part: Parameters<typeof connectorProfile>[0]) {
  return connectorProfile(part)?.outwardAngle;
}

/** 计算已知侧插口连接器从插口面延伸至对应板边的插拔通道矩形。 */
export function connectorMouthCorridor(
  mouth: number,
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

/** 由局部焊盘相对封装中心的位置推导朝外的封装边法线。 */
function padOutwardNormal(pads: readonly DesignPadSpec[], number: string, angle: number) {
  const pad = pads.find((p) => p.number === number);
  if (!pad || !pads.length) return undefined;
  const cx = (Math.min(...pads.map((p) => p.x)) + Math.max(...pads.map((p) => p.x))) / 2;
  const cy = (Math.min(...pads.map((p) => p.y)) + Math.max(...pads.map((p) => p.y))) / 2;
  const dx = pad.x - cx, dy = pad.y - cy;
  if (Math.hypot(dx, dy) < 0.01) return undefined;
  const spanX = Math.max(...pads.map((p) => p.x)) - Math.min(...pads.map((p) => p.x));
  const spanY = Math.max(...pads.map((p) => p.y)) - Math.min(...pads.map((p) => p.y));
  const horizontal = Math.abs(dx) / Math.max(1, spanX) >= Math.abs(dy) / Math.max(1, spanY);
  return rotateCcw2D(horizontal ? Math.sign(dx) : 0, horizontal ? 0 : Math.sign(dy), angle);
}

function directionAngle(x: number, y: number): number {
  return normalizeAngleDeg(Math.atan2(y, x) * 180 / Math.PI);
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

function trialRouteOnBoard(board: Eprj3PcbGeometry, projectName: string, rules: AutoRoutePcbOptions) {
  const plannedPlaneNet = rules.gndPlanePourPlanned ? plannedGroundNet(board) : undefined;
  const route = autoRoutePcbGeometry(board, rules);
  const tracks = pruneSignalBranches(board, prepareRouteTracks(board, route.tracks, route.vias), route.vias);
  const projected = projectCopper(board, [
    ...route.vias.map((via) => ({ op: "add_via" as const, ...via })),
    ...tracks.map((track) => ({ op: "add_track" as const, ...track }))
  ]);
  const findings = runLocalDrcGate({
    projectName, projectDir: "", sheets: [], pcbs: [projected]
  }, { checkRouted: true, minClearanceMil: rules.clearanceMil });
  const unrouted = new Set(route.unroutedNets);
  const drcErrors: string[] = [];
  for (const finding of findings) {
    if (finding.severity !== "error") continue;
    if (plannedPlaneNet && finding.code === "D011" && finding.objects?.[0] === plannedPlaneNet) continue;
    if (finding.code === "D011" && finding.objects?.[0]) unrouted.add(finding.objects[0]);
    else drcErrors.push(`${finding.code} ${finding.message}`);
  }
  return { ...route, tracks, plannedPlaneNet, unroutedNets: [...unrouted], drcErrors };
}

/** 仅在实际回读的空板上为拥堵焊盘让出通道。保持机械件不动，每个候选独立试布。 */
export function findPlacementRepair(
  pcb: Eprj3PcbGeometry, spec: DesignSpec, movable: readonly string[], failed: readonly string[],
  rules: AutoRoutePcbOptions, signal?: AbortSignal
) {
  const cfg = spec.pcb?.autoPlace;
  const outline = pcb.outline;
  if (typeof cfg !== "object" || !cfg.trialRoute || !movable.length || !outline || pcb.hasBottomLayerComponents ||
      pcb.hasPours || pcb.tracks.length || pcb.vias.length || (spec.board.layers ?? 2) !== 2) return;
  // 仅接受矩形及工程生成器写入的四段圆角，异形板不能用包围盒代替实际边界。
  const { minX, minY, maxX, maxY } = outline.bbox;
  const r = outline.cornerRadiusMil ?? 0;
  if (outline.polygon.length === 4) {
    if (outline.polygon.some(({ x, y }) => ![minX, maxX].includes(x) || ![minY, maxY].includes(y))) return;
  } else {
    const expected = [[minX + r, minY], [maxX - r, minY], [maxX, minY + r], [maxX, maxY - r],
      [maxX - r, maxY], [minX + r, maxY], [minX, maxY - r], [minX, minY + r], [minX + r, minY]] as const;
    if (r <= 0 || outline.polygon.length !== expected.length || expected.some(([x, y], i) =>
      Math.hypot(outline.polygon[i]!.x - x, outline.polygon[i]!.y - y) > 0.001)) return;
  }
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
  const corridors = pcb.components.flatMap((part) => {
    const mouth = spec.pcb?.edgeAccess?.find((a) => a.ref === part.designator)?.outwardAngle ??
      connectorMouth(specs.get(part.designator)!);
    if (mouth === undefined) return [];
    const corridor = connectorMouthCorridor(mouth, part.angle, boxes.get(part.designator)!, outline.bbox);
    return corridor ? [corridor] : [];
  });
  const movableRefs = new Set(movable);
  const anchored = new Set(pcb.components.filter((c) => c.locked || !movableRefs.has(c.designator) || restricted.has(c.designator) ||
    placements.get(c.designator)?.locked || c.angle % 90 !== 0 || isPanelSwitch(specs.get(c.designator)!) || isConnectorComponent(specs.get(c.designator)!) ||
    pcb.slots?.some((s) => s.id.startsWith(c.recordId + ":"))));
  // 相邻异网器件也可能堵住出线。只考虑距离失败焊盘不足一个过孔和两侧净距的邻件。
  const escape = (rules.viaDiameterMil ?? VIA_DIAMETER_MIL) + 2 * Math.max(6.5, rules.clearanceMil ?? 0);
  const candidates = pcb.components.filter((c) => !anchored.has(c) && connectorMouth(specs.get(c.designator)!) === undefined);
  const pairs = involved.filter((c) => anchored.has(c)).flatMap((anchor) => {
    const failedPads = anchor.pads.filter((p) => p.netName && failed.includes(p.netName));
    const padBoxes = failedPads.map((p) => padBounds(p.pcbAt, p.width, p.height, anchor.angle + (p.padAngleDeg ?? 0)));
    const a = boxes.get(anchor.designator)!;
    return candidates.flatMap((part) => {
      const b = boxes.get(part.designator)!;
      const shared = failedPads.some((p) => part.pads.some((q) => q.netName === p.netName));
      if (!shared && (aabbGap(a, b) > escape || !part.pads.some((q) => {
        const neighbor = padBounds(q.pcbAt, q.width, q.height, part.angle + (q.padAngleDeg ?? 0));
        return padBoxes.some((pad) => aabbGap(pad, neighbor) <= escape);
      }))) return [];
      const dx = Math.max(a.minX - b.maxX, b.minX - a.maxX, 0);
      const dy = Math.max(a.minY - b.maxY, b.minY - a.maxY, 0);
      return [{ part, box: b, distance: Math.hypot(dx, dy), horizontal: dx >= dy,
        direction: dx >= dy ? Math.sign(part.origin.x - anchor.origin.x) : Math.sign(part.origin.y - anchor.origin.y) }];
    });
  }).sort((a, b) => a.distance - b.distance);
  const margin = Math.max(14, cfg.marginMil ?? 14), gap = Math.max(10, cfg.clearanceMil ?? 10);
  const edge = outline.bbox;
  const tried = new Set<string>();
  // 以一至两个过孔外径为让位目标，向上对齐到 5 mil 网格。
  const pitch = Math.ceil((rules.viaDiameterMil ?? VIA_DIAMETER_MIL) / 5) * 5;
  for (const step of [pitch, 2 * pitch]) for (const { part, box, horizontal, direction } of pairs) {
    if (!direction) continue;
    const dx = horizontal ? step * direction : 0, dy = horizontal ? 0 : step * direction;
    const shifted = { minX: box.minX + dx, minY: box.minY + dy, maxX: box.maxX + dx, maxY: box.maxY + dy };
    if (boardEdgeGap(shifted, edge, outline.cornerRadiusMil) < 12 || !rectInsideUsable(shifted, edge.minX + margin, edge.minY + margin, edge.maxX - margin, edge.maxY - margin) ||
        pcb.components.some((c) => c !== part && rectsOverlapWithGap(shifted, boxes.get(c.designator)!, gap)) ||
        corridors.some((corridor) => rectsOverlapWithGap(shifted, corridor, 0)) ||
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
    const route = trialRouteOnBoard(candidate, spec.projectName, rules);
    if (route.ok && !route.drcErrors.length && !route.unroutedNets.length) {
      return { op: "move_component" as const, ref: part.designator, xMil: origin.x, yMil: origin.y };
    }
  }
}

function isPanelSwitch(comp: DesignComponentSpec): boolean {
  return /^(SW|KEY|BTN)\d/i.test(comp.ref) || /按键|拨动开关|push.?button|tact.?switch/i.test(comp.value);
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
  const isConn = isPanelSwitch(comp) || isConnectorComponent(comp) ||
    (refUpper.startsWith("P") && (hasInput || hasOutput || hasBattery));
  if (isConn) {
    // 连接器一律锚定板边、插口朝板外：纯输出接口靠右，其余按机械功能分边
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
      const diameter = (spec.board.cornerRadiusMm ?? 0) * 2;
      effectiveWidthMm = Math.min(spec.board.widthMm, Math.max(diameter, rec.widthMm));
      effectiveHeightMm = Math.min(spec.board.heightMm, Math.max(diameter, rec.heightMm));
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
  const radius = Math.min(boardCornerRadiusMil(spec), boardW / 2, boardH / 2);
  const boardBounds = { minX: boardMinX, maxX: boardMaxX, minY: boardMinY, maxY: boardMaxY };
  const clearsCorners = (rect: BoundingBox2D) => !radius || boardEdgeGap(rect, boardBounds, radius) >= 12;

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
  const accesses = new Map(spec.pcb.edgeAccess?.map((entry) => [entry.ref, entry]));
  const mouths = new Map<string, number>();
  for (const c of spec.components) {
    padsByRef.set(c.ref, resolveFootprintPads(c.footprint, c.customPads));
    const role = classifyComponentRole(c, netsByRef);
    const mouth = accesses.get(c.ref)?.outwardAngle ?? connectorMouth(c);
    roleByRef.set(c.ref, mouth !== undefined && role !== "output_conn" ? "input_conn" : role);
    if (mouth !== undefined) mouths.set(c.ref, mouth);
  }

  const multiEdge = [...roleByRef.values()].filter((role) => role === "input_conn" || role === "output_conn").length > 1;
  const preferredEdge = (comp: DesignComponentSpec) => {
    const explicit = accesses.get(comp.ref);
    if (explicit) return explicit.edge;
    if (isPanelSwitch(comp)) return "top";
    if (!multiEdge) return undefined;
    const name = [comp.value, comp.device, comp.footprint, comp.symbol].join(" ");
    if (/usb|type[-_ ]?c/i.test(name)) return "left";
    if (/电池|电源端子|lipo|battery|\bbat[t+_-]?\b|power.?terminal/i.test(name) ||
        [...(netsByRef.get(comp.ref) ?? [])].some((net) => BATTERY_NET_RE.test(net) || /^BAT[+-]$/i.test(net))) return "bottom";
    return undefined;
  };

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
  const semanticPowerNets = collectSemanticPowerNets(spec);
  const filterNodes = new Map<string, { readonly ref: string; readonly pin: string }>();
  // 仅独占信号网连接两个双脚器件时组成串联对，避免把公共电源当作模块内部网。
  const macroPairs = new Map<string, { readonly peer: string; readonly pin: string; readonly peerPin: string }>();
  for (const [net, endpoints] of Object.entries(spec.nets)) {
    if ((endpoints.length < 2 || endpoints.length > 4) || isGroundNet(net)) continue;
    const pins = endpoints.map((ep) => {
      const dot = ep.indexOf(".");
      return { ref: ep.slice(0, dot), pin: ep.slice(dot + 1) };
    });
    const icPins = pins.filter((p) => roleByRef.get(p.ref) === "main_ic");
    const isFilter = endpoints.length >= 3 && icPins.length === endpoints.length - 2 &&
      new Set(icPins.map((p) => p.ref)).size === 1 &&
      pins.filter((p) => /^R(?:\d|_)/i.test(p.ref)).length === 1 &&
      pins.filter((p) => /^C(?:\d|_)/i.test(p.ref)).length === 1;
    // 局部电源滤波只接受串联电阻、回流电容和唯一 IC 电源脚构成的三端网。
    const localSupplyFilter = isFilter && endpoints.length === 3 && icPins.some((p) =>
      /^(?:VCC|VDD|VIN|AVDD|DVDD|AVCC|DVCC|PVDD)$/i.test(
        compByRef.get(p.ref)?.customPins?.find((pin) => pin.number === p.pin)?.name ?? "")) &&
      pins.filter((p) => /^R(?:\d|_)/i.test(p.ref)).every((p) =>
        [...(netsByRef.get(p.ref) ?? [])].some((n) => n !== net && semanticPowerNets.has(n))) &&
      pins.filter((p) => /^C(?:\d|_)/i.test(p.ref)).every((p) =>
        [...(netsByRef.get(p.ref) ?? [])].some((n) => n !== net && (isGroundNet(n) || /^(?:B-|BAT-)$/i.test(n))));
    if (semanticPowerNets.has(net) && !localSupplyFilter) continue;
    if (endpoints.length > 2 && !isFilter) continue;
    const [a, b] = isFilter ? pins.filter((p) => roleByRef.get(p.ref) !== "main_ic") : pins;
    if (!a || !b || a.ref === b.ref || !/^(?:R|C|LED|D)(?:\d|_)/i.test(a.ref) ||
        !/^(?:R|C|LED|D)(?:\d|_)/i.test(b.ref) ||
        /^R(?:\d|_)/i.test(a.ref) === /^R(?:\d|_)/i.test(b.ref) ||
        padsByRef.get(a.ref)?.length !== 2 || padsByRef.get(b.ref)?.length !== 2) continue;
    // 同一器件至多加入一个模块。
    if (macroPairs.has(a.ref) || macroPairs.has(b.ref)) continue;
    macroPairs.set(a.ref, { peer: b.ref, pin: a.pin, peerPin: b.pin });
    macroPairs.set(b.ref, { peer: a.ref, pin: b.pin, peerPin: a.pin });
    if (isFilter && icPins[0]) {
      const ic = compByRef.get(icPins[0].ref);
      const preferred = icPins.find((p) => /^(?:CONT|THRES|COMP|VREF|FB|BYP|CAP)$/i.test(
        ic?.customPins?.find((pin) => pin.number === p.pin)?.name ?? "")) ?? icPins[0];
      filterNodes.set(net, preferred);
    }
  }
  const isChargeStatusNet = (netName: string): boolean => /(?:CHRG|STDBY|CHG_LED|CHARGE|DONE)/i.test(netName);
  const emitterResistorMap = new Map<string, string>();
  const arrayStyle = typeof autoPlaceCfg === "object" ? autoPlaceCfg.emitterArrayStyle : undefined;
  const isLedPart = (part: DesignComponentSpec) => /^(?:D|LED)(?:\d|_)/i.test(part.ref) &&
    /LED|白光|发光/i.test([part.ref, part.footprint, part.symbol, part.value, part.device].join(" "));
  const ledCount = spec.components.filter(isLedPart).length;
  for (const c of spec.components) {
    if (!isLedPart(c)) continue;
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
    const seriesPeer = macroPairs.get(c.ref)?.peer;
    if (seriesPeer && /^R(?:\d|_)/i.test(seriesPeer)) matchedResistor = seriesPeer;
    if (!matchedDriver && !(seriesPeer && (arrayStyle || ledCount >= 6))) continue;
    emitters.add(c.ref);
    emitterList.push(c.ref);
    lightStage.add(c.ref);
    groupOf.set(c.ref, -1);
    if (matchedResistor) {
      lightStage.add(matchedResistor);
      emitterResistorMap.set(matchedResistor, c.ref);
      groupOf.set(matchedResistor, -1);
    }
    if (matchedDriver) {
      lightStage.add(matchedDriver);
      groupOf.set(matchedDriver, -1);
    }
  }
  const emitterRank = new Map(emitterList.map((ref, idx) => [ref, idx] as const));
  const ringArray = arrayStyle === "ring" ? emitterList.length >= 4 : arrayStyle !== "row" && emitterList.length >= 6;
  const proximityConstrainedRefs = new Set<string>();
  for (const pr of proximity) {
    proximityConstrainedRefs.add(pr.ref);
  }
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
  const pinBound = new Map<string, { readonly ref: string; readonly pin: string; readonly ownPin: string }>();
  for (const comp of spec.components) {
    if (!/^[RC](?:\d|_)/i.test(comp.ref) || padsByRef.get(comp.ref)?.length !== 2) continue;
    const compNets = netsByRef.get(comp.ref) ?? new Set<string>();
    if (compNets.size > 2 || (![...compNets].some((net) => filterNodes.has(net)) && [...compNets].filter((net) =>
      !isGroundNet(net) && !semanticPowerNets.has(net) && (refsByNet.get(net)?.size ?? 0) > 1).length > 1)) continue;
    const matches: { ref: string; pin: string; ownPin: string }[] = [];
    const filterMatches: typeof matches = [];
    for (const [net, endpoints] of Object.entries(spec.nets)) {
      const own = endpoints.find((ep) => ep.startsWith(comp.ref + "."));
      if (!own) continue;
      const supply = bypass.get(comp.ref);
      if (supply && net !== supply.net) continue;
      for (const ep of endpoints) {
        const dot = ep.indexOf(".");
        const ref = ep.slice(0, dot), pin = ep.slice(dot + 1);
        const role = roleByRef.get(ref);
        if (ref !== comp.ref && (role === "main_ic" || role === "input_conn" || role === "output_conn") &&
            (supply ? supply.ref === ref && supply.pin === pin :
              endpoints.length === 2 || (filterNodes.get(net)?.ref === ref && filterNodes.get(net)?.pin === pin))) {
          const match = { ref, pin, ownPin: own.slice(comp.ref.length + 1) };
          matches.push(match);
          if (filterNodes.has(net)) filterMatches.push(match);
        }
      }
    }
    if (filterMatches.length === 1) pinBound.set(comp.ref, filterMatches[0]!);
    else if (matches.length === 1) pinBound.set(comp.ref, matches[0]!);
  }
  const fixedPlaces: DesignPcbPlaceSpec[] = [];
  const fixedRefs = new Set<string>();
  for (const p of existingPlaces) {
    if (p.locked === true || hasSubsetOnly || spec.pcb.edgeAccess?.some((entry) => entry.ref === p.ref)) {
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

  const isParallelPassivePair = (refA: string, refB: string): boolean => {
    const typeA = /^([RC])(?:\d|_)/i.exec(refA)?.[1]?.toUpperCase();
    const typeB = /^([RC])(?:\d|_)/i.exec(refB)?.[1]?.toUpperCase();
    if (!typeA || typeA !== typeB) return false;
    const netsA = netsByRef.get(refA);
    const netsB = netsByRef.get(refB);
    if (!netsA || !netsB || netsA.size !== 2 || netsB.size !== 2) return false;
    for (const n of netsA) {
      if (!netsB.has(n)) return false;
    }
    return true;
  };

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
    // 并联同网两脚无源器件（如 C9||C10 同接 {ENV, GND}）强制聚合紧邻，避免被拆至板子两端
    if (isParallelPassivePair(refA, refB)) {
      w = Math.max(w, 1) * 4.5;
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
    const minZoneSpread = Math.min(boardW, boardH) * 0.34;
    const padXMin = boardMinX + boardW * 0.14;
    const padXMax = boardMaxX - boardW * 0.14;
    const padYMin = boardMinY + boardH * 0.16;
    const padYMax = boardMaxY - boardH * 0.16;
    for (let iteration = 0; iteration < 48; iteration++) {
      const forces = new Map(icGroups.map((g) => [g, { x: 0, y: 0 }]));
      for (let i = 0; i < icGroups.length; i++) for (let j = i + 1; j < icGroups.length; j++) {
        const a = icGroups[i]!, b = icGroups[j]!;
        const pa = groupCenters.get(a)!, pb = groupCenters.get(b)!;
        const dx = pb.x - pa.x, dy = pb.y - pa.y, distance = Math.max(1, Math.hypot(dx, dy));
        const desired = Math.max(radii.get(a)! + radii.get(b)!, minZoneSpread);
        const weight = links.get(`${a}/${b}`) ?? 0;
        const force = Math.min(0.65, weight / 4) * Math.max(0, distance - desired)
          - Math.max(0, desired - distance);
        const fa = forces.get(a)!, fb = forces.get(b)!;
        fa.x += force * dx / distance; fa.y += force * dy / distance;
        fb.x -= force * dx / distance; fb.y -= force * dy / distance;
      }
      for (const group of icGroups) {
        const p = groupCenters.get(group)!, seed = seeds.get(group)!, f = forces.get(group)!;
        p.x = Math.max(padXMin, Math.min(padXMax, p.x + 0.16 * (f.x + 0.22 * (seed.x - p.x))));
        p.y = Math.max(padYMin, Math.min(padYMax, p.y + 0.16 * (f.y + 0.22 * (seed.y - p.y))));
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
  const minGap = typeof autoPlaceCfg === "object" ? Math.max(10, autoPlaceCfg.clearanceMil ?? 10) : 10;
  const rotateIc = trialRoute && unplacedAll.some((part) =>
    roleByRef.get(part.ref) === "main_ic" && existingByRef.get(part.ref)?.angle === undefined);
  const attempts = [
    [requestedMargin, requestedClearance, 0],
    [requestedMargin, requestedClearance, 90],
    [48, 36, 0], [34, 26, 0], [22, 18, 0], [16, 14, 0], [14, 10, 0],
    [requestedMargin, requestedClearance, 180],
    // 紧约束下，保留首轮的另一种出线方向，在允许的最小留白下复核。
    ...(proximity.length ? [[minMargin, minGap, 90] as const] : [])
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
      outline: { recordId: "outline", widthMil: boardW, heightMil: boardH, cornerRadiusMil: radius, polygon: [],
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
    const plannedPlaneNet = plannedGroundNet(board);
    return trialRouteOnBoard(board, spec.projectName, {
      gndPlanePourPlanned: !!plannedPlaneNet,
      clearanceMil: rules?.routeClearanceMil,
      netTrackWidthsMil: Object.fromEntries((rules?.trackRules ?? []).flatMap((rule) =>
        rule.nets.map((net) => [net, { minMil: rule.minMil, defaultMil: rule.defaultMil }])))
    });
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

    const fitsGroup = (group: PlacedState[], spacing: number) => group.every(({ rect }, i) =>
      clearsCorners(rect) && rectInsideUsable(rect, usableMinX, usableMinY, usableMaxX, usableMaxY) &&
      !group.slice(0, i).some((s) => rectsOverlapWithGap(rect, s.rect, spacing)) &&
      ![...placedMap.values()].some((s) => {
        if (s.layer !== "top") return false;
        const mouth = mouths.get(s.comp.ref);
        const corridor = mouth === undefined ? undefined : connectorMouthCorridor(mouth, s.angle, s.rect, boardBounds);
        return rectsOverlapWithGap(rect, s.rect, gap) || (corridor && rectsOverlapWithGap(rect, corridor, 0));
      }));

    // 灯阵整体试放。公共端分居两侧，串联焊盘相向，环形空间不足时整组回退到行布局。
    const placeArray = (radial: boolean): PlacedState[] => {
      if (emitterList.length < 2 || emitterList.some((ref) => {
        const pair = macroPairs.get(ref);
        if (!pair || emitterResistorMap.get(pair.peer) !== ref || fixedRefs.has(ref) || fixedRefs.has(pair.peer)) return true;
        return [ref, pair.peer].some((id) => {
          const pads = padsByRef.get(id)!;
          return pads.filter((p) => p.number === macroPairs.get(id)!.pin).length !== 1;
        });
      })) return [];
      const timer = mainIcRefs.find((ref) => {
        const c = compByRef.get(ref)!;
        return /55[56]/.test([c.device, c.symbol, c.value].join(" "));
      }) ?? (mainIcRefs.length === 1 ? mainIcRefs[0] : undefined);
      const center = timer ? placedMap.get(timer) : undefined;
      const span = Math.min(usableW, usableH);
      const cx = center?.xMil ?? (spec.components.length > 2 * emitterList.length + 1 ? usableMaxX - span / 2 : (usableMinX + usableMaxX) / 2);
      const cy = center?.yMil ?? (usableMinY + usableMaxY) / 2;
      const make = (ref: string, x: number, y: number, angle: number): PlacedState => {
        const comp = compByRef.get(ref)!;
        const pads = padsByRef.get(ref)!;
        const xMil = roundCoord(x, 2), yMil = roundCoord(y, 2);
        const box = computeLocalFootprintBox(comp, pads, angle, 1, false);
        return { comp, xMil, yMil, angle, layer: "top", locked: true, box, rect: rectFor(xMil, yMil, box),
          pads: computePlacedPads(comp, pads, padNetMap, xMil, yMil, angle, 1) };
      };
      const reserveDecoupling = (group: PlacedState[]): boolean => {
        if (!timer) return true;
        const chip = group.find((s) => s.comp.ref === timer) ?? placedMap.get(timer);
        if (!chip) return true;
        for (const constraint of proximity) {
          const ref = constraint.nearRef === timer ? constraint.ref : constraint.ref === timer ? constraint.nearRef : "";
          if (!/^C(?:\d|_)/i.test(ref) || placedMap.has(ref) || group.some((s) => s.comp.ref === ref)) continue;
          const cap = compByRef.get(ref);
          const capPads = padsByRef.get(ref) ?? [];
          const supply = bypass.get(ref);
          if (!cap || !supply || supply.ref !== timer) continue;
          const target = chip.pads.find((p) => p.padNumber === supply.pin);
          const own = capPads.find((p) => padNetMap.get(`${ref}.${p.number}`) === supply.net);
          const normal = padOutwardNormal(padsByRef.get(timer) ?? [], supply.pin, chip.angle);
          const dir = own && padOutwardNormal(capPads, own.number, 0);
          if (!target || !own || !normal || !dir) return false;
          const angle = normalizeAngleDeg(directionAngle(-normal.x, -normal.y) - directionAngle(dir.x, dir.y));
          const local = rotateCcw2D(own.x, own.y, angle);
          let best: PlacedState | undefined, bestDistance = Number.POSITIVE_INFINITY;
          for (const d of [24, 40, 56, 72, 88, 104, 120, 144, 168, 200, 240]) {
            for (const side of [0, 40, -40, 80, -80, 120, -120, 160, -160]) {
              const state = { ...make(ref, target.x + normal.x * d - normal.y * side - local.x,
                target.y + normal.y * d + normal.x * side - local.y, angle), locked: false, rigid: true };
              const capPoint = (constraint.ref === ref ? constraint.pin : constraint.nearPin);
              const chipPoint = (constraint.ref === ref ? constraint.nearPin : constraint.pin);
              const cp = capPoint ? state.pads.find((p) => p.padNumber === capPoint) : { x: state.xMil, y: state.yMil };
              const ip = chipPoint ? chip.pads.find((p) => p.padNumber === chipPoint) : { x: chip.xMil, y: chip.yMil };
              if (!cp || !ip || Math.hypot(cp.x - ip.x, cp.y - ip.y) > constraint.maxDistanceMil ||
                  !fitsGroup([state], gap) || group.some((s) => rectsOverlapWithGap(s.rect, state.rect, gap))) continue;
              const distance = Math.hypot(target.x - state.pads.find((p) => p.padNumber === own.number)!.x,
                target.y - state.pads.find((p) => p.padNumber === own.number)!.y);
              if (distance < bestDistance) { best = state; bestDistance = distance; }
            }
          }
          if (!best) return false;
          group.push(best);
        }
        return true;
      };
      const withPreferredDecoupling = (group: PlacedState[]): PlacedState[] => {
        const candidate = [...group];
        return reserveDecoupling(candidate) ? candidate : group;
      };
      const spokes = emitterList.map((ref, i) => {
        const pair = macroPairs.get(ref)!;
        const degrees = radial ? (i + (emitterList.length === 4 ? 0 : 0.5)) * 360 / emitterList.length : 90;
        const rad = degrees * Math.PI / 180;
        const angleFor = (id: string, pin: string, heading: number) => {
          const pads = padsByRef.get(id)!;
          const a = pads.find((p) => p.number === pin)!;
          const b = pads.find((p) => p.number !== pin)!;
          return normalizeAngleDeg(heading - directionAngle(a.x - b.x, a.y - b.y));
        };
        return { ref, peer: pair.peer, dx: Math.cos(rad), dy: Math.sin(rad),
          ledAngle: angleFor(ref, pair.pin, degrees + 180), resistorAngle: angleFor(pair.peer, pair.peerPin, degrees) };
      });
      const spacing = Math.max(minGap, 24);
      // 所有支路共用同一中心距，按最不利角度的实际封装包围盒求解。
      let pitch = 0, columnWidth = 0;
      for (const { ref, peer, dx, dy, ledAngle, resistorAngle } of spokes) {
        const a = make(ref, 0, 0, ledAngle).box, b = make(peer, 0, 0, resistorAngle).box;
        columnWidth = Math.max(columnWidth, a.width, b.width);
        const sx = (dx > 0 ? b.maxX - a.minX : a.maxX - b.minX) + spacing;
        const sy = (dy > 0 ? b.maxY - a.minY : a.maxY - b.minY) + spacing;
        pitch = Math.max(pitch, Math.min(sx / Math.abs(dx), sy / Math.abs(dy)));
      }
      pitch = Math.ceil(pitch + 0.05);
      if (!radial) {
        const step = Math.max(150, Math.ceil(columnWidth + gap));
        const start = usableMaxX - columnWidth / 2 - step * (spokes.length - 1);
        for (const fraction of [0.44, 0.7, 0.25]) {
          const y = usableMinY + usableH * fraction;
          const group = spokes.flatMap(({ ref, peer, ledAngle, resistorAngle }, i) =>
            [make(ref, start + step * i, y, ledAngle), make(peer, start + step * i, y - pitch, resistorAngle)]);
          if (fitsGroup(group, spacing)) return withPreferredDecoupling(group);
        }
        return [];
      }
      for (let outer = span * 0.47; outer > pitch + 60; outer -= 20) {
        const group: PlacedState[] = [];
        if (timer && !center) group.push(make(timer, cx, cy, existingByRef.get(timer)?.angle ?? angleOffset));
        for (const { ref, peer, dx, dy, ledAngle, resistorAngle } of spokes) {
          group.push(make(ref, cx + outer * dx, cy + outer * dy, ledAngle),
            make(peer, cx + (outer - pitch) * dx, cy + (outer - pitch) * dy, resistorAngle));
        }
        if (fitsGroup(group, spacing)) return withPreferredDecoupling(group);
      }
      return [];
    };
    const ring = ringArray ? placeArray(true) : [];
    for (const state of ring.length ? ring : placeArray(false)) placedMap.set(state.comp.ref, state);
    // 留出相邻公共焊盘间的直连通道，防止后放的小器件截断母线。
    const busEdges = [true, false].flatMap((outer) => {
      const points = ring.filter((s) => outer ? emitters.has(s.comp.ref) : emitterResistorMap.has(s.comp.ref))
        .map((s) => s.pads.find((p) => p.padNumber !== macroPairs.get(s.comp.ref)!.pin)!);
      if (!points.length || !points[0]!.net || points.some((p) => p.net !== points[0]!.net)) return [];
      const cfg = typeof autoPlaceCfg === "object" ? autoPlaceCfg : undefined;
      const rule = cfg?.trackRules?.find((rule) => rule.nets.includes(points[0]!.net));
      const margin = (rule?.defaultMil ?? 10) / 2 + (cfg?.routeClearanceMil ?? 6);
      return points.map((a, i) => ({ a, b: points[(i + 1) % points.length]!, margin, outer }));
    });
    const blocksBus = (rect: BoundingBox2D) => busEdges.some(({ a, b, margin }) =>
      routeSegmentToAabbDist(a.x, a.y, b.x, b.y, rect) < margin);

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
      const edge = role === "input_conn" || role === "output_conn" ? preferredEdge(comp) : undefined;
      if (edge === "top" || edge === "bottom") {
        zoneX = usableMinX + usableW * (edge === "top" ? 0.42 : 0.22);
        zoneY = edge === "top" ? usableMaxY : usableMinY;
        zonePull = 8;
      } else if (role === "input_conn") {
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
          if (isParallelPassivePair(comp.ref, otherRef)) {
            w *= 4.0;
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
        const outer = busEdges.filter((e) => e.outer && myNets.has(e.a.net))
          .sort((a, b) => a.a.x + a.b.x - b.a.x - b.b.x)[0];
        if (outer && !led && !pairedLed) {
          const inner = busEdges.filter((e) => !e.outer)
            .sort((a, b) => a.a.x + a.b.x - b.a.x - b.b.x)[0];
          const x = inner ? (inner.a.x + inner.b.x + outer.a.x + outer.b.x) / 4 : (outer.a.x + outer.b.x) / 2;
          const y = inner ? (inner.a.y + inner.b.y + outer.a.y + outer.b.y) / 4 : (outer.a.y + outer.b.y) / 2;
          return { tx: x, ty: y, swPads };
        }
        const hasRightConn = outputConnRefs.length > 0;
        // 单颗主功能/呼吸 LED 置于右侧视觉中心（保持清晰偏右分区且垂直居中偏上，避免塞在极右下角）
        const heroCenterX = usableMinX + usableW * (
          emitterList.length >= 4 ? 0.72
            : emitterList.length >= 2 ? 0.76
              : 0.78
        );
        const heroCenterY = usableMinY + usableH * (
          emitterList.length === 1 ? (hasRightConn ? 0.50 : 0.56) : (hasRightConn ? 0.28 : 0.44)
        );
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
      // 主控和接口落位时，为尚未放置的专属阻容评估实际引脚出线空间。
      for (const [passiveRef, binding] of pinBound) {
        if (binding.ref !== comp.ref || placedMap.has(passiveRef)) continue;
        const passive = compByRef.get(passiveRef);
        const passivePads = padsByRef.get(passiveRef) ?? [];
        const own = passivePads.find((p) => p.number === binding.ownPin);
        const anchor = candPads.find((p) => p.padNumber === binding.pin);
        const normal = padOutwardNormal(padsByRef.get(comp.ref) ?? [], binding.pin, angle);
        const ownNormal = padOutwardNormal(passivePads, binding.ownPin, 0);
        if (!passive || !own || !anchor || !normal || !ownNormal) continue;
        const rotation = normalizeAngleDeg(directionAngle(-normal.x, -normal.y) - directionAngle(ownNormal.x, ownNormal.y));
        const local = rotateCcw2D(own.x, own.y, rotation);
        const box = computeLocalFootprintBox(passive, passivePads, rotation, 1, false);
        const body = rectFor(origin.xMil, origin.yMil, computeLocalFootprintBox(comp, padsByRef.get(comp.ref) ?? [], angle, 1, false));
        const available = [40, 56, 72, 88, 104, 120].some((distance) => {
          const r = rectFor(anchor.x + normal.x * distance - local.x, anchor.y + normal.y * distance - local.y, box);
          return rectInsideUsable(r, usableMinX, usableMinY, usableMaxX, usableMaxY) &&
            clearsCorners(r) && !rectsOverlapWithGap(r, body, gap) &&
            ![...placedMap].some(([ref, state]) => ref !== comp.ref && ref !== excludeRef &&
              state.layer === "top" && rectsOverlapWithGap(r, state.rect, gap));
        });
        if (!available) score += 50000;
      }

      if (lightStage.has(comp.ref)) score += (emitters.has(comp.ref) ? 65 : emitterResistorMap.has(comp.ref) ? 28 : 16) * Math.hypot(cx - target.tx, cy - target.ty);
      if (ring.length && lightStage.has(comp.ref) && !emitters.has(comp.ref) && !emitterResistorMap.has(comp.ref)) {
        const drive = candPads.find((p) => busEdges.some((e) => e.outer && e.a.net === p.net));
        if (drive) score += Math.hypot(cx - target.tx, cy - target.ty) * 60 + (drive.x - cx) * 20;
      }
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
      const bound = pinBound.get(comp.ref);
      const pair = macroPairs.get(comp.ref);
      const mateRef = bound?.ref ?? pair?.peer;
      const matePin = bound?.pin ?? pair?.peerPin;
      const ownPin = bound?.ownPin ?? pair?.pin;
      const mate = mateRef && mateRef !== excludeRef ? placedMap.get(mateRef) : undefined;
      const mp = mate && matePin ? mate.pads.find((p) => p.padNumber === matePin) : undefined;
      const cp = ownPin ? candPads.find((p) => p.padNumber === ownPin) : undefined;
      const normal = mate && matePin ? padOutwardNormal(padsByRef.get(mate.comp.ref) ?? [], matePin, mate.angle) : undefined;
      if (mp && cp && normal) {
        const dx = cp.x - mp.x, dy = cp.y - mp.y;
        const outward = dx * normal.x + dy * normal.y;
        const sideways = Math.abs(dx * normal.y - dy * normal.x);
        score += (bound ? 65 : 90) * (Math.hypot(dx, dy) + 2 * sideways + 4 * Math.max(0, -outward));
        const ownNormal = ownPin ? padOutwardNormal(padsByRef.get(comp.ref) ?? [], ownPin, angle) : undefined;
        if (ownNormal) score += 4000 * (1 + ownNormal.x * normal.x + ownNormal.y * normal.y);
        if (bound && /^R/i.test(comp.ref)) for (const [peerRef, peerBound] of pinBound) {
          if (peerRef === comp.ref || peerBound.ref !== bound.ref) continue;
          const peer = placedMap.get(peerRef);
          if (!peer || peer.comp.footprint !== comp.footprint || peerBound.ownPin !== bound.ownPin) continue;
          const peerPad = mate?.pads.find((p) => p.padNumber === peerBound.pin);
          const peerNormal = padOutwardNormal(padsByRef.get(bound.ref) ?? [], peerBound.pin, mate?.angle ?? 0);
          if (!peerPad || !peerNormal || normal.x * peerNormal.x + normal.y * peerNormal.y < 0.99 ||
              Math.abs((mp.x - peerPad.x) * normal.x + (mp.y - peerPad.y) * normal.y) > 20) continue;
          score += 5000 * Math.abs((origin.xMil - peer.xMil) * normal.x + (origin.yMil - peer.yMil) * normal.y);
          if (normalizeAngleDeg(angle - peer.angle) !== 0) score += 10000;
        }
      }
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
        // 显式距离约束优先于自动对齐与功能区偏好。
        if (distance > constraint.maxDistanceMil) score += 100000 + (distance - constraint.maxDistanceMil) * 200;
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

      // 2b. 连接器焊盘朝板内，塑壳出线口朝板外，引脚排布优先平行于目标板边。
      if ((role === "input_conn" || role === "output_conn") && candPads.length > 0) {
        const edge = preferredEdge(comp) ?? (role === "input_conn" ? "left" : "right");
        const horizontal = edge === "top" || edge === "bottom";
        let inward = 0;
        let minPx = Number.POSITIVE_INFINITY;
        let maxPx = Number.NEGATIVE_INFINITY;
        let minPy = Number.POSITIVE_INFINITY;
        let maxPy = Number.NEGATIVE_INFINITY;
        for (const p of candPads) {
          inward += horizontal ? p.y - cy : p.x - cx;
          if (p.x < minPx) minPx = p.x;
          if (p.x > maxPx) maxPx = p.x;
          if (p.y < minPy) minPy = p.y;
          if (p.y > maxPy) maxPy = p.y;
        }
        const inwardOffset = (edge === "bottom" || edge === "left" ? 1 : -1) * inward / candPads.length;
        // 焊盘偏向板内（inwardOffset > 0）大幅加分；塑壳偏向板内（inwardOffset < 0）重罚
        score -= inwardOffset * 12;
        const padSpanX = maxPx - minPx;
        const padSpanY = maxPy - minPy;
        if (horizontal ? padSpanY > padSpanX + 5 : padSpanX > padSpanY + 5) {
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

      const mouth = mouths.get(comp.ref);
      const bound = pinBound.get(comp.ref);
      const pair = macroPairs.get(comp.ref);
      const mateRef = bound?.ref ?? pair?.peer;
      const matePin = bound?.pin ?? pair?.peerPin;
      const ownPin = bound?.ownPin ?? pair?.pin;
      const mate = mateRef && mateRef !== excludeRef ? placedMap.get(mateRef) : undefined;
      const matePad = mate && matePin ? mate.pads.find((p) => p.padNumber === matePin) : undefined;
      const mateNormal = mate && matePin ? padOutwardNormal(padsByRef.get(mate.comp.ref) ?? [], matePin, mate.angle) : undefined;
      const ownNormal = ownPin ? padOutwardNormal(pads, ownPin, 0) : undefined;
      const alignedAngle = mateNormal && ownNormal
        ? normalizeAngleDeg(directionAngle(-mateNormal.x, -mateNormal.y) - directionAngle(ownNormal.x, ownNormal.y))
        : undefined;
      const candidateAngles: readonly number[] =
        alignedAngle !== undefined ? [alignedAngle, ...[0, 90, 180, 270].filter((a) => a !== alignedAngle)] :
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
          const otherMouth = mouths.get(st.comp.ref);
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
      const overlapsPlaced = (rect: PlacedRect, x: number, y: number, angle: number) =>
        blocksBus(rect) || otherEntries.some((oe) => {
          const peerBound = pinBound.get(oe.ref);
          if (oe.ref === mateRef || (bound && peerBound?.ref === bound.ref)) {
            const peer = placedMap.get(oe.ref);
            if (peer) {
              // 配对器件使用真实封装外框，间距由 gap 单独计算，避免两次预留丝印空间。
              const a = rectFor(x, y, computeLocalFootprintBox(comp, pads, angle, 1, false));
              const b = rectFor(peer.xMil, peer.yMil, computeLocalFootprintBox(
                peer.comp, padsByRef.get(peer.comp.ref) ?? [], peer.angle, 1, false));
              return rectsOverlapWithGap(a, b, computePairGap(oe));
            }
          }
          return rectsOverlapWithGap(rect, oe.rect, computePairGap(oe));
        });

      // 构造候选中心点集合：板边连接器严格沿目标板边采样；普通器件采用目标质心 + 邻居贴边 + 螺旋网格
      const isEdgeConn = role === "input_conn" || role === "output_conn";
      const preferred = isEdgeConn
        ? preferredEdge(comp) ?? (mouth !== undefined ? (role === "input_conn" ? "left" : "right") : undefined)
        : undefined;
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

      for (const angle of preferred ? [] : candidateAngles) {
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

        const anglePoints = [...anchorPoints];
        if (matePad && mateNormal && ownPin) {
          const own = pads.find((p) => p.number === ownPin);
          if (own) {
            const local = rotateCcw2D(own.x, own.y, angle);
            const offX = (box.minX + box.maxX) / 2, offY = (box.minY + box.maxY) / 2;
            // 从两端真实封装边缘求最近合法中心距，避免按固定步长多留一段空隙。
            const distances = [24, 32, 40, 48, 56, 60, 72, 84, 96, 104, 112, 120, 128, 144, 160];
            const peer = otherEntries.find((e) => e.ref === mateRef);
            if (mate && peer) {
              const body = computeLocalFootprintBox(comp, pads, angle, 1, false);
              const anchor = rectFor(mate.xMil, mate.yMil, computeLocalFootprintBox(
                mate.comp, padsByRef.get(mate.comp.ref) ?? [], mate.angle, 1, false));
              const dx = matePad.x - local.x, dy = matePad.y - local.y;
              const offset = mateNormal.x > 0.99 ? anchor.maxX - dx - body.minX
                : mateNormal.x < -0.99 ? dx + body.maxX - anchor.minX
                : mateNormal.y > 0.99 ? anchor.maxY - dy - body.minY
                : mateNormal.y < -0.99 ? dy + body.maxY - anchor.minY : undefined;
              if (offset !== undefined) distances.push(Math.max(24, Math.ceil((offset + computePairGap(peer)) * 100) / 100));
            }
            for (const distance of distances) {
              anglePoints.unshift([
                roundCoord(matePad.x + mateNormal.x * distance - local.x + offX, 2),
                roundCoord(matePad.y + mateNormal.y * distance - local.y + offY, 2)
              ]);
            }
            if (bound && /^R/i.test(comp.ref)) for (const [peerRef, peerBound] of pinBound) {
              const peer = placedMap.get(peerRef);
              if (!peer || peerBound.ref !== bound.ref || peer.angle !== angle ||
                  peer.comp.footprint !== comp.footprint || peerBound.ownPin !== bound.ownPin) continue;
              const peerNormal = padOutwardNormal(padsByRef.get(bound.ref) ?? [], peerBound.pin, mate?.angle ?? 0);
              if (!peerNormal || peerNormal.x * mateNormal.x + peerNormal.y * mateNormal.y < 0.99) continue;
              const x = matePad.x - local.x, y = matePad.y - local.y;
              const shift = (peer.xMil - x) * mateNormal.x + (peer.yMil - y) * mateNormal.y;
              anglePoints.unshift([roundCoord(x + shift * mateNormal.x + offX, 2),
                roundCoord(y + shift * mateNormal.y + offY, 2)]);
            }
          }
        }
        const seenPt = new Set<string>();
        let validFound = 0;
        for (const [rawCx, rawCy] of anglePoints) {
          const cx = roundCoord(Math.max(minCx, Math.min(maxCx, rawCx)), 2);
          const cy = roundCoord(Math.max(minCy, Math.min(maxCy, rawCy)), 2);
          const ptKey = `${Math.round(cx)}:${Math.round(cy)}`;
          if (seenPt.has(ptKey)) continue;
          seenPt.add(ptKey);

          const xMil = roundCoord(cx - boxCenterOffsetX, 2);
          const yMil = roundCoord(cy - boxCenterOffsetY, 2);
          const rect = rectFor(xMil, yMil, box);
          if (!clearsCorners(rect) || !rectInsideUsable(rect, left, usableMinY, right, usableMaxY)) continue;

          if (overlapsPlaced(rect, xMil, yMil, angle) || violatesCorridors(rect, angle)) continue;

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
        const fallbackEdges = role === "input_conn" ? ["bottom", "top", "right"] as const : ["bottom", "top", "left"] as const;
        const explicitEdge = accesses.get(comp.ref);
        const edgeOrder = isPanelSwitch(comp) ? ["top", "right", "bottom", "left"] as const
          : ["left", "bottom", "top", "right"] as const;
        const altEdges = explicitEdge ? [explicitEdge.edge] : preferred
          ? [preferred, ...edgeOrder.filter((edge) => edge !== preferred)] : fallbackEdges;
        for (const edge of altEdges) {
          const edgeAngles =
            mouth !== undefined
              ? [normalizeAngleDeg(edgeNormal[edge] - mouth)]
              : candidateAngles;
          for (const angle of edgeAngles) {
            // 插口按实际封装前缘贴边，焊盘单独保留铜边距。未知口面不推断外壳伸出量。
            const mechanical = !!explicitEdge || (mouth !== undefined && !!comp.footprintBBox);
            const box = computeLocalFootprintBox(comp, pads, angle, 1, !mechanical);
            const copper = computeLocalFootprintBox({ ...comp, footprintBBox: undefined }, pads, angle, 1, false);
            const lip = { left: copper.minX - box.minX, right: box.maxX - copper.maxX,
              bottom: copper.minY - box.minY, top: box.maxY - copper.maxY }[edge];
            const extent = { left: -box.minX, right: box.maxX, bottom: -box.minY, top: box.maxY }[edge];
            const spacing = explicitEdge && edgeSpacing(explicitEdge, extent, extent - lip);
            if (spacing && spacing.min > spacing.max + 0.001) continue;
            const inset = spacing?.preferred ?? (mechanical ? Math.max(0, 16 - lip) : 16);
            const halfW = box.width / 2;
            const halfH = box.height / 2;
            const offX = (box.minX + box.maxX) / 2;
            const offY = (box.minY + box.maxY) / 2;
            const altFlushSide = preferred !== undefined ||
              mouth !== undefined ||
              /usb|type[-_ ]?c|\bph[-_ ]?\d|\bxh[-_ ]?\d|jst|wafer/i.test(
                [comp.device, comp.symbol, comp.footprint, comp.value].join(" ")
              );
            const eLeft = altFlushSide && edge === "left" ? boardMinX + inset : usableMinX;
            const eRight = altFlushSide && edge === "right" ? boardMaxX - inset : usableMaxX;
            const eBottom = altFlushSide && edge === "bottom" ? boardMinY + inset : usableMinY;
            const eTop = altFlushSide && edge === "top" ? boardMaxY - inset : usableMaxY;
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
              const xMil = roundCoord(cx - offX, explicitEdge ? 4 : 2);
              const yMil = roundCoord(cy - offY, explicitEdge ? 4 : 2);
              const rect = rectFor(xMil, yMil, box);
              if (!rectInsideUsable(rect, eLeft, eBottom, eRight, eTop) ||
                  boardEdgeGap(rect, boardBounds, radius) < -0.01 ||
                  boardEdgeGap(rectFor(xMil, yMil, copper), boardBounds, radius) < 12) continue;
              if (overlapsPlaced(rect, xMil, yMil, angle)) continue;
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
                  locked: !!explicitEdge,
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
              if (!clearsCorners(rect) || !rectInsideUsable(rect, usableMinX, usableMinY, usableMaxX, usableMaxY)) continue;
              if (overlapsPlaced(rect, rx, ry, angle)) continue;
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

    const point = (st: PlacedState, pin?: string) => pin ? st.pads.find(p => p.padNumber === pin) : { x: st.xMil, y: st.yMil };
    const excess = (p: typeof proximity[number], a = placedMap.get(p.ref), b = placedMap.get(p.nearRef)) => {
      const pa = a && point(a, p.pin), pb = b && point(b, p.nearPin);
      return pa && pb ? Math.max(0, Math.hypot(pa.x - pb.x, pa.y - pb.y) - p.maxDistanceMil) : Infinity;
    };
    const satisfiesKnownProximity = (group: readonly PlacedState[]): boolean => proximity.every((p) => {
      if (!group.some((s) => s.comp.ref === p.ref || s.comp.ref === p.nearRef)) return true;
      const a = group.find((s) => s.comp.ref === p.ref) ?? placedMap.get(p.ref);
      const b = group.find((s) => s.comp.ref === p.nearRef) ?? placedMap.get(p.nearRef);
      return !a || !b || excess(p, a, b) === 0;
    });

    // 同一滤波节点的 R/C 共用 IC 引脚，沿引脚外法线并排试放。
    const placeFilterPair = (first: DesignComponentSpec, second: DesignComponentSpec): PlacedState[] => {
      if (proximity.some((p) => {
        const a = p.ref === first.ref || p.ref === second.ref;
        const b = p.nearRef === first.ref || p.nearRef === second.ref;
        return a !== b && !placedMap.has(a ? p.nearRef : p.ref);
      })) return [];
      const a = pinBound.get(first.ref), b = pinBound.get(second.ref);
      if (!a || !b || a.ref !== b.ref || a.pin !== b.pin) return [];
      const anchor = placedMap.get(a.ref);
      const preferred = anchor?.pads.find((p) => p.padNumber === a.pin);
      if (!anchor || !preferred) return [];
      const net = preferred.net;
      const anchors = [preferred, ...anchor.pads.filter((p) => p.padNumber !== a.pin && p.net === net)];
      // 优先指定引脚，拥挤时才从同一滤波网的邻脚方向寻找完整模块。
      for (const pad of anchors) {
        const normal = padOutwardNormal(padsByRef.get(a.ref) ?? [], pad.padNumber, anchor.angle);
        if (!normal) continue;
        const make = (comp: DesignComponentSpec, pin: string, distance: number, lateral: number): PlacedState | undefined => {
          const pads = padsByRef.get(comp.ref) ?? [];
          const own = pads.find((p) => p.number === pin), dir = padOutwardNormal(pads, pin, 0);
          if (!own || !dir) return;
          const angle = normalizeAngleDeg(directionAngle(-normal.x, -normal.y) - directionAngle(dir.x, dir.y));
          const local = rotateCcw2D(own.x, own.y, angle);
          const xMil = roundCoord(pad.x + normal.x * distance - normal.y * lateral - local.x, 2);
          const yMil = roundCoord(pad.y + normal.y * distance + normal.x * lateral - local.y, 2);
          const box = computeLocalFootprintBox(comp, pads, angle, 1, false);
          return { comp, xMil, yMil, angle, layer: "top", locked: false, rigid: true, box, rect: rectFor(xMil, yMil, box),
            pads: computePlacedPads(comp, pads, padNetMap, xMil, yMil, angle, 1) };
        };
        const atZero = make(first, a.ownPin, 0, 0), btZero = make(second, b.ownPin, 0, 0);
        if (!atZero || !btZero) return [];
        const tangentExtent = (s: PlacedState) => Math.abs(normal.y) * s.box.width / 2 + Math.abs(normal.x) * s.box.height / 2;
        const spacing = tangentExtent(atZero) + tangentExtent(btZero) + gap + 0.1;
        const minDistance = Math.max(...[atZero, btZero].map((s) =>
          normal.x > 0.99 ? anchor!.rect.maxX - s.rect.minX :
          normal.x < -0.99 ? s.rect.maxX - anchor!.rect.minX :
          normal.y > 0.99 ? anchor!.rect.maxY - s.rect.minY :
          normal.y < -0.99 ? s.rect.maxY - anchor!.rect.minY : 0)) + gap + 0.1;
        let best: PlacedState[] = [], bestScore = Number.POSITIVE_INFINITY;
        const searches = [
          { distances: [Math.max(24, minDistance), 24, 40, 56, 72, 88, 104, 120, 144, 168],
            shifts: [0, 0.5, -0.5, 1, -1, 1.5, -1.5, 2, -2] },
          { distances: [Math.max(24, minDistance), 104, 136, 168, 200, 240, 288],
            shifts: [0, 0.5, -0.5, 1, -1, 1.5, -1.5, 2, -2, 2.5, -2.5, 3, -3] }
        ];
        for (const search of searches) {
          for (const distance of search.distances) for (const sign of [1, -1]) for (const shiftUnits of search.shifts) {
            const shift = shiftUnits * spacing;
            const sa = make(first, a.ownPin, distance, shift - sign * spacing / 2);
            const sb = make(second, b.ownPin, distance, shift + sign * spacing / 2);
            if (!sa || !sb || !fitsGroup([sa, sb], gap) || blocksBus(sa.rect) || blocksBus(sb.rect) ||
                !satisfiesKnownProximity([sa, sb])) continue;
            const ra = sa.pads.find((p) => p.padNumber === a.ownPin);
            const rb = sb.pads.find((p) => p.padNumber === b.ownPin);
            if (!ra || !rb || Math.max(Math.hypot(ra.x - preferred.x, ra.y - preferred.y),
                Math.hypot(rb.x - preferred.x, rb.y - preferred.y)) > 350) continue;
            const score = scoreCandidate(first, sa.pads, sa.rect, sa, sa.angle, computeIdealTarget(first)) +
              scoreCandidate(second, sb.pads, sb.rect, sb, sb.angle, computeIdealTarget(second));
            if (score < bestScore) { bestScore = score; best = [sa, sb]; }
          }
          if (best.length) break;
        }
        if (best.length) return best;
      }
      return [];
    };

    // 动态贪心顺序：先固定锚点，再优先放置与已摆器件连接的器件。
    const remaining = unplacedAll.filter((part) => !placedMap.has(part.ref));
    let allFit = true;

    const placementPriority = (ref: string, role: FunctionalRole): number => {
      if (accesses.has(ref)) return -1;
      const bound = pinBound.get(ref);
      if (proximity.some((p) => p.ref === ref && placedMap.has(p.nearRef) ||
          p.nearRef === ref && placedMap.has(p.ref))) return 0;
      if (bound && placedMap.has(bound.ref)) return 1;
      if (role === "input_conn" || role === "output_conn") return 2;
      if (role === "main_ic") return 3;
      return 4;
    };
    while (remaining.length > 0) {
      remaining.sort((a, b) => {
        const ra = roleByRef.get(a.ref) ?? "other";
        const rb = roleByRef.get(b.ref) ?? "other";
        const priorityA = placementPriority(a.ref, ra), priorityB = placementPriority(b.ref, rb);
        if (priorityA !== priorityB) return priorityA - priorityB;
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
        const aPaired = placedMap.has(macroPairs.get(a.ref)?.peer ?? "");
        const bPaired = placedMap.has(macroPairs.get(b.ref)?.peer ?? "");
        if (aPaired !== bPaired) return aPaired ? -1 : 1;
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
      const pair = macroPairs.get(nextComp.ref);
      const follow = pair && compByRef.get(pair.peer);
      // 内部成组标记只冻结本轮精调，不写入用户的 locked 属性。
      if (follow && remaining.includes(follow) && !lightStage.has(nextComp.ref) && !lightStage.has(follow.ref)) {
        const group = placeFilterPair(nextComp, follow);
        if (group.length && satisfiesKnownProximity(group)) {
          for (const state of group) placedMap.set(state.comp.ref, state);
          remaining.splice(remaining.indexOf(follow), 1);
          continue;
        }
      }
      // 同组同封装的串联指示支路沿首对的法向平移，两个落点同时合法才接纳。
      if (pair && !placedMap.has(pair.peer) && !lightStage.has(nextComp.ref) && !lightStage.has(pair.peer) &&
          ![nextComp.ref, pair.peer].some((ref) => pinBound.has(ref) ||
            proximity.some((p) => p.ref === ref || p.nearRef === ref))) {
        const follow = compByRef.get(pair.peer)!;
        const template = [...placedMap.values()].reverse().find((s) => {
          const other = macroPairs.get(s.comp.ref);
          if (!other || s.layer !== "top" || lightStage.has(s.comp.ref) || s.locked ||
              pair.pin !== other.pin || pair.peerPin !== other.peerPin || s.comp.footprint !== nextComp.footprint ||
              groupOf.get(s.comp.ref) !== groupOf.get(nextComp.ref)) return false;
          const partner = placedMap.get(other.peer);
          return partner && !partner.locked && partner.layer === "top" && partner.comp.footprint === follow.footprint &&
            s.pads.some((p) => p.padNumber !== pair.pin && p.net && netsByRef.get(nextComp.ref)?.has(p.net));
        });
        if (template) {
          const partner = placedMap.get(macroPairs.get(template.comp.ref)!.peer)!;
          const alongX = Math.abs(template.xMil - partner.xMil) >= Math.abs(template.yMil - partner.yMil);
          const step = Math.max(...[template, partner].map((s) => alongX ? s.box.height : s.box.width)) + gap;
          const move = (c: DesignComponentSpec, source: PlacedState, d: number): PlacedState => {
            const pads = padsByRef.get(c.ref)!;
            const xMil = roundCoord(source.xMil + (alongX ? 0 : d), 2), yMil = roundCoord(source.yMil + (alongX ? d : 0), 2);
            const box = computeLocalFootprintBox(c, pads, source.angle, 1, false);
            return { ...source, comp: c, xMil, yMil, box, rect: rectFor(xMil, yMil, box),
              pads: computePlacedPads(c, pads, padNetMap, xMil, yMil, source.angle, 1) };
          };
          for (const d of [step, -step]) {
            const a = move(nextComp, template, d), b = move(follow, partner, d);
            if (!fitsGroup([a, b], minGap) || blocksBus(a.rect) || blocksBus(b.rect)) continue;
            for (const state of [template, partner, a, b]) placedMap.set(state.comp.ref, { ...state, rigid: true });
            remaining.splice(remaining.indexOf(follow), 1);
            break;
          }
          if (placedMap.has(nextComp.ref)) continue;
        }
      }
      if (follow && remaining.includes(follow) && !lightStage.has(nextComp.ref) && !lightStage.has(follow.ref) &&
          !pinBound.has(follow.ref) &&
          (!pinBound.has(nextComp.ref) || placedMap.has(pinBound.get(nextComp.ref)!.ref)) &&
          !proximity.some((p) => [p.ref, p.nearRef].some((r) => r === nextComp.ref || r === follow.ref))) {
        const lead = findBestPlacement(nextComp);
        if (lead) {
          placedMap.set(nextComp.ref, lead);
          const tail = findBestPlacement(follow);
          placedMap.delete(nextComp.ref);
          const a = lead.pads.find((p) => p.padNumber === pair?.pin);
          const b = tail?.pads.find((p) => p.padNumber === pair?.peerPin);
          if (tail && a && b && Math.hypot(a.x - b.x, a.y - b.y) <= gap + 120 &&
              satisfiesKnownProximity([lead, tail])) {
            placedMap.set(nextComp.ref, { ...lead, rigid: true });
            placedMap.set(follow.ref, { ...tail, rigid: true });
            remaining.splice(remaining.indexOf(follow), 1);
            continue;
          }
        }
      }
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
    // 接口和已成组锁定的器件保留原落点。
    for (const comp of unplacedAll) {
      const current = placedMap.get(comp.ref);
      if (!current || current.locked || current.rigid) continue;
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
      const mouth = mouths.get(st.comp.ref);
      if (st.layer !== "top" || mouth === undefined) return [];
      const corridor = connectorMouthCorridor(mouth, st.angle, st.rect,
        { minX: boardMinX, minY: boardMinY, maxX: boardMaxX, maxY: boardMaxY });
      return corridor ? [corridor] : [];
    });
    const swappable = unplacedAll.filter((c) => {
      const st = placedMap.get(c.ref);
      if (!st || st.locked || st.rigid || mouths.has(c.ref)) return false;
      if (pinBound.has(c.ref) || macroPairs.has(c.ref)) return false;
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
            if (blocksBus(st.rect) || !clearsCorners(st.rect) || !rectInsideUsable(st.rect, usableMinX, usableMinY, usableMaxX, usableMaxY)) continue;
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

    // 贪心放置的中心点网格可能错过紧贴邻件的可行解。只精修超距端点，以实际外框加间距求候选。
    const movable = (st: PlacedState) => !st.locked && !st.rigid && st.layer === "top" &&
      !mouths.has(st.comp.ref) && !isConnectorComponent(st.comp);
    const bodyBox = (s: PlacedState) => computeLocalFootprintBox(s.comp, padsByRef.get(s.comp.ref) ?? [], s.angle, 1, false);
    const body = (s: PlacedState) => rectFor(s.xMil, s.yMil, bodyBox(s));
    const usable = (rect: PlacedRect) => rectInsideUsable(rect, usableMinX, usableMinY, usableMaxX, usableMaxY) &&
      clearsCorners(rect) && !blocksBus(rect) && !corridors.some(c => rectsOverlapWithGap(rect, c, 0));
    const refine = (current: PlacedState, replacement?: PlacedState): PlacedState[] => {
      const ref = current.comp.ref;
      const constraints = proximity.filter(p => p.ref === ref || p.nearRef === ref);
      const neighbors = [...placedMap.values()].filter(s => s !== current && s.layer === "top")
        .map(s => replacement?.comp.ref === s.comp.ref ? replacement : s);
      const others = neighbors.map(body);
      const before = constraints.map(p => excess(p));
      const blocked = new Map<PlacedState, { next: PlacedState; distance: number }>();
      let best: PlacedState | undefined, bestCost = Infinity;
      for (const angle of [0, 90, 180, 270]) {
        const origin = buildStateAt(current.comp, 0, 0, angle);
        const box = bodyBox(origin);
        const xs = new Set([current.xMil]), ys = new Set([current.yMil]);
        if (replacement) {
          const vacated = placedMap.get(replacement.comp.ref)!;
          xs.add(vacated.xMil); ys.add(vacated.yMil);
        }
        for (const p of constraints) {
          const forward = p.ref === ref;
          const a = point(origin, forward ? p.pin : p.nearPin);
          const peer = forward ? p.nearRef : p.ref;
          const target = replacement?.comp.ref === peer ? replacement : placedMap.get(peer);
          const b = target && point(target, forward ? p.nearPin : p.pin);
          if (!a || !b) continue;
          const x = b.x - a.x, y = b.y - a.y;
          xs.add(x); ys.add(y);
          for (const r of others) {
            for (const cx of [r.minX - minGap - box.maxX, r.maxX + minGap - box.minX]) if (Math.abs(cx - x) <= p.maxDistanceMil) xs.add(cx);
            for (const cy of [r.minY - minGap - box.maxY, r.maxY + minGap - box.minY]) if (Math.abs(cy - y) <= p.maxDistanceMil) ys.add(cy);
          }
        }
        for (const x of xs) for (const y of ys) {
          const rect = rectFor(roundCoord(x, 2), roundCoord(y, 2), box);
          if (!usable(rect)) continue;
          const hit = others.findIndex(r => rectsOverlapWithGap(rect, r, minGap));
          const blocker = neighbors[hit];
          if (blocker && (replacement || !movable(blocker) || others.some((r, i) => i > hit && rectsOverlapWithGap(rect, r, minGap)))) continue;
          const next = buildStateAt(current.comp, roundCoord(x, 2), roundCoord(y, 2), angle);
          const distance = Math.hypot(x - current.xMil, y - current.yMil);
          if (replacement) {
            if (distance < bestCost && satisfiesKnownProximity([replacement, next])) { best = next; bestCost = distance; }
            continue;
          }
          const after = constraints.map(p => p.ref === ref ? excess(p, next) : excess(p, undefined, next));
          if (after.some((v, i) => v > before[i]!) || !after.some((v, i) => v < before[i]!)) continue;
          const remaining = after.reduce((a, b) => a + b, 0);
          if (blocker) {
            if (!remaining && distance < (blocked.get(blocker)?.distance ?? Infinity)) blocked.set(blocker, { next, distance });
            continue;
          }
          const cost = remaining * 1000 + distance;
          if (cost < bestCost) { best = next; bestCost = cost; }
        }
      }
      // 只允许让位一次。按移动距离检查候选，两件均满足原约束才一起落位。
      if (!replacement && (!best || !satisfiesKnownProximity([best]))) {
        for (const [blocker, { next }] of [...blocked].sort((a, b) => a[1].distance - b[1].distance)) {
          const [moved] = refine(blocker, next);
          if (moved) return [next, moved];
        }
      }
      return best ? [best] : [];
    };
    for (const rule of proximity) {
      const over = excess(rule);
      if (!over || !Number.isFinite(over)) continue;
      for (const ref of [rule.ref, rule.nearRef]) {
        const current = placedMap.get(ref)!;
        if (!movable(current)) continue;
        for (const st of refine(current)) placedMap.set(st.comp.ref, st);
        if (!excess(rule)) break;
      }
    }
    // 单件被挡时，固定另一端，沿超距焊盘连线平移同侧的关联器件。
    for (const rule of proximity) {
      const over = excess(rule);
      if (!over || !Number.isFinite(over)) continue;
      for (const ref of [rule.ref, rule.nearRef]) {
        const anchor = ref === rule.ref ? rule.nearRef : rule.ref;
        const group = new Set<string>();
        const include = (id: string) => {
          const st = placedMap.get(id);
          if (id !== anchor && st && movable(st)) group.add(id);
        };
        include(ref);
        for (const id of group) for (const p of proximity) {
          if (id === p.ref) include(p.nearRef);
          if (id === p.nearRef) include(p.ref);
        }
        if (!group.size) continue;
        const a = point(placedMap.get(rule.ref)!, rule.pin)!, b = point(placedMap.get(rule.nearRef)!, rule.nearPin)!;
        const sign = ref === rule.ref ? 1 : -1;
        const dx = (b.x - a.x) * sign, dy = (b.y - a.y) * sign;
        const scale = (over + 0.05) / (over + rule.maxDistanceMil);
        const shifted = [...group].map(id => {
          const st = placedMap.get(id)!;
          return buildStateAt(st.comp, roundCoord(st.xMil + dx * scale, 2), roundCoord(st.yMil + dy * scale, 2), st.angle);
        });
        if (!satisfiesKnownProximity(shifted)) continue;
        const obstacles = [...placedMap.values()].filter(s => !group.has(s.comp.ref) && s.layer === "top").map(body);
        const fits = shifted.every(st => {
          const rect = body(st);
          if (!usable(rect) || obstacles.some(r => rectsOverlapWithGap(rect, r, minGap))) return false;
          obstacles.push(rect);
          return true;
        });
        if (!fits) continue;
        for (const st of shifted) placedMap.set(st.comp.ref, st);
        break;
      }
    }
    const deficit = proximity.reduce((sum, p) => sum + excess(p), 0);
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
      trials?.push({ marginMil: margin, gapMil: gap, angleOffset, plannedPlaneNet: route.plannedPlaneNet,
        drcErrors: route.drcErrors, unroutedNets: route.unroutedNets, vias, lengthMil: length, selected });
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
          ...(st.locked && accesses.has(c.ref) ? { locked: true } : {}),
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
