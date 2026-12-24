/**
 * LinEDA - `.eprj3` 离线工程引擎服务实现 (service)
 *
 * 组合 project-loader、geometry、project-builder 与 patcher，
 * 对外实现 `Eprj3EngineService` 契约，严格遵循 `src/eda/**` 分层边界。
 */

import { join, resolve } from "node:path";
import type {
  DesignSpec,
  EdaLibraryDeviceGeometry,
  EdaLibraryService,
  Eprj3BuildOptions,
  Eprj3BuildResult,
  Eprj3EngineService,
  Eprj3GeometryReport,
  Eprj3PatchOperation,
  Eprj3PatchResult,
  Eprj3PlanReport,
  Eprj3ProjectSummary,
  JlcCliService
} from "../contracts/eda.ts";
import { resolveSafeWritePath } from "lincode/workspace";
import {
  ClientInstantiationError,
  instantiateDesignInClient,
  resolveSpecDevicesFromLibrary
} from "../cli/instantiator.ts";

import {
  buildEprj3Project,
  checkMaterializedDesign,
  materializeDesignSpec,
  planDesignSpec
} from "../design/project-builder.ts";
import { validateDesignSpec } from "../design/spec-validator.ts";
import { newProjectOutputDir, projectOutputDir } from "../shared/project-output.ts";
import { extractProjectGeometry } from "./geometry.ts";
import { applyEprj3Patch } from "./patcher.ts";
import { loadEprj3Project, summarizeLoadedProject } from "./project-loader.ts";
import { isOfflineDraft, markOfflineDraft, readDesignSnapshot, saveDesignSnapshot } from "./project-metadata.ts";
import { copyEprj3Project, retryEprj3Publication } from "./project-write.ts";

export interface Eprj3EngineServiceDeps {
  readonly getCli?: (() => JlcCliService | undefined) | undefined;
  readonly getLibrary?: (() => EdaLibraryService | undefined) | undefined;
}

function injectResolvedGeometry(
  spec: DesignSpec,
  resolvedByRef: ReadonlyMap<string, EdaLibraryDeviceGeometry>
): DesignSpec {
  return {
    ...spec,
    components: spec.components.map((comp) => {
      const geom = resolvedByRef.get(comp.ref);
      if (!geom) return comp;
      const hasPins = comp.customPins !== undefined && comp.customPins.length > 0;
      const hasPads = comp.customPads !== undefined && comp.customPads.length > 0;
      const libVal =
        geom.device.libraryValue ??
        (geom.device.description
          ? /(?:阻值|容值|电感值)[:：]\s*([^;；,，\s]+)/.exec(geom.device.description)?.[1]?.trim()
          : undefined);
      const voltageRating =
        geom.device.ratings?.["Voltage Rating"] ??
        geom.device.ratings?.["Rated Voltage"] ??
        geom.device.ratings?.["耐压"] ??
        geom.device.ratings?.["额定电压"] ??
        (geom.device.description
          ? /(?:耐压|额定电压|Voltage Rating)[:：]\s*([^;；,，\s]+)/i.exec(geom.device.description)?.[1]?.trim()
          : undefined);
      return {
        ...comp,
        device: geom.device.name || comp.device,
        ...(!comp.symbol && geom.device.symbolName ? { symbol: geom.device.symbolName } : {}),
        ...(geom.device.footprintName && comp.footprint !== geom.device.footprintName
          ? { footprint: geom.device.footprintName }
          : {}),
        ...(!comp.libraryValue && libVal ? { libraryValue: libVal } : {}),
        ...(!comp.voltageRating && voltageRating ? { voltageRating } : {}),
        ...(!comp.lifecycle && geom.device.lifecycle ? { lifecycle: geom.device.lifecycle } : {}),
        ...(comp.stock === undefined && typeof geom.device.stock === "number" && geom.device.stock >= 0
          ? { stock: geom.device.stock }
          : {}),
        ...(!hasPins && geom.pins.length > 0 ? { customPins: geom.pins } : {}),
        ...(!hasPads && geom.pads.length > 0 ? { customPads: geom.pads } : {}),
        ...(!comp.symbolBBox && geom.symbolBBox ? { symbolBBox: geom.symbolBBox } : {}),
        ...(!comp.footprintBBox && geom.footprintBBox ? { footprintBBox: geom.footprintBBox } : {})
      };
    })
  };
}

export function createEprj3EngineService(
  workspaceRoot: string,
  deps?: Eprj3EngineServiceDeps
): Eprj3EngineService {
  const pendingDesigns = new Map<string, { spec: DesignSpec; movable: string[] }>();
  const designSpecCache = new Map<string, DesignSpec>();
  const autoPlaced = new Map<string, string[]>();
  const cacheKeyFor = (projectDir: string): string =>
    resolve(workspaceRoot, projectDir).replace(/[\\/]+$/, "").toLowerCase();

  return {
    getAutoPlacedRefs(projectDir) {
      return autoPlaced.get(cacheKeyFor(projectDir));
    },
    getCachedDesignSpec(projectDir: string): DesignSpec | undefined {
      return designSpecCache.get(cacheKeyFor(projectDir));
    },
    async readDesignSpecSnapshot(projectDir: string): Promise<DesignSpec | undefined> {
      const key = cacheKeyFor(projectDir);
      const cached = designSpecCache.get(key);
      if (cached) return cached;
      try {
        const loaded = await loadEprj3Project(workspaceRoot, projectDir);
        const snapshot = await readDesignSnapshot(workspaceRoot, loaded);
        if (snapshot) designSpecCache.set(key, snapshot);
        return snapshot;
      } catch {
        return undefined;
      }
    },
    async readUnroutedDesign(projectDir) {
      const loaded = await loadEprj3Project(workspaceRoot, projectDir);
      if (loaded.pcbs.length !== 1 || isOfflineDraft(loaded.projectDir)) return;
      const snapshot = await readDesignSnapshot(workspaceRoot, loaded);
      const placement = snapshot?.pcb?.autoPlace;
      if (typeof placement !== "object" || !placement.trialRoute || !placement.trackRules?.length || !placement.routeClearanceMil) return;
      const board = extractProjectGeometry(loaded).pcbs[0];
      if (board && !board.tracks.length && !board.vias.length && !board.hasPours) return snapshot;
    },

    async inspectProject(projectDir: string): Promise<Eprj3ProjectSummary> {
      const loaded = await loadEprj3Project(workspaceRoot, projectDir);
      return summarizeLoadedProject(loaded);
    },

    async copyProject(projectDir, targetDir) {
      const { summary, design } = await copyEprj3Project(workspaceRoot, projectDir, targetDir);
      const key = cacheKeyFor(summary.projectDir);
      if (design) designSpecCache.set(key, design);
      else designSpecCache.delete(key);
      autoPlaced.delete(key);
      return summary;
    },

    async queryGeometry(projectDir: string): Promise<Eprj3GeometryReport> {
      const loaded = await loadEprj3Project(workspaceRoot, projectDir);
      return extractProjectGeometry(loaded);
    },

    planDesign(rawSpec: unknown): Eprj3PlanReport {
      return planDesignSpec(rawSpec);
    },

    resolveReportOutputDir(projectDir, outDir) {
      return resolveSafeWritePath(workspaceRoot, outDir ?? join(projectOutputDir(workspaceRoot, projectDir), "reports"));
    },

    async buildDesign(
      rawSpec: unknown,
      options: Eprj3BuildOptions
    ): Promise<Eprj3BuildResult> {
      if (options.planOnly === true || options.mode === "offline") {
        const res = await buildEprj3Project(workspaceRoot, rawSpec, options);
        if (res.written) {
          await markOfflineDraft(res.projectDir, "离线矢量构建（mode='offline'）");
          designSpecCache.set(cacheKeyFor(res.projectDir), validateDesignSpec(rawSpec));
          autoPlaced.delete(cacheKeyFor(res.projectDir));
        }
        return res;
      }

      const cli = deps?.getCli?.();
      const library = deps?.getLibrary?.();
      if (!cli || !library) {
        throw new Error("工程构建需要同时启用 eda-cli 与 eda-library 插件");
      }
      const validated = validateDesignSpec(rawSpec);
      const missingBindingRefs = validated.components
        .filter((c) => !c.lcsc?.trim() && !c.device?.trim())
        .map((c) => c.ref);
      if (missingBindingRefs.length > 0) {
        throw new Error(
          `以下位号缺少立创商城 lcsc 或官方 device 绑定：${missingBindingRefs.join(", ")}。请先使用 eda_lib_search 与 eda_lib_resolve 核验真实器件与封装。`
        );
      }

      const doctor = await cli.doctor({ bootIfDisconnected: true });
      if (!doctor.ok || !doctor.connected) {
        throw new Error(`嘉立创EDA专业版 CLI 不可用，工程未生成：${doctor.message}`);
      }

      const { resolvedByRef, unresolvedRefs } = await resolveSpecDevicesFromLibrary(validated, library);
      if (unresolvedRefs.length > 0) {
        throw new Error(
          `以下位号未在嘉立创官方系统库或立创商城中匹配到真实器件：${unresolvedRefs.join(", ")}。请使用 eda_lib_search 重新检索有效立创 C 编号并用 eda_lib_resolve 确认封装。`
        );
      }

      const resolved = injectResolvedGeometry(validated, resolvedByRef);
      const trials: NonNullable<Eprj3PlanReport["placementTrials"]>[number][] = [];
      const materialized = materializeDesignSpec(resolved, trials);
      const plan = checkMaterializedDesign(resolved, materialized, trials);
      const projectDir = options.projectDir === undefined
        ? await newProjectOutputDir(workspaceRoot, materialized.projectName)
        : await resolveSafeWritePath(workspaceRoot, options.projectDir);
      if (!plan.ok) {
        return { ok: false, written: false, projectDir, plan };
      }

      const placed = new Set(validated.pcb?.place.map((p) => p.ref));
      const movable = options.overwrite ? [] : materialized.components.filter((c) => !placed.has(c.ref)).map((c) => c.ref);
      const inst = await instantiateDesignInClient({
        cli, library, workspaceRoot, spec: materialized, resolvedByRef,
        options: { ...options, projectDir, overwrite: options.projectDir !== undefined && options.overwrite === true }
      }).catch((error: unknown) => {
        if (error instanceof Error && "stageDir" in error && typeof error.stageDir === "string") {
          pendingDesigns.set(cacheKeyFor(error.stageDir), { spec: materialized, movable });
        }
        throw error;
      });
      if (!inst.ok) throw new ClientInstantiationError(inst.fallbackReason);
      const { loaded } = inst;
      designSpecCache.set(cacheKeyFor(loaded.projectDir), materialized);
      const clientNotes = [...(inst.notes ?? [])];
      await saveDesignSnapshot(workspaceRoot, loaded, materialized).catch(() => {
        clientNotes.push("跨会话验证缓存未保存，重启后请为验证提供原 DesignSpec。");
      });
      autoPlaced.set(cacheKeyFor(loaded.projectDir), movable);
      return {
        ok: true,
        written: true,
        projectDir: loaded.projectDir,
        manifestPath: loaded.manifestPath,
        plan,
        summary: summarizeLoadedProject(loaded),
        instantiationMode: "client",
        clientNotes
      };
    },

    async retryPublish(stageDir: string, asNew = false): Promise<Eprj3ProjectSummary> {
      const loaded = await retryEprj3Publication(workspaceRoot, stageDir, asNew);
      const pending = pendingDesigns.get(cacheKeyFor(stageDir));
      const key = cacheKeyFor(loaded.projectDir);
      if (pending) {
        designSpecCache.set(key, pending.spec);
        autoPlaced.set(key, pending.movable);
        await saveDesignSnapshot(workspaceRoot, loaded, pending.spec).catch(() => undefined);
      } else {
        designSpecCache.delete(key);
        autoPlaced.delete(key);
      }
      pendingDesigns.delete(cacheKeyFor(stageDir));
      return summarizeLoadedProject(loaded);
    },

    async patchProject(
      projectDir: string,
      operations: readonly Eprj3PatchOperation[]
    ): Promise<Eprj3PatchResult> {
      const result = await applyEprj3Patch(workspaceRoot, projectDir, operations);
      autoPlaced.delete(cacheKeyFor(projectDir));
      return result;
    }
  };
}
