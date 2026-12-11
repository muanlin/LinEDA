/**
 * LinEDA - 多角色硬件子代理编排、防震荡收敛守卫与透明交付报告服务 (orchestrator)
 *
 * 落实行业 AI-EDA 实战经验：
 * - 三角色隔离职责（原理图工程师 / PCB Layout 工程师 / 只读硬件独立评审员）；
 * - 迭代上限与震荡检测：连续 2 轮错误数未下降立即停止并汇报阻塞原因，杜绝无限重写死循环；
 * - 透明交付报告：固定区分「本地离线已证明」「客户端已复核」「仍须客户端人工复核」与已知物理限制。
 */

import type {
  EdaClientDrcResult,
  EdaConvergenceStatus,
  EdaDeliveryReport,
  EdaDrcRules,
  EdaManufactureService,
  EdaPcbTrackRuleSpec,
  EdaScreenshotItem,
  EdaVerifyService,
  EdaWorkflowRole,
  EdaWorkflowService,
  Eprj3EngineService
} from "../contracts/eda.ts";
import { formatDesignRules } from "./design-rules.ts";

export async function routeAndReviewDesign(
  eprj3: Eprj3EngineService,
  manufacture: EdaManufactureService,
  projectDir: string,
  trackRules: readonly EdaPcbTrackRuleSpec[],
  clearanceMil?: number,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const before = await eprj3.queryGeometry(projectDir);
  if (before.pcbs.length !== 1 || !before.pcbs[0]) {
    return { ok: false, stage: "board", message: "规则布线工作流需要恰好一张 PCB" };
  }
  const knownNets = new Set(before.pcbs[0].components.flatMap((part) =>
    part.pads.flatMap((pad) => pad.netName ? [pad.netName] : [])
  ));
  const unknown = trackRules.flatMap((rule) => rule.nets.filter((net) => !knownNets.has(net)));
  if (unknown.length) return { ok: false, stage: "rules", unknown };
  signal?.throwIfAborted();
  const rules = await manufacture.managePcbRules(projectDir, {
    action: "configure", trackRules, ...(clearanceMil !== undefined ? { clearanceMil } : {})
  });
  if (!rules.ok || !trackRules.every((rule) => rules.appliedTrackRules?.includes(rule.name))) {
    return { ok: false, stage: "rules", rules, next: "核对客户端实际应用的网络类规则" };
  }
  const route = await manufacture.runClientAutoRoute(projectDir, {
    strategy: "netclass_astar", save: true, clearExisting: false, signal
  });
  signal?.throwIfAborted();
  if (route.persistence === "pending") {
    return {
      ok: false, stage: "routing", route,
      next: "先用 eda_pcb_autoroute(verifyOnly=true) 核对落盘。确认已提交但仅部分落盘时，用 resumePending=true 从当前磁盘增量补线"
    };
  }
  if (!route.saved && !route.ok) {
    return {
      ok: false, stage: "routing", route,
      next: route.unroutedNets?.length ? "查看未布通网络及端点，调整局部布局后再试" : route.message
    };
  }
  const pcb = (await eprj3.queryGeometry(projectDir)).pcbs[0];
  const widths = trackRules.flatMap((rule) => rule.nets.map((net) => {
    const tracks = pcb?.tracks.filter((track) => track.netName === net) ?? [];
    const narrowest = tracks.reduce<typeof tracks[number] | undefined>(
      (best, track) => !best || track.width < best.width ? track : best, undefined
    );
    return {
      net,
      requiredMil: rule.minMil,
      actualMil: narrowest?.width,
      narrowestTrack: narrowest?.recordId,
      ok: narrowest !== undefined && narrowest.width + 0.0001 >= rule.minMil
    };
  }));
  const parts = new Map(pcb?.components.map((part) => [part.designator, part]));
  const placement = eprj3.getCachedDesignSpec?.(projectDir)?.pcb?.autoPlace;
  const proximity = typeof placement === "object" ? (placement.proximity ?? []).map((intent) => {
    const first = parts.get(intent.ref);
    const second = parts.get(intent.nearRef);
    const a = intent.pin ? first?.pads.find((pad) => pad.number === intent.pin)?.pcbAt : first?.origin;
    const b = intent.nearPin ? second?.pads.find((pad) => pad.number === intent.nearPin)?.pcbAt : second?.origin;
    const actualMil = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : undefined;
    return { ...intent, actualMil, ok: actualMil !== undefined && actualMil <= intent.maxDistanceMil };
  }) : [];
  let drc: EdaClientDrcResult | undefined;
  let drcError: string | undefined;
  try {
    drc = await manufacture.runClientPcbDrc?.(projectDir);
  } catch (err) {
    drcError = err instanceof Error ? err.message : String(err);
  }
  const ok = route.ok && widths.every((item) => item.ok) && proximity.every((item) => item.ok) && drc?.ok === true;
  return {
    ok, stage: "review", route, widths, proximity, drc, drcError,
    next: ok ? "按目标检查铺铜与导出" : "结合未布通网络、实际距离、线宽与 DRC 定位局部修复"
  };
}

const KNOWN_LIMITATIONS: readonly string[] = [
  "本地离线 DRC 采用 AABB 近似几何计算，不涵盖圆弧走线、泪滴与板厂特定蚀刻公差。",
  "底层（BottomLayer）贴装器件在本地仅作近似 X 镜像换算，存在底层器件的板卡必须以嘉立创EDA客户端真实 DRC 为准。",
  "铺铜区域由 AI 规划并经客户端填充重建，但孤岛清除、热焊盘连接与回流平面分割需在客户端人工复核。",
  "经客户端自动布线或自定义脚本生成的铜线直接存于 .epcb2，不在 DesignSpec 内，切勿使用 overwrite=true 全量重建覆盖。"
];

export function buildHardwareRolePrompt(role: EdaWorkflowRole, taskContext: string): string {
  switch (role) {
    case "schematic-engineer":
      return [
        "你当前扮演【资深原理图硬件工程师】角色。",
        "硬性规范：",
        "1. 【先选型核库再设计】全部 BOM 器件必须先用 eda_lib_search(queries=[...], preferredFootprint=...) 一次性批量在嘉立创系统库与立创商城检索，再用 eda_lib_resolve(items=[...]) 一次性批量拉取官方真实引脚、封装名、footprintSizeMm 与 description（核对同步 vs 异步拓扑——如 TPS54202/TPS54302 为同步降压内置下管，无需额外续流肖特基二极管，确认 Vref、耐压/电流余量与封装大小），严禁凭记忆猜脚位或跳过库校验。",
        "2. 启用 sch.autoWire: true 与 eda_project_build(mode='client') 官方两阶段实例化；所有元件置于 A4 安全区 x∈[100, 1060], y∈[230, 740]（严格避开右下角标题栏 y<=200），按「左输入端子/滤波 → 中主控 IC → 右水平功率电感/输出滤波/反馈分压/输出端子」紧凑从左到右排布；并联电容水平间距 >= 75、主控周边留白 >= 150；功率电感水平、去耦电容与分压电阻竖直；value 统一写简洁工程值（如 10uH/3A、100k、100nF）。",
        "3. 显式落实硬件暗知识（如异步 Buck 配肖特基续流二极管 K→SW、A→GND；USB-C CC1/CC2 独立 5.1kΩ 下拉；NC 引脚不得连线；FB 分压按真实 Vref 核算）。",
        "4. 先跑 eda_design_plan 预检，构建后直接跑 eda_verify_all（自动复用缓存的 DesignSpec，无需重复传参）、eda_client_drc 与 eda_render_screenshot 视觉自检清零问题。",
        "",
        formatDesignRules("schematic"),
        "",
        `任务上下文：\n${taskContext}`
      ].join("\n");

    case "pcb-layout-engineer":
      return [
        "你当前扮演【资深 PCB Layout 工程师】角色。",
        "硬性规范：",
        "1. 采用连通性驱动与功能分区短走线布局：输入接口靠左板边、输出接口靠右板边、主控居中偏左；热回路器件（Cin 紧靠 IC.VIN、L1 紧靠 IC.SW、Cboot 紧靠 BOOT/SW、Cout 紧靠 L1.VOUT）紧贴对应焊盘，敏感 FB 分压贴近 IC.FB 且远离 SW 噪声节点，严禁机械顺序排成一排。",
        "2. 严格区分原理图（10 mil）与 PCB（mil）尺度；局部调整使用原理图或 PCB 客户端工具，严禁覆盖锁定器件与既有手工布线。",
        "3. 布线前可调用 eda_pcb_rules(action='configure') 在嘉立创EDA设计规则管理器设定网络类线宽、间距与铺铜连接方式（规则自动同步至 eda_pcb_autoroute）；布线采用规则驱动双层布线（strategy='netclass_astar'），再调用 eda_pcb_pour 按需选择发散花焊盘（spoke）或大电流全连接（direct）完成铺铜重建。",
        "4. 布线完成后必须执行 eda_verify_drc（checkRouted: true，含 D015/D016）、eda_verify_netlist、eda_client_drc(doc='pcb') 与 eda_render_screenshot 复核。",
        "",
        formatDesignRules("power"),
        "",
        formatDesignRules("signal"),
        "",
        formatDesignRules("pour_and_rules"),
        "",
        `任务上下文：\n${taskContext}`
      ].join("\n");

    case "hardware-reviewer":
      return [
        "你当前扮演【独立只读硬件评审员】角色（禁止修改任何工程文件）。",
        "审查清单（Definition of Done 红线）：",
        "1. 运行 eda_verify_all（checkRouted: true）检查 Format / ERC / Layout Lint(含 L006) / Design Intent(含 I006–I010) / Netlist / Local DRC(含 D015/D016)。",
        "2. 必须检查 eda_client_drc(doc='all') 的原理图及 PCB DRC 结果、eda_client_netlist 的器件与网络，以及 eda_render_screenshot 的客户端画布图（核对符号、丝印、位号和铺铜）。",
        "3. 逐条输出按严重度分级的问题清单、精确坐标与最小可行修复建议，未达完工红线绝不放行，并明确列出仍须在嘉立创EDA客户端人工复核的项目。",
        "",
        `任务上下文：\n${taskContext}`
      ].join("\n");
  }
}

/**
 * 评估多轮修复收敛状态，防止 LLM 在 DRC 报错闭环中陷入死循环或震荡：
 * - errorCount === 0：立即收敛通过；
 * - 达到 maxIterations：停止；
 * - 连续两轮未见错误数净减少（curr >= prev 且 prev >= prev2）：判定震荡/停滞并中止。
 */
export function evaluateRepairConvergence(
  errorHistory: readonly number[],
  maxIterations = 5
): EdaConvergenceStatus {
  const iteration = errorHistory.length;
  if (iteration === 0) {
    return { iteration: 0, maxIterations, errorHistory, shouldStop: false };
  }
  const latest = errorHistory[iteration - 1]!;
  if (latest === 0) {
    return {
      iteration,
      maxIterations,
      errorHistory,
      shouldStop: true,
      reason: "全部离线规则错误已清零（收敛成功）"
    };
  }
  if (iteration >= maxIterations) {
    return {
      iteration,
      maxIterations,
      errorHistory,
      shouldStop: true,
      reason: `已达到最大修复迭代上限 (${maxIterations})，仍余 ${latest} 项错误，请人工介入排查阻塞项`
    };
  }
  if (iteration >= 3) {
    const prev = errorHistory[iteration - 2]!;
    const prev2 = errorHistory[iteration - 3]!;
    if (latest >= prev && prev >= prev2) {
      return {
        iteration,
        maxIterations,
        errorHistory,
        shouldStop: true,
        reason: `检测到修复停滞/震荡（近三轮错误数: ${prev2} -> ${prev} -> ${latest}），已中止自动重试以防死循环`
      };
    }
  }
  return { iteration, maxIterations, errorHistory, shouldStop: false };
}

function renderDeliveryMarkdown(report: Omit<EdaDeliveryReport, "markdown">): string {
  const lines: string[] = [
    `# LinEDA 工程验证与交付报告 — ${report.projectName}`,
    "",
    `- **总体结论**：${report.ok ? "已执行的交付校验通过，待复核项见下文" : "交付校验未通过或缺少请求的验证证据"}`,
    `- **投产状态**：${report.releaseStatus === "blocked" ? "阻塞" : "待人工放行"}`,
    `- **工程目录**：\`${report.projectDir}\``,
    `- **原理图页数**：${report.summary.sheets.length} | **PCB 数量**：${report.summary.pcbs.length}`,
    "",
    "## 1. 本地离线引擎已证明（具确定性工具证据）",
    ...report.verifiedLocally.map((item) => `- [x] ${item}`),
    "",
    "## 2. 嘉立创EDA客户端已复核",
    ...report.verifiedInClient.map((item) => `- [x] ${item}`),
    "",
    "## 3. 必须交由嘉立创EDA客户端与人工复核（本地无证据，不得视为已投产放行）",
    ...(report.pendingChecks ?? []).map((item) => `- [ ] ${item}`),
    ...report.mustVerifyInClient.map((item) => `- [ ] ${item}`),
    "",
    "## 4. 已知物理与工具限制",
    ...report.knownLimitations.map((item) => `- ${item}`)
  ];

  const lastExport = report.lastManufacturingExport;
  if (lastExport) {
    lines.push("", "## 本次服务运行中的最近一次制造导出", `- 输出目录 \`${lastExport.outDir}\``);
    lines.push(`- 本次请求的原生产物${lastExport.ok ? "齐全" : "缺失"}`);
    for (const kind of lastExport.missingArtifacts ?? []) lines.push(`- [ ] 缺少 ${kind}`);
    for (const file of lastExport.exportedFiles) lines.push(`- \`${file}\``);
  }

  if (report.offlineVerify.findings.length > 0) {
    lines.push("", "## 5. 离线校验问题清单");
    for (const f of report.offlineVerify.findings) {
      const loc = f.location?.file
        ? ` (${f.location.file}${f.location.x !== undefined ? ` @ ${f.location.x},${f.location.y}` : ""})`
        : "";
      lines.push(`- **[${f.severity.toUpperCase()}][${f.code}]** ${f.message}${loc} — 建议：${f.fixHint}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function createEdaWorkflowService(deps: {
  readonly eprj3: Eprj3EngineService;
  readonly verify: EdaVerifyService;
  readonly manufacture?: EdaManufactureService | undefined;
}): EdaWorkflowService {
  return {
    buildRolePrompt: buildHardwareRolePrompt,
    evaluateConvergence: evaluateRepairConvergence,

    async generateDeliveryReport(
      projectDir: string,
      options?: {
        readonly designSpec?: unknown;
        readonly drcRules?: EdaDrcRules | undefined;
        readonly runClientChecks?: boolean | undefined;
        readonly requireManufacturingArtifacts?: boolean | undefined;
        readonly screenshotOutDir?: string | undefined;
        readonly includeScreenshots?: boolean | undefined;
      }
    ): Promise<EdaDeliveryReport> {
      const summary = await deps.eprj3.inspectProject(projectDir);
      const spec = options?.designSpec ?? deps.eprj3.getCachedDesignSpec?.(projectDir);
      const offlineVerify = await deps.verify.verifyProject(projectDir, {
        ...(spec !== undefined ? { designSpec: spec } : {}),
        drcRules: { checkRouted: true, ...options?.drcRules }
      });

      const verifiedInClient: string[] = [];
      const pendingChecks = [...(offlineVerify.pendingLocally ?? [])];
      pendingChecks.push(...offlineVerify.findings.filter((finding) => finding.code === "I011").map((finding) => finding.message));
      let clientSchDrc: EdaClientDrcResult | undefined;
      let clientPcbDrc: EdaClientDrcResult | undefined;
      let clientDfm: EdaDeliveryReport["clientDfm"];
      let screenshots: readonly EdaScreenshotItem[] | undefined;
      const wantScreenshots = options?.includeScreenshots === true || Boolean(options?.screenshotOutDir);
      let screenshotsConfirmed = !wantScreenshots;

      const manufacture = deps.manufacture;
      const runClientDrc = async (label: string, run?: () => Promise<EdaClientDrcResult>) => {
        if (!run) {
          pendingChecks.push(`${label} 待复核（当前服务未启用）`);
          return undefined;
        }
        try {
          const result = await run();
          const counts = `${result.errorCount} 错误 / ${result.warningCount} 警告`;
          if (result.ok) verifiedInClient.push(`${label}：${counts}`);
          else pendingChecks.push(`${label}${result.status === "unavailable" ? " 未取得有效结果" : ` 未通过（${counts}）`}`);
          return result;
        } catch (err: unknown) {
          pendingChecks.push(`${label} 执行失败（${err instanceof Error ? err.message : String(err)}）`);
          return undefined;
        }
      };

      if (options?.runClientChecks) {
        clientSchDrc = await runClientDrc("客户端原理图 DRC", manufacture ? () => manufacture.runClientSchDrc(projectDir) : undefined);
        const checkPcbDrc = manufacture?.runClientPcbDrc?.bind(manufacture);
        clientPcbDrc = await runClientDrc("客户端 PCB DRC", checkPcbDrc ? () => checkPcbDrc(projectDir) : undefined);
        try {
          clientDfm = await manufacture?.runClientDfm?.(projectDir);
          if (clientDfm?.available && clientDfm.ok) verifiedInClient.push("客户端 DFM 通过");
          else pendingChecks.push(`客户端 DFM：${clientDfm?.message ?? "当前服务无可用结果"}`);
        } catch (error: unknown) {
          pendingChecks.push(`客户端 DFM 执行失败（${error instanceof Error ? error.message : String(error)}）`);
        }
      } else pendingChecks.push("本次未执行客户端原理图及 PCB DRC");
      pendingChecks.push("人工确认实物插拔与丝印、装配工艺及功能测试；充电设计另需电芯、恒压、终止与温升实测");

      if (wantScreenshots && manufacture) {
        try {
          const cap = await manufacture.captureScreenshots(projectDir, { outDir: options?.screenshotOutDir, doc: "both" });
          screenshots = cap.images;
          const native = cap.images.filter((image) => image.source === "client");
          if (native.length > 0) verifiedInClient.push(`客户端画布已导出 ${native.length} 张 PNG（供后续审图）`);
          screenshotsConfirmed = cap.ok;
          for (const [kind, expected] of [["sch", summary.sheets.length], ["pcb", summary.pcbs.length]] as const) {
            const count = native.filter((image) => image.kind === kind).length;
            if (count < expected) {
              screenshotsConfirmed = false;
              pendingChecks.push(`${kind === "sch" ? "原理图" : "PCB"} 客户端截图仅有 ${count}/${expected} 张，需复核画布`);
            }
          }
        } catch (err: unknown) {
          pendingChecks.push(`客户端截图不可用（${err instanceof Error ? err.message : String(err)}）`);
        }
      } else if (wantScreenshots) {
        pendingChecks.push("客户端截图服务未启用");
      }

      const lastManufacturingExport = await manufacture?.getLastManufacturingExport?.(projectDir);
      const requiredArtifacts = options?.requireManufacturingArtifacts ? ["gerber", "bom", "cpl"] : [];
      const missingManufacturing = requiredArtifacts.filter((kind) => !lastManufacturingExport?.nativeArtifacts?.[kind]);
      if (missingManufacturing.length) {
        pendingChecks.push(`当前工程版本缺少已校验的原生制造产物：${missingManufacturing.join(", ")}`);
      }
      const ok = offlineVerify.ok && screenshotsConfirmed && lastManufacturingExport?.ok !== false &&
        missingManufacturing.length === 0 &&
        (!clientDfm?.available || clientDfm.ok) &&
        (!options?.runClientChecks || (clientSchDrc?.ok === true && clientPcbDrc?.ok === true));
      const baseReport: Omit<EdaDeliveryReport, "markdown"> = {
        ok,
        releaseStatus: ok ? "review-pending" : "blocked",
        projectName: summary.projectName,
        projectDir: summary.projectDir,
        summary,
        offlineVerify,
        ...(clientSchDrc ? { clientSchDrc } : {}),
        ...(clientPcbDrc ? { clientPcbDrc } : {}),
        ...(clientDfm ? { clientDfm } : {}),
        ...(screenshots ? { screenshots } : {}),
        ...(lastManufacturingExport ? { lastManufacturingExport } : {}),
        pendingChecks,
        verifiedLocally: offlineVerify.verifiedLocally,
        verifiedInClient,
        mustVerifyInClient: offlineVerify.mustVerifyInClient,
        knownLimitations: KNOWN_LIMITATIONS
      };

      return {
        ...baseReport,
        markdown: renderDeliveryMarkdown(baseReport)
      };
    }
  };
}
