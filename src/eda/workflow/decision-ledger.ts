export type DecisionSource = "user" | "evidence" | "default" | "assumption";

export interface DecisionEntry {
  readonly key: string;
  readonly value: string;
  readonly source: DecisionSource;
  readonly note?: string | undefined;
  readonly reopened?: readonly { readonly from: string; readonly reason: string }[] | undefined;
}

export interface DecisionLedger {
  record(items: readonly { key: string; value: string; source: DecisionSource; note?: string }[]):
    { readonly recorded: string[]; readonly rejected: { key: string; reason: string }[] };
  reopen(key: string, value: string, reason: string): DecisionEntry;
  list(): readonly DecisionEntry[];
  clear(): void;
  render(maxChars: number): string;
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

export function createDecisionLedger(): DecisionLedger {
  const entries = new Map<string, DecisionEntry>();

  return {
    record(items) {
      const recorded: string[] = [];
      const rejected: { key: string; reason: string }[] = [];
      for (const item of items) {
        const key = normalizeKey(item.key);
        const value = item.value.trim();
        if (!key) {
          rejected.push({ key: item.key, reason: "决策 key 不能为空" });
          continue;
        }
        if (!value) {
          rejected.push({ key, reason: "决策 value 不能为空" });
          continue;
        }
        const existing = entries.get(key);
        if (existing) {
          if (existing.value === value) {
            recorded.push(key);
          } else {
            rejected.push({ key, reason: "已冻结，需 reopen 并说明原因" });
          }
          continue;
        }
        const entry: DecisionEntry = {
          key,
          value,
          source: item.source,
          ...(item.note?.trim() ? { note: item.note.trim() } : {})
        };
        entries.set(key, entry);
        recorded.push(key);
      }
      return { recorded, rejected };
    },
    reopen(key, value, reason) {
      const normalizedKey = normalizeKey(key);
      const normalizedValue = value.trim();
      const normalizedReason = reason.trim();
      if (normalizedReason.length < 8) throw new Error("reopen reason 至少需要 8 个字符");
      if (!normalizedKey) throw new Error("决策 key 不能为空");
      if (!normalizedValue) throw new Error("决策 value 不能为空");
      const existing = entries.get(normalizedKey);
      if (!existing) throw new Error(`决策不存在，无法 reopen：${normalizedKey}`);
      const reopened = [
        ...(existing.reopened ?? []),
        { from: existing.value, reason: normalizedReason }
      ];
      const entry: DecisionEntry = {
        ...existing,
        value: normalizedValue,
        reopened
      };
      entries.set(normalizedKey, entry);
      return entry;
    },
    list() {
      return [...entries.values()];
    },
    clear() {
      entries.clear();
    },
    render(maxChars) {
      const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 2000;
      const lines = [...entries.values()].map((entry) =>
        `${entry.key}=${entry.value} (${entry.source})${entry.note ? ` — ${entry.note}` : ""}`
      );
      let text = ["【已冻结决策】", ...lines].join("\n");
      if (text.length > limit) text = `${text.slice(0, Math.max(0, limit - 12))}\n…（已截断）`;
      return text;
    }
  };
}
