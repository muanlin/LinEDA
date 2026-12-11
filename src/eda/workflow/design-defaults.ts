/** 未被用户指定时使用的单一默认值；区间型规范仅用于核算，不作为选择空间。 */
export const EDA_DESIGN_DEFAULTS: readonly { readonly key: string; readonly value: string }[] = [
  { key: "passive.package", value: "电阻/电容/LED 默认 0603；≥10 µF MLCC 用 0805" },
  { key: "parts.source", value: "优先嘉立创基础库 + 现货 + 成熟国产方案；用 eda_lib_search 的结果中选库存最多的一项" },
  { key: "ic.package", value: "优先 SOP/SOT/QFP 等带引脚封装；QFN/BGA 仅在无等效引脚封装时使用，并记为 assumption" },
  { key: "mlcc.voltage", value: "额定电压 ≥ 2× 工作电压" },
  { key: "decoupling", value: "每个 VDD 脚 100 nF + 每条电源轨 10 µF" },
  { key: "pcb.stackup", value: "2 层、1.6 mm、1 oz 外层铜" },
  { key: "pcb.process", value: "嘉立创标准工艺：最小线宽/间距 6/6 mil，过孔 0.3 mm钻孔 / 0.6 mm焊盘" },
  { key: "track.signal", value: "10 mil" },
  { key: "track.power", value: "≤1 A 20 mil；≤2 A 30 mil；≤3 A 50 mil" },
  { key: "clearance", value: "8 mil" },
  { key: "pour", value: "padConnection=spoke（spokeWidthMil=12）+ multiLayerPadConnection=direct，clearanceMil=10，preserveSilos=false" },
  { key: "usb_c.sink", value: "CC1/CC2 各 5.1 kΩ 下拉，VBUS 入口加 ESD/TVS" },
  { key: "connector.placement", value: "连接器贴板边，插口朝外" }
];

export function formatDesignDefaults(): string {
  return "### 默认决策（未指定时直接采用）\n" +
    EDA_DESIGN_DEFAULTS.map((item) => `- ${item.key}: ${item.value}`).join("\n");
}
