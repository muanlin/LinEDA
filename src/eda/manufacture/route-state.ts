/**
 * LinEDA - 跨进程布线回执与规则持久化存储 (route-state)
 *
 * 将未核对的布线批次（`pendingRoutes`）与经 `eda_pcb_rules` 配置的规则（`routeOptionsByProject`）
 * 原子持久化到 `.lineda/cache/route-state/`，使进程中断或重启后仍可：
 * - 通过 `assertRouteSettled` / `assertScriptAllowed` 阻断对未核对工程的盲目改板；
 * - 通过 `eda_pcb_autoroute(verifyOnly=true)` 回读核对并清理已落盘批次；
 * - 通过 `eda_pcb_autoroute(resumePending=true)` 在保存已确认且布局未变时原地补齐缺口；
 * - 保留规则管理器配置的线宽/间距/过孔约束，避免重启后退回默认宽松值。
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { resolveSafeExistingPath, resolveSafeWritePath } from "lincode/workspace";
import type { EdaAutoRouteResult } from "../contracts/eda.ts";
import type { AutoRoutePcbOptions, AutoRoutePcbResult, RoutedTrackSegment, RoutedVia } from "../design/auto-route.ts";

export interface PendingRouteRecord {
  readonly layout: string;
  readonly planeNet?: string | undefined;
  clientMissingTracks?: number | undefined;
  diskMissingBeforeClose?: number | undefined;
  readonly relPath: string;
  readonly plan: AutoRoutePcbResult;
  committed?: boolean | undefined;
  /** 客户端保存回执与磁盘覆盖、飞线检查分别记录。 */
  readonly previous?: EdaAutoRouteResult | undefined;
  savedConfirmed?: boolean | undefined;
  clientError?: string | undefined;
  /** 客户端写入后未能确认的走线与过孔数量（已按连通性核对）。 */
  unconfirmed?: number | undefined;
}

export interface RouteStateStore {
  canonicalKey(projectPath: string): string;
  hasPendingRoute(projectPath: string): boolean;
  hasAnyPendingRoute(): boolean;
  getPendingRoute(projectPath: string): Promise<PendingRouteRecord | undefined>;
  peekPendingRoute(projectPath: string): PendingRouteRecord | undefined;
  savePendingRoute(projectPath: string, record: PendingRouteRecord): Promise<void>;
  deletePendingRoute(projectPath: string): Promise<void>;
  getRouteOptions(projectPath: string): AutoRoutePcbOptions | undefined;
  saveRouteOptions(projectPath: string, options: AutoRoutePcbOptions): Promise<void>;
}

const STATE_DIR_REL = join(".lineda", "cache", "route-state");
const RETRYABLE_RENAME_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_RETRY_DELAYS_MS: readonly number[] = [100, 200, 400, 800, 1600];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function errorCodeOf(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const code = (err as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function canonicalProjectKey(projectPath: string): string {
  const normalized = resolve(projectPath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function keyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function assertNoSymlinkChainSync(root: string, relParts: readonly string[]): void {
  let current = root;
  for (const part of relParts) {
    current = join(current, part);
    if (!existsSync(current)) return;
    if (lstatSync(current).isSymbolicLink()) {
      throw new Error(`布线状态路径不允许符号链接：${current}`);
    }
  }
}

async function assertNoSymlinkChain(root: string, relParts: readonly string[]): Promise<void> {
  let current = root;
  for (const part of relParts) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        throw new Error(`布线状态路径不允许符号链接：${current}`);
      }
    } catch (err: unknown) {
      if (errorCodeOf(err) === "ENOENT") return;
      throw err;
    }
  }
}

async function atomicWriteJson(
  workspaceRoot: string,
  fileName: string,
  payload: unknown
): Promise<void> {
  const relParts = [".lineda", "cache", "route-state", fileName];
  await assertNoSymlinkChain(workspaceRoot, relParts);
  const targetPath = await resolveSafeWritePath(workspaceRoot, join(STATE_DIR_REL, fileName));
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpName = `${fileName}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const tmpPath = await resolveSafeWritePath(workspaceRoot, join(STATE_DIR_REL, tmpName));
  const serialized = `${JSON.stringify(payload)}\n`;
  try {
    await writeFile(tmpPath, serialized, "utf8");
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tmpPath, targetPath);
        return;
      } catch (err: unknown) {
        const code = errorCodeOf(err);
        const delayMs = RENAME_RETRY_DELAYS_MS[attempt];
        if (code === undefined || !RETRYABLE_RENAME_CODES.has(code) || delayMs === undefined) {
          throw err;
        }
        await new Promise((done) => setTimeout(done, delayMs));
      }
    }
  } catch (err: unknown) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function parseRoutedTrack(raw: unknown): RoutedTrackSegment | undefined {
  if (!isRecord(raw)) return undefined;
  const layerId = raw["layerId"];
  if (
    typeof raw["net"] !== "string" ||
    (layerId !== 1 && layerId !== 2) ||
    !isFiniteNumber(raw["widthMil"]) ||
    !isFiniteNumber(raw["startX"]) ||
    !isFiniteNumber(raw["startY"]) ||
    !isFiniteNumber(raw["endX"]) ||
    !isFiniteNumber(raw["endY"])
  ) {
    return undefined;
  }
  return {
    net: raw["net"],
    layerId,
    widthMil: raw["widthMil"],
    startX: raw["startX"],
    startY: raw["startY"],
    endX: raw["endX"],
    endY: raw["endY"]
  };
}

function parseRoutedVia(raw: unknown): RoutedVia | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw["net"] !== "string" ||
    !isFiniteNumber(raw["xMil"]) ||
    !isFiniteNumber(raw["yMil"]) ||
    !isFiniteNumber(raw["holeMil"]) ||
    !isFiniteNumber(raw["diameterMil"])
  ) {
    return undefined;
  }
  return {
    net: raw["net"],
    xMil: raw["xMil"],
    yMil: raw["yMil"],
    holeMil: raw["holeMil"],
    diameterMil: raw["diameterMil"]
  };
}

function parseAutoRoutePlan(raw: unknown): AutoRoutePcbResult | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw["ok"] !== "boolean" ||
    !Array.isArray(raw["tracks"]) ||
    !Array.isArray(raw["vias"]) ||
    !isStringArray(raw["routedNets"]) ||
    !isStringArray(raw["unroutedNets"]) ||
    !isFiniteNumber(raw["thermalViasAdded"])
  ) {
    return undefined;
  }
  const tracks: RoutedTrackSegment[] = [];
  for (const item of raw["tracks"]) {
    const parsed = parseRoutedTrack(item);
    if (!parsed) return undefined;
    tracks.push(parsed);
  }
  const vias: RoutedVia[] = [];
  for (const item of raw["vias"]) {
    const parsed = parseRoutedVia(item);
    if (!parsed) return undefined;
    vias.push(parsed);
  }
  return {
    ok: raw["ok"],
    tracks,
    vias,
    routedNets: [...raw["routedNets"]],
    unroutedNets: [...raw["unroutedNets"]],
    thermalViasAdded: raw["thermalViasAdded"]
  };
}

function parsePreviousResult(raw: unknown): EdaAutoRouteResult | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw["ok"] !== "boolean" ||
    (typeof raw["saved"] !== "boolean" && raw["saved"] !== null) ||
    !isStringArray(raw["warnings"]) ||
    typeof raw["message"] !== "string"
  ) {
    return undefined;
  }
  const persistence = raw["persistence"];
  const validPersistence =
    persistence === undefined ||
    persistence === "verified" ||
    persistence === "saved" ||
    persistence === "pending" ||
    persistence === "partial";
  if (!validPersistence) return undefined;
  const strategy = raw["strategy"];
  const validStrategy =
    strategy === undefined ||
    strategy === "auto" ||
    strategy === "client" ||
    strategy === "client_ultrafast" ||
    strategy === "netclass_astar";
  if (!validStrategy) return undefined;
  return {
    ok: raw["ok"],
    saved: raw["saved"],
    ...(typeof raw["committed"] === "boolean" ? { committed: raw["committed"] } : {}),
    ...(persistence !== undefined ? { persistence } : {}),
    ...(strategy !== undefined ? { strategy } : {}),
    ...(isFiniteNumber(raw["missingTracks"]) ? { missingTracks: raw["missingTracks"] } : {}),
    ...(isFiniteNumber(raw["missingVias"]) ? { missingVias: raw["missingVias"] } : {}),
    ...(isFiniteNumber(raw["ratlinesRemaining"]) ? { ratlinesRemaining: raw["ratlinesRemaining"] } : {}),
    warnings: [...raw["warnings"]],
    message: raw["message"]
  };
}

function parsePendingEnvelope(raw: unknown, expectedKey: string): PendingRouteRecord {
  if (!isRecord(raw) || raw["version"] !== 1 || raw["projectKey"] !== expectedKey || !isRecord(raw["record"])) {
    throw new Error("待核对布线回执格式无效或工程路径不匹配");
  }
  const rec = raw["record"];
  if (typeof rec["layout"] !== "string" || !rec["layout"] || typeof rec["relPath"] !== "string" || !rec["relPath"]) {
    throw new Error("待核对布线回执缺少布局指纹或目标 PCB 路径");
  }
  const plan = parseAutoRoutePlan(rec["plan"]);
  if (!plan) {
    throw new Error("待核对布线回执的规划路径数据损坏");
  }
  const previous = rec["previous"] !== undefined ? parsePreviousResult(rec["previous"]) : undefined;
  if (rec["previous"] !== undefined && !previous) {
    throw new Error("待核对布线回执的历史尝试记录损坏");
  }
  return {
    layout: rec["layout"],
    relPath: rec["relPath"],
    plan,
    ...(typeof rec["planeNet"] === "string" ? { planeNet: rec["planeNet"] } : {}),
    ...(isFiniteNumber(rec["clientMissingTracks"]) ? { clientMissingTracks: rec["clientMissingTracks"] } : {}),
    ...(isFiniteNumber(rec["diskMissingBeforeClose"]) ? { diskMissingBeforeClose: rec["diskMissingBeforeClose"] } : {}),
    ...(typeof rec["committed"] === "boolean" ? { committed: rec["committed"] } : {}),
    ...(previous ? { previous } : {}),
    ...(typeof rec["savedConfirmed"] === "boolean" ? { savedConfirmed: rec["savedConfirmed"] } : {}),
    ...(typeof rec["clientError"] === "string" ? { clientError: rec["clientError"] } : {}),
    ...(isFiniteNumber(rec["unconfirmed"]) ? { unconfirmed: rec["unconfirmed"] } : {})
  };
}

function parseRouteOptionsEnvelope(raw: unknown, expectedKey: string): AutoRoutePcbOptions | undefined {
  if (!isRecord(raw) || raw["version"] !== 1 || raw["projectKey"] !== expectedKey || !isRecord(raw["options"])) {
    return undefined;
  }
  const opt = raw["options"];
  let netTrackWidthsMil: Record<string, { readonly defaultMil: number; readonly minMil: number }> | undefined;
  if (opt["netTrackWidthsMil"] !== undefined) {
    if (!isRecord(opt["netTrackWidthsMil"])) return undefined;
    const widths: Record<string, { readonly defaultMil: number; readonly minMil: number }> = {};
    for (const [net, entry] of Object.entries(opt["netTrackWidthsMil"])) {
      if (!isRecord(entry) || !isFiniteNumber(entry["defaultMil"]) || !isFiniteNumber(entry["minMil"])) {
        return undefined;
      }
      widths[net] = { defaultMil: entry["defaultMil"], minMil: entry["minMil"] };
    }
    if (Object.keys(widths).length > 0) netTrackWidthsMil = widths;
  }
  const clearanceMil = isFiniteNumber(opt["clearanceMil"]) ? opt["clearanceMil"] : undefined;
  const boardEdgeMarginMil = isFiniteNumber(opt["boardEdgeMarginMil"]) ? opt["boardEdgeMarginMil"] : undefined;
  const viaHoleMil = isFiniteNumber(opt["viaHoleMil"]) ? opt["viaHoleMil"] : undefined;
  const viaDiameterMil = isFiniteNumber(opt["viaDiameterMil"]) ? opt["viaDiameterMil"] : undefined;
  return {
    ...(netTrackWidthsMil ? { netTrackWidthsMil } : {}),
    ...(clearanceMil !== undefined ? { clearanceMil } : {}),
    ...(boardEdgeMarginMil !== undefined ? { boardEdgeMarginMil } : {}),
    ...(viaHoleMil !== undefined ? { viaHoleMil } : {}),
    ...(viaDiameterMil !== undefined ? { viaDiameterMil } : {})
  };
}

export function createRouteStateStore(workspaceRoot: string): RouteStateStore {
  const pendingMap = new Map<string, PendingRouteRecord>();
  const rulesMap = new Map<string, AutoRoutePcbOptions>();
  const stateDirAbs = resolve(workspaceRoot, STATE_DIR_REL);

  const pendingFileName = (key: string): string => `${keyHash(key)}.pending.json`;
  const rulesFileName = (key: string): string => `${keyHash(key)}.rules.json`;

  const hasPendingFileOnDisk = (key: string): boolean => {
    const fileName = pendingFileName(key);
    const full = join(stateDirAbs, fileName);
    if (!existsSync(full)) return false;
    assertNoSymlinkChainSync(workspaceRoot, [".lineda", "cache", "route-state", fileName]);
    return true;
  };

  return {
    canonicalKey: canonicalProjectKey,

    hasPendingRoute(projectPath: string): boolean {
      const key = canonicalProjectKey(projectPath);
      return pendingMap.has(key) || hasPendingFileOnDisk(key);
    },

    hasAnyPendingRoute(): boolean {
      if (pendingMap.size > 0) return true;
      if (!existsSync(stateDirAbs)) return false;
      assertNoSymlinkChainSync(workspaceRoot, [".lineda", "cache", "route-state"]);
      return readdirSync(stateDirAbs).some((name) => /^[a-f0-9]{64}\.pending\.json$/i.test(name));
    },

    peekPendingRoute(projectPath: string): PendingRouteRecord | undefined {
      return pendingMap.get(canonicalProjectKey(projectPath));
    },

    async getPendingRoute(projectPath: string): Promise<PendingRouteRecord | undefined> {
      const key = canonicalProjectKey(projectPath);
      const cached = pendingMap.get(key);
      if (cached) return cached;
      const fileName = pendingFileName(key);
      const relPath = join(STATE_DIR_REL, fileName);
      if (!existsSync(join(stateDirAbs, fileName))) return undefined;
      await assertNoSymlinkChain(workspaceRoot, [".lineda", "cache", "route-state", fileName]);
      const absPath = await resolveSafeExistingPath(workspaceRoot, relPath);
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(absPath, "utf8")) as unknown;
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`待核对布线回执 JSON 损坏，无法自动恢复（${detail}）。请人工核对工程状态后再清理 ${relPath}。`);
      }
      const parsed = parsePendingEnvelope(raw, key);
      pendingMap.set(key, parsed);
      return parsed;
    },

    async savePendingRoute(projectPath: string, record: PendingRouteRecord): Promise<void> {
      const key = canonicalProjectKey(projectPath);
      pendingMap.set(key, record);
      await atomicWriteJson(workspaceRoot, pendingFileName(key), {
        version: 1,
        projectKey: key,
        updatedAt: new Date().toISOString(),
        record
      });
    },

    async deletePendingRoute(projectPath: string): Promise<void> {
      const key = canonicalProjectKey(projectPath);
      pendingMap.delete(key);
      const fileName = pendingFileName(key);
      const full = join(stateDirAbs, fileName);
      if (!existsSync(full)) return;
      await assertNoSymlinkChain(workspaceRoot, [".lineda", "cache", "route-state", fileName]);
      const safePath = await resolveSafeWritePath(workspaceRoot, join(STATE_DIR_REL, fileName));
      await rm(safePath, { force: true });
    },

    getRouteOptions(projectPath: string): AutoRoutePcbOptions | undefined {
      const key = canonicalProjectKey(projectPath);
      const cached = rulesMap.get(key);
      if (cached) return cached;
      const fileName = rulesFileName(key);
      const full = join(stateDirAbs, fileName);
      if (!existsSync(full)) return undefined;
      try {
        assertNoSymlinkChainSync(workspaceRoot, [".lineda", "cache", "route-state", fileName]);
        const raw: unknown = JSON.parse(readFileSync(full, "utf8"));
        const parsed = parseRouteOptionsEnvelope(raw, key);
        if (parsed) rulesMap.set(key, parsed);
        return parsed;
      } catch {
        return undefined;
      }
    },

    async saveRouteOptions(projectPath: string, options: AutoRoutePcbOptions): Promise<void> {
      const key = canonicalProjectKey(projectPath);
      rulesMap.set(key, options);
      await atomicWriteJson(workspaceRoot, rulesFileName(key), {
        version: 1,
        projectKey: key,
        updatedAt: new Date().toISOString(),
        options
      });
    }
  };
}
