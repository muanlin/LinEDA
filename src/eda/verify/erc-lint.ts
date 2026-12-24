/**
 * LinEDA - Gate 2 (ERC E001–E006) & Gate 3 (Layout Lint L001–L005) 离线校验引擎
 *
 * 从 `.esch2` 几何快照直接重建真实电气连通图（Union-Find），无需依赖客户端即可拦截：
 * - ERC:
 *   - `E001`：普通元件存在未连接悬空引脚（排除 DesignSpec.ncPins）
 *   - `E002`：单脚孤立网络（仅连接 1 个引脚，常见于网名拼写错误或漏接）
 *   - `E003`：电源轨与地轨电气短路（如 VBUS/5V/3V3/VCC 直接连通到 GND/AGND/PGND）
 *   - `E004`：原理图导线端点悬空，未吸附到引脚、节点或电源/端口符号
 *   - `E005`：跨页同名导线网络缺少显式端口或电源/地符号
 *   - `E006`：原理图存在重复位号（Designator）
 * - Layout Lint:
 *   - `L001`：原理图两个常规元件包围盒重叠
 *   - `L002`：原理图导线直接穿越常规元件内部区域（非连接该元件边缘引脚）
 *   - `L003`：PCB 存在重复位号
 *   - `L004`：电源/地符号朝向不符合常规（GND 朝上或电源朝下）
 *   - `L005`：元件缺少有效位号或标称值
 *   - `L006`：原理图元件嵌入式符号缺少本体图形（空壳符号）
 *   - `L007`：原理图可见文字/网络标签之间重叠或压在元件本体上
 *   - `L008`：元件可见显示名（Name）过长或残留系统库原始物料长描述
 *   - `L009`：常规元件越出 A4 图框范围或侵入右下角标题栏禁区
 *   - `L010`：功率电感竖直摆放或电源-地去耦电容水平摆放（易引发绕线大环）
 *   - `L011`：原理图导线存在四路十字交点（易与无点交叉混淆，应错开为两个 T 型三路节点）
 *   - `L012`：电源/地网络误用普通可见导线标签而非原生 Power/Ground 符号
 *   - `L013`：同功能组内非电源信号被拆分为多段分立导线（建议优先实体直连）
 */

import type {
  DesignSpec,
  EdaVerifyFinding,
  Eprj3GeometryReport,
  Eprj3PinGeometry,
  Eprj3SchComponentGeometry
} from "../contracts/eda.ts";
import {
  buildAttrIndex,
  classifySchComponent,
  getAttrString,
  resolveComponentSymbolUuid,
  type LoadedEprj3Project
} from "../eprj3/project-loader.ts";
import { collectSemanticPowerNets, isGroundNet, isPowerNetName } from "../shared/net-semantics.ts";
import { UnionFind } from "../shared/union-find.ts";
import { pointOnSegment2D } from "../shared/guards.ts";
import { estimateLabelBox } from "../shared/sch-labels.ts";
import { roundCoord } from "../eprj3/units.ts";

const SYMBOL_GRAPHIC_TYPES = new Set([
  "RECT",
  "POLY",
  "LINE",
  "CIRCLE",
  "ARC",
  "ELLIPSE",
  "BEZIER",
  "TABLE",
  "PATH",
  "IMAGE",
  "ROUND_RECT"
]);

const SCH_SNAP_EPS = 0.5;

export interface ExtractedSchNetlist {
  /** netName -> 已连接的 'REF.PIN' 集合 */
  readonly nets: ReadonlyMap<string, ReadonlySet<string>>;
  /** 'REF.PIN' -> 所属网络名 */
  readonly pinToNet: ReadonlyMap<string, string>;
}

function ptKey(sheetRel: string, x: number, y: number): string {
  return `${sheetRel}::${Math.round(x * 2) / 2},${Math.round(y * 2) / 2}`;
}

function isPointOnSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): boolean {
  return pointOnSegment2D(px, py, x1, y1, x2, y2, SCH_SNAP_EPS);
}

/**
 * 从 `.esch2` 几何快照提取实际连通的原理图网表，同时运行 ERC (E001–E006) 与 Layout Lint (L001–L006)。
 */
export function runErcAndLint(
  geometry: Eprj3GeometryReport,
  spec?: DesignSpec,
  loaded?: LoadedEprj3Project,
  ncPins?: Readonly<Record<string, readonly string[]>>
): {
  readonly netlist: ExtractedSchNetlist;
  readonly ercFindings: readonly EdaVerifyFinding[];
  readonly lintFindings: readonly EdaVerifyFinding[];
} {
  const ercFindings: EdaVerifyFinding[] = [];
  const lintFindings: EdaVerifyFinding[] = [];
  const semanticPowerNets = spec ? collectSemanticPowerNets(spec) : new Set<string>();
  const declaredPinToNet = new Map<string, string>();
  if (spec) {
    for (const [netName, members] of Object.entries(spec.nets)) {
      for (const m of members) declaredPinToNet.set(m, netName);
    }
  }
  const groupIdxByRef = new Map<string, number>();
  for (let gi = 0; gi < (spec?.sch.autoPlaceGroups?.length ?? 0); gi += 1) {
    for (const ref of spec!.sch.autoPlaceGroups![gi]!) {
      groupIdxByRef.set(ref, gi);
    }
  }

  const ncPinsByRef = new Map<string, Set<string>>();
  for (const c of spec?.components ?? []) {
    if (c.ncPins && c.ncPins.length > 0) {
      ncPinsByRef.set(c.ref, new Set(c.ncPins));
    }
  }

  const uf = new UnionFind();
  const rootNetLabels = new Map<string, Set<string>>();
  const addLabel = (node: string, label: string): void => {
    const r = uf.find(node);
    const set = rootNetLabels.get(r) ?? new Set<string>();
    set.add(label);
    rootNetLabels.set(r, set);
  };

  interface PinInstance {
    readonly sheetRel: string;
    readonly comp: Eprj3SchComponentGeometry;
    readonly pin: Eprj3PinGeometry;
    readonly refPin: string;
    readonly nodeKey: string;
    readonly nativeNc: boolean;
    connected: boolean;
  }

  const allPins: PinInstance[] = [];
  const seenSchDesignators = new Map<string, string>();
  const wireNamedSheets = new Map<string, Set<string>>();
  const globalAnchoredSheets = new Map<string, Set<string>>();

  for (const sheet of geometry.sheets) {
    const source = loaded?.sheets.find((s) => s.relPath === sheet.relPath);
    const nativeAttrs = source && buildAttrIndex(source.mainDoc);
    const regularComps = sheet.components.filter((c) => c.kind === "component");
    const specialComps = sheet.components.filter((c) => c.kind === "power" || c.kind === "port");

    // E006 & L005: 元件位号重复与空值检查
    for (const comp of regularComps) {
      if (!comp.designator.trim() || !comp.value.trim()) {
        lintFindings.push({
          gate: "lint",
          code: "L005",
          severity: "warning",
          message: `原理图 '${sheet.relPath}' 元件 '${comp.designator || comp.recordId}' 缺少位号或标称值`,
          location: { file: sheet.relPath, x: comp.origin.x, y: comp.origin.y, unit: "sheet_10mil" },
          objects: [comp.designator || comp.recordId],
          fixHint: "请补全该元件的 Designator 与 Value 属性"
        });
      }
      const prevSheet = seenSchDesignators.get(comp.designator);
      if (prevSheet) {
        ercFindings.push({
          gate: "erc",
          code: "E006",
          severity: "error",
          message: `原理图存在重复位号 '${comp.designator}'（同时出现在 '${prevSheet}' 与 '${sheet.relPath}'）`,
          location: { file: sheet.relPath, x: comp.origin.x, y: comp.origin.y, unit: "sheet_10mil" },
          objects: [comp.designator],
          fixHint: `请将重复位号 '${comp.designator}' 重新编号确保全工程唯一`
        });
      } else {
        seenSchDesignators.set(comp.designator, sheet.relPath);
      }

      for (const pin of comp.pins) {
        allPins.push({
          sheetRel: sheet.relPath,
          comp,
          pin,
          refPin: `${comp.designator}.${pin.number}`,
          nodeKey: `PIN::${comp.designator}.${pin.number}`,
          nativeNc: nativeAttrs?.get(`${comp.recordId}-${pin.pinId}`)?.get("NO_CONNECT")?.body["value"] === "yes",
          connected: false
        });
      }
    }

    // L004: 电源/地符号朝向检查 & 全局网络锚点登记
    for (const flag of specialComps) {
      const net = flag.globalNet ?? flag.designator;
      const gKey = `GLOBAL::${net}`;
      const pKey = ptKey(sheet.relPath, flag.origin.x, flag.origin.y);
      uf.union(pKey, gKey);
      addLabel(gKey, net);

      const sheetSet = globalAnchoredSheets.get(net) ?? new Set<string>();
      sheetSet.add(sheet.relPath);
      globalAnchoredSheets.set(net, sheetSet);

      if (flag.kind === "power") {
        const rot = ((flag.rotation % 360) + 360) % 360;
        if (isGroundNet(net) && rot === 180) {
          lintFindings.push({
            gate: "lint",
            code: "L004",
            severity: "warning",
            message: `地符号 '${net}' 在 '${sheet.relPath}' (${flag.origin.x}, ${flag.origin.y}) 倒置（rotation=180°）`,
            location: { file: sheet.relPath, x: flag.origin.x, y: flag.origin.y, unit: "sheet_10mil" },
            objects: [net, flag.recordId],
            fixHint: "常规原理图规范要求 GND 符号朝下（rotation=0°），请纠正朝向"
          });
        } else if (isPowerNetName(net) && rot === 180) {
          lintFindings.push({
            gate: "lint",
            code: "L004",
            severity: "warning",
            message: `电源符号 '${net}' 在 '${sheet.relPath}' (${flag.origin.x}, ${flag.origin.y}) 朝下倒置（rotation=180°）`,
            location: { file: sheet.relPath, x: flag.origin.x, y: flag.origin.y, unit: "sheet_10mil" },
            objects: [net, flag.recordId],
            fixHint: "常规原理图规范要求电源轨符号朝上（rotation=0°），请纠正朝向"
          });
        }
      }
    }

    // 展平导线线段并建立连通图
    interface FlatSeg {
      readonly wireId: string;
      readonly netName?: string | undefined;
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
    }
    const flatSegs: FlatSeg[] = [];
    const endpointDegree = new Map<string, number>();

    for (const wire of sheet.wires) {
      if (wire.netName) {
        const set = wireNamedSheets.get(wire.netName) ?? new Set<string>();
        set.add(sheet.relPath);
        wireNamedSheets.set(wire.netName, set);
      }
      for (const seg of wire.segments) {
        const s: FlatSeg = {
          wireId: wire.recordId,
          netName: wire.netName,
          x1: seg.start.x,
          y1: seg.start.y,
          x2: seg.end.x,
          y2: seg.end.y
        };
        flatSegs.push(s);
        const k1 = ptKey(sheet.relPath, s.x1, s.y1);
        const k2 = ptKey(sheet.relPath, s.x2, s.y2);
        uf.union(k1, k2);
        endpointDegree.set(k1, (endpointDegree.get(k1) ?? 0) + 1);
        endpointDegree.set(k2, (endpointDegree.get(k2) ?? 0) + 1);
        if (s.netName) {
          addLabel(k1, s.netName);
        }
      }
    }

    // T 型节点合并
    for (const seg of flatSegs) {
      for (const [ex, ey] of [
        [seg.x1, seg.y1],
        [seg.x2, seg.y2]
      ] as const) {
        const ek = ptKey(sheet.relPath, ex, ey);
        for (const other of flatSegs) {
          if (other === seg) continue;
          if (isPointOnSegment(ex, ey, other.x1, other.y1, other.x2, other.y2)) {
            uf.union(ek, ptKey(sheet.relPath, other.x1, other.y1));
            endpointDegree.set(ek, (endpointDegree.get(ek) ?? 0) + 1);
          }
        }
      }
    }

    // 绑定引脚到导线 / 电源符号
    const sheetPins = allPins.filter((p) => p.sheetRel === sheet.relPath);
    for (const pi of sheetPins) {
      for (const seg of flatSegs) {
        if (isPointOnSegment(pi.pin.sheetAt.x, pi.pin.sheetAt.y, seg.x1, seg.y1, seg.x2, seg.y2)) {
          uf.union(pi.nodeKey, ptKey(sheet.relPath, seg.x1, seg.y1));
          pi.connected = true;
        }
      }
      for (const flag of specialComps) {
        if (
          Math.hypot(pi.pin.sheetAt.x - flag.origin.x, pi.pin.sheetAt.y - flag.origin.y) <=
          SCH_SNAP_EPS
        ) {
          uf.union(pi.nodeKey, ptKey(sheet.relPath, flag.origin.x, flag.origin.y));
          pi.connected = true;
        }
      }
    }

    // 绑定电源/端口到经过它们的导线
    for (const flag of specialComps) {
      const fk = ptKey(sheet.relPath, flag.origin.x, flag.origin.y);
      for (const seg of flatSegs) {
        if (isPointOnSegment(flag.origin.x, flag.origin.y, seg.x1, seg.y1, seg.x2, seg.y2)) {
          uf.union(fk, ptKey(sheet.relPath, seg.x1, seg.y1));
        }
      }
    }

    // 嘉立创专业版同页原生 NetLabel 语义：同页两条及以上分立导线携带相同显式网络名（非 $1N* 匿名网）时，
    // 它们在同页电气连通（跨页仍须显式 NetPort/Power 旗标，E005 边界不变），且已接引脚的标签短线自由端不视为悬空导线。
    const sheetPinRootsBeforeNameMerge = new Set<string>(sheetPins.map((p) => uf.find(p.nodeKey)));
    const sheetGeoRootsByExplicitNet = new Map<string, Set<string>>();
    const firstNodeByExplicitNet = new Map<string, string>();
    for (const seg of flatSegs) {
      const name = seg.netName?.trim();
      if (!name || /^\$\d+N\d+$/i.test(name)) continue;
      const k1 = ptKey(sheet.relPath, seg.x1, seg.y1);
      const geoRoot = uf.find(k1);
      const set = sheetGeoRootsByExplicitNet.get(name) ?? new Set<string>();
      set.add(geoRoot);
      sheetGeoRootsByExplicitNet.set(name, set);
      if (!firstNodeByExplicitNet.has(name)) {
        firstNodeByExplicitNet.set(name, k1);
      }
    }
    const pairedSameSheetLabelNets = new Set<string>();
    for (const [name, roots] of sheetGeoRootsByExplicitNet.entries()) {
      if (roots.size >= 2) {
        pairedSameSheetLabelNets.add(name);
      }
    }

    // E004: 检查悬空导线端点（先于同名合并检查几何根是否真正连到引脚，防止孤立漂浮线段绕过 E004）
    for (const seg of flatSegs) {
      const segName = seg.netName?.trim();
      const segGeoRoot = uf.find(ptKey(sheet.relPath, seg.x1, seg.y1));
      const isValidSameSheetNetLabelStub =
        Boolean(segName) &&
        pairedSameSheetLabelNets.has(segName!) &&
        sheetPinRootsBeforeNameMerge.has(segGeoRoot);
      for (const [ex, ey] of [
        [seg.x1, seg.y1],
        [seg.x2, seg.y2]
      ] as const) {
        const ek = ptKey(sheet.relPath, ex, ey);
        if ((endpointDegree.get(ek) ?? 0) >= 2) continue;
        const hitsPin = sheetPins.some(
          (p) => Math.hypot(p.pin.sheetAt.x - ex, p.pin.sheetAt.y - ey) <= SCH_SNAP_EPS
        );
        const hitsFlag = specialComps.some(
          (f) => Math.hypot(f.origin.x - ex, f.origin.y - ey) <= SCH_SNAP_EPS
        );
        if (!hitsPin && !hitsFlag && !isValidSameSheetNetLabelStub) {
          ercFindings.push({
            gate: "erc",
            code: "E004",
            severity: "error",
            message: `原理图 '${sheet.relPath}' 导线 '${seg.wireId}' 端点 (${ex}, ${ey}) 悬空`,
            location: { file: sheet.relPath, x: ex, y: ey, unit: "sheet_10mil" },
            objects: [seg.wireId, ...(seg.netName ? [seg.netName] : [])],
            fixHint: `请将导线端点 (${ex}, ${ey}) 吸附到真实引脚、节点或电源/端口坐标上`
          });
        }
      }
    }

    // L011: 四路十字导线交点检测（仅在存在端点汇入且同几何连通分量向四个正交方向延伸时告警，不误报无点交叉）
    const checkedFourWay = new Set<string>();
    for (const seg of flatSegs) {
      for (const [ex, ey] of [
        [seg.x1, seg.y1],
        [seg.x2, seg.y2]
      ] as const) {
        const ek = ptKey(sheet.relPath, ex, ey);
        if (checkedFourWay.has(ek)) continue;
        checkedFourWay.add(ek);
        const targetRoot = uf.find(ek);
        let hasPosX = false;
        let hasNegX = false;
        let hasPosY = false;
        let hasNegY = false;
        let sampleNet: string | undefined = seg.netName;
        for (const other of flatSegs) {
          if (uf.find(ptKey(sheet.relPath, other.x1, other.y1)) !== targetRoot) continue;
          if (!isPointOnSegment(ex, ey, other.x1, other.y1, other.x2, other.y2)) continue;
          if (!sampleNet && other.netName) sampleNet = other.netName;
          for (const [ox, oy] of [
            [other.x1, other.y1],
            [other.x2, other.y2]
          ] as const) {
            const dx = ox - ex;
            const dy = oy - ey;
            if (Math.abs(dy) <= SCH_SNAP_EPS && Math.abs(dx) > SCH_SNAP_EPS) {
              if (dx > 0) hasPosX = true;
              else hasNegX = true;
            } else if (Math.abs(dx) <= SCH_SNAP_EPS && Math.abs(dy) > SCH_SNAP_EPS) {
              if (dy > 0) hasPosY = true;
              else hasNegY = true;
            }
          }
        }
        if (hasPosX && hasNegX && hasPosY && hasNegY) {
          lintFindings.push({
            gate: "lint",
            code: "L011",
            severity: "warning",
            message: `原理图 '${sheet.relPath}' 在 (${ex}, ${ey}) 存在四路十字导线交点${sampleNet ? `（网络 '${sampleNet}'）` : ""}`,
            location: { file: sheet.relPath, x: ex, y: ey, unit: "sheet_10mil" },
            objects: [sampleNet ?? seg.wireId],
            fixHint: "请将四路十字交点错开为两个 T 型三路节点，避免与无点交叉混淆"
          });
        }
      }
    }

    // L013: 同功能组内非电源信号网络碎片化提醒（同一功能组同页中连到多个引脚却拆成 >=2 段分立导线）
    if (groupIdxByRef.size > 0) {
      const groupNetRoots = new Map<string, { readonly groupIdx: number; readonly netName: string; readonly roots: Set<string>; readonly refs: Set<string> }>();
      for (const pi of sheetPins) {
        if (!pi.connected) continue;
        const gIdx = groupIdxByRef.get(pi.comp.designator);
        if (gIdx === undefined) continue;
        const geoRoot = uf.find(pi.nodeKey);
        const explicitLabels = rootNetLabels.get(geoRoot);
        const netName =
          declaredPinToNet.get(pi.refPin) ??
          pi.pin.netName?.trim() ??
          (explicitLabels ? [...explicitLabels][0] : undefined);
        if (!netName || /^\$\d+N\d+$/i.test(netName)) continue;
        if (isGroundNet(netName) || isPowerNetName(netName) || semanticPowerNets.has(netName)) continue;
        const bucketKey = `${gIdx}::${netName}`;
        const entry = groupNetRoots.get(bucketKey) ?? {
          groupIdx: gIdx,
          netName,
          roots: new Set<string>(),
          refs: new Set<string>()
        };
        entry.roots.add(geoRoot);
        entry.refs.add(pi.refPin);
        groupNetRoots.set(bucketKey, entry);
      }
      for (const entry of groupNetRoots.values()) {
        if (entry.roots.size >= 2) {
          const title = spec?.sch.groupTitles?.[entry.groupIdx] ?? `分组#${entry.groupIdx + 1}`;
          lintFindings.push({
            gate: "lint",
            code: "L013",
            severity: "warning",
            message: `原理图 '${sheet.relPath}' 功能组 '${title}' 内信号 '${entry.netName}' 被拆分为 ${entry.roots.size} 段分立导线（${[...entry.refs].sort().join(", ")}）`,
            location: { file: sheet.relPath },
            objects: [entry.netName, ...[...entry.refs].sort()],
            fixHint: "同框局部信号建议优先使用实体导线直连，减少碎片化网络标签"
          });
        }
      }
    }

    // 合并同页显式同名 NetLabel 导线连通分量（仅限同页，确保 E002 / N002 与嘉立创真实网表引擎完全一致）
    for (const name of pairedSameSheetLabelNets) {
      const anchor = firstNodeByExplicitNet.get(name);
      if (!anchor) continue;
      for (const seg of flatSegs) {
        if (seg.netName?.trim() === name) {
          uf.union(anchor, ptKey(sheet.relPath, seg.x1, seg.y1));
        }
      }
    }

    // L001: 常规元件包围盒严格重叠检查（内缩 2 unit 避免共享边界引脚误报）
    for (let i = 0; i < regularComps.length; i += 1) {
      const a = regularComps[i]!;
      for (let j = i + 1; j < regularComps.length; j += 1) {
        const b = regularComps[j]!;
        const overlapX = Math.min(a.bbox.maxX, b.bbox.maxX) - Math.max(a.bbox.minX, b.bbox.minX);
        const overlapY = Math.min(a.bbox.maxY, b.bbox.maxY) - Math.max(a.bbox.minY, b.bbox.minY);
        if (overlapX > 2 && overlapY > 2) {
          lintFindings.push({
            gate: "lint",
            code: "L001",
            severity: "warning",
            message: `原理图元件 '${a.designator}' 与 '${b.designator}' 外框重叠（${roundCoord(overlapX, 1)} × ${roundCoord(overlapY, 1)} units）`,
            location: { file: sheet.relPath, x: b.origin.x, y: b.origin.y, unit: "sheet_10mil" },
            objects: [a.designator, b.designator],
            fixHint: `请拉开 '${a.designator}' 与 '${b.designator}' 之间的间距避免符号与文字遮挡`
          });
        }
      }
    }

    // L002: 导线穿过常规元件内部（严格位于内缩 body 内）
    for (const seg of flatSegs) {
      for (const comp of regularComps) {
        const innerMinX = comp.bbox.minX + 5;
        const innerMaxX = comp.bbox.maxX - 5;
        const innerMinY = comp.bbox.minY + 5;
        const innerMaxY = comp.bbox.maxY - 5;
        if (innerMinX >= innerMaxX || innerMinY >= innerMaxY) continue;
        // 检查正交线段是否严格穿越内部矩形
        const isHoriz = Math.abs(seg.y1 - seg.y2) <= SCH_SNAP_EPS;
        const isVert = Math.abs(seg.x1 - seg.x2) <= SCH_SNAP_EPS;
        let crosses = false;
        if (
          isHoriz &&
          seg.y1 > innerMinY &&
          seg.y1 < innerMaxY &&
          Math.min(seg.x1, seg.x2) < innerMinX &&
          Math.max(seg.x1, seg.x2) > innerMaxX
        ) {
          crosses = true;
        } else if (
          isVert &&
          seg.x1 > innerMinX &&
          seg.x1 < innerMaxX &&
          Math.min(seg.y1, seg.y2) < innerMinY &&
          Math.max(seg.y1, seg.y2) > innerMaxY
        ) {
          crosses = true;
        }
        if (crosses) {
          lintFindings.push({
            gate: "lint",
            code: "L002",
            severity: "warning",
            message: `导线 '${seg.wireId}' 直接穿越元件 '${comp.designator}' 本体区域`,
            location: { file: sheet.relPath, x: comp.origin.x, y: comp.origin.y, unit: "sheet_10mil" },
            objects: [seg.wireId, comp.designator],
            fixHint: `请改用正交绕行导线绕过 '${comp.designator}' 外框，避免视觉误判为相连`
          });
        }
      }
    }
  }

  // L003: PCB 重复位号检查
  for (const pcb of geometry.pcbs) {
    const seen = new Set<string>();
    for (const comp of pcb.components) {
      if (seen.has(comp.designator)) {
        lintFindings.push({
          gate: "lint",
          code: "L003",
          severity: "error",
          message: `PCB '${pcb.relPath}' 存在重复位号 '${comp.designator}'`,
          location: { file: pcb.relPath, x: comp.origin.x, y: comp.origin.y, unit: "pcb_mil" },
          objects: [comp.designator, comp.recordId],
          fixHint: `请移除重复放置的 '${comp.designator}' 或修正位号`
        });
      }
      seen.add(comp.designator);
    }
  }

  // L006–L009: 基于源码记录执行符号本体非空、可见文字/标签碰撞、超长显示名与 A4 图框边界可读性校验
  if (loaded) {
    for (let si = 0; si < loaded.sheets.length; si += 1) {
      const sheet = loaded.sheets[si]!;
      const sheetGeom = geometry.sheets[si];
      const attrIndex = buildAttrIndex(sheet.mainDoc);
      const hasA4Frame = sheetGeom?.components.some((c) => c.kind === "frame") ?? false;
      const regularComps = sheetGeom?.components.filter((c) => c.kind === "component") ?? [];

      interface VisibleLabelBox {
        readonly owner: string;
        readonly text: string;
        readonly kind: "attr" | "wire_net" | "flag";
        readonly x: number;
        readonly y: number;
        readonly minX: number;
        readonly minY: number;
        readonly maxX: number;
        readonly maxY: number;
      }
      const visibleLabels: VisibleLabelBox[] = [];
      const flagNetsOnSheet = new Set<string>();

      for (const rec of sheet.mainDoc.activeList) {
        if (rec.type !== "COMPONENT") continue;
        const role = classifySchComponent(rec, attrIndex, sheet.embeddedDocsByUuid);
        if (role === "frame") continue;

        if (role === "power" || role === "port") {
          const gnet = getAttrString(attrIndex, rec.id, "Global Net Name");
          if (gnet) flagNetsOnSheet.add(gnet);
          const nameAttr = attrIndex.get(rec.id)?.get("Name");
          if (nameAttr && nameAttr.body["valueVisible"] !== false) {
            const val = typeof nameAttr.body["value"] === "string" ? nameAttr.body["value"].trim() : "";
            const ax = typeof nameAttr.body["x"] === "number" ? nameAttr.body["x"] : undefined;
            const ay = typeof nameAttr.body["y"] === "number" ? nameAttr.body["y"] : undefined;
            const align = typeof nameAttr.body["align"] === "string" ? nameAttr.body["align"] : "CENTER_MIDDLE";
            if (val && ax !== undefined && ay !== undefined) {
              visibleLabels.push({
                owner: `FLAG:${gnet ?? val}`,
                text: val,
                kind: "flag",
                x: ax,
                y: ay,
                ...estimateLabelBox(ax, ay, val, align, typeof nameAttr.body["rotation"] === "number" ? nameAttr.body["rotation"] : 0)
              });
            }
          }
          continue;
        }

        const ref = getAttrString(attrIndex, rec.id, "Designator") ?? rec.id;
        const x = typeof rec.body["x"] === "number" ? rec.body["x"] : 0;
        const y = typeof rec.body["y"] === "number" ? rec.body["y"] : 0;

        // L006: 空壳符号拦截
        const symbolUuid = resolveComponentSymbolUuid(rec, attrIndex, sheet.embeddedDocsByUuid);
        if (symbolUuid) {
          const symDoc = sheet.embeddedDocsByUuid.get(symbolUuid);
          if (symDoc) {
            const hasGraphic = symDoc.activeList.some((r) => SYMBOL_GRAPHIC_TYPES.has(r.type));
            if (!hasGraphic) {
              lintFindings.push({
                gate: "lint",
                code: "L006",
                severity: "error",
                message: `原理图元件 '${ref}' 的嵌入式符号缺少本体图形（空壳符号，仅含引脚）`,
                location: { file: sheet.relPath, x, y, unit: "sheet_10mil" },
                objects: [ref, symbolUuid],
                fixHint: `请使用嘉立创客户端官方实例化模式（eda_project_build mode='client'）重新生成 '${ref}' 符号图形`
              });
            }
          }
        }

        // L008: 超长器件显示名拦截（如立创系统库原始多逗号中文物料描述）
        const nameAttr = attrIndex.get(rec.id)?.get("Name");
        const nameVal =
          nameAttr && typeof nameAttr.body["value"] === "string" ? nameAttr.body["value"].trim() : "";
        const nameVisible = nameAttr ? nameAttr.body["valueVisible"] !== false : false;
        if (nameVisible && nameVal && (nameVal.length > 28 || (nameVal.match(/[,，]/g)?.length ?? 0) >= 2)) {
          lintFindings.push({
            gate: "lint",
            code: "L008",
            severity: "warning",
            message: `原理图元件 '${ref}' 显示名过长（${nameVal.length} 字符: '${nameVal.slice(0, 32)}...'），易横向贯穿图纸压字`,
            location: { file: sheet.relPath, x, y, unit: "sheet_10mil" },
            objects: [ref],
            measured: nameVal.length,
            threshold: 28,
            fixHint: `请将 '${ref}' 的 Name 更新为简洁工程值（如 10uH/3A、100k、100nF）`
          });
        }

        // 收集常规元件可见 Designator / Name 文字盒
        for (const attrKey of ["Designator", "Name"] as const) {
          const aRec = attrIndex.get(rec.id)?.get(attrKey);
          if (!aRec || aRec.body["valueVisible"] === false) continue;
          const val = typeof aRec.body["value"] === "string" ? aRec.body["value"].trim() : "";
          const ax = typeof aRec.body["x"] === "number" ? aRec.body["x"] : undefined;
          const ay = typeof aRec.body["y"] === "number" ? aRec.body["y"] : undefined;
          const align = typeof aRec.body["align"] === "string" ? aRec.body["align"] : "CENTER_MIDDLE";
          if (val && ax !== undefined && ay !== undefined) {
            visibleLabels.push({
              owner: ref,
              text: val,
              kind: "attr",
              x: ax,
              y: ay,
              ...estimateLabelBox(ax, ay, val, align, typeof aRec.body["rotation"] === "number" ? aRec.body["rotation"] : 0)
            });
          }
        }
      }

      // 收集可见导线 NET 标签（如与同网旗标同时可见，立刻告警重复打印）
      for (const rec of sheet.mainDoc.activeList) {
        if (rec.type !== "WIRE") continue;
        const netAttr = attrIndex.get(rec.id)?.get("NET") ?? attrIndex.get(rec.id)?.get("Net");
        if (!netAttr || netAttr.body["valueVisible"] !== true) continue;
        const val = typeof netAttr.body["value"] === "string" ? netAttr.body["value"].trim() : "";
        const ax = typeof netAttr.body["x"] === "number" ? netAttr.body["x"] : undefined;
        const ay = typeof netAttr.body["y"] === "number" ? netAttr.body["y"] : undefined;
        if (!val || ax === undefined || ay === undefined) continue;
        if (flagNetsOnSheet.has(val)) {
          lintFindings.push({
            gate: "lint",
            code: "L007",
            severity: "warning",
            message: `原理图 '${sheet.relPath}' 网络 '${val}' 已有电源/地/端口旗标，但导线 '${rec.id}' 仍打印了重复网络标签`,
            location: { file: sheet.relPath, x: ax, y: ay, unit: "sheet_10mil" },
            objects: [val, rec.id],
            fixHint: "带旗标/端口的导线不应重复开启可见 NET 标签，请隐藏导线标签或省略导线 net 属性"
          });
        } else if (isGroundNet(val) || isPowerNetName(val) || semanticPowerNets.has(val)) {
          lintFindings.push({
            gate: "lint",
            code: "L012",
            severity: "warning",
            message: `原理图 '${sheet.relPath}' 电源/地网络 '${val}' 使用了普通可见导线标签，缺少原生 Power/Ground 符号`,
            location: { file: sheet.relPath, x: ax, y: ay, unit: "sheet_10mil" },
            objects: [val, rec.id],
            fixHint: "请为电源轨放置原生向上 Power 符号、为地轨放置原生向下 Ground 符号，并隐藏导线网名文本"
          });
        }
        const align = typeof netAttr.body["align"] === "string" ? netAttr.body["align"] : "CENTER_MIDDLE";
        const rot = typeof netAttr.body["rotation"] === "number" ? netAttr.body["rotation"] : 0;
        visibleLabels.push({
          owner: `WIRE:${rec.id}`,
          text: val,
          kind: "wire_net",
          x: ax,
          y: ay,
          ...estimateLabelBox(ax, ay, val, align, rot)
        });
      }

      // L007a: 可见文字盒两两严重碰撞检测
      for (let i = 0; i < visibleLabels.length; i += 1) {
        const a = visibleLabels[i]!;
        for (let j = i + 1; j < visibleLabels.length; j += 1) {
          const b = visibleLabels[j]!;
          const ox = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
          const oy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
          if (ox > 4 && oy > 3.5) {
            lintFindings.push({
              gate: "lint",
              code: "L007",
              severity: "warning",
              message: `原理图 '${sheet.relPath}' 文字 '${a.text}' (${a.owner}) 与 '${b.text}' (${b.owner}) 发生重叠`,
              location: { file: sheet.relPath, x: a.x, y: a.y, unit: "sheet_10mil" },
              objects: [a.owner, b.owner],
              fixHint: "请微调属性文字坐标或拉开元件与旗标间距，避免丝印/标注叠字不可读"
            });
          }
        }
      }

      // L007b: 可见文字压入元件本体或压到相邻元件本体检测（拦截并联电容间距过窄导致的压邻件）
      for (const lbl of visibleLabels) {
        for (const comp of regularComps) {
          if (lbl.owner === comp.designator) {
            const innerMinX = comp.bbox.minX + 6;
            const innerMaxX = comp.bbox.maxX - 6;
            const innerMinY = comp.bbox.minY + 6;
            const innerMaxY = comp.bbox.maxY - 6;
            if (innerMinX >= innerMaxX || innerMinY >= innerMaxY) continue;
            if (lbl.x > innerMinX && lbl.x < innerMaxX && lbl.y > innerMinY && lbl.y < innerMaxY) {
              lintFindings.push({
                gate: "lint",
                code: "L007",
                severity: "warning",
                message: `原理图 '${sheet.relPath}' 文字 '${lbl.text}' (${lbl.owner}) 压在元件 '${comp.designator}' 本体内部`,
                location: { file: sheet.relPath, x: lbl.x, y: lbl.y, unit: "sheet_10mil" },
                objects: [lbl.owner, comp.designator],
                fixHint: `请将 '${lbl.text}' 移至元件本体外侧清晰空白区`
              });
              break;
            }
          } else {
            const ox = Math.min(lbl.maxX, comp.bbox.maxX) - Math.max(lbl.minX, comp.bbox.minX);
            const oy = Math.min(lbl.maxY, comp.bbox.maxY) - Math.max(lbl.minY, comp.bbox.minY);
            if (ox > 3 && oy > 3) {
              lintFindings.push({
                gate: "lint",
                code: "L007",
                severity: "warning",
                message: `原理图 '${sheet.relPath}' 文字 '${lbl.text}' (${lbl.owner}) 压到相邻元件 '${comp.designator}' 本体/引脚`,
                location: { file: sheet.relPath, x: lbl.x, y: lbl.y, unit: "sheet_10mil" },
                objects: [lbl.owner, comp.designator],
                fixHint: `请增大 '${lbl.owner}' 与 '${comp.designator}' 间距（并联去耦电容建议水平间距 >= 60）`
              });
              break;
            }
          }
        }
      }

      // L007c: 可见元件标注（Designator/Name）压在原理图导线上检测
      for (const lbl of visibleLabels) {
        if (lbl.owner.startsWith("WIRE:")) continue;
        let hitWire = false;
        for (const wire of sheetGeom?.wires ?? []) {
          for (const seg of wire.segments) {
            const segLen = Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y);
            if (segLen < 12) continue;
            const sMinX = Math.min(seg.start.x, seg.end.x);
            const sMaxX = Math.max(seg.start.x, seg.end.x);
            const sMinY = Math.min(seg.start.y, seg.end.y);
            const sMaxY = Math.max(seg.start.y, seg.end.y);
            // 仅在文字核心盒真正被导线横穿（内部缩进 2 单位后仍相交）时报 warning，避免边缘擦碰误报
            const coreMinX = lbl.minX + 2;
            const coreMaxX = lbl.maxX - 2;
            const coreMinY = lbl.minY + 1.5;
            const coreMaxY = lbl.maxY - 1.5;
            if (coreMinX >= coreMaxX || coreMinY >= coreMaxY) continue;
            if (sMaxX > coreMinX && sMinX < coreMaxX && sMaxY > coreMinY && sMinY < coreMaxY) {
              lintFindings.push({
                gate: "lint",
                code: "L007",
                severity: "warning",
                message: `原理图 '${sheet.relPath}' 元件文字 '${lbl.text}' (${lbl.owner}) 压在导线 '${wire.netName ?? wire.recordId}' 上`,
                location: { file: sheet.relPath, x: lbl.x, y: lbl.y, unit: "sheet_10mil" },
                objects: [lbl.owner, wire.netName ?? wire.recordId],
                fixHint: "请平移该属性文字或调整周边元件间距，避免标注压线"
              });
              hitWire = true;
              break;
            }
          }
          if (hitWire) break;
        }
      }

      // L009: A4 图框越界与右下角标题栏禁区检测（A4: 1170×825，标题栏: x>=460, y<=195）
      if (hasA4Frame) {
        for (const comp of regularComps) {
          const outOfFrame =
            comp.bbox.minX < 15 ||
            comp.bbox.maxX > 1155 ||
            comp.bbox.minY < 15 ||
            comp.bbox.maxY > 810;
          const inTitleBlock = comp.bbox.maxX > 460 && comp.bbox.minY < 195;
          if (outOfFrame) {
            lintFindings.push({
              gate: "lint",
              code: "L009",
              severity: "warning",
              message: `原理图元件 '${comp.designator}' (${comp.origin.x}, ${comp.origin.y}) 越出 A4 图框内边界 [15..1155, 15..810]`,
              location: { file: sheet.relPath, x: comp.origin.x, y: comp.origin.y, unit: "sheet_10mil" },
              objects: [comp.designator],
              fixHint: "请将全部元件布局在 A4 图框安全区内（建议 x∈[80,1080], y∈[220,740]）"
            });
          } else if (inTitleBlock) {
            lintFindings.push({
              gate: "lint",
              code: "L009",
              severity: "warning",
              message: `原理图元件 '${comp.designator}' (${comp.origin.x}, ${comp.origin.y}) 侵入 A4 右下角标题栏区域`,
              location: { file: sheet.relPath, x: comp.origin.x, y: comp.origin.y, unit: "sheet_10mil" },
              objects: [comp.designator],
              fixHint: "请将该元件上移至 y >= 220，避开右下角标题栏表格"
            });
          }
        }
      }
    }
  }

  // E005: 跨页同名导线未在所有参与页放置显式端口/电源符号
  for (const [netName, sheets] of wireNamedSheets.entries()) {
    if (sheets.size <= 1) continue;
    const anchored = globalAnchoredSheets.get(netName) ?? new Set<string>();
    for (const sh of sheets) {
      if (!anchored.has(sh)) {
        ercFindings.push({
          gate: "erc",
          code: "E005",
          severity: "error",
          message: `跨页网络 '${netName}' 在图页 '${sh}' 仅存在命名导线，缺少显式端口或全局电源符号`,
          location: { file: sh },
          objects: [netName],
          fixHint: `请在图页 '${sh}' 为网络 '${netName}' 放置 Port-${netName} 或对应电源/地符号`
        });
      }
    }
  }

  // 汇总最终每个连通分量的合并网络名与成员引脚
  const compLabels = new Map<string, Set<string>>();
  for (const [node, labels] of rootNetLabels.entries()) {
    const root = uf.find(node);
    const merged = compLabels.get(root) ?? new Set<string>();
    for (const l of labels) merged.add(l);
    compLabels.set(root, merged);
  }

  const compPins = new Map<string, PinInstance[]>();
  for (const [ref, numbers] of Object.entries(ncPins ?? {})) {
    const known = allPins.filter((item) => item.comp.designator === ref);
    if (!known.length) throw new Error(`ncPins: 原理图中没有位号 '${ref}'`);
    const confirmed = ncPinsByRef.get(ref) ?? new Set<string>();
    for (const number of numbers) {
      const matched = known.filter((item) => item.pin.number === number);
      if (!matched.length) throw new Error(`ncPins: 原理图中没有引脚 '${ref}.${number}'`);
      if (matched.some((item) => item.connected)) {
        throw new Error(`ncPins: 引脚 '${ref}.${number}' 在原理图中已连接`);
      }
      confirmed.add(number);
    }
    ncPinsByRef.set(ref, confirmed);
  }
  for (const pi of allPins) {
    // 无快照时按客户端落盘的器件 ID 和引脚 ID 精确匹配，不能用原生标记掩盖设计要求的连线。
    const isNc = ncPinsByRef.get(pi.comp.designator)?.has(pi.pin.number) || (!spec && pi.nativeNc);
    if (!pi.connected) {
      if (!isNc) {
        ercFindings.push({
          gate: "erc",
          code: "E001",
          severity: "error",
          message: `引脚 '${pi.refPin}' (${pi.pin.name}) 悬空未连接，且未声明在 ncPins 中`,
          location: {
            file: pi.sheetRel,
            x: pi.pin.sheetAt.x,
            y: pi.pin.sheetAt.y,
            unit: "sheet_10mil"
          },
          objects: [pi.refPin],
          fixHint: `请连接 '${pi.refPin}' 到目标网络，或确认有意悬空后在 eda_verify_erc 的 ncPins 中声明`
        });
      }
      continue;
    }
    const root = uf.find(pi.nodeKey);
    const list = compPins.get(root) ?? [];
    list.push(pi);
    compPins.set(root, list);
  }

  // E003: 检查电源轨与地轨短路；E002: 检查单脚网络；构建 ExtractedSchNetlist
  const nets = new Map<string, Set<string>>();
  const pinToNet = new Map<string, string>();
  let anonIdx = 1;

  for (const [root, pinList] of compPins.entries()) {
    const labels = [...(compLabels.get(root) ?? [])];
    const hasGround = labels.some((l) => isGroundNet(l));
    const hasPower = labels.some((l) => isPowerNetName(l));

    if (hasGround && hasPower) {
      const samplePin = pinList[0];
      ercFindings.push({
        gate: "erc",
        code: "E003",
        severity: "error",
        message: `严重电气短路：电源轨与地轨直接连通（合并网络标签: ${labels.join(" <-> ")}）`,
        ...(samplePin
          ? {
              location: {
                file: samplePin.sheetRel,
                x: samplePin.pin.sheetAt.x,
                y: samplePin.pin.sheetAt.y,
                unit: "sheet_10mil" as const
              }
            }
          : {}),
        objects: labels,
        fixHint: "请立即排查导线、电源符号或去耦电容引脚是否误接导致电源与地短路"
      });
    }

    const canonicalName = labels[0] ?? `N$AUTO_${anonIdx++}`;
    if (pinList.length === 1) {
      const lone = pinList[0]!;
      ercFindings.push({
        gate: "erc",
        code: "E002",
        severity: "warning",
        message: `单脚网络 '${canonicalName}' 仅连接了 1 个引脚 '${lone.refPin}'`,
        location: {
          file: lone.sheetRel,
          x: lone.pin.sheetAt.x,
          y: lone.pin.sheetAt.y,
          unit: "sheet_10mil"
        },
        objects: [canonicalName, lone.refPin],
        fixHint: `请核实 '${canonicalName}' 是否漏连对端器件或存在网络名拼写不一致`
      });
    }

    const memberSet = nets.get(canonicalName) ?? new Set<string>();
    for (const p of pinList) {
      memberSet.add(p.refPin);
      pinToNet.set(p.refPin, canonicalName);
    }
    nets.set(canonicalName, memberSet);
  }

  // L010: 常见功率/去耦器件原理图朝向规范检查（功率电感应水平，电源-地去耦电容应竖直）
  for (const sheet of geometry.sheets) {
    for (const comp of sheet.components) {
      if (comp.kind !== "component" || comp.pins.length !== 2) continue;
      const p0 = comp.pins[0]!;
      const p1 = comp.pins[1]!;
      const spanX = Math.abs(p1.sheetAt.x - p0.sheetAt.x);
      const spanY = Math.abs(p1.sheetAt.y - p0.sheetAt.y);
      const isVertical = spanY > spanX + 2;
      const isHorizontal = spanX > spanY + 2;
      const n0 = pinToNet.get(`${comp.designator}.${p0.number}`);
      const n1 = pinToNet.get(`${comp.designator}.${p1.number}`);

      const isInductorDesignator =
        /^L(?:\d|[A-Z_]*\d)/i.test(comp.designator) &&
        !/^(?:LED|LDR|LD\d|LS\d|LCD|LDO)/i.test(comp.designator);
      if (isInductorDesignator && isVertical) {
        lintFindings.push({
          gate: "lint",
          code: "L010",
          severity: "warning",
          message: `功率电感 '${comp.designator}' 在 '${sheet.relPath}' 为竖直摆放，违背主功率路径水平串接习惯`,
          location: { file: sheet.relPath, x: comp.origin.x, y: comp.origin.y, unit: "sheet_10mil" },
          objects: [comp.designator],
          fixHint: `请将 '${comp.designator}' 旋转为水平方向（如 rotation=0°），左接输入/SW、右接输出`
        });
      } else if (/^C(?:\d|[A-Z_]*\d|BOOT|IN|OUT|FF|COMP|DEC)/i.test(comp.designator) && isHorizontal && n0 && n1) {
        const isPowerToGnd =
          (isPowerNetName(n0) && isGroundNet(n1)) ||
          (isPowerNetName(n1) && isGroundNet(n0));
        if (isPowerToGnd) {
          lintFindings.push({
            gate: "lint",
            code: "L010",
            severity: "warning",
            message: `去耦电容 '${comp.designator}' (${n0}/${n1}) 在 '${sheet.relPath}' 为水平摆放，易导致绕元件大环走线`,
            location: { file: sheet.relPath, x: comp.origin.x, y: comp.origin.y, unit: "sheet_10mil" },
            objects: [comp.designator],
            fixHint: `请将 '${comp.designator}' 竖直摆放，使电源脚朝上、地脚朝下`
          });
        }
      }
    }
  }

  return {
    netlist: { nets, pinToNet },
    ercFindings,
    lintFindings
  };
}
