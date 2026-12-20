/**
 * LinEDA - 极性/引脚语义启发式预检 (polarity-gate)
 *
 * 基于真实符号引脚名（器件库注入的 customPins 或内置预设），拦截「连通性全绿但电气错误」的高发语义故障：
 * - `PRE013`：两脚极性器件（LED/二极管）A/K 与网络语义或电源/地拓扑冲突，疑似极性接反
 * - `PRE014`：NPN 三极管集电极直接接地而发射极未接地（或发射极直接接电源），疑似 C/E 接反
 * - `PRE015`：用共享 "NC" 网络模拟悬空，实际把多个引脚电气短接（应使用 ncPins 声明）
 *
 * 全部为 warning 级启发式，不阻断构建；引脚编号一律以 eda_lib_pins / eda_lib_resolve 返回为准。
 */

import type { ConnectivityIssue, DesignPinSpec, DesignSpec } from "../contracts/eda.ts";
import { collectSemanticPowerNets, isGroundNet, isPowerNetName } from "../shared/net-semantics.ts";

const CATHODE_HINT = /(_K$|_K_|^K_|CATHODE|_NEG$)/i;
const ANODE_HINT = /(_A$|_A_|^A_|ANODE|_POS$|\dA$)/i;
const NPN_MARKER = /\bNPN\b|S8050|SS8050|S9013|S9014|2N3904|2N2222|MMBT3904|MMBT2222|BC847|BC817/i;
const OPEN_DRAIN_PIN_RE = /^(?:CHRG|STDBY|FAULT|PG|PGOOD|OD|INT|ALERT|DONE|STAT\d?)(?:#|_?N)?$/i;
const LOW_SIDE_SWITCH_RE = /2N7002|AO3400|SI2302|BSS138|NMOS|N[-_ ]?MOS|\bNPN\b|S8050|SS8050|2N3904|2N2222|MMBT3904/i;

function findPin(pins: readonly DesignPinSpec[], names: readonly string[]): DesignPinSpec | undefined {
  return pins.find((p) => names.includes(p.name.trim().toUpperCase()));
}

/**
 * 对已解析引脚表执行极性/语义启发式检查，返回 warning 级问题列表。
 * `pinsByRef` 为连通性门禁解析出的真实符号引脚表（含器件库注入）。
 */
export function checkDesignPolarity(
  spec: DesignSpec,
  pinsByRef: ReadonlyMap<string, readonly DesignPinSpec[]>
): ConnectivityIssue[] {
  const issues: ConnectivityIssue[] = [];
  const netByEndpoint = new Map<string, string>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    for (const member of members) {
      if (!netByEndpoint.has(member)) netByEndpoint.set(member, netName);
    }
  }
  const compByRef = new Map(spec.components.map((c) => [c.ref, c]));
  const semanticPowerNets = collectSemanticPowerNets(spec, pinsByRef);
  const isPowerNet = (name: string): boolean => semanticPowerNets.has(name.trim()) || isPowerNetName(name);

  // PRE015: 共享 "NC" 网络不是悬空声明，而是真实电气短接
  for (const [netName, members] of Object.entries(spec.nets)) {
    const normalized = netName.trim().toUpperCase().replace(/[._\s-]/g, "");
    if (normalized !== "NC" && normalized !== "NOCONNECT" && normalized !== "NOTCONNECT") continue;
    if (members.length < 2) continue;
    const refs = [...new Set(members.map((m) => m.split(".")[0] ?? m))];
    issues.push({
      code: "PRE015",
      severity: "warning",
      net: netName,
      fieldPath: "nets",
      message: `网络 '${netName}' 把 ${members.length} 个引脚（${refs.join(", ")}）电气连在一起：共享网络不是悬空声明，${refs.length > 1 ? "跨器件引脚会被真实短接" : "同器件引脚会被真实短接"}`,
      fixHint: `有意悬空请改用 ncPins 按引脚编号声明（如 components[].ncPins: ["6"] 或顶层 ncPins: {"U2":["6"]}），并删除 '${netName}' 网络；不要为绕过 PRE010 造共享网`
    });
  }

  for (const [ref, pins] of pinsByRef) {
    const comp = compByRef.get(ref);
    const netOf = (pin: DesignPinSpec): string | undefined => netByEndpoint.get(`${ref}.${pin.number}`);

    // PRE013: 两脚极性器件（LED/二极管）A/K 语义与低侧驱动供电回路检查
    if (pins.length === 2) {
      const anode = findPin(pins, ["A", "ANODE", "+"]);
      const cathode = findPin(pins, ["K", "CATHODE", "C", "-"]);
      if (anode && cathode && anode.number !== cathode.number) {
        const aNet = netOf(anode);
        const kNet = netOf(cathode);
        // 电源/地拓扑判据仅适用于 LED：续流/钳位二极管的 A 接地或 K 接电源是合法拓扑
        const isLed =
          /^LED(?:\d|_)/i.test(ref) ||
          /\bLED\b|LED\d{4}|发光/i.test(
            [comp?.symbol ?? "", comp?.footprint ?? "", comp?.value ?? "", comp?.device ?? ""].join(" ")
          );
        const pinLabel = `${anode.number}(${anode.name})=阳极、${cathode.number}(${cathode.name})=阴极`;
        const reverseHint = `请对照 eda_lib_pins 返回的引脚表核实 A/K 编号（勿按惯例假设 1=阳极），确认后交换两极网络。当前引脚表：${pinLabel}`;
        // 硬阻断：任意两脚单向二极管/TVS/LED 阳极直接接电源、阴极直接接地，属于电源对地正向直短（上电即烧毁）
        if (aNet && kNet && isPowerNet(aNet) && isGroundNet(kNet)) {
          issues.push({
            code: "PRE013",
            severity: "error",
            fieldPath: "nets",
            ref,
            pin: anode.number,
            net: aNet,
            message: `${ref} 阳极 ${anode.number}(${anode.name}) 接电源网 '${aNet}'、阴极 ${cathode.number}(${cathode.name}) 接地网 '${kNet}'，单向二极管/TVS 正向直短电源与地（上电必烧）`,
            fixHint: `TVS/钳位二极管必须阴极(K)接电源 '${aNet}'、阳极(A)接地 '${kNet}'；LED 必须串联限流电阻。请交换 ${ref} 两极网络。当前引脚表：${pinLabel}`
          });
        }
        // 硬阻断：LED 与限流电阻并联在相同的两个网络之间（限流电阻未串联，且常见导致 LED 悬空不接电源轨）
        if (isLed && aNet && kNet && aNet !== kNet) {
          const aMembers = spec.nets[aNet] ?? [];
          const kMembers = spec.nets[kNet] ?? [];
          const parallelRes = spec.components.find((other) => {
            if (other.ref === ref || !/^R(?:\d|_)/i.test(other.ref)) return false;
            const oPins = pinsByRef.get(other.ref);
            if (!oPins || oPins.length !== 2) return false;
            const n0 = netByEndpoint.get(`${other.ref}.${oPins[0]!.number}`);
            const n1 = netByEndpoint.get(`${other.ref}.${oPins[1]!.number}`);
            return (n0 === aNet && n1 === kNet) || (n0 === kNet && n1 === aNet);
          });
          if (parallelRes && (aMembers.length <= 3 || kMembers.length <= 3)) {
            issues.push({
              code: "PRE013",
              severity: "error",
              fieldPath: "nets",
              ref,
              pin: anode.number,
              net: aNet,
              message: `${ref} 与电阻 '${parallelRes.ref}' 两端同时接在 '${aNet}' 和 '${kNet}'（并联接法），限流电阻未与 LED 串联`,
              fixHint: `请将 '${parallelRes.ref}' 与 '${ref}' 改为串联：例如 电源轨(VLOAD/VBUS) → ${parallelRes.ref} → ${ref}(A→K) → 驱动管/地（勿将 ${parallelRes.ref} 并联在 ${ref} 两端）`
            });
          }
        }
        if (aNet && CATHODE_HINT.test(aNet)) {
          issues.push({
            code: "PRE013", severity: "warning", ref, pin: anode.number, net: aNet,
            message: `${ref} 阳极 ${anode.number}(${anode.name}) 接在疑似阴极网络 '${aNet}'，LED/二极管可能接反`,
            fixHint: reverseHint
          });
        }
        if (kNet && ANODE_HINT.test(kNet)) {
          issues.push({
            code: "PRE013", severity: "warning", ref, pin: cathode.number, net: kNet,
            message: `${ref} 阴极 ${cathode.number}(${cathode.name}) 接在疑似阳极网络 '${kNet}'，LED/二极管可能接反`,
            fixHint: reverseHint
          });
        }
        if (isLed && kNet && isPowerNet(kNet) && aNet !== kNet) {
          issues.push({
            code: "PRE013", severity: "warning", ref, pin: cathode.number, net: kNet,
            message: `${ref} 阴极 ${cathode.number}(${cathode.name}) 直接接电源网 '${kNet}' 而阳极未接，LED/二极管将反偏不导通`,
            fixHint: reverseHint
          });
        }
        if (isLed && aNet && isGroundNet(aNet) && kNet !== aNet) {
          issues.push({
            code: "PRE013", severity: "warning", ref, pin: anode.number, net: aNet,
            message: `${ref} 阳极 ${anode.number}(${anode.name}) 直接接地网 '${aNet}' 而阴极未接，LED/二极管疑似极性接反`,
            fixHint: reverseHint
          });
        }
        // 低侧开关/开漏指示灯无供电回路检查：阴极接地，阳极侧（直接或经单颗限流电阻）只连到开漏脚或低侧 N-MOS/NPN 漏/集电极
        if (isLed && kNet && isGroundNet(kNet) && aNet && !isPowerNet(aNet) && !isGroundNet(aNet)) {
          const traceAnodeDriveNets = (startNet: string): readonly string[] => {
            const members = spec.nets[startNet] ?? [];
            const otherMembers = members.filter((m) => m !== `${ref}.${anode.number}`);
            if (otherMembers.length === 1) {
              const [otherRef, otherPin] = otherMembers[0]!.split(".");
              const otherPins = otherRef ? pinsByRef.get(otherRef) : undefined;
              if (otherRef && /^R(?:\d|_)/i.test(otherRef) && otherPins?.length === 2) {
                const farPin = otherPins.find((p) => p.number !== otherPin);
                const farNet = farPin ? netByEndpoint.get(`${otherRef}.${farPin.number}`) : undefined;
                if (farNet) return [farNet];
              }
            }
            return [startNet];
          };
          const driveNets = traceAnodeDriveNets(aNet);
          if (driveNets.every((dn) => !isPowerNet(dn))) {
            const sinks: string[] = [];
            let hasOtherSource = false;
            for (const dn of driveNets) {
              for (const member of spec.nets[dn] ?? []) {
                const [mRef, mPin] = member.split(".");
                if (!mRef || !mPin || mRef === ref || /^R(?:\d|_)/i.test(mRef)) continue;
                const mComp = compByRef.get(mRef);
                const mPins = pinsByRef.get(mRef);
                const pinMeta = mPins?.find((p) => p.number === mPin);
                const pinName = pinMeta?.name.trim().toUpperCase() ?? "";
                if (OPEN_DRAIN_PIN_RE.test(pinName)) {
                  sinks.push(`${mRef}.${mPin}(${pinName})`);
                  continue;
                }
                const marker = [mComp?.symbol ?? "", mComp?.value ?? "", mComp?.device ?? ""].join(" ");
                const isLowSideDrain =
                  LOW_SIDE_SWITCH_RE.test(marker) &&
                  (pinName === "D" || pinName === "DRAIN" || pinName === "C" || pinName === "COLLECTOR") &&
                  mPins?.some((p) => {
                    const pn = p.name.trim().toUpperCase();
                    const pNet = netByEndpoint.get(`${mRef}.${p.number}`);
                    return (pn === "S" || pn === "SOURCE" || pn === "E" || pn === "EMITTER") &&
                      pNet !== undefined && isGroundNet(pNet);
                  });
                if (isLowSideDrain) {
                  sinks.push(`${mRef}.${mPin}(${pinName})`);
                } else {
                  hasOtherSource = true;
                }
              }
            }
            if (sinks.length > 0 && !hasOtherSource) {
              // 检查该开漏/低侧节点上是否同时挂有上拉至电源轨的电阻（如 VBUS - R4 - CHRG_N - LED2 - GND：反逻辑分流接法）
              const pullupRes = (spec.nets[aNet] ?? [])
                .map((m) => m.split("."))
                .filter(([mRef]) => Boolean(mRef && /^R(?:\d|_)/i.test(mRef)))
                .find(([mRef, mPin]) => {
                  const rPins = mRef ? pinsByRef.get(mRef) : undefined;
                  if (!rPins || rPins.length !== 2) return false;
                  const farPin = rPins.find((p) => p.number !== mPin);
                  const farNet = farPin ? netByEndpoint.get(`${mRef}.${farPin.number}`) : undefined;
                  return farNet !== undefined && isPowerNet(farNet);
                });
              issues.push({
                code: "PRE013",
                severity: "error",
                fieldPath: "nets",
                ref,
                pin: anode.number,
                net: aNet,
                message: pullupRes
                  ? `${ref} 阴极接 '${kNet}'、阳极接开漏/低侧节点 '${aNet}'(${sinks.join("、")}) 并由 '${pullupRes[0]}' 上拉至电源，导致有效拉低时 ${ref} 被短路熄灭、空闲时反常点亮（逻辑颠倒）`
                  : `${ref} 阴极接 '${kNet}'，而阳极侧仅连到低侧/开漏节点 ${sinks.join("、")}（未接电源轨），缺少供电回路不会点亮`,
                fixHint: pullupRes
                  ? `请改为串联接法：电源轨 → ${pullupRes[0]} → 新中间网(如 ${ref}_A) → ${ref}.${anode.number}(${anode.name})，${ref}.${cathode.number}(${cathode.name}) → ${aNet}(${sinks[0]})，并将 ${ref}.${cathode.number} 从 '${kNet}' 移除。`
                  : `低侧 N-MOS/NPN 驱动或 CHRG/STDBY 开漏指示灯应将 LED 阳极侧（经限流电阻）接电源轨，阴极侧接 ${sinks[0]}。`
              });
            }
          }
        }
      }
    }

    // PRE014: NPN 三极管 C/E 拓扑检查（仅在有明确 NPN 标识时判定，避免误伤 PNP）
    if (pins.length === 3 && comp) {
      const base = findPin(pins, ["B", "BASE"]);
      const collector = findPin(pins, ["C", "COLLECTOR"]);
      const emitter = findPin(pins, ["E", "EMITTER"]);
      const marker = [comp.symbol, comp.value, comp.device ?? ""].join(" ");
      if (base && collector && emitter && NPN_MARKER.test(marker)) {
        const cNet = netOf(collector);
        const eNet = netOf(emitter);
        const pinLabel = `${base.number}(${base.name})、${collector.number}(${collector.name})、${emitter.number}(${emitter.name})`;
        if (cNet && isGroundNet(cNet) && eNet !== cNet) {
          issues.push({
            code: "PRE014", severity: "warning", ref, pin: collector.number, net: cNet,
            message: `${ref}（NPN）集电极 ${collector.number}(${collector.name}) 直接接地网 '${cNet}' 而发射极接 '${eNet ?? "未声明"}'，疑似 C/E 接反（共射驱动应发射极接地）`,
            fixHint: `SOT-23 小信号 NPN 常见引脚为 1=B、2=E、3=C，勿按 2=C、3=E 假设；以 eda_lib_pins 返回为准。当前引脚表：${pinLabel}`
          });
        }
        if (eNet && isPowerNet(eNet) && cNet !== eNet) {
          issues.push({
            code: "PRE014", severity: "warning", ref, pin: emitter.number, net: eNet,
            message: `${ref}（NPN）发射极 ${emitter.number}(${emitter.name}) 直接接电源网 '${eNet}'，疑似 C/E 接反（NPN 高侧接法通常应为集电极接电源）`,
            fixHint: `以 eda_lib_pins 返回的 B/C/E 编号为准复核接法。当前引脚表：${pinLabel}`
          });
        }
      }
    }
  }

  return issues;
}