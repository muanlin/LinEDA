/**
 * LinEDA - 权威硬件工程设计规范知识库 (design-rules)
 *
 * 综合开源硬件评审清单（azonenberg/pcb-checklist、jnoss/pcb-checklist、esp-hardware-design-guidelines）、
 * IPC-2221 载流/间距准则与 TI/ADI/嘉立创EDA专业版量产实践，按「原理图 / 电源 / 信号与混模 / 铺铜与规则管理器」
 * 提炼为可直接注入提示词或按需查询的精炼约束。
 */

import { formatDesignDefaults } from "./design-defaults.ts";

export type EdaDesignRuleDomain = "schematic" | "power" | "signal" | "pour_and_rules" | "defaults" | "all";

export const SCHEMATIC_DESIGN_RULES: readonly string[] = [
  "紧凑模块化布局（参考工业级主板原理图标准）：按功能模块紧凑分组、居中偏上排布在 A4 图框核心区（单模块电源水平跨度约 450–700、竖直跨度约 250–380，避开右下标题栏），严禁把元件零散甩到图页四角留大片空白；",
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
  return sections.join("\n\n");
}

/** 面向主 Agent 系统提示词的极简高密度工程约束（严格控制 Token 体积） */
export const COMPACT_EDA_DESIGN_CONSTRAINTS =
  "【硬件工程硬约束】" +
  "标准化与省Token：DesignSpec 器件仅填真实立创 lcsc 编号即自动按持久化缓存回源注入引脚/焊盘（勿手贴 customPins/customPads），原理图须先过客户端器件标准化/保存/DRC 0 errors 才进 PCB；" +
  "紧凑原理图美学：单模块紧凑居中于 A4 核心区（宽 450-700、高 250-380，禁散落四角），主功率链左→右内联串联（输入/TVS→Cin→IC→L1→Cout→FB分压→LED→输出），电容/分压/LED 竖直摆放（上拉/限流电阻在上）且底脚共 Y 共享水平 GND 总线，同页用直连导线或简洁网络标签（无红菱形端口）；" +
  "电源类PCB：左入右出板边端子、热回路(Cin/IC/SW/BOOT/L1)最小化、SW 够载流不过大、FB 凯尔文采样远离 SW>=40mil、1oz 线宽参考(信号8-10/1A>=16/2A>=28mil)、MLCC 耐压>=1.5-2×工作电压；" +
  "信号类：每电源脚就近 100nF 去耦、USB 90Ω 等长差分不跨地分割、ESD 过焊盘不留 Stub、晶振紧靠 MCU 且下方禁走高速线、高速换层配伴随 GND 过孔；" +
  "原生与自研协同分工：库选型/复用模块(`eda_lib_search`/`eda_lib_cbb`)、模式与格式校验(`eda_cli_mode`/`eda_cli_format_validate`)、多层叠层(`eda_pcb_stackup`)、规则/差分/等长/禁布区(`eda_pcb_rules`)、扇出(`eda_pcb_fanout`)、铺铜(`eda_pcb_pour`)、飞线/DRC/DFM(`eda_pcb_ratlines`/`eda_client_drc(doc='all')`)、2D/3D特写截图(`eda_render_screenshot`)与制造导出(`eda_export_mfg`)一律用官方原生工具；原理图紧凑连线(`autoWire`)、PCB功能分区布局(`autoPlace`)与规则驱动双层布线(`eda_pcb_autoroute` 默认 `netclass_astar`)坚持自研优先，官方 `eda_sch_auto_layout`/`eda_pcb_auto_layout`/`client_ultrafast` 与 `eda_pcb_import_exchange` 作为可选能力按需调用，原地换料用 `eda_sch_replace_component`，原子改板回滚用 `eda_pcb_transaction`。";
