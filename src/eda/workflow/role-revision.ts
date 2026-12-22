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
    fields(value, "projectName schematicTitle pcbTitle sheets board components nets ncPins evidence batteryCharging sch intent pcb", "design");
    fields(value.sch, "place wires flags groups autoWire groupTitles autoPlaceGroups", "design.sch");
  }
}

// 以本角色上一版为基线。只替换已有位号及网络的完整条目，增删拓扑需重新提交。
export function amendProposal(base: Data, delta: Data, layout: boolean): Data {
  fields(delta, layout ? "place autoPlace edgeAccess" : "components nets ncPins evidence sch batteryCharging intent", "patch");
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

// 复审只对比设计数据，不沿用上一位审核者的结论、工具历史或对话。
export function reviewChanges(previous: Data | undefined, current: Data) {
  if (!previous) return undefined;
  const changed = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  const keys = (a: Data, b: Data) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => changed(a[k], b[k]));
  const parts = (v: Data) => Object.fromEntries((Array.isArray(v.components) ? v.components : []).map(p => [String(record(p).ref), p]));
  return { refs: keys(parts(previous), parts(current)), nets: keys(record(previous.nets), record(current.nets)),
    fields: keys(previous, current).filter(k => !["components", "nets"].includes(k)) };
}
