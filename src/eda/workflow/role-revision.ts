import { isDeepStrictEqual } from "node:util";
import { normalizeAngleDeg } from "../eprj3/units.ts";

type Data = Record<string, unknown>;

function record(value: unknown): Data {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
}

function fields(value: unknown, allowed: string, path: string): void {
  const keys = allowed.split(" ");
  const invalid = Object.keys(record(value)).filter(key => !keys.includes(key));
  if (invalid.length) throw new Error(path + " 不支持字段 " + invalid.join(",") + "。允许 " + allowed);
}

export function checkRoleFields(value: Data, layout: boolean) {
  if (layout) {
    fields(value, "autoPlace edgeAccess place tracks vias", "pcb");
    fields(value.autoPlace, "marginMil clearanceMil trialRoute compactBoard emitterArrayStyle trackRules routeClearanceMil proximity", "pcb.autoPlace");
  } else {
    fields(value, "projectName schematicTitle pcbTitle sheets schematicOnly board components nets ncPins evidence batteryCharging electrical sch intent pcb", "design");
    fields(value.sch, "place wires flags groups autoWire groupTitles autoPlaceGroups", "design.sch");
  }
}

// 板框尺寸属于布局草稿。层数、坐标系与圆角保留原理图交接值。
export function amendLayoutBoard(board: Data, size: Data): Data {
  fields(size, "widthMm heightMm", "board");
  if (!Object.keys(size).length || Object.values(size).some(v => typeof v !== "number" || !Number.isFinite(v) || v <= 0)) {
    throw new Error("布局 board 只允许正数 widthMm、heightMm，单位 mm");
  }
  const next = { ...board, ...size };
  if (typeof next.cornerRadiusMm === "number" && next.cornerRadiusMm * 2 > Math.min(Number(next.widthMm), Number(next.heightMm))) {
    throw new Error("板框短边不能小于已定圆角直径");
  }
  return next;
}

// 尺寸可调时，从交接尺寸到扩板上限做有界采样。试布结果不保证随面积单调变化。
export function compactBoards(initial: Data, limit: Data): Data[] {
  const w = Number(initial.widthMm), h = Number(initial.heightMm);
  const dw = Number(limit.widthMm) - w, dh = Number(limit.heightMm) - h;
  if (!(dw >= 0 && dh >= 0 && dw + dh > 0)) return [limit];
  const steps = Math.min(6, Math.ceil(Math.max(dw, dh)));
  const boards = [initial];
  for (let i = 1; i < steps; i++) {
    const widthMm = Math.min(Number(limit.widthMm), Math.ceil(w + dw * i / steps));
    const heightMm = Math.min(Number(limit.heightMm), Math.ceil(h + dh * i / steps));
    if (widthMm !== limit.widthMm || heightMm !== limit.heightMm) boards.push({ ...limit, widthMm, heightMm });
  }
  return [...boards, limit];
}

// 以本角色上一版为基线。只替换已有位号及网络的完整条目，增删拓扑需重新提交。
export function amendProposal(base: Data, delta: Data, layout: boolean): Data {
  fields(delta, layout ? "place autoPlace edgeAccess" : "components nets ncPins evidence sch batteryCharging electrical intent", "patch");
  if (Object.hasOwn(delta, "intent") && (!Array.isArray(delta.intent) || !delta.intent.length ||
      delta.intent.some(item => typeof record(item).kind !== "string"))) {
    throw new Error("patch.intent 需要完整的结构化规则数组，不可清空规则或改为文字");
  }
  if (!Object.keys(delta).length) throw new Error("patch 不能为空");
  const result = { ...base, ...delta };
  if (delta.components !== undefined) {
    if (!Array.isArray(delta.components) || !Array.isArray(base.components)) throw new Error("components 需提供完整器件数组");
    const parts = [...base.components];
    const seen = new Set<string>();
    for (const part of delta.components) {
      const ref = record(part).ref;
      const index = parts.findIndex(p => record(p).ref === ref);
      if (typeof ref !== "string" || index < 0 || seen.has(ref)) throw new Error("patch 位号未知或重复");
      seen.add(ref);
      parts[index] = part;
    }
    result.components = parts;
  }
  for (const key of ["nets", "sch", "autoPlace"]) {
    if (delta[key] === undefined) continue;
    const changes = record(delta[key]);
    if (!Object.keys(changes).length) throw new Error(key + " 需要非空对象");
    if (key === "nets" && Object.keys(changes).some(n => !Object.hasOwn(record(base.nets), n))) {
      throw new Error("新增网络需重新提交完整设计");
    }
    result[key] = { ...record(base[key]), ...changes };
  }
  return result;
}

export function moduleSummary(design: Data) {
  const sch = record(design.sch);
  const titles = Array.isArray(sch.groupTitles) ? sch.groupTitles : [];
  const parts = Array.isArray(design.components) ? design.components.map(record) : [];
  const groups = Array.isArray(sch.autoPlaceGroups) ? sch.autoPlaceGroups : [];
  return {
    components: parts.length, nets: Object.keys(record(design.nets)).length,
    modules: groups.length ? groups.map((refs, i) => ({ title: titles[i], refs })) : [{ refs: parts.map(p => p.ref) }],
    devices: parts.filter(p => !/^[RCL]\d+$/.test(String(p.ref))).map(p => [p.ref, p.value])
  };
}

export function releasablePlacements(pcb: Data) {
  const edges = new Set(Array.isArray(pcb.edgeAccess) ? pcb.edgeAccess.map(p => record(p).ref) : []);
  return Array.isArray(pcb.place) ? pcb.place.map(record).flatMap(p =>
    typeof p.ref === "string" && p.source === "designer" && !edges.has(p.ref) ? [p.ref] : []) : [];
}

// 只吸收已回读的落点。铜线和过孔仍留在实板快照，另建候选必须重新布线。
export function rebaseLayout(pcb: Data, snapshot: Data, moved: readonly string[]) {
  if (!Array.isArray(snapshot.components)) return;
  const places = new Map<string, Data>();
  if (Array.isArray(pcb.place)) for (const item of pcb.place.map(record)) {
    if (typeof item.ref === "string") places.set(item.ref, item);
  }
  // 由 autoPlace 依据 edgeAccess 自动求解并锁定的板边接口不强行写回 pcb.place，
  // 以免将其固化为显式机械落点并锁死后续审核触发的 replan_layout（其位置仍受 edgeAccess 与 changedEdgePlacements 保护）。
  const edges = new Set(Array.isArray(pcb.edgeAccess) ? pcb.edgeAccess.map(p => record(p).ref) : []);
  for (const part of snapshot.components.map(record)) {
    if (typeof part.ref !== "string") continue;
    const previous = places.get(part.ref);
    if (!previous && edges.has(part.ref)) continue;
    if (!previous && !moved.includes(part.ref) && part.locked !== true) continue;
    const { x, y } = record(part.origin);
    if (typeof x !== "number" || typeof y !== "number" || typeof part.angle !== "number") continue;
    const source = part.locked === true ? "mechanical" : previous ? previous.source : "designer";
    const layer = part.layerId === 2 ? "bottom" : part.layerId === 1 ? "top" : previous?.layer;
    if (previous && source !== "designer" && (
        Math.hypot(Number(previous.xMil) - x, Number(previous.yMil) - y) > 0.05 ||
        Math.abs(normalizeAngleDeg(part.angle - Number(previous.angle ?? 0) + 180) - 180) > 0.1 ||
        (layer === "bottom") !== (previous.layer === "bottom"))) throw new Error(part.ref + " 固定落点与回读不一致");
    places.set(part.ref, { ...previous, ref: part.ref, xMil: x, yMil: y, angle: part.angle, locked: true,
      ...(source ? { source } : {}), ...(layer ? { layer } : {}) });
  }
  pcb.place = [...places.values()];
}

// 对已建板的通用修订保留机械和电气基线。锁定接口的变更另走有机械依据的复核流程。
export function reviseLayout(board: Data, pcb: Data, patch: Data) {
  const { board: size, release = [], ...delta } = patch;
  const movable = new Set(releasablePlacements(pcb));
  if (!Array.isArray(release) || release.some(ref => typeof ref !== "string" || !movable.has(ref))) {
    throw new Error("release 仅允许释放设计者自主落点，不可解除接口、用户、机械或未知来源的锁定");
  }
  if (release.length && delta.place === undefined && Array.isArray(pcb.place)) {
    delta.place = pcb.place.filter(p => !release.includes(record(p).ref));
  }
  const nextBoard = size === undefined ? board : amendLayoutBoard(board, record(size));
  const next = Object.keys(delta).length ? amendProposal(pcb, delta, true) : pcb;
  checkRoleFields(next, true);
  const auto = record(next.autoPlace), before = record(pcb.autoPlace);
  if (!isDeepStrictEqual(pcb.edgeAccess, next.edgeAccess) || !isDeepStrictEqual(before.trackRules, auto.trackRules) ||
      before.trialRoute !== auto.trialRoute) throw new Error("不得替换板边、线宽或试布规则");
  for (const key of ["clearanceMil", "routeClearanceMil", "marginMil"]) {
    if (typeof before[key] === "number" && !(typeof auto[key] === "number" && auto[key] >= before[key])) {
      throw new Error("不得放宽 " + key);
    }
  }
  const retained = (items: unknown, value: unknown) => Array.isArray(items) && items.some(item => isDeepStrictEqual(item, value));
  if (Array.isArray(before.proximity) && before.proximity.some(item => !retained(auto.proximity, item))) {
    throw new Error("须保留已有邻近约束");
  }
  if (Array.isArray(pcb.place) && pcb.place.some(item => !release.includes(record(item).ref) && !retained(next.place, item))) {
    throw new Error("须保留显式固定的位置与方向");
  }
  if (isDeepStrictEqual(nextBoard, board) && isDeepStrictEqual(next, pcb)) throw new Error("方案没有实质变化");
  return { board: nextBoard, pcb: next };
}

// 复审只对比设计数据，不沿用上一位审核者的结论、工具历史或对话。
export function reviewChanges(previous: Data | undefined, current: Data) {
  if (!previous) return undefined;
  const changed = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  const keys = (a: Data, b: Data) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => changed(a[k], b[k]));
  const parts = (v: Data) => Object.fromEntries((Array.isArray(v.components) ? v.components : []).map(p => [String(record(p).ref), p]));
  return { refs: keys(parts(previous), parts(current)), nets: keys(record(previous.nets), record(current.nets)),
    fields: keys(previous, current).filter(k => !["components", "nets"].includes(k)) };
}
