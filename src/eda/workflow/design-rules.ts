/**
 * LinEDA - 权威硬件工程设计规范知识库 (design-rules)
 *
 * 综合开源硬件评审清单（azonenberg/pcb-checklist、jnoss/pcb-checklist、esp-hardware-design-guidelines）、
 * IPC-2221 载流/间距准则与 TI/ADI/嘉立创EDA专业版量产实践，按「原理图 / 电源 / 信号与混模 / 铺铜与规则管理器」
 * 提炼为可直接注入提示词或按需查询的精炼约束。
 */

/** 未被用户指定时使用的单一默认值；区间型规范仅用于核算，不作为选择空间。 */
const EDA_DESIGN_DEFAULTS: readonly { readonly key: string; readonly value: string }[] = [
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
  { key: "ref.naming", value: "位号统一使用简短标准 IPC 流水号（R1..Rn、C1..Cn、U1..Un、Q1..Qn、LED1..LEDn、J1..Jn、SW1），禁止使用 R_prog、C_dec1 等带下划线的长变量名，避免 PCB 丝印超长遮挡" },
  { key: "board.proportions", value: "未指定板框尺寸时，按「左供电/通信接口 → 中电源与主控 → 右主功能展示/输出」三段式留足布局余量，优先采用约 1.6:1–2:1 横向卡片比例（如 60×36 mm 至 85×42 mm），避免把 25+ 器件挤进 40×30 mm 小方块导致接插件遮蔽核心功能" },
  { key: "connector.placement", value: "连接器贴板边、插口朝外；同类供电入口（如 USB-C 与锂电池座）默认同侧垂直对齐在左板边统一进电（直接交由 pcb.autoPlace 自动贴左板边，禁止无机械依据填写 edgeAccess 把输入口与电池座拆散到上下对角板边）" },
  { key: "pcb.hero_function", value: "识别电路板面向用户的核心主功能器件（如主发光 LED/灯阵、显示屏、传感器、按键/旋钮或主输出端口）：主功能为灯光/状态视觉展示且用户未限定单灯时，优先设计 4–8 颗对称多灯阵列（每颗串联独立限流电阻）置于板面右半区或中心独立视觉区并留足净空；电源/充电等辅助状态指示灯贴近对应管理芯片与接口，与主功能区明确区隔" }
];

function formatDesignDefaults(): string {
  return "### 默认决策（未指定时直接采用）\n" +
    EDA_DESIGN_DEFAULTS.map((item) => `- ${item.key}: ${item.value}`).join("\n");
}

export type EdaDesignRuleDomain =
  | "schematic" | "power" | "signal" | "pour_and_rules" | "app_notes" | "defaults" | "all";

/**
 * 典型应用的参考电路与取值起点。数值按标准公式算得，未在客户端实测；
 * 用于让模型直接采用已核算的参数，而不是在推理中反复手算与比较候选。
 */
export const APPLICATION_NOTE_RULES: readonly string[] = [
  "【555 呼吸灯（两片 CMOS 555 或一片双 CMOS 555，如 TLC556/TLC555/LMC555；单节锂电池 3.0–4.2V 供电严禁选用最低工作电压 ≥4.5V 的双极型 NE555/NE556）】通道 1（慢速包络源）的输出（1 OUT）经 R_env–C_env 低通得到呼吸包络 ENV，接到通道 2（快速 PWM 载波）的 2 CONT；通道 1 自己的 1 CONT 仅接 100nF 滤波电容到 GND，绝不能把 ENV 接回通道 1 自己的 1 CONT。单 555 脚号不能套给双 556，按实际引脚表映射。",
  "Type-C 仅供电且型号未指定时，可先查 TYPE-C-31-M-12，核实库身份、CC、重复电源脚、屏蔽脚、机械图及插口方向。孔槽可能封死焊盘出线，连续试布都卡在同一接口时优先复核封装方向与选型，不允许删除孔槽或照搬别的封装脚号。",
  "定时器无稳态连接为标准拓扑：VCC — R_A — DISCH — R_B — (THRES 与 TRIG 短接) — C — GND（两路各有一组 R_A/R_B/C，不得把 R_A 或 R_B 误接到 GND 或漏接 THRES/TRIG）。估算采用上阈值 Vc、下阈值 Vc/2 且放电残压忽略的近似：t_high = (R_A+R_B)·C·ln((VCC − Vc/2)/(VCC − Vc))，t_low ≈ 0.693·R_B·C。Vc = 2/3·VCC 时高电平对数因子也为 0.693。外部驱动 CONT 时须核对输入负载、阈值与实际调制深度，标称频率不能证明亮度曲线。",
  "555 呼吸灯取值起点：通道 1（慢速）取 R_A=10k、R_B=470k、C=10uF（约 0.15 Hz，周期约 6.6 秒，占空比约 51%）；包络取 R_env=100k（1 OUT 到 ENV）、C_env=10uF（ENV 到 GND，时间常数 1 秒）；通道 2（快速 PWM）取 R_A=10k、R_B=47k、C=10nF（Vc=2/3·VCC 时约 1.4 kHz，占空比约 55%），2 CONT 接 ENV，2 OUT 驱动低侧 N-MOSFET 栅极。任务对呼吸周期或载波频率有上下限时，先把标称值与任务指标对照，二者一致就直接采用；只有不一致时才按上面的公式重新取值，并把新取值记入决策账本。",
  "555 呼吸灯外围：只将包络 ENV 接入通道 2（受调制快速通道）的 2 CONT，通道 1 的 1 CONT 接 100nF 到 GND，两个通道的 CONT 不得误并联，也不得将 1 CONT/2 CONT 或去耦电容任意脚标为 NC。按实物引脚表将各通道 RESET 接电源；LED 串联合适限流电阻，按 (VOUT − Vf)/目标电流 选取（多灯并联时每颗各自串联独立限流电阻），例如 3.7V 供电、红光 LED、10mA 时取 180Ω；R_A 不宜小于 1k。",
  "【TP4056 单节锂电充电】先按完整订货后缀核验恒压和引脚，禁止将高压版本用于标准电芯。以下仅适用于原厂确认采用对应系数和脚位的型号，不能套用到 TP4056X 或把 NC 当 TEMP。PROG 脚电阻：I充电(mA) = 1200 / R_PROG(kΩ)；约 300mA 取 3.9kΩ（约 308mA）。TEMP 脚接 GND 表示不用温控，CE 脚接 VCC 表示使能；充电状态灯从 VBUS 经限流电阻接到 CHRG 脚（充电时点亮）。",
  "【充电时切断负载的开关】P 沟道 MOS 作高边开关：源极接电池正极，漏极接 555 与灯的电源；栅极经 10kΩ 接 VBUS，并经 1MΩ 接地。未插充电器时栅极接近 0V，开关导通；插入后栅极接近 5V，高于电池电压，开关关断。按以上接法即可，不必反复推算栅极电压余量。",
  "采用以上取值后，用 eda_decision_log 记录“参数来自 app_notes，未实测”并继续设计；只有用户给出的指标与这些数值冲突时才重新计算，并用 web_search 核对一处公开资料。"
];

export const SCHEMATIC_DESIGN_RULES: readonly string[] = [
  "紧凑模块化布局（参考工业级主板原理图标准）：按功能模块合并为 3–5 个大小均衡的内聚分区（例如「输入与电源」「核心控制」「外设与输出」），居中偏上排布在 A4 图框核心区、严格避开右下角标题栏，避免拆成过多零碎小框导致导线穿框或标签拥挤，也严禁把元件零散甩到图页四角留大片空白；",
  "主功率链左→右内联串联 + 底部共线地总线：输入端子/TVS → 输入电容组(顶平齐 VIN、底共线 GND) → 主控 IC(居中) → 功率电感(水平紧贴 SW 脚) → 输出电容组(顶平齐 VOUT、底共线 GND) → FB 分压(R1 在上/R2 在下紧贴输出电容右侧) → 状态 LED(限流电阻竖直在上、LED 在下) → 输出端子，电容/分压/LED 底脚尽量共 Y 坐标共享同一条水平 GND 总线；",
  "所有器件先用 eda_lib_search + eda_lib_resolve 核验真实立创 C 编号与引脚表（优先现货 + 带 3D 模型的基础库件）；写 DesignSpec 时只需填 { ref, value, lcsc, device } 即可由持久化缓存自动注入真实引脚/焊盘，切勿手抄 customPins/customPads；",
  "原理图必须先通过客户端器件标准化核验、一致性保存与 sch_Drc 0 errors 才可进入 PCB；同页信号优先直接正交连线或由引擎自动生成简洁蓝色网络标签（NetLabel），严禁在单页原理图滥用跨页红菱形 NetPort；",
  "电容耐压遵循 MLCC 直流偏置降额（陶瓷电容耐压 >= 1.5–2× 工作电压，5V 轨选 >=10V/16V，12V 轨选 >=25V）；",
  "复位/使能/引导（EN/NRST/BOOT/CC）与芯片未用数字输入不得悬空；同步 vs 异步开关电源须核对 datasheet/description，FB 分压按真实 Vref 核算。"
];

export const POWER_PCB_DESIGN_RULES: readonly string[] = [
  "功能与板边分区：输入端子锚左板边、输出端子锚右板边、主控居中偏左，螺钉端子出线口朝板外、焊盘朝板内；",
  "Buck/Boost 热回路最小化：输入高频电容 Cin 紧贴 IC VIN/GND，功率电感紧贴 SW，BOOT 自举电容紧贴 BOOT/SW，同层宽短布线；",
  "SW 开关节点铜皮「够载流但不过大」（避免变成 EMI 辐射天线），FB 敏感采样线从输出电容后端凯尔文回引并远离 SW 与电感（>=40 mil）；",
  "载流线宽参考 IPC-2221（1oz 外层 ΔT≈10°C）：信号 8–10 mil、1A 电源 >=16–20 mil、2A 电源 >=28–36 mil、3A 电源 >=45–55 mil；",
  "大功率 IC 散热露铜焊盘（EP）务必打 GND 散热过孔阵列连通底层地铜皮，输入大电流/热插拔场景建议预留电解电容或 TVS。"
];

export const SIGNAL_PCB_DESIGN_RULES: readonly string[] = [
  "MCU/逻辑 IC 每组 VDD/VCC 电源脚紧贴放置 100nF 高频去耦电容，GND 端经短线/独立过孔直连完整参考地平面；",
  "USB D+/D- 等高速差分对按 90Ω 差分阻抗紧耦合等长走线（45°/圆弧拐角），严禁跨越地平面分割槽；ESD 阵列串行穿过焊盘不留长 Stub；",
  "晶振与负载电容（CL = C1*C2/(C1+C2) + Cstray）紧靠 MCU OSC 脚、周边包地保护，下方与内层严禁穿越高速开关或数字信号线；",
  "I2C 上拉电阻就近放置且远离 SW/时钟强干扰线；高速 SPI 时钟线控制串扰，长线源端预留 22–33Ω 串联阻尼电阻；",
  "高速信号换层尽量减少过孔，并在换层过孔旁就近补一颗 GND 回流伴随过孔以维持连续回流路径。"
];

export const POUR_AND_RULE_MANAGER_RULES: readonly string[] = [
  "布线前优先用 eda_pcb_rules(action='configure') 在嘉立创EDA设计规则管理器中按网络类设定线宽与间距规则（Power 建议 defaultMil=24–36 主干加粗、minMil=8–10 允许 SOT-23/QFN 细间距引脚缩颈避免 DRC 报线宽不足；Signal 8–10mil；Clearance >=6.5mil），规则会自动同步至 eda_pcb_autoroute（支持 fanoutFinePitch=true 细间距扇出与 client_ultrafast 极速引擎，局部改线可用 eda_geometry_query(detail='routing', net=...) 查走线 ID）。clearExisting=true 会删除全部既有走线和过孔，只能在用户明确要求整板重布且确认可丢弃铜线时使用；路由失败不得以清空铜线重试；",
  "铺铜连接方式（eda_pcb_pour 的 padConnection / multiLayerPadConnection）须按工艺与电流权衡：",
  "  - 发散/花焊盘（spoke，默认桥宽 10–12 mil）：适用于常规 SMD/THT 焊盘，防止焊接时散热过快导致虚焊、冷焊或立碑；",
  "  - 全连接/直连（direct）：适用于 >=2A 大电流电源/地铺铜、大电流通孔/过孔与 EP 散热焊盘，降低寄生电阻与热阻；",
  "  - 电源板推荐组合：padConnection='spoke'（SMD 焊盘防立碑，spokeWidthMil=12）+ multiLayerPadConnection='direct'（通孔与过孔全连接低阻抗散热），preserveSilos=false 清除孤岛死铜，clearanceMil=10–12。"
];

export function formatDesignRules(domain: EdaDesignRuleDomain): string {
  const sections: string[] = [];
  if (domain === "all" || domain === "defaults") {
    sections.push(formatDesignDefaults());
  }
  if (domain === "all") {
    sections.push("以下区间仅用于核算与校验；未指定时一律取上方默认值。");
  }
  if (domain === "all" || domain === "schematic") {
    sections.push("### 原理图规范\n" + SCHEMATIC_DESIGN_RULES.map((r, i) => `${i + 1}. ${r}`).join("\n"));
  }
  if (domain === "all" || domain === "power") {
    sections.push("### 电源类 PCB 规范（Buck / Boost / LDO）\n" + POWER_PCB_DESIGN_RULES.map((r, i) => `${i + 1}. ${r}`).join("\n"));
  }
  if (domain === "all" || domain === "signal") {
    sections.push("### 信号与混合信号 PCB 规范（MCU / USB / I2C / SPI / 晶振）\n" + SIGNAL_PCB_DESIGN_RULES.map((r, i) => `${i + 1}. ${r}`).join("\n"));
  }
  if (domain === "all" || domain === "pour_and_rules") {
    sections.push("### 布线与铺铜规则管理器规范\n" + POUR_AND_RULE_MANAGER_RULES.map((r, i) => `${i + 1}. ${r}`).join("\n"));
  }
  if (domain === "app_notes") {
    sections.push("### 典型应用参考电路\n" + APPLICATION_NOTE_RULES.map((r, i) => `${i + 1}. ${r}`).join("\n"));
  }
  return sections.join("\n\n");
}
