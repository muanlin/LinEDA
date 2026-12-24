/**
 * LinEDA - 本地只读工程复盘与审核制料号经验库 (retrospective-memory)
 *
 * 借鉴「基线快照 → 人工改图只读对比 → 待审假设隔离 → 人工批准后按料号/工程召回」纪律：
 * 1. 绝不自动修改规则、锁或验收状态，绝不联网上传或微调模型；
 * 2. 对比人工改图前后快照时明确区分新增/消失/残留检查项，防止误把删件或改名当成修复；
 * 3. 未经用户明确批准（`userConfirmed: true` + 非空 `advice` + 非空 `evidence`）的观察仅存放在
 *    隔离的 `hypotheses` 中，绝不进入 `recall` 提醒；
 * 4. 跨工程按立创料号（`code:Cxxxxx`）批准提醒时，强校验该料号确实存在于本次复盘工程快照中。
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  DesignSpec,
  EdaVerifyReport,
  Eprj3GeometryReport
} from "../contracts/eda.ts";
import { roundCoord } from "../eprj3/units.ts";

const LCSC_CODE_RE = /^C\d+$/i;

export interface RetrospectiveIdentity {
  readonly projectName: string;
  readonly sheets: readonly string[];
  readonly pcbs: readonly string[];
}

export interface NormalizedRetrospectiveSnapshot {
  readonly version: 1;
  readonly kind: "project";
  readonly identity: RetrospectiveIdentity;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly issues: readonly string[];
  readonly codes: readonly string[];
}

export interface RetrospectiveDiffChange {
  readonly item: string;
  readonly category: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface RetrospectiveDiffReport {
  readonly summary: readonly string[];
  readonly countsByCategory: Readonly<Record<string, number>>;
  readonly changes: readonly RetrospectiveDiffChange[];
  readonly addedIssues: readonly string[];
  readonly disappearedIssues: readonly string[];
  readonly remainingIssues: readonly string[];
  readonly candidateHypotheses: readonly string[];
}

export interface RetrospectiveCaseRecord {
  readonly id: string;
  readonly baseSampleId: string;
  readonly latestSampleId: string;
  readonly projectName: string;
  readonly identityHash: string;
  readonly report: RetrospectiveDiffReport;
  readonly createdAt: string;
}

export interface RetrospectiveHypothesisRecord {
  readonly caseId: string;
  readonly note: string;
  readonly createdAt: string;
}

export interface RetrospectiveReviewRecord {
  readonly id: number;
  readonly caseId: string;
  readonly scope: string;
  readonly advice: string;
  readonly evidence: string;
  readonly active: boolean;
  readonly createdAt: string;
  readonly revokedAt?: string | undefined;
}

export interface RetrospectiveRecallResult {
  readonly disclaimer: string;
  readonly reminders: readonly RetrospectiveReviewRecord[];
}

interface StoredMemoryDatabase {
  readonly version: 1;
  readonly nextReviewId: number;
  readonly samples: Record<string, NormalizedRetrospectiveSnapshot>;
  readonly cases: Record<string, RetrospectiveCaseRecord>;
  readonly hypotheses: RetrospectiveHypothesisRecord[];
  readonly reviews: RetrospectiveReviewRecord[];
}

export interface RetrospectiveMemoryStore {
  readonly dbPath: string;
  capture(
    snapshot: NormalizedRetrospectiveSnapshot,
    baseSampleId?: string
  ): Promise<{
    readonly sampleId: string;
    readonly caseId: string;
    readonly baseSampleId: string;
    readonly report: RetrospectiveDiffReport;
  }>;
  findLatestSampleForProject(projectName: string): Promise<string | undefined>;
  addHypothesis(caseId: string, note: string): Promise<{ readonly caseId: string; readonly status: "pending_review" }>;
  approveReview(params: {
    readonly caseId: string;
    readonly advice: string;
    readonly evidence: string;
    readonly lcsc?: string | undefined;
    readonly userConfirmed: boolean;
  }): Promise<{ readonly reviewId: number; readonly scope: string }>;
  revokeReview(reviewId: number): Promise<{ readonly revoked: number }>;
  recall(params: {
    readonly lcscCodes?: readonly string[] | undefined;
    readonly projectName?: string | undefined;
    readonly identity?: RetrospectiveIdentity | undefined;
  }): Promise<RetrospectiveRecallResult>;
  listHistory(limit?: number): Promise<readonly {
    readonly caseId: string;
    readonly projectName: string;
    readonly baseSampleId: string;
    readonly latestSampleId: string;
    readonly changeCount: number;
    readonly createdAt: string;
  }[]>;
  showCase(caseId: string): Promise<{
    readonly record: RetrospectiveCaseRecord;
    readonly hypotheses: readonly RetrospectiveHypothesisRecord[];
    readonly reviews: readonly RetrospectiveReviewRecord[];
  }>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 递归按字典序序列化 JSON，保证相同语义生成确定性 SHA-256 摘要 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
  }
  return `{${entries.join(",")}}`;
}

export function sha256Json(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function identityHashFor(identity: RetrospectiveIdentity): string {
  return sha256Json(identity);
}

function projectScopeKey(projectName: string): string {
  return `project:${sha256Json(projectName.trim().toLowerCase())}`;
}

function countMultiset(items: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of items) {
    map.set(item, (map.get(item) ?? 0) + 1);
  }
  return map;
}

function diffMultiset(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): string[] {
  const out: string[] = [];
  for (const [key, countA] of a.entries()) {
    const diff = countA - (b.get(key) ?? 0);
    for (let i = 0; i < diff; i += 1) out.push(key);
  }
  return out.sort();
}

function intersectMultiset(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): string[] {
  const out: string[] = [];
  for (const [key, countA] of a.entries()) {
    const common = Math.min(countA, b.get(key) ?? 0);
    for (let i = 0; i < common; i += 1) out.push(key);
  }
  return out.sort();
}

/**
 * 将 `Eprj3GeometryReport` + `EdaVerifyReport` (+ 可选 `DesignSpec`) 归一化为可稳定对比的复盘快照。
 */
export function normalizeProjectSnapshot(
  geometry: Eprj3GeometryReport,
  verifyReport?: EdaVerifyReport,
  designSpec?: DesignSpec,
  extraIssues?: readonly string[]
): NormalizedRetrospectiveSnapshot {
  const facts: Record<string, unknown> = {};
  const codes = new Set<string>();

  const specByRef = new Map((designSpec?.components ?? []).map((c) => [c.ref, c] as const));
  const specPinToNet = new Map<string, string>();
  const specNcPins = new Set<string>();
  if (designSpec) {
    for (const [netName, members] of Object.entries(designSpec.nets)) {
      for (const m of members) specPinToNet.set(m, netName);
    }
    for (const comp of designSpec.components) {
      if (comp.lcsc && LCSC_CODE_RE.test(comp.lcsc.trim())) {
        codes.add(comp.lcsc.trim().toUpperCase());
      }
      for (const p of comp.ncPins ?? []) {
        specNcPins.add(`${comp.ref}.${p}`);
      }
    }
  }

  // 1. 原理图事实
  for (const sheet of geometry.sheets) {
    const sTag = sheet.sheetName;
    for (const comp of sheet.components) {
      if (comp.kind !== "component") continue;
      const specComp = specByRef.get(comp.designator);
      const lcsc = specComp?.lcsc?.trim().toUpperCase() ?? "";
      if (lcsc && LCSC_CODE_RE.test(lcsc)) codes.add(lcsc);
      facts[`sch:pos/${sTag}/${comp.designator}`] = [
        roundCoord(comp.origin.x, 1),
        roundCoord(comp.origin.y, 1),
        roundCoord(comp.rotation, 1),
        comp.isMirror
      ];
      facts[`sch:part/${sTag}/${comp.designator}`] = [
        lcsc,
        comp.value,
        comp.deviceName,
        comp.symbolUuid
      ];
      for (const pin of comp.pins) {
        const key = `${comp.designator}.${pin.number}`;
        const netName = pin.netName?.trim() || specPinToNet.get(key) || "";
        const isNc = specNcPins.has(key);
        facts[`sch:pin/${sTag}/${key}`] = [netName, isNc];
      }
    }

    const wireStatsByNet = new Map<string, { segs: number; len: number }>();
    for (const wire of sheet.wires) {
      const net = wire.netName?.trim() || "_ANON_";
      const cur = wireStatsByNet.get(net) ?? { segs: 0, len: 0 };
      for (const seg of wire.segments) {
        cur.segs += 1;
        cur.len += Math.hypot(seg.end.x - seg.start.x, seg.end.y - seg.start.y);
      }
      wireStatsByNet.set(net, cur);
    }
    for (const [net, stat] of [...wireStatsByNet.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      facts[`sch:wire/${sTag}/${net}`] = { segs: stat.segs, len: roundCoord(stat.len, 1) };
    }
  }

  // 2. PCB 事实
  for (const pcb of geometry.pcbs) {
    for (const comp of pcb.components) {
      facts[`pcb:pos/${comp.designator}`] = [
        roundCoord(comp.origin.x, 1),
        roundCoord(comp.origin.y, 1),
        roundCoord(comp.angle, 1),
        comp.layerId
      ];
      for (const pad of comp.pads) {
        facts[`pcb:pad/${comp.designator}.${pad.number}`] = [
          pad.netName?.trim() ?? "",
          pad.layerId
        ];
      }
    }

    const tracksByNet = new Map<string, { count: number; totalLen: number; minW: number }>();
    for (const tr of pcb.tracks) {
      const cur = tracksByNet.get(tr.netName) ?? { count: 0, totalLen: 0, minW: Number.POSITIVE_INFINITY };
      cur.count += 1;
      cur.totalLen += Math.hypot(tr.end.x - tr.start.x, tr.end.y - tr.start.y);
      if (tr.width < cur.minW) cur.minW = tr.width;
      tracksByNet.set(tr.netName, cur);
    }
    for (const [net, stat] of [...tracksByNet.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      facts[`pcb:tracks/${net}`] = {
        count: stat.count,
        totalLenMil: roundCoord(stat.totalLen, 1),
        minWidthMil: Number.isFinite(stat.minW) ? roundCoord(stat.minW, 1) : 0
      };
    }

    const viasByNet = new Map<string, string[]>();
    for (const via of pcb.vias) {
      const list = viasByNet.get(via.netName) ?? [];
      list.push(`${roundCoord(via.center.x, 1)},${roundCoord(via.center.y, 1)}`);
      viasByNet.set(via.netName, list);
    }
    for (const [net, pts] of [...viasByNet.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      facts[`pcb:vias/${net}`] = { count: pts.length, points: [...pts].sort() };
    }

    const poursByNet = new Map<string, { count: number; filled: number }>();
    for (const pour of pcb.pours ?? []) {
      const cur = poursByNet.get(pour.netName) ?? { count: 0, filled: 0 };
      cur.count += 1;
      if (pour.filled) cur.filled += 1;
      poursByNet.set(pour.netName, cur);
    }
    for (const [net, stat] of [...poursByNet.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      facts[`pcb:pours/${net}`] = stat;
    }
  }

  // 3. 问题列表
  const issues: string[] = [];
  if (verifyReport) {
    for (const f of verifyReport.findings) {
      const objs = (f.objects ?? []).join(",");
      issues.push(`${f.gate}:${f.code}${objs ? ` [${objs}]` : ""} ${f.message}`);
    }
  }
  for (const extra of extraIssues ?? []) {
    if (extra.trim()) issues.push(extra.trim());
  }

  return {
    version: 1,
    kind: "project",
    identity: {
      projectName: geometry.projectName,
      sheets: geometry.sheets.map((s) => s.sheetName).sort(),
      pcbs: geometry.pcbs.map((p) => p.pcbName).sort()
    },
    facts,
    issues: [...issues].sort(),
    codes: [...codes].sort()
  };
}

/**
 * 对比同一工程的两份归一化快照（例如 AI 初稿基线 vs 人工手改后回读），
 * 生成结构化差异、问题增减清单与待核查假设。
 */
export function compareRetrospectiveSnapshots(
  before: NormalizedRetrospectiveSnapshot,
  after: NormalizedRetrospectiveSnapshot
): RetrospectiveDiffReport {
  if (before.identity.projectName !== after.identity.projectName) {
    throw new Error(
      `禁止跨工程强行配对复盘：基线 '${before.identity.projectName}' vs 当前 '${after.identity.projectName}'`
    );
  }

  const allKeys = [...new Set([...Object.keys(before.facts), ...Object.keys(after.facts)])].sort();
  const changes: RetrospectiveDiffChange[] = [];
  const counts: Record<string, number> = {};

  for (const key of allKeys) {
    const a = before.facts[key];
    const b = after.facts[key];
    if (canonicalJson(a ?? null) !== canonicalJson(b ?? null)) {
      const slash = key.indexOf("/");
      const category = slash > 0 ? key.slice(0, slash) : key;
      counts[category] = (counts[category] ?? 0) + 1;
      changes.push({ item: key, category, before: a ?? null, after: b ?? null });
    }
  }

  const beforeIssues = countMultiset(before.issues);
  const afterIssues = countMultiset(after.issues);
  const addedIssues = diffMultiset(afterIssues, beforeIssues);
  const disappearedIssues = diffMultiset(beforeIssues, afterIssues);
  const remainingIssues = intersectMultiset(beforeIssues, afterIssues);

  const summary: string[] = [];
  for (const [cat, count] of Object.entries(counts).sort((u, v) => u[0].localeCompare(v[0]))) {
    summary.push(`${cat} 变化 ${count} 项`);
  }
  const changedCats = new Set(Object.keys(counts));
  if (changedCats.has("sch:pin") || changedCats.has("pcb:pad") || changedCats.has("sch:part")) {
    summary.push("引脚连接或物料发生变更：请逐脚核对原始需求与网表，禁止从手改结果反推未证实的设计意图");
  }
  if (
    changedCats.has("pcb:pos") ||
    changedCats.has("pcb:tracks") ||
    changedCats.has("pcb:vias") ||
    changedCats.has("pcb:pours")
  ) {
    summary.push("PCB 布局或铜皮发生变更：请复核相邻器件净距、回流路径与客户端 DRC，不可机械照搬坐标");
  }
  if (addedIssues.length > 0) {
    summary.push(`出现 ${addedIssues.length} 项新检查问题，优先排查回归`);
  }
  if (disappearedIssues.length > 0) {
    summary.push(`有 ${disappearedIssues.length} 项检查问题消失，须核实是否真正修复或仅因删件/改名`);
  }
  if (summary.length === 0) {
    summary.push("跟踪项无变化");
  }

  const candidateHypotheses: string[] = [];
  for (const ch of changes) {
    if (ch.category === "sch:pin" || ch.category === "pcb:pad" || ch.category === "sch:part") {
      candidateHypotheses.push(
        `${ch.item} 从 ${canonicalJson(ch.before)} 变为 ${canonicalJson(ch.after)}；请对照原厂资料区分纠错、需求变更或误改，并在下次设计前复核。`
      );
    }
  }
  for (const issue of addedIssues) {
    candidateHypotheses.push(`新增待查问题：${issue}（请记录可复现条件与验证依据）。`);
  }

  return {
    summary,
    countsByCategory: counts,
    changes,
    addedIssues,
    disappearedIssues,
    remainingIssues,
    candidateHypotheses: candidateHypotheses.slice(0, 40)
  };
}

function createEmptyDb(): StoredMemoryDatabase {
  return {
    version: 1,
    nextReviewId: 1,
    samples: {},
    cases: {},
    hypotheses: [],
    reviews: []
  };
}

async function loadDb(dbPath: string): Promise<StoredMemoryDatabase> {
  try {
    const raw = await readFile(dbPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      !isPlainRecord(parsed) ||
      parsed["version"] !== 1 ||
      typeof parsed["nextReviewId"] !== "number" ||
      !isPlainRecord(parsed["samples"]) ||
      !isPlainRecord(parsed["cases"]) ||
      !Array.isArray(parsed["hypotheses"]) ||
      !Array.isArray(parsed["reviews"])
    ) {
      throw new Error("本地复盘数据库格式损坏");
    }
    return parsed as unknown as StoredMemoryDatabase;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err as { code?: string }).code === "ENOENT") {
      return createEmptyDb();
    }
    throw err;
  }
}

async function saveDbAtomic(dir: string, dbPath: string, db: StoredMemoryDatabase): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `evidence.tmp.${process.pid}.${randomBytes(4).toString("hex")}.json`);
  const payload = `${JSON.stringify(db, null, 2)}\n`;
  try {
    await writeFile(tmpPath, payload, "utf8");
    await rename(tmpPath, dbPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export function resolveMemoryDirectory(workspaceRoot: string, overrideDir?: string): string {
  const explicit = overrideDir?.trim() || process.env["LINEDA_MEMORY_DIR"]?.trim();
  return explicit ? explicit : join(workspaceRoot, ".lineda", "memory");
}

export function createRetrospectiveMemoryStore(
  workspaceRoot: string,
  overrideDir?: string
): RetrospectiveMemoryStore {
  const dir = resolveMemoryDirectory(workspaceRoot, overrideDir);
  const dbPath = join(dir, "evidence.json");

  return {
    dbPath,

    async capture(snapshot, baseSampleId) {
      const db = await loadDb(dbPath);
      const sampleId = sha256Json(snapshot);
      let baseSnapshot = snapshot;
      const effectiveBaseId = baseSampleId?.trim() || sampleId;
      if (baseSampleId?.trim()) {
        const existing = db.samples[baseSampleId.trim()];
        if (!existing) {
          throw new Error(`找不到基线快照 '${baseSampleId.trim()}'`);
        }
        baseSnapshot = existing;
      }
      const report = compareRetrospectiveSnapshots(baseSnapshot, snapshot);
      const caseId = sha256Json([effectiveBaseId, sampleId]);
      const nextSamples = { ...db.samples, [sampleId]: snapshot };
      const nextCases = db.cases[caseId]
        ? db.cases
        : {
            ...db.cases,
            [caseId]: {
              id: caseId,
              baseSampleId: effectiveBaseId,
              latestSampleId: sampleId,
              projectName: snapshot.identity.projectName,
              identityHash: identityHashFor(snapshot.identity),
              report,
              createdAt: new Date().toISOString()
            }
          };
      await saveDbAtomic(dir, dbPath, { ...db, samples: nextSamples, cases: nextCases });
      return { sampleId, caseId, baseSampleId: effectiveBaseId, report };
    },

    async findLatestSampleForProject(projectName) {
      const db = await loadDb(dbPath);
      const target = projectName.trim();
      const matching = Object.values(db.cases)
        .filter((c) => c.projectName === target)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return matching[0]?.latestSampleId;
    },

    async addHypothesis(caseId, note) {
      const cleanNote = note.trim();
      if (!cleanNote) throw new Error("待审假设内容不能为空");
      const db = await loadDb(dbPath);
      if (!db.cases[caseId]) throw new Error(`复盘案例 '${caseId}' 不存在`);
      const exists = db.hypotheses.some((h) => h.caseId === caseId && h.note === cleanNote);
      if (!exists) {
        const nextHypotheses = [
          ...db.hypotheses,
          { caseId, note: cleanNote, createdAt: new Date().toISOString() }
        ];
        await saveDbAtomic(dir, dbPath, { ...db, hypotheses: nextHypotheses });
      }
      return { caseId, status: "pending_review" };
    },

    async approveReview({ caseId, advice, evidence, lcsc, userConfirmed }) {
      if (userConfirmed !== true) {
        throw new Error(
          "禁止自主批准经验提醒：必须先向用户展示具体建议、适用范围与独立证据，仅在用户明确批准后传入 userConfirmed=true"
        );
      }
      const cleanAdvice = advice.trim();
      const cleanEvidence = evidence.trim();
      if (!cleanAdvice || !cleanEvidence) {
        throw new Error("批准经验提醒必须提供非空的 advice（检查建议）与 evidence（独立验证依据）");
      }
      const db = await loadDb(dbPath);
      const caseRec = db.cases[caseId];
      if (!caseRec) throw new Error(`复盘案例 '${caseId}' 不存在`);
      const latestSample = db.samples[caseRec.latestSampleId];
      if (!latestSample) throw new Error(`复盘案例 '${caseId}' 关联快照缺失`);

      let scope: string;
      if (lcsc !== undefined && lcsc.trim() !== "") {
        const code = lcsc.trim().toUpperCase();
        if (!LCSC_CODE_RE.test(code)) {
          throw new Error(`无效的立创料号 '${lcsc}'，应为 C 加数字形式`);
        }
        if (!latestSample.codes.includes(code)) {
          throw new Error(`料号 '${code}' 未出现在当前复盘工程快照中，禁止跨料号挂接提醒`);
        }
        scope = `code:${code}`;
      } else {
        scope = projectScopeKey(caseRec.projectName);
      }

      const reviewId = db.nextReviewId;
      const review: RetrospectiveReviewRecord = {
        id: reviewId,
        caseId,
        scope,
        advice: cleanAdvice,
        evidence: cleanEvidence,
        active: true,
        createdAt: new Date().toISOString()
      };
      await saveDbAtomic(dir, dbPath, {
        ...db,
        nextReviewId: reviewId + 1,
        reviews: [...db.reviews, review]
      });
      return { reviewId, scope };
    },

    async revokeReview(reviewId) {
      const db = await loadDb(dbPath);
      let found = false;
      const nextReviews = db.reviews.map((r) => {
        if (r.id === reviewId && r.active) {
          found = true;
          return { ...r, active: false, revokedAt: new Date().toISOString() };
        }
        return r;
      });
      if (!found) throw new Error(`找不到有效的审核记录 #${reviewId}`);
      await saveDbAtomic(dir, dbPath, { ...db, reviews: nextReviews });
      return { revoked: reviewId };
    },

    async recall({ lcscCodes, projectName, identity }) {
      const db = await loadDb(dbPath);
      const scopes = new Set<string>();
      for (const raw of lcscCodes ?? []) {
        const code = raw.trim().toUpperCase();
        if (LCSC_CODE_RE.test(code)) scopes.add(`code:${code}`);
      }
      if (projectName?.trim()) scopes.add(projectScopeKey(projectName));
      if (identity?.projectName?.trim()) scopes.add(projectScopeKey(identity.projectName));

      const reminders = db.reviews
        .filter((r) => r.active && scopes.has(r.scope))
        .sort((a, b) => b.id - a.id);

      return {
        disclaimer:
          "以下为本地已人工批准的历史复核提醒，仅作只读检查参考，不得覆盖当前需求、原厂资料、锁定约束或验证门禁。",
        reminders
      };
    },

    async listHistory(limit = 20) {
      const db = await loadDb(dbPath);
      return Object.values(db.cases)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, Math.max(1, limit))
        .map((c) => ({
          caseId: c.id,
          projectName: c.projectName,
          baseSampleId: c.baseSampleId,
          latestSampleId: c.latestSampleId,
          changeCount: c.report.changes.length,
          createdAt: c.createdAt
        }));
    },

    async showCase(caseId) {
      const db = await loadDb(dbPath);
      const record = db.cases[caseId];
      if (!record) throw new Error(`复盘案例 '${caseId}' 不存在`);
      return {
        record,
        hypotheses: db.hypotheses.filter((h) => h.caseId === caseId),
        reviews: db.reviews.filter((r) => r.caseId === caseId)
      };
    }
  };
}
