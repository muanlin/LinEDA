import { crossSheetPortNets } from "../cli/schematic-ports.ts";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};

export interface SchematicFacts {
  readonly sheetCount: number;
  readonly sameSheetNetLabels: readonly { readonly net: string; readonly sheet: string }[];
  readonly crossSheetNetPorts: readonly { readonly net: string; readonly sheet: string }[];
}

/** 与客户端实例化使用相同的端口分类。这里只描述设计计划，不证明客户端已绘制。 */
export function schematicFacts(design: RecordValue): SchematicFacts {
  const sheets = Array.isArray(design["sheets"]) ? design["sheets"] : [];
  const defaultSheet = typeof sheets[0] === "string" ? sheets[0] : "P1";
  const sheetCount = sheets.length || 1;
  const rawFlags = record(design["sch"])["flags"];
  const flags: { net: string; sheet: string }[] = [];
  for (const raw of Array.isArray(rawFlags) ? rawFlags : []) {
    const f = record(raw);
    if (f["kind"] !== "port" || typeof f["net"] !== "string" || !f["net"]) continue;
    flags.push({ net: f["net"], sheet: typeof f["sheet"] === "string" ? f["sheet"] : defaultSheet });
  }
  const cross = crossSheetPortNets(flags, sheetCount, defaultSheet);
  const unique = [...new Map(flags.map(f => [JSON.stringify([f.net, f.sheet]), f])).values()];
  return {
    sheetCount,
    sameSheetNetLabels: unique.filter(f => !cross.has(f.net)),
    crossSheetNetPorts: unique.filter(f => cross.has(f.net))
  };
}

const electricalFailure = /短路|接反|极性错误|漏接|未接|开路|接错|引脚错误|缺少关键证据|缺失关键证据|(?:缺少|缺失|未连接|未配置).{0,16}(?:TVS|ESD|上拉|下拉|保护电路)|short(?:ed| circuit)?|miswir|unconnected|missing connection/i;

function isDeferredEdge(code: string, ref: string, message: string): boolean {
  if (code !== "PRE009" || !/^[A-Z]+\d+$/i.test(ref)) return false;
  if (!/USB[- ]?C|Type[- ]?C|pcb\.edgeAccess|转\s*PCB|PCB\s*阶段/i.test(message)) return false;
  // 连接核对描述可以保留，任何明确的电气故障仍须阻断。
  const remainder = message;
  return !electricalFailure.test(remainder) &&
    /板边|edgeAccess/i.test(remainder) &&
    /缺少|尚未|未锁定|未设置|未指定|未配置|转\s*PCB|PCB\s*阶段/i.test(remainder) &&
    (/pcb\.edgeAccess|PCB\s*阶段/i.test(remainder) ||
      (/USB[- ]?C|Type[- ]?C/i.test(remainder) && /(?:缺少|尚未|未锁定).*板边/i.test(remainder)));
}

function portStyleEvidence(message: string, facts: SchematicFacts | undefined): string[] {
  if (!facts || !/NetPort|网络端口|同页端口|菱形/i.test(message) ||
      electricalFailure.test(message) || /跨页.*(?:断|缺|错)|网表.*(?:错误|不一致)|引脚|极性/i.test(message)) return [];
  const known = new Set(facts.sameSheetNetLabels.map(f => f.net));
  const cross = new Set(facts.crossSheetNetPorts.map(f => f.net));
  // 审核列出的网络必须都能由计划中的同页标签证实。
  const list = /(?:kind\s*=\s*port\s*的|同页网络\s*[:：]|网络\s*[:：])\s*([A-Za-z0-9_$][A-Za-z0-9_$,，、\s]*?)(?:等|[。；;]|$)/i.exec(message)?.[1];
  const names = list?.split(/[,，、\s]+/).filter(Boolean) ??
    [...new Set([...known, ...cross].filter(net =>
      message.split(/[^A-Za-z0-9_$]+/).includes(net)))];
  if (!names.length || names.some(net => !known.has(net) || cross.has(net))) return [];
  return names;
}

export function reviewIssues(issues: readonly unknown[], schematic: boolean, facts?: SchematicFacts): {
  blockers: string[]; deferred: string[]; suggestions: string[];
} {
  const result = { blockers: [] as string[], deferred: [] as string[], suggestions: [] as string[] };
  for (const raw of issues) {
    const legacy = typeof raw === "string";
    const issue = record(raw);
    const text = legacy ? raw : [issue["code"], issue["ref"], issue["message"]]
      .filter((v): v is string => typeof v === "string").join(" ");
    if (!legacy && (typeof issue["message"] !== "string" || !issue["message"].trim() ||
        !["blocker", "suggestion", "deferred"].includes(String(issue["severity"])))) {
      result.blockers.push("审核问题格式无效");
      continue;
    }
    const code = legacy ? /^\s*([A-Z][A-Z0-9_]+)\b/i.exec(text)?.[1]?.toUpperCase() ?? "" :
      typeof issue["code"] === "string" ? issue["code"].toUpperCase() : "";
    const ref = legacy ? /^\s*[A-Z][A-Z0-9_]+[:：]?\s+([A-Z]+\d+)\b/i.exec(text)?.[1] ?? "" :
      typeof issue["ref"] === "string" ? issue["ref"] : "";
    const severity = legacy ? undefined : issue["severity"];
    const hasOwnership = !legacy && (issue["owner"] !== undefined || issue["blockingStage"] !== undefined);
    const layoutOwned = issue["owner"] === "layout-designer" && issue["blockingStage"] === "layout";
    const structuredEdge = !legacy && severity === "deferred" && code === "PRE009" &&
      /^[A-Z]+\d+$/i.test(ref) && layoutOwned && !electricalFailure.test(text);
    if (schematic && severity !== "blocker" &&
        (structuredEdge || (!hasOwnership && isDeferredEdge(code, ref, text)))) {
      result.deferred.push("PCB必验 " + ref + " 板边锁定及朝向 pcb.edgeAccess");
    } else if (schematic && !hasOwnership && severity !== "blocker" && (code === "SCH_NETPORT" || code === "SCH004") &&
        portStyleEvidence(text, facts).length) {
      result.suggestions.push(text + "；按实例化计划，同页网络使用 NetLabel，请在客户端复核实际图元。");
    } else if (severity === "suggestion" && !electricalFailure.test(text) &&
        !["PRE009", "SCH_NETPORT", "SCH004"].includes(code)) {
      result.suggestions.push(text);
    } else result.blockers.push(text.trim() || "空白审核意见");
  }
  return result;
}

export function issueSignature(issues: readonly string[]): string {
  const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, " ").trim();
  return [...new Set(issues.map(issue => {
    const pair = /^\s*([A-Z][A-Z0-9_-]{2,})[:：]?\s+([A-Z]+\d+(?:\.\d+)?)(?=\s|[:：,，]|$)/i.exec(issue);
    if (!pair) return normalize(issue);
    const rest = issue.slice(pair[0].length);
    const pins = rest.match(/\b[A-Z]+\d+\.\d+\b/gi) ?? [];
    const measurements = rest.match(/\d+(?:\.\d+)?\s*(?:mil|mm|mA|mV|V|Ω|%)(?![a-z])/gi) ?? [];
    return [pair[1] ?? "", pair[2] ?? "", ...pins, ...measurements].map(normalize).join("|");
  }))].sort().join("\n");
}
