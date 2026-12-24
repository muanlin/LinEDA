/**
 * LinEDA - 官方库物料身份、生命周期与标称值/耐压交叉核验门禁 (part-identity-gate)
 *
 * 借鉴库属性与标称值/耐压分离核验思路，在写盘前拦截：
 * - `PRE024`（warning）：商品描述含停产/EOL/NRND 标记；
 * - `PRE024`（error）：无源阻容感声明标称值与官方库 `libraryValue` 实质冲突；
 * - `PRE024`（error/warning）：电容标注耐压超出官方库 `Voltage Rating` 或两者文字差异；
 * - `PRE024`（error）：声明值/器件名中显式 4 位 SMD 封装码与 `footprint` 4 位码冲突（如 0603 vs 0402）。
 */

import type { ConnectivityIssue, DesignComponentSpec, DesignSpec } from "../contracts/eda.ts";
import { aabbGap, padBounds, pcbPoint, roundCoord } from "../eprj3/units.ts";
import { layersInteract } from "../shared/pcb-geometry.ts";
import { SIDE_ENTRY_CONN_RE, VERTICAL_CONN_RE } from "../shared/part-classification.ts";
import { connectorProfile } from "./edge-access.ts";
import { parseEngineeringValue } from "./spec-validator.ts";

const SMD_FOUR_DIGIT_RE = /(?:^|[^0-9])(0201|0402|0603|0805|1206|1210|1812|2010|2512)(?:[^0-9]|$)/;
const VOLTAGE_RE = /(?:^|[\s/_,])(\d+(?:\.\d+)?)\s*V(?:\b|[\s/_,]|$)/i;

function extractLeadingPassiveValue(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const direct = parseEngineeringValue(raw);
  if (direct !== undefined) return direct;
  const firstToken = raw.trim().split(/[\s/]+/)[0];
  return firstToken ? parseEngineeringValue(firstToken) : undefined;
}

function extractVoltageV(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = VOLTAGE_RE.exec(raw);
  if (!match?.[1]) return undefined;
  const v = Number(match[1]);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

function isPassiveRef(ref: string): boolean {
  const upper = ref.trim().toUpperCase();
  if (/^(?:LED|LDR|LDO|LCD|LS\d|CN|CON)/i.test(upper)) return false;
  return /^[RCL]\d/i.test(upper);
}

function extractSmd4(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const m = SMD_FOUR_DIGIT_RE.exec(raw);
  return m?.[1];
}

export function checkPartIdentityComponent(comp: DesignComponentSpec): ConnectivityIssue[] {
  const issues: ConnectivityIssue[] = [];

  if (comp.stock === 0) {
    issues.push({
      code: "PRE024",
      severity: "error",
      fieldPath: `components.${comp.ref}`,
      ref: comp.ref,
      message: `${comp.ref}${comp.lcsc ? ` (${comp.lcsc})` : ""} 官方库当前显示 0 库存，直接投板贴片将面临缺料风险`,
      fixHint: "请通过 eda_lib_search 选用同封装、有充足现货库存的基础库/常用料号并通过 patch.components 替换"
    });
  }

  if (comp.lifecycle === "flagged") {
    issues.push({
      code: "PRE024",
      severity: "warning",
      fieldPath: `components.${comp.ref}`,
      ref: comp.ref,
      message: `${comp.ref}${comp.lcsc ? ` (${comp.lcsc})` : ""} 官方库商品描述含停产/EOL/NRND 标记，请复核在售状态与替代料`,
      fixHint: "请核实立创商城最新在售批次或更换推荐量产料号，避免贴片缺货"
    });
  }

  // 四位 SMD 封装尺寸冲突拦截（仅对比 footprint 与明确标注在 value 中的四位码，避免器件型号中带数字误报）
  const fpCode = extractSmd4(comp.footprint);
  const valCode = isPassiveRef(comp.ref) ? extractSmd4(comp.value) : undefined;
  if (fpCode && valCode && fpCode !== valCode) {
    issues.push({
      code: "PRE024",
      severity: "error",
      fieldPath: `components.${comp.ref}.footprint`,
      ref: comp.ref,
      message: `${comp.ref} 标称描述含封装码 '${valCode}'，与所选封装 '${comp.footprint}' (${fpCode}) 冲突`,
      fixHint: `请核对 ${comp.ref} 的实际贴片封装与立创料号，统一为同一尺寸`
    });
  }

  // 无源阻容感：交叉核对电路 value 与官方库 libraryValue
  if (isPassiveRef(comp.ref) && comp.libraryValue) {
    const declaredVal = extractLeadingPassiveValue(comp.value);
    const officialVal = extractLeadingPassiveValue(comp.libraryValue);
    if (declaredVal !== undefined && officialVal !== undefined && officialVal > 0) {
      const relDiff = Math.abs(declaredVal - officialVal) / Math.max(declaredVal, officialVal);
      if (relDiff > 0.01) {
        issues.push({
          code: "PRE024",
          severity: "error",
          fieldPath: `components.${comp.ref}.value`,
          ref: comp.ref,
          message: `${comp.ref}${comp.lcsc ? ` (${comp.lcsc})` : ""} 声明值 '${comp.value}' 与官方库标称值 '${comp.libraryValue}' 不一致`,
          fixHint: "禁止用显示别称掩盖不匹配的阻容感料号，请更换对应标称值的立创料号或修正电路值"
        });
      }
    }
  }

  // 电容额定耐压交叉核验
  if (/^C(?:\d|_)/i.test(comp.ref) && comp.voltageRating) {
    const ratedV = extractVoltageV(comp.voltageRating);
    const annotatedV = extractVoltageV(comp.value);
    if (ratedV !== undefined && annotatedV !== undefined) {
      if (ratedV + 1e-6 < annotatedV) {
        issues.push({
          code: "PRE024",
          severity: "error",
          fieldPath: `components.${comp.ref}.value`,
          ref: comp.ref,
          message: `${comp.ref}${comp.lcsc ? ` (${comp.lcsc})` : ""} 标注耐压 ${annotatedV} V 高于官方库额定耐压 ${ratedV} V`,
          fixHint: `请换用额定耐压 >= ${annotatedV} V 的电容料号，避免过压击穿`
        });
      } else if (ratedV > annotatedV + 1e-6) {
        issues.push({
          code: "PRE024",
          severity: "warning",
          fieldPath: `components.${comp.ref}.value`,
          ref: comp.ref,
          message: `${comp.ref} 图面标注 ${annotatedV} V，官方库额定耐压为 ${ratedV} V`,
          fixHint: "建议核对图面标注与实际选料耐压，保持 BOM 与图纸一致"
        });
      }
    }
  }

  return issues;
}

export function checkDesignPartIdentity(spec: DesignSpec): readonly ConnectivityIssue[] {
  const issues: ConnectivityIssue[] = [];
  const netByRefPin = new Map<string, string>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    for (const member of members) {
      netByRefPin.set(member, netName);
    }
  }
  const hasMechanicalEvidence = (ref: string): boolean => {
    if (!Array.isArray(spec.evidence)) return false;
    return spec.evidence.some(
      (ev) =>
        ev.ref === ref &&
        /(?:口面|mouth|outwardAngle|开口|板边|机械|datasheet|尺寸|插口)/i.test(
          `${ev.locator ?? ""} ${ev.finding ?? ""}`
        )
    );
  };

  for (const comp of spec.components) {
    issues.push(...checkPartIdentityComponent(comp));

    // 前移单器件封装内部异网焊盘物理重叠检查（schematicOnly 预检即可暴露，防止带缺陷封装进入 PCB 阶段才触发 D004 返工）
    if (comp.customPads && comp.customPads.length >= 2) {
      let reportedOverlap = false;
      for (let i = 0; i < comp.customPads.length && !reportedOverlap; i += 1) {
        const a = comp.customPads[i]!;
        const layerA = a.layerId ?? (a.holeDiameter && a.holeDiameter > 0 ? 11 : 1);
        const netA = netByRefPin.get(`${comp.ref}.${a.number}`) ?? "";
        const boxA = padBounds(pcbPoint(a.x, a.y), a.width, a.height, a.padAngleDeg ?? 0);
        for (let j = i + 1; j < comp.customPads.length; j += 1) {
          const b = comp.customPads[j]!;
          if (a.number === b.number) continue;
          const layerB = b.layerId ?? (b.holeDiameter && b.holeDiameter > 0 ? 11 : 1);
          if (!layersInteract(layerA, layerB)) continue;
          const netB = netByRefPin.get(`${comp.ref}.${b.number}`) ?? "";
          if (netA && netB && netA === netB) continue;
          if (!netA && !netB) continue;
          const boxB = padBounds(pcbPoint(b.x, b.y), b.width, b.height, b.padAngleDeg ?? 0);
          const gap = aabbGap(boxA, boxB);
          if (gap <= 0.5) {
            issues.push({
              code: "PRE024",
              severity: "error",
              fieldPath: `components.${comp.ref}.footprint`,
              ref: comp.ref,
              message: `${comp.ref}${comp.lcsc ? ` (${comp.lcsc})` : ""} 封装 '${comp.footprint}' 内部异网焊盘 ${a.number}(${netA || "空网"}) 与 ${b.number}(${netB || "空网"}) 间距 ${roundCoord(gap, 2)} mil（物理重叠），进入 PCB 必触发 D004 拦截`,
              fixHint: "请在原理图阶段立即通过 eda_lib_search / eda_lib_footprint 更换焊盘间距合规的封装/料号，切勿带缺陷封装进入 PCB 阶段"
            });
            reportedOverlap = true;
            break;
          }
        }
      }
    }

    // 侧插/卧贴板边连接器口面几何前置预警：避免在原理图盲选无口面数据的卧贴座，进 PCB 后被迫退回重做
    const text = [comp.device, comp.symbol, comp.value, comp.footprint].filter(Boolean).join(" ");
    const isConnRef = /^(?:J|CN|CON|P|USB|X)\d/i.test(comp.ref);
    if (
      isConnRef &&
      SIDE_ENTRY_CONN_RE.test(text) &&
      !VERTICAL_CONN_RE.test(text) &&
      comp.customPads &&
      comp.customPads.length > 0
    ) {
      const profile = connectorProfile({
        footprint: comp.footprint,
        customPads: comp.customPads,
        value: comp.value,
        device: comp.device,
        ncPins: comp.ncPins,
        lcsc: comp.lcsc
      });
      if (!profile && !hasMechanicalEvidence(comp.ref)) {
        issues.push({
          code: "PRE024",
          severity: "warning",
          fieldPath: `components.${comp.ref}`,
          ref: comp.ref,
          message: `侧插连接器 ${comp.ref}${comp.lcsc ? ` (${comp.lcsc})` : ""} 封装缺少可自动推断的口面朝向，且 evidence 未记录机械图口面偏移，进入 PCB 后将因缺少 edgeAccess 机械证据受阻`,
          fixHint: `请在原理图阶段补充 ${comp.ref} 机械图口面偏移/开口角到 evidence，或改选带完整机械特征的标准立贴/直插料号（如立贴 PH2.0）`
        });
      }
    }
  }
  return issues;
}
