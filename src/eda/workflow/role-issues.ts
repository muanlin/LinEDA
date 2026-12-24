import { crossSheetPortNets } from "../cli/schematic-ports.ts";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};

export interface ReviewBlocker {
  id: string;
  stage: "schematic" | "layout";
  code: string;
  ref: string;
  message: string;
  revision: number;
}

// 只有独立复审能够关闭问题。旧版纯文字意见仍要求同阶段完整复审。
export class ReviewLedger {
  private readonly open = new Map<string, ReviewBlocker>();

  constructor(initial: readonly ReviewBlocker[] = []) {
    for (const issue of initial) this.open.set(issue.id, issue);
  }

  list() { return [...this.open.values()]; }

  review(stage: ReviewBlocker["stage"], revision: number, blockers: string[], raw: unknown[], approved: boolean, resolutions: unknown) {
    const closed: { id: string; evidence: string }[] = [];
    const prior = this.list().filter(i => i.stage === stage);
    const addressed = Array.isArray(resolutions) ? resolutions.map(record) : [];
    for (const issue of prior) {
      const proof = addressed.find(r => r.id === issue.id)?.evidence;
      if (typeof proof === "string" && proof.trim() && !blockers.includes(issue.message)) {
        closed.push({ id: issue.id, evidence: proof.trim() });
        this.open.delete(issue.id);
      } else if (approved && !issue.code) this.open.delete(issue.id);
    }
    for (const [index, message] of blockers.entries()) {
      const detail = raw.map(record).find(r => typeof r.message === "string" && message.endsWith(r.message));
      const code = typeof detail?.code === "string" && detail.code.trim() ? detail.code : detail ? "review" : "";
      const ref = typeof detail?.ref === "string" ? detail.ref : "";
      const old = prior.find(i => i.message === message);
      let id = old?.id ?? stage + "-" + revision + "-" + (index + 1);
      while (!old && this.open.has(id)) id += "-new";
      this.open.set(id, { id, stage, code, ref, message, revision });
    }
    return { closed, remaining: this.list().filter(i => i.stage === stage) };
  }
}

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
// 排除否定语境（如“已确认非断路/短路”“未发现短路”）以及预防/丝印提示语境（如“标正负极防接反”“以免短路”），避免将非阻断建议误升为 blocker。
const negatedElectricalPhrase = /(?:非|无|未见|未发现|排除|不存在|不是|防|防止|避免|以免|预防|降低|减少|not\s+(?:a\s+)?|no\s+|prevent\s+|avoid\s+)(?:真实|误)?(?:断路|开路|短路|接反|极性错误|漏接|未接|接错|引脚错误|short(?:ed| circuit)?|miswir(?:ed|ing)?|unconnected)(?:[/、与和或](?:真实|误)?(?:断路|开路|短路|接反|极性错误|漏接|未接|接错|引脚错误|short(?:ed| circuit)?))*/gi;
function hasElectricalFailure(text: string): boolean {
  return electricalFailure.test(text.replace(negatedElectricalPhrase, ""));
}

function parseEdgeRefs(ref: string): string[] {
  const parts = ref.split(/[,，、/\s]+/).map(s => s.trim()).filter(Boolean);
  return parts.length && parts.every(part => /^[A-Z]+\d+$/i.test(part)) ? [...new Set(parts)] : [];
}

function isDeferredEdge(code: string, ref: string, message: string): boolean {
  if (code !== "PRE009" || !parseEdgeRefs(ref).length) return false;
  if (!/USB[- ]?C|Type[- ]?C|pcb\.edgeAccess|转\s*PCB|PCB\s*阶段|交\s*PCB/i.test(message)) return false;
  // 连接核对描述可以保留，任何明确的电气故障仍须阻断。
  const remainder = message;
  return !hasElectricalFailure(remainder) &&
    /板边|edgeAccess/i.test(remainder) &&
    /缺少|尚未|未锁定|未设置|未指定|未配置|未定义|转\s*PCB|PCB\s*阶段|交\s*PCB/i.test(remainder) &&
    (/pcb\.edgeAccess|PCB\s*阶段|交\s*PCB/i.test(remainder) ||
      (/USB[- ]?C|Type[- ]?C/i.test(remainder) && /(?:缺少|尚未|未锁定).*板边/i.test(remainder)));
}

function portStyleEvidence(message: string, facts: SchematicFacts | undefined): string[] {
  if (!facts || !/NetPort|网络端口|同页端口|菱形/i.test(message) ||
      hasElectricalFailure(message) || /跨页.*(?:断|缺|错)|网表.*(?:错误|不一致)|引脚|极性/i.test(message)) return [];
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
    const ref = legacy ? /^\s*[A-Z][A-Z0-9_]+[:：]?\s+([A-Z]+\d+(?:[,，、/]\s*[A-Z]+\d+)*)\b/i.exec(text)?.[1] ?? "" :
      typeof issue["ref"] === "string" ? issue["ref"] : "";
    const edgeRefs = parseEdgeRefs(ref);
    const severity = legacy ? undefined : issue["severity"];
    const hasOwnership = !legacy && (issue["owner"] !== undefined || issue["blockingStage"] !== undefined);
    const layoutOwned = issue["owner"] === "layout-designer" && issue["blockingStage"] === "layout";
    const structuredEdge = !legacy && severity === "deferred" && code === "PRE009" &&
      edgeRefs.length > 0 && layoutOwned && !hasElectricalFailure(text);
    const nonBlockingCode = !["PRE009", "SCH_NETPORT", "SCH004"].includes(code);
    if (schematic && severity !== "blocker" &&
        (structuredEdge || (!hasOwnership && isDeferredEdge(code, ref, text)))) {
      for (const edgeRef of edgeRefs) {
        result.deferred.push("PCB必验 " + edgeRef + " 板边锁定及朝向 pcb.edgeAccess");
      }
    } else if (schematic && !hasOwnership && severity !== "blocker" && (code === "SCH_NETPORT" || code === "SCH004") &&
        portStyleEvidence(text, facts).length) {
      result.suggestions.push(text + "；按实例化计划，同页网络使用 NetLabel，请在客户端复核实际图元。");
    } else if ((severity === "suggestion" || (!schematic && severity === "deferred")) &&
        !hasElectricalFailure(text) && nonBlockingCode) {
      // PCB 阶段已无后续设计阶段：非 PRE009 的 deferred（如 D011 铺铜孤岛目视、I011 充电温升实测、3D 外壳复核）与 suggestion 均属交付人工复核/建议，不得强行升格为阻断死循环。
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
