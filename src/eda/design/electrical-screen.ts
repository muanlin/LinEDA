/**
 * LinEDA - 声明式工况电气定量筛查引擎 (electrical-screen)
 *
 * 在写盘前基于物理引脚网表与用户/资料声明的 `DesignSpec.electrical` 工况包络执行只读定量筛查：
 * 1. 通用声明式 LDO 模型（`electrical.ldos[]`）：校验任意 LDO 的输入/输出引脚连接、压差余量、峰值电流与最大耗散功耗；
 * 2. USB-C 接口与 D+/D- 极性追踪：校验独立 CC1/CC2 与 5.1kΩ 下拉、双面数据脚、以及经 ≤100Ω 串阻至 MCU USB 引脚的 D+/D- 反接；
 * 3. 分厂离散表线性充电器（UMW C725790 / TOP POWER C16581）：校验 PROG 离散设定电流、电芯上限、电脑口禁充使能追踪（`noChargeOnPC`）、
 *    USB 端口总电流预算（`I_charge + systemMa`）与恒流低端线性热耗；
 * 4. 电源路径 PMOS 体二极管反接检测：拦截 S 接电池、D 接 USB 二极管输出导致的 5V 倒灌电芯故障。
 */

import type {
  ConnectivityIssue,
  DesignComponentSpec,
  DesignPinSpec,
  DesignSpec
} from "../contracts/eda.ts";
import { collectSemanticPowerNets, isGroundNet, isPowerNetName } from "../shared/net-semantics.ts";
import { supportsChargingCheck } from "./battery-charging.ts";
import { resolveSymbolPins } from "./presets.ts";
import { parseEngineeringValue } from "./spec-validator.ts";

const DATASHEET_SOURCES = {
  UMW_TP4056: "https://www.umw-ic.com/static/pdf/fc94ef2c75a185f3e66737ebb4fd777c.pdf",
  TOP_TP4056: "https://www.toppwr.com/uploadfile/file/20240125/65b1c5246d0a0.pdf",
  USB_CC: "https://www.ti.com/lit/ds/symlink/tps25852-q1.pdf",
  USB_BC12: "https://www.ti.com/lit/an/slvae17a/slvae17a.pdf"
} as const;

interface ChargerVendorProfile {
  readonly vendor: "UMW" | "TOP";
  readonly source: string;
  readonly maxDissipationW?: number | undefined;
  readonly progTableMa: Readonly<Record<number, number>>;
}

// 分厂离散查表，不跨厂家外推
const TP4056_PROFILES: Readonly<Record<string, ChargerVendorProfile>> = {
  C725790: {
    vendor: "UMW",
    source: DATASHEET_SOURCES.UMW_TP4056,
    maxDissipationW: 1.5,
    progTableMa: { 1200: 1000, 2400: 500, 3000: 400, 4000: 300, 6000: 200, 12000: 100 }
  },
  C16581: {
    vendor: "TOP",
    source: DATASHEET_SOURCES.TOP_TP4056,
    progTableMa: {
      1100: 1000,
      1200: 900,
      1400: 780,
      1600: 690,
      2000: 580,
      3000: 400,
      4000: 300,
      5000: 250,
      10000: 130,
      20000: 70,
      30000: 50
    }
  }
};

export interface ElectricalScreenResult {
  readonly issues: readonly ConnectivityIssue[];
  readonly checks: readonly string[];
  readonly coverage: readonly string[];
}

function roundNum(v: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function extractLeadingOhms(comp: DesignComponentSpec): number | undefined {
  const raw = comp.libraryValue ?? comp.value;
  if (!raw) return undefined;
  const direct = parseEngineeringValue(raw);
  if (direct !== undefined) return direct;
  const head = raw.trim().split(/[\s/]+/)[0];
  return head ? parseEngineeringValue(head) : undefined;
}

function isPmosLike(comp: DesignComponentSpec): boolean {
  const code = comp.lcsc?.trim().toUpperCase();
  if (code === "C15127") return true; // AO3401A
  const text = `${comp.value} ${comp.device ?? ""} ${comp.symbol}`.toUpperCase();
  return /PMOS|P-CH|AO3401|SI2301|SI2305|CJ3401/.test(text);
}

function findPinByNames(
  pins: readonly DesignPinSpec[],
  patterns: readonly RegExp[]
): DesignPinSpec | undefined {
  for (const pin of pins) {
    const clean = pin.name.trim().toUpperCase();
    if (patterns.some((re) => re.test(clean))) return pin;
  }
  return undefined;
}

export function screenDesignElectrical(spec: DesignSpec): ElectricalScreenResult {
  const issues: ConnectivityIssue[] = [];
  const checks: string[] = [];
  const coverage = new Set<string>();

  const electrical = spec.electrical;
  const usb = electrical?.usb;
  const bat = electrical?.battery;

  const compByRef = new Map(spec.components.map((c) => [c.ref, c] as const));
  const pinsByRef = new Map<string, readonly DesignPinSpec[]>();
  for (const c of spec.components) {
    pinsByRef.set(c.ref, resolveSymbolPins(c.symbol, c.customPins));
  }

  const pinToNet = new Map<string, string>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    for (const ep of members) {
      if (!pinToNet.has(ep)) pinToNet.set(ep, netName);
    }
  }
  const pinNet = (ref: string, pinNumber: string): string | undefined => pinToNet.get(`${ref}.${pinNumber}`);

  const semanticPower = collectSemanticPowerNets(spec);
  const isGnd = (net: string | undefined): boolean => Boolean(net && isGroundNet(net));
  const isPwr = (net: string | undefined): boolean =>
    Boolean(net && !isGroundNet(net) && (semanticPower.has(net.trim()) || isPowerNetName(net)));

  // 两脚无源邻接表 + ≤100Ω 串阻数据桥接图
  const pairsByNet = new Map<string, Array<{ readonly ref: string; readonly otherNet: string }>>();
  const dataBridge = new Map<string, Set<string>>();
  const addBridge = (a: string, b: string): void => {
    if (isGnd(a) || isGnd(b) || isPwr(a) || isPwr(b)) return;
    const sa = dataBridge.get(a) ?? new Set<string>();
    sa.add(b);
    dataBridge.set(a, sa);
    const sb = dataBridge.get(b) ?? new Set<string>();
    sb.add(a);
    dataBridge.set(b, sb);
  };
  const reaches = (start: string | undefined, target: string | undefined): boolean => {
    if (!start || !target) return false;
    if (start === target) return true;
    const seen = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      for (const next of dataBridge.get(cur) ?? []) {
        if (next === target) return true;
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  };

  const usbPorts: string[] = [];
  const vbusNets = new Set<string>();
  const batteryNets = new Set<string>();
  const chargers: Array<{ readonly ref: string; readonly profile: ChargerVendorProfile }> = [];
  const genericTp4056Refs: string[] = [];

  for (const comp of spec.components) {
    const pins = pinsByRef.get(comp.ref) ?? [];
    const pinNums = new Set(pins.map((p) => p.number.toUpperCase()));

    if (["A5", "B5", "A6", "A7", "B6", "B7"].every((k) => pinNums.has(k))) {
      usbPorts.push(comp.ref);
      for (const vp of ["A4B9", "B4A9", "A4", "A9", "B4", "B9"]) {
        const net = pinNet(comp.ref, vp);
        if (net && !isGnd(net)) vbusNets.add(net);
      }
    }

    const code = comp.lcsc?.trim().toUpperCase();
    if (code && TP4056_PROFILES[code]) {
      chargers.push({ ref: comp.ref, profile: TP4056_PROFILES[code]! });
      const batPin = pinNet(comp.ref, "5");
      if (batPin && !isGnd(batPin)) batteryNets.add(batPin);
    } else if (
      !supportsChargingCheck([comp.value, comp.device ?? "", comp.symbol], comp.lcsc) &&
      /TP4056/i.test(`${comp.value} ${comp.device ?? ""} ${comp.symbol}`) &&
      ["1", "2", "3", "4", "5", "8"].every((k) => pinNums.has(k))
    ) {
      genericTp4056Refs.push(comp.ref);
      const batPin = pinNet(comp.ref, "5");
      if (batPin && !isGnd(batPin)) batteryNets.add(batPin);
    }

    if (/^[RCL](?:\d|_)/i.test(comp.ref) && pins.length === 2) {
      const na = pinNet(comp.ref, pins[0]!.number);
      const nb = pinNet(comp.ref, pins[1]!.number);
      if (na && nb && na !== nb) {
        const la = pairsByNet.get(na) ?? [];
        la.push({ ref: comp.ref, otherNet: nb });
        pairsByNet.set(na, la);
        const lb = pairsByNet.get(nb) ?? [];
        lb.push({ ref: comp.ref, otherNet: na });
        pairsByNet.set(nb, lb);
        if (/^R(?:\d|_)/i.test(comp.ref)) {
          const ohms = extractLeadingOhms(comp);
          if (ohms !== undefined && ohms <= 100) addBridge(na, nb);
        }
      }
    }
  }

  for (const netName of Object.keys(spec.nets)) {
    if (/^(?:V?BAT|VBATT|BATT|BATTERY|CELL)\+?$/i.test(netName.trim())) {
      batteryNets.add(netName);
    }
    if (/^(?:VBUS|USB_?5V|VBUS_IN)$/i.test(netName.trim())) {
      vbusNets.add(netName);
    }
  }
  if (usb?.vbusNet) vbusNets.add(usb.vbusNet);

  // 追踪 USB VBUS 经正向二极管后的 5V 供电轨（例如 SS34 肖特基）
  const diodeOutputNets = new Set<string>();
  const fiveRailNets = new Set<string>(vbusNets);
  for (const comp of spec.components) {
    const pins = pinsByRef.get(comp.ref) ?? [];
    if (!/^(?:D|VD)(?:\d|_)/i.test(comp.ref) || pins.length !== 2) continue;
    const pA = findPinByNames(pins, [/^A$/, /^ANODE$/]) ?? pins.find((p) => p.number === "2");
    const pK = findPinByNames(pins, [/^K$/, /^C$/, /^CATHODE$/]) ?? pins.find((p) => p.number === "1");
    if (!pA || !pK || pA.number === pK.number) continue;
    const na = pinNet(comp.ref, pA.number);
    const nk = pinNet(comp.ref, pK.number);
    if (na && nk && vbusNets.has(na) && !isGnd(nk)) {
      diodeOutputNets.add(nk);
      fiveRailNets.add(nk);
    }
  }

  // ── 1. 通用声明式 LDO 模型 ──────────────────────────────────────────
  for (const ldo of electrical?.ldos ?? []) {
    coverage.add("LDO-declared");
    const comp = compByRef.get(ldo.ref);
    if (!comp) {
      issues.push({
        code: "PRE025",
        severity: "error",
        fieldPath: "electrical.ldos",
        ref: ldo.ref,
        message: `声明的稳压器 '${ldo.ref}' 不在器件清单中`,
        fixHint: "请核对 design.electrical.ldos 中的 ref 与 design.components 一致"
      });
      continue;
    }
    const vin = pinNet(ldo.ref, ldo.vinPin);
    const vout = pinNet(ldo.ref, ldo.voutPin);
    if (!vin || !vout || vin === vout || isGnd(vin) || isGnd(vout)) {
      issues.push({
        code: "PRE025",
        severity: "error",
        fieldPath: "electrical.ldos",
        ref: ldo.ref,
        message: `${ldo.ref} 输入脚 (${ldo.vinPin}) 或输出脚 (${ldo.voutPin}) 未接、同网或接地`,
        fixHint: "请核对 LDO 输入/输出物理引脚号及网表连接"
      });
      continue;
    }
    const requiredVin = roundNum(ldo.voutV + ldo.dropoutV, 4);
    const powerW = roundNum(Math.max(0, ldo.vinMaxV - ldo.voutV) * ldo.peakMa / 1000, 4);
    checks.push(`${ldo.ref} 按声明工况估算最低输入 ${requiredVin} V、耗散 ${powerW} W（依据：${ldo.source}）`);

    if (ldo.vinMinV + 1e-6 < requiredVin) {
      issues.push({
        code: "PRE025",
        severity: "error",
        fieldPath: "electrical.ldos",
        ref: ldo.ref,
        message: `${ldo.ref} 最低输入 ${ldo.vinMinV} V 低于所需 ${requiredVin} V（Vout ${ldo.voutV} V + 压差 ${ldo.dropoutV} V；依据：${ldo.source}）`,
        fixHint: "请提高最低输入电压、换用更低压差 LDO 或改用升降压稳压方案"
      });
    }
    if (ldo.peakMa > ldo.ratedMa + 1e-6) {
      issues.push({
        code: "PRE025",
        severity: "error",
        fieldPath: "electrical.ldos",
        ref: ldo.ref,
        message: `${ldo.ref} 峰值负载 ${ldo.peakMa} mA 超出额定电流 ${ldo.ratedMa} mA（依据：${ldo.source}）`,
        fixHint: "请换用额定电流更大的稳压器或核对峰值负载工况"
      });
    }
    if (powerW > ldo.limitW + 1e-6) {
      issues.push({
        code: "PRE025",
        severity: "error",
        fieldPath: "electrical.ldos",
        ref: ldo.ref,
        message: `${ldo.ref} 估算耗散功耗 ${powerW} W 超出该工况热限值 ${ldo.limitW} W（依据：${ldo.source}）`,
        fixHint: "请降低输入输出压差、改用同步 Buck 降压或升级封装散热条件"
      });
    }
  }

  // ── 2. USB-C 接口与 D+/D- 极性追踪（检测到 Type-C 端口即自动护航） ──
  if (usbPorts.length > 0) {
    coverage.add("USB-C");
    for (const ref of usbPorts) {
      const cc1 = pinNet(ref, "A5");
      const cc2 = pinNet(ref, "B5");
      if (!cc1 || !cc2 || cc1 === cc2 || isGnd(cc1) || isGnd(cc2)) {
        issues.push({
          code: "PRE025",
          severity: "error",
          fieldPath: "electrical.usb",
          ref,
          message: `${ref} 的 CC1(A5)/CC2(B5) 未独立有效连接或短接/接地（依据：${DATASHEET_SOURCES.USB_CC}）`,
          fixHint: "Type-C 受电端 CC1 与 CC2 必须各自通过独立 5.1kΩ 电阻下拉到 GND"
        });
      } else {
        const has5k1 = (net: string): boolean =>
          (pairsByNet.get(net) ?? []).some(({ ref: rRef, otherNet }) => {
            if (!/^R(?:\d|_)/i.test(rRef) || !isGnd(otherNet)) return false;
            const comp = compByRef.get(rRef);
            const ohms = comp ? extractLeadingOhms(comp) : undefined;
            return ohms !== undefined && Math.abs(ohms - 5100) <= 50;
          });
        if (has5k1(cc1) && has5k1(cc2)) {
          checks.push(`${ref} CC1/CC2 均已配置独立 5.1kΩ 下拉电阻`);
        } else {
          issues.push({
            code: "PRE025",
            severity: "warning",
            fieldPath: "electrical.usb",
            ref,
            message: `${ref} 未检测到两路独立 5.1kΩ CC 下拉电阻，请核实端口角色或 PD 控制器配置`,
            fixHint: "普通 5V 受电口请在 A5 与 B5 各接一颗 5.1kΩ 下拉电阻到 GND"
          });
        }
      }

      const a6 = pinNet(ref, "A6");
      const b6 = pinNet(ref, "B6");
      const a7 = pinNet(ref, "A7");
      const b7 = pinNet(ref, "B7");
      if (usb?.reversible) {
        if (!a6 || !b6 || !a7 || !b7 || a6 === a7 || b6 === b7 || a6 === b7 || b6 === a7) {
          issues.push({
            code: "PRE025",
            severity: "error",
            fieldPath: "electrical.usb",
            ref,
            message: `${ref} 要求正反插，但双面 D+(A6/B6) 与 D-(A7/B7) 缺接或正负极性同网`,
            fixHint: "请将 A6 与 B6 并联为 D+，A7 与 B7 并联为 D-"
          });
        }
      }

      // 沿 ≤100Ω 串阻追踪 USB D+/D- 到下游 IC 的 USB 引脚，拦截极性反接
      if (a6 && a7) {
        for (const ic of spec.components) {
          if (ic.ref === ref) continue;
          const icPins = pinsByRef.get(ic.ref) ?? [];
          if (icPins.length < 4) continue;
          const dmPin = findPinByNames(icPins, [/^(?:USB_?)?(?:D-|DM|DN)$/]);
          const dpPin = findPinByNames(icPins, [/^(?:USB_?)?(?:D\+|DP)$/]);
          if (!dmPin || !dpPin) continue;
          const dmNet = pinNet(ic.ref, dmPin.number);
          const dpNet = pinNet(ic.ref, dpPin.number);
          if (!dmNet || !dpNet) continue;
          if (reaches(a6, dmNet) || reaches(a7, dpNet)) {
            issues.push({
              code: "PRE025",
              severity: "error",
              fieldPath: "nets",
              ref: ic.ref,
              message: `USB D+/D- 反接：${ref} 的 D+(A6=${a6}) / D-(A7=${a7}) 经数据路径反接到 ${ic.ref}.${dmPin.number}(${dmPin.name}) / ${ic.ref}.${dpPin.number}(${dpPin.name})`,
              fixHint: "请核对 USB 插座 A6/B6(D+) 接入芯片 D+/DP，A7/B7(D-) 接入芯片 D-/DM"
            });
          } else if (reaches(a6, dpNet) && reaches(a7, dmNet)) {
            checks.push(`${ref} 到 ${ic.ref} 的 USB D+/D- 静态极性路径追踪一致`);
          }
        }
      }
    }
  }

  // ── 3. 分厂离散表 TP4056（UMW C725790 / TOP POWER C16581）与通用 TP4056 自动护航 ──
  const inferredBatMaxMa = bat?.maxChargeMa ?? spec.batteryCharging?.cellMaxChargeCurrentMa;
  const inferredChargeV = bat?.chargeV ?? spec.batteryCharging?.cellMaxChargeVoltage;
  const inferredUsbLimitMa = usb?.pcLimitMa ?? spec.batteryCharging?.usbInputLimitMa;
  if (chargers.length > 0 && (usb || bat || spec.batteryCharging)) {
    coverage.add("TP4056-discrete");
    const directPcChargers: Array<{ readonly ref: string; readonly currentMa: number | undefined }> = [];
    for (const { ref, profile } of chargers) {
      const tempNet = pinNet(ref, "1");
      const progNet = pinNet(ref, "2");
      const vinNet = pinNet(ref, "4");
      const batNet = pinNet(ref, "5");
      const ceNet = pinNet(ref, "8");

      if (vinNet && vinNet === batNet) {
        issues.push({
          code: "PRE025",
          severity: "error",
          fieldPath: "nets",
          ref,
          message: `${ref} VCC(4) 与 BAT(5) 短接同网 '${vinNet}'`,
          fixHint: "请分离线性充电器输入供电与电池正极网络"
        });
      }
      if (isGnd(ceNet)) {
        issues.push({
          code: "PRE025",
          severity: "error",
          fieldPath: "nets",
          ref,
          message: `${ref}.8(CE) 恒接地，充电功能被永久关闭（依据：${profile.source}）`,
          fixHint: "请将 CE 接入受控使能信号或按方案拉高"
        });
      }
      if (bat?.requireTemp && isGnd(tempNet)) {
        issues.push({
          code: "PRE025",
          severity: "error",
          fieldPath: "electrical.battery",
          ref,
          message: `${ref}.1(TEMP) 接地，芯片未监测电芯温度，违反 battery.requireTemp 要求（依据：${profile.source}）`,
          fixHint: "请按手册接入电池 NTC 热敏分压网络至 TEMP 引脚"
        });
      }

      // PROG 电阻离散查表
      const progPulls = (progNet ? pairsByNet.get(progNet) ?? [] : []).filter(
        ({ ref: rRef, otherNet }) => /^R(?:\d|_)/i.test(rRef) && isGnd(otherNet)
      );
      const rOhms =
        progPulls.length === 1 && (pairsByNet.get(progNet ?? "")?.length ?? 0) === 1
          ? extractLeadingOhms(compByRef.get(progPulls[0]!.ref)!)
          : undefined;
      const chargeMa = rOhms !== undefined ? profile.progTableMa[Math.round(rOhms)] : undefined;

      if (chargeMa !== undefined) {
        checks.push(`${ref} 按 ${profile.vendor} 原厂表 ${rOhms} Ω 对应典型充电电流 ${chargeMa} mA`);
        if (bat?.chargeMa !== undefined && chargeMa !== bat.chargeMa) {
          issues.push({
            code: "PRE025",
            severity: profile.vendor === "TOP" ? "warning" : "error",
            fieldPath: "electrical.battery",
            ref,
            message: `${ref} 按 ${profile.vendor} 离散表查得 ${chargeMa} mA，与目标 chargeMa ${bat.chargeMa} mA 不符（依据：${profile.source}）`,
            fixHint: "请按所选厂家的原厂 PROG 电阻表选取对应阻值，切勿跨厂套用阻值表"
          });
        }
        if (inferredBatMaxMa !== undefined && chargeMa > inferredBatMaxMa) {
          issues.push({
            code: "PRE025",
            severity: "error",
            fieldPath: "electrical.battery",
            ref,
            message: `${ref} 设定电流 ${chargeMa} mA 超过电芯允许上限 ${inferredBatMaxMa} mA`,
            fixHint: "请增大 PROG 电阻将恒流设定值降至电芯允许上限以内"
          });
        }
      } else {
        issues.push({
          code: "PRE025",
          severity: "warning",
          fieldPath: "electrical.battery",
          ref,
          message: `${ref} PROG 电阻未能匹配 ${profile.vendor} 原厂离散表，请人工核对恒流设定值（依据：${profile.source}）`,
          fixHint: "请确认 PROG 仅通过单一已知阻值电阻下拉到 GND"
        });
      }

      if (inferredChargeV !== undefined && Math.abs(inferredChargeV - 4.2) > 0.01) {
        issues.push({
          code: "PRE025",
          severity: "error",
          fieldPath: "electrical.battery",
          ref,
          message: `${ref} 恒压固定 4.2 V，与声明目标电芯电压 ${inferredChargeV} V 不一致`,
          fixHint: "请核对电芯体系并选用匹配截止电压的充电芯片"
        });
      }

      // 电脑口禁充使能追踪
      if (vinNet && fiveRailNets.has(vinNet) && ceNet && !isGnd(ceNet) && (fiveRailNets.has(ceNet) || ceNet === batNet)) {
        directPcChargers.push({ ref, currentMa: chargeMa });
        if (usb?.noChargeOnPC) {
          issues.push({
            code: "PRE025",
            severity: "error",
            fieldPath: "electrical.usb",
            ref,
            message: `${ref}.4(VCC) 接 USB 供电轨 '${vinNet}' 且 CE 直接接 '${ceNet}'，电脑数据口供电时也会使能充电，违反 usb.noChargeOnPC（依据：${DATASHEET_SOURCES.USB_BC12}）`,
            fixHint: "如需电脑口禁充，须增加 BC1.2/PD 端口识别或由主控在识别到非 SDP 后再拉高 CE"
          });
        }
      }

      // 线性充电恒流低端热耗估算
      if (vinNet && vbusNets.has(vinNet) && chargeMa !== undefined && usb?.voltageV !== undefined && bat?.ccMinV !== undefined) {
        if (usb.voltageV > bat.ccMinV) {
          const powerW = roundNum(((usb.voltageV - bat.ccMinV) * chargeMa) / 1000, 4);
          if (profile.maxDissipationW !== undefined && powerW > profile.maxDissipationW + 1e-6) {
            issues.push({
              code: "PRE025",
              severity: "error",
              fieldPath: "electrical.battery",
              ref,
              message: `${ref} 在 ${usb.voltageV} V 输入、${bat.ccMinV} V 电芯与 ${chargeMa} mA 恒流下估算热耗 ${powerW} W，超出 ${profile.vendor} 手册最大耗散 ${profile.maxDissipationW} W（依据：${profile.source}）`,
              fixHint: "请降低充电电流、增加输入串联限流/散热或改用开关型充电芯片"
            });
          } else {
            issues.push({
              code: "PRE025",
              severity: "warning",
              fieldPath: "electrical.battery",
              ref,
              message: `${ref} 恒流低端估算热耗 ${powerW} W，请核算结温、敷铜散热面积与热调节降流`,
              fixHint: "请在 PCB 底部 EP 散热焊盘打足散热过孔并在实板测试温升"
            });
          }
        }
      }
    }

    // USB 输入端口总电流预算（充电电流 + 系统负载）
    for (const [limitKey, label] of [
      ["pcLimitMa", "电脑口"],
      ["chargerLimitMa", "充电器口"]
    ] as const) {
      const limitMa = limitKey === "pcLimitMa" ? inferredUsbLimitMa : usb?.[limitKey];
      const sysMa = usb?.systemMa ?? (spec.batteryCharging ? 0 : undefined);
      if (limitMa === undefined || sysMa === undefined || directPcChargers.length !== 1) continue;
      const item = directPcChargers[0]!;
      if (item.currentMa === undefined) continue;
      const totalMa = roundNum(item.currentMa + sysMa, 2);
      if (totalMa > limitMa + 1e-6) {
        issues.push({
          code: "PRE025",
          severity: "error",
          fieldPath: `electrical.usb.${limitKey}`,
          ref: item.ref,
          message: `${label}同时工作预估总输入电流 ${totalMa} mA（充电 ${item.currentMa} mA + 系统 ${sysMa} mA），超出预算 ${limitMa} mA`,
          fixHint: "请降低充电电流、实施动态路径管理或提高端口供电能力声明"
        });
      } else {
        checks.push(`${label}输入预算校验通过：${totalMa} mA <= ${limitMa} mA`);
      }
    }
  }

  // ── 3.5 二供/通用 TP4056（如拓电等非离散表料号）基础安全自动护航 ──
  if (genericTp4056Refs.length > 0) {
    coverage.add("TP4056-generic");
    for (const ref of genericTp4056Refs) {
      const progNet = pinNet(ref, "2");
      const vinNet = pinNet(ref, "4");
      const batNet = pinNet(ref, "5");
      const ceNet = pinNet(ref, "8");
      if (vinNet && vinNet === batNet) {
        issues.push({
          code: "PRE025",
          severity: "error",
          fieldPath: "nets",
          ref,
          message: `${ref} VCC(4) 与 BAT(5) 短接同网 '${vinNet}'`,
          fixHint: "请分离线性充电器输入供电与电池正极网络"
        });
      }
      if (isGnd(ceNet)) {
        issues.push({
          code: "PRE025",
          severity: "error",
          fieldPath: "nets",
          ref,
          message: `${ref}.8(CE) 恒接地，充电功能被永久关闭`,
          fixHint: "请将 CE 接入输入电源或受控使能信号"
        });
      }
      if (inferredChargeV !== undefined && Math.abs(inferredChargeV - 4.2) > 0.01) {
        issues.push({
          code: "PRE025",
          severity: "error",
          fieldPath: "batteryCharging",
          ref,
          message: `${ref} 标准 TP4056 恒压为 4.2 V，与声明截止电压 ${inferredChargeV} V 不一致`,
          fixHint: "请核对电芯规格并选用匹配截止电压的充电芯片"
        });
      }
      const progPulls = (progNet ? pairsByNet.get(progNet) ?? [] : []).filter(
        ({ ref: rRef, otherNet }) => /^R(?:\d|_)/i.test(rRef) && isGnd(otherNet)
      );
      const rOhms =
        progPulls.length === 1 && (pairsByNet.get(progNet ?? "")?.length ?? 0) === 1
          ? extractLeadingOhms(compByRef.get(progPulls[0]!.ref)!)
          : undefined;
      if (rOhms !== undefined && rOhms > 0) {
        const estMa = roundNum(1_200_000 / rOhms, 1);
        checks.push(`${ref}（通用 TP4056）按 1200/R_PROG(kΩ) 估算恒流约 ${estMa} mA（仍须按该厂商原厂手册复核）`);
        if (inferredBatMaxMa !== undefined && estMa > inferredBatMaxMa * 1.05) {
          issues.push({
            code: "PRE025",
            severity: "error",
            fieldPath: "batteryCharging",
            ref,
            message: `${ref} 估算恒流 ${estMa} mA 超出声明电芯充电上限 ${inferredBatMaxMa} mA`,
            fixHint: "请增大 PROG 下拉电阻将恒流设定值降至电芯允许范围内"
          });
        }
        if (inferredUsbLimitMa !== undefined && estMa > inferredUsbLimitMa) {
          issues.push({
            code: "PRE025",
            severity: "error",
            fieldPath: "batteryCharging",
            ref,
            message: `${ref} 估算恒流 ${estMa} mA 超出 USB 输入限流 ${inferredUsbLimitMa} mA`,
            fixHint: "请增大 PROG 电阻，给 USB 端口留出系统负载与瞬态余量"
          });
        }
      }
    }
  }

  // ── 4. 电源路径 PMOS 体二极管反接与栅极分压削弱关断检测（自动护航） ──
  const isVbusDrivenGate = (net: string | undefined): { driven: boolean; viaDivider: boolean } => {
    if (!net) return { driven: false, viaDivider: false };
    if (vbusNets.has(net)) return { driven: true, viaDivider: false };
    const adj = pairsByNet.get(net) ?? [];
    const hasPullUpVbus = adj.some(({ ref: rRef, otherNet }) => /^R(?:\d|_)/i.test(rRef) && vbusNets.has(otherNet));
    const hasPullDownGnd = adj.some(({ ref: rRef, otherNet }) => /^R(?:\d|_)/i.test(rRef) && isGnd(otherNet));
    return { driven: hasPullUpVbus, viaDivider: hasPullUpVbus && hasPullDownGnd };
  };

  for (const comp of spec.components) {
    if (!isPmosLike(comp)) continue;
    const pins = pinsByRef.get(comp.ref) ?? [];
    if (pins.length !== 3) continue;
    const gPin = findPinByNames(pins, [/^G$/, /^GATE$/]) ?? pins.find((p) => p.number === "1");
    const sPin = findPinByNames(pins, [/^S$/, /^SOURCE$/]) ?? pins.find((p) => p.number === "2");
    const dPin = findPinByNames(pins, [/^D$/, /^DRAIN$/]) ?? pins.find((p) => p.number === "3");
    if (!gPin || !sPin || !dPin) continue;
    const gNet = pinNet(comp.ref, gPin.number);
    const sNet = pinNet(comp.ref, sPin.number);
    const dNet = pinNet(comp.ref, dPin.number);
    const gateInfo = isVbusDrivenGate(gNet);
    if (gateInfo.driven && sNet && dNet && diodeOutputNets.has(dNet) && batteryNets.has(sNet)) {
      coverage.add("PMOS-power-path");
      issues.push({
        code: "PRE025",
        severity: "error",
        fieldPath: "nets",
        ref: comp.ref,
        message: `电源路径 PMOS '${comp.ref}' 源极 S(${sNet}) 接电池、漏极 D(${dNet}) 接 USB 二极管输出，体二极管会将 5V 系统电压直接倒灌入电池`,
        fixHint: "请调换 PMOS 的 S 与 D：D 接电芯正极、S 接系统供电轨（体二极管方向由电芯指向系统）"
      });
    } else if (gateInfo.viaDivider && sNet && dNet && diodeOutputNets.has(sNet) && batteryNets.has(dNet)) {
      coverage.add("PMOS-power-path");
      issues.push({
        code: "PRE025",
        severity: "warning",
        fieldPath: "nets",
        ref: comp.ref,
        message: `电源路径 PMOS '${comp.ref}' 栅极 '${gNet}' 经 VBUS 分压电阻驱动，插入 USB 时栅压低于 VBUS，会削弱相对肖特基输出 '${sNet}' 的关断裕量`,
        fixHint: "建议移除 VBUS 到栅极的串联上拉电阻，将栅极直接接 VBUS 并仅保留 100kΩ 下拉到 GND，确保 USB 供电时 Vgs > 0 彻底关断"
      });
    }
  }

  return { issues, checks, coverage: [...coverage] };
}
