/**
 * LinEDA - `.eprj3` 离线工程引擎服务实现 (service)
 *
 * 组合 project-loader、geometry、project-builder 与 patcher，
 * 对外实现 `Eprj3EngineService` 契约，严格遵循 `src/eda/**` 分层边界。
 */

import { resolve } from "node:path";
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
} from "../../contracts/services/eda.ts";
import { resolveSafeWritePath } from "../../core/shared/path-guard.ts";
import {
  instantiateDesignInClient,
  resolveSpecDevicesFromLibrary
} from "../cli/instantiator.ts";
import { runPrewriteConnectivityGate } from "../design/connectivity-gate.ts";
import {
  buildEprj3Project,
  materializeDesignSpec,
  planDesignSpec
} from "../design/project-builder.ts";
import { validateDesignSpec } from "../design/spec-validator.ts";
import { extractProjectGeometry } from "./geometry.ts";
import { applyEprj3Patch } from "./patcher.ts";
import { loadEprj3Project, summarizeLoadedProject } from "./project-loader.ts";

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
      return {
        ...comp,
        ...(!comp.device ? { device: geom.device.name } : {}),
        ...(geom.device.footprintName && comp.footprint !== geom.device.footprintName
          ? { footprint: geom.device.footprintName }
          : {}),
        ...(!hasPins && geom.pins.length > 0 ? { customPins: geom.pins } : {}),
        ...(!hasPads && geom.pads.length > 0 ? { customPads: geom.pads } : {}),
        ...(!comp.footprintBBox && geom.footprintBBox ? { footprintBBox: geom.footprintBBox } : {})
      };
    })
  };
}

export function createEprj3EngineService(
  workspaceRoot: string,
  deps?: Eprj3EngineServiceDeps
): Eprj3EngineService {
  const designSpecCache = new Map<string, DesignSpec>();
  const cacheKeyFor = (projectDir: string): string =>
    resolve(workspaceRoot, projectDir).replace(/[\\/]+$/, "").toLowerCase();

  return {
    getCachedDesignSpec(projectDir: string): DesignSpec | undefined {
      return designSpecCache.get(cacheKeyFor(projectDir));
    },

    async inspectProject(projectDir: string): Promise<Eprj3ProjectSummary> {
      const loaded = await loadEprj3Project(workspaceRoot, projectDir);
      return summarizeLoadedProject(loaded);
    },

    async queryGeometry(projectDir: string): Promise<Eprj3GeometryReport> {
      const loaded = await loadEprj3Project(workspaceRoot, projectDir);
      return extractProjectGeometry(loaded);
    },

    planDesign(rawSpec: unknown): Eprj3PlanReport {
      return planDesignSpec(rawSpec);
    },

    async buildDesign(
      rawSpec: unknown,
      options: Eprj3BuildOptions
    ): Promise<Eprj3BuildResult> {
      const mode = options.mode ?? "auto";
      if (options.planOnly === true || mode === "offline") {
        const res = await buildEprj3Project(workspaceRoot, rawSpec, options);
        if (res.written) {
          designSpecCache.set(cacheKeyFor(res.projectDir), validateDesignSpec(rawSpec));
        }
        return res;
      }

      const cli = deps?.getCli?.();
      const library = deps?.getLibrary?.();
      const validated = validateDesignSpec(rawSpec);
      const missingBindingRefs = validated.components
        .filter((c) => !c.lcsc?.trim() && !c.device?.trim())
        .map((c) => c.ref);

      if (cli && library) {
        const doctor = await cli.doctor({ bootIfDisconnected: true });
        if (doctor.ok && doctor.connected) {
          if (missingBindingRefs.length > 0) {
            throw new Error(
              `嘉立创客户端在线（mode='${mode}'），严禁静默生成未入库假封装！以下位号缺少立创商城 lcsc 或官方 device 绑定：${missingBindingRefs.join(", ")}。请先使用 eda_lib_search 与 eda_lib_resolve 核验真实器件与封装后再构建（仅离线草稿可显式传 mode='offline'）。`
            );
          }

          const { resolvedByRef, unresolvedRefs } = await resolveSpecDevicesFromLibrary(
            validated,
            library
          );
          if (unresolvedRefs.length > 0) {
            throw new Error(
              `以下位号未在嘉立创官方系统库/立创商城中匹配到真实器件，已阻止回退假封装：${unresolvedRefs.join(", ")}。请使用 eda_lib_search 重新检索有效立创 C 编号并用 eda_lib_resolve 确认封装。`
            );
          }

          const enriched = injectResolvedGeometry(validated, resolvedByRef);
          const materialized = materializeDesignSpec(enriched);
          const plan = runPrewriteConnectivityGate(materialized);
          const projectDir = await resolveSafeWritePath(workspaceRoot, options.projectDir);
          if (!plan.ok) {
            return {
              ok: false,
              written: false,
              projectDir,
              plan
            };
          }
          try {
            const inst = await instantiateDesignInClient({
              cli,
              library,
              workspaceRoot,
              spec: materialized,
              options,
              resolvedByRef
            });
            if (inst.ok) {
              const loaded = await loadEprj3Project(workspaceRoot, options.projectDir);
              const summary = summarizeLoadedProject(loaded);
              designSpecCache.set(cacheKeyFor(loaded.projectDir), materialized);
              return {
                ok: true,
                written: true,
                projectDir: loaded.projectDir,
                manifestPath: loaded.manifestPath,
                plan,
                summary,
                instantiationMode: "client",
                clientNotes: inst.notes
              };
            }
            if (mode === "client") {
              throw new Error(inst.fallbackReason ?? "嘉立创EDA客户端实例化未成功");
            }
            const offline = await buildEprj3Project(workspaceRoot, enriched, {
              ...options,
              overwrite: true
            });
            if (offline.written) {
              designSpecCache.set(cacheKeyFor(offline.projectDir), materialized);
            }
            return {
              ...offline,
              clientNotes: [
                `已自动回退离线矢量构建: ${inst.fallbackReason ?? "客户端实例化未完成"}`
              ]
            };
          } catch (err: unknown) {
            if (mode === "client") {
              throw err;
            }
            const msg = err instanceof Error ? err.message : String(err);
            const offline = await buildEprj3Project(workspaceRoot, enriched, {
              ...options,
              overwrite: true
            });
            if (offline.written) {
              designSpecCache.set(cacheKeyFor(offline.projectDir), materialized);
            }
            return {
              ...offline,
              clientNotes: [`客户端两阶段实例化异常，已自动回退离线矢量构建: ${msg}`]
            };
          }
        } else if (mode === "client") {
          throw new Error(
            `mode='client' 需要嘉立创EDA专业版 CLI 可用，当前状态: ok=${String(doctor.ok)}, connected=${String(doctor.connected)} (${doctor.message})`
          );
        }
      } else if (mode === "client") {
        throw new Error("mode='client' 需要同时启用 eda-cli 与 eda-library 插件");
      }

      const offlineRes = await buildEprj3Project(workspaceRoot, rawSpec, options);
      if (offlineRes.written) {
        designSpecCache.set(cacheKeyFor(offlineRes.projectDir), validated);
      }
      return offlineRes;
    },

    async patchProject(
      projectDir: string,
      operations: readonly Eprj3PatchOperation[]
    ): Promise<Eprj3PatchResult> {
      return applyEprj3Patch(workspaceRoot, projectDir, operations);
    }
  };
}
