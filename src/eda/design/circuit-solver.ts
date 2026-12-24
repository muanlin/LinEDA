/**
 * LinEDA - 参数化电路约束求解器与模拟稳态/波形预检引擎 (circuit-solver)
 *
 * 零第三方依赖纯 TypeScript 实现，为 AI 设计与审核角色提供确定性定量计算，消除心算偏差：
 * - `voltage_divider`：按目标分压比与静态电流约束自动求解 E24/E96 标准阻值对及 ±1% 容差包络；
 * - `led_limiter`：求解标准限流电阻并核验全供电电压窗口（如单节锂电 3.0–4.2V）电流与功率降额；
 * - `tp4056_charger`：求解 TP4056 / TP4056X 的标准 E24 PROG 电阻、实测充电电流、线性热耗与 USB 预算；
 * - `555_breathing`：解析 555 无稳态周期/占空比 + 精确周期稳态 RC 包络波形仿真 + NMOS/NPN 驱动级明暗对比度与低电量可见性预检；
 * - `ldo_thermal`：核算 LDO 最低输入压差余量、最差工况功耗与结温估算。
 */

export type StandardSeries = "E24" | "E96";

const E24_MANTISSAS: readonly number[] = [
  1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0,
  3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1
];

const E96_MANTISSAS: readonly number[] = [
  1.00, 1.02, 1.05, 1.07, 1.10, 1.13, 1.15, 1.18, 1.21, 1.24, 1.27, 1.30,
  1.33, 1.37, 1.40, 1.43, 1.47, 1.50, 1.54, 1.58, 1.62, 1.65, 1.69, 1.74,
  1.78, 1.82, 1.87, 1.91, 1.96, 2.00, 2.05, 2.10, 2.15, 2.21, 2.26, 2.32,
  2.37, 2.43, 2.49, 2.55, 2.61, 2.67, 2.74, 2.80, 2.87, 2.94, 3.01, 3.09,
  3.16, 3.24, 3.32, 3.40, 3.48, 3.57, 3.65, 3.74, 3.83, 3.92, 4.02, 4.12,
  4.22, 4.32, 4.42, 4.53, 4.64, 4.75, 4.87, 4.99, 5.11, 5.23, 5.36, 5.49,
  5.62, 5.76, 5.90, 6.04, 6.19, 6.34, 6.49, 6.65, 6.81, 6.98, 7.15, 7.32,
  7.50, 7.68, 7.87, 8.06, 8.25, 8.45, 8.66, 8.87, 9.09, 9.31, 9.53, 9.76
];

function roundN(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function formatOhms(ohms: number): string {
  if (!Number.isFinite(ohms) || ohms < 0) return `${ohms}Ω`;
  if (ohms >= 1e6) return `${roundN(ohms / 1e6, 3)}MΩ`;
  if (ohms >= 1e3) return `${roundN(ohms / 1e3, 3)}kΩ`;
  return `${roundN(ohms, 3)}Ω`;
}

/** 将任意正目标值吸附到最接近的 E24 或 E96 标准值。 */
export function nearestStandardValue(target: number, series: StandardSeries = "E24"): number {
  if (!Number.isFinite(target) || target <= 0) {
    throw new Error("目标参数必须是正数");
  }
  const mantissas = series === "E96" ? E96_MANTISSAS : E24_MANTISSAS;
  const exp = Math.floor(Math.log10(target));
  let best = mantissas[0]! * 10 ** exp;
  let bestErr = Number.POSITIVE_INFINITY;
  for (const d of [exp - 1, exp, exp + 1]) {
    const scale = 10 ** d;
    for (const m of mantissas) {
      const candidate = roundN(m * scale, 6);
      const err = Math.abs(candidate - target) / target;
      if (err < bestErr) {
        bestErr = err;
        best = candidate;
      }
    }
  }
  return best;
}

function generateSeriesValues(minOhm: number, maxOhm: number, series: StandardSeries): number[] {
  const mantissas = series === "E96" ? E96_MANTISSAS : E24_MANTISSAS;
  const minExp = Math.floor(Math.log10(Math.max(1, minOhm)));
  const maxExp = Math.ceil(Math.log10(Math.max(10, maxOhm)));
  const out: number[] = [];
  for (let exp = minExp; exp <= maxExp; exp += 1) {
    const scale = 10 ** exp;
    for (const m of mantissas) {
      const val = roundN(m * scale, 4);
      if (val >= minOhm * 0.99 && val <= maxOhm * 1.01) out.push(val);
    }
  }
  return out;
}

export interface VoltageDividerRequest {
  readonly vIn: number;
  readonly vOutTarget: number;
  readonly targetCurrentUa?: number | undefined;
  readonly resistorTolerancePct?: number | undefined;
  readonly series?: StandardSeries | undefined;
}

export interface VoltageDividerResult {
  readonly ok: boolean;
  readonly rTopOhm: number;
  readonly rBottomOhm: number;
  readonly rTopLabel: string;
  readonly rBottomLabel: string;
  readonly vOutActualV: number;
  readonly errorPct: number;
  readonly vOutMinV: number;
  readonly vOutMaxV: number;
  readonly quiescentCurrentUa: number;
  readonly theveninResistanceOhm: number;
  readonly warnings: readonly string[];
}

export function solveVoltageDivider(req: VoltageDividerRequest): VoltageDividerResult {
  if (!(req.vIn > 0 && req.vOutTarget > 0 && req.vOutTarget < req.vIn)) {
    throw new Error("分压求解要求 0 < vOutTarget < vIn");
  }
  const series: StandardSeries = req.series ?? "E24";
  const tol = Math.max(0.1, Math.min(10, req.resistorTolerancePct ?? 1)) / 100;
  const targetIqUa = Math.max(1, req.targetCurrentUa ?? 100);
  const totalTargetOhm = req.vIn / (targetIqUa * 1e-6);
  const minR = Math.max(100, totalTargetOhm * 0.05);
  const maxR = Math.min(10e6, totalTargetOhm * 5);
  const candidates = generateSeriesValues(minR, maxR, series);
  const targetRatio = req.vOutTarget / req.vIn;

  let bestTop = nearestStandardValue(totalTargetOhm * (1 - targetRatio), series);
  let bestBot = nearestStandardValue(totalTargetOhm * targetRatio, series);
  let bestScore = Number.POSITIVE_INFINITY;

  for (const rBot of candidates) {
    const idealTop = rBot * (1 / targetRatio - 1);
    if (idealTop < 10 || idealTop > 10e6) continue;
    const rTop = nearestStandardValue(idealTop, series);
    const actualRatio = rBot / (rTop + rBot);
    const ratioErr = Math.abs(actualRatio - targetRatio) / targetRatio;
    const iqErr = Math.abs(Math.log((rTop + rBot) / totalTargetOhm)) * 0.005;
    const score = ratioErr + iqErr;
    if (score < bestScore) {
      bestScore = score;
      bestTop = rTop;
      bestBot = rBot;
    }
  }

  const vOutActual = req.vIn * (bestBot / (bestTop + bestBot));
  const vOutMin = req.vIn * ((bestBot * (1 - tol)) / (bestTop * (1 + tol) + bestBot * (1 - tol)));
  const vOutMax = req.vIn * ((bestBot * (1 + tol)) / (bestTop * (1 - tol) + bestBot * (1 + tol)));
  const errPct = ((vOutActual - req.vOutTarget) / req.vOutTarget) * 100;
  const iQ = (req.vIn / (bestTop + bestBot)) * 1e6;
  const rTh = (bestTop * bestBot) / (bestTop + bestBot);
  const warnings: string[] = [];
  if (Math.abs(errPct) > 2) {
    warnings.push(`所选 ${series} 阻值分压偏差 ${roundN(errPct, 2)}%，若用于精密基准建议改用 E96`);
  }
  if (rTh > 100_000) {
    warnings.push(`戴维南等效输出阻抗 ${formatOhms(rTh)} 偏高，直接接 ADC 或高漏电 FB 脚易引入采样偏差`);
  }
  return {
    ok: Math.abs(errPct) <= 5,
    rTopOhm: bestTop,
    rBottomOhm: bestBot,
    rTopLabel: formatOhms(bestTop),
    rBottomLabel: formatOhms(bestBot),
    vOutActualV: roundN(vOutActual, 4),
    errorPct: roundN(errPct, 3),
    vOutMinV: roundN(vOutMin, 4),
    vOutMaxV: roundN(vOutMax, 4),
    quiescentCurrentUa: roundN(iQ, 2),
    theveninResistanceOhm: roundN(rTh, 1),
    warnings
  };
}

export interface LedLimiterRequest {
  readonly vSupplyNom: number;
  readonly vSupplyMin?: number | undefined;
  readonly vSupplyMax?: number | undefined;
  readonly ledVf: number;
  readonly targetCurrentMa: number;
  readonly switchDropV?: number | undefined;
  readonly series?: StandardSeries | undefined;
}

export interface LedLimiterResult {
  readonly ok: boolean;
  readonly recommendedResistorOhm: number;
  readonly recommendedLabel: string;
  readonly currentAtMinMa: number;
  readonly currentAtNomMa: number;
  readonly currentAtMaxMa: number;
  readonly maxResistorPowerMw: number;
  readonly suggestedPackage: "0603" | "0805" | "1206";
  readonly warnings: readonly string[];
}

export function solveLedLimiter(req: LedLimiterRequest): LedLimiterResult {
  if (!(req.vSupplyNom > 0 && req.ledVf > 0 && req.targetCurrentMa > 0)) {
    throw new Error("LED 限流求解要求 vSupplyNom、ledVf、targetCurrentMa 为正数");
  }
  const vDrop = Math.max(0, req.switchDropV ?? 0.1);
  const vMin = req.vSupplyMin ?? req.vSupplyNom;
  const vMax = req.vSupplyMax ?? req.vSupplyNom;
  const headroomNom = req.vSupplyNom - req.ledVf - vDrop;
  const warnings: string[] = [];
  if (headroomNom <= 0.05) {
    return {
      ok: false,
      recommendedResistorOhm: 0,
      recommendedLabel: "不可行",
      currentAtMinMa: 0,
      currentAtNomMa: 0,
      currentAtMaxMa: 0,
      maxResistorPowerMw: 0,
      suggestedPackage: "0603",
      warnings: [
        `标称供电 ${req.vSupplyNom}V 减去开关压降 ${vDrop}V 后不足以克服 LED 正向压降 ${req.ledVf}V（余量 ${roundN(headroomNom, 2)}V），无法可靠点亮`
      ]
    };
  }
  const idealOhm = headroomNom / (req.targetCurrentMa / 1000);
  const rOhm = nearestStandardValue(idealOhm, req.series ?? "E24");
  const curAt = (v: number): number => Math.max(0, (v - req.ledVf - vDrop) / rOhm) * 1000;
  const iMin = curAt(vMin);
  const iNom = curAt(req.vSupplyNom);
  const iMax = curAt(vMax);
  const maxPowerMw = (iMax / 1000) ** 2 * rOhm * 1000;
  const suggestedPackage: "0603" | "0805" | "1206" =
    maxPowerMw > 90 ? "1206" : maxPowerMw > 55 ? "0805" : "0603";
  if (vMin - req.ledVf - vDrop <= 0.15) {
    warnings.push(
      `最低供电 ${vMin}V 下 LED 余量仅 ${roundN(vMin - req.ledVf - vDrop, 2)}V（估算电流 ${roundN(iMin, 2)} mA），低电量时可能明显偏暗或熄灭；单节锂电建议优先选用红/黄/暖色低 Vf LED`
    );
  }
  if (iMax > 20) {
    warnings.push(`最高供电 ${vMax}V 下峰值电流达 ${roundN(iMax, 2)} mA，请核对贴片 LED 最大连续电流规格（常规 0603/0805 LED 为 20 mA）`);
  }
  if (maxPowerMw > 60) {
    warnings.push(`最差功耗 ${roundN(maxPowerMw, 1)} mW，建议选用 ${suggestedPackage} 封装保留 ≥1.5× 降额`);
  }
  return {
    ok: vMin - req.ledVf - vDrop > 0.05 && iMax <= 25,
    recommendedResistorOhm: rOhm,
    recommendedLabel: formatOhms(rOhm),
    currentAtMinMa: roundN(iMin, 2),
    currentAtNomMa: roundN(iNom, 2),
    currentAtMaxMa: roundN(iMax, 2),
    maxResistorPowerMw: roundN(maxPowerMw, 2),
    suggestedPackage,
    warnings
  };
}

export interface Tp4056ChargerRequest {
  readonly targetChargeMa: number;
  readonly vIn?: number | undefined;
  readonly vBatMin?: number | undefined;
  readonly cellMaxChargeMa?: number | undefined;
  readonly usbLimitMa?: number | undefined;
  readonly systemLoadMa?: number | undefined;
  readonly variant?: "tp4056" | "tp4056x" | undefined;
}

export interface Tp4056ChargerResult {
  readonly ok: boolean;
  readonly variant: "tp4056" | "tp4056x";
  readonly recommendedRprogOhm: number;
  readonly recommendedRprogLabel: string;
  readonly actualChargeMa: number;
  readonly totalUsbInputMa: number;
  readonly worstCasePowerW: number;
  readonly warnings: readonly string[];
}

export function solveTp4056Charger(req: Tp4056ChargerRequest): Tp4056ChargerResult {
  if (!(req.targetChargeMa > 0 && req.targetChargeMa <= 1200)) {
    throw new Error("TP4056 目标充电电流需在 (0, 1200] mA 范围内");
  }
  const variant = req.variant ?? "tp4056";
  const kFactor = variant === "tp4056x" ? 1_100_000 : 1_200_000;
  const idealR = kFactor / req.targetChargeMa;
  // 优先吸附 E24 基础库常用阻值（如 3.9kΩ 而非冷门 4kΩ），且避免超过电芯上限
  let rProg = nearestStandardValue(idealR, "E24");
  let actualMa = kFactor / rProg;
  if (req.cellMaxChargeMa !== undefined && actualMa > req.cellMaxChargeMa) {
    // 若最近 E24 略高于电芯上限，上浮一档阻值保证不超限
    const up = generateSeriesValues(rProg * 1.01, rProg * 1.3, "E24")[0];
    if (up) {
      rProg = up;
      actualMa = kFactor / rProg;
    }
  }
  const vIn = req.vIn ?? 5.0;
  const vBatMin = req.vBatMin ?? 3.0;
  const sysMa = req.systemLoadMa ?? 0;
  const totalUsbMa = actualMa + sysMa;
  const powerW = Math.max(0, vIn - vBatMin) * (actualMa / 1000);
  const warnings: string[] = [];
  if (req.cellMaxChargeMa !== undefined && actualMa > req.cellMaxChargeMa + 0.5) {
    warnings.push(`计算充电电流 ${roundN(actualMa, 1)} mA 超出电芯上限 ${req.cellMaxChargeMa} mA`);
  }
  if (req.usbLimitMa !== undefined && totalUsbMa > req.usbLimitMa) {
    warnings.push(`总 USB 输入电流 ${roundN(totalUsbMa, 1)} mA（充电 + 系统负载 ${sysMa} mA）超出端口预算 ${req.usbLimitMa} mA`);
  }
  if (powerW >= 0.8) {
    warnings.push(`低电量恒流热耗达 ${roundN(powerW, 2)} W，ESOP-8 底部露铜 EP 必须打足 ≥4 颗 GND 散热过孔连通双面铜皮`);
  }
  if (variant === "tp4056x") {
    warnings.push("TP4056X 存在 4.20V 与 4.35V 恒压后缀（如 C3294513 为 4.35V），请务必按完整订货后缀核对原厂手册");
  }
  return {
    ok:
      (req.cellMaxChargeMa === undefined || actualMa <= req.cellMaxChargeMa + 0.5) &&
      (req.usbLimitMa === undefined || totalUsbMa <= req.usbLimitMa),
    variant,
    recommendedRprogOhm: rProg,
    recommendedRprogLabel: formatOhms(rProg),
    actualChargeMa: roundN(actualMa, 1),
    totalUsbInputMa: roundN(totalUsbMa, 1),
    worstCasePowerW: roundN(powerW, 3),
    warnings
  };
}

export interface Breathing555DriverSpec {
  readonly kind: "nmos" | "npn";
  /** NMOS 的 Vgs(th) 或 NPN 的 Vbe（默认 NMOS 0.8V，NPN 0.65V） */
  readonly thresholdV?: number | undefined;
  /** 源极/发射极负反馈电阻（Ω） */
  readonly rFeedbackOhm: number;
  /** LED 正向压降 Vf（V） */
  readonly ledVf: number;
  /** 与 LED 串联的限流保护电阻（Ω，默认 0） */
  readonly rLedOhm?: number | undefined;
  /** NPN 基极串联电阻（Ω，仅 npn 生效，默认 0） */
  readonly rBaseOhm?: number | undefined;
  /** NPN 直流增益 beta（默认 150） */
  readonly beta?: number | undefined;
}

export interface Breathing555Request {
  readonly vSupply: number;
  readonly vSupplyMin?: number | undefined;
  readonly rA_Ohm: number;
  readonly rB_Ohm: number;
  readonly cTiming_F: number;
  readonly rEnv_Ohm: number;
  readonly cEnv_F: number;
  readonly driver?: Breathing555DriverSpec | undefined;
}

export interface Breathing555Result {
  readonly ok: boolean;
  readonly tHighSec: number;
  readonly tLowSec: number;
  readonly periodSec: number;
  readonly freqHz: number;
  readonly dutyCyclePct: number;
  readonly envelopeTauSec: number;
  readonly tauToHalfPeriodRatio: number;
  readonly envMinV: number;
  readonly envMaxV: number;
  readonly envSwingV: number;
  readonly ledPeakCurrentMa?: number | undefined;
  readonly ledValleyCurrentMa?: number | undefined;
  readonly lowBatteryPeakMa?: number | undefined;
  readonly topClipRatioPct?: number | undefined;
  readonly breathingVerdict: "smooth" | "blinking_plateau" | "shallow_ripple" | "too_dim" | "clamped";
  readonly warnings: readonly string[];
}

/** 精确求解周期稳态一阶 RC 包络波形并进行 200 点时间域抽样核算 LED 驱动级线性电流响应。 */
export function solve555Breathing(req: Breathing555Request): Breathing555Result {
  if (!(req.vSupply > 0 && req.rA_Ohm > 0 && req.rB_Ohm > 0 && req.cTiming_F > 0 && req.rEnv_Ohm > 0 && req.cEnv_F > 0)) {
    throw new Error("555 呼吸灯仿真参数必须全为正数");
  }
  const LN2 = Math.LN2;
  const tHigh = LN2 * (req.rA_Ohm + req.rB_Ohm) * req.cTiming_F;
  const tLow = LN2 * req.rB_Ohm * req.cTiming_F;
  const period = tHigh + tLow;
  const freqHz = 1 / period;
  const duty = (tHigh / period) * 100;
  const tau = req.rEnv_Ohm * req.cEnv_F;
  const tHalf = period / 2;
  const tauRatio = tau / tHalf;

  // CMOS 555 输出高电平约 VCC - 0.1V，低电平约 0.05V
  const solveEnvelopeAt = (vSup: number) => {
    const vHigh = Math.max(0.1, vSup - 0.1);
    const vLow = 0.05;
    const a = Math.exp(-tHigh / tau);
    const b = Math.exp(-tLow / tau);
    const denom = Math.max(1e-12, 1 - a * b);
    const vMax = (vHigh * (1 - a) + vLow * a * (1 - b)) / denom;
    const vMin = vLow + (vMax - vLow) * b;
    return { vHigh, vLow, vMin, vMax };
  };

  const nomEnv = solveEnvelopeAt(req.vSupply);
  const warnings: string[] = [];
  if (req.vSupply < 4.5) {
    warnings.push("供电低于 4.5V，必须选用 CMOS 555（TLC555/LMC555/ICM7555），严禁使用双极型 NE555");
  }

  let verdict: Breathing555Result["breathingVerdict"] = "smooth";
  let ledPeakMa: number | undefined;
  let ledValleyMa: number | undefined;
  let lowBatPeakMa: number | undefined;
  let topClipPct: number | undefined;

  if (req.driver) {
    const d = req.driver;
    const vTh = d.thresholdV ?? (d.kind === "nmos" ? 0.8 : 0.65);
    const rFb = Math.max(0, d.rFeedbackOhm);
    const rLed = Math.max(0, d.rLedOhm ?? 0);
    const rBase = Math.max(0, d.rBaseOhm ?? 0);
    const beta = Math.max(20, d.beta ?? 150);

    if (d.kind === "npn" && rFb <= 0 && rBase <= 0) {
      verdict = "clamped";
      warnings.push("NPN 发射极无负反馈电阻且基极直接裸接 ENV 节点，BE 结会将包络电压死钳在 ~0.7V，丧失线性呼吸效果");
    }

    const computeLedCurrentMa = (vEnv: number, vSup: number): { readonly ma: number; readonly clipped: boolean } => {
      if (vEnv <= vTh) return { ma: 0, clipped: false };
      const satDrop = d.kind === "nmos" ? 0.1 : 0.2;
      const totalSeries = Math.max(1, rFb + rLed);
      const maxCurrentA = Math.max(0, (vSup - d.ledVf - satDrop) / totalSeries);
      let linearA: number;
      if (d.kind === "nmos") {
        linearA = rFb > 0 ? (vEnv - vTh) / rFb : maxCurrentA;
      } else {
        const effRe = rFb + rBase / (beta + 1);
        linearA = effRe > 0 ? (vEnv - vTh) / effRe : maxCurrentA;
      }
      const clamped = linearA >= maxCurrentA && maxCurrentA > 0;
      return { ma: Math.min(linearA, maxCurrentA) * 1000, clipped: clamped };
    };

    // 对一个完整稳态周期进行 200 点时间域采样，统计峰值/谷值与顶部削顶平台占比
    const SAMPLES = 200;
    let peak = 0;
    let valley = Number.POSITIVE_INFINITY;
    let clippedSamples = 0;
    for (let i = 0; i < SAMPLES; i += 1) {
      const t = (i / SAMPLES) * period;
      const vEnv =
        t <= tHigh
          ? nomEnv.vHigh - (nomEnv.vHigh - nomEnv.vMin) * Math.exp(-t / tau)
          : nomEnv.vLow + (nomEnv.vMax - nomEnv.vLow) * Math.exp(-(t - tHigh) / tau);
      const { ma, clipped } = computeLedCurrentMa(vEnv, req.vSupply);
      if (ma > peak) peak = ma;
      if (ma < valley) valley = ma;
      if (clipped) clippedSamples += 1;
    }
    ledPeakMa = roundN(peak, 2);
    ledValleyMa = roundN(Number.isFinite(valley) ? valley : 0, 2);
    topClipPct = roundN((clippedSamples / SAMPLES) * 100, 1);

    if (req.vSupplyMin !== undefined && req.vSupplyMin > 0) {
      const lowEnv = solveEnvelopeAt(req.vSupplyMin);
      lowBatPeakMa = roundN(computeLedCurrentMa(lowEnv.vMax, req.vSupplyMin).ma, 2);
      if (lowBatPeakMa < 1.0) {
        warnings.push(
          `低电量 ${req.vSupplyMin}V 下呼吸峰值电流仅 ${lowBatPeakMa} mA（LED Vf=${d.ledVf}V），可能导致低电量时肉眼几乎不可见`
        );
      }
    }

    if (verdict !== "clamped") {
      if (ledPeakMa < 1.0) {
        verdict = "too_dim";
        warnings.push(`标称供电 ${req.vSupply}V 下峰值 LED 电流仅 ${ledPeakMa} mA，过暗`);
      } else if (tauRatio < 0.2 || topClipPct > 38) {
        verdict = "blinking_plateau";
        warnings.push(
          `包络时间常数 τ=${roundN(tau, 2)}s 相对半周期 ${roundN(tHalf, 2)}s 偏短或顶部削顶占比 ${topClipPct}% 过高，视觉易退化为“满亮/熄灭平台慢闪”而非平滑呼吸`
        );
      } else if (ledValleyMa > ledPeakMa * 0.2) {
        verdict = "shallow_ripple";
        warnings.push(
          `谷值电流 ${ledValleyMa} mA 仍占峰值 ${ledPeakMa} mA 的 ${roundN((ledValleyMa / ledPeakMa) * 100, 1)}%，LED 无法充分变暗，建议缩短 τ 或提高驱动阈值`
        );
      }
    }
  } else if (tauRatio < 0.2) {
    verdict = "blinking_plateau";
    warnings.push(`τ / T_half = ${roundN(tauRatio, 2)} < 0.2，包络过快充放易呈方波慢闪`);
  } else if (tauRatio > 2.5) {
    verdict = "shallow_ripple";
    warnings.push(`τ / T_half = ${roundN(tauRatio, 2)} > 2.5，包络摆幅仅 ${roundN(nomEnv.vMax - nomEnv.vMin, 2)}V，明暗变化浅`);
  }

  return {
    ok: verdict === "smooth" && (lowBatPeakMa === undefined || lowBatPeakMa >= 1.0),
    tHighSec: roundN(tHigh, 3),
    tLowSec: roundN(tLow, 3),
    periodSec: roundN(period, 3),
    freqHz: roundN(freqHz, 4),
    dutyCyclePct: roundN(duty, 1),
    envelopeTauSec: roundN(tau, 3),
    tauToHalfPeriodRatio: roundN(tauRatio, 2),
    envMinV: roundN(nomEnv.vMin, 3),
    envMaxV: roundN(nomEnv.vMax, 3),
    envSwingV: roundN(nomEnv.vMax - nomEnv.vMin, 3),
    ...(ledPeakMa !== undefined ? { ledPeakCurrentMa: ledPeakMa } : {}),
    ...(ledValleyMa !== undefined ? { ledValleyCurrentMa: ledValleyMa } : {}),
    ...(lowBatPeakMa !== undefined ? { lowBatteryPeakMa: lowBatPeakMa } : {}),
    ...(topClipPct !== undefined ? { topClipRatioPct: topClipPct } : {}),
    breathingVerdict: verdict,
    warnings
  };
}

export interface LdoThermalRequest {
  readonly vInMin: number;
  readonly vInMax: number;
  readonly vOut: number;
  readonly iLoadMaxMa: number;
  readonly vDropout: number;
  readonly rThetaJaCW?: number | undefined;
  readonly tAmbientC?: number | undefined;
}

export interface LdoThermalResult {
  readonly ok: boolean;
  readonly dropoutMarginV: number;
  readonly worstPowerW: number;
  readonly estimatedTjC: number;
  readonly warnings: readonly string[];
}

export function solveLdoThermal(req: LdoThermalRequest): LdoThermalResult {
  if (!(req.vInMin > 0 && req.vInMax >= req.vInMin && req.vOut > 0 && req.iLoadMaxMa > 0 && req.vDropout >= 0)) {
    throw new Error("LDO 热校核参数必须为有效正数且 vInMax >= vInMin");
  }
  const margin = req.vInMin - req.vOut - req.vDropout;
  const powerW = Math.max(0, req.vInMax - req.vOut) * (req.iLoadMaxMa / 1000);
  const rTheta = req.rThetaJaCW ?? 120;
  const tAmb = req.tAmbientC ?? 25;
  const tj = tAmb + powerW * rTheta;
  const warnings: string[] = [];
  if (margin < 0) {
    warnings.push(`最低输入 ${req.vInMin}V 无法维持输出 ${req.vOut}V（压差需求 ${req.vDropout}V，缺口 ${roundN(-margin, 3)}V）`);
  }
  if (tj > 105) {
    warnings.push(`最差功耗 ${roundN(powerW, 2)}W，按 RθJA=${rTheta}°C/W 估算结温 ${roundN(tj, 1)}°C > 105°C，建议加大散热铺铜或改用开关降压 Buck`);
  }
  return {
    ok: margin >= 0 && tj <= 105,
    dropoutMarginV: roundN(margin, 3),
    worstPowerW: roundN(powerW, 3),
    estimatedTjC: roundN(tj, 1),
    warnings
  };
}
