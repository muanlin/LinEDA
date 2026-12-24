/**
 * LinEDA - 写盘前连通性预检与几何解析门禁 (connectivity-gate)
 *
 * 根治 AI-EDA 领域最高发的「静默断路」故障：
 * - `PRE001`：原理图导线端点悬空，未落在任何引脚、导线端点/T 节点、电源符号或网络端口上（给出最近目标与精确偏移）
 * - `PRE002`：声明网络引用的 `REF.PIN` 未在原理图放置或引脚号不存在
 * - `PRE003`：同一网络成员引脚未通过导线与电源/端口形成连通图（按 Union-Find 精确判定断路分量）
 * - `PRE004`：跨页网络在参与图页缺少显式端口/全局电源符号（嘉立创EDA 同名导线不会自动跨页）
 * - `PRE005`：声明为 `ncPins` 的引脚被导线或网络符号误连
 * - `PRE006`：PCB 器件位号不存在、焊盘/器件越出安全板框（D014）、同面器件重叠（D013）或异网焊盘间距不足（D004）
 * - `PRE007`：原理图不同声明网络因导线/端口碰撞而发生电气短路（写盘前拦截整板短接）
 * - `PRE008`：原理图同页器件间距过密（写盘前预警符号/位号/旗标重叠风险）
 * - `PRE010`：已解析引脚既无网表声明，也未标为有意悬空
 * - `PRE012`：ncPins 声明不匹配任何引脚编号（如误用引脚名），给出编号建议
 * - `PRE013`/`PRE014`/`PRE015`：极性/引脚语义启发式预警（LED A/K 接反、NPN C/E 接反、共享 NC 网模拟悬空）
 * - `PRE016`：连接器远离板边预警（插口可能朝板内，应靠板边且朝板外）
 * - `PRE022`：自动连线并试布的设计中，单脚网络没有可布线的第二个端点
 * - `PRE023`：按原理图引脚与声明网表预检显式设计意图
 */

import { boardCornerRadiusMil, boardEdgeGap, layersInteract } from "../shared/pcb-geometry.ts";
import { isGroundNet } from "../shared/net-semantics.ts";
import { UnionFind } from "../shared/union-find.ts";
import type {
  ConnectivityIssue,
  DesignPinSpec,
  DesignSpec,
  Eprj3PlanReport
} from "../contracts/eda.ts";
import {
  footprintPadToPcb,
  padBounds,
  mmToMil,
  normalizeAngleDeg,
  pcbPoint,
  roundCoord,
  sheetPoint,
  symbolBoxOnSheet,
  symbolPinToSheet
} from "../eprj3/units.ts";
import { resolveFootprintPads, resolveSymbolPins } from "./presets.ts";
import { computeLocalFootprintBox, connectorMouth, connectorMouthCorridor, reversedMouth, isConnectorComponent, recommendCompactBoardSizeMm } from "./auto-place.ts";
import { edgeDirectionConflict, edgeNormal, edgeSpacing, localHeading } from "./edge-access.ts";
import { checkDesignPolarity } from "./polarity-gate.ts";
import { checkDesignPartIdentity } from "./part-identity-gate.ts";
import { screenDesignElectrical } from "./electrical-screen.ts";
import { checkDeclaredIntent } from "../verify/intent-netlist.ts";
import { checkDesignBatteryCharging, TP4056X_DATASHEET } from "./battery-charging.ts";
import { getLastAutoWireUnresolvedPins } from "./auto-wire.ts";

const SNAP_EPSILON = 0.5; // 原理图 0.5 unit = 5 mil 吸附容差

function pointKey(sheet: string, x: number, y: number): string {
  return `${sheet}|${roundCoord(x, 2)}|${roundCoord(y, 2)}`;
}

function isPointOnOrthogonalSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): boolean {
  const minX = Math.min(x1, x2) - SNAP_EPSILON;
  const maxX = Math.max(x1, x2) + SNAP_EPSILON;
  const minY = Math.min(y1, y2) - SNAP_EPSILON;
  const maxY = Math.max(y1, y2) + SNAP_EPSILON;
  if (px < minX || px > maxX || py < minY || py > maxY) {
    return false;
  }
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    return Math.hypot(px - x1, py - y1) <= SNAP_EPSILON;
  }
  const cross = Math.abs((px - x1) * dy - (py - y1) * dx) / len;
  return cross <= SNAP_EPSILON;
}

interface ResolvedPinEntry {
  readonly ref: string;
  readonly pin: string;
  readonly sheet: string;
  readonly x: number;
  readonly y: number;
  readonly isNc: boolean;
}

/** 同名旗标不能代替第二个焊盘。整板角色需在电路冻结前完成此检查。 */
export function singlePinNetIssues(spec: DesignSpec): ConnectivityIssue[] {
  const errors: ConnectivityIssue[] = [];
  for (const [net, members] of Object.entries(spec.nets)) {
    if (new Set(members).size !== 1) continue;
    const member = members[0]!;
    const [ref, pin] = member.split(".");
    errors.push({
      code: "PRE022", severity: "error", fieldPath: "nets", net, ref, pin,
      message: `网络 '${net}' 只有 ${member}，自动生成的端口无法形成 PCB 连接`,
      fixHint: "按电路功能核对另一端。用 patch.nets 同步修订相关网络的完整引脚列表，增删网络请提交完整设计。已有 PCB 时同步 trackRules。仅资料确认可悬空时才用 ncPins。"
    });
  }
  return errors;
}

function boardExtents(spec: DesignSpec) {
  const boardMinX = roundCoord(spec.board.originXMil ?? 0);
  const boardMinY = roundCoord(spec.board.originYMil ?? 0);
  const boardMaxX = roundCoord(boardMinX + mmToMil(spec.board.widthMm));
  const boardMaxY = roundCoord(boardMinY + mmToMil(spec.board.heightMm));
  return { boardMinX, boardMinY, boardMaxX, boardMaxY };
}

/** 锁定的插口方向和口面坐标与其他器件无关，可在自动排布前单独核对。 */
export function checkEdgeAccess(spec: DesignSpec, beforePlacement = false): ConnectivityIssue[] {
  const accesses = spec.pcb?.edgeAccess;
  if (!accesses?.length) return [];
  const { boardMinX, boardMinY, boardMaxX, boardMaxY } = boardExtents(spec);
  const placements = new Map(spec.pcb?.place.map((item) => [item.ref, item]));
  const compByRef = new Map(spec.components.map((c) => [c.ref, c]));
  const errors: ConnectivityIssue[] = [];
  for (const access of accesses) {
    const place = placements.get(access.ref);
    const expectedHeading = edgeNormal[access.edge];
    const automatic = !place && !!spec.pcb?.autoPlace;
    if (!automatic && !place?.locked) {
      errors.push({ code: "PRE009", severity: "error", ref: access.ref, fieldPath: "pcb.edgeAccess",
        message: `${access.ref} 插口板边约束要求锁定落点：${place ? "pcb.place 缺少 locked: true" : "未在 pcb.place 中提供落点"}`,
        fixHint: `在 pcb.place 中提供 { ref: '${access.ref}', xMil, yMil, angle, locked: true }，插口面朝 ${access.edge} 板边（板坐标系期望出线角 ${expectedHeading}°）` });
      continue;
    }
    const origin = pcbPoint(place?.xMil ?? 0, place?.yMil ?? 0);
    const layerId = place?.layer === "bottom" ? 2 : 1;
    const turn = place ? place.angle ?? 0 : normalizeAngleDeg(expectedHeading - access.outwardAngle);
    const mouth = footprintPadToPcb(origin, pcbPoint(access.mouthXMil, access.mouthYMil), turn, layerId);
    const angle = access.outwardAngle * Math.PI / 180;
    const axis = footprintPadToPcb(origin, pcbPoint(access.mouthXMil + Math.cos(angle) * 100, access.mouthYMil + Math.sin(angle) * 100), turn, layerId);
    const heading = normalizeAngleDeg(Math.atan2(axis.y - mouth.y, axis.x - mouth.x) * 180 / Math.PI);
    const error = Math.abs(((heading - expectedHeading + 540) % 360) - 180);
    const inset = { left: mouth.x - boardMinX, right: boardMaxX - mouth.x, bottom: mouth.y - boardMinY, top: boardMaxY - mouth.y }[access.edge];
    const spanOk = access.edge === "left" || access.edge === "right" ? mouth.y >= boardMinY && mouth.y <= boardMaxY :
      mouth.x >= boardMinX && mouth.x <= boardMaxX;
    const failures: string[] = [];
    const part = compByRef.get(access.ref);
    // 口面可沿插拔轴伸出封装绘图范围。横向必须对准封装，轴向相差超过整个封装深度时检查坐标系。
    if (part?.footprintBBox) {
      const box = computeLocalFootprintBox(part, resolveFootprintPads(part.footprint, part.customPads), 0, 1, false);
      const dx = Math.max(0, box.minX - access.mouthXMil, access.mouthXMil - box.maxX);
      const dy = Math.max(0, box.minY - access.mouthYMil, access.mouthYMil - box.maxY);
      if (dx > box.width || dy > box.height || (Math.abs(Math.sin(angle)) > 0.999999 && dx > 0.5) ||
          (Math.abs(Math.cos(angle)) > 0.999999 && dy > 0.5)) {
        failures.push(`mouthXMil/mouthYMil 须相对未旋转的封装原点填写，本地外框 X[${box.minX},${box.maxX}] Y[${box.minY},${box.maxY}] mil。` +
          (place ? `当前值换算到板上为 (${roundCoord(mouth.x, 1)}, ${roundCoord(mouth.y, 1)})，` : "") + "请检查是否误填板坐标");
      }
    }
    const conflict = part && edgeDirectionConflict(part, access, layerId === 2);
    if (conflict) failures.push(conflict);
    if (automatic && part && !conflict) {
      const pads = resolveFootprintPads(part.footprint, part.customPads);
      const body = computeLocalFootprintBox(part, pads, turn, 1, false);
      const copper = computeLocalFootprintBox({ ...part, footprintBBox: undefined }, pads, turn, 1, false);
      const extent = (b: typeof body) => ({ left: -b.minX, right: b.maxX, bottom: -b.minY, top: b.maxY })[access.edge];
      const spacing = edgeSpacing(access, extent(body), extent(copper));
      if (spacing.min > spacing.max + 0.001) {
        failures.push(`保留 12 mil 铜边距和封装外框时，口面最小内缩 ${roundCoord(access.maxInsetMil + spacing.min - spacing.max, 2)} mil，超过 maxInsetMil=${access.maxInsetMil}。请核实机械基准或更换封装`);
      } else if (!beforePlacement) failures.push("自动布局未找到满足板边、间距和固定件约束的落点，核对板框及其他器件占用");
    }
    if (part && /TYPE[ _-]?C|USB[_ -]?C/i.test([part.device, part.symbol, part.value, part.footprint].join(" "))) {
      const pins = resolveFootprintPads(part.footprint, part.customPads).filter((p) => /^[AB]\d/i.test(p.number));
      if (pins.length >= 6) {
        const xs = pins.map((p) => p.x);
        const ys = pins.map((p) => p.y);
        const dx = Math.max(...xs) - Math.min(...xs);
        const dy = Math.max(...ys) - Math.min(...ys);
        if (dy < 1 && dx > 50 && Math.abs(Math.cos(angle)) > 0.99) {
          failures.push("本地 A/B 触点呈水平单排，声明插拔轴与触点排平行。按机械图核对本地 90°/270°、插口面 Y 和器件旋转");
        } else if (dx < 1 && dy > 50 && Math.abs(Math.sin(angle)) > 0.99) {
          failures.push("本地 A/B 触点呈垂直单排，声明插拔轴与触点排平行。按机械图核对本地 0°/180°、插口面 X 和器件旋转");
        }
      }
    }
    if (error > 0.1) {
      failures.push(`出线朝向实测 ${roundCoord(heading, 1)}°，${access.edge} 板边期望 ${expectedHeading}°（outwardAngle 为封装局部角：0=+X、逆时针为正，随器件 angle=${turn}° 旋转；保持真实局部角，调整器件旋转）`);
    }
    if (place && inset > access.maxInsetMil + 0.0001) {
      failures.push(`插口中心板坐标 (${roundCoord(mouth.x, 1)}, ${roundCoord(mouth.y, 1)}) 距 ${access.edge} 板边 ${roundCoord(inset, 1)} mil，超出 maxInsetMil=${access.maxInsetMil}`);
    }
    if (place && !spanOk) {
      failures.push(`插口中心板坐标 (${roundCoord(mouth.x, 1)}, ${roundCoord(mouth.y, 1)}) 超出 ${access.edge} 板边的横向范围`);
    }
    if (failures.length === 0) continue;
    errors.push({ code: "PRE009", severity: "error", ref: access.ref, fieldPath: "pcb.edgeAccess",
      message: `${access.ref} 插口板边约束未满足：${failures.join("；")}`,
      fixHint: "先按机械图确定口面中心和本地插拔方向，不能把焊脚外沿当作口面。再调整器件 angle 和落点，保持焊盘在板内；用户锁定位置冲突须先确认" });
  }
  return errors;
}

/** 解析 DesignSpec 全部原理图引脚与 PCB 焊盘绝对坐标，并执行写盘前连通性预检。 */
export function runPrewriteConnectivityGate(spec: DesignSpec, requirePinDeclarations = false): Eprj3PlanReport {
  const defaultSheet = spec.sheets?.[0] ?? "P1";
  const compByRef = new Map(spec.components.map((c) => [c.ref, c]));
  const errors: ConnectivityIssue[] = [];
  const warnings: ConnectivityIssue[] = [];
  const charging = checkDesignBatteryCharging(spec);
  for (const { supported, ...failure } of charging.issues) {
    if (!supported) {
      warnings.push({ code: "PRE011", severity: "warning", fieldPath: "batteryCharging", ...failure,
        fixHint: "按实际器件原厂手册与电芯规格独立校核，勿将预检通过视为充电参数已验证。" });
      continue;
    }
    errors.push({ code: "PRE011", severity: "error", fieldPath: "batteryCharging", ...failure,
      fixHint: `按电芯硬性规格核对原厂订货表，冲突时更换器件并修正已冻结决策，不得提高电芯限值。补齐 batteryCharging 的 chargerRef、cellMaxChargeVoltage、cellMaxChargeCurrentMa、usbInputLimitMa 并核对 PROG：${TP4056X_DATASHEET}` });
  }
  const placement = spec.pcb?.autoPlace;
  if (typeof placement === "object" && placement.trialRoute) {
    if (spec.sch.autoWire) errors.push(...singlePinNetIssues(spec));
    const unknown = placement.trackRules?.flatMap((rule) => rule.nets.filter((net) => !Object.hasOwn(spec.nets, net))) ?? [];
    if (!placement.trackRules?.length || !placement.routeClearanceMil || unknown.length) {
      errors.push({
        code: "PRE017", severity: "error", fieldPath: "pcb.autoPlace",
        message: unknown.length ? `试布规则含未知网络：${unknown.join("、")}` : "试布缺少正式布线规则，器件外框间距不能替代走线间距",
        fixHint: `补齐 pcb.autoPlace.routeClearanceMil 与 trackRules [{name,nets,minMil,defaultMil}]，网络取自 ${Object.keys(spec.nets).join("、")}。正式布线直接复用。`
      });
    }
  }
  // 1. 解析全部原理图引脚绝对坐标
  const resolvedPinsRecord: Record<
    string,
    Record<string, { readonly sheet: string; readonly x: number; readonly y: number }>
  > = {};
  const allPins: ResolvedPinEntry[] = [];
  const pinByKey = new Map<string, ResolvedPinEntry>();
  const declaredPins = new Set(Object.values(spec.nets).flat());
  const pinsByRef = new Map<string, readonly DesignPinSpec[]>();

  for (const place of spec.sch.place) {
    const comp = compByRef.get(place.ref);
    if (!comp) {
      errors.push({
        code: "PRE002",
        severity: "error",
        sheet: place.sheet ?? defaultSheet,
        ref: place.ref,
        message: `原理图放置引用了未在 components 中定义的位号 '${place.ref}'`,
        fixHint: `请在 design.components 中补充 '${place.ref}' 定义或移除多余的 sch.place 条目`
      });
      continue;
    }
    const sheet = place.sheet ?? defaultSheet;
    const ncSet = new Set(comp.ncPins ?? []);
    const symPins = resolveSymbolPins(comp.symbol, comp.customPins);
    pinsByRef.set(comp.ref, symPins);
    // PRE012: ncPins 条目必须匹配真实引脚编号；按引脚名声明（如 "STDBY"）会被静默忽略，
    // 这里显式报错并给出编号建议，避免模型盲试格式
    const pinNumbers = new Set(symPins.map((p) => p.number));
    for (const nc of ncSet) {
      if (pinNumbers.has(nc)) continue;
      const byName = symPins.find((p) => p.name.trim().toUpperCase() === nc.trim().toUpperCase());
      const pinTable = symPins.map((p) => `${p.number}(${p.name})`).join(" ");
      errors.push({
        code: "PRE012",
        severity: "error",
        sheet,
        ref: comp.ref,
        fieldPath: "ncPins",
        message: `ncPins 声明 '${comp.ref}.${nc}' 不匹配任何引脚编号${byName ? `；若指引脚 '${byName.name}' 请改用编号 '${byName.number}'` : ""}`,
        fixHint: `ncPins 必须使用引脚编号字符串（如 components[].ncPins: ["6"]，或顶层 ncPins: {"${comp.ref}":["6"]}）。该器件引脚表：${pinTable}`
      });
    }
    const origin = sheetPoint(place.x, place.y);
    const rot = place.rotation ?? 0;
    const mirror = place.isMirror === true;

    const refMap: Record<string, { readonly sheet: string; readonly x: number; readonly y: number }> =
      resolvedPinsRecord[comp.ref] ?? {};
    for (const p of symPins) {
      const abs = symbolPinToSheet(origin, sheetPoint(p.x, p.y), rot, mirror);
      refMap[p.number] = { sheet, x: abs.x, y: abs.y };
      const entry: ResolvedPinEntry = {
        ref: comp.ref,
        pin: p.number,
        sheet,
        x: abs.x,
        y: abs.y,
        isNc: ncSet.has(p.number)
      };
      allPins.push(entry);
      const endpoint = `${comp.ref}.${p.number}`;
      // 只对充电 IC 强制校验，继电器或开关的 NC 可能表示常闭触点。
      if (spec.batteryCharging?.chargerRef === comp.ref && declaredPins.has(endpoint) &&
          /^(?:N\.?C\.?|DNC|NO[ _-]?CONNECT)$/i.test(p.name.trim())) {
        errors.push({
          code: "PRE011", severity: "error", sheet, ref: comp.ref, pin: p.number, fieldPath: "nets",
          message: `充电器 ${endpoint} 的库引脚名为 ${p.name}，却被接入网络`,
          fixHint: `核对完整订货型号与原厂引脚表。不要把 NC 当成 TEMP 接地。确认悬空后从网络移除并加入 ncPins，库与手册不一致时更换已核实的器件。`
        });
      }
      if (requirePinDeclarations && !pinByKey.has(endpoint) && !entry.isNc && !declaredPins.has(endpoint)) {
        const isTwoPinPassive = /^[RCL](?:\d|_)/i.test(comp.ref) && symPins.length === 2;
        errors.push({
          code: "PRE010", severity: "error", sheet, ref: comp.ref, pin: p.number,
          message: `引脚 '${endpoint}'（${p.name}）未出现在设计网表中，也未声明为 NC`,
          fixHint: isTwoPinPassive
            ? `补充两端无源器件 '${comp.ref}' 引脚 '${endpoint}' 的目标网络（两端阻容/电感不得单脚标 NC 悬空；若电路不需要该器件请用 patch.removeComponents: ["${comp.ref}"] 移除）`
            : `补充该引脚的目标网络，或核对器件资料后将有意悬空的脚按引脚编号加入该器件 ncPins（如 components[].ncPins: ["${p.number}"]，也支持顶层 ncPins: {"${comp.ref}":["${p.number}"]}；若电路不需要 '${comp.ref}' 请用 patch.removeComponents: ["${comp.ref}"] 移除）`
        });
      }
      pinByKey.set(endpoint, entry);
    }
    resolvedPinsRecord[comp.ref] = refMap;
  }

  // 1b. PRE008: 原理图同页器件拥挤预警（在客户端实例化前提前提醒，避免类似 LED 与去耦电容垂直堆叠碰撞）
  interface SchCompFootprint {
    readonly body?: ReturnType<typeof symbolBoxOnSheet> | undefined;
    readonly ref: string;
    readonly sheet: string;
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
    readonly x: number;
    readonly y: number;
  }
  const schBoxes: SchCompFootprint[] = [];
  for (const place of spec.sch.place) {
    const refPins = resolvedPinsRecord[place.ref];
    if (!refPins) continue;
    const sheet = place.sheet ?? defaultSheet;
    let minX = place.x;
    let maxX = place.x;
    let minY = place.y;
    let maxY = place.y;
    for (const pt of Object.values(refPins)) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
    const local = compByRef.get(place.ref)?.symbolBBox;
    const body = local && symbolBoxOnSheet(local, place);
    if (body) {
      minX = Math.min(minX, body.minX);
      minY = Math.min(minY, body.minY);
      maxX = Math.max(maxX, body.maxX);
      maxY = Math.max(maxY, body.maxY);
    }
    const padX = 10;
    const padY = 14;
    schBoxes.push({
      body,
      ref: place.ref,
      sheet,
      minX: roundCoord(minX - padX, 2),
      minY: roundCoord(minY - padY, 2),
      maxX: roundCoord(maxX + padX, 2),
      maxY: roundCoord(maxY + padY, 2),
      x: place.x,
      y: place.y
    });
  }
  for (let i = 0; i < schBoxes.length; i += 1) {
    const a = schBoxes[i]!;
    for (let j = i + 1; j < schBoxes.length; j += 1) {
      const b = schBoxes[j]!;
      if (a.sheet !== b.sheet) continue;
      const ox = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
      const oy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
      if (ox > 2 && oy > 2) {
        const hasAutoGroups = (spec.sch.autoPlaceGroups?.length ?? 0) > 0;
        const overlap = a.body && b.body &&
          Math.min(a.body.maxX, b.body.maxX) - Math.max(a.body.minX, b.body.minX) > 2 &&
          Math.min(a.body.maxY, b.body.maxY) - Math.max(a.body.minY, b.body.minY) > 2;
        (overlap ? errors : warnings).push({
          code: "PRE008",
          severity: overlap ? "error" : "warning",
          sheet: a.sheet,
          ref: b.ref,
          coord: { x: b.x, y: b.y, unit: "sheet_10mil" },
          message: overlap ? `原理图器件 '${a.ref}' 与 '${b.ref}' 的符号外框重叠`
            : `原理图器件 '${a.ref}' 与 '${b.ref}' 排布过密（留白重叠 ${roundCoord(ox, 1)}×${roundCoord(oy, 1)} 单位），易导致符号/标称值/网络旗标重叠`,
          fixHint: hasAutoGroups
            ? `请优先在 sch.autoPlaceGroups 中拆分过大分组或调整同组器件顺序以留足空间（避免仅在 sch.place 中手动固定单颗器件，否则会导致该分组失去自动分区方框）`
            : `建议将 '${b.ref}' 沿 X 平移 >= ${roundCoord(ox + 20, 0)} 或沿 Y 平移 >= ${roundCoord(oy + 20, 0)}（10 mil 单位）留足引脚与标注空间`
        });
      }
    }
  }

  // 1c. PRE008 扩展：检查原理图器件主体是否跨出所属分区方框边界（构建前拦截穿框排版）
  if ((spec.sch.groups?.length ?? 0) > 0) {
    for (const c of schBoxes) {
      for (const g of spec.sch.groups ?? []) {
        if ((g.sheet ?? defaultSheet) !== c.sheet) continue;
        const gMaxX = g.x + g.width;
        const gMaxY = g.y + g.height;
        const centerInside = c.x >= g.x && c.x <= gMaxX && c.y >= g.y && c.y <= gMaxY;
        if (!centerInside) continue;
        const overflowLeft = Math.max(0, g.x - (c.minX + 10));
        const overflowRight = Math.max(0, (c.maxX - 10) - gMaxX);
        const overflowBottom = Math.max(0, g.y - (c.minY + 10));
        const overflowTop = Math.max(0, (c.maxY - 10) - gMaxY);
        if (overflowLeft > 5 || overflowRight > 5 || overflowBottom > 5 || overflowTop > 5) {
          warnings.push({
            code: "PRE008",
            severity: "warning",
            sheet: c.sheet,
            ref: c.ref,
            coord: { x: c.x, y: c.y, unit: "sheet_10mil" },
            message: `原理图器件 '${c.ref}' 逼近或穿出分区框 '${g.title}' 边界，易导致标称值或电源/GND 旗标越框`,
            fixHint: `建议在 sch.autoPlaceGroups 中拆分过大分组或留出更多分页空间，避免强行压缩单页`
          });
        }
        break;
      }
    }
  }

  // 2. 解析全部 PCB 焊盘绝对坐标并执行 PCB 物理布局预检（PRE006：越框/重叠/异网焊盘间距）
  const resolvedPadsRecord: Record<
    string,
    Record<string, { readonly xMil: number; readonly yMil: number; readonly layerId: number }>
  > = {};
  const { boardMinX, boardMinY, boardMaxX, boardMaxY } = boardExtents(spec);
  const BOARD_EDGE_MARGIN_MIL = 12;
  const cornerRadius = boardCornerRadiusMil(spec);
  const boardEdge = { minX: boardMinX, minY: boardMinY, maxX: boardMaxX, maxY: boardMaxY };
  const MIN_PAD_CLEARANCE_MIL = 6;

  // 反查每个 REF.PIN 的声明网络名，供 PCB 异网焊盘间距预检使用
  const netByRefPin = new Map<string, string>();
  for (const [netName, members] of Object.entries(spec.nets)) {
    for (const member of members) {
      if (!netByRefPin.has(member)) {
        netByRefPin.set(member, netName);
      }
    }
  }
  // 仅检查两端功能不同的常规阻容/电感；不能把屏蔽脚、并联引脚或连接器误判为短接或非法 NC。
  for (const [ref, pins] of pinsByRef) {
    if (!/^[RCL](?:\d|_)/i.test(ref) || pins.length !== 2 || pins[0]!.number === pins[1]!.number) continue;
    const comp = compByRef.get(ref);
    const ncPins = comp?.ncPins ?? [];
    for (const pin of pins) {
      if (ncPins.includes(pin.number)) {
        errors.push({
          code: "PRE019", severity: "error", ref, pin: pin.number, fieldPath: "ncPins",
          message: `两端无源器件 '${ref}' 的引脚 '${ref}.${pin.number}' 被声明为 NC 悬空`,
          fixHint: `两端阻容/电感不应单脚悬空：请从 '${ref}.ncPins' 移除 '${pin.number}' 并补全其目标网络；若电路不需要 '${ref}' 请用 patch.removeComponents: ["${ref}"] 移除。`
        });
      }
    }
    if (!/^[RC](?:\d|_)/i.test(ref)) continue;
    const [a, b] = pins.map((pin) => `${ref}.${pin.number}`);
    const net = netByRefPin.get(a!);
    if (net && net === netByRefPin.get(b!)) {
      errors.push({ code: "PRE019", severity: "error", ref, net, fieldPath: "nets",
        message: `${a} 与 ${b} 均接到 '${net}'，该两端器件被同一网络旁路`,
        fixHint: "按原理图功能核对两端的目标网络，用 patch.nets 同时更正相关网络的完整引脚列表，勿凭空添加网络。" });
    }
  }

  // 同一通道的触发、阈值输入共用定时电容时，若全部外接支路只通地（含漏接充电电阻），节点无法自行充电。
  for (const [ref, pins] of pinsByRef) {
    for (const pin of pins) {
      const trigger = /^(\d*)[\/_\s-]*TRIG(?:GER)?$/i.exec(pin.name.trim());
      if (!trigger) continue;
      const threshold = pins.find((p) =>
        /^(\d*)[\/_\s-]*THR(?:ES(?:H(?:OLD)?)?)?$/i.exec(p.name.trim())?.[1] === trigger[1]);
      const net = netByRefPin.get(`${ref}.${pin.number}`);
      if (!threshold || !net || netByRefPin.get(`${ref}.${threshold.number}`) !== net) continue;
      const branches = spec.nets[net]!.filter((id) =>
        id !== `${ref}.${pin.number}` && id !== `${ref}.${threshold.number}`);
      if (!branches.some((id) => /^C(?:\d|_)/i.test(id))) continue;
      if (!branches.every((id) => {
        const [part, number] = id.split(".");
        if (!part || !/^[RC](?:\d|_)/i.test(part)) return false;
        const ends = pinsByRef.get(part);
        const other = ends?.length === 2 && ends.some((p) => p.number === number)
          ? ends.find((p) => p.number !== number) : undefined;
        return other && isGroundNet(netByRefPin.get(`${part}.${other.number}`) ?? "");
      })) continue;
      errors.push({ code: "PRE021", severity: "error", ref, net, fieldPath: "nets",
        message: `${ref} 的 ${pin.name} 与 ${threshold.name} 共用 '${net}'，外接阻容仅通地，未找到充电路径`,
        fixHint: "核对同通道放电端、定时电阻与电源的连接，按实际拓扑用 patch.nets 同步修正各网络完整引脚列表，勿直接短接电源。" });
    }
    // 双 555 同通道 OUT 经单个电阻回接到自身 CONT（如 1 OUT -> R_env -> 1 CONT）属于调制通道接反
    for (const pin of pins) {
      const outMatch = /^(\d+)[\/_\s-]*OUT(?:PUT)?$/i.exec(pin.name.trim());
      if (!outMatch) continue;
      const ch = outMatch[1]!;
      const ownCont = pins.find((p) => {
        const m = /^(\d+)[\/_\s-]*CONT(?:ROL)?$/i.exec(p.name.trim());
        return m?.[1] === ch;
      });
      if (!ownCont) continue;
      const outNet = netByRefPin.get(`${ref}.${pin.number}`);
      const contNet = netByRefPin.get(`${ref}.${ownCont.number}`);
      if (!outNet || !contNet || outNet === contNet) continue;
      const bridgedByR = (spec.nets[outNet] ?? []).some((id) => {
        const [part, num] = id.split(".");
        if (!part || !/^R(?:\d|_)/i.test(part)) return false;
        const ends = pinsByRef.get(part);
        const other = ends?.length === 2 ? ends.find((p) => p.number !== num) : undefined;
        return other !== undefined && netByRefPin.get(`${part}.${other.number}`) === contNet;
      });
      if (bridgedByR) {
        errors.push({
          code: "PRE021", severity: "error", ref, net: contNet, fieldPath: "nets",
          message: `${ref} 通道 ${ch} 的输出 '${pin.name}' 经电阻连回同通道控制端 '${ownCont.name}'（'${contNet}'），疑似与另一通道 CONT 接反`,
          fixHint: `双 555 呼吸灯应将慢速通道输出生成的包络 '${contNet}' 接到另一通道（快速 PWM 通道）的 CONT，本通道 '${ownCont.name}' 仅接 100nF 滤波电容到 GND。`
        });
      }
    }
  }

  interface PcbPadBox {
    readonly ref: string;
    readonly pin: string;
    readonly net?: string | undefined;
    readonly layerId: number;
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
    readonly cx: number;
    readonly cy: number;
  }
  interface PcbCompBox {
    readonly ref: string;
    readonly layerId: number;
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
    readonly xMil: number;
    readonly yMil: number;
  }
  const allPcbPadBoxes: PcbPadBox[] = [];
  const allPcbCompBoxes: PcbCompBox[] = [];

  for (const pPlace of spec.pcb?.place ?? []) {
    const comp = compByRef.get(pPlace.ref);
    if (!comp) {
      errors.push({
        code: "PRE006",
        severity: "error",
        ref: pPlace.ref,
        coord: { x: pPlace.xMil, y: pPlace.yMil, unit: "pcb_mil" },
        message: `PCB 放置引用了未定义的位号 '${pPlace.ref}'`,
        fixHint: `请在 design.components 中声明 '${pPlace.ref}' 或修正 pcb.place`
      });
      continue;
    }
    const layerId = pPlace.layer === "bottom" ? 2 : 1;
    const angle = pPlace.angle ?? 0;
    const origin = pcbPoint(pPlace.xMil, pPlace.yMil);
    const fpPads = resolveFootprintPads(comp.footprint, comp.customPads);
    if (comp.footprintBBox) {
      // 用真实封装外框核对板边，不包含布局器额外预留的装配空间。
      const box = computeLocalFootprintBox(comp, fpPads, angle, layerId, false);
      const left = boardMinX - box.minX;
      const right = boardMaxX - box.maxX;
      const bottom = boardMinY - box.minY;
      const top = boardMaxY - box.maxY;
      const dx = Math.max(left, Math.min(right, origin.x)) - origin.x;
      const dy = Math.max(bottom, Math.min(top, origin.y)) - origin.y;
      if (left > right || bottom > top || Math.max(Math.abs(dx), Math.abs(dy)) > 0.5) {
        errors.push({
          code: "PRE006", severity: "error", ref: comp.ref, fieldPath: "pcb.place",
          coord: { x: origin.x, y: origin.y, unit: "pcb_mil" },
          message: `器件 '${comp.ref}' 封装外框越出板框（D014），当前落点 (${origin.x}, ${origin.y}) mil`,
          fixHint: left > right || bottom > top ? "当前方向的封装超过板框尺寸，请核实机械图和方向。"
            : `核对机械图及插口允许伸出量。使外框入板的最小平移约 dx=${roundCoord(dx, 3)}, dy=${roundCoord(dy, 3)} mil；仍需复核 edgeAccess、焊盘间距与固定位置，不得擅自移动用户锁定的器件。`
        });
      }
    }
    const padMap: Record<string, { readonly xMil: number; readonly yMil: number; readonly layerId: number }> = {};
    let compMinX = Number.POSITIVE_INFINITY;
    let compMinY = Number.POSITIVE_INFINITY;
    let compMaxX = Number.NEGATIVE_INFINITY;
    let compMaxY = Number.NEGATIVE_INFINITY;

    for (const pad of fpPads) {
      const abs = footprintPadToPcb(origin, pcbPoint(pad.x, pad.y), angle, layerId);
      const padLayer = pad.layerId === 11 ? 11 : pad.holeDiameter || pad.layerId === 12 ? 12 : layerId;
      padMap[pad.number] = { xMil: abs.x, yMil: abs.y, layerId: padLayer };

      const box = padBounds(abs, pad.width, pad.height, angle + (pad.padAngleDeg ?? 0));
      const pMinX = roundCoord(box.minX, 2);
      const pMaxX = roundCoord(box.maxX, 2);
      const pMinY = roundCoord(box.minY, 2);
      const pMaxY = roundCoord(box.maxY, 2);

      if (pMinX < compMinX) compMinX = pMinX;
      if (pMaxX > compMaxX) compMaxX = pMaxX;
      if (pMinY < compMinY) compMinY = pMinY;
      if (pMaxY > compMaxY) compMaxY = pMaxY;

      allPcbPadBoxes.push({
        ref: comp.ref,
        pin: pad.number,
        net: netByRefPin.get(`${comp.ref}.${pad.number}`),
        layerId: padLayer,
        minX: pMinX,
        minY: pMinY,
        maxX: pMaxX,
        maxY: pMaxY,
        cx: abs.x,
        cy: abs.y
      });

      const minEdge = boardEdgeGap(box, boardEdge, cornerRadius);
      if (minEdge < BOARD_EDGE_MARGIN_MIL) {
        const outsideBoard = minEdge < 0;
        const edgeAccess = spec.pcb?.edgeAccess?.find((entry) => entry.ref === comp.ref);
        const blocking = !!edgeAccess;
        (blocking ? errors : warnings).push({
          code: "PRE006",
          severity: blocking ? "error" : "warning",
          ref: comp.ref,
          pin: pad.number,
          coord: { x: abs.x, y: abs.y, unit: "pcb_mil" },
          message: outsideBoard
            ? `PCB 焊盘 ${comp.ref}.${pad.number} 外沿 [${pMinX}..${pMaxX}, ${pMinY}..${pMaxY}] 越出板框 [${boardMinX}..${boardMaxX}, ${boardMinY}..${boardMaxY}] mil（D014）`
            : `PCB 焊盘 ${comp.ref}.${pad.number} (${abs.x}, ${abs.y}) 距板边不足 ${BOARD_EDGE_MARGIN_MIL} mil 安全距（D014）`,
          fixHint: `当前铜边距 ${roundCoord(minEdge, 2)} mil，向板内移动至少 ${Math.ceil(BOARD_EDGE_MARGIN_MIL - minEdge)} mil。` +
            (edgeAccess ? "核对真实插口面与出线方向；若与 maxInsetMil 冲突，应核对封装或换型，不得虚改机械基准。" : "")
        });
      }
    }
    if (Number.isFinite(compMinX)) {
      allPcbCompBoxes.push({
        ref: comp.ref,
        layerId,
        minX: compMinX,
        minY: compMinY,
        maxX: compMaxX,
        maxY: compMaxY,
        xMil: origin.x,
        yMil: origin.y
      });
    }
    resolvedPadsRecord[comp.ref] = padMap;
  }

  // PCB 同面器件包围盒重叠预检（对应 D013）
  for (let i = 0; i < allPcbCompBoxes.length; i += 1) {
    const a = allPcbCompBoxes[i]!;
    for (let j = i + 1; j < allPcbCompBoxes.length; j += 1) {
      const b = allPcbCompBoxes[j]!;
      if (a.layerId !== b.layerId) continue;
      const overlapX = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
      const overlapY = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
      if (overlapX > 0.5 && overlapY > 0.5) {
        warnings.push({
          code: "PRE006",
          severity: "warning",
          ref: b.ref,
          coord: { x: b.xMil, y: b.yMil, unit: "pcb_mil" },
          message: `PCB 同面器件 '${a.ref}' 与 '${b.ref}' 包围盒重叠（${roundCoord(overlapX, 1)} × ${roundCoord(overlapY, 1)} mil，将触发 D013）`,
          fixHint: `请拉开 '${a.ref}' 与 '${b.ref}' 之间的间距（至少留 >= 15 mil 器件间安全距，或开启 pcb.autoPlace: true）`
        });
      }
    }
  }

  // PCB 跨器件异网焊盘最小间距预检（对应 D004）
  let padClearanceWarnCount = 0;
  for (let i = 0; i < allPcbPadBoxes.length && padClearanceWarnCount < 20; i += 1) {
    const a = allPcbPadBoxes[i]!;
    for (let j = i + 1; j < allPcbPadBoxes.length && padClearanceWarnCount < 20; j += 1) {
      const b = allPcbPadBoxes[j]!;
      if (a.ref === b.ref) continue;
      if (!layersInteract(a.layerId, b.layerId)) continue;
      if (a.net && b.net && a.net === b.net) continue;
      const gapX = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
      const gapY = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
      const gap = Math.hypot(gapX, gapY);
      if (gap < MIN_PAD_CLEARANCE_MIL) {
        padClearanceWarnCount += 1;
        warnings.push({
          code: "PRE006",
          severity: "warning",
          ref: b.ref,
          pin: b.pin,
          coord: { x: b.cx, y: b.cy, unit: "pcb_mil" },
          message: `PCB 异网焊盘间距不足：${a.ref}.${a.pin}(${a.net ?? "?"}) 与 ${b.ref}.${b.pin}(${b.net ?? "?"}) 实测仅 ${roundCoord(gap, 2)} mil < ${MIN_PAD_CLEARANCE_MIL} mil（将触发 D004）`,
          fixHint: `请增大 '${a.ref}' 与 '${b.ref}' 间距使异网焊盘边缘间距 >= ${MIN_PAD_CLEARANCE_MIL} mil`
        });
      }
    }
  }

  // PRE016: 连接器应靠板边放置、插口朝板外且插拔通道无遮挡；侧插口远离板边或被前方器件阻挡直接阻断
  const CONNECTOR_EDGE_MAX_MIL = 150;
  const boardBBox = boardEdge;
  const bodyBoxByRef = new Map<string, { readonly layerId: number; readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number; readonly hasThroughHole: boolean }>();
  for (const pPlace of spec.pcb?.place ?? []) {
    const comp = compByRef.get(pPlace.ref);
    if (!comp) continue;
    const layerId = pPlace.layer === "bottom" ? 2 : 1;
    const angle = pPlace.angle ?? 0;
    const fpPads = resolveFootprintPads(comp.footprint, comp.customPads);
    const local = computeLocalFootprintBox(comp, fpPads, angle, layerId, false);
    bodyBoxByRef.set(comp.ref, {
      layerId,
      minX: roundCoord(pPlace.xMil + local.minX, 2),
      minY: roundCoord(pPlace.yMil + local.minY, 2),
      maxX: roundCoord(pPlace.xMil + local.maxX, 2),
      maxY: roundCoord(pPlace.yMil + local.maxY, 2),
      hasThroughHole: fpPads.some((pad) => Boolean(pad.holeDiameter) || pad.layerId === 11)
    });
  }
  for (const box of allPcbCompBoxes) {
    const comp = compByRef.get(box.ref);
    const access = spec.pcb?.edgeAccess?.find((a) => a.ref === box.ref);
    if (!comp) continue;
    const pos = spec.pcb?.place.find((p) => p.ref === box.ref);
    const local = access?.outwardAngle ?? connectorMouth(comp);
    if (local === undefined && !isConnectorComponent(comp)) continue;
    const mouth = local === undefined ? undefined : localHeading(local, pos?.layer === "bottom");
    const body = bodyBoxByRef.get(box.ref) ?? { ...box, hasThroughHole: false };
    if (pos && mouth !== undefined && !access &&
        reversedMouth(mouth, pos.angle ?? 0, pos.xMil, pos.yMil, boardBBox)) {
      errors.push({ code: "PRE009", severity: "error", ref: box.ref, message: box.ref + " 插口朝向板内",
        fixHint: "核对机械图，本地开口角为 " + mouth + "°，旋转器件后重新计算板边位置" });
    }
    if (pos && mouth !== undefined) {
      const corridor = connectorMouthCorridor(mouth, pos.angle ?? 0, body, boardBBox);
      if (corridor) {
        const blockers: string[] = [];
        for (const [otherRef, otherBody] of bodyBoxByRef.entries()) {
          if (otherRef === box.ref) continue;
          if (otherBody.layerId !== body.layerId && !otherBody.hasThroughHole) continue;
          const ox = Math.min(corridor.maxX, otherBody.maxX) - Math.max(corridor.minX, otherBody.minX);
          const oy = Math.min(corridor.maxY, otherBody.maxY) - Math.max(corridor.minY, otherBody.minY);
          if (ox > 0.5 && oy > 0.5) blockers.push(otherRef);
        }
        if (blockers.length > 0) {
          errors.push({
            code: "PRE016",
            severity: "error",
            ref: box.ref,
            fieldPath: "pcb.place",
            coord: { x: box.xMil, y: box.yMil, unit: "pcb_mil" },
            message: `连接器 '${box.ref}' 插口前方通向板边的插拔通道被 ${blockers.join("、")} 阻挡，无法插拔`,
            fixHint: `将 '${box.ref}' 移至对应板边并确保插口朝外且正前方无任何器件遮挡（或移除/移开阻挡器件 ${blockers.join("、")}）`
          });
        }
      }
    }
    let distToEdge = Math.min(
      body.minX - boardMinX, boardMaxX - body.maxX,
      body.minY - boardMinY, boardMaxY - body.maxY
    );
    if (pos && mouth !== undefined) {
      const heading = normalizeAngleDeg(mouth + (pos.angle ?? 0));
      if (heading === 180) distToEdge = body.minX - boardMinX;
      else if (heading === 0) distToEdge = boardMaxX - body.maxX;
      else if (heading === 270) distToEdge = body.minY - boardMinY;
      else if (heading === 90) distToEdge = boardMaxY - body.maxY;
    }
    if (distToEdge > CONNECTOR_EDGE_MAX_MIL) {
      const blocking = mouth !== undefined;
      (blocking ? errors : warnings).push({
        code: "PRE016",
        severity: blocking ? "error" : "warning",
        ref: box.ref,
        ...(blocking ? { fieldPath: "pcb.place" } : {}),
        coord: { x: box.xMil, y: box.yMil, unit: "pcb_mil" },
        message: blocking
          ? `连接器 '${box.ref}' 距目标板边 ${roundCoord(distToEdge, 1)} mil（> ${CONNECTOR_EDGE_MAX_MIL} mil），插口未贴近板边，不利于插拔与外壳开口`
          : `连接器 '${box.ref}' 距最近板边 ${roundCoord(distToEdge, 1)} mil（> ${CONNECTOR_EDGE_MAX_MIL} mil），插口可能朝板内，不利于插拔与外壳开口`,
        fixHint: `将 '${box.ref}' 移至板边并使插口朝板外（pcb.autoPlace 会自动把接口锚定到板边），并用 pcb.edgeAccess 锁定插口面中心与出线朝向`
      });
    }
  }

  if (requirePinDeclarations && spec.pcb) {
    const missing = spec.components.filter((c) => !Object.keys(resolvedPadsRecord[c.ref] ?? {}).length);
    const unplaced = missing.filter((c) => !spec.pcb?.place.some((p) => p.ref === c.ref));
    if (unplaced.length && spec.pcb.autoPlace) {
      const size = recommendCompactBoardSizeMm(spec);
      const suggestion = size.widthMm * size.heightMm > spec.board.widthMm * spec.board.heightMm
        ? `若尺寸可调，可在需求上限内用 patch.board 调整 widthMm/heightMm，按封装占地估算参考 ${size.widthMm} × ${size.heightMm} mm。同步检查远端板边锁定位置。` : "";
      errors.push({
        code: "PRE018", severity: "error", fieldPath: "pcb.place",
        message: `自动布局未找到完整落点（板框 ${spec.board.widthMm} × ${spec.board.heightMm} mm，${unplaced.length}/${spec.components.length} 个器件未放置）。未放置器件没有板上焊盘坐标。`,
        fixHint: "核对锁定器件位置、板边和间距。" + suggestion + "autoPlace 已启用，无需重复开启或重新查库。"
      });
    } else if (missing.length) errors.push({
      code: "PRE018", severity: "error", fieldPath: "pcb.place",
      message: `PCB 未解析到以下器件的焊盘：${missing.map((c) => c.ref).join("、")}`,
      fixHint: "核对封装和板框空间，补齐放置表或启用 pcb.autoPlace，再预检。"
    });
  }
  const placements = new Map(spec.pcb?.place.map((item) => [item.ref, item]));
  const proximity = typeof spec.pcb?.autoPlace === "object" ? spec.pcb.autoPlace.proximity ?? [] : [];
  for (const constraint of proximity) {
    // 未放置由 PRE018 报告。已有落点但引脚缺失时仍须单独诊断。
    if (requirePinDeclarations && spec.pcb?.autoPlace &&
        (!placements.has(constraint.ref) || !placements.has(constraint.nearRef))) continue;
    const a = constraint.pin ? resolvedPadsRecord[constraint.ref]?.[constraint.pin] : placements.get(constraint.ref);
    const b = constraint.nearPin ? resolvedPadsRecord[constraint.nearRef]?.[constraint.nearPin] : placements.get(constraint.nearRef);
    const distance = a && b ? Math.hypot(a.xMil - b.xMil, a.yMil - b.yMil) : undefined;
    if (distance !== undefined && distance <= constraint.maxDistanceMil) continue;
    const label = constraint.pin ? constraint.ref + "." + constraint.pin + " → " + constraint.nearRef + "." + constraint.nearPin :
      constraint.ref + " 与 " + constraint.nearRef;
    const placeA = placements.get(constraint.ref);
    const placeB = placements.get(constraint.nearRef);
    const posSummary = [
      placeA ? `${constraint.ref}=(${roundCoord(placeA.xMil, 1)}, ${roundCoord(placeA.yMil, 1)}, ${placeA.angle ?? 0}°)` : undefined,
      placeB ? `${constraint.nearRef}=(${roundCoord(placeB.xMil, 1)}, ${roundCoord(placeB.yMil, 1)}, ${placeB.angle ?? 0}°)` : undefined,
      constraint.pin && a ? `焊盘 ${constraint.ref}.${constraint.pin}=(${roundCoord(a.xMil, 1)}, ${roundCoord(a.yMil, 1)})` : undefined,
      constraint.nearPin && b ? `焊盘 ${constraint.nearRef}.${constraint.nearPin}=(${roundCoord(b.xMil, 1)}, ${roundCoord(b.yMil, 1)})` : undefined
    ].filter(Boolean).join("，");
    errors.push({
      code: "PRE009",
      severity: "error",
      ref: constraint.ref,
      fieldPath: "pcb.place",
      ...(a ? { coord: { x: roundCoord(a.xMil, 1), y: roundCoord(a.yMil, 1), unit: "pcb_mil" as const } } : {}),
      message: label + " 实测 " + (distance === undefined ? "缺少落点或焊盘" : roundCoord(distance, 2) + " mil") + "，要求 ≤ " + constraint.maxDistanceMil + " mil" + (posSummary ? `（${posSummary}）` : ""),
      fixHint: `可用 patch.pcb.place 局部手动锁定 '${constraint.ref}' 到 '${constraint.nearRef}' 附近（如 [{ ref: "${constraint.ref}", xMil, yMil, angle, locked: true }]，其余器件仍由 autoPlace 自动排布；或调整该项 proximity 上限）`
    });
  }
  const accesses = spec.pcb?.edgeAccess ?? [];
  if (spec.batteryCharging) {
    for (const comp of spec.components) {
      if (!/TYPE[ -]C|USB[_ -]?C/i.test([comp.device, comp.symbol, comp.value].join(" "))) continue;
      if (!accesses.some(({ ref }) => ref === comp.ref)) warnings.push({
        code: "PRE009", severity: "warning", ref: comp.ref, message: comp.ref + " 缺少 USB-C 插口板边约束",
        fixHint: "以机械图标注 pcb.edgeAccess 的插口面中心、板边和本地出线方向，并锁定器件落点" });
    }
  }
  errors.push(...checkEdgeAccess(spec, errors.some(issue => issue.code === "PRE018")));

  // 3. 构建每页的几何连接图（Union-Find）并检查 PRE001 / PRE005
  const uf = new UnionFind();
  const flags = (spec.sch.flags ?? []).map((f) => ({
    ...f,
    sheet: f.sheet ?? defaultSheet
  }));

  interface FlatSegment {
    readonly sheet: string;
    readonly net?: string | undefined;
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
    readonly wireIdx: number;
  }
  const allSegments: FlatSegment[] = [];
  spec.sch.wires.forEach((w, wireIdx) => {
    const sheet = w.sheet ?? defaultSheet;
    for (let i = 0; i + 1 < w.points.length; i += 1) {
      const [x1, y1] = w.points[i]!;
      const [x2, y2] = w.points[i + 1]!;
      allSegments.push({ sheet, net: w.net, x1, y1, x2, y2, wireIdx });
    }
  });

  // 连接所有导线的首尾端点
  const endpointCount = new Map<string, number>();
  for (const seg of allSegments) {
    const k1 = pointKey(seg.sheet, seg.x1, seg.y1);
    const k2 = pointKey(seg.sheet, seg.x2, seg.y2);
    uf.union(k1, k2);
    endpointCount.set(k1, (endpointCount.get(k1) ?? 0) + 1);
    endpointCount.set(k2, (endpointCount.get(k2) ?? 0) + 1);
  }

  // 检查 T 型交点（某条导线端点落在另一条同页导线线段上）
  for (const seg of allSegments) {
    for (const [ex, ey] of [
      [seg.x1, seg.y1],
      [seg.x2, seg.y2]
    ] as const) {
      const ek = pointKey(seg.sheet, ex, ey);
      for (const other of allSegments) {
        if (other === seg || other.sheet !== seg.sheet) continue;
        if (isPointOnOrthogonalSegment(ex, ey, other.x1, other.y1, other.x2, other.y2)) {
          uf.union(ek, pointKey(other.sheet, other.x1, other.y1));
          endpointCount.set(ek, (endpointCount.get(ek) ?? 0) + 1);
        }
      }
    }
  }

  // 把引脚与导线/电源符号关联（容差内吸附）
  const pinNodeKey = (p: ResolvedPinEntry): string => `PIN:${p.ref}.${p.pin}`;
  const flagNodeKey = (net: string): string => `GLOBAL_NET:${net}`;

  for (const pin of allPins) {
    let touchedByWireOrFlag = false;
    const pk = pinNodeKey(pin);
    for (const seg of allSegments) {
      if (seg.sheet !== pin.sheet) continue;
      if (isPointOnOrthogonalSegment(pin.x, pin.y, seg.x1, seg.y1, seg.x2, seg.y2)) {
        uf.union(pk, pointKey(seg.sheet, seg.x1, seg.y1));
        touchedByWireOrFlag = true;
      }
    }
    for (const flag of flags) {
      if (flag.sheet !== pin.sheet) continue;
      if (Math.hypot(pin.x - flag.x, pin.y - flag.y) <= SNAP_EPSILON) {
        uf.union(pk, flagNodeKey(flag.net));
        touchedByWireOrFlag = true;
      }
    }

    if (pin.isNc && touchedByWireOrFlag) {
      errors.push({
        code: "PRE005",
        severity: "error",
        sheet: pin.sheet,
        ref: pin.ref,
        pin: pin.pin,
        coord: { x: pin.x, y: pin.y, unit: "sheet_10mil" },
        message: `NC 引脚 ${pin.ref}.${pin.pin} 被导线或网络符号连接`,
        fixHint: `请移除连接到 (${pin.x}, ${pin.y}) 的导线或从 ncPins 中移除该脚`
      });
    }
  }

  // 电源/地/端口符号连接同页导线端点与全局网络节点
  for (const flag of flags) {
    const gk = flagNodeKey(flag.net);
    const fk = pointKey(flag.sheet, flag.x, flag.y);
    uf.union(gk, fk);
    for (const seg of allSegments) {
      if (seg.sheet !== flag.sheet) continue;
      if (isPointOnOrthogonalSegment(flag.x, flag.y, seg.x1, seg.y1, seg.x2, seg.y2)) {
        uf.union(gk, pointKey(seg.sheet, seg.x1, seg.y1));
      }
    }
  }

  // PRE001: 检查每条导线首尾端点是否有效吸附（落在引脚、flag 或 >=2 条线交汇点上）
  for (const seg of allSegments) {
    for (const [ex, ey] of [
      [seg.x1, seg.y1],
      [seg.x2, seg.y2]
    ] as const) {
      const ek = pointKey(seg.sheet, ex, ey);
      const degree = endpointCount.get(ek) ?? 0;
      if (degree >= 2) continue;

      const hitsPin = allPins.some(
        (p) => p.sheet === seg.sheet && Math.hypot(p.x - ex, p.y - ey) <= SNAP_EPSILON
      );
      const hitsFlag = flags.some(
        (f) => f.sheet === seg.sheet && Math.hypot(f.x - ex, f.y - ey) <= SNAP_EPSILON
      );
      if (hitsPin || hitsFlag) continue;

      // 查找最近引脚作为精准修复线索
      let nearestHint = "请确认导线端点落在真实引脚、节点或电源/端口坐标上";
      let bestDist = Number.POSITIVE_INFINITY;
      let bestPin: ResolvedPinEntry | undefined;
      for (const p of allPins) {
        if (p.sheet !== seg.sheet) continue;
        const d = Math.hypot(p.x - ex, p.y - ey);
        if (d < bestDist) {
          bestDist = d;
          bestPin = p;
        }
      }
      if (bestPin && bestDist <= 50) {
        nearestHint = `最近引脚为 ${bestPin.ref}.${bestPin.pin} (${bestPin.x}, ${bestPin.y})，偏移 dx=${roundCoord(bestPin.x - ex, 2)}, dy=${roundCoord(bestPin.y - ey, 2)}`;
      }

      errors.push({
        code: "PRE001",
        severity: "error",
        sheet: seg.sheet,
        ...(seg.net !== undefined ? { net: seg.net } : {}),
        coord: { x: ex, y: ey, unit: "sheet_10mil" },
        message: `导线 #${seg.wireIdx} 端点 (${ex}, ${ey}) 悬空，未落到任何引脚、电源/端口或节点`,
        fixHint: nearestHint
      });
    }
  }

  // 4. 检查声明网表完整性（PRE002 / PRE003 / PRE004）
  for (const [netName, memberStrs] of Object.entries(spec.nets)) {
    const resolvedMembers: ResolvedPinEntry[] = [];
    const sheetsUsed = new Set<string>();

    for (const member of memberStrs) {
      const entry = pinByKey.get(member);
      if (!entry) {
        const [refPart, pinPart] = member.split(".");
        errors.push({
          code: "PRE002",
          severity: "error",
          net: netName,
          ...(refPart ? { ref: refPart } : {}),
          ...(pinPart ? { pin: pinPart } : {}),
          message: `网络 '${netName}' 声明的引脚 '${member}' 未在原理图中解析到（器件未放置或引脚号不存在）`,
          fixHint: `请检查 design.sch.place 中是否放置了 '${refPart ?? member}' 且符号引脚号拼写正确`
        });
        continue;
      }
      resolvedMembers.push(entry);
      sheetsUsed.add(entry.sheet);
    }

    // PRE004: 跨页网络每页必须有 port / power / ground 符号
    if (sheetsUsed.size > 1) {
      for (const sh of sheetsUsed) {
        const hasSheetGlobal = flags.some((f) => f.sheet === sh && f.net === netName);
        if (!hasSheetGlobal) {
          errors.push({
            code: "PRE004",
            severity: "error",
            sheet: sh,
            net: netName,
            message: `跨页网络 '${netName}' 在图页 '${sh}' 缺少显式端口或电源/地符号（同名导线不会自动跨页）`,
            fixHint: `请在图页 '${sh}' 为网络 '${netName}' 添加 kind='port'（或 power/ground）并连接至对应导线`
          });
        }
      }
    }

    // PRE003: 所有成员引脚必须在同一个连通分量内（按连通分量聚类并给出最短桥接坐标建议）
    if (resolvedMembers.length >= 2) {
      const groupsByRoot = new Map<string, ResolvedPinEntry[]>();
      for (const m of resolvedMembers) {
        const root = uf.find(pinNodeKey(m));
        const list = groupsByRoot.get(root) ?? [];
        list.push(m);
        groupsByRoot.set(root, list);
      }
      if (groupsByRoot.size > 1) {
        const groups = [...groupsByRoot.values()];
        const primary = groups[0]!;
        for (let gi = 1; gi < groups.length; gi += 1) {
          const detached = groups[gi]!;
          let bestA = primary[0]!;
          let bestB = detached[0]!;
          let bestDist = Number.POSITIVE_INFINITY;
          for (const a of primary) {
            for (const b of detached) {
              if (a.sheet !== b.sheet) continue;
              const d = Math.hypot(a.x - b.x, a.y - b.y);
              if (d < bestDist) {
                bestDist = d;
                bestA = a;
                bestB = b;
              }
            }
          }
          const detachedLabel = detached.map((d) => `${d.ref}.${d.pin}`).join(", ");
          const primaryLabel = primary
            .slice(0, 3)
            .map((d) => `${d.ref}.${d.pin}`)
            .join(", ");
          const autoWireUnresolved = new Set(getLastAutoWireUnresolvedPins());
          const unresolved = [...primary, ...detached].map(d => `${d.ref}.${d.pin}`)
            .filter(key => autoWireUnresolved.has(key));
          let bridgeHint: string;
          if (spec.sch.autoWire && unresolved.length) {
            // 自动连线已尽力但该引脚周围没有不碰撞的出线位置：应调整布局，而不是让模型手算坐标补线
            bridgeHint = `已开启 sch.autoWire，但引脚 [${unresolved.join(", ")}] 周围没有不碰撞的出线位置，自动连线未为其放置旗标。请调整分组或器件位置后重新预检，保持原电路连接，不要为绕过断路增加器件或拆分网络。`;
          } else if (spec.sch.autoWire === true) {
            bridgeHint = `最短桥接建议：在图页 '${bestB.sheet}' 连接 (${bestB.x}, ${bestB.y}) 到 (${bestA.x}, ${bestA.y})，或在断路引脚处添加同名电源/端口 '${netName}'（sch.autoWire 已开启，仍断路通常说明这些引脚所在位置过于拥挤）`;
          } else {
            bridgeHint = Number.isFinite(bestDist)
              ? `最短桥接建议：在图页 '${bestB.sheet}' 连接 (${bestB.x}, ${bestB.y}) 到 (${bestA.x}, ${bestA.y})，或在断路引脚处添加同名电源/端口 '${netName}'，或设置 sch.autoWire: true`
              : `请为跨页断路引脚 [${detachedLabel}] 添加同名电源/端口 '${netName}'，或设置 sch.autoWire: true`;
          }

          errors.push({
            code: "PRE003",
            severity: "error",
            sheet: bestB.sheet,
            net: netName,
            ref: bestB.ref,
            pin: bestB.pin,
            coord: { x: bestB.x, y: bestB.y, unit: "sheet_10mil" },
            message: `网络 '${netName}' 断路：连通分量 [${detachedLabel}] (${bestB.x}, ${bestB.y}) 未与主分量 [${primaryLabel}] 连通`,
            fixHint: bridgeHint
          });
        }
      }
    }
  }

  // 5. PRE007: 原理图异网短路预检（检查不同声明网络是否被重复声明或因导线/端口碰撞合并入同一连通分量）
  const declaredNetOwnership = new Map<string, string>();
  for (const [netName, memberStrs] of Object.entries(spec.nets)) {
    for (const ep of memberStrs) {
      const prevNet = declaredNetOwnership.get(ep);
      if (prevNet && prevNet !== netName) {
        const [refPart, pinPart] = ep.split(".");
        errors.push({
          code: "PRE007",
          severity: "error",
          fieldPath: "nets",
          net: netName,
          relatedNets: [prevNet, netName],
          ...(refPart ? { ref: refPart } : {}),
          ...(pinPart ? { pin: pinPart } : {}),
          message: `网表声明冲突：引脚 '${ep}' 同时出现在网络 '${prevNet}' 与 '${netName}' 中（字段 design.nets）`,
          fixHint: `检查 design.nets.${JSON.stringify(prevNet)} 与 design.nets.${JSON.stringify(netName)}，确保 '${ep}' 仅归属于其中一个网络`
        });
      } else {
        declaredNetOwnership.set(ep, netName);
      }
    }
  }

  const netsByUfRoot = new Map<string, { nets: Set<string>; samples: Map<string, ResolvedPinEntry> }>();
  for (const [netName, memberStrs] of Object.entries(spec.nets)) {
    for (const ep of memberStrs) {
      const entry = pinByKey.get(ep);
      if (!entry) continue;
      const root = uf.find(pinNodeKey(entry));
      const bucket = netsByUfRoot.get(root) ?? {
        nets: new Set<string>(),
        samples: new Map<string, ResolvedPinEntry>()
      };
      bucket.nets.add(netName);
      if (!bucket.samples.has(netName)) {
        bucket.samples.set(netName, entry);
      }
      netsByUfRoot.set(root, bucket);
    }
  }

  for (const bucket of netsByUfRoot.values()) {
    if (bucket.nets.size <= 1) continue;
    const shortedNets = [...bucket.nets].sort();
    const samplePins = shortedNets
      .map((n) => {
        const p = bucket.samples.get(n);
        return p ? `${n}(${p.ref}.${p.pin}@${p.x},${p.y})` : n;
      })
      .join(" <-> ");
    const firstPin = bucket.samples.get(shortedNets[0]!);
    errors.push({
      code: "PRE007",
      severity: "error",
      fieldPath: "sch",
      ...(firstPin ? { sheet: firstPin.sheet, coord: { x: firstPin.x, y: firstPin.y, unit: "sheet_10mil" } } : {}),
      net: shortedNets.join("+"),
      relatedNets: shortedNets,
      message: `原理图异网电气短路：不同声明网络 [${shortedNets.join(", ")}] 通过导线或网络符号合并为同一连通分量（${samplePins}）`,
      fixHint: `检查 design.nets 中的 ${shortedNets.map((name) => JSON.stringify(name)).join(", ")}，再定位对应 sch.wires 或 sch.flags 的合并点；不要修改无关网络`
    });
  }

  // 6. PRE013/PRE014/PRE015: 极性与引脚语义门禁（电源对地二极管正向直短为 error 阻断，其余启发式为 warning）
  for (const issue of checkDesignPolarity(spec, pinsByRef)) {
    if (issue.severity === "error") errors.push(issue);
    else warnings.push(issue);
  }

  // 7. PRE024: 官方库物料身份、停产生命周期、阻容标称值与耐压交叉核验
  for (const issue of checkDesignPartIdentity(spec)) {
    if (issue.severity === "error") errors.push(issue);
    else warnings.push(issue);
  }

  // 8. PRE025: 声明式工况电气定量筛查（通用 LDO 压差/功耗、USB D± 极性、分厂充电器表与 PMOS 电源路径反接）
  for (const issue of screenDesignElectrical(spec).issues) {
    if (issue.severity === "error") errors.push(issue);
    else warnings.push(issue);
  }

  // 正式预检及客户端构建均在冻结前核对。离线草稿仍可构造反例用于校验。
  if (requirePinDeclarations && spec.intent?.length) {
    const parts = new Map([...pinsByRef].map(([ref, pins]) => [ref, { pins }]));
    for (const finding of checkDeclaredIntent(spec, netByRefPin, parts)) {
      const severity = finding.severity === "error" ? "error" : "warning";
      (severity === "error" ? errors : warnings).push({
        code: "PRE023", severity, fieldPath: "intent", ref: finding.objects?.[0],
        message: finding.code + " " + finding.message, fixHint: finding.fixHint
      });
    }
  }

  return {
    ok: errors.length === 0,
    projectName: spec.projectName,
    board: spec.board,
    ...(charging.estimate ? { chargingEstimate: charging.estimate } : {}),
    errors,
    warnings,
    resolvedPins: resolvedPinsRecord,
    resolvedPads: resolvedPadsRecord
  };
}
