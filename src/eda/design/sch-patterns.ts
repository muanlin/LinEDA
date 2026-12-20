/**
 * LinEDA - 原理图子电路拓扑排序与 PMARS / Sugiyama 轻量排布辅助 (sch-patterns)
 *
 * 借鉴 tscircuit (PMARS) 与 ELK (Sugiyama 端口重心排序) 思想：
 * 在每个功能模块框内，按「输入接口 → 核心 IC/开关 → 信号串联/下拉阻容（按所连引脚 Y 坐标重心对齐）→ 输出/去耦」
 * 排序器件，使同框内引脚连线尽量短直、减少交叉并显著压缩模块框无效留白。
 */

import type { DesignComponentSpec, DesignSpec } from "../contracts/eda.ts";
import { isGroundNet, isPowerNetName } from "../shared/net-semantics.ts";
import { resolveSymbolPins } from "./presets.ts";

function classifySchFlowLayer(comp: DesignComponentSpec): number {
  const ref = comp.ref.toUpperCase();
  const sym = comp.symbol.toUpperCase();
  const val = comp.value.toUpperCase();
  const marker = `${ref} ${sym} ${val}`;
  if (/^(?:J|CN|USBC|SW|KEY|BTN)(?:\d|_|$)/.test(ref) || /USB|TYPE-?C|HDR|CONN|SWITCH/.test(marker)) {
    return 0; // 输入/接口/开关
  }
  if (/^(?:U|IC)(?:\d|_|$)/.test(ref)) {
    return 1; // 核心 IC
  }
  if (/^(?:Q|M|T)(?:\d|_|$)/.test(ref)) {
    return 2; // 有源开关/三极管/MOS
  }
  if (/^(?:LED|D|BZ|SPK)(?:\d|_|$)/.test(ref) || /LED|发光/.test(marker)) {
    return 4; // 输出指示/执行件
  }
  return 3; // 无源阻容电感（后续按所连锚点与引脚 Y 坐标归位）
}

/**
 * 对单个功能分组内的器件按信号流层级 + 引脚 Y 重心排序（不增删器件，仅优化排布顺序）。
 */
export function orderGroupRefsByTopology(
  refs: readonly string[],
  spec: DesignSpec,
  semanticPowerNets?: ReadonlySet<string>
): string[] {
  if (refs.length <= 2) return [...refs];

  const refSet = new Set(refs);
  const compByRef = new Map(spec.components.map((c) => [c.ref, c] as const));
  const pinYByRefPin = new Map<string, number>();
  for (const ref of refs) {
    const comp = compByRef.get(ref);
    if (!comp) continue;
    for (const pin of resolveSymbolPins(comp.symbol, comp.customPins)) {
      pinYByRefPin.set(`${ref}.${pin.number}`, pin.y);
    }
  }

  const isSupplyOrGnd = (net: string): boolean =>
    isGroundNet(net) || Boolean(semanticPowerNets?.has(net.trim())) || isPowerNetName(net);

  // 构建同组内的信号邻接表（记录连接到锚点器件时的引脚 Y 坐标）
  const anchors = refs.filter((r) => {
    const c = compByRef.get(r);
    return c !== undefined && classifySchFlowLayer(c) <= 2;
  });
  const anchorOrder = new Map(
    [...anchors]
      .sort((a, b) => {
        const la = classifySchFlowLayer(compByRef.get(a)!);
        const lb = classifySchFlowLayer(compByRef.get(b)!);
        if (la !== lb) return la - lb;
        return a.localeCompare(b, "en", { numeric: true });
      })
      .map((r, i) => [r, i] as const)
  );

  // 为每个非锚点器件找到其主要信号归属锚点及该锚点上的平均引脚 Y（Sugiyama 重心）
  const primaryAnchorIdx = new Map<string, number>();
  const barycenterY = new Map<string, number>();
  const isDecouplingCap = new Set<string>();

  for (const ref of refs) {
    const comp = compByRef.get(ref);
    if (!comp) continue;
    if (anchorOrder.has(ref)) {
      primaryAnchorIdx.set(ref, anchorOrder.get(ref)!);
      barycenterY.set(ref, 0);
      continue;
    }

    let bestAnchor = Number.POSITIVE_INFINITY;
    let sumY = 0;
    let countY = 0;
    let touchesPower = false;
    let touchesGnd = false;
    let touchesSignal = false;

    for (const [netName, members] of Object.entries(spec.nets)) {
      const hasMe = members.some((m) => m.startsWith(`${ref}.`));
      if (!hasMe) continue;
      if (isGroundNet(netName)) {
        touchesGnd = true;
        continue;
      }
      if (isSupplyOrGnd(netName)) {
        touchesPower = true;
      } else {
        touchesSignal = true;
      }
      for (const m of members) {
        const dot = m.indexOf(".");
        if (dot <= 0) continue;
        const peerRef = m.slice(0, dot);
        if (peerRef === ref || !refSet.has(peerRef)) continue;
        const aIdx = anchorOrder.get(peerRef);
        if (aIdx !== undefined) {
          if (!isSupplyOrGnd(netName) || bestAnchor === Number.POSITIVE_INFINITY) {
            if (aIdx < bestAnchor) bestAnchor = aIdx;
            const py = pinYByRefPin.get(m);
            if (py !== undefined) {
              sumY += py;
              countY += 1;
            }
          }
        }
      }
    }

    if (/^C(?:\d|_)/i.test(ref) && touchesPower && touchesGnd && !touchesSignal) {
      isDecouplingCap.add(ref);
    }
    primaryAnchorIdx.set(ref, Number.isFinite(bestAnchor) ? bestAnchor : anchors.length + 1);
    barycenterY.set(ref, countY > 0 ? sumY / countY : -999);
  }

  return [...refs].sort((a, b) => {
    const ca = compByRef.get(a);
    const cb = compByRef.get(b);
    if (!ca || !cb) return a.localeCompare(b, "en", { numeric: true });
    // 按锚点归属分簇：锚点本身排在簇首，随后紧跟其信号串联/下拉阻容（按引脚从上到下），最后是输出与去耦电容
    const aa = primaryAnchorIdx.get(a) ?? 99;
    const ab = primaryAnchorIdx.get(b) ?? 99;
    if (aa !== ab) return aa - ab;

    const aIsAnchor = anchorOrder.has(a);
    const bIsAnchor = anchorOrder.has(b);
    if (aIsAnchor !== bIsAnchor) return aIsAnchor ? -1 : 1;

    const aDec = isDecouplingCap.has(a) ? 1 : 0;
    const bDec = isDecouplingCap.has(b) ? 1 : 0;
    if (aDec !== bDec) return aDec - bDec;

    const la = classifySchFlowLayer(ca);
    const lb = classifySchFlowLayer(cb);
    if (la !== lb) return la - lb;

    const ya = barycenterY.get(a) ?? -999;
    const yb = barycenterY.get(b) ?? -999;
    if (Math.abs(yb - ya) > 1) return yb - ya; // 原理图 Y 轴向上：高位引脚优先

    return a.localeCompare(b, "en", { numeric: true });
  });
}
