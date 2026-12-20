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
  EdaCopperPourResult,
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
import { evaluateRepairConvergence } from "../shared/convergence.ts";
import { isGroundNet } from "../shared/pcb-geometry.ts";
export { evaluateRepairConvergence } from "../shared/convergence.ts";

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
  if (unknown.length) return { ok: false, stage: "rules", unknown, availableNets: [...knownNets].sort(),
    next: "从 availableNets 取实际网络名。已在 autoPlace 声明规则时仅传 projectDir。" };
  signal?.throwIfAborted();
  const rules = await manufacture.managePcbRules(projectDir, {
    action: "configure", trackRules, ...(clearanceMil !== undefined ? { clearanceMil } : {})
  });
  if (!rules.ok || !trackRules.every((rule) => rules.appliedTrackRules?.includes(rule.name))) {
    return { ok: false, stage: "rules", rules, next: "核对客户端实际应用的网络类规则" };
  }
  const grounds = [...knownNets].filter(isGroundNet);
  const gndNet = grounds.length === 1 ? grounds[0] : undefined;
  const useGndPlane =
    Boolean(gndNet) &&
    !before.pcbs[0].hasBottomLayerComponents &&
    !before.pcbs[0].hasPours &&
    typeof manufacture.createAndRebuildPour === "function";
  let route = await manufacture.runClientAutoRoute(projectDir, {
    strategy: "netclass_astar",
    save: true,
    clearExisting: false,
    ...(useGndPlane ? { gndPlanePourPlanned: true } : {}),
    signal
  });
  const move = route.placementRepair;
  if (move && manufacture.runPcbTransaction && route.saved === false && route.committed === false &&
      !route.ok && !route.persistence && !route.stalled && !route.canResume) {
    signal?.throwIfAborted();
    const tx = await manufacture.runPcbTransaction(projectDir, {
      action: "execute", operations: [move], expectedBoard: before.pcbs[0], save: true, rollbackOnError: true
    });
    if (!tx.ok || !tx.saved || !tx.committed || tx.appliedCount !== 1) {
      return { ok: false, stage: "placement", route: { ...route, stalled: true }, tx,
        next: "局部移动未确认，停止写入，核对客户端与磁盘位置。" };
    }
    signal?.throwIfAborted();
    // 事务已核对磁盘。下一次调用重新提取几何与孔槽，不复用候选铜线。
    route = await manufacture.runClientAutoRoute(projectDir, {
      strategy: "netclass_astar",
      save: true,
      clearExisting: false,
      ...(useGndPlane ? { gndPlanePourPlanned: true } : {}),
      signal
    });
    route = { ...route, warnings: [...route.warnings, `已单独提交并回读局部让位：${move.ref} → (${move.xMil}, ${move.yMil}) mil，请复核机械适配。`] };
  }
  signal?.throwIfAborted();
  if (route.persistence === "pending" && route.canResume && !route.stalled) {
    route = await manufacture.runClientAutoRoute(projectDir, {
      strategy: "netclass_astar", save: true, clearExisting: false, resumePending: true, signal
    });
    signal?.throwIfAborted();
  }
  if (route.persistence === "pending") {
    return {
      ok: false, stage: "routing", route: { ...route, stalled: true, canResume: false },
      next: "布线回读未收敛，停止自动写入，报告未连网络和未确认项，禁止原生脚本绕过。"
    };
  }
  if (!route.saved && !route.ok) {
    return {
      ok: false, stage: "routing", route,
      next: route.nextStep ?? (route.unroutedNets?.length ? "查看未布通网络及端点，调整局部布局后再试" : route.message)
    };
  }
  // 双层板 GND 平面感知路由后立即重建双面 GND 覆铜，使后续飞线与 DRC 检查直接基于真实地平面
  let pour: EdaCopperPourResult | undefined;
  let pourError: string | undefined;
  if (useGndPlane && gndNet && route.ok && route.saved && typeof manufacture.createAndRebuildPour === "function") {
    signal?.throwIfAborted();
    try {
      pour = await manufacture.createAndRebuildPour(projectDir, {
        net: gndNet,
        layers: [1, 2],
        fillMethod: "solid",
        padConnection: "spoke",
        multiLayerPadConnection: "direct",
        spokeWidthMil: 12,
        clearanceMil: 10,
        preserveSilos: false,
        replaceExisting: true
      });
      if (!pour.ok || !pour.rebuilt) pourError = pour.message || "未确认铺铜填充";
    } catch (error) {
      pourError = error instanceof Error ? error.message : String(error);
    }
  }
  const pcb = (await eprj3.queryGeometry(projectDir)).pcbs[0];
  const widths = trackRules.flatMap((rule) => rule.nets.map((net) => {
    const tracks = pcb?.tracks.filter((track) => track.netName === net) ?? [];
    const narrowest = tracks.reduce<typeof tracks[number] | undefined>(
      (best, track) => !best || track.width < best.width ? track : best, undefined
    );
    const coveredByGndPlane = pour?.ok && pour.rebuilt && net === gndNet && tracks.length === 0;
    return {
      net,
      requiredMil: rule.minMil,
      actualMil: narrowest?.width,
      narrowestTrack: narrowest?.recordId,
      ok: coveredByGndPlane || (narrowest !== undefined && narrowest.width + 0.0001 >= rule.minMil)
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
  let ratlinesRemaining: number | undefined;
  let ratlineError: string | undefined;
  let remainingNets: readonly string[] = [];
  try {
    const result = await manufacture.queryClientRatlines?.(projectDir, { limit: 20 });
    if (result?.ok && (!result.hasMore || result.total > 0)) {
      ratlinesRemaining = result.total;
      remainingNets = result.unroutedNets;
    }
    else ratlineError = "未取得有效飞线结果";
  } catch (err) {
    ratlineError = err instanceof Error ? err.message : String(err);
  }
  const onlyImportChangesBadge =
    drc?.ok === false &&
    drc.violations.length > 0 &&
    drc.violations.every((v) => v.rule === "Import Changes" || v.category === "Netlist Error");
  const ok = route.ok && (!useGndPlane || (pour?.ok === true && pour.rebuilt)) &&
    ratlinesRemaining === 0 && widths.every((item) => item.ok) && proximity.every((item) => item.ok) && drc?.ok === true;
  return {
    ok, stage: "review", route, pour, pourError, widths, proximity, drc, drcError, ratlinesRemaining, ratlineError,
    ...(remainingNets.length ? { remainingNets } : {}),
    next: ok ? "布线已复核，执行 eda_verify_all 并检查截图，勿重复铺铜。" : pourError
      ? "铺铜未确认，先核对填充和保存状态，禁止重复铺铜或重布。"
      : ratlinesRemaining === undefined
      ? "飞线状态未知，停止写入并检查客户端连接。"
      : ratlinesRemaining > 0 ? remainingNets.length
        ? `客户端仍有飞线。对 remainingNets 逐网调用 eda_pcb_ratlines，先传 net=${JSON.stringify(remainingNets[0])} 和 planRepair=true，不要重布整板。`
        : "先仅传 projectDir 调用 eda_pcb_ratlines，得到网名后再指定单网 net 和 planRepair=true。"
      : onlyImportChangesBadge
        ? "走线、线宽与零飞线均已通过，客户端 DRC 仅剩 Import Changes / Netlist Error。先用 eda_verify_netlist 核对逐脚网表；确需同步时调用 eda_pcb_import_changes 原地同步（保留已有走线），严禁为此推倒重建工程。"
        : "核对走线回读、线宽、距离与 DRC，禁止重复整板布线。"
  };
}

const KNOWN_LIMITATIONS: readonly string[] = [
  "本地离线 DRC 采用 AABB 近似几何计算，不涵盖圆弧走线、泪滴与板厂特定蚀刻公差。",
  "底层（BottomLayer）贴装器件在本地仅作近似 X 镜像换算，存在底层器件的板卡必须以嘉立创EDA客户端真实 DRC 为准。",
  "本报告不证明已完成铺铜。须在客户端确认填充、孤岛、热焊盘连接与回流平面。",
  "经客户端自动布线或自定义脚本生成的铜线直接存于 .epcb2，不在 DesignSpec 内，切勿使用 overwrite=true 全量重建覆盖。"
];

export function buildHardwareRolePrompt(role: EdaWorkflowRole, taskContext: string): string {
  switch (role) {
    case "schematic-engineer":
      return [
        "你当前扮演【资深原理图硬件工程师】角色。",
        "硬性规范：",
        "1. 【先选型核库再设计】全部 BOM 器件必须先用 eda_lib_search(queries=[...], preferredFootprint=...) 一次性批量在嘉立创系统库与立创商城检索，再用 eda_lib_resolve(items=[...]) 一次性批量拉取官方真实引脚、封装名、footprintSizeMm 与 description（核对同步 vs 异步拓扑——如 TPS54202/TPS54302 为同步降压内置下管，无需额外续流肖特基二极管，确认 Vref、耐压/电流余量与封装大小），严禁凭记忆猜脚位或跳过库校验。",
        "2. 启用 sch.autoWire: true，用 sch.autoPlaceGroups 表达功能分组与左→右信号顺序（输入/滤波 → 主控 IC → 功率电感/输出滤波/反馈分压 → 输出端子），只在必要位置提供 10 mil 坐标；通过 eda_project_build(mode='client') 两阶段实例化。功率电感水平，去耦电容与分压电阻竖直；value 写简洁工程值（如 10uH/3A、100k、100nF）。",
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

interface DeliveryAuthoritativeCounts {
  readonly components: number;
  readonly nets: number;
  readonly connectedPins: number;
  readonly tracks: number;
  readonly vias: number;
  readonly boardSizeMm?: string | undefined;
}

function renderDeliveryMarkdown(
  report: Omit<EdaDeliveryReport, "markdown">,
  counts?: DeliveryAuthoritativeCounts
): string {
  const countsLine = counts
    ? `- **权威工程统计**（实测回读，最终总结必须以此为准）：元件 ${counts.components} 个 | 网络 ${counts.nets} 个 | 已连接引脚 ${counts.connectedPins} 个 | 走线 ${counts.tracks} 段 | 过孔 ${counts.vias} 个${counts.boardSizeMm ? ` | 板框 ${counts.boardSizeMm}` : ""}`
    : undefined;
  const lines: string[] = [
    `# LinEDA 工程验证与交付报告 — ${report.projectName}`,
    "",
    `- **总体结论**：${report.ok ? "已执行的交付校验通过，待复核项见下文" : "交付校验未通过或缺少请求的验证证据"}`,
    `- **投产状态**：${report.releaseStatus === "blocked" ? "阻塞" : "待人工放行"}`,
    `- **工程目录**：\`${report.projectDir}\``,
    `- **原理图页数**：${report.summary.sheets.length} | **PCB 数量**：${report.summary.pcbs.length}`,
    ...(countsLine ? [countsLine] : []),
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
      const cachedSpec = deps.eprj3.getCachedDesignSpec?.(projectDir);
      const spec = options?.designSpec ?? cachedSpec;
      const offlineVerify = await deps.verify.verifyProject(projectDir, {
        ...(spec !== undefined ? { designSpec: spec } : {}),
        ...(options?.designSpec !== undefined && cachedSpec ? { baselineDesignSpec: cachedSpec } : {}),
        drcRules: { checkRouted: true, ...options?.drcRules }
      });

      const verifiedInClient: string[] = [];
      const pendingChecks = [...(offlineVerify.pendingLocally ?? [])];
      pendingChecks.push(...offlineVerify.findings.filter((finding) => finding.code === "I011").map((finding) => finding.message));
      let clientSchDrc: EdaClientDrcResult | undefined;
      let clientPcbDrc: EdaClientDrcResult | undefined;
      let ratlinesRemaining: number | undefined;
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
        try {
          const lines = await manufacture?.queryClientRatlines?.(projectDir, { limit: 20 });
          if (lines?.ok && (!lines.hasMore || lines.total > 0)) {
            ratlinesRemaining = lines.total;
            if (lines.total === 0) verifiedInClient.push("客户端 PCB 飞线为 0");
            else pendingChecks.push(`客户端仍有 ${lines.total} 条飞线：${lines.unroutedNets.join(", ")}`);
          } else pendingChecks.push("客户端飞线状态未知");
        } catch (error) {
          pendingChecks.push(`客户端飞线未确认：${error instanceof Error ? error.message : String(error)}`);
        }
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
      } else pendingChecks.push("本次未执行客户端飞线、原理图及 PCB DRC");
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
        (!options?.runClientChecks || (ratlinesRemaining === 0 && clientSchDrc?.ok === true && clientPcbDrc?.ok === true));
      const baseReport: Omit<EdaDeliveryReport, "markdown"> = {
        ok,
        releaseStatus: ok ? "review-pending" : "blocked",
        projectName: summary.projectName,
        projectDir: summary.projectDir,
        summary,
        offlineVerify,
        ...(clientSchDrc ? { clientSchDrc } : {}),
        ...(clientPcbDrc ? { clientPcbDrc } : {}),
        ...(ratlinesRemaining !== undefined ? { ratlinesRemaining } : {}),
        ...(clientDfm ? { clientDfm } : {}),
        ...(screenshots ? { screenshots } : {}),
        ...(lastManufacturingExport ? { lastManufacturingExport } : {}),
        pendingChecks,
        verifiedLocally: offlineVerify.verifiedLocally,
        verifiedInClient,
        mustVerifyInClient: offlineVerify.mustVerifyInClient,
        knownLimitations: KNOWN_LIMITATIONS
      };

      let authoritativeCounts: DeliveryAuthoritativeCounts | undefined;
      try {
        const geom = await deps.eprj3.queryGeometry(projectDir);
        const pcb = geom.pcbs[0];
        if (pcb) {
          const netSet = new Set<string>();
          let connectedPins = 0;
          for (const comp of pcb.components) {
            for (const pad of comp.pads) {
              if (pad.netName && pad.netName.trim() !== "") {
                netSet.add(pad.netName.trim());
                connectedPins += 1;
              }
            }
          }
          let boardSizeMm: string | undefined;
          const ob = pcb.outline;
          if (ob && ob.widthMil > 0 && ob.heightMil > 0) {
            const wMm = Math.round(ob.widthMil * 0.0254 * 10) / 10;
            const hMm = Math.round(ob.heightMil * 0.0254 * 10) / 10;
            boardSizeMm = `${wMm} × ${hMm} mm`;
          }
          authoritativeCounts = {
            components: pcb.components.length,
            nets: netSet.size,
            connectedPins,
            tracks: pcb.tracks.length,
            vias: pcb.vias.length,
            boardSizeMm
          };
        }
      } catch {
        // 离线几何回读失败时不阻断交付报告生成
      }

      return {
        ...baseReport,
        markdown: renderDeliveryMarkdown(baseReport, authoritativeCounts)
      };
    }
  };
}
