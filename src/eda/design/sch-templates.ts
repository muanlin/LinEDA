/**
 * LinEDA - 原理图标准子电路拓扑模板库 (sch-templates)
 *
 * 结合子电路模式识别与 `sch-tiles` 沙箱碰撞守卫，为高频电子功能块生成教科书级左→右信号流、
 * 上电源/下接地标准几何排布：
 * - `usb_c_sink`：Type-C 接口(左) + CC1/CC2 独立 5.1kΩ 下拉电阻(右竖排) + 可选 VBUS TVS
 * - `ldo_stage`：输入滤波电容(左) → LDO 芯片(中) → 输出滤波电容(右)
 * - `astable_555`：R_A/R_B/C 定时阶梯(左竖排) → CMOS 555 定时器(中) + 可选 CONT 去耦电容(下右)
 * - `mosfet_driver`：栅极电阻(左) → MOS 开关管(中) + 可选源极负反馈电阻(下)
 *
 * 所有模板成员均交由 `commitTile` 沙箱校验（真实符号外框零重叠、引脚间距与尺寸预算），
 * 任一几何约束不满足即安全回退，绝不增删器件或修改网表。
 */

import type { DesignComponentSpec, DesignPinSpec, DesignSpec } from "../contracts/eda.ts";
import type { SchematicTileRole } from "./sch-tiles.ts";

export interface TemplateMemberCandidate {
  readonly ref: string;
  readonly x: number;
  readonly y: number;
  readonly rotation?: number | undefined;
}

export interface SubcircuitTemplateContext {
  readonly groupRefs: readonly string[];
  readonly spec: DesignSpec;
  readonly pool: ReadonlySet<string>;
  readonly compByRef: ReadonlyMap<string, DesignComponentSpec>;
  readonly pinsByRef: ReadonlyMap<string, readonly DesignPinSpec[]>;
  readonly netsByRef: ReadonlyMap<string, readonly string[]>;
  readonly declaredNetByRefPin: ReadonlyMap<string, string>;
  readonly scale: number;
  readonly isGnd: (net: string) => boolean;
  readonly isPwr: (net: string) => boolean;
  readonly isSupply: (net: string) => boolean;
  readonly refPrefix: (ref: string) => string;
  readonly twoPinOtherNet: (ref: string, net: string) => string | undefined;
  readonly findTwoPin: (
    prefixes: readonly string[],
    requiredNet: string,
    otherPredicate: (other: string) => boolean,
    skip?: ReadonlySet<string>
  ) => string | undefined;
  readonly pinDirectionRotation: (
    comp: DesignComponentSpec,
    pins: readonly DesignPinSpec[],
    pinNet: string,
    targetDir: "top" | "bottom" | "left" | "right"
  ) => number | undefined;
  readonly commitTile: (role: SchematicTileRole, candidates: readonly TemplateMemberCandidate[]) => boolean;
}

function isResistorComp(comp: DesignComponentSpec): boolean {
  const sym = comp.symbol.trim().toUpperCase();
  if (sym === "RES" || sym === "R" || sym === "RESISTOR") return true;
  if (/^R(?:0201|0402|0603|0805|1206|1210)\b|^RES[-_]/i.test(comp.footprint)) return true;
  return /^R(?:\d|[A-Z_]{1,8}$)/i.test(comp.ref.trim()) && !/^(?:REL|REG|RST|RTC)/i.test(comp.ref.trim());
}

function isCapacitorComp(comp: DesignComponentSpec): boolean {
  const sym = comp.symbol.trim().toUpperCase();
  if (sym === "CAP" || sym === "C" || sym === "CAPACITOR") return true;
  if (/^C(?:0201|0402|0603|0805|1206|1210)\b|^CAP[-_]/i.test(comp.footprint)) return true;
  return /^C(?:\d|[A-Z_]{1,8}$)/i.test(comp.ref.trim()) && !/^(?:CN|CON|CLK|CR|CS)/i.test(comp.ref.trim());
}

function isDiodeComp(comp: DesignComponentSpec): boolean {
  const sym = comp.symbol.trim().toUpperCase();
  if (/^(?:D|DIODE|TVS|ESD|ZENER|SCHOTTKY)$/i.test(sym)) return true;
  return /^(?:D|TVS|ESD)(?:\d|[A-Z_]*\d|$)/i.test(comp.ref.trim());
}

function round5(v: number): number {
  return Math.round(v / 5) * 5;
}

function symbolHalfWidth(comp: DesignComponentSpec, pins: readonly DesignPinSpec[]): number {
  if (comp.symbolBBox) {
    return Math.max(20, (comp.symbolBBox.maxX - comp.symbolBBox.minX) / 2);
  }
  return Math.max(20, ...pins.map((p) => Math.abs(p.x)));
}

function symbolHalfHeight(comp: DesignComponentSpec, pins: readonly DesignPinSpec[]): number {
  if (comp.symbolBBox) {
    return Math.max(20, (comp.symbolBBox.maxY - comp.symbolBBox.minY) / 2);
  }
  return Math.max(20, ...pins.map((p) => Math.abs(p.y)));
}

/**
 * 在当前功能组未编组器件池中匹配并提交标准子电路原理图模板。
 * 匹配顺序：Type-C 受电口 → 555 定时阶梯 → LDO 稳压链 → MOSFET 开关驱动级。
 */
export function applySchematicSubcircuitTemplates(ctx: SubcircuitTemplateContext): void {
  const {
    groupRefs,
    pool,
    compByRef,
    pinsByRef,
    declaredNetByRefPin,
    scale,
    isGnd,
    isPwr,
    isSupply,
    refPrefix,
    twoPinOtherNet,
    pinDirectionRotation,
    commitTile
  } = ctx;

  const findPassive = (
    kind: "R" | "C" | "D",
    requiredNet: string,
    otherPredicate: (other: string) => boolean,
    skip?: ReadonlySet<string>
  ): string | undefined => {
    for (const ref of groupRefs) {
      if (!pool.has(ref) || skip?.has(ref)) continue;
      const comp = compByRef.get(ref);
      if (!comp) continue;
      const matchKind =
        kind === "R" ? isResistorComp(comp) : kind === "C" ? isCapacitorComp(comp) : isDiodeComp(comp);
      if (!matchKind) continue;
      const pins = pinsByRef.get(ref);
      if (!pins || pins.length !== 2) continue;
      const other = twoPinOtherNet(ref, requiredNet);
      if (other && otherPredicate(other)) return ref;
    }
    return undefined;
  };

  // 1. USB-C 受电接口模板：插座居左，CC1/CC2 下拉电阻在右侧竖直对地（可选 VBUS TVS 在更右侧）
  for (const ref of groupRefs) {
    if (!pool.has(ref)) continue;
    const comp = compByRef.get(ref);
    if (!comp) continue;
    const marker = `${comp.ref} ${comp.symbol} ${comp.value} ${comp.device ?? ""} ${comp.footprint}`;
    if (!/type[-_ ]?c|usb[-_ ]?c/i.test(marker)) continue;
    const pins = pinsByRef.get(ref) ?? [];
    const cc1Pin = pins.find((p) => /^cc1$/i.test(p.name.trim()) || /^a5$/i.test(p.number.trim()));
    const cc2Pin = pins.find((p) => /^cc2$/i.test(p.name.trim()) || /^b5$/i.test(p.number.trim()));
    if (!cc1Pin || !cc2Pin) continue;
    const cc1Net = declaredNetByRefPin.get(`${ref}.${cc1Pin.number}`);
    const cc2Net = declaredNetByRefPin.get(`${ref}.${cc2Pin.number}`);
    if (!cc1Net || !cc2Net || cc1Net === cc2Net || isSupply(cc1Net) || isSupply(cc2Net)) continue;
    const rCc1 = findPassive("R", cc1Net, isGnd);
    const rCc2 = rCc1 ? findPassive("R", cc2Net, isGnd, new Set([rCc1])) : undefined;
    if (!rCc1 || !rCc2) continue;

    const hw = symbolHalfWidth(comp, pins);
    const ccX = round5(hw + Math.max(55, 65 * scale));
    const ccDy = round5(Math.max(42, 50 * scale));
    const members: TemplateMemberCandidate[] = [
      { ref, x: 0, y: 0, rotation: 0 },
      {
        ref: rCc1,
        x: ccX,
        y: ccDy,
        rotation: pinDirectionRotation(compByRef.get(rCc1)!, pinsByRef.get(rCc1)!, cc1Net, "top")
      },
      {
        ref: rCc2,
        x: ccX,
        y: -ccDy,
        rotation: pinDirectionRotation(compByRef.get(rCc2)!, pinsByRef.get(rCc2)!, cc2Net, "top")
      }
    ];
    // 可选 VBUS TVS 二极管：若同组存在两脚二极管跨接 VBUS↔GND，置右侧竖直对齐
    const vbusPin = pins.find((p) => /^vbus$/i.test(p.name.trim()) || /^(?:a4|b4|a9|b9|a4b9|b4a9)$/i.test(p.number.trim()));
    const vbusNet = vbusPin ? declaredNetByRefPin.get(`${ref}.${vbusPin.number}`) : undefined;
    if (vbusNet && isPwr(vbusNet)) {
      const tvs = findPassive("D", vbusNet, isGnd, new Set([rCc1, rCc2]));
      if (tvs) {
        members.push({
          ref: tvs,
          x: round5(ccX + Math.max(55, 65 * scale)),
          y: 0,
          rotation: pinDirectionRotation(compByRef.get(tvs)!, pinsByRef.get(tvs)!, vbusNet, "top")
        });
      }
    }
    commitTile("usb_c_sink", members);
  }

  // 2. 555 无稳态定时阶梯模板：R_A(上) + R_B(中) + C_timing(下) 组成左侧竖直 RC 链 + 555 IC 居中 (+ 可选 CONT 滤波电容)
  for (const ref of groupRefs) {
    if (!pool.has(ref) || !["U", "IC"].includes(refPrefix(ref))) continue;
    const comp = compByRef.get(ref);
    if (!comp) continue;
    const marker = `${comp.value} ${comp.device ?? ""} ${comp.symbol}`;
    if (!/\b(?:NE|LM|LMC|TLC|ICM|NA|SA|SE)?555/i.test(marker)) continue;
    const pins = pinsByRef.get(ref) ?? [];
    const dischPin = pins.find((p) => /disch/i.test(p.name));
    const thresPin = pins.find((p) => /thr/i.test(p.name));
    if (!dischPin || !thresPin) continue;
    const dischNet = declaredNetByRefPin.get(`${ref}.${dischPin.number}`);
    const thresNet = declaredNetByRefPin.get(`${ref}.${thresPin.number}`);
    if (!dischNet || !thresNet || dischNet === thresNet || isSupply(dischNet) || isSupply(thresNet)) continue;
    const rA = findPassive("R", dischNet, isPwr);
    const rB = rA ? findPassive("R", dischNet, (n) => n === thresNet, new Set([rA])) : undefined;
    const cTiming = rA && rB ? findPassive("C", thresNet, isGnd, new Set([rA, rB])) : undefined;
    if (!rA || !rB || !cTiming) continue;

    const hw = symbolHalfWidth(comp, pins);
    const ladderX = -round5(hw + Math.max(55, 65 * scale));
    const stepY = round5(Math.max(55, 65 * scale));
    const rATopNet = twoPinOtherNet(rA, dischNet)!;
    const members: TemplateMemberCandidate[] = [
      { ref, x: 0, y: 0, rotation: 0 },
      {
        ref: rA,
        x: ladderX,
        y: stepY,
        rotation: pinDirectionRotation(compByRef.get(rA)!, pinsByRef.get(rA)!, rATopNet, "top")
      },
      {
        ref: rB,
        x: ladderX,
        y: 0,
        rotation: pinDirectionRotation(compByRef.get(rB)!, pinsByRef.get(rB)!, dischNet, "top")
      },
      {
        ref: cTiming,
        x: ladderX,
        y: -stepY,
        rotation: pinDirectionRotation(compByRef.get(cTiming)!, pinsByRef.get(cTiming)!, thresNet, "top")
      }
    ];
    const contPin = pins.find((p) => /cont|ctrl/i.test(p.name));
    const contNet = contPin ? declaredNetByRefPin.get(`${ref}.${contPin.number}`) : undefined;
    if (contNet && !isSupply(contNet)) {
      const cCont = findPassive("C", contNet, isGnd, new Set([rA, rB, cTiming]));
      if (cCont) {
        members.push({
          ref: cCont,
          x: round5(hw + Math.max(50, 60 * scale)),
          y: -round5(Math.max(35, 42 * scale)),
          rotation: pinDirectionRotation(compByRef.get(cCont)!, pinsByRef.get(cCont)!, contNet, "top")
        });
      }
    }
    commitTile("astable_555", members);
  }

  // 3. LDO 稳压级模板：输入去耦电容(左) → LDO 芯片(中) → 输出去耦电容(右)
  for (const ref of groupRefs) {
    if (!pool.has(ref) || !["U", "IC"].includes(refPrefix(ref))) continue;
    const comp = compByRef.get(ref);
    if (!comp) continue;
    const pins = pinsByRef.get(ref) ?? [];
    if (pins.length < 3 || pins.length > 6) continue;
    const vinPin = pins.find((p) => /^(?:v?in|vdd)$/i.test(p.name.trim()));
    const voutPin = pins.find((p) => /^(?:v?out|vo)$/i.test(p.name.trim()));
    const gndPin = pins.find((p) => /^(?:gnd|vss)$/i.test(p.name.trim()));
    if (!vinPin || !voutPin || !gndPin) continue;
    const vinNet = declaredNetByRefPin.get(`${ref}.${vinPin.number}`);
    const voutNet = declaredNetByRefPin.get(`${ref}.${voutPin.number}`);
    if (!vinNet || !voutNet || vinNet === voutNet || isGnd(vinNet) || isGnd(voutNet)) continue;
    const cIn = findPassive("C", vinNet, isGnd);
    const cOut = findPassive("C", voutNet, isGnd, cIn ? new Set([cIn]) : undefined);
    if (!cIn && !cOut) continue;

    const hw = symbolHalfWidth(comp, pins);
    const dx = round5(hw + Math.max(55, 65 * scale));
    const members: TemplateMemberCandidate[] = [{ ref, x: 0, y: 0, rotation: 0 }];
    if (cIn) {
      members.push({
        ref: cIn,
        x: -dx,
        y: 0,
        rotation: pinDirectionRotation(compByRef.get(cIn)!, pinsByRef.get(cIn)!, vinNet, "top")
      });
    }
    if (cOut) {
      members.push({
        ref: cOut,
        x: dx,
        y: 0,
        rotation: pinDirectionRotation(compByRef.get(cOut)!, pinsByRef.get(cOut)!, voutNet, "top")
      });
    }
    commitTile("ldo_stage", members);
  }

  // 4. MOSFET 开关/线性驱动级模板：栅极电阻(左) → MOS 管(中) + 可选源极负反馈电阻(下)
  for (const ref of groupRefs) {
    if (!pool.has(ref) || !["Q", "M"].includes(refPrefix(ref))) continue;
    const comp = compByRef.get(ref);
    if (!comp) continue;
    const pins = pinsByRef.get(ref) ?? [];
    if (pins.length !== 3) continue;
    const gPin = pins.find((p) => /^(?:g|gate)$/i.test(p.name.trim()));
    const sPin = pins.find((p) => /^(?:s|src|source)$/i.test(p.name.trim()));
    if (!gPin || !sPin) continue;
    const gateNet = declaredNetByRefPin.get(`${ref}.${gPin.number}`);
    const srcNet = declaredNetByRefPin.get(`${ref}.${sPin.number}`);
    if (!gateNet || isSupply(gateNet)) continue;

    const rGate = findPassive("R", gateNet, () => true);
    const rSrc = srcNet && !isSupply(srcNet)
      ? findPassive("R", srcNet, isGnd, rGate ? new Set([rGate]) : undefined)
      : undefined;
    if (!rGate && !rSrc) continue;

    const hw = symbolHalfWidth(comp, pins);
    const hh = symbolHalfHeight(comp, pins);
    const members: TemplateMemberCandidate[] = [{ ref, x: 0, y: 0, rotation: 0 }];
    if (rGate) {
      const other = twoPinOtherNet(rGate, gateNet)!;
      const isPullDown = isGnd(other);
      members.push({
        ref: rGate,
        x: -round5(hw + Math.max(55, 62 * scale)),
        y: isPullDown ? -round5(Math.max(20, 25 * scale)) : 0,
        rotation: pinDirectionRotation(
          compByRef.get(rGate)!,
          pinsByRef.get(rGate)!,
          isPullDown ? gateNet : other,
          isPullDown ? "top" : "left"
        )
      });
    }
    if (rSrc && srcNet) {
      members.push({
        ref: rSrc,
        x: 0,
        y: -round5(hh + Math.max(48, 56 * scale)),
        rotation: pinDirectionRotation(compByRef.get(rSrc)!, pinsByRef.get(rSrc)!, srcNet, "top")
      });
    }
    commitTile("mosfet_driver", members);
  }
}
