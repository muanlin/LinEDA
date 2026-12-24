/**
 * LinEDA - 通用可复用标准电路模块库 (circuit-blocks)
 *
 * 借鉴 CELUS CUBO 与 tscircuit PMARS 架构，沉淀常见通用硬件子电路的：
 * - 标准接口端口（便于跨模块拼接）
 * - 原理图模块化分组与左入右出拓扑顺序（配合 sch-patterns）
 * - PCB 分区、板边对齐、proximity 近邻约束与线宽等级
 * - 关键参数公式与防错要点
 *
 * 完全通用、零外部依赖，按需通过 `eda_circuit_blocks` 查询注入，不膨胀首轮系统提示词。
 */

export interface CircuitBlockSpec {
  readonly id: string;
  readonly title: string;
  readonly category: "power-input" | "battery" | "regulator" | "control" | "output" | "interface";
  readonly keywords: readonly string[];
  readonly summary: string;
  readonly ports: readonly string[];
  readonly schematicLayoutHint: string;
  readonly pcbLayoutHint: string;
  readonly keyFormulas: readonly string[];
  readonly pitfalls: readonly string[];
}

export const CIRCUIT_BLOCKS: readonly CircuitBlockSpec[] = [
  {
    id: "usb-c-power-sink",
    title: "USB Type-C 5V 受电输入与 ESD 保护",
    category: "power-input",
    keywords: ["usb", "type-c", "typec", "5v", "vbus", "cc1", "cc2", "esd", "tvs", "电源输入"],
    summary: "16P USB-C 仅受电接口 + CC1/CC2 独立 5.1kΩ 下拉 + VBUS 入口 TVS/ESD + 10µF/100nF 滤波。",
    ports: ["VBUS (out)", "GND"],
    schematicLayoutHint: "单框左入右出：J1(左) → CC1/CC2 各自独立 5.1kΩ 下拉电阻(中，竖直下接地) → TVS(阴极接 VBUS、阳极接地) → C_bulk 10µF(右)。",
    pcbLayoutHint: "J1 锚定左板边偏上、插口朝左；CC1/CC2 下拉电阻与 TVS 紧贴 J1 焊盘（proximity ≤ 250 mil）；VBUS 线宽 ≥ 20 mil。",
    keyFormulas: ["CC1 = 5.1kΩ 到 GND，CC2 = 5.1kΩ 到 GND（禁止合并共阻，否则 C-to-C 线缆无法供电）"],
    pitfalls: ["检查 Type-C 封装内孔槽位置与焊盘净距（部分 16P 封装内部间距 7.88 mil，routeClearanceMil 需适配）", "壳体脚 1–4 统一接 GND"]
  },
  {
    id: "lipo-charger-tp4056",
    title: "单节锂电线性充电（TP4056）",
    category: "battery",
    keywords: ["tp4056", "lipo", "lithium", "charger", "锂电", "充电", "chrg", "prog"],
    summary: "TP4056 4.2V 恒流恒压充电管理 + PROG 限流电阻 + CHRG 充电指示灯 + 输入/电池滤波电容。",
    ports: ["VBUS (in)", "BAT (out)", "GND"],
    schematicLayoutHint: "与 USB-C 合并或紧邻其右侧：U1(中) → 左侧接 VBUS/CE/TEMP(接地)，下方接 R_PROG 到 GND，右侧接 BAT 与 10µF 滤波，CHRG 经 1kΩ 限流电阻接充电指示 LED 到 VBUS。",
    pcbLayoutHint: "U1 位于左中区（紧随 USB-C 右侧）；充电指示 LED 紧贴 U1/USB-C 侧与主视觉功能区区隔；ESOP-8 底部散热焊盘 EP 打 2–4 颗 GND 过孔到底层铺铜。",
    keyFormulas: ["I_CHG (mA) = 1200 / R_PROG (kΩ)（如 3.9kΩ ≈ 308mA，2kΩ ≈ 600mA，1.2kΩ ≈ 1A）"],
    pitfalls: ["核对后缀确认恒压为 4.2V（勿混用 4.35V 高压版）", "未使用 STDBY 引脚须列入 ncPins", "充电指示灯阴极接 CHRG、阳极经限流电阻接 VBUS"]
  },
  {
    id: "lipo-protection-dw01a",
    title: "单节锂电充放电保护（DW01A + FS8205A）",
    category: "battery",
    keywords: ["dw01a", "fs8205", "8205", "battery", "protection", "锂电保护", "过充", "过放", "b-"],
    summary: "DW01A 保护 IC + FS8205A 双 N-MOS + 100Ω/100nF VDD RC 滤波 + 1kΩ CS 电流检测电阻。",
    ports: ["BAT+ (in/out)", "B- (cell negative)", "GND (system negative)"],
    schematicLayoutHint: "J_BAT(左) → R_VDD(100Ω)+C_VDD(100nF) → U_DW01A(中) → Q_8205A(右，OD/OC 分别接 G1/G2，S1 接 B-，S2 接 GND，D1/D2 内部互通)。",
    pcbLayoutHint: "电池座贴下板边，USB-C 贴左板边；保护 IC 与双 MOS 紧邻电池座右侧摆放；BAT+/B-/GND 主回路线宽 ≥ 20–30 mil。",
    keyFormulas: ["VDD 滤波：100Ω 串联 + 100nF 到 B-；CS 脚经 1kΩ 接系统 GND"],
    pitfalls: ["严禁将电池负端 B- 直接短接到系统 GND（否则保护管被旁路失效）"]
  },
  {
    id: "pmos-power-path-switch",
    title: "高边 P-MOS 电源路径/充放电切换开关",
    category: "power-input",
    keywords: ["pmos", "ao3401", "power path", "load switch", "负载开关", "切换", "充电断电"],
    summary: "高边 P-MOSFET（如 AO3401A）在插入外部 5V 时自动切断电池向后级负载供电，拔出后自动导通。",
    ports: ["VBUS (detect)", "BAT (in)", "VLOAD (out)", "GND"],
    schematicLayoutHint: "Q_PMOS 居中偏上：S 接 BAT、D 接 VLOAD（注意若需边充边亮且存在 VBUS 经肖特基二极管供电到 VLOAD，须确认体二极管方向防 5V 倒灌电芯）；G 经 10kΩ 接 VBUS 并经 100kΩ 下拉到 GND（避免 1MΩ 造成拔 USB 后数秒黑屏延迟）。",
    pcbLayoutHint: "紧邻充电管理与后级主控之间过渡区；S/D 电源走线 ≥ 20 mil。",
    keyFormulas: ["未插 5V 时 V_G ≈ 0V → V_GS ≈ -3.7V 导通；插入 5V 时 V_G ≈ 5V > V_BAT → 截止"],
    pitfalls: ["严格核对 SOT-23 封装实际 G/S/D 引脚编号（常用 1=G, 2=S, 3=D，必须以 eda_lib_resolve 为准）"]
  },
  {
    id: "ldo-regulator-3v3",
    title: "5V 转 3.3V 低压差线性稳压（LDO）",
    category: "regulator",
    keywords: ["ldo", "3v3", "3.3v", "ams1117", "me6211", "xc6206", "稳压", "降压"],
    summary: "单芯片 LDO 稳压 + 输入/输出 10µF/100nF 滤波电容 + 可选电源指示灯。",
    ports: ["VIN (in)", "VOUT_3V3 (out)", "GND"],
    schematicLayoutHint: "输入电容(左) → U_LDO(中) → 输出电容(右，顶平齐 VOUT、底共线 GND)。",
    pcbLayoutHint: "输入/输出滤波电容紧贴 LDO VIN/VOUT 焊盘（proximity ≤ 200 mil）；SOT-223/SOT-89 TAB 铺铜散热。",
    keyFormulas: ["功耗 P = (V_IN − V_OUT) × I_LOAD；压差 1.7V × 300mA ≈ 0.51W 需留足铺铜散热面积"],
    pitfalls: ["部分 LDO（如 AMS1117）对输出电容 ESR 有要求，优先选 10µF 0805 MLCC 或钽电容并紧贴输出脚"]
  },
  {
    id: "mcu-minimal-core",
    title: "MCU 最小系统（去耦 + 复位 + 调试口）",
    category: "control",
    keywords: ["mcu", "stm32", "esp32", "rp2040", "ch32", "最小系统", "晶振", "swd", "复位"],
    summary: "主控芯片 + 每 VDD 脚 100nF 去耦 + 10µF 储能 + NRST 10kΩ/100nF RC 复位 + 晶振与负载电容 + SWD/UART 调试排针。",
    ports: ["VDD_3V3 (in)", "GND", "SWDIO/SWCLK or TX/RX"],
    schematicLayoutHint: "主控居中，顶部排列去耦电容，左侧放复位与晶振，右侧引出外设与调试排针。",
    pcbLayoutHint: "每个 100nF 去耦电容紧贴对应 VDD 脚（≤ 150 mil）；晶振紧靠 OSC 脚且下方禁走高速线；调试排针靠板边。",
    keyFormulas: ["晶振负载电容 C1 = C2 ≈ 2 × (C_L − C_stray)（C_stray 约 3–5 pF）"],
    pitfalls: ["BOOT0/EN/NRST 等引导脚必须有明确上/下拉，不得悬空"]
  },
  {
    id: "lowside-mosfet-led-array",
    title: "低侧 N-MOS 驱动的多灯视觉阵列",
    category: "output",
    keywords: ["led", "array", "ring", "breathing", "pwm", "mosfet", "2n7002", "灯阵", "呼吸灯", "发光"],
    summary: "低侧 N-MOSFET（如 2N7002/AO3400）统一 PWM 调光驱动 4–8 颗并联 LED，每颗 LED 独立串联限流电阻。",
    ports: ["VLOAD (in)", "PWM_IN (gate)", "GND"],
    schematicLayoutHint: "驱动管 Q(左，栅极接 PWM_IN) → 右侧上下双横母线并行挂接 N 路「限流电阻 + LED」支路（禁止多颗 LED 共用单颗限流电阻）。",
    pcbLayoutHint: "置于板面右半区独立视觉展示中心：主灯 6 颗起默认环形，4 颗起可指定 emitterArrayStyle=ring，LED 在外圈、限流电阻在内圈，周围留足净空并远离大型白色接插件。",
    keyFormulas: ["单路限流电阻 R = (V_LOAD − V_f) / I_LED（如 3.7V 红光 Vf≈2.0V、单颗 6–8mA → 220–270Ω）"],
    pitfalls: ["核对 LED 封装真实阴极/阳极编号（立创基础库 LED 常见 1=K, 2=A）", "栅极建议留 100kΩ 下拉防上电瞬间误亮"]
  },
  {
    id: "i2c-bus-pullups",
    title: "I2C 总线上拉与传感器接口",
    category: "interface",
    keywords: ["i2c", "iic", "sda", "scl", "sensor", "oled", "传感器", "上拉"],
    summary: "SDA/SCL 各配 4.7kΩ 上拉电阻至逻辑电源轨，支持 OLED、温湿度/IMU 传感器即插即用。",
    ports: ["VDD_IO", "SDA", "SCL", "GND"],
    schematicLayoutHint: "上拉电阻竖直朝上接 VDD_IO，传感器/排针在右，旁路电容 100nF 紧邻电源脚。",
    pcbLayoutHint: "SDA/SCL 等长紧邻走线并远离 SW 开关节点与大电流回路。",
    keyFormulas: ["3.3V 标准/快速模式（100kHz/400kHz）常用 4.7kΩ（总线电容大时降至 2.2kΩ）"],
    pitfalls: ["一条 I2C 总线只保留一组上拉电阻，避免多模块并联后等效阻值过小"]
  }
];

export function searchCircuitBlocks(query?: string, category?: string): readonly CircuitBlockSpec[] {
  const cat = category?.trim().toLowerCase() ?? "";
  const q = query?.trim().toLowerCase() ?? "";
  const tokens = q ? q.split(/[\s,，、/+]+/).filter(Boolean) : [];
  return CIRCUIT_BLOCKS.filter((b) => {
    if (cat && cat !== "all" && b.category !== cat) return false;
    if (tokens.length === 0) return true;
    const hay = `${b.id} ${b.title} ${b.summary} ${b.keywords.join(" ")}`.toLowerCase();
    return tokens.some((t) => hay.includes(t));
  });
}
