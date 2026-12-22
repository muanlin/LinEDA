import type { DesignPcbEdgeAccess, Eprj3PcbGeometry, DesignSpec } from "../contracts/eda.ts";
import { normalizeAngleDeg, padBounds } from "../eprj3/units.ts";
import { boardEdgeGap } from "../shared/pcb-geometry.ts";

export const edgeNormal = { left: 180, right: 0, bottom: 270, top: 90 } as const;

type Contact = { readonly number: string; readonly x?: number | undefined; readonly y: number };
type Part = {
  readonly footprint: string;
  readonly lcsc?: string | undefined;
  readonly customPads?: readonly Contact[] | undefined;
};

/** 单排触点 + 横跨触点排的成对固定脚。只推导方向，不把固定脚或外框当作口面。 */
export function connectorProfile(part: Part) {
  const pads = part.customPads ?? [];
  const matches = (id: string, name: string) => (!part.lcsc || part.lcsc === id) && part.footprint === name;
  // 兼容已有经核对的封装，普通排针不能只凭引脚编号决定插拔方向。
  const known = (outwardAngle: number) => ({ outwardAngle, source: "verified-footprint", minProjection: 0 });
  if (matches("C47647", "CONN-SMD_2P-P2.00_PH2.0-SPWB") && pads.length === 4 &&
      ["1", "2"].every((n) => pads.some((p) => p.number === n && p.y < 0)) &&
      ["3", "4"].every((n) => pads.some((p) => p.number === n && p.y > 0))) return known(90);
  const usb = matches("C165948", "USB-C_SMD-TYPE-C-31-M-12_1");
  if (usb || matches("C2830182", "CONN-SMD_2P-P2.54-H")) {
    const contacts = pads.filter((p) => usb ? /^[AB]\d/i.test(p.number) : /^[12]$/.test(p.number));
    if (contacts.length === (usb ? 12 : 2) && contacts.every((p) => p.y > 0) && pads.some((p) => p.y < 0)) return known(270);
  }
  if (/vertical|upright|立贴|立式|直立/i.test(part.footprint) || pads.some((p) => p.x === undefined)) return;
  const typeC = /TYPE[ _-]?C|USB[_ -]?C/i.test(part.footprint);
  if (!typeC && !/right[-_ ]?angle|side[-_ ]?entry|horizontal|卧贴|卧式|侧插/i.test(part.footprint)) return;
  const signal = (p: Contact) => typeC ? /^[AB]\d/i.test(p.number) : /^\d+$/.test(p.number);
  const contacts = pads.filter(signal);
  const mounts = pads.filter((p) => !signal(p));
  if (contacts.length < (typeC ? 6 : 2) || mounts.length < 2 ||
      (!typeC && mounts.some((p) => !/^(MP|SH|S|MH|TAB|SHELL)\d*$/i.test(p.number)))) return;
  for (const vertical of [false, true]) {
    const along = (p: Contact) => vertical ? p.y : p.x!;
    const depth = (p: Contact) => vertical ? p.x! : p.y;
    const lo = Math.min(...contacts.map(along)), hi = Math.max(...contacts.map(along));
    const back = Math.min(...contacts.map(depth)), front = Math.max(...contacts.map(depth));
    if (hi - lo <= 1 || front - back > 0.5) continue;
    // 用相对位置判断，允许库原点偏移、坐标轴交换和镜像。两侧均有固定脚时方向不唯一。
    const positive = mounts.every((p) => depth(p) > front + 0.5);
    if (!positive && !mounts.every((p) => depth(p) < back - 0.5)) return;
    const tip = (positive ? Math.max : Math.min)(...mounts.map(depth));
    const pair = mounts.filter((p) => Math.abs(depth(p) - tip) <= 0.5);
    if (!pair.some((p) => along(p) < lo) || !pair.some((p) => along(p) > hi)) return;
    const outwardAngle = vertical ? (positive ? 0 : 180) : (positive ? 90 : 270);
    return { outwardAngle, source: "pad-geometry", minProjection: positive ? front : -back };
  }
}

/** 嘉立创底层先镜像局部 X，再旋转。 */
export function localHeading(angle: number, bottom: boolean) {
  return normalizeAngleDeg(bottom ? 180 - angle : angle);
}

/** 将口面、封装外框、焊盘外沿投影到目标边法向，求外框与板边的可用间距。 */
export function edgeSpacing(access: DesignPcbEdgeAccess, bodyExtent: number, copperExtent: number) {
  const rad = access.outwardAngle * Math.PI / 180;
  const mouth = access.mouthXMil * Math.cos(rad) + access.mouthYMil * Math.sin(rad);
  const min = Math.max(0, 12 - (bodyExtent - copperExtent));
  const max = access.maxInsetMil - (bodyExtent - mouth);
  return { min, max, preferred: Math.max(min, Math.min(max, Math.max(16 - (bodyExtent - copperExtent), mouth - bodyExtent))) };
}

/** 回读核对最终锁定姿态，防止客户端导入或局部事务使已验收的板边约束失效。 */
export function changedEdgePlacements(board: Eprj3PcbGeometry, spec?: DesignSpec) {
  const pcb = spec?.pcb;
  return (pcb?.edgeAccess ?? []).flatMap(({ ref }) => {
    const target = pcb?.place.find((p) => p.ref === ref);
    const actual = board.components.filter((c) => c.designator === ref);
    const part = actual[0];
    if (!target?.locked || actual.length !== 1 || !part ||
        Math.hypot(part.origin.x - target.xMil, part.origin.y - target.yMil) > 0.05 ||
        Math.abs(normalizeAngleDeg(part.angle - (target.angle ?? 0) + 180) - 180) > 0.1 ||
        part.isBottomLayer !== (target.layer === "bottom")) {
      return [{ code: "PRE009", ref, message: ref + " 回读的板边器件与锁定落点、方向或层不符，请核对工程和机械约束" }];
    }
    const outline = board.outline;
    if (outline && part.pads.some((pad) => boardEdgeGap(
      padBounds(pad.pcbAt, pad.width, pad.height, part.angle + (pad.padAngleDeg ?? 0)),
      outline.bbox, outline.cornerRadiusMil) < 12)) {
      return [{ code: "PRE006", ref, message: ref + " 实际焊盘距板边不足 12 mil，核对封装和板框" }];
    }
    return [];
  });
}
