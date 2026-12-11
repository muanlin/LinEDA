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
  DesignSpec
} from "../contracts/eda.ts";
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
const GND_NET_RE = /^(a|p|d)?gnd(\d*|_.*)?$|^vss(\d*|_.*)?$/i;
const BATTERY_NET_RE = /^(bat|vbat|vbatt|batt|battery|cell)(\d*|_.*)?$/i;
const CONNECTOR_HINT_RE = /usb|conn|header|hdr|jack|socket|terminal|jst|wafer|pinheader|\bph\d|\bxh\d|\bsm\d/i;

/**
 * 判断器件是否为对外接口/连接器（应靠板边放置、插口朝板外）。
 * 依据位号前缀（J/CN/P+数字）与符号/封装/器件描述中的接口关键词，
 * 不依赖网络名，避免电池接口（BAT）等未被输入/输出网络正则覆盖的连接器漏判。
 */
export function isConnectorComponent(comp: DesignComponentSpec): boolean {
  const refUpper = comp.ref.toUpperCase();
  if (refUpper.startsWith("J") || refUpper.startsWith("CN") || /^P\d/.test(refUpper)) return true;
  const descriptor = [comp.symbol, comp.value, comp.device ?? "", comp.footprint].join(" ");
  return CONNECTOR_HINT_RE.test(descriptor);
}

function getNetWeight(netName: string): number {
  if (SW_NET_RE.test(netName)) return 14;
  if (BOOT_NET_RE.test(netName)) return 12;
  if (SENSITIVE_NET_RE.test(netName)) return 9;
  if (GND_NET_RE.test(netName)) return 0.35;
  if (INPUT_NET_RE.test(netName) || OUTPUT_NET_RE.test(netName)) return 5.5;
  return 6.5;
}

function rotateLocalPoint(
  lx: number,
  ly: number,
  angleDeg: number
): { readonly x: number; readonly y: number } {
  const rad = (normalizeAngleDeg(angleDeg) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: lx * cos - ly * sin,
    y: lx * sin + ly * cos
  };
}

function computeLocalFootprintBox(
  comp: DesignComponentSpec,
  pads: readonly DesignPadSpec[],
  angle = 0,
  layerId = 1
): LocalFootprintBox {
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

  // 合并来自官方库封装几何的真实外框 footprintBBox（彻底避免大螺钉端子/功率电感压丝印）
  const fb: BoundingBox2D | undefined = comp.footprintBBox;
  if (fb) {
    const corners = [
      rotateLocalPoint(fb.minX, fb.minY, angle),
      rotateLocalPoint(fb.maxX, fb.minY, angle),
      rotateLocalPoint(fb.maxX, fb.maxY, angle),
      rotateLocalPoint(fb.minX, fb.maxY, angle)
    ];
    for (const c of corners) {
      const cx = layerId === 2 ? -c.x : c.x;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (c.y < minY) minY = c.y;
      if (c.y > maxY) maxY = c.y;
    }
  }

  if (!Number.isFinite(minX)) {
    return { minX: -20, minY: -20, maxX: 20, maxY: 20, width: 40, height: 40 };
  }

  // 焊盘/封装外框外追加丝印与装配安全余量
  const bodyPad = fb ? 12 : 18;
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
 */
export function autoPlacePcb(spec: DesignSpec): DesignSpec {
  const autoPlaceCfg = spec.pcb?.autoPlace;
  if (!spec.pcb || !autoPlaceCfg) {
    return spec;
  }
  const proximity = typeof autoPlaceCfg === "object" ? autoPlaceCfg.proximity ?? [] : [];

  const requestedMargin =
    typeof autoPlaceCfg === "object" && typeof autoPlaceCfg.marginMil === "number"
      ? Math.max(14, autoPlaceCfg.marginMil)
      : 60;
  const requestedClearance =
    typeof autoPlaceCfg === "object" && typeof autoPlaceCfg.clearanceMil === "number"
      ? Math.max(10, autoPlaceCfg.clearanceMil)
      : 48;

  const boardMinX = roundCoord(spec.board.originXMil ?? 0);
  const boardMinY = roundCoord(spec.board.originYMil ?? 0);
  const boardW = mmToMil(spec.board.widthMm);
  const boardH = mmToMil(spec.board.heightMm);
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

  const fixedPlaces: DesignPcbPlaceSpec[] = [];
  const fixedRefs = new Set<string>();
  for (const p of existingPlaces) {
    if (p.locked === true || hasSubsetOnly) {
      fixedPlaces.push(p);
      fixedRefs.add(p.ref);
    }
  }

  const unplacedAll = spec.components.filter((c) => !fixedRefs.has(c.ref));
  if (unplacedAll.length === 0) {
    return spec;
  }

  const sharedNetWeight = (refA: string, refB: string): number => {
    const netsA = netsByRef.get(refA);
    const netsB = netsByRef.get(refB);
    if (!netsA || !netsB) return 0;
    let w = 0;
    for (const n of netsA) {
      if (netsB.has(n)) {
        w += getNetWeight(n);
      }
    }
    return w;
  };

  // 计算当前未摆器件与已摆集合之间的引力强度（用于热回路优先顺序）
  const affinityToPlaced = (ref: string, placedMap: ReadonlyMap<string, PlacedState>): number => {
    let total = 0;
    for (const pRef of placedMap.keys()) {
      total += sharedNetWeight(ref, pRef);
    }
    return total;
  };

  // 梯度尝试（由宽裕走线通道逐步收紧至紧凑极限，确保总能零重叠、不越板框放下）
  const attempts: readonly (readonly [number, number])[] = [
    [requestedMargin, requestedClearance],
    [Math.min(requestedMargin, 48), Math.min(requestedClearance, 36)],
    [Math.min(requestedMargin, 34), Math.min(requestedClearance, 26)],
    [Math.min(requestedMargin, 22), Math.min(requestedClearance, 18)],
    [Math.min(requestedMargin, 16), Math.min(requestedClearance, 14)],
    [14, 10]
  ];

  let bestPlacements: DesignPcbPlaceSpec[] | undefined;
  let bestProximityDeficit = Number.POSITIVE_INFINITY;

  for (const [margin, gap] of attempts) {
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
        zoneY = midY;
        zonePull = 8;
      } else if (role === "output_conn") {
        zoneX = usableMaxX - usableW * 0.1;
        zoneY = midY;
        zonePull = 8;
      } else if (role === "main_ic") {
        zoneX = usableMinX + usableW * 0.36;
        zoneY = midY + usableH * 0.06;
        zonePull = 4;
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

      let sumX = zoneX * zonePull;
      let sumY = zoneY * zonePull;
      let sumW = zonePull;
      const swPads: PlacedPadInfo[] = [];

      for (const [otherRef, st] of placedMap.entries()) {
        if (otherRef === excludeRef || otherRef === comp.ref) continue;
        const otherRole = roleByRef.get(otherRef) ?? "other";
        for (const pad of st.pads) {
          if (SW_NET_RE.test(pad.net)) {
            swPads.push(pad);
          }
          if (!pad.net || !myNets.has(pad.net)) continue;
          let w = getNetWeight(pad.net);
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

      const candidateAngles: readonly number[] =
        role === "main_ic"
          ? [normalizeAngleDeg(prevAngle)]
          : role === "input_conn" || role === "output_conn"
            ? [normalizeAngleDeg(prevAngle), 0, 90, 180, 270].filter(
                (v, i, a) => a.indexOf(v) === i
              )
            : [0, 90, 180, 270];

      const otherRects: PlacedRect[] = [];
      for (const [oRef, st] of placedMap.entries()) {
        if (oRef === excludeRef || oRef === comp.ref) continue;
        if (st.layer === "top") otherRects.push(st.rect);
      }

      // 构造候选中心点集合：板边连接器严格沿左/右板边采样；普通器件采用目标质心 + 邻居贴边 + 螺旋网格
      const isEdgeConn = role === "input_conn" || role === "output_conn";
      const anchorPoints: [number, number][] = [];
      if (isEdgeConn) {
        const edgeX = role === "input_conn" ? usableMinX : usableMaxX;
        const midY = (usableMinY + usableMaxY) / 2;
        anchorPoints.push([edgeX, roundCoord(midY, 2)]);
        for (let dy = 35; dy <= usableH / 2; dy += 35) {
          anchorPoints.push([edgeX, roundCoord(midY + dy, 2)]);
          anchorPoints.push([edgeX, roundCoord(midY - dy, 2)]);
        }
      } else {
        anchorPoints.push([target.tx, target.ty]);
        const myNets = netsByRef.get(comp.ref) ?? new Set<string>();
        for (const [oRef, st] of placedMap.entries()) {
          if (oRef === excludeRef || oRef === comp.ref) continue;
          const oNets = netsByRef.get(oRef);
          const sharesNonGnd =
            oNets !== undefined && [...myNets].some((n) => !GND_NET_RE.test(n) && oNets.has(n));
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
      let validFound = 0;

      for (const angle of candidateAngles) {
        const box = computeLocalFootprintBox(comp, pads, angle, 1);
        const halfW = box.width / 2;
        const halfH = box.height / 2;
        const boxCenterOffsetX = (box.minX + box.maxX) / 2;
        const boxCenterOffsetY = (box.minY + box.maxY) / 2;

        const edgeBand = Math.min(40, usableW * 0.08);
        const minCx =
          role === "output_conn"
            ? Math.max(usableMinX + halfW, usableMaxX - halfW - edgeBand)
            : usableMinX + halfW;
        const maxCx =
          role === "input_conn"
            ? Math.min(usableMaxX - halfW, usableMinX + halfW + edgeBand)
            : usableMaxX - halfW;
        const minCy = usableMinY + halfH;
        const maxCy = usableMaxY - halfH;
        if (minCx > maxCx + 0.05 || minCy > maxCy + 0.05) continue;

        const seenPt = new Set<string>();
        for (const [rawCx, rawCy] of anchorPoints) {
          const cx = roundCoord(Math.max(minCx, Math.min(maxCx, rawCx)), 2);
          const cy = roundCoord(Math.max(minCy, Math.min(maxCy, rawCy)), 2);
          const ptKey = `${Math.round(cx)}:${Math.round(cy)}`;
          if (seenPt.has(ptKey)) continue;
          seenPt.add(ptKey);

          const xMil = roundCoord(cx - boxCenterOffsetX, 2);
          const yMil = roundCoord(cy - boxCenterOffsetY, 2);
          const rect = rectFor(xMil, yMil, box);
          if (!rectInsideUsable(rect, usableMinX, usableMinY, usableMaxX, usableMaxY)) continue;

          let collides = false;
          for (const or of otherRects) {
            if (rectsOverlapWithGap(rect, or, gap)) {
              collides = true;
              break;
            }
          }
          if (collides) continue;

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

      // 极端密集板框兜底：全板扫描找任意合法空位
      if (!bestState) {
        const fineStep = Math.max(12, Math.floor(gap / 2));
        for (const angle of candidateAngles) {
          const box = computeLocalFootprintBox(comp, pads, angle, 1);
          for (let y = usableMinY - box.minY; y <= usableMaxY - box.maxY + 0.05; y += fineStep) {
            for (let x = usableMinX - box.minX; x <= usableMaxX - box.maxX + 0.05; x += fineStep) {
              const rx = roundCoord(x, 2);
              const ry = roundCoord(y, 2);
              const rect = rectFor(rx, ry, box);
              if (!rectInsideUsable(rect, usableMinX, usableMinY, usableMaxX, usableMaxY)) continue;
              if (otherRects.some((or) => rectsOverlapWithGap(rect, or, gap))) continue;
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

    const deficit = proximity.reduce((sum, { ref, nearRef, maxDistanceMil, pin, nearPin }) => {
      const a = placedMap.get(ref);
      const b = placedMap.get(nearRef);
      if (!a || !b) return Number.POSITIVE_INFINITY;
      const pointA = pin ? a.pads.find((pad) => pad.padNumber === pin) : { x: a.xMil, y: a.yMil };
      const pointB = nearPin ? b.pads.find((pad) => pad.padNumber === nearPin) : { x: b.xMil, y: b.yMil };
      return pointA && pointB ? sum + Math.max(0, Math.hypot(pointA.x - pointB.x, pointA.y - pointB.y) - maxDistanceMil)
        : Number.POSITIVE_INFINITY;
    }, 0);
    if (bestPlacements && deficit >= bestProximityDeficit) continue;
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
    if (deficit === 0) break;
  }

  if (!bestPlacements) {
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
