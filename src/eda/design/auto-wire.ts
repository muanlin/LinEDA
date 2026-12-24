/**
 * LinEDA - 确定性原理图正交布线与网络旗标引擎 (auto-wire)
 *
 * 当 `DesignSpec.sch.autoWire === true` 时运行：
 * - 信号网络（2–6 引脚同页，如 SW / FB / BOOT / EN / RT / SS）：采用 Prim 最小生成树 + 避障正交折线路由器
 *   （支持引脚外引逃逸、直连、L 形、Z 形通道偏移与绕框 C 形路径），彻底消除“全是 10mil 断头短线”的现象；
 * - 电源轨（VIN / VOUT5V / 5V / 3V3 等）与地轨（GND / PGND / AGND）：
 *   优先用局部共线/邻近总线串联并联电容与邻近同类引脚，再统一以标准向上 `power`（rotation: 0）
 *   与向下 `ground`（rotation: 0）旗标接入，布局清晰、文字零遮挡；
 * - 仅在跨页或极端拥挤被完全阻挡时才回退为方向外指的 `port` 旗标，确保 100% 无断路、无异网短路、无跨元件本体。
 */

import type {
  BoundingBox2D,
  DesignComponentSpec,
  DesignPinSpec,
  DesignSchFlagSpec,
  DesignSchGroupBoxSpec,
  DesignSchPlaceSpec,
  DesignSchWireSpec,
  DesignSpec
} from "../contracts/eda.ts";
import { computeBBox, normalizeAngleDeg, rotateCcw2D, roundCoord, sheetPoint, symbolBoxOnSheet, symbolPinToSheet } from "../eprj3/units.ts";
import { collectSemanticPowerNets, isGroundNet, isPowerNetName } from "../shared/net-semantics.ts";
import { resolveSymbolPins } from "./presets.ts";
import { orderGroupRefsByTopology } from "./sch-patterns.ts";
import { composeSchematicTiles, type SchematicTileUnit } from "./sch-tiles.ts";
import { simplifySheetWires } from "../shared/sch-labels.ts";

const CONTROL_PULL_NET_RE = /^(fb|en|rt|ss|comp|pg|p_?good|rst|reset|cc1|cc2|sda|scl)$/i;
const SNAP_EPS = 0.5;
// 原理图单位为 10 mil。未分组时超过约两列元件用同名标签；同一功能模块框内优先长距离直接正交走线导通，大幅减少模块内碎片标签。
const MAX_SIGNAL_DIRECT_SPAN = 240;
const MAX_INTRA_GROUP_DIRECT_SPAN = 680;
const MAX_POWER_LOCAL_BUS_SPAN = 260;
const MAX_INTRA_GROUP_POWER_BUS_SPAN = 380;
const MAX_POWER_LOCAL_BUS_Y_DIFF = 25;
/** 水平引脚正前方需要保持畅通的出线走廊长度（240 mil） */
const PIN_CORRIDOR_AHEAD = 24;
/** 密集引脚列/行的加宽出线走廊：给相邻引脚的引出线与旗标文字留出位置 */
const DENSE_PIN_CORRIDOR_AHEAD = 45;
let lastAutoWireUnresolvedPins: readonly string[] = [];

interface PinRecord {
  readonly key: string;
  readonly ref: string;
  readonly pin: string;
  readonly sheet: string;
  readonly x: number;
  readonly y: number;
  readonly outwardX: number;
  readonly outwardY: number;
  /** 水平引脚正前方需要保持畅通的出线走廊长度（默认 24，密集引脚列加宽） */
  readonly corridorAhead: number;
  readonly declaredNet?: string | undefined;
}

interface OccupiedSeg {
  readonly sheet: string;
  readonly net: string | undefined;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

interface OccupiedFlag {
  readonly sheet: string;
  readonly net: string;
  readonly x: number;
  readonly y: number;
}

interface SheetBodyBox {
  readonly sheet: string;
  readonly ref: string;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

function classifyFlagKind(
  netName: string,
  semanticPowerNets?: ReadonlySet<string>
): "ground" | "power" | "port" {
  if (isGroundNet(netName)) return "ground";
  // VBUS_LED 等串联支路是局部信号，不应画成电源母线。
  if (/_LED(?:_[AK])?$/i.test(netName)) return "port";
  if (semanticPowerNets?.has(netName.trim()) || isPowerNetName(netName)) return "power";
  return "port";
}

function pointOnSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): boolean {
  if (
    px < Math.min(x1, x2) - SNAP_EPS ||
    px > Math.max(x1, x2) + SNAP_EPS ||
    py < Math.min(y1, y2) - SNAP_EPS ||
    py > Math.max(y1, y2) + SNAP_EPS
  ) {
    return false;
  }
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    return Math.hypot(px - x1, py - y1) <= SNAP_EPS;
  }
  return Math.abs((px - x1) * dy - (py - y1) * dx) / len <= SNAP_EPS;
}

function orthoBoxesOverlap(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number,
  eps: number
): boolean {
  const aMinX = Math.min(ax1, ax2);
  const aMaxX = Math.max(ax1, ax2);
  const aMinY = Math.min(ay1, ay2);
  const aMaxY = Math.max(ay1, ay2);
  const bMinX = Math.min(bx1, bx2);
  const bMaxX = Math.max(bx1, bx2);
  const bMinY = Math.min(by1, by2);
  const bMaxY = Math.max(by1, by2);
  return (
    Math.max(aMinX, bMinX) <= Math.min(aMaxX, bMaxX) + eps &&
    Math.max(aMinY, bMinY) <= Math.min(aMaxY, bMaxY) + eps
  );
}

function segmentCrossesBody(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: SheetBodyBox
): boolean {
  if (box.minX >= box.maxX || box.minY >= box.maxY) {
    return false;
  }
  const isHoriz = Math.abs(y1 - y2) <= SNAP_EPS;
  const isVert = Math.abs(x1 - x2) <= SNAP_EPS;
  if (isHoriz) {
    return (
      y1 > box.minY &&
      y1 < box.maxY &&
      Math.min(x1, x2) < box.maxX &&
      Math.max(x1, x2) > box.minX
    );
  }
  if (isVert) {
    return (
      x1 > box.minX &&
      x1 < box.maxX &&
      Math.min(y1, y2) < box.maxY &&
      Math.max(y1, y2) > box.minY
    );
  }
  return orthoBoxesOverlap(x1, y1, x2, y2, box.minX, box.minY, box.maxX, box.maxY, 0);
}

function pointInsideBody(x: number, y: number, box: SheetBodyBox): boolean {
  if (box.minX >= box.maxX || box.minY >= box.maxY) {
    return false;
  }
  return x > box.minX && x < box.maxX && y > box.minY && y < box.maxY;
}

/** 简化正交折线：去除零长度点与共线中间点 */
function simplifyOrthogonalPath(
  raw: readonly (readonly [number, number])[]
): readonly (readonly [number, number])[] {
  const dedup: [number, number][] = [];
  for (const [rx, ry] of raw) {
    const x = roundCoord(rx, 2);
    const y = roundCoord(ry, 2);
    const prev = dedup[dedup.length - 1];
    if (prev && Math.abs(prev[0] - x) <= 1e-4 && Math.abs(prev[1] - y) <= 1e-4) {
      continue;
    }
    dedup.push([x, y]);
  }
  if (dedup.length <= 2) return dedup;

  const out: [number, number][] = [dedup[0]!];
  for (let i = 1; i < dedup.length - 1; i += 1) {
    const a = out[out.length - 1]!;
    const b = dedup[i]!;
    const c = dedup[i + 1]!;
    const sameX = Math.abs(a[0] - b[0]) <= 1e-4 && Math.abs(b[0] - c[0]) <= 1e-4;
    const sameY = Math.abs(a[1] - b[1]) <= 1e-4 && Math.abs(b[1] - c[1]) <= 1e-4;
    if (sameX || sameY) continue;
    out.push(b);
  }
  out.push(dedup[dedup.length - 1]!);
  return out;
}

function isStrictlyOrthogonal(path: readonly (readonly [number, number])[]): boolean {
  if (path.length < 2) return false;
  for (let i = 0; i + 1 < path.length; i += 1) {
    const [x1, y1] = path[i]!;
    const [x2, y2] = path[i + 1]!;
    if (Math.abs(x1 - x2) > 1e-3 && Math.abs(y1 - y2) > 1e-3) {
      return false;
    }
  }
  return true;
}

function pathLength(path: readonly (readonly [number, number])[]): number {
  let len = 0;
  for (let i = 0; i + 1 < path.length; i += 1) {
    len += Math.abs(path[i + 1]![0] - path[i]![0]) + Math.abs(path[i + 1]![1] - path[i]![1]);
  }
  return len;
}

function pathScore(path: readonly (readonly [number, number])[]): number {
  const len = pathLength(path);
  const bends = Math.max(0, path.length - 2);
  return len + bends * 18;
}

function isSymmetricPassiveTwoPin(
  comp: DesignComponentSpec,
  pins: readonly DesignPinSpec[]
): boolean {
  if (pins.length !== 2) return false;
  const symUpper = comp.symbol.trim().toUpperCase();
  const refUpper = comp.ref.trim().toUpperCase();
  if (/DIODE|LED|POL|ELEC|ZENER|SCHOTTKY|TVS/.test(symUpper)) return false;
  if (
    !/^(?:R|C|L)(?:\d|[A-Z_]*\d|BOOT|IN|OUT|FF|COMP|DEC|FB)/i.test(refUpper) &&
    symUpper !== "RES" &&
    symUpper !== "CAP" &&
    symUpper !== "IND"
  ) {
    return false;
  }
  const p0 = pins[0]!;
  const p1 = pins[1]!;
  const names = `${p0.name}|${p1.name}`.toUpperCase();
  if (/(^|\|)[AK+\-](\||$)/.test(names)) return false;
  // 仅自动旋转关于原点对称的两脚件，防止改变器件视觉中心
  return Math.abs(p0.x + p1.x) <= 2 && Math.abs(p0.y + p1.y) <= 2;
}

/**
 * 纯 autoWire 模式下自动规范对称无极性两脚件（R/C/L）的旋转朝向：
 * - 去耦电容、下拉/上拉电阻、反馈分压电阻 -> 竖直摆放，高电位（电源/信号）朝上、地/低电位朝下；
 * - 功率电感与水平串联无源件 -> 水平摆放，且按对端网络平均 X 坐标对齐左进右出，杜绝“口字形大环”与交叉绕线。
 */
function autoOrientPassivePlaces(
  spec: DesignSpec,
  compByRef: ReadonlyMap<string, DesignComponentSpec>,
  declaredNetByRefPin: ReadonlyMap<string, string>,
  semanticPowerNets: ReadonlySet<string>
): readonly DesignSchPlaceSpec[] {
  if (spec.sch.wires.length > 0 || (spec.sch.flags?.length ?? 0) > 0) {
    return spec.sch.place;
  }
  const isPwrNet = (n: string | undefined): boolean =>
    Boolean(n && (semanticPowerNets.has(n.trim()) || isPowerNetName(n)));

  // 规则 0a：同一图页内竖直叠放的分压电阻对（上拉 POWER<->CTRL 与下拉 CTRL<->GND），
  // 若下拉电阻被错放在上拉电阻上方（如 R2 在 R1 上方），自动互换坐标并保证 >= 80 单位间距，避免中间 GND/POWER 旗标对撞！
  const preAdjustedPlaces: DesignSchPlaceSpec[] = spec.sch.place.map((p) => ({ ...p }));
  const preIdxByRef = new Map(preAdjustedPlaces.map((p, idx) => [p.ref, idx]));
  const resTopByCtrl = new Map<string, string[]>();
  const resBotByCtrl = new Map<string, string[]>();
  for (const p of preAdjustedPlaces) {
    const comp = compByRef.get(p.ref);
    if (!comp) continue;
    const isRes = /^R(?:\d|[A-Z_]*\d)/i.test(comp.ref) || comp.symbol.trim().toUpperCase() === "RES";
    if (!isRes) continue;
    const pins = resolveSymbolPins(comp.symbol, comp.customPins);
    if (pins.length !== 2) continue;
    const n0 = declaredNetByRefPin.get(`${comp.ref}.${pins[0]!.number}`);
    const n1 = declaredNetByRefPin.get(`${comp.ref}.${pins[1]!.number}`);
    if (!n0 || !n1) continue;
    const pwr0 = isPwrNet(n0);
    const pwr1 = isPwrNet(n1);
    const gnd0 = isGroundNet(n0);
    const gnd1 = isGroundNet(n1);
    const ctrl0 = CONTROL_PULL_NET_RE.test(n0);
    const ctrl1 = CONTROL_PULL_NET_RE.test(n1);
    const sheet = p.sheet ?? (spec.sheets?.[0] ?? "P1");
    if ((pwr0 && ctrl1) || (pwr1 && ctrl0)) {
      const ctrlNet = ctrl0 ? n0 : n1;
      const key = `${sheet}|${ctrlNet}`;
      const list = resTopByCtrl.get(key) ?? [];
      list.push(comp.ref);
      resTopByCtrl.set(key, list);
    } else if ((gnd0 && ctrl1) || (gnd1 && ctrl0)) {
      const ctrlNet = ctrl0 ? n0 : n1;
      const key = `${sheet}|${ctrlNet}`;
      const list = resBotByCtrl.get(key) ?? [];
      list.push(comp.ref);
      resBotByCtrl.set(key, list);
    }
  }
  for (const [key, topRefs] of resTopByCtrl.entries()) {
    const botRefs = resBotByCtrl.get(key);
    if (!botRefs || topRefs.length !== 1 || botRefs.length !== 1) continue;
    const topIdx = preIdxByRef.get(topRefs[0]!);
    const botIdx = preIdxByRef.get(botRefs[0]!);
    if (topIdx === undefined || botIdx === undefined) continue;
    const pTop = preAdjustedPlaces[topIdx]!;
    const pBot = preAdjustedPlaces[botIdx]!;
    // 已按功能分区时保留模块归属和指定落点，不能跨框交换上下拉电阻。
    if (spec.sch.autoPlaceGroups || pTop.sheet !== pBot.sheet) continue;
    if (Math.abs(pTop.x - pBot.x) <= 60) {
      let topX = pTop.x;
      let topY = pTop.y;
      let botX = pBot.x;
      let botY = pBot.y;
      if (botY > topY) {
        // 下拉电阻被错摆在上拉电阻上方 -> 互换位置，保证上拉在上、下拉在下
        topX = pBot.x;
        topY = pBot.y;
        botX = pTop.x;
        botY = pTop.y;
      }
      if (topY - botY < 80) {
        const midY = (topY + botY) / 2;
        topY = roundCoord(midY + 42, 0);
        botY = roundCoord(midY - 42, 0);
      }
      preAdjustedPlaces[topIdx] = { ...pTop, x: topX, y: topY };
      preAdjustedPlaces[botIdx] = { ...pBot, x: botX, y: botY };
    }
  }

  const placeByRef = new Map(preAdjustedPlaces.map((p) => [p.ref, p]));
  // 统计每个网络除某个器件外的平均 X 坐标（用于决定水平件左进右出）
  const avgNetX = (netName: string | undefined, excludeRef: string): number | undefined => {
    if (!netName) return undefined;
    const members = spec.nets[netName] ?? [];
    let sum = 0;
    let count = 0;
    for (const ep of members) {
      const ref = ep.split(".")[0];
      if (!ref || ref === excludeRef) continue;
      const pl = placeByRef.get(ref);
      if (pl) {
        sum += pl.x;
        count += 1;
      }
    }
    return count > 0 ? sum / count : undefined;
  };

  return preAdjustedPlaces.map((place) => {
    const comp = compByRef.get(place.ref);
    if (!comp) return place;
    const pins = resolveSymbolPins(comp.symbol, comp.customPins);

    // 规则 0：2 脚电源接口连接器（J*/P*/CN*）若当前旋转导致 GND 在上、电源在下，则翻转 180° 保证「电源朝上、地朝下」
    if (pins.length === 2 && /^(?:J|P|CN)\d/i.test(comp.ref)) {
      const p0 = pins[0]!;
      const p1 = pins[1]!;
      const net0 = declaredNetByRefPin.get(`${comp.ref}.${p0.number}`);
      const net1 = declaredNetByRefPin.get(`${comp.ref}.${p1.number}`);
      const isGnd0 = Boolean(net0 && isGroundNet(net0));
      const isGnd1 = Boolean(net1 && isGroundNet(net1));
      const isPwr0 = isPwrNet(net0);
      const isPwr1 = isPwrNet(net1);
      if ((isGnd0 && isPwr1) || (isGnd1 && isPwr0)) {
        const origin = sheetPoint(place.x, place.y);
        const rot = place.rotation ?? 0;
        const mirror = place.isMirror === true;
        const a0 = symbolPinToSheet(origin, sheetPoint(p0.x, p0.y), rot, mirror);
        const a1 = symbolPinToSheet(origin, sheetPoint(p1.x, p1.y), rot, mirror);
        const gndY = isGnd0 ? a0.y : a1.y;
        const pwrY = isPwr0 ? a0.y : a1.y;
        if (gndY > pwrY + 1) {
          const flippedRot = (rot + 180) % 360;
          const f0 = symbolPinToSheet(origin, sheetPoint(p0.x, p0.y), flippedRot, mirror);
          const f1 = symbolPinToSheet(origin, sheetPoint(p1.x, p1.y), flippedRot, mirror);
          const fGndY = isGnd0 ? f0.y : f1.y;
          const fPwrY = isPwr0 ? f0.y : f1.y;
          if (fPwrY > fGndY + 1) {
            return { ...place, rotation: flippedRot };
          }
        }
      }
    }

    if (!isSymmetricPassiveTwoPin(comp, pins)) return place;

    const p0 = pins[0]!;
    const p1 = pins[1]!;
    const net0 = declaredNetByRefPin.get(`${comp.ref}.${p0.number}`);
    const net1 = declaredNetByRefPin.get(`${comp.ref}.${p1.number}`);
    if (!net0 && !net1) return place;

    const isGnd0 = Boolean(net0 && isGroundNet(net0));
    const isGnd1 = Boolean(net1 && isGroundNet(net1));
    const isPwr0 = isPwrNet(net0);
    const isPwr1 = isPwrNet(net1);
    const isCtrl0 = Boolean(net0 && CONTROL_PULL_NET_RE.test(net0));
    const isCtrl1 = Boolean(net1 && CONTROL_PULL_NET_RE.test(net1));
    const isInd = /^L(?:\d|_)/i.test(comp.ref) || comp.symbol.trim().toUpperCase() === "IND";
    const isRes = /^R(?:\d|_)/i.test(comp.ref) || comp.symbol.trim().toUpperCase() === "RES";

    const origin = sheetPoint(place.x, place.y);
    const mirror = place.isMirror === true;
    const pickRotation = (
      wantVertical: boolean,
      highOrLeftIndex: 0 | 1
    ): number => {
      for (const rot of [0, 90, 180, 270]) {
        const a0 = symbolPinToSheet(origin, sheetPoint(p0.x, p0.y), rot, mirror);
        const a1 = symbolPinToSheet(origin, sheetPoint(p1.x, p1.y), rot, mirror);
        const hi = highOrLeftIndex === 0 ? a0 : a1;
        const lo = highOrLeftIndex === 0 ? a1 : a0;
        if (wantVertical) {
          if (Math.abs(hi.x - lo.x) <= 2 && hi.y > lo.y + 2) return rot;
        } else {
          if (Math.abs(hi.y - lo.y) <= 2 && hi.x < lo.x - 2) return rot;
        }
      }
      return place.rotation ?? 0;
    };

    // 规则 A：任意一脚接地（去耦电容、下拉电阻、下分压电阻）-> 竖直，非地脚朝上、地脚朝下
    if (!isInd && (isGnd0 !== isGnd1)) {
      const topIdx: 0 | 1 = isGnd0 ? 1 : 0;
      return { ...place, rotation: pickRotation(true, topIdx) };
    }

    // 规则 B：上拉电阻 / 上分压电阻 / LED 串联限流电阻（单侧接电源轨、另一侧为非电源信号，如 FB/EN/PG/LED_A）-> 竖直，电源脚朝上
    if (isRes && (isPwr0 !== isPwr1) && (isCtrl0 || isCtrl1 || (!isGnd0 && !isGnd1))) {
      const topIdx: 0 | 1 = isPwr0 ? 0 : 1;
      return { ...place, rotation: pickRotation(true, topIdx) };
    }

    // 规则 C：功率电感 L* 或水平串接信号电容/电阻（如 BOOT-SW 自举电容、SW-VOUT 电感、限流电阻）-> 水平左进右出
    if (isInd || (!isGnd0 && !isGnd1)) {
      const x0 = avgNetX(net0, comp.ref);
      const x1 = avgNetX(net1, comp.ref);
      let leftIdx: 0 | 1 = 0;
      if (x0 !== undefined && x1 !== undefined) {
        leftIdx = x0 <= x1 ? 0 : 1;
      } else if (isPwr1 && !isPwr0) {
        // 如 L1: SW -> VOUT，让 SW 在左、VOUT 在右
        leftIdx = 0;
      } else if (isPwr0 && !isPwr1) {
        leftIdx = 1;
      }
      return { ...place, rotation: pickRotation(false, leftIdx) };
    }

    return place;
  });
}

/** 构造点到点的多通道正交候选路径（直连 / L 形 / 外引 Z 形 / 绕框 C 形） */
function buildOrthogonalCandidates(
  a: PinRecord,
  b: PinRecord
): (readonly (readonly [number, number])[])[] {
  const candidates: (readonly (readonly [number, number])[])[] = [];
  const push = (pts: readonly (readonly [number, number])[]): void => {
    const simp = simplifyOrthogonalPath(pts);
    if (simp.length >= 2 && isStrictlyOrthogonal(simp)) {
      candidates.push(simp);
    }
  };

  // 1. 直线或经典 L 形
  if (Math.abs(a.x - b.x) <= SNAP_EPS || Math.abs(a.y - b.y) <= SNAP_EPS) {
    push([
      [a.x, a.y],
      [b.x, b.y]
    ]);
  } else {
    push([
      [a.x, a.y],
      [b.x, a.y],
      [b.x, b.y]
    ]);
    push([
      [a.x, a.y],
      [a.x, b.y],
      [b.x, b.y]
    ]);
  }

  // 2. 引脚外引逃逸 + 中间/偏移通道 Z 形与绕框 C 形
  const leadLengths = [15, 25, 10];
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  const midX = Math.round((a.x + b.x) / 10) * 5;
  const midY = Math.round((a.y + b.y) / 10) * 5;

  const channelXs = [
    midX,
    midX - 20,
    midX + 20,
    midX - 45,
    midX + 45,
    minX - 25,
    maxX + 25,
    minX - 55,
    maxX + 55
  ];
  const channelYs = [
    midY,
    midY - 20,
    midY + 20,
    midY - 45,
    midY + 45,
    maxY + 25,
    minY - 25,
    maxY + 55,
    minY - 55
  ];

  for (const lead of leadLengths) {
    const ax = roundCoord(a.x + a.outwardX * lead, 2);
    const ay = roundCoord(a.y + a.outwardY * lead, 2);
    const bx = roundCoord(b.x + b.outwardX * lead, 2);
    const by = roundCoord(b.y + b.outwardY * lead, 2);

    // 直接 L 连接外引点
    push([
      [a.x, a.y],
      [ax, ay],
      [bx, ay],
      [bx, by],
      [b.x, b.y]
    ]);
    push([
      [a.x, a.y],
      [ax, ay],
      [ax, by],
      [bx, by],
      [b.x, b.y]
    ]);

    // 竖直通道 Z/C 路径（适合水平外引引脚）
    for (const cx of channelXs) {
      push([
        [a.x, a.y],
        [ax, ay],
        [cx, ay],
        [cx, by],
        [bx, by],
        [b.x, b.y]
      ]);
    }
    // 水平通道 Z/C 路径（适合垂直或绕上下边框）
    for (const cy of channelYs) {
      push([
        [a.x, a.y],
        [ax, ay],
        [ax, cy],
        [bx, cy],
        [bx, by],
        [b.x, b.y]
      ]);
    }
  }

  return candidates;
}

/** 根据外引方向确定网络端口旗标朝向（尖端接导线，文字体背离导线向外展开） */
function portRotationForDirection(dx: number, dy: number): number {
  if (dx < 0) return 180;
  if (dy > 0) return 90;
  if (dy < 0) return 270;
  return 0;
}

/** 计算同页引脚集的 Prim 最小生成树边列表 */
function buildMstEdges(pins: readonly PinRecord[]): readonly (readonly [number, number, number])[] {
  const n = pins.length;
  if (n <= 1) return [];
  const inTree = new Array<boolean>(n).fill(false);
  inTree[0] = true;
  const edges: [number, number, number][] = [];

  for (let step = 1; step < n; step += 1) {
    let bestU = -1;
    let bestV = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let u = 0; u < n; u += 1) {
      if (!inTree[u]) continue;
      for (let v = 0; v < n; v += 1) {
        if (inTree[v]) continue;
        const dist = Math.abs(pins[u]!.x - pins[v]!.x) + Math.abs(pins[u]!.y - pins[v]!.y);
        if (dist < bestDist) {
          bestDist = dist;
          bestU = u;
          bestV = v;
        }
      }
    }
    if (bestU < 0 || bestV < 0) break;
    inTree[bestV] = true;
    edges.push([bestU, bestV, bestDist]);
  }
  return edges;
}

class LocalUf {
  private readonly parent: number[];
  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }
  find(i: number): number {
    let cur = i;
    while (this.parent[cur] !== cur) {
      cur = this.parent[cur]!;
    }
    this.parent[i] = cur;
    return cur;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[ra] = rb;
  }
}

/**
 * 若 `spec.sch.autoWire === true`，返回自动补齐无碰撞原理图正交连线与网络旗标的新 `DesignSpec`；
 * 否则原样返回。
 */
export function autoWireSchematic(spec: DesignSpec): DesignSpec {
  if (spec.sch.autoWire !== true) {
    return spec;
  }

  const defaultSheet = spec.sheets?.[0] ?? "P1";
  const compByRef = new Map(spec.components.map((c) => [c.ref, c]));

  // 反查每个 REF.PIN 的声明网络名
  const declaredNetByRefPin = new Map<string, string>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    for (const ep of members) {
      if (!declaredNetByRefPin.has(ep)) {
        declaredNetByRefPin.set(ep, netName);
      }
    }
  }

  // 纯 autoWire 模式下自动规范对称两脚无源器件（R/C/L）旋转朝向（电容/分压电阻竖直、电感水平）
  const semanticPowerNets = collectSemanticPowerNets(spec);
  const orientedPlaces = autoOrientPassivePlaces(spec, compByRef, declaredNetByRefPin, semanticPowerNets);

  // 解析全部已放置元件的引脚坐标、外引方向与内缩包围盒
  const pinByKey = new Map<string, PinRecord>();
  const pinsBySheet = new Map<string, PinRecord[]>();
  const bodiesBySheet = new Map<string, SheetBodyBox[]>();
  /** 自动连线找不到无碰撞出线位置而未放置旗标的引脚（由连通性预检按断路报出） */
  const unresolved: string[] = [];

  for (const place of orientedPlaces) {
    const comp = compByRef.get(place.ref);
    if (!comp) continue;
    const sheet = place.sheet ?? defaultSheet;
    const symPins = resolveSymbolPins(comp.symbol, comp.customPins);
    const origin = sheetPoint(place.x, place.y);
    const rot = place.rotation ?? 0;
    const mirror = place.isMirror === true;

    const absPins = symPins.map((p) => ({
      spec: p,
      abs: symbolPinToSheet(origin, sheetPoint(p.x, p.y), rot, mirror)
    }));
    const bbox: BoundingBox2D = computeBBox(
      absPins.map((a) => a.abs),
      origin
    );
    const midX = (bbox.minX + bbox.maxX) / 2;
    const midY = (bbox.minY + bbox.maxY) / 2;

    const pinXs = absPins.map((a) => a.abs.x);
    const pinYs = absPins.map((a) => a.abs.y);
    const allPinsSameX =
      absPins.length >= 2 && Math.max(...pinXs) - Math.min(...pinXs) <= 1 && Math.abs(pinXs[0]! - origin.x) > 1;
    const allPinsSameY =
      absPins.length >= 2 && Math.max(...pinYs) - Math.min(...pinYs) <= 1 && Math.abs(pinYs[0]! - origin.y) > 1;

    const sheetBodies = bodiesBySheet.get(sheet) ?? [];
    if (comp.symbolBBox) {
      sheetBodies.push({ sheet, ref: comp.ref, ...symbolBoxOnSheet(comp.symbolBBox, place) });
    } else if (allPinsSameX) {
      // 单侧排针/接线端子（如 J1/J2）：将引脚背侧的矩形外壳区域纳入障碍盒，避免旗标与导线压住端子本体
      const pinX = pinXs[0]!;
      const bodyDirX = pinX >= origin.x ? -1 : 1;
      const bodyEndX = origin.x + bodyDirX * 16;
      sheetBodies.push({
        sheet,
        ref: comp.ref,
        minX: roundCoord(Math.min(origin.x, bodyEndX)),
        minY: roundCoord(Math.min(...pinYs) - 5),
        maxX: roundCoord(Math.max(origin.x, bodyEndX)),
        maxY: roundCoord(Math.max(...pinYs) + 5)
      });
    } else if (allPinsSameY) {
      const pinY = pinYs[0]!;
      const bodyDirY = pinY >= origin.y ? -1 : 1;
      const bodyEndY = origin.y + bodyDirY * 16;
      sheetBodies.push({
        sheet,
        ref: comp.ref,
        minX: roundCoord(Math.min(...pinXs) - 5),
        minY: roundCoord(Math.min(origin.y, bodyEndY)),
        maxX: roundCoord(Math.max(...pinXs) + 5),
        maxY: roundCoord(Math.max(origin.y, bodyEndY))
      });
    } else if (absPins.length === 2 && ((bbox.maxX - bbox.minX > 10 && bbox.maxY - bbox.minY <= 1) ||
        (bbox.maxY - bbox.minY > 10 && bbox.maxX - bbox.minX <= 1))) {
      // 两脚件引脚共线时包围盒厚度为零，仍要避开中间的器件本体。
      const vertical = bbox.maxX - bbox.minX <= 1;
      sheetBodies.push({
        sheet, ref: comp.ref,
        minX: vertical ? midX - 6 : bbox.minX + 5, maxX: vertical ? midX + 6 : bbox.maxX - 5,
        minY: vertical ? bbox.minY + 5 : midY - 6, maxY: vertical ? bbox.maxY - 5 : midY + 6
      });
    } else if (bbox.maxX - bbox.minX > 10 && bbox.maxY - bbox.minY > 10) {
      sheetBodies.push({
        sheet,
        ref: comp.ref,
        minX: roundCoord(bbox.minX + 4),
        minY: roundCoord(bbox.minY + 4),
        maxX: roundCoord(bbox.maxX - 4),
        maxY: roundCoord(bbox.maxY - 4)
      });
    }
    bodiesBySheet.set(sheet, sheetBodies);

    const sheetPins = pinsBySheet.get(sheet) ?? [];
    for (const { spec: pSpec, abs } of absPins) {
      const dx = abs.x - midX;
      const dy = abs.y - midY;
      // 引脚位于引脚包围盒左右边缘（如连接器左右两列、IC 左右侧引脚）时一律按水平引脚处理：
      // 仅按“离中心哪个方向更远”判断会把又高又窄的连接器上远离中心的引脚误判为竖直引脚，
      // 使出线方向沿引脚列指向相邻引脚。
      const onXEdge =
        bbox.maxX - bbox.minX > 10 &&
        (Math.abs(abs.x - bbox.minX) <= 1 || Math.abs(abs.x - bbox.maxX) <= 1);
      let outwardX = 0;
      let outwardY = 0;
      const pinRot = typeof pSpec.rotation === "number" && Number.isFinite(pSpec.rotation)
        ? normalizeAngleDeg(pSpec.rotation)
        : undefined;
      if (pinRot === 0 || pinRot === 90 || pinRot === 180 || pinRot === 270) {
        const lx = pinRot === 0 ? 1 : pinRot === 180 ? -1 : 0;
        const ly = pinRot === 90 ? 1 : pinRot === 270 ? -1 : 0;
        let dir = rotateCcw2D(mirror ? -lx : lx, ly, rot);
        // 嘉立创官方 .esch2 符号的 PIN.rotation 指向元件本体内部（从端点指向中心）；若点积为负则取反为真实向外方向，杜绝反穿绕线与标签压体
        if (dir.x * dx + dir.y * dy < -0.5) {
          dir = { x: -dir.x, y: -dir.y };
        }
        outwardX = Math.abs(dir.x) >= Math.abs(dir.y) ? (dir.x >= 0 ? 1 : -1) : 0;
        outwardY = outwardX === 0 ? (dir.y >= 0 ? 1 : -1) : 0;
      } else if (allPinsSameX) {
        outwardX = abs.x >= origin.x ? 1 : -1;
      } else if (allPinsSameY) {
        outwardY = abs.y >= origin.y ? 1 : -1;
      } else if (onXEdge && Math.abs(dx) > 1) {
        outwardX = dx >= 0 ? 1 : -1;
      } else if (Math.abs(dx) >= Math.abs(dy)) {
        outwardX = dx >= 0 ? 1 : -1;
      } else {
        outwardY = dy >= 0 ? 1 : -1;
      }
      const key = `${comp.ref}.${pSpec.number}`;
      // 同一引脚列（或行）上 15 单位内还有其他引脚时视为密集：相邻引脚的出线与旗标都需要这块空间，
      // 异网导线不得贴着引脚列平行穿过，否则会把相邻引脚的出线通道整个封死。
      const dense =
        absPins.some(
          (other) =>
            other.spec.number !== pSpec.number &&
            Math.abs(other.abs.x - abs.x) <= 1 &&
            Math.abs(other.abs.y - abs.y) <= 15
        ) ||
        absPins.some(
          (other) =>
            other.spec.number !== pSpec.number &&
            Math.abs(other.abs.y - abs.y) <= 1 &&
            Math.abs(other.abs.x - abs.x) <= 15
        );
      const corridorAhead = dense ? DENSE_PIN_CORRIDOR_AHEAD : PIN_CORRIDOR_AHEAD;
      const rec: PinRecord = {
        key,
        ref: comp.ref,
        pin: pSpec.number,
        sheet,
        x: abs.x,
        y: abs.y,
        outwardX,
        outwardY,
        corridorAhead,
        declaredNet: declaredNetByRefPin.get(key)
      };
      pinByKey.set(key, rec);
      sheetPins.push(rec);
    }
    pinsBySheet.set(sheet, sheetPins);
  }

  const wires: DesignSchWireSpec[] = [...spec.sch.wires];
  const flags: DesignSchFlagSpec[] = [...(spec.sch.flags ?? [])];
  const occupiedSegs: OccupiedSeg[] = [];
  const occupiedFlags: OccupiedFlag[] = [];

  for (const w of wires) {
    const sheet = w.sheet ?? defaultSheet;
    for (let i = 0; i + 1 < w.points.length; i += 1) {
      const [x1, y1] = w.points[i]!;
      const [x2, y2] = w.points[i + 1]!;
      occupiedSegs.push({ sheet, net: w.net, x1, y1, x2, y2 });
    }
  }
  for (const f of flags) {
    occupiedFlags.push({ sheet: f.sheet ?? defaultSheet, net: f.net, x: f.x, y: f.y });
  }

  const isPinAlreadyAttached = (pin: PinRecord, netName: string): boolean => {
    for (const f of occupiedFlags) {
      if (f.sheet === pin.sheet && f.net === netName && Math.hypot(f.x - pin.x, f.y - pin.y) <= SNAP_EPS) {
        return true;
      }
    }
    for (const s of occupiedSegs) {
      if (s.sheet === pin.sheet && pointOnSegment(pin.x, pin.y, s.x1, s.y1, s.x2, s.y2)) {
        return true;
      }
    }
    return false;
  };

  // 部分立创符号（如 MSK12C02、SS-12F15、SS12D00 等拨动开关）的 symbolBBox 包含图形外弧或文字框，
  // 导致引脚端点本身落在自身 symbolBBox 内。允许从该引脚沿非反向出线并最终离开自身本体框的首段穿过。
  const segmentExitsOwnBody = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    box: SheetBodyBox,
    escapePin?: PinRecord
  ): boolean => {
    if (!escapePin || box.ref !== escapePin.ref) return false;
    if (!pointInsideBody(escapePin.x, escapePin.y, box)) return false;
    const fromStart = Math.hypot(x1 - escapePin.x, y1 - escapePin.y) <= SNAP_EPS;
    const fromEnd = Math.hypot(x2 - escapePin.x, y2 - escapePin.y) <= SNAP_EPS;
    if (!fromStart && !fromEnd) return false;
    const ox = fromStart ? x2 : x1;
    const oy = fromStart ? y2 : y1;
    if (pointInsideBody(ox, oy, box)) return false;
    return (ox - escapePin.x) * escapePin.outwardX + (oy - escapePin.y) * escapePin.outwardY >= 0;
  };

  const canPlaceSegment = (
    sheet: string,
    netName: string,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    escapePin?: PinRecord
  ): boolean => {
    for (const box of bodiesBySheet.get(sheet) ?? []) {
      if (segmentCrossesBody(x1, y1, x2, y2, box) && !segmentExitsOwnBody(x1, y1, x2, y2, box, escapePin)) {
        return false;
      }
    }
    for (const p of pinsBySheet.get(sheet) ?? []) {
      if (p.declaredNet === netName) continue;
      if (pointOnSegment(p.x, p.y, x1, y1, x2, y2)) {
        return false;
      }
      // 保护多脚 IC 水平引脚前端 24 单位（240 mil）出线走廊，防止相邻信号竖线（如 SW 下引线）贴死 U1.1 GND / U1.3 VIN 的外引空间
      if (
        Math.abs(x1 - x2) <= SNAP_EPS &&
        p.outwardX !== 0 &&
        p.outwardY === 0 &&
        p.y >= Math.min(y1, y2) - 2 &&
        p.y <= Math.max(y1, y2) + 2
      ) {
        const ahead = (x1 - p.x) * p.outwardX;
        if (ahead >= -1 && ahead <= p.corridorAhead) {
          return false;
        }
      }
    }
    for (const s of occupiedSegs) {
      if (s.sheet !== sheet || s.net === netName) continue;
      if (orthoBoxesOverlap(x1, y1, x2, y2, s.x1, s.y1, s.x2, s.y2, SNAP_EPS)) {
        return false;
      }
    }
    for (const f of occupiedFlags) {
      if (f.sheet !== sheet || f.net === netName) continue;
      if (pointOnSegment(f.x, f.y, x1, y1, x2, y2)) {
        return false;
      }
    }
    for (const ob of occupiedFlagBoxes) {
      if (ob.sheet !== sheet || ob.box.ref === netName) continue;
      if (segmentCrossesBody(x1, y1, x2, y2, ob.box)) {
        return false;
      }
    }
    return true;
  };

  const canPlacePath = (
    sheet: string,
    netName: string,
    path: readonly (readonly [number, number])[],
    startPin?: PinRecord,
    endPin?: PinRecord
  ): boolean => {
    for (let i = 0; i + 1 < path.length; i += 1) {
      const [x1, y1] = path[i]!;
      const [x2, y2] = path[i + 1]!;
      const escape = i === 0 ? startPin : i + 2 === path.length ? endPin : undefined;
      if (!canPlaceSegment(sheet, netName, x1, y1, x2, y2, escape)) {
        return false;
      }
    }
    return true;
  };

  const crossSheetNets = new Set<string>();
  const flagTextBox = (
    kind: "ground" | "power" | "port",
    fx: number,
    fy: number,
    rot: number,
    netName: string
  ): SheetBodyBox => {
    const textW = Math.max(30, Math.min(92, netName.length * 6.5 + 10));
    if (kind === "power") {
      return { sheet: "", ref: netName, minX: fx - textW / 2, minY: fy + 2, maxX: fx + textW / 2, maxY: fy + 28 };
    }
    if (kind === "ground") {
      return { sheet: "", ref: netName, minX: fx - 16, minY: fy - 16, maxX: fx + 16, maxY: fy - 2 };
    }
    const r = ((rot % 360) + 360) % 360;
    // 多页工程里的同页信号也写作 NetLabel，不占用跨页端口的菱形空间。
    if (!crossSheetNets.has(netName)) {
      return { sheet: "", ref: netName, minX: fx - (r === 180 ? textW : 0),
        maxX: fx + (r === 180 ? 0 : textW), minY: fy - 2, maxY: fy + 10 };
    }
    if (r === 180) {
      return { sheet: "", ref: netName, minX: fx - 34 - textW, minY: fy - 8, maxX: fx, maxY: fy + 8 };
    }
    if (r === 90) {
      return { sheet: "", ref: netName, minX: fx - 10, minY: fy + 2, maxX: fx + 18 + textW, maxY: fy + 32 };
    }
    if (r === 270) {
      return { sheet: "", ref: netName, minX: fx - 10, minY: fy - 32, maxX: fx + 18 + textW, maxY: fy - 2 };
    }
    return { sheet: "", ref: netName, minX: fx + 2, minY: fy - 8, maxX: fx + 34 + textW, maxY: fy + 8 };
  };

  const occupiedFlagBoxes: { readonly sheet: string; readonly box: SheetBodyBox }[] = [];

  const boxesOverlapStrict = (a: SheetBodyBox, b: SheetBodyBox): boolean =>
    a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;

  const canPlaceFlag = (
    sheet: string,
    netName: string,
    fx: number,
    fy: number,
    minSpacingFromAnyFlag: number,
    kind?: "ground" | "power" | "port",
    rot = 0,
    enclosingBox?: DesignSchGroupBoxSpec
  ): boolean => {
    for (const box of bodiesBySheet.get(sheet) ?? []) {
      if (pointInsideBody(fx, fy, box)) {
        return false;
      }
    }
    for (const p of pinsBySheet.get(sheet) ?? []) {
      if (p.declaredNet === netName) continue;
      if (Math.hypot(p.x - fx, p.y - fy) <= SNAP_EPS) {
        return false;
      }
    }
    for (const s of occupiedSegs) {
      if (s.sheet !== sheet || s.net === netName) continue;
      if (pointOnSegment(fx, fy, s.x1, s.y1, s.x2, s.y2)) {
        return false;
      }
    }
    for (const f of occupiedFlags) {
      if (f.sheet !== sheet) continue;
      const dist = Math.hypot(f.x - fx, f.y - fy);
      if (f.net !== netName && dist <= SNAP_EPS) {
        return false;
      }
      if (dist < minSpacingFromAnyFlag) {
        return false;
      }
    }
    if (kind) {
      const fBox = flagTextBox(kind, fx, fy, rot, netName);
      // 严守 A4 图框内界与右下角标题栏禁区，杜绝网络标签/电源符号穿出图框
      if (minSpacingFromAnyFlag >= 5 || spec.sch.autoPlaceGroups?.length) {
        if (fBox.minX < 43 || fBox.maxX > 1122 || fBox.minY < 43 || fBox.maxY > 780) {
          return false;
        }
        if (fBox.maxX > 455 && fBox.minY < 200) {
          return false;
        }
      }
      if (enclosingBox) {
        const topReserve = enclosingBox.title ? 16 : 3;
        if (
          fBox.minX < enclosingBox.x + 3 ||
          fBox.maxX > enclosingBox.x + enclosingBox.width - 3 ||
          fBox.minY < enclosingBox.y + 3 ||
          fBox.maxY > enclosingBox.y + enclosingBox.height - topReserve
        ) {
          return false;
        }
      }
      for (const body of bodiesBySheet.get(sheet) ?? []) {
        if (boxesOverlapStrict(fBox, body)) {
          return false;
        }
      }
      for (const ob of occupiedFlagBoxes) {
        if (ob.sheet === sheet && boxesOverlapStrict(fBox, ob.box)) return false;
      }
      if (minSpacingFromAnyFlag >= 5) {
        for (const s of occupiedSegs) {
          if (s.sheet !== sheet) continue;
          // 异网导线绝不可穿过旗标区；同网导线也不允许穿过旗标文字区（除非恰好在锚点 (fx,fy) 接入）
          const touchesAnchor =
            s.net === netName &&
            (Math.hypot(s.x1 - fx, s.y1 - fy) <= SNAP_EPS || Math.hypot(s.x2 - fx, s.y2 - fy) <= SNAP_EPS);
          if (touchesAnchor) continue;
          if (segmentCrossesBody(s.x1, s.y1, s.x2, s.y2, fBox)) {
            return false;
          }
        }
      }
    }
    return true;
  };

  const addWire = (sheet: string, netName: string, points: readonly (readonly [number, number])[]): void => {
    const simplified = simplifyOrthogonalPath(points);
    if (simplified.length < 2) return;
    wires.push({ sheet, net: netName, points: simplified });
    for (let i = 0; i + 1 < simplified.length; i += 1) {
      const [x1, y1] = simplified[i]!;
      const [x2, y2] = simplified[i + 1]!;
      occupiedSegs.push({ sheet, net: netName, x1, y1, x2, y2 });
    }
  };

  const addFlag = (
    sheet: string,
    kind: "ground" | "power" | "port",
    netName: string,
    x: number,
    y: number,
    rotation = 0
  ): void => {
    const rx = roundCoord(x, 2);
    const ry = roundCoord(y, 2);
    flags.push({ sheet, kind, net: netName, x: rx, y: ry, rotation });
    occupiedFlags.push({ sheet, net: netName, x: rx, y: ry });
    occupiedFlagBoxes.push({ sheet, box: flagTextBox(kind, rx, ry, rotation, netName) });
  };

  /** 在两点之间寻找最短无碰撞正交折线（拒绝过度绕远与绕大圈路径） */
  const routeOrthogonalPair = (
    sheet: string,
    netName: string,
    a: PinRecord,
    b: PinRecord,
    options?: { readonly maxLengthRatio?: number; readonly maxBends?: number }
  ): readonly (readonly [number, number])[] | null => {
    const candidates = buildOrthogonalCandidates(a, b);
    const manhattan = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
    const maxRatio = options?.maxLengthRatio ?? 2.2;
    const maxBends = options?.maxBends ?? 5;
    let best: readonly (readonly [number, number])[] | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const cand of candidates) {
      const bends = Math.max(0, cand.length - 2);
      if (bends > maxBends) continue;
      // 禁止沿 IC 顶/底引脚行反向穿过符号，也不从电阻本体一侧折返。
      const exits = (p: PinRecord, q: readonly [number, number]) =>
        (q[0] - p.x) * p.outwardX + (q[1] - p.y) * p.outwardY >= 0;
      if (cand.length < 2 || !exits(a, cand[1]!) || !exits(b, cand[cand.length - 2]!)) continue;
      const len = pathLength(cand);
      if (manhattan >= 30 && len > Math.max(manhattan * maxRatio, manhattan + 120)) continue;
      const sc = pathScore(cand);
      if (sc >= bestScore) continue;
      if (canPlacePath(sheet, netName, cand, a, b)) {
        best = cand;
        bestScore = sc;
      }
    }
    return best;
  };

  const ownerBoxByRef = new Map<string, DesignSchGroupBoxSpec>();
  if (spec.sch.groups?.length) {
    for (const pl of orientedPlaces) {
      const plSheet = pl.sheet ?? defaultSheet;
      const matchedBox = spec.sch.groups.find(
        (b) =>
          b.sheet === plSheet &&
          pl.x >= b.x - 5 &&
          pl.x <= b.x + b.width + 5 &&
          pl.y >= b.y - 5 &&
          pl.y <= b.y + b.height + 5
      );
      if (matchedBox) ownerBoxByRef.set(pl.ref, matchedBox);
    }
  }

  /** 为单个引脚（或组代表引脚）附着标准电源向上 / 地向下 / 端口外指旗标（强制留足引出线并错开相邻引脚，且严格收敛于所属模块框内） */
  const attachStandardFlag = (
    p: PinRecord,
    kind: "ground" | "power" | "port",
    netName: string
  ): void => {
    const ownerBox = ownerBoxByRef.get(p.ref);
    // Power 优先引出后向上（+Y），Ground 优先引出后向下（-Y），Port 优先沿外引方向水平错开展开
    if (kind === "power" || kind === "ground") {
      const prefY = kind === "power" ? 1 : -1;
      for (const spacing of [16, 10, 5, 2]) {
        const boxGuard = spacing >= 10 ? ownerBox : undefined;
        // 策略 A：仅当引脚本身严格垂直引出且方向一致时，直接垂直延伸 >= 15 单位，形成清晰电源/地引线
        // （水平引脚 outwardY === 0 绝不走策略 A，避免在多脚 IC 侧边贴着其他引脚竖直穿越）
        if (p.outwardY === prefY) {
          for (const vLen of [15, 20, 25, 30, 40, 10]) {
            const fx = p.x;
            const fy = roundCoord(p.y + prefY * vLen, 2);
            const path: readonly (readonly [number, number])[] = [
              [p.x, p.y],
              [fx, fy]
            ];
            if (
              canPlacePath(p.sheet, netName, path, p) &&
              canPlaceFlag(p.sheet, netName, fx, fy, spacing, kind, 0, boxGuard)
            ) {
              addWire(p.sheet, netName, path);
              addFlag(p.sheet, kind, netName, fx, fy, 0);
              return;
            }
          }
        }
        // 策略 B：水平引出引脚先沿水平外引 15/20/30/40/50/10，再垂直向上(Power)/向下(Ground) 15/25/35/10，形成专业阶梯 L 形电源/地引线
        if (p.outwardX !== 0) {
          for (const hLen of [15, 20, 30, 40, 50, 65, 10]) {
            for (const vLen of [15, 25, 35, 10]) {
              const mx = roundCoord(p.x + p.outwardX * hLen, 2);
              const fy = roundCoord(p.y + prefY * vLen, 2);
              const path: readonly (readonly [number, number])[] = [
                [p.x, p.y],
                [mx, p.y],
                [mx, fy]
              ];
              if (
                canPlacePath(p.sheet, netName, path, p) &&
                canPlaceFlag(p.sheet, netName, mx, fy, spacing, kind, 0, boxGuard)
              ) {
                addWire(p.sheet, netName, path);
                addFlag(p.sheet, kind, netName, mx, fy, 0);
                return;
              }
            }
          }
        }
        // 策略 B2：垂直引出引脚（尤其是同排多脚开关/连接器，或反向的电源/地脚）先沿引脚外引方向垂直逃逸出引脚排与本体框，再水平错开并朝标准方向折出旗标
        if (p.outwardX === 0 && p.outwardY !== 0) {
          for (const vOut of [15, 20, 25, 35, 45]) {
            const my = roundCoord(p.y + p.outwardY * vOut, 2);
            for (const dirX of [-1, 1]) {
              for (const hLen of [20, 30, 45, 60, 15]) {
                const mx = roundCoord(p.x + dirX * hLen, 2);
                const fy = roundCoord(my + prefY * 15, 2);
                const path: readonly (readonly [number, number])[] = [
                  [p.x, p.y],
                  [p.x, my],
                  [mx, my],
                  [mx, fy]
                ];
                if (
                  canPlacePath(p.sheet, netName, path, p) &&
                  canPlaceFlag(p.sheet, netName, mx, fy, spacing, kind, 0, boxGuard)
                ) {
                  addWire(p.sheet, netName, path);
                  addFlag(p.sheet, kind, netName, mx, fy, 0);
                  return;
                }
              }
            }
          }
        }
        // 策略 C：当直接上/下引线被相邻信号线（如 SW 紧邻 U1.1 GND / U1.3 VIN）阻挡时，
        // 先短距水平外引（10/15/25/35），再向空旷侧错层后折回正方向短引线，始终保持 Power 朝上、Ground 朝下且不压引脚与本体！
        const outDirX = p.outwardX !== 0 ? p.outwardX : 1;
        for (const h1 of [10, 15, 25, 35]) {
          const mx1 = roundCoord(p.x + outDirX * h1, 2);
          for (const vShift of [-prefY * 25, -prefY * 40, -prefY * 55, prefY * 30, prefY * 45]) {
            const my = roundCoord(p.y + vShift, 2);
            for (const stepDirX of [outDirX, -outDirX]) {
              for (const h2 of [15, 25, 10]) {
                const fx = roundCoord(mx1 + stepDirX * h2, 2);
                const fy = roundCoord(my + prefY * 10, 2);
                const path: readonly (readonly [number, number])[] = [
                  [p.x, p.y],
                  [mx1, p.y],
                  [mx1, my],
                  [fx, my],
                  [fx, fy]
                ];
                if (
                  canPlacePath(p.sheet, netName, path, p) &&
                  canPlaceFlag(p.sheet, netName, fx, fy, spacing, kind, 0, boxGuard)
                ) {
                  addWire(p.sheet, netName, path);
                  addFlag(p.sheet, kind, netName, fx, fy, 0);
                  return;
                }
              }
            }
          }
        }
      }
    }

    // 通用多方向无冲突外引回退：
    // - port 类型强制优先水平左右引出 + 水平阶梯 L 形逃逸，仅当水平方向全部受阻时才回退竖直端口；
    // - power(rot=0 朝上) 严禁从上方竖直向下 [0,-1] 接入，ground(rot=0 朝下) 严禁从下方竖直向上 [0,+1] 接入（杜绝旗标倒插回引脚/本体）。
    const horizPortDirs: readonly (readonly [number, number, readonly number[]])[] =
      p.outwardX !== 0
        ? [
            [p.outwardX, 0, [30, 40, 50, 60, 25, 20, 15, 10]]
          ]
        : [
            [1, 0, [30, 40, 50, 60, 25, 20, 15, 10]],
            [-1, 0, [30, 40, 50, 60, 25, 20, 15, 10]]
          ];
    const vertPortDirs: readonly (readonly [number, number, readonly number[]])[] = [
      [0, 1, [30, 40, 25]],
      [0, -1, [30, 40, 25]]
    ];
    const safePowerGroundDirs: readonly (readonly [number, number, readonly number[]])[] =
      kind === "power"
        ? [
            [p.outwardX !== 0 ? p.outwardX : 1, 0, [25, 35, 45, 60, 75, 90, 105, 20, 15]],
            [p.outwardX !== 0 ? -p.outwardX : -1, 0, [25, 35, 20]],
            [0, 1, [25, 35, 20, 15]]
          ]
        : [
            [p.outwardX !== 0 ? p.outwardX : 1, 0, [25, 35, 45, 20, 15]],
            [p.outwardX !== 0 ? -p.outwardX : -1, 0, [25, 35, 20]],
            [0, -1, [25, 35, 20, 15]]
          ];

    for (const spacing of [16, 10, 5, 1]) {
      const boxGuard = spacing >= 10 ? ownerBox : undefined;
      const primaryDirs = kind === "port" ? horizPortDirs : safePowerGroundDirs;
      for (const [dx, dy, lengths] of primaryDirs) {
        if (dx * p.outwardX + dy * p.outwardY < 0) continue;
        const rot = kind === "port" ? portRotationForDirection(dx, dy) : 0;
        for (const len of lengths) {
          const sx = roundCoord(p.x + dx * len, 2);
          const sy = roundCoord(p.y + dy * len, 2);
          if (
            canPlaceSegment(p.sheet, netName, p.x, p.y, sx, sy, p) &&
            canPlaceFlag(p.sheet, netName, sx, sy, spacing, kind, rot, boxGuard)
          ) {
            addWire(p.sheet, netName, [
              [p.x, p.y],
              [sx, sy]
            ]);
            addFlag(p.sheet, kind, netName, sx, sy, rot);
            return;
          }
        }
      }

      // Port 阶梯 L 形水平外引逃逸（优先于竖直端口！）：绕开相邻密集引脚或垂线（如 BOOT 线前方的 FB/EN），保持端口水平可读
      if (kind === "port") {
        // 垂直引出引脚（如顶部/底部同排多脚开关）优先先垂直外引出引脚排与自身本体框，再水平放可读 NetLabel
        if (p.outwardX === 0 && p.outwardY !== 0) {
          for (const v1 of [15, 20, 30, 40, 50]) {
            const my = roundCoord(p.y + p.outwardY * v1, 2);
            for (const portDirX of [1, -1]) {
              const portRot = portRotationForDirection(portDirX, 0);
              for (const hOut of [15, 25, 35, 10]) {
                const fx = roundCoord(p.x + portDirX * hOut, 2);
                const path: readonly (readonly [number, number])[] = [
                  [p.x, p.y],
                  [p.x, my],
                  [fx, my]
                ];
                if (
                  canPlacePath(p.sheet, netName, path, p) &&
                  canPlaceFlag(p.sheet, netName, fx, my, spacing, kind, portRot, boxGuard)
                ) {
                  addWire(p.sheet, netName, path);
                  addFlag(p.sheet, kind, netName, fx, my, portRot);
                  return;
                }
              }
            }
          }
        }
        const primaryOutX = p.outwardX !== 0 ? p.outwardX : 1;
        for (const portDirX of [primaryOutX, -primaryOutX]) {
          const portRot = portRotationForDirection(portDirX, 0);
          for (const h1 of [10, 15, 25, 35]) {
            const mx = roundCoord(p.x + primaryOutX * h1, 2);
            for (const vShift of [-25, 25, -40, 40, -55, 55, -15, 15]) {
              const my = roundCoord(p.y + vShift, 2);
              const fx = roundCoord(mx + portDirX * 15, 2);
              const path: readonly (readonly [number, number])[] = [
                [p.x, p.y],
                [mx, p.y],
                [mx, my],
                [fx, my]
              ];
              if (
                canPlacePath(p.sheet, netName, path, p) &&
                canPlaceFlag(p.sheet, netName, fx, my, spacing, kind, portRot, boxGuard)
              ) {
                addWire(p.sheet, netName, path);
                addFlag(p.sheet, kind, netName, fx, my, portRot);
                return;
              }
            }
          }
        }

        // 仅当全部水平外引与水平阶梯方案均被阻挡时，才回退竖直端口
        for (const [dx, dy, lengths] of vertPortDirs) {
          const rot = portRotationForDirection(dx, dy);
          for (const len of lengths) {
            const sx = roundCoord(p.x + dx * len, 2);
            const sy = roundCoord(p.y + dy * len, 2);
            if (
              canPlaceSegment(p.sheet, netName, p.x, p.y, sx, sy, p) &&
              canPlaceFlag(p.sheet, netName, sx, sy, spacing, kind, rot, boxGuard)
            ) {
              addWire(p.sheet, netName, [
                [p.x, p.y],
                [sx, sy]
              ]);
              addFlag(p.sheet, kind, netName, sx, sy, rot);
              return;
            }
          }
        }
      }
    }

    // 极限兜底：严禁在 (p.x, p.y) 零长度贴脚放置（嘉立创客户端会触发 fatalError OVERLAPPIN 并阻断 importChanges），
    // 强制拉出至少 10 单位短线后再放旗标/端口。
    // 兜底同样必须通过碰撞检查：引脚朝向判断失误或周围已被占满时，不检查就沿“外引方向”拉线会直接压到相邻异网引脚上造成短路，
    // 这种情况宁可不给该引脚放旗标（由连通性预检按断路报出），也不能制造短路。
    const fbDx = p.outwardX !== 0 ? p.outwardX : p.outwardY === 0 ? 1 : 0;
    const fbDy = p.outwardX !== 0 ? 0 : p.outwardY;
    const fallbackDirs: readonly (readonly [number, number])[] = [
      [fbDx, fbDy],
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1]
    ];
    // 兜底只保留电气安全的硬约束（不压异网引脚、不与异网导线重叠、旗标不落在器件本体或其他旗标上）；
    // 出线走廊、旗标文字区避让等版面美观约束在此放宽，避免因为相邻旗标的文字框盖住引脚就完全无法出线。
    const foreignPinOn = (x1: number, y1: number, x2: number, y2: number): boolean =>
      (pinsBySheet.get(p.sheet) ?? []).some(
        (other) =>
          other.declaredNet !== netName && pointOnSegment(other.x, other.y, x1, y1, x2, y2)
      );
    const foreignSegOverlap = (x1: number, y1: number, x2: number, y2: number): boolean =>
      occupiedSegs.some(
        (s) =>
          s.sheet === p.sheet &&
          s.net !== netName &&
          orthoBoxesOverlap(x1, y1, x2, y2, s.x1, s.y1, s.x2, s.y2, SNAP_EPS)
      );
    const foreignFlagOn = (x: number, y: number): boolean =>
      occupiedFlags.some(
        (f) => f.sheet === p.sheet && f.net !== netName && Math.hypot(f.x - x, f.y - y) <= SNAP_EPS
      );
    let crowded: { x: number; y: number; rotation: number } | undefined;
    for (const [dx, dy] of fallbackDirs) {
      if (dx === 0 && dy === 0) continue;
      if (dx * p.outwardX + dy * p.outwardY < 0) continue;
      const fbRot = kind === "port" ? portRotationForDirection(dx, dy) : 0;
      for (const len of kind === "power" ? [30, 45, 60, 75, 90, 20, 15, 10] : [10, 15, 20, 30, 45, 60, 75, 90]) {
        const fbX = roundCoord(p.x + dx * len, 2);
        const fbY = roundCoord(p.y + dy * len, 2);
        const wireSafe =
          !foreignPinOn(p.x, p.y, fbX, fbY) && !foreignSegOverlap(p.x, p.y, fbX, fbY) && !foreignFlagOn(fbX, fbY);
        const flagSafe =
          wireSafe &&
          !(bodiesBySheet.get(p.sheet) ?? []).some((box) => pointInsideBody(fbX, fbY, box) ||
            (segmentCrossesBody(p.x, p.y, fbX, fbY, box) && !segmentExitsOwnBody(p.x, p.y, fbX, fbY, box, p))) &&
          !occupiedFlags.some((f) => f.sheet === p.sheet && Math.hypot(f.x - fbX, f.y - fbY) <= SNAP_EPS);
        if (flagSafe) {
          const text = flagTextBox(kind, fbX, fbY, fbRot, netName);
          if (spec.sch.autoPlaceGroups?.length && (text.minX < 25 || text.maxX > 1140 || text.minY < 25 || text.maxY > 795)) continue;
          if (occupiedFlagBoxes.some((ob) => ob.sheet === p.sheet && boxesOverlapStrict(ob.box, text))) {
            crowded ??= { x: fbX, y: fbY, rotation: fbRot };
            continue;
          }
          addWire(p.sheet, netName, [[p.x, p.y], [fbX, fbY]]);
          addFlag(p.sheet, kind, netName, fbX, fbY, fbRot);
          return;
        }
      }
    }
    if (crowded) {
      addWire(p.sheet, netName, [[p.x, p.y], [crowded.x, crowded.y]]);
      addFlag(p.sheet, kind, netName, crowded.x, crowded.y, crowded.rotation);
      return;
    }
    unresolved.push(p.key);
  };

  const groupOf = new Map(spec.sch.autoPlaceGroups?.flatMap((refs, i) => refs.map((ref) => [ref, i] as const)));
  // 按网络规模排序：先布小规模信号网（2–6 引脚），优先占用干净直连通道；再布电源/地轨
  const sortedNets = Object.entries(spec.nets).sort(([nameA, memA], [nameB, memB]) => {
    const kA = classifyFlagKind(nameA, semanticPowerNets) === "port" ? 0 : 1;
    const kB = classifyFlagKind(nameB, semanticPowerNets) === "port" ? 0 : 1;
    if (kA !== kB) return kA - kB;
    return memA.length - memB.length;
  });

  for (const [netName, memberStrs] of sortedNets) {
    const members: PinRecord[] = [];
    for (const m of memberStrs) {
      const rec = pinByKey.get(m);
      if (rec) members.push(rec);
    }
    if (members.length === 0) continue;

    const kind = classifyFlagKind(netName, semanticPowerNets);

    // 按图页分组
    const bySheet = new Map<string, PinRecord[]>();
    for (const p of members) {
      const list = bySheet.get(p.sheet) ?? [];
      list.push(p);
      bySheet.set(p.sheet, list);
    }
    const isCrossSheet = bySheet.size > 1;
    if (isCrossSheet) crossSheetNets.add(netName);

    for (const [sheet, sheetPins] of bySheet.entries()) {
      const unattached = sheetPins.filter((p) => !isPinAlreadyAttached(p, netName));
      if (unattached.length === 0) continue;

      if (kind === "port" && unattached.length >= 2 && unattached.length <= 6) {
        // 信号网络：同一模块框内优先直接正交连线导通（同器件相邻脚最先直连，少用碎片标签），跨模块再用简洁网络标签
        const uf = new LocalUf(unattached.length);
        const edges = [...buildMstEdges(unattached)].sort(([u1, v1, d1], [u2, v2, d2]) => {
          const sameRef1 = unattached[u1]!.ref === unattached[v1]!.ref ? 0 : 1;
          const sameRef2 = unattached[u2]!.ref === unattached[v2]!.ref ? 0 : 1;
          if (sameRef1 !== sameRef2) return sameRef1 - sameRef2;
          return d1 - d2;
        });
        for (const [u, v, dist] of edges) {
          const a = unattached[u]!, b = unattached[v]!;
          if (groupOf.get(a.ref) !== groupOf.get(b.ref)) continue;
          const sameExplicitGroup = groupOf.get(a.ref) !== undefined;
          const maxSpan = sameExplicitGroup ? MAX_INTRA_GROUP_DIRECT_SPAN : MAX_SIGNAL_DIRECT_SPAN;
          if (dist > maxSpan) continue;
          const path = routeOrthogonalPair(sheet, netName, a, b, {
            maxBends: sameExplicitGroup ? 6 : 3,
            maxLengthRatio: sameExplicitGroup ? 3.4 : 2.2
          });
          if (path && pathLength(path) <= maxSpan) {
            addWire(sheet, netName, path);
            uf.union(u, v);
          }
        }

        // 按连通分量统计：若全部连成 1 个同页连通块且非跨页，则无需冗余 Port 旗标（导线自带 NET 名）
        const groups = new Map<number, PinRecord[]>();
        for (let i = 0; i < unattached.length; i += 1) {
          const root = uf.find(i);
          const list = groups.get(root) ?? [];
          list.push(unattached[i]!);
          groups.set(root, list);
        }
        if (groups.size > 1 || isCrossSheet) {
          const sheetPinsAll = pinsBySheet.get(sheet) ?? [];
          for (const groupPins of groups.values()) {
            // 优先选周围最开阔（离异网引脚最远）的引脚放置 Port 旗标，避免在密集 IC 旁堆叠
            const anchor = [...groupPins].sort((a, b) => {
              const minOtherDist = (p: PinRecord): number => {
                let best = Number.POSITIVE_INFINITY;
                for (const other of sheetPinsAll) {
                  if (other.declaredNet === netName) continue;
                  const d = Math.hypot(other.x - p.x, other.y - p.y);
                  if (d < best) best = d;
                }
                return best;
              };
              return minOtherDist(b) - minOtherDist(a);
            })[0]!;
            attachStandardFlag(anchor, "port", netName);
          }
        }
        continue;
      }

      if ((kind === "power" || kind === "ground") && unattached.length >= 2) {
        // 电源/地轨：仅对同侧高度对齐且近邻的同类引脚（如并排竖直去耦电容顶部 VIN / 底部 GND）用干净直/短 L 总线合并，
        // 严格禁止绕元件形成“口字形大环”；其余引脚各自引出标准向上 Power / 向下 Ground 旗标。
        const uf = new LocalUf(unattached.length);
        const edges = buildMstEdges(unattached);
        for (const [u, v, dist] of edges) {
          const pu = unattached[u]!;
          const pv = unattached[v]!;
          if (groupOf.get(pu.ref) !== groupOf.get(pv.ref)) continue;
          const maxBusSpan = groupOf.get(pu.ref) !== undefined ? MAX_INTRA_GROUP_POWER_BUS_SPAN : MAX_POWER_LOCAL_BUS_SPAN;
          if (dist > maxBusSpan) continue;
          // 仅允许严格垂直朝上的电源脚（outwardY > 0）或严格垂直朝下的并联电容地脚（outwardY < 0）水平共线合并，
          // 杜绝多脚 IC 顶部左右两侧水平引脚横穿顶边，也避免把不相关的电阻/电容支路强行用长水平地线串在一起！
          const bothParallelCaps =
            /^C(?:\d|_)/i.test(pu.ref) &&
            /^C(?:\d|_)/i.test(pv.ref) &&
            dist <= 160;
          const sameSideAligned =
            Math.abs(pu.y - pv.y) <= MAX_POWER_LOCAL_BUS_Y_DIFF &&
            ((kind === "power" && pu.outwardY > 0 && pv.outwardY > 0) ||
              (kind === "ground" && pu.outwardY < 0 && pv.outwardY < 0 && bothParallelCaps));
          if (!sameSideAligned) continue;
          const path = routeOrthogonalPair(sheet, netName, pu, pv, {
            maxLengthRatio: 1.3,
            maxBends: 2
          });
          if (path) {
            addWire(sheet, netName, path);
            uf.union(u, v);
          }
        }
        const groups = new Map<number, PinRecord[]>();
        for (let i = 0; i < unattached.length; i += 1) {
          const root = uf.find(i);
          const list = groups.get(root) ?? [];
          list.push(unattached[i]!);
          groups.set(root, list);
        }
        for (const groupPins of groups.values()) {
          // Power 选组内最上方引脚（y 最大）引出向上旗标；Ground 选组内最下方引脚（y 最小）引出向下旗标
          const anchor = [...groupPins].sort((a, b) =>
            kind === "power" ? b.y - a.y : a.y - b.y
          )[0]!;
          attachStandardFlag(anchor, kind, netName);
        }
        continue;
      }

      // 其余情况（单脚网络或 >6 引脚超大信号总线）：逐引脚配标准旗标
      for (const p of unattached) {
        attachStandardFlag(p, kind, netName);
      }
    }
  }

  // 自动生成的同页标签可沿已有直线外移，给后放置的相邻旗标留出文字空间。
  const firstGeneratedFlag = spec.sch.flags?.length ?? 0;
  if (flags.length > firstGeneratedFlag) {
    const gap = (a: SheetBodyBox, b: SheetBodyBox): number => Math.hypot(
      Math.max(0, a.minX - b.maxX, b.minX - a.maxX),
      Math.max(0, a.minY - b.maxY, b.minY - a.maxY)
    );
    for (let i = firstGeneratedFlag; i < flags.length; i += 1) {
      const f = flags[i]!;
      if (f.kind !== "port" || crossSheetNets.has(f.net)) continue;
      const sheet = f.sheet ?? defaultSheet;
      const matches = wires.filter((w) => (w.sheet ?? defaultSheet) === sheet && w.net === f.net &&
        (Math.hypot(w.points[0]![0] - f.x, w.points[0]![1] - f.y) <= SNAP_EPS ||
          Math.hypot(w.points[w.points.length - 1]![0] - f.x, w.points[w.points.length - 1]![1] - f.y) <= SNAP_EPS));
      if (matches.length !== 1) continue;
      const wire = matches[0]!;
      const atEnd = Math.hypot(wire.points[wire.points.length - 1]![0] - f.x,
        wire.points[wire.points.length - 1]![1] - f.y) <= SNAP_EPS;
      const prev = atEnd ? wire.points[wire.points.length - 2] : wire.points[1];
      if (!prev) continue;
      const dx = Math.sign(f.x - prev[0]);
      const dy = Math.sign(f.y - prev[1]);
      if (Math.abs(dx) + Math.abs(dy) !== 1) continue;
      const oldBox = flagTextBox("port", f.x, f.y, f.rotation ?? 0, f.net);
      const others = flags.filter((other) => other !== f && (other.sheet ?? defaultSheet) === sheet)
        .map((other) => flagTextBox(other.kind, other.x, other.y, other.rotation ?? 0, other.net));
      if (!others.length) continue;
      const oldGap = Math.min(...others.map((box) => gap(oldBox, box)));
      if (oldGap >= 16) continue;
      const group = spec.sch.groups?.find((g) => (g.sheet ?? defaultSheet) === sheet &&
        f.x >= g.x && f.x <= g.x + g.width && f.y >= g.y && f.y <= g.y + g.height);
      for (const length of [20, 10]) {
        const x = f.x + dx * length;
        const y = f.y + dy * length;
        const box = flagTextBox("port", x, y, f.rotation ?? 0, f.net);
        if (box.minX < 43 || box.maxX > 1122 || box.minY < 43 || box.maxY > 780 ||
          (box.maxX > 455 && box.minY < 200)) continue;
        if (group && (box.minX < group.x + 3 || box.maxX > group.x + group.width - 3 ||
          box.minY < group.y + 3 || box.maxY > group.y + group.height - (group.title ? 16 : 3))) continue;
        if ((bodiesBySheet.get(sheet) ?? []).some((body) => boxesOverlapStrict(box, body)) ||
          Math.min(...others.map((other) => gap(box, other))) <= oldGap ||
          !canPlaceSegment(sheet, f.net, f.x, f.y, x, y)) continue;
        flags[i] = { ...f, x, y };
        const wi = wires.indexOf(wire);
        const points: (readonly [number, number])[] = [...wire.points];
        if (atEnd) points[points.length - 1] = [x, y];
        else points[0] = [x, y];
        wires[wi] = { ...wire, points };
        occupiedSegs.push({ sheet, net: f.net, x1: f.x, y1: f.y, x2: x, y2: y });
        const oi = occupiedFlags.findIndex((o) => o.sheet === sheet && o.net === f.net && o.x === f.x && o.y === f.y);
        if (oi >= 0) occupiedFlags[oi] = { sheet, net: f.net, x, y };
        const bi = occupiedFlagBoxes.findIndex((o) => o.sheet === sheet && o.box.ref === f.net &&
          o.box.minX === oldBox.minX && o.box.minY === oldBox.minY);
        if (bi >= 0) occupiedFlagBoxes[bi] = { sheet, box };
        break;
      }
    }
  }
  lastAutoWireUnresolvedPins = unresolved;

  // 布线与放旗标完成后，按实际元件/导线/电源地旗标联合包围盒微调分区框，杜绝 GND 符号或导线穿框，
  // 同时严格守卫 A4 内框安全边距（45..1125 × 45..780）与右下角标题栏禁区（x >= 450, y <= 200）。
  let fittedGroups = spec.sch.groups;
  if (spec.sch.groups?.length && spec.sch.autoPlaceGroups?.length) {
    const placeByRef = new Map(orientedPlaces.map((p) => [p.ref, p]));
    const compByRefLocal = new Map(spec.components.map((c) => [c.ref, c]));
    const pad = 14;
    const boxes = spec.sch.groups.map((b) => ({ ...b }));
    const groupRefsByBox = boxes.map((box) => {
      const matched = new Set<string>();
      for (const p of orientedPlaces) {
        if ((p.sheet ?? defaultSheet) !== box.sheet) continue;
        if (p.x >= box.x - 5 && p.x <= box.x + box.width + 5 && p.y >= box.y - 5 && p.y <= box.y + box.height + 5) {
          matched.add(p.ref);
        }
      }
      return matched;
    });

    for (let bi = 0; bi < boxes.length; bi += 1) {
      const box = boxes[bi]!;
      const refs = groupRefsByBox[bi]!;
      if (!refs.size) continue;
      let reqMinX = box.x;
      let reqMaxX = box.x + box.width;
      let reqMinY = box.y;
      let reqMaxY = box.y + box.height;

      let compMinX = Number.POSITIVE_INFINITY;
      let compMaxX = Number.NEGATIVE_INFINITY;
      let compMinY = Number.POSITIVE_INFINITY;
      let compMaxY = Number.NEGATIVE_INFINITY;

      // 1) 元件引脚包围盒
      const pinPoints = new Set<string>();
      for (const ref of refs) {
        const p = placeByRef.get(ref);
        const c = compByRefLocal.get(ref);
        if (!p || !c) continue;
        if (c.symbolBBox) {
          const body = symbolBoxOnSheet(c.symbolBBox, p);
          compMinX = Math.min(compMinX, body.minX - 10);
          compMaxX = Math.max(compMaxX, body.maxX + 10);
          compMinY = Math.min(compMinY, body.minY - 10);
          compMaxY = Math.max(compMaxY, body.maxY + 10);
        }
        const origin = sheetPoint(p.x, p.y);
        for (const pin of resolveSymbolPins(c.symbol, c.customPins)) {
          const pt = symbolPinToSheet(origin, sheetPoint(pin.x, pin.y), p.rotation ?? 0, p.isMirror === true);
          pinPoints.add(`${Math.round(pt.x)},${Math.round(pt.y)}`);
          compMinX = Math.min(compMinX, pt.x - 10);
          compMaxX = Math.max(compMaxX, pt.x + 10);
          compMinY = Math.min(compMinY, pt.y - 10);
          compMaxY = Math.max(compMaxY, pt.y + 10);
          reqMinX = Math.min(reqMinX, pt.x - pad);
          reqMaxX = Math.max(reqMaxX, pt.x + pad);
          reqMinY = Math.min(reqMinY, pt.y - pad);
          reqMaxY = Math.max(reqMaxY, pt.y + pad);
        }
      }

      // 2) 归属该分区的导线与电源/地旗标（含 GND 符号向下 22 单位、Power 旗标向上 22 单位）
      const groupWireEndpoints = new Set<string>(pinPoints);
      for (let pass = 0; pass < 2; pass += 1) {
        for (const w of wires) {
          if ((w.sheet ?? defaultSheet) !== box.sheet || w.points.length < 2) continue;
          const touches = w.points.some(([wx, wy]) => groupWireEndpoints.has(`${Math.round(wx)},${Math.round(wy)}`));
          if (!touches) continue;
          // 跳过跨分区长导线
          const allNear = w.points.every(
            ([wx, wy]) => wx >= box.x - 60 && wx <= box.x + box.width + 60 && wy >= box.y - 60 && wy <= box.y + box.height + 60
          );
          if (!allNear) continue;
          for (const [wx, wy] of w.points) {
            groupWireEndpoints.add(`${Math.round(wx)},${Math.round(wy)}`);
            reqMinX = Math.min(reqMinX, wx - 8);
            reqMaxX = Math.max(reqMaxX, wx + 8);
            reqMinY = Math.min(reqMinY, wy - 8);
            reqMaxY = Math.max(reqMaxY, wy + 8);
          }
        }
      }
      for (const f of flags) {
        if ((f.sheet ?? defaultSheet) !== box.sheet) continue;
        if (!groupWireEndpoints.has(`${Math.round(f.x)},${Math.round(f.y)}`)) continue;
        if (f.kind === "ground") {
          reqMinX = Math.min(reqMinX, f.x - 16);
          reqMaxX = Math.max(reqMaxX, f.x + 16);
          reqMinY = Math.min(reqMinY, f.y - 28);
        } else if (f.kind === "power") {
          reqMinX = Math.min(reqMinX, f.x - 18);
          reqMaxX = Math.max(reqMaxX, f.x + 18);
          reqMaxY = Math.max(reqMaxY, f.y + 26);
        } else if (f.kind === "port") {
          const textW = Math.min(80, Math.max(24, f.net.length * 5.0 + 10));
          if (f.rotation === 180) reqMinX = Math.min(reqMinX, f.x - textW);
          else reqMaxX = Math.max(reqMaxX, f.x + textW);
          reqMinY = Math.min(reqMinY, f.y - 12);
          reqMaxY = Math.max(reqMaxY, f.y + 14);
        }
      }

      // 3) 限制在 A4 安全内框内，且绝不侵入右下角标题栏（x >= 450, y <= 200）或压到相邻分区框
      let minX = Math.max(40, Math.floor(reqMinX / 5) * 5);
      let maxX = Math.min(1125, Math.ceil(reqMaxX / 5) * 5);
      let minY = Math.max(40, Math.floor(reqMinY / 5) * 5);
      let maxY = Math.min(782, Math.ceil(reqMaxY / 5) * 5);
      // 左侧非标题栏区（原框位于 y < 205）优先收窄右边界 maxX <= 445，避免把 minY 抬升到 205 导致底排器件出框或框体上移压住上排分区
      if (box.y < 205) {
        maxX = Math.min(maxX, 445);
      } else if (maxX > 450) {
        minY = Math.max(minY, 205);
      }
      if (minY < 205) maxX = Math.min(maxX, 445);

      for (let oi = 0; oi < boxes.length; oi += 1) {
        if (oi === bi) continue;
        const other = boxes[oi]!;
        if (other.sheet !== box.sheet) continue;
        const oMaxX = other.x + other.width;
        const oMaxY = other.y + other.height;
        const overlapY = Math.min(maxY, oMaxY) - Math.max(minY, other.y) > 0;
        const overlapX = Math.min(maxX, oMaxX) - Math.max(minX, other.x) > 0;
        if (overlapY && oMaxX <= box.x && minX < oMaxX + 8) minX = Math.min(box.x, oMaxX + 8);
        if (overlapY && other.x >= box.x + box.width && maxX > other.x - 8) maxX = Math.max(box.x + box.width, other.x - 8);
        if (overlapX && oMaxY <= box.y && minY < oMaxY + 8) minY = Math.min(box.y, oMaxY + 8);
        if (overlapX && other.y >= box.y + box.height && maxY > other.y - 8) maxY = Math.max(box.y + box.height, other.y - 8);
      }

      // 确保所有归属该分区的元件本体始终位于分区框内，绝不出现元件被裁到框外
      if (Number.isFinite(compMinX)) minX = Math.min(minX, Math.max(40, Math.floor(compMinX / 5) * 5));
      if (Number.isFinite(compMaxX)) maxX = Math.max(maxX, Math.min(1125, Math.ceil(compMaxX / 5) * 5));
      if (Number.isFinite(compMinY)) minY = Math.min(minY, Math.max(40, Math.floor(compMinY / 5) * 5));
      if (Number.isFinite(compMaxY)) maxY = Math.max(maxY, Math.min(782, Math.ceil(compMaxY / 5) * 5));

      boxes[bi] = {
        ...box,
        x: minX,
        y: minY,
        width: Math.max(10, maxX - minX),
        height: Math.max(10, maxY - minY)
      };
    }
    fittedGroups = boxes;
  }

  return {
    ...spec,
    sch: {
      ...spec.sch,
      place: orientedPlaces,
      wires: simplifySheetWires(
        wires.map((w) => ({ ...w, sheet: w.sheet ?? defaultSheet })),
        new Map<string, (readonly [number, number])[]>([...pinsBySheet].map(([sheet, pins]) => [
          sheet,
          [...pins.map((p) => [roundCoord(p.x, 2), roundCoord(p.y, 2)] as const),
            ...flags.filter((f) => (f.sheet ?? defaultSheet) === sheet)
              .map((f) => [roundCoord(f.x, 2), roundCoord(f.y, 2)] as const)]
        ]))
      ),
      flags,
      ...(fittedGroups ? { groups: fittedGroups } : {})
    }
  };
}

/** 最近一次 autoWireSchematic 未能放置旗标的引脚（REF.PIN）；供连通性预检给出准确的原因说明 */
export function getLastAutoWireUnresolvedPins(): readonly string[] {
  return lastAutoWireUnresolvedPins;
}

/** 以真实引脚范围预留引线空间。优先整组排版，仅超出空白页容量的组才拆分。单位为 10 mil。 */
export function autoPlaceSchematic(spec: DesignSpec): DesignSpec {
  const placedInit = new Set(spec.sch.place.map((item) => item.ref));
  const hasUnplaced = spec.components.some((c) => !placedInit.has(c.ref));
  if (!spec.sch.autoPlaceGroups && !(spec.sch.autoWire === true && hasUnplaced)) return spec;
  const groups = (spec.sch.autoPlaceGroups ?? []).map((refs) => [...refs]);
  const place = [...spec.sch.place];
  const placed = new Set(place.map((item) => item.ref));
  const grouped = new Set(groups.flat());
  const semanticPowerNets = collectSemanticPowerNets(spec);
  // 未分组的两脚无源件只跟随唯一的信号归属，避免公共电源、地把各功能区串在一起。
  const owners = new Map(groups.flatMap((refs, i) => refs.map((ref) => [ref, i] as const)));
  for (const { ref, symbol, customPins } of spec.components) {
    if (grouped.has(ref) || placed.has(ref) || !/^[RCL](?:\d|_)/i.test(ref)) continue;
    if (resolveSymbolPins(symbol, customPins).length !== 2) continue;
    const peers = new Set<number>();
    for (const [net, members] of Object.entries(spec.nets)) {
      if (classifyFlagKind(net, semanticPowerNets) !== "port" || !members.some((m) => m.startsWith(ref + "."))) continue;
      for (const member of members) {
        const owner = owners.get(member.split(".")[0]!);
        if (owner !== undefined) peers.add(owner);
      }
    }
    if (peers.size !== 1) continue;
    for (const owner of peers) {
      groups[owner]!.push(ref);
      grouped.add(ref);
    }
  }
  // 跨组信号可能跨页，预留引线、端口符号和水平网络名的宽度。
  const groupOf = new Map(groups.flatMap((refs, i) => refs.map((ref) => [ref, i] as const)));
  const portSpace = new Map<string, number>();
  for (const [net, members] of Object.entries(spec.nets)) {
    if (classifyFlagKind(net, semanticPowerNets) !== "port") continue;
    const refs = members.map((m) => m.split(".")[0]!);
    if (new Set(refs.map((ref) => groupOf.get(ref))).size < 2) continue;
    const width = 25 + 45 + Math.min(92, net.length * 6.5 + 5);
    for (const ref of refs) portSpace.set(ref, Math.max(width, portSpace.get(ref) ?? 0));
  }
  const runLayout = (
    singlePageCompact: boolean,
    allowLeftLower = false,
    scale = 0.88,
    enableTiles = true
  ) => {
    const s = Math.max(0.68, Math.min(1.0, scale));
    const round5 = (v: number): number => Math.round(v / 5) * 5;
    const sheets = [...(spec.sheets?.length ? spec.sheets : ["P1"])];
    const boxes: DesignSchGroupBoxSpec[] = [];
    const nextPlace = [...place];
    const sizes = new Map(spec.components.map((part) => {
      const pins = resolveSymbolPins(part.symbol, part.customPins);
      const box = part.symbolBBox;
      const dx = Math.max(Math.abs(box?.minX ?? 0), Math.abs(box?.maxX ?? 0), ...pins.map((pin) => Math.abs(pin.x)));
      const dy = Math.max(Math.abs(box?.minY ?? 0), Math.abs(box?.maxY ?? 0), ...pins.map((pin) => Math.abs(pin.y)));
      if (singlePageCompact) {
        // 基于真实引脚几何与面积缩放因子 s ∈ [0.68, 1.0] 动态分配器件占位，无需硬编码器件/分区数量阈值
        const baseLead = pins.length >= 6 ? 74 : pins.length >= 3 ? 42 : 34;
        const baseMinW = pins.length >= 6 ? 142 : pins.length >= 3 ? 110 : 95;
        const baseMinH = pins.length >= 6 ? 115 : pins.length >= 3 ? 95 : 84;
        const baseVPad = pins.length >= 6 ? 36 : 28;
        const lead = Math.round(baseLead * s);
        const minW = Math.max(65, round5(baseMinW * s));
        const minH = Math.max(60, round5(baseMinH * s));
        const vPad = Math.max(16, Math.round(baseVPad * s));
        return [part.ref, {
          w: Math.max(minW, Math.ceil((dx + lead) / 5) * 10),
          h: Math.max(minH, Math.ceil((dy + vPad) / 5) * 10)
        }];
      }
      if (groups.length >= 2) {
        const lead = Math.max(Math.min(72, portSpace.get(part.ref) ?? 0), pins.length >= 6 ? 78 : 36);
        return [part.ref, {
          w: Math.max(96, Math.ceil((dx + lead) / 5) * 10),
          h: Math.max(88, Math.ceil((dy + 28) / 5) * 10)
        }];
      }
      const lead = Math.max(portSpace.get(part.ref) ?? 0, pins.length >= 6 ? 95 : 42);
      return [part.ref, {
        w: Math.max(115, Math.ceil((dx + lead) / 5) * 10),
        h: Math.max(105, Math.ceil((dy + 34) / 5) * 10)
      }];
    }));
    type Rect = { sheet: string; x: number; top: number; w: number; h: number };
    type Shape = { widths: number[]; heights: number[]; columns: number; count: number; w: number; h: number; score: number };
    const baseOccupied: Rect[] = nextPlace.map((item) => {
      const size = sizes.get(item.ref);
      if (!size) throw new Error(`design.sch.place 包含未知位号 '${item.ref}'`);
      const rotated = (item.rotation ?? 0) % 180 !== 0;
      const w = rotated ? size.h : size.w;
      const h = rotated ? size.w : size.h;
      return { sheet: item.sheet ?? sheets[0]!, x: item.x - w / 2, top: item.y + h / 2, w, h };
    });
    const FRAME_LEFT = 45;
    const FRAME_RIGHT = 1120;
    const FRAME_TOP = 780;
    const UPPER_MIN_Y = 210;
    const LOWER_LEFT_MAX_X = 445;
    const LOWER_LEFT_MIN_Y = 50;
    const BOX_GAP = s >= 0.95 ? 14 : 10;

    const fitIn = (usedAll: readonly Rect[], sheet: string, w: number, h: number): Rect | undefined => {
      const used = usedAll.filter((rect) => rect.sheet === sheet);
      const xs = [...new Set([FRAME_LEFT, ...used.map((rect) => rect.x + rect.w + BOX_GAP)])].sort((a, b) => a - b);
      const tops = [...new Set([FRAME_TOP, ...used.map((rect) => rect.top - rect.h - BOX_GAP)])].sort((a, b) => b - a);
      for (const top of tops) for (const x of xs) {
        // A4 右下角标题栏实际禁区为 x >= 460, y <= 195；仅在标准区放不下时允许纯左侧区（x + w <= 445）下探至 y >= 55
        const minBottom = allowLeftLower && x + w <= LOWER_LEFT_MAX_X ? LOWER_LEFT_MIN_Y : UPPER_MIN_Y;
        if (x < FRAME_LEFT || x + w > FRAME_RIGHT || top > FRAME_TOP || top - h < minBottom) continue;
        if (used.every((rect) => x + w + BOX_GAP <= rect.x || rect.x + rect.w + BOX_GAP <= x ||
            top - h >= rect.top + BOX_GAP || top <= rect.top - rect.h - BOX_GAP)) return { sheet, x, top, w, h };
      }
      return undefined;
    };
    const SIDE_PAD = s >= 0.95 ? 14 : s >= 0.84 ? 10 : 8;
    const BOTTOM_PAD = s >= 0.95 ? 16 : 10;
    const buildShapes = (units: readonly SchematicTileUnit[], header: number): Shape[] => {
      const shapes: Shape[] = [];
      const maxUsableW = FRAME_RIGHT - FRAME_LEFT;
      const maxUsableH = allowLeftLower ? FRAME_TOP - LOWER_LEFT_MIN_Y : FRAME_TOP - UPPER_MIN_Y;
      for (let columns = 1; columns <= Math.min(8, units.length); columns++) {
        const widths: number[] = [];
        const heights: number[] = [];
        let count = 0;
        for (const unit of units) {
          const col = count % columns;
          const row = Math.floor(count / columns);
          const nextW = Math.max(widths[col] ?? 0, unit.width);
          const nextH = Math.max(heights[row] ?? 0, unit.height);
          if (widths.reduce((a, b) => a + b, SIDE_PAD * 2) + nextW - (widths[col] ?? 0) > maxUsableW ||
              heights.reduce((a, b) => a + b, header + BOTTOM_PAD) + nextH - (heights[row] ?? 0) > maxUsableH) break;
          widths[col] = nextW;
          heights[row] = nextH;
          count++;
        }
        if (!count) continue;
        const w = widths.reduce((a, b) => a + b, SIDE_PAD * 2);
        const h = heights.reduce((a, b) => a + b, header + BOTTOM_PAD);
        // 多分区单页排版时抑制过高窄竖条（h > 280），引导各功能框形成齐整的 2×N / 3×N 水平对齐网格
        const tallPenalty = groups.length >= 4 && h > 280 ? (h - 280) * 360 : 0;
        shapes.push({ widths, heights, columns, count, w, h, score: w * h + Math.abs(w - 1.65 * h) * 55 + tallPenalty });
      }
      shapes.sort((a, b) => b.count - a.count || a.score - b.score);
      return shapes;
    };

    const sequence = [
      ...groups.map((g) => orderGroupRefsByTopology(g, spec, semanticPowerNets)),
      spec.components.filter((part) => !grouped.has(part.ref)).map((part) => part.ref)
    ];
    // 单页紧凑模式：对功能分区做轻量回溯组合（最多 10 组，带搜索上限剪枝），尽量让中小板完整排入 P1 单页
    if (singlePageCompact) {
      const activeGroups = sequence
        .map((group, index) => {
          const refs = group.filter((ref) => !placed.has(ref));
          const title = !spec.sch.groups?.length && refs.length === group.length ? spec.sch.groupTitles?.[index] : undefined;
          const header = title ? 30 : 0;
          const tiles = composeSchematicTiles(refs, spec, semanticPowerNets, sizes, {
            scale: s,
            maxTileWidth: 420,
            maxTileHeight: 245,
            enableMultiPart: enableTiles
          });
          const shapes = buildShapes(tiles, header).filter((sh) => sh.count === tiles.length);
          return { refs, tiles, title, header, shapes };
        })
        .filter((g) => g.refs.length > 0);
      if (activeGroups.length <= 10 && activeGroups.every((g) => g.shapes.length > 0)) {
        type Choice = { region: Rect; shape: Shape };
        let bestChoices: Choice[] | undefined;
        let bestMetric = Number.POSITIVE_INFINITY;
        let visits = 0;
        const MAX_VISITS = 6000;
        const search = (idx: number, occ: Rect[], chosen: Choice[], areaSum: number) => {
          if (visits >= MAX_VISITS) return;
          visits += 1;
          if (idx === activeGroups.length) {
            const maxX = Math.max(...chosen.map((c) => c.region.x + c.region.w));
            const minY = Math.min(...chosen.map((c) => c.region.top - c.region.h));
            const distinctRows = new Set(chosen.map((c) => Math.round(c.region.top / 20))).size;
            const metric = areaSum + (maxX - 40) * (790 - minY) * 0.25 + distinctRows * 6500;
            if (metric < bestMetric) {
              bestMetric = metric;
              bestChoices = [...chosen];
            }
            return;
          }
          const g = activeGroups[idx]!;
          for (const shape of g.shapes) {
            if (visits >= MAX_VISITS) return;
            const region = fitIn(occ, sheets[0]!, shape.w, shape.h);
            if (!region) continue;
            occ.push(region);
            chosen.push({ region, shape });
            search(idx + 1, occ, chosen, areaSum + shape.score);
            chosen.pop();
            occ.pop();
          }
        };
        search(0, [...baseOccupied], [], 0);
        if (bestChoices) {
          // Bento-Grid 规整化：同行分区框拉齐高度、满宽/贴齐标题栏右边界按比例分配余量，并将器件在框内居中
          const polished = bestChoices.map((c) => ({ region: { ...c.region }, shape: c.shape }));
          const rowBuckets: number[][] = [];
          const order = polished
            .map((_, idx) => idx)
            .sort((a, b) => polished[b]!.region.top - polished[a]!.region.top || polished[a]!.region.x - polished[b]!.region.x);
          for (const idx of order) {
            const top = polished[idx]!.region.top;
            const bucket = rowBuckets.find((b) => Math.abs(polished[b[0]!]!.region.top - top) <= 25);
            if (bucket) bucket.push(idx);
            else rowBuckets.push([idx]);
          }
          for (const bucket of rowBuckets) {
            bucket.sort((a, b) => polished[a]!.region.x - polished[b]!.region.x);
            const rowTop = Math.max(...bucket.map((i) => polished[i]!.region.top));
            const peerBottoms = [...new Set(bucket.map((i) => polished[i]!.region.top - polished[i]!.region.h))].sort((a, b) => a - b);
            // 1) 同行等高：向同行更低底边（最大不碰撞高度）拉齐；若下方紧贴的框有向下余量，先轻推下移对齐整行水平分割线
            for (const i of bucket) {
              const r = polished[i]!.region;
              const minBot = r.x + r.w <= LOWER_LEFT_MAX_X ? LOWER_LEFT_MIN_Y : UPPER_MIN_Y;
              for (const candBottom of peerBottoms) {
                if (candBottom < minBot || candBottom > r.top - r.h) continue;
                const blockers = polished
                  .map((other, oi) => ({ other, oi }))
                  .filter(({ other, oi }) => {
                    if (oi === i || bucket.includes(oi)) return false;
                    const o = other.region;
                    return !(r.x + r.w + BOX_GAP <= o.x || o.x + o.w + BOX_GAP <= r.x ||
                      candBottom >= o.top + BOX_GAP || rowTop <= o.top - o.h - BOX_GAP);
                  });
                if (blockers.length === 0) {
                  r.top = rowTop;
                  r.h = rowTop - candBottom;
                  break;
                }
                // 仅当全部阻挡框均严格在当前框下方、且均可安全下移到 candBottom - BOX_GAP 时，协同下移并拉齐整行底边
                const canShiftAll = blockers.every(({ other, oi }) => {
                  const o = other.region;
                  if (o.top > r.top - r.h) return false;
                  const nextTop = candBottom - BOX_GAP;
                  const oMinBot = o.x + o.w <= LOWER_LEFT_MAX_X ? LOWER_LEFT_MIN_Y : UPPER_MIN_Y;
                  if (nextTop - o.h < oMinBot) return false;
                  return !polished.some((third, ti) => {
                    if (ti === oi || ti === i || blockers.some((b) => b.oi === ti)) return false;
                    const t = third.region;
                    return !(o.x + o.w + BOX_GAP <= t.x || t.x + t.w + BOX_GAP <= o.x ||
                      nextTop - o.h >= t.top + BOX_GAP || nextTop <= t.top - t.h - BOX_GAP);
                  });
                });
                if (canShiftAll) {
                  for (const { other } of blockers) other.region.top = candBottom - BOX_GAP;
                  r.top = rowTop;
                  r.h = rowTop - candBottom;
                  break;
                }
              }
            }
            // 2) 同行水平齐边（无论行首从 FRAME_LEFT 还是跨行框右侧起步，均向右拉齐到 FRAME_RIGHT 或 LOWER_LEFT_MAX_X）
            const firstR = polished[bucket[0]!]!.region;
            const lastR = polished[bucket[bucket.length - 1]!]!.region;
            const rowMinY = Math.min(...bucket.map((i) => polished[i]!.region.top - polished[i]!.region.h));
            const targetRight = rowMinY < UPPER_MIN_Y ? LOWER_LEFT_MAX_X : FRAME_RIGHT;
            const slack = targetRight - (lastR.x + lastR.w);
            if (slack >= 10) {
              const totalW = bucket.reduce((sum, i) => sum + polished[i]!.region.w, 0);
              const plannedXs: { x: number; w: number }[] = [];
              let cursorX = firstR.x;
              let remainingSlack = slack;
              for (let k = 0; k < bucket.length; k += 1) {
                const origW = polished[bucket[k]!]!.region.w;
                const extra = k === bucket.length - 1
                  ? remainingSlack
                  : Math.floor((slack * origW) / totalW / 5) * 5;
                remainingSlack -= extra;
                const newW = origW + extra;
                plannedXs.push({ x: cursorX, w: newW });
                cursorX += newW + BOX_GAP;
              }
              const rowOk = plannedXs.every((p, k) => {
                const r = polished[bucket[k]!]!.region;
                const minBot = p.x + p.w <= LOWER_LEFT_MAX_X ? LOWER_LEFT_MIN_Y : UPPER_MIN_Y;
                if (r.top - r.h < minBot || p.x + p.w > targetRight) return false;
                return !polished.some((other, oi) => {
                  if (bucket.includes(oi)) return false;
                  const o = other.region;
                  return !(p.x + p.w + BOX_GAP <= o.x || o.x + o.w + BOX_GAP <= p.x ||
                    r.top - r.h >= o.top + BOX_GAP || r.top <= o.top - o.h - BOX_GAP);
                });
              });
              if (rowOk) {
                for (let k = 0; k < bucket.length; k += 1) {
                  polished[bucket[k]!]!.region.x = plannedXs[k]!.x;
                  polished[bucket[k]!]!.region.w = plannedXs[k]!.w;
                }
              }
            }
          }

          // 拉齐可能侵占手摆器件或使跨行框互相挤压，整组回退到已验证的排版。
          const safe = polished.every(({ region: r }, i) =>
            [...baseOccupied, ...polished.slice(0, i).map((c) => c.region)].every((o) =>
              o.sheet !== r.sheet || r.x + r.w + BOX_GAP <= o.x || o.x + o.w + BOX_GAP <= r.x ||
              r.top - r.h >= o.top + BOX_GAP || r.top <= o.top - o.h - BOX_GAP));
          const choices = safe ? polished : bestChoices;
          for (let idx = 0; idx < activeGroups.length; idx += 1) {
            const g = activeGroups[idx]!;
            const { region, shape } = choices[idx]!;
            const { sheet, x, top, w, h } = region;
            if (g.title) boxes.push({ sheet, title: g.title, x, y: top - h, width: w, height: h });
            // 将原 shape 器件网格在规整化后的框内居中并保留左右 SIDE_PAD 与底部 BOTTOM_PAD 留白，杜绝网络标签与 GND 穿框
            const slackX = Math.max(0, w - shape.w);
            const slackY = Math.max(0, h - shape.h);
            const padX = SIDE_PAD + Math.round(((slackX / 2) + Math.min(10, slackX * 0.15)) / 5) * 5;
            const padY = Math.round((Math.max(0, (slackY / 2) - Math.min(15, slackY * 0.25))) / 5) * 5;
            let left = x + padX;
            let y = top - g.header - padY;
            for (const [i, tile] of g.tiles.entries()) {
              const col = i % shape.columns;
              const row = Math.floor(i / shape.columns);
              if (!col && row) { left = x + padX; y -= shape.heights[row - 1]!; }
              const cellCx = round5(left + shape.widths[col]! / 2);
              const cellCy = round5(y - shape.heights[row]! / 2);
              for (const member of tile.members) {
                nextPlace.push({
                  ref: member.ref,
                  sheet,
                  x: round5(cellCx + member.dx),
                  y: round5(cellCy + member.dy),
                  ...(member.rotation !== undefined ? { rotation: member.rotation } : {})
                });
              }
              left += shape.widths[col]!;
            }
          }
          return { sheets: [sheets[0]!], place: nextPlace, boxes };
        }
      }
      return undefined;
    }

    const occupied = [...baseOccupied];
    for (const [index, group] of sequence.entries()) {
      const refs = group.filter((ref) => !placed.has(ref));
      const title = !spec.sch.groups?.length && refs.length === group.length ? spec.sch.groupTitles?.[index] : undefined;
      const header = title ? 30 : 0;
      const tiles = [...composeSchematicTiles(refs, spec, semanticPowerNets, sizes, {
        scale: s,
        maxTileWidth: 460,
        maxTileHeight: 320,
        enableMultiPart: enableTiles
      })];
      while (tiles.length) {
        const shapes = buildShapes(tiles, header);
        if (!shapes.length) throw new Error(`器件 ${tiles[0]?.members[0]?.ref ?? ""} 超出 A4 自动布局范围，请指定落点`);
        const capacity = shapes[0]!.count;
        const candidates = shapes.filter((shape) => shape.count === capacity);
        let chosen = candidates[0]!;
        let region: Rect | undefined;
        for (const sheet of sheets) {
          for (const shape of candidates) {
            region = fitIn(occupied, sheet, shape.w, shape.h);
            if (region) { chosen = shape; break; }
          }
          if (region) break;
        }
        if (!region) {
          let n = sheets.length + 1;
          while (sheets.includes(`P${n}`)) n++;
          sheets.push(`P${n}`);
          region = fitIn(occupied, `P${n}`, chosen.w, chosen.h)!;
        }
        occupied.push(region);
        const { sheet, x, top, w, h } = region;
        if (title) boxes.push({ sheet, title, x, y: top - h, width: w, height: h });
        let left = x + SIDE_PAD;
        let y = top - header;
        for (const [i, tile] of tiles.splice(0, chosen.count).entries()) {
          const col = i % chosen.columns;
          const row = Math.floor(i / chosen.columns);
          if (!col && row) { left = x + SIDE_PAD; y -= chosen.heights[row - 1]!; }
          const cellCx = round5(left + chosen.widths[col]! / 2);
          const cellCy = round5(y - chosen.heights[row]! / 2);
          for (const member of tile.members) {
            nextPlace.push({
              ref: member.ref,
              sheet,
              x: round5(cellCx + member.dx),
              y: round5(cellCy + member.dy),
              ...(member.rotation !== undefined ? { rotation: member.rotation } : {})
            });
          }
          left += chosen.widths[col]!;
        }
      }
    }
    return { sheets, place: nextPlace, boxes };
  };

  // 按真实器件几何总面积与 A4 有效绘图面积比值动态计算缩放密度，不再硬编码器件/分区数量上限
  const initialSheets = spec.sheets?.length ? spec.sheets.length : 1;
  const isMultiGroup = groups.length >= 2;
  const UPPER_A4_AREA = (1120 - 45) * (780 - 210);
  const LOWER_LEFT_A4_AREA = (445 - 45) * (210 - 50);
  const usableA4Area = isMultiGroup ? UPPER_A4_AREA + LOWER_LEFT_A4_AREA : UPPER_A4_AREA;
  const estimatedBaseArea = spec.components.reduce((sum, part) => {
    const pins = resolveSymbolPins(part.symbol, part.customPins);
    const dx = Math.max(0, ...pins.map((pin) => Math.abs(pin.x)));
    const dy = Math.max(0, ...pins.map((pin) => Math.abs(pin.y)));
    const w = Math.max(pins.length >= 6 ? 144 : pins.length >= 3 ? 110 : 94, Math.ceil((dx + (pins.length >= 6 ? 78 : pins.length >= 3 ? 44 : 34)) / 5) * 10);
    const h = Math.max(pins.length >= 6 ? 116 : pins.length >= 3 ? 94 : 84, Math.ceil((dy + (pins.length >= 6 ? 38 : 30)) / 5) * 10);
    return sum + w * h;
  }, 0) + groups.length * 16_000;
  const areaRatio = estimatedBaseArea / usableA4Area;
  // 多分区模块可沿标题栏绕排并平滑缩放到 0.72（保证 ≤42 器件中小板优先排入单页或最多 2 页均衡排版，避免 3 页大半留白）；
  // 单体未分组大清单保持 ≥0.88 清晰间距
  const minReadableScale = isMultiGroup ? 0.72 : 0.88;
  let compactResult: ReturnType<typeof runLayout> | undefined;
  if (initialSheets === 1 && areaRatio <= (isMultiGroup ? 1.65 : 0.45)) {
    const adaptive = Math.max(minReadableScale, Math.min(0.92, Number(Math.sqrt(0.76 / Math.max(0.25, areaRatio)).toFixed(2))));
    const scales = [...new Set([0.94, 0.88, 0.80, adaptive, minReadableScale].filter((v) => v >= minReadableScale))].sort((a, b) => b - a);
    // 优先在标准上区（y >= 210，不探入标题栏左侧）完成单页排版；先尝试启用子电路 Tile，若太紧则回退纯单件单元
    for (const enableTiles of [true, false]) {
      for (const sc of scales) {
        compactResult = runLayout(true, false, sc, enableTiles);
        if (compactResult) break;
      }
      if (compactResult) break;
    }
    if (!compactResult) {
      for (const enableTiles of [true, false]) {
        for (const sc of scales) {
          compactResult = runLayout(true, true, sc, enableTiles);
          if (compactResult) break;
        }
        if (compactResult) break;
      }
    }
  }
  const chosen = compactResult ?? runLayout(false, isMultiGroup, isMultiGroup ? 0.84 : minReadableScale, isMultiGroup || spec.components.length <= 30)!;
  return {
    ...spec,
    sheets: chosen.sheets,
    sch: { ...spec.sch, autoPlaceGroups: groups, place: chosen.place, ...(chosen.boxes.length ? { groups: chosen.boxes } : {}) }
  };
}
