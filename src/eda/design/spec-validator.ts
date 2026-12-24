/**
 * LinEDA - 结构化设计规范 (DesignSpec) 运行时校验器 (spec-validator)
 *
 * 严格按 `unknown` 对外部 JSON / Tool 参数执行全量结构校验，零 `any`，
 * 并提供常见电子元件数值简写解析（如 `4k7`、`5.1k`、`100nF`、`10u`）。
 */

import type {
  BoundingBox2D,
  DesignBoardSpec,
  DesignComponentSpec,
  DesignElectricalLdoSpec,
  DesignElectricalSpec,
  DesignIntentRule,
  DesignPadSpec,
  DesignPcbAutoPlaceOptions,
  EdaPcbTrackRuleSpec,
  DesignPcbPlaceSpec,
  DesignPcbTrackSpec,
  DesignPcbViaSpec,
  DesignPinSpec,
  DesignSchFlagSpec,
  DesignSchGroupBoxSpec,
  DesignSchPlaceSpec,
  DesignSchWireSpec,
  DesignSpec
} from "../contracts/eda.ts";

export function parseTrackRules(raw: unknown): EdaPcbTrackRuleSpec[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("trackRules 需要非空数组");
  const used = new Set<string>();
  const ruleNames = new Set<string>();
  return raw.map((entry: unknown) => {
    if (typeof entry !== "object" || !entry || Array.isArray(entry)) throw new Error("线宽规则必须是对象");
    const { name, nets, minMil, defaultMil } = entry as Record<string, unknown>;
    if (Array.isArray(nets) && !nets.length) throw new Error("线宽规则的 nets 不可为空，请省略未指定网络的规则组");
    if (typeof name !== "string" || !name.trim() || !Array.isArray(nets) || !nets.length ||
        typeof minMil !== "number" || !Number.isFinite(minMil) || minMil <= 0 ||
        typeof defaultMil !== "number" || !Number.isFinite(defaultMil) || defaultMil < minMil) {
      throw new Error("每条线宽规则需 name、nets 和 0 < minMil ≤ defaultMil");
    }
    const key = name.trim().toUpperCase();
    if (ruleNames.has(key)) throw new Error(`线宽规则名重复：${name}`);
    ruleNames.add(key);
    const validatedNets = nets.map((net: unknown) => {
      if (typeof net !== "string" || !net.trim()) throw new Error("线宽规则需非空网络名");
      const canonical = net.trim().toUpperCase();
      if (used.has(canonical)) throw new Error(`网络 ${net} 已属于另一条线宽规则`);
      used.add(canonical);
      return net.trim();
    });
    return { name: name.trim(), nets: validatedNets, minMil, defaultMil };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reqString(obj: Record<string, unknown>, key: string, ctx: string): string {
  const val = obj[key];
  if (typeof val !== "string" || val.trim() === "") {
    throw new Error(`${ctx}.${key} 必须是非空字符串`);
  }
  return val.trim();
}

function optString(obj: Record<string, unknown>, key: string, ctx: string): string | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string") {
    throw new Error(`${ctx}.${key} 必须是字符串`);
  }
  const trimmed = val.trim();
  return trimmed === "" ? undefined : trimmed;
}

function reqNumber(obj: Record<string, unknown>, key: string, ctx: string): number {
  const val = obj[key];
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`${ctx}.${key} 必须是有限数字`);
  }
  return val;
}

function optNumber(obj: Record<string, unknown>, key: string, ctx: string): number | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`${ctx}.${key} 必须是有限数字`);
  }
  return val;
}

function parsePoints(raw: unknown, ctx: string): readonly (readonly [number, number])[] {
  if (!Array.isArray(raw) || raw.length < 2) {
    throw new Error(`${ctx} 必须是至少包含 2 个坐标点 [x, y] 的数组`);
  }
  const out: [number, number][] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const pt = raw[i];
    if (
      !Array.isArray(pt) ||
      pt.length !== 2 ||
      typeof pt[0] !== "number" ||
      !Number.isFinite(pt[0]) ||
      typeof pt[1] !== "number" ||
      !Number.isFinite(pt[1])
    ) {
      throw new Error(`${ctx}[${i}] 必须是二元有限数字坐标 [x, y]`);
    }
    out.push([pt[0], pt[1]]);
  }
  return out;
}

function parseCustomPins(raw: unknown, ctx: string): readonly DesignPinSpec[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${ctx}.customPins 必须是非空数组`);
  }
  return raw.map((item, idx) => {
    const sub = `${ctx}.customPins[${idx}]`;
    if (!isRecord(item)) throw new Error(`${sub} 必须是对象`);
    const rotation = optNumber(item, "rotation", sub);
    const length = optNumber(item, "length", sub);
    return {
      number: reqString(item, "number", sub),
      name: reqString(item, "name", sub),
      x: reqNumber(item, "x", sub),
      y: reqNumber(item, "y", sub),
      ...(rotation !== undefined ? { rotation } : {}),
      ...(length !== undefined ? { length } : {})
    };
  });
}

function parseCustomPads(raw: unknown, ctx: string): readonly DesignPadSpec[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${ctx}.customPads 必须是非空数组`);
  }
  return raw.map((item, idx) => {
    const sub = `${ctx}.customPads[${idx}]`;
    if (!isRecord(item)) throw new Error(`${sub} 必须是对象`);
    const layerId = optNumber(item, "layerId", sub);
    const padAngleDeg = optNumber(item, "padAngleDeg", sub);
    const holeDiameter = optNumber(item, "holeDiameter", sub);
    const shapeRaw = optString(item, "shape", sub);
    if (
      shapeRaw !== undefined &&
      shapeRaw !== "RECT" &&
      shapeRaw !== "OVAL" &&
      shapeRaw !== "ELLIPSE" &&
      shapeRaw !== "POLYGON"
    ) {
      throw new Error(`${sub}.shape 仅支持 RECT | OVAL | ELLIPSE | POLYGON`);
    }
    return {
      number: reqString(item, "number", sub),
      x: reqNumber(item, "x", sub),
      y: reqNumber(item, "y", sub),
      width: reqNumber(item, "width", sub),
      height: reqNumber(item, "height", sub),
      ...(padAngleDeg !== undefined && padAngleDeg !== 0 ? { padAngleDeg } : {}),
      ...(layerId !== undefined ? { layerId } : {}),
      ...(holeDiameter !== undefined ? { holeDiameter } : {}),
      ...(shapeRaw !== undefined ? { shape: shapeRaw } : {})
    };
  });
}

/**
 * 解析电子元件标称值简写（如 `5.1k`、`4k7`、`100nF`、`10u`、`1M`、`470R`、`5.1kΩ 0603`），返回 SI 基本单位数值。
 * 无法解析时返回 `undefined`。
 */
export function parseEngineeringValue(raw: string): number | undefined {
  const suffixScale: Readonly<Record<string, number>> = {
    p: 1e-12,
    n: 1e-9,
    u: 1e-6,
    µ: 1e-6,
    μ: 1e-6,
    m: 1e-3,
    r: 1,
    k: 1e3,
    M: 1e6,
    G: 1e9
  };

  const parseToken = (token: string, requireUnitOrPrefix: boolean): number | undefined => {
    const hasUnit = /(Ω|ohm|ohms|f|h|v|a)$/i.test(token);
    const cleaned = token.replace(/(Ω|ohm|ohms|f|h|v|a)$/i, "").trim();

    // 欧式简写，例如 4k7 / 5R1 / 2M2 / 100n
    const infixMatch = /^(\d+)([pnuµμmRrKkMG])(\d+)$/.exec(cleaned);
    if (infixMatch) {
      const intPart = infixMatch[1]!;
      const unitKey = infixMatch[2]!;
      const fracPart = infixMatch[3]!;
      const scale = suffixScale[unitKey] ?? suffixScale[unitKey.toLowerCase()];
      if (scale === undefined) return undefined;
      return Number(`${intPart}.${fracPart}`) * scale;
    }

    const stdMatch = /^(\d+(?:\.\d+)?)([pnuµμmRrKkMG])?$/.exec(cleaned);
    if (stdMatch) {
      const num = Number(stdMatch[1]!);
      const unitKey = stdMatch[2];
      if (!unitKey) {
        if (requireUnitOrPrefix && !hasUnit) return undefined;
        return Number.isFinite(num) ? num : undefined;
      }
      const scale = suffixScale[unitKey] ?? suffixScale[unitKey.toLowerCase()];
      if (scale === undefined) return undefined;
      return num * scale;
    }
    return undefined;
  };

  const trimmed = raw.trim();
  const direct = parseToken(trimmed, false);
  if (direct !== undefined) return direct;

  // 允许标称值后附带封装/精度/耐压等附加说明（如 "5.1kΩ 0603"、"100nF 16V X7R 0603"、"100 Ω 0603"），
  // 但首段必须带显式单位或量级前缀，避免把裸封装码（如 "0603 5.1kΩ"）误解析为阻值。
  const normalized = trimmed.replace(/^(\d+(?:\.\d+)?)\s*(Ω|ohm|ohms|[pnuµμmRrKkMG](?:Ω|ohm|ohms|F|H|V|A)?)(?=\s|$)/i, "$1$2");
  const firstToken = normalized.split(/\s+/)[0];
  if (firstToken && firstToken !== trimmed) {
    return parseToken(firstToken, true);
  }
  return undefined;
}

/** 运行时校验并规整外部传入的 `DesignSpec` */
export function validateDesignSpec(raw: unknown): DesignSpec {
  if (!isRecord(raw)) {
    throw new Error("DesignSpec 必须是 JSON 对象");
  }

  const projectName = reqString(raw, "projectName", "design");
  if (/[\\/:*?"<>|]/.test(projectName)) {
    throw new Error(`design.projectName 包含非法文件名字符: '${projectName}'`);
  }
  const schematicTitle = optString(raw, "schematicTitle", "design");
  const pcbTitle = optString(raw, "pcbTitle", "design");

  let sheets: readonly string[] | undefined;
  if (raw["sheets"] !== undefined) {
    if (!Array.isArray(raw["sheets"]) || raw["sheets"].length === 0) {
      throw new Error("design.sheets 必须是非空字符串数组");
    }
    sheets = raw["sheets"].map((s, idx) => {
      if (typeof s !== "string" || s.trim() === "") {
        throw new Error(`design.sheets[${idx}] 必须是非空字符串`);
      }
      return s.trim();
    });
  }

  // board
  if (!isRecord(raw["board"])) {
    throw new Error("design.board 必须是对象");
  }
  const b = raw["board"];
  const widthMm = reqNumber(b, "widthMm", "design.board");
  const heightMm = reqNumber(b, "heightMm", "design.board");
  if (widthMm <= 0 || heightMm <= 0) {
    throw new Error("design.board.widthMm 与 heightMm 必须大于 0");
  }
  const cornerRadiusMm = optNumber(b, "cornerRadiusMm", "design.board");
  if (cornerRadiusMm !== undefined && (cornerRadiusMm < 0 || cornerRadiusMm * 2 > Math.min(widthMm, heightMm))) {
    throw new Error("design.board.cornerRadiusMm 必须在 0 至板框短边一半之间");
  }
  const layersRaw = optNumber(b, "layers", "design.board");
  if (
    layersRaw !== undefined &&
    layersRaw !== 2 &&
    layersRaw !== 4 &&
    layersRaw !== 6 &&
    layersRaw !== 8
  ) {
    throw new Error("design.board.layers 仅支持 2、4、6 或 8");
  }
  const originXMil = optNumber(b, "originXMil", "design.board");
  const originYMil = optNumber(b, "originYMil", "design.board");
  const board: DesignBoardSpec = {
    widthMm,
    heightMm,
    ...(cornerRadiusMm !== undefined ? { cornerRadiusMm } : {}),
    ...(layersRaw !== undefined ? { layers: layersRaw } : {}),
    ...(originXMil !== undefined ? { originXMil } : {}),
    ...(originYMil !== undefined ? { originYMil } : {})
  };

  // components
  if (!Array.isArray(raw["components"]) || raw["components"].length === 0) {
    throw new Error("design.components 必须是非空数组");
  }
  const seenRefs = new Set<string>();
  const parsedComponents: DesignComponentSpec[] = raw["components"].map((item, idx) => {
    const ctx = `design.components[${idx}]`;
    if (!isRecord(item)) throw new Error(`${ctx} 必须是对象`);
    const ref = reqString(item, "ref", ctx);
    if (seenRefs.has(ref)) {
      throw new Error(`${ctx}.ref 位号重复: '${ref}'`);
    }
    seenRefs.add(ref);
    const lcsc = optString(item, "lcsc", ctx);
    const device = optString(item, "device", ctx);
    const libraryValue = optString(item, "libraryValue", ctx);
    const voltageRating = optString(item, "voltageRating", ctx);
    const lifecycleRaw = optString(item, "lifecycle", ctx);
    const lifecycle =
      lifecycleRaw === "flagged" || lifecycleRaw === "unreported" || lifecycleRaw === "unknown"
        ? lifecycleRaw
        : undefined;
    const stockRaw = optNumber(item, "stock", ctx);
    const stock = stockRaw !== undefined && stockRaw >= 0 ? stockRaw : undefined;
    let ncPins: readonly string[] | undefined;
    if (item["ncPins"] !== undefined) {
      if (!Array.isArray(item["ncPins"])) throw new Error(`${ctx}.ncPins 必须是字符串数组`);
      ncPins = item["ncPins"].map((p, pi) => {
        if (typeof p !== "string" && typeof p !== "number") {
          throw new Error(`${ctx}.ncPins[${pi}] 必须是引脚编号字符串`);
        }
        return String(p).trim();
      });
    }
    const customPins = parseCustomPins(item["customPins"], ctx);
    const customPads = parseCustomPads(item["customPads"], ctx);
    const readBox = (key: "symbolBBox" | "footprintBBox"): BoundingBox2D | undefined => {
      const raw = item[key];
      if (raw === undefined) return undefined;
      const field = `${ctx}.${key}`;
      if (!isRecord(raw)) throw new Error(`${field} 必须是包围盒对象`);
      const box = {
        minX: reqNumber(raw, "minX", field), minY: reqNumber(raw, "minY", field),
        maxX: reqNumber(raw, "maxX", field), maxY: reqNumber(raw, "maxY", field)
      };
      if (box.minX > box.maxX || box.minY > box.maxY) throw new Error(`${field} 最小坐标不能大于最大坐标`);
      return box;
    };
    const symbolBBox = readBox("symbolBBox");
    const footprintBBox = readBox("footprintBBox");
    return {
      ref,
      value: reqString(item, "value", ctx),
      symbol: reqString(item, "symbol", ctx),
      footprint: reqString(item, "footprint", ctx),
      ...(lcsc !== undefined ? { lcsc } : {}),
      ...(device !== undefined ? { device } : {}),
      ...(libraryValue !== undefined ? { libraryValue } : {}),
      ...(voltageRating !== undefined ? { voltageRating } : {}),
      ...(lifecycle !== undefined ? { lifecycle } : {}),
      ...(stock !== undefined ? { stock } : {}),
      ...(ncPins !== undefined ? { ncPins } : {}),
      ...(customPins !== undefined ? { customPins } : {}),
      ...(customPads !== undefined ? { customPads } : {}),
      ...(symbolBBox ? { symbolBBox } : {}),
      ...(footprintBBox ? { footprintBBox } : {})
    };
  });

  // 顶层 ncPins 语法糖：{ 位号: [引脚编号] }，合并进组件级 ncPins，
  // 避免声明被静默丢弃导致 PRE010 反复报错（引脚编号字符串，数字自动转字符串）
  const topLevelNc = new Map<string, readonly string[]>();
  if (raw["ncPins"] !== undefined) {
    if (!isRecord(raw["ncPins"])) {
      throw new Error('design.ncPins 必须是 { 位号: [引脚编号字符串] } 对象，例如 {"U2":["6"]}');
    }
    for (const [ref, pins] of Object.entries(raw["ncPins"])) {
      const ctx = `design.ncPins['${ref}']`;
      if (!seenRefs.has(ref)) {
        throw new Error(`${ctx} 位号 '${ref}' 未在 design.components 中定义`);
      }
      if (!Array.isArray(pins) || pins.length === 0) {
        throw new Error(`${ctx} 必须是非空引脚编号数组`);
      }
      topLevelNc.set(ref, pins.map((p, pi) => {
        if (typeof p !== "string" && typeof p !== "number") {
          throw new Error(`${ctx}[${pi}] 必须是引脚编号字符串或数字`);
        }
        const trimmed = String(p).trim();
        if (trimmed === "") throw new Error(`${ctx}[${pi}] 引脚编号不能为空`);
        return trimmed;
      }));
    }
  }
  const components: DesignComponentSpec[] = parsedComponents.map((comp) => {
    const extra = topLevelNc.get(comp.ref);
    if (!extra) return comp;
    const merged = [...new Set([...(comp.ncPins ?? []), ...extra])];
    return { ...comp, ncPins: merged };
  });

  // nets
  if (!isRecord(raw["nets"])) {
    throw new Error("design.nets 必须是 { netName: ['REF.PIN', ...] } 对象");
  }
  const nets: Record<string, readonly string[]> = {};
  for (const [netName, members] of Object.entries(raw["nets"])) {
    const trimmedNet = netName.trim();
    if (trimmedNet === "") throw new Error("design.nets 包含空网络名");
    if (!Array.isArray(members)) {
      throw new Error(`design.nets['${trimmedNet}'] 必须是字符串数组`);
    }
    nets[trimmedNet] = members.map((m, idx) => {
      if (typeof m !== "string" || !m.includes(".")) {
        throw new Error(`design.nets['${trimmedNet}'][${idx}] 必须是 'REF.PIN' 格式`);
      }
      return m.trim();
    });
  }
  const rawEvidence = raw["evidence"];
  if (rawEvidence !== undefined && !Array.isArray(rawEvidence)) {
    throw new Error("design.evidence 必须是数组");
  }
  const evidence = rawEvidence?.map((entry: unknown, index) => {
    const ctx = `design.evidence[${index}]`;
    if (!isRecord(entry)) throw new Error(`${ctx} 必须是对象`);
    const ref = reqString(entry, "ref", ctx);
    const sourceUrl = reqString(entry, "sourceUrl", ctx);
    if (!components.some((part) => part.ref === ref) ||
        !URL.canParse(sourceUrl) || new URL(sourceUrl).protocol !== "https:") {
      throw new Error(`${ctx} 需要已声明的器件位号和 HTTPS 资料地址`);
    }
    return { ref, sourceUrl, locator: reqString(entry, "locator", ctx), finding: reqString(entry, "finding", ctx) };
  });

  // sch
  if (!isRecord(raw["sch"])) {
    throw new Error("design.sch 必须是对象");
  }
  const schRaw = raw["sch"];
  const groupInput = schRaw["autoPlaceGroups"];
  let autoPlaceGroups: readonly (readonly string[])[] | undefined;
  if (groupInput !== undefined) {
    if (!Array.isArray(groupInput) || groupInput.length === 0) {
      throw new Error("design.sch.autoPlaceGroups 必须是非空位号分组数组");
    }
    const grouped = new Set<string>();
    autoPlaceGroups = groupInput.map((group: unknown, index) => {
      if (!Array.isArray(group) || group.length === 0) {
        throw new Error(`design.sch.autoPlaceGroups[${index}] 必须是非空位号数组`);
      }
      return group.map((ref: unknown) => {
        if (typeof ref !== "string" || !components.some((part) => part.ref === ref)) {
          throw new Error(
            `design.sch.autoPlaceGroups 包含未知位号 '${String(ref)}'（分组内只能使用 design.components 中已定义的位号：${components.map((part) => part.ref).join(", ")}）`
          );
        }
        if (grouped.has(ref)) {
          throw new Error(`design.sch.autoPlaceGroups 包含重复位号 '${ref}'（每个位号只能出现在一个分组中）`);
        }
        grouped.add(ref);
        return ref;
      });
    });
  }
  const titles = schRaw["groupTitles"];
  let groupTitles: string[] | undefined;
  if (titles !== undefined) {
    if (!autoPlaceGroups || !Array.isArray(titles) || titles.length !== autoPlaceGroups.length ||
        titles.some((title: unknown) => typeof title !== "string" || !title.trim())) {
      throw new Error("design.sch.groupTitles 需要与 autoPlaceGroups 一一对应的非空标题");
    }
    groupTitles = titles.map((title: string) => title.trim());
  }
  const autoWire = typeof schRaw["autoWire"] === "boolean" ? schRaw["autoWire"] : undefined;
  const schPlaceInput = schRaw["place"] === undefined && (autoPlaceGroups || autoWire === true) ? [] : schRaw["place"];
  if (!Array.isArray(schPlaceInput)) {
    throw new Error("design.sch.place 必须是数组（若需自动排版，请设置 sch.autoWire: true 或提供 sch.autoPlaceGroups）");
  }
  const schPlace: DesignSchPlaceSpec[] = schPlaceInput.map((item, idx) => {
    const ctx = `design.sch.place[${idx}]`;
    if (!isRecord(item)) throw new Error(`${ctx} 必须是对象`);
    const sheet = optString(item, "sheet", ctx);
    const rotation = optNumber(item, "rotation", ctx);
    const isMirror = typeof item["isMirror"] === "boolean" ? item["isMirror"] : undefined;
    return {
      ref: reqString(item, "ref", ctx),
      ...(sheet !== undefined ? { sheet } : {}),
      x: reqNumber(item, "x", ctx),
      y: reqNumber(item, "y", ctx),
      ...(rotation !== undefined ? { rotation } : {}),
      ...(isMirror !== undefined ? { isMirror } : {})
    };
  });

  let schWires: DesignSchWireSpec[] = [];
  if (schRaw["wires"] === undefined) {
    if (autoWire !== true) {
      throw new Error("design.sch.wires 必须是数组（若需自动布线请显式设置 sch.autoWire: true）");
    }
  } else if (!Array.isArray(schRaw["wires"])) {
    throw new Error("design.sch.wires 必须是数组");
  } else {
    schWires = schRaw["wires"].map((item, idx) => {
      const ctx = `design.sch.wires[${idx}]`;
      if (!isRecord(item)) throw new Error(`${ctx} 必须是对象`);
      const sheet = optString(item, "sheet", ctx);
      const net = optString(item, "net", ctx);
      return {
        ...(sheet !== undefined ? { sheet } : {}),
        ...(net !== undefined ? { net } : {}),
        points: parsePoints(item["points"], `${ctx}.points`)
      };
    });
  }

  let schFlags: readonly DesignSchFlagSpec[] | undefined;
  if (schRaw["flags"] !== undefined) {
    if (!Array.isArray(schRaw["flags"])) throw new Error("design.sch.flags 必须是数组");
    schFlags = schRaw["flags"].map((item, idx) => {
      const ctx = `design.sch.flags[${idx}]`;
      if (!isRecord(item)) throw new Error(`${ctx} 必须是对象`);
      const kind = reqString(item, "kind", ctx);
      if (kind !== "power" && kind !== "ground" && kind !== "port") {
        throw new Error(`${ctx}.kind 仅支持 power | ground | port`);
      }
      const sheet = optString(item, "sheet", ctx);
      const rotation = optNumber(item, "rotation", ctx);
      return {
        ...(sheet !== undefined ? { sheet } : {}),
        net: reqString(item, "net", ctx),
        kind,
        x: reqNumber(item, "x", ctx),
        y: reqNumber(item, "y", ctx),
        ...(rotation !== undefined ? { rotation } : {})
      };
    });
  }

  let schGroups: readonly DesignSchGroupBoxSpec[] | undefined;
  if (schRaw["groups"] !== undefined) {
    if (!Array.isArray(schRaw["groups"])) throw new Error("design.sch.groups 必须是数组");
    schGroups = schRaw["groups"].map((item, idx) => {
      const ctx = `design.sch.groups[${idx}]`;
      if (!isRecord(item)) throw new Error(`${ctx} 必须是对象`);
      const sheet = optString(item, "sheet", ctx);
      const width = reqNumber(item, "width", ctx);
      const height = reqNumber(item, "height", ctx);
      if (width <= 0 || height <= 0) {
        throw new Error(`${ctx}.width 与 height 必须大于 0`);
      }
      return {
        ...(sheet !== undefined ? { sheet } : {}),
        title: reqString(item, "title", ctx),
        x: reqNumber(item, "x", ctx),
        y: reqNumber(item, "y", ctx),
        width,
        height
      };
    });
  }

  // pcb (optional)
  let pcb: DesignSpec["pcb"];
  if (raw["pcb"] !== undefined) {
    if (!isRecord(raw["pcb"])) throw new Error("design.pcb 必须是对象");
    const pcbRaw = raw["pcb"];
    let edgeAccess: NonNullable<DesignSpec["pcb"]>["edgeAccess"];
    if (pcbRaw["edgeAccess"] !== undefined) {
      if (!Array.isArray(pcbRaw["edgeAccess"])) throw new Error("design.pcb.edgeAccess 必须是数组");
      const seenAccess = new Set<string>();
      edgeAccess = pcbRaw["edgeAccess"].map((entry: unknown, index) => {
        const ctx = `design.pcb.edgeAccess[${index}]`;
        if (!isRecord(entry)) throw new Error(`${ctx} 必须是对象`);
        const ref = reqString(entry, "ref", ctx);
        const edge = reqString(entry, "edge", ctx);
        if (seenAccess.has(ref)) throw new Error(`${ctx} 同一位号 ${ref} 只能声明一个板边约束`);
        seenAccess.add(ref);
        if (edge !== "left" && edge !== "right" && edge !== "top" && edge !== "bottom") {
          throw new Error(`${ctx} 的 edge 必须是 left、right、top 或 bottom`);
        }
        const missingFields: string[] = [];
        const checkFinite = (key: "maxInsetMil" | "mouthXMil" | "mouthYMil" | "outwardAngle"): number => {
          const val = entry[key];
          if (typeof val !== "number" || !Number.isFinite(val)) {
            missingFields.push(key);
            return Number.NaN;
          }
          return val;
        };
        const maxInsetMil = checkFinite("maxInsetMil");
        const mouthXMil = checkFinite("mouthXMil");
        const mouthYMil = checkFinite("mouthYMil");
        const outwardAngle = checkFinite("outwardAngle");
        if (missingFields.length) {
          throw new Error(
            `${ctx}（${ref}）缺少或无效数值字段：${missingFields.join("、")}。edgeAccess 仅用于带物理插口面的侧插板边连接器，且必须同时提供有限数字 mouthXMil、mouthYMil、outwardAngle、maxInsetMil；普通开关或无侧插口器件请勿列入 edgeAccess，改用 pcb.place 锁定坐标`
          );
        }
        if (maxInsetMil < 0 || !components.some((part) => part.ref === ref)) {
          throw new Error(`${ctx} 需要有效位号及非负 maxInsetMil`);
        }
        return { ref, edge, maxInsetMil, mouthXMil, mouthYMil, outwardAngle };
      });
    }
    let autoPlace: boolean | DesignPcbAutoPlaceOptions | undefined;
    if (typeof pcbRaw["autoPlace"] === "boolean") {
      autoPlace = pcbRaw["autoPlace"];
    } else if (isRecord(pcbRaw["autoPlace"])) {
      const placement = pcbRaw["autoPlace"];
      const marginMil = optNumber(placement, "marginMil", "design.pcb.autoPlace");
      const clearanceMil = optNumber(placement, "clearanceMil", "design.pcb.autoPlace");
      const trialRoute = placement["trialRoute"];
      const compactBoard = placement["compactBoard"];
      const emitterArrayStyle = placement["emitterArrayStyle"];
      const trackRules = placement["trackRules"] === undefined ? undefined : parseTrackRules(placement["trackRules"]);
      const routeClearanceMil = optNumber(placement, "routeClearanceMil", "design.pcb.autoPlace");
      if (routeClearanceMil !== undefined && routeClearanceMil <= 0) throw new Error("routeClearanceMil 必须大于零");
      if (trialRoute !== undefined && typeof trialRoute !== "boolean") throw new Error("trialRoute 必须是布尔值");
      if (compactBoard !== undefined && typeof compactBoard !== "boolean") throw new Error("compactBoard 必须是布尔值");
      if (emitterArrayStyle !== undefined && emitterArrayStyle !== "row" && emitterArrayStyle !== "ring") {
        throw new Error("emitterArrayStyle 必须是 row 或 ring");
      }
      const rawProximity = placement["proximity"];
      if (rawProximity !== undefined && !Array.isArray(rawProximity)) {
        throw new Error("design.pcb.autoPlace.proximity 必须是数组");
      }
      const proximity = rawProximity?.map((entry: unknown, index) => {
        const ctx = `design.pcb.autoPlace.proximity[${index}]`;
        if (!isRecord(entry)) throw new Error(`${ctx} 必须是对象`);
        const ref = reqString(entry, "ref", ctx);
        const nearRef = reqString(entry, "nearRef", ctx);
        const maxDistanceMil = reqNumber(entry, "maxDistanceMil", ctx);
        if (ref === nearRef || ![ref, nearRef].every((name) => components.some((part) => part.ref === name)) ||
            maxDistanceMil <= 0) {
          throw new Error(`${ctx} 需要两个不同的有效位号及大于零的 maxDistanceMil`);
        }
        const pin = optString(entry, "pin", ctx);
        const nearPin = optString(entry, "nearPin", ctx);
        if (Boolean(pin) !== Boolean(nearPin)) throw new Error(`${ctx} 的 pin 和 nearPin 必须成对填写`);
        return { ref, nearRef, maxDistanceMil, pin, nearPin };
      });
      autoPlace = {
        ...(trialRoute ? { trialRoute } : {}),
        ...(compactBoard !== undefined ? { compactBoard } : {}),
        ...(emitterArrayStyle !== undefined ? { emitterArrayStyle } : {}),
        ...(trackRules ? { trackRules } : {}),
        ...(routeClearanceMil !== undefined ? { routeClearanceMil } : {}),
        ...(marginMil !== undefined ? { marginMil } : {}),
        ...(clearanceMil !== undefined ? { clearanceMil } : {}),
        ...(proximity !== undefined ? { proximity } : {})
      };
    } else if (pcbRaw["autoPlace"] !== undefined) {
      throw new Error("design.pcb.autoPlace 必须是布尔值或 { marginMil?, clearanceMil? } 对象");
    }

    let pcbPlace: DesignPcbPlaceSpec[] = [];
    if (pcbRaw["place"] === undefined) {
      if (!autoPlace) {
        throw new Error("design.pcb.place 必须是数组（若需自动布局请显式设置 pcb.autoPlace: true）");
      }
    } else if (!Array.isArray(pcbRaw["place"])) {
      throw new Error("design.pcb.place 必须是数组");
    } else {
      pcbPlace = pcbRaw["place"].map((item, idx) => {
        const ctx = `design.pcb.place[${idx}]`;
        if (!isRecord(item)) throw new Error(`${ctx} 必须是对象`);
        const angle = optNumber(item, "angle", ctx);
        const layer = optString(item, "layer", ctx);
        if (layer !== undefined && layer !== "top" && layer !== "bottom") {
          throw new Error(`${ctx}.layer 仅支持 top | bottom`);
        }
        const locked = typeof item["locked"] === "boolean" ? item["locked"] : undefined;
        return {
          ref: reqString(item, "ref", ctx),
          xMil: reqNumber(item, "xMil", ctx),
          yMil: reqNumber(item, "yMil", ctx),
          ...(angle !== undefined ? { angle } : {}),
          ...(layer !== undefined ? { layer } : {}),
          ...(locked !== undefined ? { locked } : {})
        };
      });
    }

    let tracks: readonly DesignPcbTrackSpec[] | undefined;
    if (pcbRaw["tracks"] !== undefined) {
      if (!Array.isArray(pcbRaw["tracks"])) throw new Error("design.pcb.tracks 必须是数组");
      tracks = pcbRaw["tracks"].map((item, idx) => {
        const ctx = `design.pcb.tracks[${idx}]`;
        if (!isRecord(item)) throw new Error(`${ctx} 必须是对象`);
        const layerRaw = item["layer"];
        if (layerRaw !== "top" && layerRaw !== "bottom" && typeof layerRaw !== "number") {
          throw new Error(`${ctx}.layer 必须是 'top' | 'bottom' 或数字层号`);
        }
        const locked = typeof item["locked"] === "boolean" ? item["locked"] : undefined;
        return {
          net: reqString(item, "net", ctx),
          layer: layerRaw,
          widthMil: reqNumber(item, "widthMil", ctx),
          points: parsePoints(item["points"], `${ctx}.points`),
          ...(locked !== undefined ? { locked } : {})
        };
      });
    }

    let vias: readonly DesignPcbViaSpec[] | undefined;
    if (pcbRaw["vias"] !== undefined) {
      if (!Array.isArray(pcbRaw["vias"])) throw new Error("design.pcb.vias 必须是数组");
      vias = pcbRaw["vias"].map((item, idx) => {
        const ctx = `design.pcb.vias[${idx}]`;
        if (!isRecord(item)) throw new Error(`${ctx} 必须是对象`);
        const locked = typeof item["locked"] === "boolean" ? item["locked"] : undefined;
        return {
          net: reqString(item, "net", ctx),
          xMil: reqNumber(item, "xMil", ctx),
          yMil: reqNumber(item, "yMil", ctx),
          holeMil: reqNumber(item, "holeMil", ctx),
          diameterMil: reqNumber(item, "diameterMil", ctx),
          ...(locked !== undefined ? { locked } : {})
        };
      });
    }

    pcb = {
      place: pcbPlace,
      ...(edgeAccess !== undefined ? { edgeAccess } : {}),
      ...(tracks !== undefined ? { tracks } : {}),
      ...(vias !== undefined ? { vias } : {}),
      ...(autoPlace !== undefined ? { autoPlace } : {})
    };
  }

  // intent (optional)
  let intent: readonly DesignIntentRule[] | undefined;
  if (raw["intent"] !== undefined) {
    if (!Array.isArray(raw["intent"])) throw new Error("design.intent 必须是数组");
    intent = raw["intent"].map((item, idx) => {
      const ctx = `design.intent[${idx}]`;
      if (!isRecord(item)) throw new Error(`${ctx} 必须是对象`);
      const kind = reqString(item, "kind", ctx).toLowerCase().replace(/-/g, "_");
      if (
        kind !== "usb_c_cc" &&
        kind !== "ldo_decoupling" &&
        kind !== "voltage_divider" &&
        kind !== "led_current_limit" &&
        kind !== "diff_pair" &&
        kind !== "buck_converter"
      ) {
        throw new Error(
          `${ctx}.kind 不受支持: '${kind}'（仅支持 usb_c_cc | ldo_decoupling | voltage_divider | led_current_limit | diff_pair | buck_converter）`
        );
      }
      if (!Array.isArray(item["refs"])) throw new Error(`${ctx}.refs 必须是字符串数组`);
      const refs = item["refs"].map((r, ri) => {
        if (typeof r !== "string" || r.trim() === "") {
          throw new Error(`${ctx}.refs[${ri}] 必须是非空字符串`);
        }
        return r.trim();
      });
      let params: Record<string, string | number | boolean> | undefined;
      if (item["params"] !== undefined) {
        if (!isRecord(item["params"])) throw new Error(`${ctx}.params 必须是对象`);
        params = {};
        for (const [pk, pv] of Object.entries(item["params"])) {
          if (typeof pv === "string" || typeof pv === "number" || typeof pv === "boolean") {
            params[pk] = pv;
          }
        }
      }
      return {
        kind,
        description: reqString(item, "description", ctx),
        refs,
        ...(params !== undefined ? { params } : {})
      };
    });
  }

  let batteryCharging: DesignSpec["batteryCharging"];
  const rawCharging = raw["batteryCharging"];
  if (rawCharging !== undefined) {
    const ctx = "design.batteryCharging";
    if (!isRecord(rawCharging)) throw new Error(`${ctx} 必须是对象`);
    const chargerRef = reqString(rawCharging, "chargerRef", ctx);
    const cellMaxChargeVoltage = reqNumber(rawCharging, "cellMaxChargeVoltage", ctx);
    const cellMaxChargeCurrentMa = reqNumber(rawCharging, "cellMaxChargeCurrentMa", ctx);
    const usbInputLimitMa = reqNumber(rawCharging, "usbInputLimitMa", ctx);
    if (!components.some((comp) => comp.ref === chargerRef) ||
        [cellMaxChargeVoltage, cellMaxChargeCurrentMa, usbInputLimitMa].some((value) => value <= 0)) {
      throw new Error(`${ctx} 需要有效充电器位号、电芯电压、电芯电流和 USB 输入预算`);
    }
    batteryCharging = { chargerRef, cellMaxChargeVoltage, cellMaxChargeCurrentMa, usbInputLimitMa };
  }

  let electrical: DesignElectricalSpec | undefined;
  const rawElectrical = raw["electrical"];
  if (rawElectrical !== undefined) {
    const ctx = "design.electrical";
    if (!isRecord(rawElectrical)) throw new Error(`${ctx} 必须是对象`);
    const optBool = (obj: Record<string, unknown>, key: string, subCtx: string): boolean | undefined => {
      const v = obj[key];
      if (v === undefined) return undefined;
      if (typeof v !== "boolean") throw new Error(`${subCtx}.${key} 必须是布尔值`);
      return v;
    };
    const optPosNum = (
      obj: Record<string, unknown>,
      key: string,
      subCtx: string,
      allowZero = false
    ): number | undefined => {
      const v = optNumber(obj, key, subCtx);
      if (v === undefined) return undefined;
      if (allowZero ? v < 0 : v <= 0) {
        throw new Error(`${subCtx}.${key} 必须是${allowZero ? "非负" : "正"}有限数值`);
      }
      return v;
    };

    let usb: DesignElectricalSpec["usb"];
    if (rawElectrical["usb"] !== undefined) {
      const uCtx = `${ctx}.usb`;
      if (!isRecord(rawElectrical["usb"])) throw new Error(`${uCtx} 必须是对象`);
      const u = rawElectrical["usb"];
      const noChargeOnPC = optBool(u, "noChargeOnPC", uCtx);
      const reversible = optBool(u, "reversible", uCtx);
      const voltageV = optPosNum(u, "voltageV", uCtx);
      const pcLimitMa = optPosNum(u, "pcLimitMa", uCtx);
      const chargerLimitMa = optPosNum(u, "chargerLimitMa", uCtx);
      const systemMa = optPosNum(u, "systemMa", uCtx, true);
      const vbusNet = optString(u, "vbusNet", uCtx);
      usb = {
        ...(noChargeOnPC !== undefined ? { noChargeOnPC } : {}),
        ...(reversible !== undefined ? { reversible } : {}),
        ...(voltageV !== undefined ? { voltageV } : {}),
        ...(pcLimitMa !== undefined ? { pcLimitMa } : {}),
        ...(chargerLimitMa !== undefined ? { chargerLimitMa } : {}),
        ...(systemMa !== undefined ? { systemMa } : {}),
        ...(vbusNet !== undefined ? { vbusNet } : {})
      };
    }

    let battery: DesignElectricalSpec["battery"];
    if (rawElectrical["battery"] !== undefined) {
      const bCtx = `${ctx}.battery`;
      if (!isRecord(rawElectrical["battery"])) throw new Error(`${bCtx} 必须是对象`);
      const b = rawElectrical["battery"];
      const chargeMa = optPosNum(b, "chargeMa", bCtx);
      const chargeV = optPosNum(b, "chargeV", bCtx);
      const minV = optPosNum(b, "minV", bCtx);
      const ccMinV = optPosNum(b, "ccMinV", bCtx);
      const maxChargeMa = optPosNum(b, "maxChargeMa", bCtx);
      const requireTemp = optBool(b, "requireTemp", bCtx);
      if (minV !== undefined && ccMinV !== undefined && minV > ccMinV) {
        throw new Error(`${bCtx}.minV 不能大于 ccMinV`);
      }
      battery = {
        ...(chargeMa !== undefined ? { chargeMa } : {}),
        ...(chargeV !== undefined ? { chargeV } : {}),
        ...(minV !== undefined ? { minV } : {}),
        ...(ccMinV !== undefined ? { ccMinV } : {}),
        ...(maxChargeMa !== undefined ? { maxChargeMa } : {}),
        ...(requireTemp !== undefined ? { requireTemp } : {})
      };
    }

    let ldos: readonly DesignElectricalLdoSpec[] | undefined;
    if (rawElectrical["ldos"] !== undefined) {
      if (!Array.isArray(rawElectrical["ldos"])) throw new Error(`${ctx}.ldos 必须是数组`);
      const seenRefs = new Set<string>();
      ldos = rawElectrical["ldos"].map((item, idx) => {
        const lCtx = `${ctx}.ldos[${idx}]`;
        if (!isRecord(item)) throw new Error(`${lCtx} 必须是对象`);
        const ref = reqString(item, "ref", lCtx);
        if (seenRefs.has(ref)) throw new Error(`${lCtx}.ref 重复声明：${ref}`);
        seenRefs.add(ref);
        const vinPin = reqString(item, "vinPin", lCtx);
        const voutPin = reqString(item, "voutPin", lCtx);
        if (vinPin === voutPin) throw new Error(`${lCtx} 的 vinPin 与 voutPin 不能相同`);
        const vinMinV = reqNumber(item, "vinMinV", lCtx);
        const vinMaxV = reqNumber(item, "vinMaxV", lCtx);
        const voutV = reqNumber(item, "voutV", lCtx);
        const ratedMa = reqNumber(item, "ratedMa", lCtx);
        const dropoutV = reqNumber(item, "dropoutV", lCtx);
        const peakMa = reqNumber(item, "peakMa", lCtx);
        const limitW = reqNumber(item, "limitW", lCtx);
        if (vinMinV <= 0 || vinMaxV < vinMinV || voutV <= 0 || ratedMa <= 0 || dropoutV < 0 || peakMa <= 0 || limitW <= 0) {
          throw new Error(`${lCtx} 电压、电流、压差与功耗限值范围无效`);
        }
        return {
          ref,
          source: reqString(item, "source", lCtx),
          vinPin,
          voutPin,
          vinMinV,
          vinMaxV,
          voutV,
          ratedMa,
          dropoutV,
          peakMa,
          limitW
        };
      });
    }

    electrical = {
      ...(usb !== undefined ? { usb } : {}),
      ...(battery !== undefined ? { battery } : {}),
      ...(ldos !== undefined ? { ldos } : {})
    };
  }
  return {
    projectName,
    ...(schematicTitle !== undefined ? { schematicTitle } : {}),
    ...(pcbTitle !== undefined ? { pcbTitle } : {}),
    ...(sheets !== undefined ? { sheets } : {}),
    board,
    components,
    nets,
    ...(evidence !== undefined ? { evidence } : {}),
    ...(batteryCharging ? { batteryCharging } : {}),
    ...(electrical !== undefined ? { electrical } : {}),
    sch: {
      place: schPlace,
      wires: schWires,
      ...(schFlags !== undefined ? { flags: schFlags } : {}),
      ...(schGroups !== undefined ? { groups: schGroups } : {}),
      ...(autoWire !== undefined ? { autoWire } : {}),
      ...(groupTitles ? { groupTitles } : {}),
      ...(autoPlaceGroups !== undefined ? { autoPlaceGroups } : {})
    },
    ...(pcb !== undefined ? { pcb } : {}),
    ...(intent !== undefined ? { intent } : {})
  };
}
