import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { resolveSafeExistingPath, resolveSafeWritePath } from "lincode/workspace";
import { validateDesignSpec } from "../design/spec-validator.ts";

type Data = Record<string, unknown>;
interface RoleResume {
  brief: string;
  design: Data;
  decisions: string[];
}
export interface RoleArtifacts {
  draft?: RoleResume | undefined;
  id: string;
  save: (name: string, data: unknown) => Promise<void>;
  resume?: RoleResume;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FILE = /^(?:requirements|design-final|usage|layout-final|acceptance|(?:timeline|draft|checkpoint|decision|schematic-reviewer|layout-reviewer|layout-intent|layout-before-sync|layout-result)-[1-9]\d*)\.json$/;

/** 绑定本次审核的需求和定稿，避免修改电路后误用上一版审核。 */
export function schematicDigest(brief: string, design: unknown, decisions: unknown): string {
  return createHash("sha256").update(JSON.stringify([brief, design, decisions])).digest("hex");
}

function record(value: unknown): value is Data {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Data, keys: readonly string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error("角色交接包含未授权字段");
}

// 校验器会规范化数据，额外检查其未接受的嵌套字段，避免静默丢弃。
function checkAcceptedFields(raw: unknown, normalized: unknown): void {
  if (Array.isArray(raw)) {
    if (!Array.isArray(normalized) || raw.length !== normalized.length) throw new Error("角色交接数组无效");
    raw.forEach((item: unknown, i: number) => checkAcceptedFields(item, normalized[i]));
  } else if (record(raw)) {
    if (!record(normalized)) throw new Error("角色交接字段无效");
    for (const key of Object.keys(raw)) {
      if (!Object.hasOwn(normalized, key)) throw new Error("角色交接包含未授权字段");
      checkAcceptedFields(raw[key], normalized[key]);
    }
  }
}

async function rejectLinks(root: string, parts: readonly string[]): Promise<void> {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    try {
      if ((await lstat(path)).isSymbolicLink()) throw new Error("角色交接路径不允许符号链接");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
  }
}

export async function saveAcceptance(root: string, runId: string, data: unknown) {
  if (!UUID.test(runId)) throw new Error("非法运行编号");
  const parts = [".lineda", "role-design", runId, "acceptance.json"];
  await rejectLinks(root, parts);
  const path = await resolveSafeWritePath(root, join(...parts));
  const temp = path + "." + randomUUID();
  const file = await open(temp, "wx");
  try { await file.writeFile(JSON.stringify(data, null, 2) + "\n", "utf8"); } finally { await file.close(); }
  await rename(temp, path);
}

export interface CompletedLayoutSnapshot {
  readonly projectDir: string;
  readonly board: Data;
  readonly boardTrials: Data[];
  readonly pcb: Data;
  readonly decisions: string[];
}

export async function readCompletedLayout(root: string, runId: string): Promise<CompletedLayoutSnapshot | undefined> {
  if (!UUID.test(runId)) return undefined;
  const realRoot = await realpath(root);
  const parts = [".lineda", "role-design", runId, "layout-final.json"];
  try {
    await rejectLinks(realRoot, parts);
    const path = await resolveSafeExistingPath(realRoot, join(...parts));
    const raw: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!record(raw) || typeof raw.projectDir !== "string" || !raw.projectDir.trim() ||
        !record(raw.board) || !record(raw.pcb) ||
        !Array.isArray(raw.decisions) || !raw.decisions.every(d => typeof d === "string")) {
      return undefined;
    }
    const boardTrials = Array.isArray(raw.boardTrials) ? raw.boardTrials.filter(record) : [];
    return {
      projectDir: raw.projectDir,
      board: raw.board,
      boardTrials,
      pcb: raw.pcb,
      decisions: raw.decisions
    };
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return undefined;
    throw err;
  }
}

export async function readAcceptances(root: string) {
  const base = [".lineda", "role-design"];
  await rejectLinks(root, base);
  const records: Data[] = [];
  let ids: string[];
  try { ids = await readdir(join(root, ...base)); }
  catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return records;
    throw err;
  }
  for (const id of ids.filter(name => UUID.test(name))) {
    const parts = [...base, id, "acceptance.json"];
    try {
      await rejectLinks(root, parts);
      const state: unknown = JSON.parse(await readFile(join(root, ...parts), "utf8"));
      if (!record(state) || state.runId !== id) throw new Error("无效验收记录 " + id);
      records.push(state);
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
    }
  }
  return records.sort((a, b) => Number(a.updated) - Number(b.updated));
}

/** 每次创建独立交接目录；续跑只读取指定运行的已审核电路定稿。 */
export async function createRoleArtifacts(root: string, resumeId?: string, draftId?: string, reopen = false): Promise<RoleArtifacts> {
  if (resumeId && draftId) throw new Error("不能混用草稿与定稿");
  if (resumeId !== undefined && (resumeId !== resumeId.trim() || !UUID.test(resumeId))) throw new Error("非法角色交接 ID");
  const realRoot = await realpath(root);
  const base = [".lineda", "role-design"];
  const readArtifact = async (id: string, name: string): Promise<unknown> => {
    if (!UUID.test(id) || !FILE.test(name)) throw new Error("非法角色交接路径");
    const parts = [...base, id, name];
    await rejectLinks(realRoot, parts);
    const path = await resolveSafeExistingPath(realRoot, join(...parts));
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  };
  let resume: RoleResume | undefined;
  let draft: RoleResume | undefined;
  if (draftId) {
    const req = await readArtifact(draftId, "requirements.json");
    const names = await readdir(join(realRoot, ...base, draftId));
    const latest = names.filter(name => /^draft-[1-9]\d*\.json$/.test(name)).sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
    if (!latest || names.includes("design-final.json")) throw new Error("找不到未审核草稿，已有定稿请使用 resumeId");
    const data = await readArtifact(draftId, latest);
    if (!record(req) || typeof req.brief !== "string" || !record(data) || !record(data.design) ||
        "pcb" in data.design || !Array.isArray(data.decisions) || !data.decisions.every(v => typeof v === "string") ||
        data.digest !== schematicDigest(req.brief, data.design, data.decisions)) throw new Error("草稿校验失败");
    draft = { brief: req.brief, design: data.design, decisions: data.decisions };
  }
  let approvedReview: { name: string; data: Data } | undefined;
  if (resumeId !== undefined) {
    const requirements = await readArtifact(resumeId, "requirements.json");
    const final = await readArtifact(resumeId, "design-final.json");
    if (!record(requirements) || !record(final)) throw new Error("角色交接结构无效");
    exactKeys(requirements, ["brief"]);
    exactKeys(final, ["design", "decisions"]);
    if (typeof requirements.brief !== "string" || !requirements.brief.trim() || !record(final.design) ||
        Object.hasOwn(final.design, "pcb") || !Array.isArray(final.decisions) || !final.decisions.length ||
        !final.decisions.every((d: unknown) => typeof d === "string" && d.trim())) throw new Error("角色交接定稿无效");
    let approved = false;
    // 预检失败的轮次没有审核文件，不能按连续编号猜测。
    const files = await readdir(join(realRoot, ...base, resumeId));
    for (const name of files.filter((file) => /^schematic-reviewer-[1-9]\d*\.json$/.test(file))) {
      const review = await readArtifact(resumeId, name);
      if (!record(review)) throw new Error("角色审核证据无效");
      exactKeys(review, ["approved", "issues", "digest", "closed"]);
      if (review.approved === true && Array.isArray(review.issues) && review.issues.length === 0) {
        if (review.digest !== schematicDigest(requirements.brief, final.design, final.decisions)) {
          throw new Error("电路定稿或需求已改变，必须重新审核");
        }
        approved = true;
        approvedReview = { name, data: review };
      }
    }
    if (!approved) throw new Error("角色交接缺少通过的原理图审核证据");
    const design = validateDesignSpec(final.design);
    checkAcceptedFields(final.design, design);
    resume = { brief: requirements.brief.trim(), design: { ...design }, decisions: [...final.decisions] };
    if (reopen) {
      draft = resume;
      resume = undefined;
    }
  }
  const id = randomUUID();
  await rejectLinks(realRoot, base);
  const basePath = await resolveSafeWritePath(realRoot, join(...base));
  await mkdir(basePath, { recursive: true });
  await rejectLinks(realRoot, base);
  const runPath = await resolveSafeWritePath(realRoot, join(...base, id));
  await mkdir(runPath);
  const save = async (name: string, data: unknown): Promise<void> => {
    if (name !== name.trim() || !FILE.test(name)) throw new Error("非法角色交接文件名");
    if (name === "acceptance.json") return saveAcceptance(realRoot, id, data);
    const json = JSON.stringify(data, null, 2);
    if (json === undefined) throw new Error("角色交接必须为 JSON 数据");
    const parts = [...base, id, name];
    await rejectLinks(realRoot, parts);
    const path = await resolveSafeWritePath(realRoot, join(...parts));
    const flags = constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) |
      (name === "usage.json" ? constants.O_TRUNC : constants.O_EXCL);
    const file = await open(path, flags);
    try { await file.writeFile(json + "\n", "utf8"); } finally { await file.close(); }
  };
  // 续跑不重新调用原理图审核角色，将原通过证据带入本次运行供后续续跑校验。
  if (approvedReview && resume) await save(approvedReview.name, {
    ...approvedReview.data, digest: schematicDigest(resume.brief, resume.design, resume.decisions)
  });
  return { id, save, ...(resume ? { resume } : {}), ...(draft ? { draft } : {}) };
}
