/**
 * LinEDA Official Plugin - `.eprj3` 离线工程引擎插件 (eda-eprj3)
 *
 * 提供 `Eprj3EngineServiceKey`，并向 `ToolRegistryKey` 注册 5 个强类型工具：
 * - 只读工具（Plan/Build 均放行）：`eda_project_inspect`、`eda_geometry_query`、`eda_design_plan`
 * - 写入工具（需 Build 模式与审批治理）：`eda_project_build`、`eda_project_retry_publish`
 *
 * 公开入口：`lineda/eda/plugins/eprj3`（默认导出插件定义，供独立 LinCode 宿主装配）。
 */

import { randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";
import {
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition,
  type ToolDefinition
} from "lincode/sdk";
import {
  EdaLibraryServiceKey,
  Eprj3EngineServiceKey,
  JlcCliServiceKey,
  type EdaLibraryService,
  type Eprj3BuildResult,
  type Eprj3ProjectSummary
} from "../contracts/eda.ts";
import { createEprj3EngineService } from "../eprj3/service.ts";
import { withEdaOutcome } from "../shared/outcome.ts";
import { trackRepeatedSignature } from "../shared/convergence.ts";

export interface EdaEprj3PluginConfig {
  readonly rootDir: string;
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function hydrateDesignFromLibrary(
  rawDesign: unknown,
  library: EdaLibraryService | undefined
): Promise<{ readonly design: unknown; readonly footprintNotes: readonly string[] }> {
  if (!library || !isPlainObj(rawDesign) || !Array.isArray(rawDesign["components"])) {
    return { design: rawDesign, footprintNotes: [] };
  }

  // 第一阶段：收集命中内存/磁盘缓存或缺失缓存需按 lcsc/device 自动回源解析的器件，
  // 彻底避免跨会话/断点续跑时报错“未知符号预设”并迫使模型手贴 50+ 组 customPins/customPads
  const pendingQueries: { readonly lcsc?: string; readonly name?: string }[] = [];
  const seenPending = new Set<string>();
  for (const entry of rawDesign["components"]) {
    if (!isPlainObj(entry)) continue;
    const hasCustomPins = Array.isArray(entry["customPins"]) && entry["customPins"].length > 0;
    const hasCustomPads = Array.isArray(entry["customPads"]) && entry["customPads"].length > 0;
    if (hasCustomPins && hasCustomPads) continue;
    const lcsc = typeof entry["lcsc"] === "string" ? entry["lcsc"].trim().toUpperCase() : undefined;
    const device = typeof entry["device"] === "string" ? entry["device"].trim() : undefined;
    const symbol = typeof entry["symbol"] === "string" ? entry["symbol"].trim() : undefined;
    if (!lcsc && !device) continue;
    const hit =
      library.getCachedGeometry?.({ ...(lcsc ? { lcsc } : {}), ...(device ?? symbol ? { name: device ?? symbol } : {}) }) ??
      (lcsc ? library.getCachedGeometry?.({ lcsc }) : undefined) ??
      (device ? library.getCachedGeometry?.({ name: device }) : undefined);
    if (!hit) {
      const key = `${lcsc ?? ""}::${device ?? ""}`;
      if (!seenPending.has(key)) {
        seenPending.add(key);
        pendingQueries.push({ ...(lcsc ? { lcsc } : {}), ...(device ? { name: device } : {}) });
      }
    }
  }

  if (pendingQueries.length > 0) {
    try {
      if (library.resolveDeviceGeometries) {
        for (let i = 0; i < pendingQueries.length; i += 16) {
          await library.resolveDeviceGeometries(pendingQueries.slice(i, i + 16));
        }
      } else {
        for (const q of pendingQueries) {
          await library.resolveDeviceGeometry(q).catch(() => {});
        }
      }
    } catch {
      // 回源失败时交由后续校验门禁输出明确提示
    }
  }

  let changed = false;
  const footprintNotes: string[] = [];
  const hydratedComponents = rawDesign["components"].map((entry) => {
    if (!isPlainObj(entry)) return entry;
    const hasCustomPins = Array.isArray(entry["customPins"]) && entry["customPins"].length > 0;
    const hasCustomPads = Array.isArray(entry["customPads"]) && entry["customPads"].length > 0;
    const hasFpBBox = isPlainObj(entry["footprintBBox"]);

    const lcsc = typeof entry["lcsc"] === "string" ? entry["lcsc"].trim() : undefined;
    const device = typeof entry["device"] === "string" ? entry["device"].trim() : undefined;
    const symbol = typeof entry["symbol"] === "string" ? entry["symbol"].trim() : undefined;
    if (!lcsc && !device) return entry;

    const cached =
      library.getCachedGeometry?.({ lcsc, name: device ?? symbol }) ??
      (lcsc ? library.getCachedGeometry?.({ lcsc }) : undefined) ??
      (device ? library.getCachedGeometry?.({ name: device }) : undefined);
    if (!cached) return entry;

    const next: Record<string, unknown> = { ...entry };
    if (!hasCustomPins && cached.pins.length > 0) {
      next["customPins"] = cached.pins;
      changed = true;
    }
    if (!hasCustomPads && cached.pads.length > 0) {
      next["customPads"] = cached.pads;
      changed = true;
    }
    if (!hasFpBBox && cached.footprintBBox) {
      next["footprintBBox"] = cached.footprintBBox;
      changed = true;
    }
    if ((!symbol || symbol === "") && cached.device.symbolName) {
      next["symbol"] = cached.device.symbolName;
      changed = true;
    }
    if (!device && cached.device.name) {
      next["device"] = cached.device.name;
      changed = true;
    }
    const declaredFp = typeof entry["footprint"] === "string" ? entry["footprint"].trim() : "";
    if (cached.device.footprintName && (!declaredFp || declaredFp !== cached.device.footprintName)) {
      const ref = typeof entry["ref"] === "string" ? entry["ref"] : "?";
      if (declaredFp) {
        footprintNotes.push(
          `${ref}: 声明封装 '${declaredFp}' 已自动对齐为立创官方库真实封装 '${cached.device.footprintName}'`
        );
      }
      next["footprint"] = cached.device.footprintName;
      changed = true;
    }
    return next;
  });

  if (!changed) {
    return { design: rawDesign, footprintNotes };
  }
  return {
    design: {
      ...rawDesign,
      components: hydratedComponents
    },
    footprintNotes
  };
}

export function createEdaEprj3Plugin(): PluginDefinition<EdaEprj3PluginConfig> {
  return {
    id: "eda-eprj3",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [EdaLibraryServiceKey, JlcCliServiceKey],
    provides: [Eprj3EngineServiceKey],
    validateConfig(raw: unknown): EdaEprj3PluginConfig {
      const defaultRoot = process.env["EDA_PROJECTS_DIR"]?.trim() || process.cwd();
      if (raw === undefined || raw === null) {
        return { rootDir: resolve(defaultRoot) };
      }
      if (!isPlainObj(raw)) {
        throw new Error("eda-eprj3 配置必须是对象");
      }
      const rootDirRaw = raw["rootDir"];
      if (rootDirRaw !== undefined && typeof rootDirRaw !== "string") {
        throw new Error("eda-eprj3.rootDir 必须是字符串");
      }
      return {
        rootDir: resolve(rootDirRaw && rootDirRaw.trim() !== "" ? rootDirRaw : defaultRoot)
      };
    },
    activate(ctx, config) {
      const engine = createEprj3EngineService(config.rootDir, {
        getCli: () => ctx.getOptional(JlcCliServiceKey),
        getLibrary: () => ctx.getOptional(EdaLibraryServiceKey)
      });
      ctx.provide(Eprj3EngineServiceKey, engine);

      const tools = ctx.get(ToolRegistryKey);

      const inspectTool: ToolDefinition = {
        name: "eda_project_inspect",
        description:
          "只读检查指定 `.eprj3` 工程目录结构，返回原理图页、PCB、器件、导线、走线与过孔摘要。",
        parameters: {
          type: "object",
          properties: {
            projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录路径" }
          },
          required: ["projectDir"],
          additionalProperties: false
        },
        async execute(args) {
          const projectDir = String(args["projectDir"] ?? "");
          const summary = await engine.inspectProject(projectDir);
          await ctx.emit("eda:project:loaded", {
            projectDir: summary.projectDir,
            projectName: summary.projectName,
            sheetCount: summary.sheets.length,
            pcbCount: summary.pcbs.length
          });
          return JSON.stringify(summary);
        }
      };

      const geometryTool: ToolDefinition = {
        name: "eda_geometry_query",
        description:
          "只读提取 `.eprj3` 工程几何信息。默认 detail='summary' 返回紧凑摘要（器件坐标/封装/板框/统计，节省 85%+ Token）；需要逐脚/逐焊盘坐标时传 detail='pins'，需要走线与过孔 recordId/坐标（供客户端工具定位）传 detail='routing'（可配合 net 过滤），全量原始几何传 detail='full'。",
        parameters: {
          type: "object",
          properties: {
            projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录路径" },
            detail: {
              type: "string",
              enum: ["summary", "pins", "routing", "full"],
              description: "输出粒度：summary（默认，紧凑摘要）、pins（含引脚/焊盘坐标）、routing（走线/过孔 recordId 与坐标，支持 net 过滤）、full（全量原始几何）"
            },
            net: {
              type: "string",
              description: "可选（配合 detail='routing'）：仅返回指定网络名的走线与过孔明细，大幅节省 Token"
            }
          },
          required: ["projectDir"],
          additionalProperties: false
        },
        async execute(args) {
          const projectDir = String(args["projectDir"] ?? "");
          const detail =
            args["detail"] === "full" || args["detail"] === "pins" || args["detail"] === "routing"
              ? args["detail"]
              : "summary";
          const netFilter =
            typeof args["net"] === "string" && args["net"].trim() !== "" ? args["net"].trim() : undefined;
          const report = await engine.queryGeometry(projectDir);
          if (detail === "full") {
            return JSON.stringify(report);
          }
          if (detail === "routing") {
            const routingView = {
              projectName: report.projectName,
              projectDir: report.projectDir,
              detail,
              ...(netFilter ? { netFilter } : {}),
              pcbs: report.pcbs.map((p) => {
                const tracks = netFilter ? p.tracks.filter((t) => t.netName === netFilter) : p.tracks;
                const vias = netFilter ? p.vias.filter((v) => v.netName === netFilter) : p.vias;
                return {
                  pcbName: p.pcbName,
                  relPath: p.relPath,
                  trackCount: tracks.length,
                  viaCount: vias.length,
                  tracks: tracks.map((t) => ({
                    id: t.recordId,
                    net: t.netName,
                    layer: t.layerId,
                    w: t.width,
                    from: t.start,
                    to: t.end
                  })),
                  vias: vias.map((v) => ({
                    id: v.recordId,
                    net: v.netName,
                    at: v.center,
                    hole: v.holeDiameter,
                    dia: v.viaDiameter
                  }))
                };
              })
            };
            return JSON.stringify(routingView);
          }
          const compact = {
            projectName: report.projectName,
            projectDir: report.projectDir,
            detail,
            sheets: report.sheets.map((s) => ({
              sheetName: s.sheetName,
              wireCount: s.wires.length,
              components: s.components
                .filter((c) => c.kind === "component")
                .map((c) => ({
                  ref: c.designator,
                  value: c.value,
                  origin: c.origin,
                  rot: c.rotation,
                  bbox: c.bbox,
                  ...(detail === "pins"
                    ? { pins: c.pins.map((p) => ({ n: p.number, name: p.name, at: p.sheetAt, net: p.netName })) }
                    : { pinCount: c.pins.length })
                }))
            })),
            pcbs: report.pcbs.map((p) => ({
              pcbName: p.pcbName,
              outline: p.outline ? { bbox: p.outline.bbox, wMil: p.outline.widthMil, hMil: p.outline.heightMil } : null,
              trackCount: p.tracks.length,
              viaCount: p.vias.length,
              components: p.components.map((c) => ({
                ref: c.designator,
                fp: c.footprintName,
                origin: c.origin,
                angle: c.angle,
                layer: c.isBottomLayer ? "bottom" : "top",
                bbox: c.bbox,
                ...(detail === "pins"
                  ? { pads: c.pads.map((pd) => ({ n: pd.number, at: pd.pcbAt, net: pd.netName })) }
                  : { padCount: c.pads.length })
              }))
            }))
          };
          return JSON.stringify(compact);
        }
      };

      const DESIGN_SPEC_SCHEMA_HINT =
        "结构化 DesignSpec 对象：{ projectName, schematicTitle?, pcbTitle?, sheets?, " +
        "board: { widthMm, heightMm, layers?: 2|4 }, " +
        "components: [{ ref, value, symbol, footprint, device?, lcsc, ncPins?: ['6'] }], " +
        "ncPins?: { [ref]: ['6'] }（顶层悬空声明语法糖，自动合并进组件级；两处都必须用引脚编号字符串，不能用引脚名如 'STDBY'）, " +
        "nets: { [netName]: ['U1.1','R1.2'] }, " +
        "evidence?: [{ ref, sourceUrl, locator, finding }], " +
        "batteryCharging?: { chargerRef, cellMaxChargeVoltage, cellMaxChargeCurrentMa, usbInputLimitMa }, " +
        "sch: { autoWire: true, autoPlaceGroups?: [['J1','C1'],['U1','C2']], place?: [{ ref, sheet?, x, y, rotation? }], flags?, wires? }, " +
        "pcb?: { autoPlace?: boolean | { marginMil?, clearanceMil?, proximity?: [{ ref, nearRef, pin?, nearPin?, maxDistanceMil }] }, edgeAccess?: [{ ref, edge, mouthXMil, mouthYMil, outwardAngle, maxInsetMil }], place?: [{ ref, xMil, yMil, angle?, layer?, locked? }], tracks?, vias? }, " +
        "intent?: [{ kind:'usb_c_cc'|'ldo_decoupling'|'voltage_divider'|'led_current_limit'|'diff_pair'|'buck_converter', description, refs, params? }] }。" +
        "铁律：① 所有器件必须先经 eda_lib_search + eda_lib_resolve 核验真实立创 C 编号与封装，填 lcsc 即可自动注入真实引脚/焊盘/封装外框；" +
        "② 设 sch.autoWire: true；以 autoPlaceGroups 按信号流提供位号分组，由工具生成默认落点，也可显式提供 10 mil 单位的落点；" +
        "③ 插接器先按机械图填写 edgeAccess，插口中心和出线角为封装本地坐标（outwardAngle：0=+X、逆时针为正，随器件 angle 旋转；器件 angle=0 时 top 边填 90、right 填 0、bottom 填 270、left 填 180），同时锁定 pcb.place（locked: true）。关键去耦同时给出 pin/nearPin 以按焊盘中心约束；" +
        "④ 工程绘制与保存必须使用嘉立创EDA专业版 CLI；" +
        "⑤ Q/D/J 等分立器件的引脚编号一律以 eda_lib_pins/eda_lib_resolve 返回为准，禁止按惯例假设（如 1=阳极、2=C）；预检报错中括号内的引脚名是权威数据，与假设冲突时先修正假设；有意悬空用 ncPins，禁止造共享 'NC' 网络。";

      const normalizeProjectDirArg = (rawDir: string): string => {
        const trimmed = rawDir.trim().replace(/[\\/]+$/, "");
        // 若调用方误将文件夹路径写成 foo/bar.eprj3，自动去掉多余的 .eprj3 后缀以免生成嵌套 .eprj3/.eprj3
        return trimmed.toLowerCase().endsWith(".eprj3") ? trimmed.slice(0, -6) : trimmed;
      };

      const planAttempts = new Map<string, string[]>();

      let latestPlan: {
        readonly id: string;
        readonly input: Awaited<ReturnType<typeof hydrateDesignFromLibrary>>;
      } | undefined;

      const planTool: ToolDefinition = {
        name: "eda_design_plan",
        description:
          "只读预检 DesignSpec：注入器件库几何、生成原理图和 PCB 落点并检查连通性、布局与器件距离。PCB 坐标及距离使用 mil。不会写盘。成功时返回 planId，请直接交给 eda_project_build。失败时默认仅返回问题和计数；只有明确需要绝对坐标时才设置 includeGeometry=true。",
        parameters: {
          type: "object",
          properties: {
            design: { type: "object", description: DESIGN_SPEC_SCHEMA_HINT },
            includeGeometry: {
              type: "boolean",
              description: "是否返回全量 resolvedPins/resolvedPads 坐标明细（默认 false；成功或失败均仅返回问题、警告和计数，确需坐标定位时才设 true）"
            }
          },
          required: ["design"],
          additionalProperties: false
        },
        async execute(args) {
          const library = ctx.getOptional(EdaLibraryServiceKey);
          const input = await hydrateDesignFromLibrary(args["design"], library);
          const { design, footprintNotes } = input;
          latestPlan = undefined;
          const report = engine.planDesign(design);
          if (report.ok) {
            planAttempts.delete(report.projectName);
          }
          const planId = report.ok ? randomUUID() : undefined;
          if (planId !== undefined) latestPlan = { id: planId, input };
          const includeGeometry = args["includeGeometry"] === true;
          const payload = includeGeometry
            ? { ...report, ...(footprintNotes.length ? { footprintNotes } : {}) }
            : {
                ok: report.ok,
                projectName: report.projectName,
                errors: report.errors,
                warnings: report.warnings,
                resolvedComponentCount: Object.keys(report.resolvedPins).length,
                resolvedPinCount: Object.values(report.resolvedPins).reduce(
                  (acc, m) => acc + Object.keys(m).length,
                  0
                ),
                resolvedPadCount: Object.values(report.resolvedPads).reduce(
                  (acc, m) => acc + Object.keys(m).length,
                  0
                ),
                ...(footprintNotes.length ? { footprintNotes } : {})
              };
          const firstIssue = report.errors[0];
          let convergence: { readonly attempt: number; readonly stop: boolean; readonly reason: string } | undefined;
          if (!report.ok) {
            const firstError = report.errors[0];
            const signature = `${firstError?.code ?? "UNKNOWN"}|${firstError?.fieldPath ?? ""}`;
            const history = planAttempts.get(report.projectName) ?? [];
            const tracked = trackRepeatedSignature(history, signature, 3);
            planAttempts.set(report.projectName, history);
            if (tracked.stop || tracked.attempt >= 8) {
              convergence = {
                attempt: tracked.attempt,
                stop: true,
                reason: tracked.stop ? "相同预检错误签名连续出现 3 次" : "该工程累计预检失败达到 8 次"
              };
            }
          }
          const nextStep = report.ok
            ? "将 planId 交给 eda_project_build；新建时可省略 projectDir，设计变更后重新预检。"
            : convergence
              ? "停止修改 DesignSpec；向用户报告该错误、已尝试的修正与需要用户提供的信息。"
              : firstIssue
              ? `按 ${firstIssue.fieldPath ?? "对应 DesignSpec 字段"} 修正：${firstIssue.fixHint}；然后重新运行 eda_design_plan。`
              : "检查预检错误详情，修正 DesignSpec 后重新运行 eda_design_plan。";
          return JSON.stringify(withEdaOutcome(
            { ...payload, ...(planId !== undefined ? { planId } : {}), ...(convergence ? { convergence } : {}) },
            {
              status: convergence ? "failed" : (report.ok ? "succeeded" : "failed"),
              summary: report.ok ? "离线写入预检通过。" : firstIssue?.message ?? "离线写入预检未通过。",
              nextStep,
              ...(convergence ? { code: "convergence-stop" } : (!report.ok && firstIssue ? { code: firstIssue.code } : {}))
            }
          ));
        }
      };

      const emitPublished = (summary: Eprj3ProjectSummary) => ctx.emit("eda:project:changed", {
        projectDir: summary.projectDir,
        projectName: summary.projectName,
        action: "build",
        modifiedFiles: [
          basename(summary.manifestPath),
          ...summary.sheets.map((s) => s.relPath),
          ...summary.pcbs.map((p) => p.relPath)
        ]
      });

      const buildTool: ToolDefinition = {
        name: "eda_project_build",
        description:
          "通过嘉立创EDA专业版 CLI 构建并保存 `.eprj3` 工程。优先传入 eda_design_plan 最近成功返回的 planId，或直接传入 design，两者只能选一个。客户端断连、实例化或保存失败时停止。若发布错误返回暂存路径，使用 eda_project_retry_publish 重试。",
        parameters: {
          type: "object",
          properties: {
            projectDir: {
              type: "string",
              description: "可选。省略时在 output/<工程名> 新建，同名自动加编号。明确重建时传原工程目录。"
            },
            design: { type: "object", description: DESIGN_SPEC_SCHEMA_HINT },
            planId: { type: "string", description: "最近一次成功预检返回的 planId；传此字段时省略 design" },
            planOnly: { type: "boolean", description: "true 时仅预检不落盘" },
            overwrite: { type: "boolean", description: "是否允许覆盖已有工程（默认 false）" },
            mode: {
              type: "string",
              enum: ["client", "auto"],
              description: "默认 client，兼容旧值 auto，两者均要求嘉立创EDA CLI 成功保存"
            },
            includeGeometry: {
              type: "boolean",
              description: "是否在返回值中包含 plan.resolvedPins/resolvedPads 全量坐标（默认 false；成功或失败均仅返回问题、警告和计数，确需坐标定位时才设 true）"
            }
          },
          additionalProperties: false
        },
        async execute(args) {
          const buildFailure = (message: string, nextStep: string, code?: string): string =>
            JSON.stringify(withEdaOutcome(
              { ok: false, written: false, error: message },
              {
                status: "failed",
                summary: message,
                nextStep,
                ...(code ? { code } : {})
              }
            ));
          const mode = args["mode"];
          if (mode !== undefined && mode !== "client" && mode !== "auto") {
            return buildFailure(
              "工程构建仅支持嘉立创EDA CLI。",
              "使用 client 或 auto 模式；只需预检时调用 eda_design_plan。",
              "unsupported-build-mode"
            );
          }
          const design = args["design"];
          const planId = args["planId"];
          if ((planId === undefined) === (design === undefined)) {
            return buildFailure(
              "构建需要 planId 或 design，且只能传其中一个。",
              "提供最近一次成功预检的 planId，或直接提供 design；不可同时提供。"
            );
          }
          const cached = planId === undefined ? undefined : latestPlan;
          if (planId !== undefined && cached?.id !== planId) {
            return buildFailure(
              "planId 无效或已过期。",
              "重新调用 eda_design_plan 获取最新 planId，然后重试构建。",
              "expired-plan"
            );
          }
          let hydrated: unknown;
          let footprintNotes: readonly string[];
          try {
            const input = cached?.input ??
              await hydrateDesignFromLibrary(design, ctx.getOptional(EdaLibraryServiceKey));
            hydrated = input.design;
            footprintNotes = input.footprintNotes;
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return buildFailure(
              message,
              "检查器件库服务和缓存连接后重新预检；若错误指出具体器件，先修正器件标识或几何。",
              "library-hydration-failed"
            );
          }
          let result: Eprj3BuildResult;
          try {
            result = await engine.buildDesign(hydrated, {
              ...(typeof args["projectDir"] === "string"
                ? { projectDir: normalizeProjectDirArg(args["projectDir"]) }
                : {}),
              ...(typeof args["planOnly"] === "boolean" ? { planOnly: args["planOnly"] } : {}),
              ...(typeof args["overwrite"] === "boolean" ? { overwrite: args["overwrite"] } : {}),
              mode: "client"
            });
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            const stageDir =
              typeof error === "object" && error !== null && "stageDir" in error &&
              typeof error.stageDir === "string"
                ? error.stageDir
                : undefined;
            return JSON.stringify(withEdaOutcome(
              { ok: false, written: false, error: message, ...(stageDir ? { stageDir } : {}) },
              {
                status: stageDir ? "partial" : "failed",
                summary: message,
                nextStep: stageDir
                  ? `已保留经客户端保存和回读验证的暂存成果。调用 eda_project_retry_publish，stageDir=${stageDir}；不要重新构建。`
                  : "根据 error 修正明确指出的输入或恢复嘉立创EDA CLI 后重试；确认原因前不要重复写入。",
                ...(stageDir ? { code: "publish-pending" } : {})
              }
            ));
          }
          if (result.written && result.summary) {
            await emitPublished(result.summary);
          }
          const includeGeometry = args["includeGeometry"] === true;
          const compactPlan = includeGeometry
            ? result.plan
            : {
                ok: result.plan.ok,
                projectName: result.plan.projectName,
                errors: result.plan.errors,
                warnings: result.plan.warnings,
                resolvedPinCount: Object.values(result.plan.resolvedPins).reduce(
                  (acc, m) => acc + Object.keys(m).length,
                  0
                ),
                resolvedPadCount: Object.values(result.plan.resolvedPads).reduce(
                  (acc, m) => acc + Object.keys(m).length,
                  0
                )
              };
          const payload: Record<string, unknown> = {
            ...result,
            plan: compactPlan,
            ...(footprintNotes.length ? { footprintNotes } : {})
          };
          const firstIssue = result.plan.errors[0];
          const success = result.ok && result.written;
          return JSON.stringify(withEdaOutcome(payload, {
            status: success ? "succeeded" : result.ok ? "partial" : "failed",
            summary: success ? "客户端构建、保存、回读与发布均已确认。" :
              firstIssue?.message ?? "工程尚未完成客户端保存和发布。",
            nextStep: success
              ? "运行客户端 DRC、铺铜复核和截图检查；这些客户端实测项目尚不能由离线构建替代。"
              : firstIssue
                ? `按 ${firstIssue.fieldPath ?? "对应 DesignSpec 字段"} 修正：${firstIssue.fixHint}；再预检并构建。`
                : "检查 saved、written 和错误详情；若返回 stageDir，使用 eda_project_retry_publish，不要重新构建。",
            ...(!success && firstIssue ? { code: firstIssue.code } : {})
          }));
        }
      };

      const retryPublishTool: ToolDefinition = {
        name: "eda_project_retry_publish",
        description: "将嘉立创EDA CLI 已保存并经 LinEDA 回读验证的暂存工程重新发布到原目标。",
        parameters: {
          type: "object",
          properties: {
            stageDir: { type: "string", description: "eda_project_build 发布失败时返回的暂存目录" }
          },
          required: ["stageDir"],
          additionalProperties: false
        },
        async execute(args) {
          const stageDir = args["stageDir"];
          if (typeof stageDir !== "string" || !stageDir.trim()) throw new Error("stageDir 必须是非空路径");
          try {
            const summary = await engine.retryPublish(stageDir);
            await emitPublished(summary);
            return JSON.stringify(withEdaOutcome(
              { ok: true, written: true, instantiationMode: "client", summary },
              {
                status: "succeeded",
                summary: "已将原暂存成果发布到目标工程。",
                nextStep: "继续客户端 DRC、铺铜与截图复核；无需重新构建。"
              }
            ));
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return JSON.stringify(withEdaOutcome(
              { ok: false, written: false, stageDir, error: message },
              {
                status: "partial",
                summary: message,
                nextStep: `暂存成果尚未发布。先检查目标是否被客户端占用或是否已被修改，再用同一 stageDir=${stageDir} 调用 eda_project_retry_publish；不要覆盖目标或重新构建。`,
                code: "publish-pending"
              }
            ));
          }
        }
      };

      for (const tool of [inspectTool, geometryTool, planTool, buildTool, retryPublishTool]) {
        ctx.onDispose(tools.register(tool));
      }
    }
  };
}

/** 公开子路径入口默认导出：独立 LinCode 宿主经 `packageName` + `subpath` 装配。 */
export default createEdaEprj3Plugin();
