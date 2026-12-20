import type { DesignBatteryCharging, DesignSpec, Eprj3PlanReport } from "../contracts/eda.ts";
import { parseEngineeringValue } from "./spec-validator.ts";

// 原厂订货表与 PROG 特性。商城搜索摘要可能把 -435 标成 4.20 V。
export const TP4056X_DATASHEET = "https://www.toppwr.com/uploadfile/file/20240130/65b892cad921f.pdf";

const chargingVoltageByPart = new Map([["C3294513", 4.35], ["C2763448", 4.20]]);
const tp4056xFormulaMa = (ohms: number): number => 1_100_000 / ohms;

export function supportsChargingCheck(names: readonly string[], lcsc: string | undefined): boolean {
  return chargingVoltageByPart.has(lcsc?.trim().toUpperCase() ?? "") ||
    names.some((name) => /\bTP4056X(?:\b|_|435|42)/i.test(name));
}

export function checkTp4056xCharging(
  ref: string,
  names: readonly string[],
  lcsc: string | undefined,
  requirements: DesignBatteryCharging | undefined,
  programmingOhms: number | undefined
): string | undefined {
  const code = lcsc?.trim().toUpperCase();
  const catalogVoltage = chargingVoltageByPart.get(code ?? "");
  const voltages = new Set(catalogVoltage === undefined ? [] : [catalogVoltage]);
  for (const name of names) {
    const part = /\bTP4056X[-_ ]*(435|42)(?!\d)/i.exec(name);
    if (part) voltages.add(part[1] === "435" ? 4.35 : 4.20);
  }
  if (!supportsChargingCheck(names, lcsc)) return requirements?.chargerRef === ref
    ? `${ref} 暂无适用的充电器校验规则，必须按原厂资料独立复核恒压、电流和供电预算` : undefined;
  if (voltages.size !== 1) return `${ref} 充电器料号未能唯一对应原厂恒压版本，请核对完整 MPN 与订货表`;
  const voltage = [...voltages][0]!;
  if (requirements?.chargerRef !== ref) {
    return `${ref} 原厂恒压 ${voltage.toFixed(2)} V，需要 batteryCharging 声明电芯允许充电电压、电流和 USB 输入预算`;
  }
  if (voltage > requirements.cellMaxChargeVoltage + 0.0001) {
    return `${ref} 原厂恒压 ${voltage.toFixed(2)} V，高于电芯允许的 ${requirements.cellMaxChargeVoltage.toFixed(2)} V`;
  }
  if (programmingOhms === undefined || programmingOhms <= 0) return `${ref} 的 PROG 到 GND 需要可确认的设定电阻`;
  const currentMa = tp4056xFormulaMa(programmingOhms);
  if (currentMa > requirements.cellMaxChargeCurrentMa || currentMa >= requirements.usbInputLimitMa) {
    return `${ref} 按 PROG 计算典型 ${Math.round(currentMa)} mA，超出电芯上限或未给 USB 其余负载留余量`;
  }
  return undefined;
}

export function findProgrammingOhms(
  charger: string,
  pinToNet: ReadonlyMap<string, string>,
  resistors: readonly { readonly ref: string; readonly value: string }[]
): number | undefined {
  const prog = pinToNet.get(`${charger}.2`);
  const gnd = pinToNet.get(`${charger}.3`);
  if (!prog || !gnd || prog === gnd) return undefined;
  const matches = resistors.filter(({ ref }) => {
    const a = pinToNet.get(`${ref}.1`);
    const b = pinToNet.get(`${ref}.2`);
    return (a === prog && b === gnd) || (a === gnd && b === prog);
  });
  return matches.length === 1 ? parseEngineeringValue(matches[0]!.value) : undefined;
}

export function checkDesignBatteryCharging(spec: DesignSpec) {
  const netByPin = new Map(Object.entries(spec.nets).flatMap(([net, pins]) => pins.map((pin) => [pin, net] as const)));
  const resistors = spec.components.filter(({ ref }) => /^R(?:\d|_)/i.test(ref));
  let estimate: Eprj3PlanReport["chargingEstimate"];
  const issues = spec.components.flatMap(({ ref, device, symbol, value, lcsc }) => {
    const names = [device ?? "", symbol, value];
    const requirements = spec.batteryCharging;
    const programmingOhms = requirements?.chargerRef === ref ? findProgrammingOhms(ref, netByPin, resistors) : undefined;
    const message = checkTp4056xCharging(ref, names, lcsc, requirements, programmingOhms);
    if (!message && programmingOhms && requirements && supportsChargingCheck(names, lcsc)) {
      estimate = { ref, programmingOhms, formulaCurrentMa: Math.round(tp4056xFormulaMa(programmingOhms)),
        cellMaxChargeCurrentMa: requirements.cellMaxChargeCurrentMa,
        note: "TP4056X 按 PROG 电阻公式估算，电芯允许上限不是设定电流。手册实测表与公式存在差异，须留余量并实测。" };
    }
    return message ? [{ ref, message, supported: supportsChargingCheck(names, lcsc) }] : [];
  });
  return { issues, estimate };
}
