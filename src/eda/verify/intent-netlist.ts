/**
 * LinEDA - Gate 4: Design Intent 硬件暗知识检查 (I001–I005) & 逐脚网表审计 (N001–N004)
 *
 * - 逐脚网表审计 (`N001–N004`):
 *   - `N001`：原理图与 PCB 元件清单不一致（缺件或多余件）
 *   - `N002`：原理图 ↔ PCB 逐脚网络名不一致
 *   - `N003`：`DesignSpec.nets` 声明连接在原理图或 PCB 缺失
 *   - `N004`：`DesignSpec.ncPins` 引脚在原理图或 PCB 实际网表中被误连
 * - 硬件暗知识设计意图 (`I001–I009`):
 *   - `I001`：USB-C CC1(A5)/CC2(B5) 必须各自独立经 5.1kΩ (±5%) 下拉至 GND，严禁短接共用电阻
 *   - `I002`：LDO 输入/输出去耦电容拓扑与 PCB 物理邻近度校核
 *   - `I003`：LED 极性方向校验（防阳极直接接地或阴极直接接电源导致反装不亮）与限流电阻检查
 *   - `I004`：电阻分压比 (`R_bot / (R_top + R_bot)`) 与 `expectedRatio` 误差校核
 *   - `I005`：差分对 P/N 网络在原理图与 PCB 中的成对存在性校核
 *   - `I006`：Buck 开关芯片自举电容（BOOT/BST 必须跨接至 SW/LX/PH，严禁接地或接 VIN）
 *   - `I007`：Buck 开关节点（SW/LX/PH）严禁并联 >= 10nF 对地电容（防冲击电流烧毁芯片）
 *   - `I008`：Buck 定时电阻（RT/FREQ）必须下拉至 GND（严禁上拉至电源轨）
 *   - `I009`：异步 Buck 续流肖特基二极管方向校验（阴极 K 接 SW，阳极 A 接 GND）
 */

import type {
  DesignSpec,
  EdaVerifyFinding,
  Eprj3GeometryReport,
  Eprj3PcbComponentGeometry,
  Eprj3SchComponentGeometry
} from "../contracts/eda.ts";
import { parseEngineeringValue } from "../design/spec-validator.ts";
import { checkTp4056xCharging, findProgrammingOhms, supportsChargingCheck, TP4056X_DATASHEET } from "../design/battery-charging.ts";
import { checkDesignPolarity } from "../design/polarity-gate.ts";
import { collectSemanticPowerNets, isGroundNet, isPowerNetName } from "../shared/net-semantics.ts";
import { roundCoord } from "../eprj3/units.ts";
import type { ExtractedSchNetlist } from "./erc-lint.ts";

const GND_RE = /^(a|p|d)?gnd(\d*|_.*)?$|^vss(\d*|_.*)?$/i;
const PWR_RE = /^(vcc|vdd|vbus|vin|vout|vbat|\+?3v3|\+?5v|\+?12v|\+?24v|\+?1v8)$/i;
const SW_PIN_RE = /^(sw|lx|ph|switch)(\d*)$/i;
const BOOT_PIN_RE = /^(boot|bst|btst)(\d*)$/i;
const RT_PIN_RE = /^(rt|rt\/clk|freq|fset|osc)$/i;

function parseLeadingEngineeringValue(raw: string): number | undefined {
  const direct = parseEngineeringValue(raw);
  if (direct !== undefined) return direct;
  const tokenMatch = /(\d+(?:\.\d+)?[pnuµmrkMG]?(?:Ω|ohm|ohms|f|h)?|\d+[pnuµmrkMG]\d+)/i.exec(raw);
  if (!tokenMatch) return undefined;
  return parseEngineeringValue(tokenMatch[1]!);
}

export function runNetlistAudit(
  geometry: Eprj3GeometryReport,
  schNetlist: ExtractedSchNetlist,
  spec?: DesignSpec
): readonly EdaVerifyFinding[] {
  const findings: EdaVerifyFinding[] = [];

  const schRefs = new Set<string>();
  const schPins = new Set<string>();
  for (const sheet of geometry.sheets) {
    for (const c of sheet.components) {
      if (c.kind === "component") {
        schRefs.add(c.designator);
        for (const pin of c.pins) schPins.add(`${c.designator}.${pin.number}`);
      }
    }
  }

  const pcb = geometry.pcbs[0];
  const pcbRefs = new Set<string>();
  const pcbPinToNets = new Map<string, Set<string>>();
  if (pcb) {
    for (const comp of pcb.components) {
      pcbRefs.add(comp.designator);
      for (const pad of comp.pads) {
        if (pad.netName) {
          const pinKey = `${comp.designator}.${pad.number}`;
          const nets = pcbPinToNets.get(pinKey) ?? new Set<string>();
          nets.add(pad.netName);
          pcbPinToNets.set(pinKey, nets);
        }
      }
    }
  }

  // N001: 原理图与 PCB 元件对齐
  if (pcb) {
    for (const ref of schRefs) {
      if (!pcbRefs.has(ref)) {
        findings.push({
          gate: "netlist",
          code: "N001",
          severity: "error",
          message: `原理图元件 '${ref}' 在 PCB '${pcb.relPath}' 中缺失`,
          location: { file: pcb.relPath },
          objects: [ref],
          fixHint: `请在 PCB 中放置 '${ref}' 对应封装或同步导入原理图变更`
        });
      }
    }
    for (const ref of pcbRefs) {
      if (!schRefs.has(ref)) {
        findings.push({
          gate: "netlist",
          code: "N001",
          severity: "warning",
          message: `PCB '${pcb.relPath}' 中存在原理图未声明的多余器件 '${ref}'`,
          location: { file: pcb.relPath },
          objects: [ref],
          fixHint: `请核实 '${ref}' 是否为结构件，或补入原理图保持网表一致`
        });
      }
    }

    // N002: 原理图 ↔ PCB 逐脚网络比对
    const allPinKeys = new Set<string>([...schNetlist.pinToNet.keys(), ...pcbPinToNets.keys()]);
    for (const refPin of allPinKeys) {
      const schNet = schNetlist.pinToNet.get(refPin);
      const pcbNets = pcbPinToNets.get(refPin);
      const pcbNet = pcbNets ? [...pcbNets].join(" / ") : undefined;
      if (pcbNet && pcbNets && (schNet ? pcbNets.size !== 1 || !pcbNets.has(schNet) : schPins.has(refPin))) {
        findings.push({
          gate: "netlist",
          code: "N002",
          severity: "error",
          message: `逐脚网表不一致：'${refPin}' 在原理图属 '${schNet ?? "未连接"}'，在 PCB 属 '${pcbNet}'`,
          location: { file: pcb.relPath },
          objects: [refPin, ...(schNet ? [schNet] : []), pcbNet],
          fixHint: `请同步修正 '${refPin}' 的 PAD_NET 或原理图连线使两端网络完全一致`
        });
      } else if (schNet && !pcbNet && pcbRefs.has(refPin.split(".")[0]!)) {
        findings.push({
          gate: "netlist",
          code: "N002",
          severity: "error",
          message: `PCB 焊盘网络缺失：'${refPin}' 在原理图连接 '${schNet}'，但 PCB 对应焊盘无网络`,
          location: { file: pcb.relPath },
          objects: [refPin, schNet],
          fixHint: `请为 PCB 焊盘 '${refPin}' 绑定网络 '${schNet}'`
        });
      }
    }
  }

  // N003 & N004: 若提供 DesignSpec，额外比对 Design ↔ SCH ↔ PCB
  if (spec) {
    for (const [netName, endpoints] of Object.entries(spec.nets)) {
      for (const ep of endpoints) {
        const schActual = schNetlist.pinToNet.get(ep);
        if (schActual !== netName) {
          findings.push({
            gate: "netlist",
            code: "N003",
            severity: "error",
            message: `设计网表不一致：DesignSpec 要求 '${ep}' 属于 '${netName}'，但原理图实际为 '${schActual ?? "(未连接)"}'`,
            objects: [ep, netName],
            fixHint: `请检查 '${ep}' 原理图导线与网络标签是否与 DesignSpec.nets['${netName}'] 一致`
          });
        }
        if (pcb) {
          const pcbActual = pcbPinToNets.get(ep);
          if (pcbActual?.size !== 1 || !pcbActual.has(netName)) {
            findings.push({
              gate: "netlist",
              code: "N003",
              severity: "error",
              message: `设计网表不一致：DesignSpec 要求 '${ep}' 属于 '${netName}'，但 PCB 实际为 '${pcbActual ? [...pcbActual].join(" / ") : "(无网络)"}'`,
              location: { file: pcb.relPath },
              objects: [ep, netName],
              fixHint: `请同步更新 PCB 焊盘 '${ep}' 的 PAD_NET 为 '${netName}'`
            });
          }
        }
      }
    }

    for (const comp of spec.components) {
      for (const ncPin of comp.ncPins ?? []) {
        const ep = `${comp.ref}.${ncPin}`;
        const pcbNets = pcbPinToNets.get(ep);
        if (schNetlist.pinToNet.has(ep) || pcbNets) {
          findings.push({
            gate: "netlist",
            code: "N004",
            severity: "error",
            message: `NC 引脚 '${ep}' 在实际网表中被错误连接到网络 '${schNetlist.pinToNet.get(ep) ?? [...(pcbNets ?? [])].join(" / ")}'`,
            objects: [ep],
            fixHint: `请断开 '${ep}' 上的导线/焊盘网络或取消其 NC 标记`
          });
        }
      }
    }
  }

  return findings;
}

export function runDesignIntentGate(
  geometry: Eprj3GeometryReport,
  schNetlist: ExtractedSchNetlist,
  spec?: DesignSpec
): readonly EdaVerifyFinding[] {
  const findings: EdaVerifyFinding[] = [];

  const schCompMap = new Map<
    string,
    { value: string; deviceName: string; symbolUuid: string; comp: Eprj3SchComponentGeometry }
  >();
  for (const sheet of geometry.sheets) {
    for (const c of sheet.components) {
      if (c.kind === "component") {
        schCompMap.set(c.designator, {
          value: c.value,
          deviceName: c.deviceName,
          symbolUuid: c.symbolUuid,
          comp: c
        });
      }
    }
  }

  const pcbCompMap = new Map<string, Eprj3PcbComponentGeometry>();
  for (const pcb of geometry.pcbs) {
    for (const c of pcb.components) {
      pcbCompMap.set(c.designator, c);
    }
  }

  const specCompMap = new Map((spec?.components ?? []).map((c) => [c.ref, c]));
  const resistors = [...schCompMap].filter(([ref]) => /^R(?:\d|_)/i.test(ref))
    .map(([ref, comp]) => ({ ref, value: comp.value }));
  for (const [ref, component] of schCompMap) {
    const design = specCompMap.get(ref);
    const names = [component.deviceName, component.value, pcbCompMap.get(ref)?.value ?? "", design?.device ?? ""];
    const supported = supportsChargingCheck(names, design?.lcsc);
    const issue = checkTp4056xCharging(ref, names,
      design?.lcsc, spec?.batteryCharging,
      spec?.batteryCharging?.chargerRef === ref ? findProgrammingOhms(ref, schNetlist.pinToNet, resistors) : undefined);
    if (issue) findings.push({
      gate: "intent", code: "I011", severity: supported ? "error" : "warning", message: issue, objects: [ref],
      fixHint: supported ? `复核实际器件订货型号、电芯额定充电电压和输入预算：${TP4056X_DATASHEET}` : "按该器件原厂手册复核充电条件"
    });
  }

  const getCompValue = (ref: string): string =>
    specCompMap.get(ref)?.value ?? schCompMap.get(ref)?.value ?? "";

  // 辅助：查找某两脚元件两端所属网络
  const getTwoPinNets = (ref: string): readonly [string | undefined, string | undefined] => [
    schNetlist.pinToNet.get(`${ref}.1`),
    schNetlist.pinToNet.get(`${ref}.2`)
  ];

  // I003 自动兜底：按真实符号引脚名识别阳极(A/+)与阴极(K/-)（兼容嘉立创官方 LED 常见 1=K, 2=A 以及预设 1=A, 2=K）
  const semanticPowerNets = spec ? collectSemanticPowerNets(spec) : undefined;
  const isPowerNet = (net: string): boolean =>
    Boolean(semanticPowerNets?.has(net.trim())) || isPowerNetName(net) || PWR_RE.test(net);
  const flaggedLedRefs = new Set<string>();
  for (const [ref, info] of schCompMap.entries()) {
    const specComp = specCompMap.get(ref);
    const isLed =
      specComp?.symbol.toUpperCase() === "LED" ||
      info.deviceName.toUpperCase().includes("LED") ||
      info.value.toUpperCase().includes("LED");
    if (!isLed) continue;

    const aPin =
      info.comp.pins.find((p) => /^(a|anode|\+)$/i.test(p.name.trim())) ??
      info.comp.pins.find((p) => p.number === "1");
    const kPin =
      info.comp.pins.find((p) => /^(k|cathode|c|-)$/i.test(p.name.trim())) ??
      info.comp.pins.find((p) => p.number === "2");
    if (!aPin || !kPin || aPin.number === kPin.number) continue;

    const netA = schNetlist.pinToNet.get(`${ref}.${aPin.number}`);
    const netK = schNetlist.pinToNet.get(`${ref}.${kPin.number}`);
    if ((netA && isGroundNet(netA)) || (netK && isPowerNet(netK))) {
      flaggedLedRefs.add(ref);
      findings.push({
        gate: "intent",
        code: "I003",
        severity: "error",
        message: `LED 极性疑似反接：'${ref}' 阳极(pin ${aPin.number}/${aPin.name})='${netA ?? "?"}'，阴极(pin ${kPin.number}/${kPin.name})='${netK ?? "?"}'`,
        objects: [ref],
        fixHint: `请核对 '${ref}' 极性（阳极 pin ${aPin.number} 应接高电位/限流电阻，阴极 pin ${kPin.number} 应接 GND 或低电位）`
      });
    }
  }
  // 同步执行 DesignSpec 级极性/开漏回路检查（PRE013/PRE014），防止预检未拦截的开漏分流反接在 eda_verify_all 中静默报 0 警告
  if (spec) {
    const pinsByRef = new Map<string, readonly { readonly number: string; readonly name: string; readonly x: number; readonly y: number }[]>();
    for (const [ref, info] of schCompMap.entries()) {
      pinsByRef.set(
        ref,
        info.comp.pins.map((p) => ({ number: p.number, name: p.name, x: p.local.x, y: p.local.y }))
      );
    }
    for (const issue of checkDesignPolarity(spec, pinsByRef)) {
      if (issue.code !== "PRE013" && issue.code !== "PRE014") continue;
      if (issue.ref && flaggedLedRefs.has(issue.ref) && issue.code === "PRE013") continue;
      findings.push({
        gate: "intent",
        code: "I003",
        severity: issue.severity,
        message: issue.message,
        objects: [issue.ref ?? issue.net ?? issue.code],
        fixHint: issue.fixHint
      });
    }
  }

  // I006–I009 自动兜底：检测所有带 SW/BOOT/RT 引脚的 DC-DC/Buck 开关电源 IC 拓扑暗知识
  const isCapRef = (ref: string): boolean =>
    specCompMap.get(ref)?.symbol.toUpperCase() === "CAP" ||
    /^C(?:\d|[A-Z_]*\d|BOOT|IN|OUT|FF|COMP|DEC)/i.test(ref);
  const isResRef = (ref: string): boolean =>
    specCompMap.get(ref)?.symbol.toUpperCase() === "RES" ||
    /^R(?:\d|[A-Z_]*\d|FB|EN|RT|PU|PD|LED)/i.test(ref);
  const isCatchDiodeRef = (ref: string): boolean => {
    const sc = specCompMap.get(ref);
    const info = schCompMap.get(ref);
    const isLed =
      sc?.symbol.toUpperCase() === "LED" ||
      /^LED/i.test(ref) ||
      (info?.deviceName.toUpperCase().includes("LED") ?? false) ||
      (info?.value.toUpperCase().includes("LED") ?? false);
    if (isLed) return false;
    return sc?.symbol.toUpperCase() === "DIODE" || /^D(?:\d|_)/i.test(ref);
  };

  for (const [icRef, info] of schCompMap.entries()) {
    if (info.comp.pins.length < 4) continue;
    const swPin = info.comp.pins.find((p) => SW_PIN_RE.test(p.name.trim()));
    const bootPin = info.comp.pins.find((p) => BOOT_PIN_RE.test(p.name.trim()));
    const rtPin = info.comp.pins.find((p) => RT_PIN_RE.test(p.name.trim()));
    if (!swPin && !bootPin && !rtPin) continue;

    const swNet = swPin ? schNetlist.pinToNet.get(`${icRef}.${swPin.number}`) : undefined;
    const bootNet = bootPin ? schNetlist.pinToNet.get(`${icRef}.${bootPin.number}`) : undefined;
    const rtNet = rtPin ? schNetlist.pinToNet.get(`${icRef}.${rtPin.number}`) : undefined;

    // I006: BOOT 自举电容必须跨接在 BOOT 与 SW 之间
    if (bootPin && bootNet) {
      const bootMembers = [...(schNetlist.nets.get(bootNet) ?? [])];
      const bootCapRefs = new Set<string>();
      for (const ep of bootMembers) {
        const ref = ep.split(".")[0];
        if (ref && ref !== icRef && isCapRef(ref)) {
          bootCapRefs.add(ref);
        }
      }
      if (bootCapRefs.size === 0) {
        findings.push({
          gate: "intent",
          code: "I006",
          severity: "error",
          message: `Buck 芯片 '${icRef}' 的自举脚 ${bootPin.name}(${icRef}.${bootPin.number}) 所在网络 '${bootNet}' 未连接自举电容`,
          objects: [icRef, bootNet],
          fixHint: `请在 '${bootNet}' 与开关节点 '${swNet ?? "SW"}' 之间跨接一颗 100nF 自举电容`
        });
      } else {
        for (const capRef of bootCapRefs) {
          const [n1, n2] = getTwoPinNets(capRef);
          const otherNet = n1 === bootNet ? n2 : n2 === bootNet ? n1 : undefined;
          if (!swNet || otherNet !== swNet) {
            findings.push({
              gate: "intent",
              code: "I006",
              severity: "error",
              message: `Buck 自举电容 '${capRef}' 接法致命错误：跨接在 '${bootNet}' 与 '${otherNet ?? "(未连接)"}' 之间，未连接至开关节点 '${swNet ?? "SW"}'（高侧 MOSFET 将无法导通导致 0V 无输出）`,
              objects: [icRef, capRef, bootNet, ...(swNet ? [swNet] : [])],
              fixHint: `请将自举电容 '${capRef}' 改接在 '${bootNet}' (${icRef}.${bootPin.number}) 与 '${swNet ?? "SW"}' (${swPin ? `${icRef}.${swPin.number}` : "SW"}) 之间`
            });
          }
        }
      }
    }

    // I007: SW 开关节点严禁并联 >= 10nF 对地电容
    if (swPin && swNet) {
      const swMembers = [...(schNetlist.nets.get(swNet) ?? [])];
      const swCapRefs = new Set<string>();
      for (const ep of swMembers) {
        const ref = ep.split(".")[0];
        if (ref && ref !== icRef && isCapRef(ref)) {
          swCapRefs.add(ref);
        }
      }
      for (const capRef of swCapRefs) {
        const [n1, n2] = getTwoPinNets(capRef);
        const otherNet = n1 === swNet ? n2 : n2 === swNet ? n1 : undefined;
        if (otherNet && GND_RE.test(otherNet)) {
          const capValRaw = getCompValue(capRef);
          const capFarads = parseLeadingEngineeringValue(capValRaw);
          // 10 nF 以上对地电容绝不是 RC 吸收网络，而是误接的去耦/滤波电容
          if (capFarads === undefined || capFarads >= 10e-9) {
            findings.push({
              gate: "intent",
              code: "I007",
              severity: "error",
              message: `Buck 开关节点 '${swNet}' 致命错误：并联了大容量对地电容 '${capRef}' (${capValRaw})，上电瞬间容性冲击电流将直接烧毁 '${icRef}' 或触发持续过流保护`,
              objects: [icRef, capRef, swNet, otherNet],
              ...(capFarads !== undefined ? { measured: capFarads, threshold: 10e-9 } : {}),
              fixHint: `请将 '${capRef}' 从开关节点 '${swNet}' 移至输入电源 VIN 与 GND（或输出 VOUT 与 GND）之间`
            });
          }
        }
      }

      // I009: 异步 Buck 续流肖特基二极管方向校验（K 阴极接 SW，A 阳极接 GND）
      // I010: 常见异步降压芯片（LMR14030/LM2596/MP1584/TPS5430 等）必须配置外部续流二极管连接 SW↔GND
      const swDiodeRefs = new Set<string>();
      for (const ep of swMembers) {
        const ref = ep.split(".")[0];
        if (ref && ref !== icRef && isCatchDiodeRef(ref)) {
          swDiodeRefs.add(ref);
        }
      }
      const icIdentity = `${info.deviceName} ${info.value} ${specCompMap.get(icRef)?.device ?? ""} ${specCompMap.get(icRef)?.symbol ?? ""}`;
      const KNOWN_ASYNC_BUCK_RE =
        /\b(LMR140[235]0|LM2596|LM257[56]|LM2675|MP1584|XL40[01]5|XL1509|TPS5430|TPS54331|TPS5450|MC34063)\b/i;
      const isExplicitAsync =
        KNOWN_ASYNC_BUCK_RE.test(icIdentity) ||
        (/异步|\basync(?:hronous)?\b/i.test(icIdentity) && !/同步|\bsync(?:hronous)?\b/i.test(icIdentity));

      let hasValidCatchDiode = false;
      for (const diodeRef of swDiodeRefs) {
        const diodeComp = schCompMap.get(diodeRef)?.comp;
        const kPin =
          diodeComp?.pins.find((p) => /^(k|cathode|c)$/i.test(p.name.trim())) ??
          diodeComp?.pins.find((p) => p.number === "1");
        const aPin =
          diodeComp?.pins.find((p) => /^(a|anode)$/i.test(p.name.trim())) ??
          diodeComp?.pins.find((p) => p.number === "2");
        if (!kPin || !aPin) continue;
        const kNet = schNetlist.pinToNet.get(`${diodeRef}.${kPin.number}`);
        const aNet = schNetlist.pinToNet.get(`${diodeRef}.${aPin.number}`);
        if (kNet === swNet && aNet && GND_RE.test(aNet)) {
          hasValidCatchDiode = true;
        }
        if (aNet === swNet && kNet && GND_RE.test(kNet)) {
          findings.push({
            gate: "intent",
            code: "I009",
            severity: "error",
            message: `Buck 续流二极管 '${diodeRef}' 极性致命反接：阳极(pin ${aPin.number}) 接了开关节点 '${swNet}'、阴极(pin ${kPin.number}) 接了 '${kNet}'（上管导通即直通短路烧毁）`,
            objects: [icRef, diodeRef, swNet, kNet],
            fixHint: `请调换 '${diodeRef}' 极性，确保阴极(K, pin ${kPin.number}) 接 '${swNet}'、阳极(A, pin ${aPin.number}) 接 GND`
          });
        }
      }
      if (isExplicitAsync && !hasValidCatchDiode && swDiodeRefs.size === 0) {
        findings.push({
          gate: "intent",
          code: "I010",
          severity: "error",
          message: `异步降压芯片 '${icRef}' (${info.deviceName || info.value}) 的开关节点 '${swNet}' 缺失必需的外部肖特基续流二极管（SW↔GND），电感续流无回路将导致 SW 负压击穿芯片并无正常输出`,
          objects: [icRef, swNet],
          fixHint: `请在 '${swNet}' 与 GND 之间添加肖特基续流二极管（例如 SS34/SS54，阴极 K 接 '${swNet}'、阳极 A 接 GND），或改选同步降压芯片`
        });
      }
    }

    // I008: RT/FREQ 定时电阻必须下拉至 GND
    if (rtPin && rtNet) {
      const rtMembers = [...(schNetlist.nets.get(rtNet) ?? [])];
      const rtResRefs = new Set<string>();
      for (const ep of rtMembers) {
        const ref = ep.split(".")[0];
        if (ref && ref !== icRef && isResRef(ref)) {
          rtResRefs.add(ref);
        }
      }
      for (const resRef of rtResRefs) {
        const [n1, n2] = getTwoPinNets(resRef);
        const otherNet = n1 === rtNet ? n2 : n2 === rtNet ? n1 : undefined;
        if (!otherNet || !GND_RE.test(otherNet)) {
          findings.push({
            gate: "intent",
            code: "I008",
            severity: "error",
            message: `Buck 定时电阻 '${resRef}' (${getCompValue(resRef)}) 接法错误：跨接在 '${rtNet}' 与 '${otherNet ?? "(未连接)"}' 之间，RT/FREQ 引脚必须经电阻下拉至 GND`,
            objects: [icRef, resRef, rtNet, ...(otherNet ? [otherNet] : [])],
            fixHint: `请将 '${resRef}' 的另一端改接至 GND（严禁上拉至 VIN/电源轨）`
          });
        }
      }
    }
  }

  // 遍历 DesignSpec.intent 显式声明的硬件意图规则
  for (const rule of spec?.intent ?? []) {
    switch (rule.kind) {
      case "usb_c_cc": {
        const [connRef, r1Ref, r2Ref] = rule.refs;
        if (!connRef || !r1Ref || !r2Ref) break;
        const cc1Net = schNetlist.pinToNet.get(`${connRef}.A5`);
        const cc2Net = schNetlist.pinToNet.get(`${connRef}.B5`);
        if (!cc1Net || !cc2Net) {
          findings.push({
            gate: "intent",
            code: "I001",
            severity: "error",
            message: `USB-C 接口 '${connRef}' 缺少 CC1(A5) 或 CC2(B5) 下拉连接`,
            objects: [connRef],
            fixHint: "USB-C Sink 端必须将 A5(CC1) 与 B5(CC2) 各自独立经 5.1kΩ 电阻下拉至 GND"
          });
          break;
        }
        if (cc1Net === cc2Net) {
          findings.push({
            gate: "intent",
            code: "I001",
            severity: "error",
            message: `USB-C CC 暗知识违例：'${connRef}.A5' 与 '${connRef}.B5' 短接在同一网络 '${cc1Net}' 上（遇到 E-Marker 线缆将无法输出 5V）`,
            objects: [connRef, cc1Net],
            fixHint: `请拆分 CC1 与 CC2 为两个独立网络，分别经 '${r1Ref}' 和 '${r2Ref}' (5.1kΩ) 下拉至 GND`
          });
        }
        for (const [resRef, ccNet] of [
          [r1Ref, cc1Net],
          [r2Ref, cc2Net]
        ] as const) {
          const valOhms = parseEngineeringValue(getCompValue(resRef));
          if (valOhms === undefined || Math.abs(valOhms - 5100) / 5100 > 0.05) {
            findings.push({
              gate: "intent",
              code: "I001",
              severity: "error",
              message: `USB-C CC 下拉电阻 '${resRef}' 标称值 '${getCompValue(resRef)}' 偏离标准 5.1kΩ (±5%)`,
              objects: [resRef],
              ...(valOhms !== undefined ? { measured: valOhms, threshold: 5100 } : {}),
              fixHint: `请将 '${resRef}' 修改为 5.1kΩ（1% 精度推荐）`
            });
          }
          const [n1, n2] = getTwoPinNets(resRef);
          const connectsCcAndGnd =
            (n1 === ccNet && n2 !== undefined && GND_RE.test(n2)) ||
            (n2 === ccNet && n1 !== undefined && GND_RE.test(n1));
          if (!connectsCcAndGnd) {
            findings.push({
              gate: "intent",
              code: "I001",
              severity: "error",
              message: `USB-C CC 下拉电阻 '${resRef}' 未正确跨接在 '${ccNet}' 与 GND 之间（当前: ${n1 ?? "?"} / ${n2 ?? "?"}）`,
              objects: [resRef, ccNet],
              fixHint: `请将 '${resRef}' 两端分别连接到 '${ccNet}' 与 GND`
            });
          }
        }
        break;
      }

      case "ldo_decoupling": {
        const icRef = rule.refs[0];
        const capRefs = rule.refs.slice(1);
        if (!icRef || capRefs.length === 0) break;
        const icPcb = pcbCompMap.get(icRef);
        const maxDistMil =
          typeof rule.params?.["maxDistanceMil"] === "number"
            ? rule.params["maxDistanceMil"]
            : 600;

        for (const capRef of capRefs) {
          const [n1, n2] = getTwoPinNets(capRef);
          const hasGnd = (n1 !== undefined && GND_RE.test(n1)) || (n2 !== undefined && GND_RE.test(n2));
          const hasNonGnd =
            (n1 !== undefined && !GND_RE.test(n1)) || (n2 !== undefined && !GND_RE.test(n2));
          if (!hasGnd || !hasNonGnd) {
            findings.push({
              gate: "intent",
              code: "I002",
              severity: "error",
              message: `去耦电容 '${capRef}' 未跨接在电源轨与地之间（当前: ${n1 ?? "?"} / ${n2 ?? "?"}）`,
              objects: [icRef, capRef],
              fixHint: `请将 '${capRef}' 一端接 '${icRef}' 电源/输出轨，另一端就近接 GND`
            });
          }
          const capPcb = pcbCompMap.get(capRef);
          if (icPcb && capPcb) {
            const dist = roundCoord(
              Math.hypot(icPcb.origin.x - capPcb.origin.x, icPcb.origin.y - capPcb.origin.y),
              1
            );
            if (dist > maxDistMil) {
              findings.push({
                gate: "intent",
                code: "I002",
                severity: "warning",
                message: `去耦电容 '${capRef}' 距离稳压芯片 '${icRef}' 过远（中心距 ${dist} mil > ${maxDistMil} mil）`,
                location: { x: capPcb.origin.x, y: capPcb.origin.y, unit: "pcb_mil" },
                objects: [icRef, capRef],
                measured: dist,
                threshold: maxDistMil,
                fixHint: `请将 '${capRef}' 尽量贴近 '${icRef}' 对应 VIN/VOUT 与 GND 引脚以减小回路电感`
              });
            }
          }
        }
        break;
      }

      case "voltage_divider": {
        const [topRef, botRef] = rule.refs;
        const expectedRatio = rule.params?.["expectedRatio"];
        const vref = rule.params?.["vref"];
        const expectedVout = rule.params?.["expectedVout"];
        const tolPct = typeof rule.params?.["tolerancePercent"] === "number" ? rule.params["tolerancePercent"] : 5;
        if (!topRef || !botRef) break;
        const hasRatioCheck = typeof expectedRatio === "number" && expectedRatio > 0;
        const hasVoutCheck =
          typeof vref === "number" && vref > 0 && typeof expectedVout === "number" && expectedVout > 0;
        if (!hasRatioCheck && !hasVoutCheck) break;
        const rTop =
          parseEngineeringValue(getCompValue(topRef)) ?? parseLeadingEngineeringValue(getCompValue(topRef));
        const rBot =
          parseEngineeringValue(getCompValue(botRef)) ?? parseLeadingEngineeringValue(getCompValue(botRef));
        if (rTop === undefined || rBot === undefined || rTop + rBot <= 0 || rBot <= 0) {
          findings.push({
            gate: "intent",
            code: "I004",
            severity: "warning",
            message: `分压电阻 '${topRef}'/'${botRef}' 阻值无法解析，无法自动校核分压比/输出电压`,
            objects: [topRef, botRef],
            fixHint: "请使用标准数值格式（如 10k、4k7、5.1k）以便自动校验分压比"
          });
          break;
        }
        if (hasRatioCheck) {
          const actualRatio = rBot / (rTop + rBot);
          const errPct = (Math.abs(actualRatio - expectedRatio) / expectedRatio) * 100;
          if (errPct > tolPct) {
            findings.push({
              gate: "intent",
              code: "I004",
              severity: "error",
              message: `分压比偏差超限：'${topRef}'(${rTop}Ω)/'${botRef}'(${rBot}Ω) 实际分压比 ${roundCoord(actualRatio, 4)}，期望 ${expectedRatio}（误差 ${roundCoord(errPct, 2)}% > ${tolPct}%）`,
              objects: [topRef, botRef],
              measured: roundCoord(actualRatio, 4),
              threshold: expectedRatio,
              fixHint: `请按 R_bot / (R_top + R_bot) = ${expectedRatio} 重新计算 '${topRef}' 与 '${botRef}' 阻值`
            });
          }
        }
        if (hasVoutCheck) {
          const actualVout = vref * (1 + rTop / rBot);
          const errPct = (Math.abs(actualVout - expectedVout) / expectedVout) * 100;
          if (errPct > tolPct) {
            findings.push({
              gate: "intent",
              code: "I004",
              severity: "error",
              message: `FB 反馈分压输出电压偏差超限：Vref=${vref}V 时 '${topRef}'(${rTop}Ω)/'${botRef}'(${rBot}Ω) 计算输出 ${roundCoord(actualVout, 3)}V，期望 ${expectedVout}V（误差 ${roundCoord(errPct, 2)}% > ${tolPct}%）`,
              objects: [topRef, botRef],
              measured: roundCoord(actualVout, 3),
              threshold: expectedVout,
              fixHint: `请按 Vout = Vref × (1 + R_top / R_bot) = ${expectedVout}V 重新核算 '${topRef}' 与 '${botRef}' 阻值`
            });
          }
        }
        break;
      }

      case "diff_pair": {
        const netP = typeof rule.params?.["netP"] === "string" ? rule.params["netP"] : undefined;
        const netN = typeof rule.params?.["netN"] === "string" ? rule.params["netN"] : undefined;
        if (netP && !schNetlist.nets.has(netP)) {
          findings.push({
            gate: "intent",
            code: "I005",
            severity: "error",
            message: `差分对正端网络 '${netP}' 在原理图网表中缺失`,
            objects: [netP],
            fixHint: `请核实差分对网络 '${netP}' 连线与命名`
          });
        }
        if (netN && !schNetlist.nets.has(netN)) {
          findings.push({
            gate: "intent",
            code: "I005",
            severity: "error",
            message: `差分对负端网络 '${netN}' 在原理图网表中缺失`,
            objects: [netN],
            fixHint: `请核实差分对网络 '${netN}' 连线与命名`
          });
        }
        break;
      }

      case "led_current_limit": {
        const ledRefs = rule.refs.filter((ref) => {
          const comp = specCompMap.get(ref);
          const info = schCompMap.get(ref);
          return comp?.symbol.toUpperCase() === "LED" || /^LED(?:\d|_)/i.test(ref) ||
            (/^D(?:\d|_)/i.test(ref) && /^LED(?:\d|[_-])/i.test(comp?.footprint ?? "")) ||
            /^LED/i.test(info?.deviceName ?? "") || /^LED/i.test(info?.value ?? "");
        });
        const resRefs = rule.refs.filter((ref) => isResRef(ref) && !ledRefs.includes(ref));
        const missing = rule.refs.filter((ref) => !schCompMap.has(ref));
        if (!ledRefs.length || !resRefs.length || missing.length) {
          findings.push({
            gate: "intent",
            code: "I003",
            severity: "error",
            message: "LED 限流意图缺少有效的 LED、限流电阻或引用器件",
            objects: [...rule.refs],
            fixHint: "请核对意图中的 LED 和电阻位号"
          });
        }
        const sharedNet = (led: string, res: string): boolean => {
          const ln = getTwoPinNets(led);
          const rn = getTwoPinNets(res);
          return ln.some((net) => net !== undefined && !isGroundNet(net) && !isPowerNet(net) && rn.includes(net));
        };
        const used = new Set<string>();
        for (const led of ledRefs) {
          const res = resRefs.find((ref) => !used.has(ref) && sharedNet(led, ref));
          if (res) { used.add(res); continue; }
          findings.push({
            gate: "intent", code: "I003", severity: "error",
            message: `LED '${led}' 未与独立限流电阻串联在同一网络节点`,
            objects: [led, ...resRefs],
            fixHint: "请核对该 LED 与限流电阻的串联网络"
          });
        }
        for (const res of resRefs.filter((ref) => !used.has(ref))) {
          findings.push({
            gate: "intent", code: "I003", severity: "error",
            message: `限流电阻 '${res}' 未匹配到 LED`,
            objects: [res], fixHint: "请核对该电阻与 LED 的串联网络"
          });
        }
        break;
      }

      case "buck_converter": {
        const [icRef, inductorRef] = rule.refs;
        if (!icRef || !inductorRef) break;
        const icComp = schCompMap.get(icRef)?.comp;
        const swPin = icComp?.pins.find((p) => SW_PIN_RE.test(p.name.trim()));
        const swNet = swPin ? schNetlist.pinToNet.get(`${icRef}.${swPin.number}`) : undefined;
        const [l1, l2] = getTwoPinNets(inductorRef);
        if (swNet && l1 !== swNet && l2 !== swNet) {
          findings.push({
            gate: "intent",
            code: "I007",
            severity: "error",
            message: `Buck 主电感 '${inductorRef}' 未连接到主控 '${icRef}' 的开关节点 '${swNet}'（当前: ${l1 ?? "?"} / ${l2 ?? "?"}）`,
            objects: [icRef, inductorRef, swNet],
            fixHint: `请将主电感 '${inductorRef}' 一端接 '${swNet}'，另一端接输出滤波轨`
          });
        }
        break;
      }
    }
  }

  return findings;
}
