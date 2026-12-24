/**
 * LinEDA - 事务式原理图子电路 Tile 组合器 (sch-tiles)
 *
 * 借鉴分块子电路组合与沙箱预检思路，在功能分组内识别常见局部电路并组合成紧凑刚体 Tile：
 * - `divider` / `rc_filter`：上拉/下拉分压电阻对（含可选并联滤波电容），同 X 竖直对齐；
 * - `crystal`：晶振与两侧对称对地负载电容；
 * - `series_led`：限流电阻与 LED/二极管串联支路，同列直连；
 * - `key`：按键与上拉电阻（含可选消抖电容）；
 * - `rail_bank`：同电源轨并联去耦电容排，等距水平排布形成整齐母线。
 *
 * 每个 Tile 在提交前均执行沙箱几何审计（真实符号外框防撞、引脚最小间距、紧凑尺寸上限），
 * 任一项未通过即整体回退，绝不产生半成品提交，也绝不修改器件或网表。
 */

import type { DesignComponentSpec, DesignPinSpec, DesignSpec } from "../contracts/eda.ts";
import { isGroundNet, isPowerNetName } from "../shared/net-semantics.ts";
import { computeBBox, normalizeAngleDeg, rotateCcw2D, sheetPoint, symbolBoxOnSheet, symbolPinToSheet } from "../eprj3/units.ts";
import { resolveSymbolPins } from "./presets.ts";
import { applySchematicSubcircuitTemplates } from "./sch-templates.ts";

export type SchematicTileRole =
  | "usb_c_sink"
  | "astable_555"
  | "ldo_stage"
  | "mosfet_driver"
  | "divider"
  | "rc_filter"
  | "series_led"
  | "crystal"
  | "key"
  | "rail_bank"
  | "single";

export interface SchematicTileMember {
  readonly ref: string;
  /** 相对 Tile 几何中心的偏移（原理图 10 mil 单位，对齐 5 单位栅格） */
  readonly dx: number;
  readonly dy: number;
  readonly rotation?: number | undefined;
}

export interface SchematicTileUnit {
  readonly role: SchematicTileRole;
  readonly width: number;
  readonly height: number;
  readonly members: readonly SchematicTileMember[];
}

export interface ComposeTilesOptions {
  readonly scale?: number | undefined;
  readonly maxTileWidth?: number | undefined;
  readonly maxTileHeight?: number | undefined;
  readonly enableMultiPart?: boolean | undefined;
}

interface MemberCandidate {
  readonly ref: string;
  readonly x: number;
  readonly y: number;
  readonly rotation?: number | undefined;
}

function round5(v: number): number {
  return Math.round(v / 5) * 5;
}

function refPrefix(ref: string): string {
  const m = /^[A-Za-z]+/.exec(ref.trim());
  return m ? m[0].toUpperCase() : "";
}

function pinDirectionRotation(
  comp: DesignComponentSpec,
  pins: readonly DesignPinSpec[],
  pinNet: string,
  declaredNetByRefPin: ReadonlyMap<string, string>,
  targetDir: "top" | "bottom" | "left" | "right"
): number | undefined {
  if (pins.length !== 2) return undefined;
  const targetPin = pins.find((p) => declaredNetByRefPin.get(`${comp.ref}.${p.number}`) === pinNet);
  if (!targetPin) return undefined;
  // 仅当两脚关于原点近似对称时自动旋转，避免偏移器件中心
  const p0 = pins[0]!;
  const p1 = pins[1]!;
  if (Math.abs(p0.x + p1.x) > 2 || Math.abs(p0.y + p1.y) > 2) return undefined;
  const want =
    targetDir === "top"
      ? [0, 1]
      : targetDir === "bottom"
        ? [0, -1]
        : targetDir === "left"
          ? [-1, 0]
          : [1, 0];
  for (const angle of [0, 90, 180, 270] as const) {
    const rot = rotateCcw2D(targetPin.x, targetPin.y, angle);
    const len = Math.hypot(rot.x, rot.y);
    if (len < 1e-3) continue;
    const dot = (rot.x / len) * want[0]! + (rot.y / len) * want[1]!;
    if (dot > 0.9) return normalizeAngleDeg(angle);
  }
  return undefined;
}

function memberLocalBounds(
  comp: DesignComponentSpec,
  m: MemberCandidate
): {
  readonly box: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number };
  readonly pins: readonly { readonly x: number; readonly y: number }[];
} {
  const symPins = resolveSymbolPins(comp.symbol, comp.customPins);
  const origin = sheetPoint(m.x, m.y);
  const rot = m.rotation ?? 0;
  const absPins = symPins.map((p) => symbolPinToSheet(origin, sheetPoint(p.x, p.y), rot, false));
  const box = comp.symbolBBox
    ? symbolBoxOnSheet(comp.symbolBBox, { x: m.x, y: m.y, rotation: rot })
    : computeBBox(absPins, origin);
  // 两脚共线无厚度符号补出本体最小宽度，防止碰撞检测漏判
  const minX = box.maxX - box.minX < 10 ? (box.minX + box.maxX) / 2 - 8 : box.minX;
  const maxX = box.maxX - box.minX < 10 ? (box.minX + box.maxX) / 2 + 8 : box.maxX;
  const minY = box.maxY - box.minY < 10 ? (box.minY + box.maxY) / 2 - 8 : box.minY;
  const maxY = box.maxY - box.minY < 10 ? (box.minY + box.maxY) / 2 + 8 : box.maxY;
  return {
    box: { minX, minY, maxX, maxY },
    pins: absPins.map((p) => ({ x: p.x, y: p.y }))
  };
}

/** 沙箱校验候选 Tile：验证成员无重复、符号外框零碰撞、引脚间距充足且整体在尺寸预算内 */
function validateAndNormalizeTile(
  role: SchematicTileRole,
  candidates: readonly MemberCandidate[],
  pool: ReadonlySet<string>,
  compByRef: ReadonlyMap<string, DesignComponentSpec>,
  scale: number,
  maxTileWidth: number,
  maxTileHeight: number
): SchematicTileUnit | undefined {
  if (candidates.length < 2) return undefined;
  const seen = new Set<string>();
  for (const c of candidates) {
    if (seen.has(c.ref) || !pool.has(c.ref) || !compByRef.has(c.ref)) return undefined;
    seen.add(c.ref);
  }

  const analyzed = candidates.map((c) => {
    const comp = compByRef.get(c.ref)!;
    return { candidate: c, ...memberLocalBounds(comp, c) };
  });

  const MIN_BODY_GAP = 10;
  const MIN_PIN_DIST = 10;
  for (let i = 0; i < analyzed.length; i += 1) {
    const a = analyzed[i]!;
    for (let j = i + 1; j < analyzed.length; j += 1) {
      const b = analyzed[j]!;
      const overlapX = a.box.minX < b.box.maxX + MIN_BODY_GAP && b.box.minX < a.box.maxX + MIN_BODY_GAP;
      const overlapY = a.box.minY < b.box.maxY + MIN_BODY_GAP && b.box.minY < a.box.maxY + MIN_BODY_GAP;
      if (overlapX && overlapY) return undefined;
      for (const pa of a.pins) {
        for (const pb of b.pins) {
          if (Math.hypot(pa.x - pb.x, pa.y - pb.y) < MIN_PIN_DIST) return undefined;
        }
      }
    }
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const item of analyzed) {
    if (item.box.minX < minX) minX = item.box.minX;
    if (item.box.minY < minY) minY = item.box.minY;
    if (item.box.maxX > maxX) maxX = item.box.maxX;
    if (item.box.maxY > maxY) maxY = item.box.maxY;
    for (const p of item.pins) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }

  const cx = round5((minX + maxX) / 2);
  const cy = round5((minY + maxY) / 2);
  const padX = Math.max(24, round5(34 * scale));
  const padY = Math.max(22, round5(28 * scale));
  const width = Math.ceil((maxX - minX + padX * 2) / 5) * 5;
  const height = Math.ceil((maxY - minY + padY * 2) / 5) * 5;
  if (width > maxTileWidth || height > maxTileHeight) return undefined;

  return {
    role,
    width,
    height,
    members: candidates.map((c) => ({
      ref: c.ref,
      dx: round5(c.x - cx),
      dy: round5(c.y - cy),
      ...(c.rotation !== undefined ? { rotation: c.rotation } : {})
    }))
  };
}

/**
 * 在单个功能分组的未摆放器件列表上运行事务式子电路 Tile 识别与组合。
 * 保证每个输入位号恰好归属一个输出单元，顺序尽量贴近原始拓扑顺序。
 */
export function composeSchematicTiles(
  groupRefs: readonly string[],
  spec: DesignSpec,
  semanticPowerNets: ReadonlySet<string>,
  cellSizes: ReadonlyMap<string, { readonly w: number; readonly h: number }>,
  options?: ComposeTilesOptions
): readonly SchematicTileUnit[] {
  const scale = Math.max(0.68, Math.min(1.0, options?.scale ?? 0.88));
  const maxTileWidth = options?.maxTileWidth ?? 420;
  const maxTileHeight = options?.maxTileHeight ?? 245;
  const enableMultiPart = options?.enableMultiPart !== false;

  const compByRef = new Map(spec.components.map((c) => [c.ref, c] as const));
  const makeSingle = (ref: string): SchematicTileUnit => {
    const sz = cellSizes.get(ref) ?? { w: 95, h: 85 };
    return { role: "single", width: sz.w, height: sz.h, members: [{ ref, dx: 0, dy: 0 }] };
  };

  if (!enableMultiPart || groupRefs.length < 2) {
    return groupRefs.map(makeSingle);
  }

  const isGnd = (net: string): boolean => isGroundNet(net);
  const isPwr = (net: string): boolean =>
    !isGnd(net) && (semanticPowerNets.has(net.trim()) || isPowerNetName(net));
  const isSupply = (net: string): boolean => isGnd(net) || isPwr(net);

  const declaredNetByRefPin = new Map<string, string>();
  const globalNetDegree = new Map<string, number>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    globalNetDegree.set(netName, members.length);
    for (const m of members) {
      if (!declaredNetByRefPin.has(m)) declaredNetByRefPin.set(m, netName);
    }
  }

  const netsByRef = new Map<string, readonly string[]>();
  const pinsByRef = new Map<string, readonly DesignPinSpec[]>();
  for (const ref of groupRefs) {
    const comp = compByRef.get(ref);
    if (!comp) continue;
    const pins = resolveSymbolPins(comp.symbol, comp.customPins);
    pinsByRef.set(ref, pins);
    const nets = [...new Set(
      pins
        .map((p) => declaredNetByRefPin.get(`${ref}.${p.number}`))
        .filter((n): n is string => Boolean(n))
    )];
    netsByRef.set(ref, nets);
  }

  const pool = new Set(groupRefs);
  const orderIndex = new Map(groupRefs.map((r, i) => [r, i] as const));
  const tilesWithAnchor: Array<{ readonly anchorOrder: number; readonly unit: SchematicTileUnit }> = [];

  const commitTile = (role: SchematicTileRole, candidates: readonly MemberCandidate[]): boolean => {
    const unit = validateAndNormalizeTile(role, candidates, pool, compByRef, scale, maxTileWidth, maxTileHeight);
    if (!unit) return false;
    let minOrder = Number.POSITIVE_INFINITY;
    for (const m of unit.members) {
      pool.delete(m.ref);
      const ord = orderIndex.get(m.ref) ?? 0;
      if (ord < minOrder) minOrder = ord;
    }
    tilesWithAnchor.push({ anchorOrder: minOrder, unit });
    return true;
  };

  const twoPinOtherNet = (ref: string, net: string): string | undefined => {
    const nets = netsByRef.get(ref);
    if (!nets || nets.length !== 2) return undefined;
    return nets[0] === net ? nets[1] : nets[1] === net ? nets[0] : undefined;
  };

  const findTwoPin = (
    prefixes: readonly string[],
    requiredNet: string,
    otherPredicate: (other: string) => boolean,
    skip?: ReadonlySet<string>
  ): string | undefined => {
    for (const ref of groupRefs) {
      if (!pool.has(ref) || skip?.has(ref)) continue;
      if (!prefixes.includes(refPrefix(ref))) continue;
      const pins = pinsByRef.get(ref);
      if (!pins || pins.length !== 2) continue;
      const other = twoPinOtherNet(ref, requiredNet);
      if (other && otherPredicate(other)) return ref;
    }
    return undefined;
  };

  // 0. 高频功能子电路教科书模板（Type-C 受电、555 定时阶梯、LDO 稳压链、MOSFET 开关驱动）
  applySchematicSubcircuitTemplates({
    groupRefs,
    spec,
    pool,
    compByRef,
    pinsByRef,
    netsByRef,
    declaredNetByRefPin,
    scale,
    isGnd,
    isPwr,
    isSupply,
    refPrefix,
    twoPinOtherNet,
    findTwoPin,
    pinDirectionRotation: (comp, pins, pinNet, targetDir) =>
      pinDirectionRotation(comp, pins, pinNet, declaredNetByRefPin, targetDir),
    commitTile
  });

  // 1. 晶振 + 两侧对地负载电容
  for (const ref of groupRefs) {
    if (!pool.has(ref) || !["Y", "X", "XTAL"].includes(refPrefix(ref))) continue;
    const pins = pinsByRef.get(ref) ?? [];
    const sigPins = pins
      .map((p) => ({ pin: p, net: declaredNetByRefPin.get(`${ref}.${p.number}`) }))
      .filter((x): x is { readonly pin: DesignPinSpec; readonly net: string } => Boolean(x.net && !isSupply(x.net)));
    if (sigPins.length !== 2) continue;
    const sorted = [...sigPins].sort((a, b) => a.pin.x - b.pin.x);
    const leftNet = sorted[0]!.net;
    const rightNet = sorted[1]!.net;
    if (leftNet === rightNet) continue;
    const cLeft = findTwoPin(["C"], leftNet, isGnd);
    if (!cLeft) continue;
    const gndNet = twoPinOtherNet(cLeft, leftNet)!;
    const cRight = findTwoPin(["C"], rightNet, (n) => n === gndNet, new Set([cLeft]));
    if (!cRight) continue;
    const halfW = Math.max(25, ...pins.map((p) => Math.abs(p.x)));
    const capDx = round5(Math.max(45, halfW + 15));
    const capY = -round5(Math.max(40, 48 * scale));
    const xtalY = round5(Math.max(25, 32 * scale));
    commitTile("crystal", [
      { ref, x: 0, y: xtalY, rotation: 0 },
      {
        ref: cLeft,
        x: -capDx,
        y: capY,
        rotation: pinDirectionRotation(compByRef.get(cLeft)!, pinsByRef.get(cLeft)!, leftNet, declaredNetByRefPin, "top")
      },
      {
        ref: cRight,
        x: capDx,
        y: capY,
        rotation: pinDirectionRotation(compByRef.get(cRight)!, pinsByRef.get(cRight)!, rightNet, declaredNetByRefPin, "top")
      }
    ]);
  }

  // 2. 按键 + 上拉电阻 (+ 可选对地消抖电容)
  for (const ref of groupRefs) {
    if (!pool.has(ref) || !["SW", "KEY", "K"].includes(refPrefix(ref))) continue;
    const pins = pinsByRef.get(ref) ?? [];
    const nets = netsByRef.get(ref) ?? [];
    if (pins.length !== 2 || nets.length !== 2) continue;
    const gndNet = nets.find(isGnd);
    const sigNet = nets.find((n) => !isGnd(n));
    if (!gndNet || !sigNet || isSupply(sigNet)) continue;
    const rUp = findTwoPin(["R"], sigNet, isPwr);
    if (!rUp) continue;
    const hiNet = twoPinOtherNet(rUp, sigNet)!;
    const cDeb = findTwoPin(["C"], sigNet, (n) => n === gndNet);
    const halfDx = round5(Math.max(40, 48 * scale));
    const halfDy = round5(Math.max(35, 42 * scale));
    const members: MemberCandidate[] = [
      {
        ref: rUp,
        x: -halfDx,
        y: halfDy,
        rotation: pinDirectionRotation(compByRef.get(rUp)!, pinsByRef.get(rUp)!, hiNet, declaredNetByRefPin, "top")
      },
      { ref, x: halfDx, y: 0, rotation: 0 }
    ];
    if (cDeb) {
      members.push({
        ref: cDeb,
        x: -halfDx,
        y: -halfDy,
        rotation: pinDirectionRotation(compByRef.get(cDeb)!, pinsByRef.get(cDeb)!, sigNet, declaredNetByRefPin, "top")
      });
    }
    commitTile("key", members);
  }

  // 3. 分压电阻 / 复位 RC 网络（上拉电源↔中间信号 + 下拉中间信号↔地 + 可选并联滤波电容）
  const groupSignalNets = [...new Set(
    groupRefs.flatMap((r) => (netsByRef.get(r) ?? []).filter((n) => !isSupply(n)))
  )];
  for (const midNet of groupSignalNets) {
    const rTop = findTwoPin(["R"], midNet, isPwr);
    if (!rTop) continue;
    const hiNet = twoPinOtherNet(rTop, midNet)!;
    const bot =
      findTwoPin(["R"], midNet, isGnd, new Set([rTop])) ??
      findTwoPin(["C"], midNet, isGnd, new Set([rTop]));
    if (!bot) continue;
    const loNet = twoPinOtherNet(bot, midNet)!;
    const isDivider = refPrefix(bot) === "R";
    const cFilt = isDivider ? findTwoPin(["C"], midNet, (n) => n === loNet, new Set([rTop, bot])) : undefined;
    const halfDy = round5(Math.max(38, 44 * scale));
    const members: MemberCandidate[] = [
      {
        ref: rTop,
        x: 0,
        y: halfDy,
        rotation: pinDirectionRotation(compByRef.get(rTop)!, pinsByRef.get(rTop)!, hiNet, declaredNetByRefPin, "top")
      },
      {
        ref: bot,
        x: 0,
        y: -halfDy,
        rotation: pinDirectionRotation(compByRef.get(bot)!, pinsByRef.get(bot)!, midNet, declaredNetByRefPin, "top")
      }
    ];
    if (cFilt) {
      members.push({
        ref: cFilt,
        x: round5(Math.max(55, 65 * scale)),
        y: -halfDy,
        rotation: pinDirectionRotation(compByRef.get(cFilt)!, pinsByRef.get(cFilt)!, midNet, declaredNetByRefPin, "top")
      });
    }
    commitTile(isDivider ? "divider" : "rc_filter", members);
  }

  // 4. 限流电阻 + LED / 二极管串联支路（两脚间私有 2 脚信号网）
  for (const ref of groupRefs) {
    if (!pool.has(ref) || !["LED", "D"].includes(refPrefix(ref))) continue;
    const pins = pinsByRef.get(ref) ?? [];
    const nets = netsByRef.get(ref) ?? [];
    if (pins.length !== 2 || nets.length !== 2) continue;
    const midNet = nets.find((n) => !isSupply(n) && (globalNetDegree.get(n) ?? 0) === 2);
    if (!midNet) continue;
    const res = findTwoPin(["R"], midNet, () => true, new Set([ref]));
    if (!res) continue;
    const resOther = twoPinOtherNet(res, midNet)!;
    const ledOther = twoPinOtherNet(ref, midNet)!;
    const resOnTop = isPwr(resOther) || isGnd(ledOther);
    const halfDy = round5(Math.max(38, 44 * scale));
    const resTopNet = resOnTop ? resOther : midNet;
    const ledTopNet = resOnTop ? midNet : ledOther;
    commitTile("series_led", [
      {
        ref: res,
        x: 0,
        y: resOnTop ? halfDy : -halfDy,
        rotation: pinDirectionRotation(compByRef.get(res)!, pinsByRef.get(res)!, resTopNet, declaredNetByRefPin, "top")
      },
      {
        ref,
        x: 0,
        y: resOnTop ? -halfDy : halfDy,
        rotation: pinDirectionRotation(compByRef.get(ref)!, pinsByRef.get(ref)!, ledTopNet, declaredNetByRefPin, "top")
      }
    ]);
  }

  // 5. 同电源轨并联去耦电容排（2–4 颗）
  const capBanks = new Map<string, { readonly hiNet: string; readonly refs: string[] }>();
  for (const ref of groupRefs) {
    if (!pool.has(ref) || refPrefix(ref) !== "C") continue;
    const pins = pinsByRef.get(ref) ?? [];
    const nets = netsByRef.get(ref) ?? [];
    if (pins.length !== 2 || nets.length !== 2) continue;
    const hiNet = nets.find(isPwr);
    const loNet = nets.find(isGnd);
    if (!hiNet || !loNet) continue;
    const key = `${hiNet}|${loNet}`;
    const entry = capBanks.get(key) ?? { hiNet, refs: [] };
    entry.refs.push(ref);
    capBanks.set(key, entry);
  }
  for (const { hiNet, refs } of capBanks.values()) {
    let idx = 0;
    while (refs.length - idx >= 2) {
      const remaining = refs.length - idx;
      const chunkSize = remaining === 5 || remaining === 6 ? 3 : Math.min(4, remaining);
      const chunk = refs.slice(idx, idx + chunkSize);
      idx += chunkSize;
      const pitch = round5(Math.max(55, 65 * scale));
      const members: MemberCandidate[] = chunk.map((ref, ci) => ({
        ref,
        x: ci * pitch,
        y: 0,
        rotation: pinDirectionRotation(compByRef.get(ref)!, pinsByRef.get(ref)!, hiNet, declaredNetByRefPin, "top")
      }));
      commitTile("rail_bank", members);
    }
  }

  // 剩余未编组器件保持独立单件单元
  for (const ref of groupRefs) {
    if (!pool.has(ref)) continue;
    tilesWithAnchor.push({
      anchorOrder: orderIndex.get(ref) ?? 0,
      unit: makeSingle(ref)
    });
  }

  tilesWithAnchor.sort((a, b) => a.anchorOrder - b.anchorOrder);
  return tilesWithAnchor.map((x) => x.unit);
}
