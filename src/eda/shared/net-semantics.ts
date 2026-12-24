/**
 * LinEDA - 全仓统一电源/地网络语义识别器 (net-semantics)
 *
 * 消除 auto-wire / auto-place / auto-route / polarity-gate / intent-netlist 中各自维护的分裂正则，
 * 结合网络命名规范、trackRules 电源类声明与多引脚 IC 电源脚拓扑综合判定电源轨与地轨。
 */

import type { DesignPinSpec, DesignSpec } from "../contracts/eda.ts";
import { isGroundNet } from "./pcb-geometry.ts";

export { isGroundNet };

/** 扩展电源轨命名正则（兼容 V555 / VLOAD / VCHG / V3V3 / BAT+ / BAT_P / +5V 等常见电源网名） */
const POWER_NET_NAME_RE =
  /^(?:(?:a|p|d)?v(?:cc|dd|bus|in|out|bat|sys|load|chg|led|pwr|drv|reg|mot|sup|aux|core|io)(?:[a-z0-9_+]*)|\+?\d+(?:v\d*|\.\d+v|v)|(?:a|p|d)?v\d+(?:v\d*|\.\d+v|[a-z0-9_]*)?|bat(?:_?(?:p|pos|plus|\+))?)$/i;

/** 隔离电池负端（如 B_MINUS / BAT_N / B-，经锂电保护 MOS 隔离于系统 GND）不应误判为正电源轨或系统地符号 */
const ISOLATED_RETURN_NET_RE = /^(?:b|bat|cell|pack)_?(?:minus|neg|n|-)$/i;

/** 串联 LED 支路（如 VBUS_LED / LED1_A）属于局部信号网，不应识别为全局电源母线 */
const SERIES_LED_BRANCH_RE = /_LED(?:_[AK])?$|^LED\d*_[AK]$/i;

/** 多引脚 IC 电源供给引脚名 */
const IC_SUPPLY_PIN_RE =
  /^(?:vcc|vdd|vin|vbus|vbat|vsys|avdd|dvdd|pvin|avcc|dvcc|vout|vreg|pvdd|vddio|vdda|vddd)$/i;

/** 电源类 trackRule 名称特征 */
const POWER_RULE_NAME_RE = /(?:power|pwr|supply|rail|vbus|vbat|vcc|vdd)/i;

/** 混合驱动/小信号线宽规则名（如 drive_envelope_small_power_12mil），不应将其中的信号网提升为全局电源轨 */
const NON_POWER_RULE_NAME_RE = /(?:small[_-]?power|low[_-]?power|signal|ctrl|control|drive|drv|envelope|timing|analog|digital|led)/i;

/** 明确的非电源定时/控制/状态信号网名，防止在规则合并时被误判为全局电源符号（消除 L012 误报） */
const SIGNAL_NET_EXCLUDE_RE =
  /^(?:disch|thres|thresh|trig|out|env|cont|ctrl|fb|comp|clk|sda|scl|tx|rx|mosi|miso|sck|cs|od|oc|chrg|stdby|prog|cc[12]|gate|q\d+_?(?:g|s|d|src|drn)|led_?(?:drv|k|a)|chg_led(?:_[ak])?|full_led(?:_[ak])?)$/i;

export function isPowerNetName(net: string): boolean {
  const trimmed = net.trim();
  if (!trimmed || isGroundNet(trimmed) || ISOLATED_RETURN_NET_RE.test(trimmed) || SERIES_LED_BRANCH_RE.test(trimmed)) {
    return false;
  }
  return POWER_NET_NAME_RE.test(trimmed);
}

/**
 * 综合网络命名、trackRules 电源类与多引脚 IC 电源引脚连接，提取整板语义电源轨集合。
 */
export function collectSemanticPowerNets(
  spec: Pick<DesignSpec, "components" | "nets" | "pcb">,
  pinsByRef?: ReadonlyMap<string, readonly DesignPinSpec[]>
): ReadonlySet<string> {
  const powerNets = new Set<string>();

  // 1) 命名匹配
  for (const netName of Object.keys(spec.nets)) {
    if (isPowerNetName(netName)) {
      powerNets.add(netName);
    }
  }

  // 2) pcb.autoPlace.trackRules 显式声明的纯电源类网络（排除地网、混合小信号规则与两脚串联支路）
  const autoPlace = spec.pcb?.autoPlace;
  if (typeof autoPlace === "object" && autoPlace !== null && Array.isArray(autoPlace.trackRules)) {
    for (const rule of autoPlace.trackRules) {
      if (!POWER_RULE_NAME_RE.test(rule.name) || NON_POWER_RULE_NAME_RE.test(rule.name)) continue;
      for (const netName of rule.nets) {
        const trimmed = netName.trim();
        if (
          !trimmed ||
          isGroundNet(trimmed) ||
          ISOLATED_RETURN_NET_RE.test(trimmed) ||
          SERIES_LED_BRANCH_RE.test(trimmed) ||
          SIGNAL_NET_EXCLUDE_RE.test(trimmed)
        ) {
          continue;
        }
        const members = spec.nets[trimmed];
        // 仅两脚串联支路（如限流电阻到 LED）不提升为全局电源母线，但 >=3 脚供电轨纳入
        if (!members || members.length >= 3 || isPowerNetName(trimmed)) {
          powerNets.add(trimmed);
        }
      }
    }
  }

  // 3) 多引脚 IC（>=4 脚）的电源供给引脚所连网络（如 TLC556.14(VDD) -> V555）
  const netByEndpoint = new Map<string, string>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    for (const ep of members) {
      if (!netByEndpoint.has(ep)) netByEndpoint.set(ep, netName);
    }
  }
  for (const comp of spec.components) {
    const pins = pinsByRef?.get(comp.ref) ?? comp.customPins;
    if (!pins || pins.length < 4) continue;
    for (const pin of pins) {
      if (!IC_SUPPLY_PIN_RE.test(pin.name.trim())) continue;
      const net = netByEndpoint.get(`${comp.ref}.${pin.number}`);
      if (net && !isGroundNet(net) && !ISOLATED_RETURN_NET_RE.test(net) && !SERIES_LED_BRANCH_RE.test(net)) {
        powerNets.add(net);
      }
    }
  }

  return powerNets;
}
