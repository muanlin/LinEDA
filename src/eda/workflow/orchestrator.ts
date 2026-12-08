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
  EdaScreenshotItem,
  EdaVerifyService,
  EdaWorkflowRole,
  EdaWorkflowService,
  Eprj3EngineService
} from "../../contracts/services/eda.ts";
import { formatDesignRules } from "./design-rules.ts";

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
        "2. 启用 sch.autoWire: true 与 eda_project_build(mode='auto') 官方两阶段实例化；所有元件置于 A4 安全区 x∈[100, 1060], y∈[230, 740]（严格避开右下角标题栏 y<=200），按「左输入端子/滤波 → 中主控 IC → 右水平功率电感/输出滤波/反馈分压/输出端子」紧凑从左到右排布；并联电容水平间距 >= 75、主控周边留白 >= 150；功率电感水平、去耦电容与分压电阻竖直；value 统一写简洁工程值（如 10uH/3A、100k、100nF）。",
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
        "2. 严格区分原理图（10 mil）与 PCB（mil）尺度；局部调整已有工程时优先用 eda_project_patch 增量修改，严禁覆盖锁定器件与既有手工布线。",
        "3. 布线前可调用 eda_pcb_rules(action='configure') 在嘉立创EDA设计规则管理器设定网络类线宽、间距与铺铜连接方式（规则自动同步至 eda_pcb_autoroute）；布线采用规则驱动双层布线（strategy='netclass_astar'），再调用 eda_pcb_pour 按需选择发散花焊盘（spoke）或大电流全连接（direct）完成铺铜重建。",
        "4. 布线完成后必须执行 eda_verify_drc（checkRouted: true，含 D015/D016）、eda_verify_netlist、eda_client_drc（含 PCB checkDetailed）与 eda_render_screenshot 复核。",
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
        "2. 必须检查 eda_client_drc（0 fatalError / 0 error）与 eda_client_netlist（器件与网络非空且一致），以及 eda_render_screenshot 真实视觉图（确认非空壳符号、有完整丝印/位号/走线/过孔/铺铜）。",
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
    `- **总体结论**：${report.ok ? "通过离线门禁（仍须完成下方客户端复核项后方可投产）" : `未通过（存在 ${report.offlineVerify.errorCount} 项离线错误${report.clientSchDrc && !report.clientSchDrc.ok ? `，${report.clientSchDrc.errorCount} 项客户端原理图 DRC 错误` : ""}）`}`,
    `- **工程目录**：\`${report.projectDir}\``,
    `- **原理图页数**：${report.summary.sheets.length} | **PCB 数量**：${report.summary.pcbs.length}`,
    "",
    "## 1. 本地离线引擎已证明（具确定性工具证据）",
    ...report.verifiedLocally.map((item) => `- [x] ${item}`),
    "",
    "## 2. 嘉立创EDA客户端已复核",
    ...(report.verifiedInClient.length > 0
      ? report.verifiedInClient.map((item) => `- [x] ${item}`)
      : ["- [ ] 本次未执行客户端联机复核"]),
    "",
    "## 3. 必须交由嘉立创EDA客户端与人工复核（本地无证据，不得视为已投产放行）",
    ...report.mustVerifyInClient.map((item) => `- [ ] ${item}`),
    "",
    "## 4. 已知物理与工具限制",
    ...report.knownLimitations.map((item) => `- ${item}`)
  ];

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
        readonly screenshotOutDir?: string | undefined;
      }
    ): Promise<EdaDeliveryReport> {
      const summary = await deps.eprj3.inspectProject(projectDir);
      const offlineVerify = await deps.verify.verifyProject(projectDir, {
        ...(options?.designSpec !== undefined ? { designSpec: options.designSpec } : {}),
        ...(options?.drcRules ? { drcRules: options.drcRules } : {})
      });

      const verifiedInClient: string[] = [];
      let clientSchDrc: EdaClientDrcResult | undefined;
      let screenshots: readonly EdaScreenshotItem[] | undefined;

      if (options?.runClientChecks && deps.manufacture) {
        clientSchDrc = await deps.manufacture.runClientSchDrc(projectDir);
        verifiedInClient.push(
          `嘉立创EDA客户端原理图 DRC (sch_Drc.check)：${clientSchDrc.errorCount} 错误 / ${clientSchDrc.warningCount} 警告`
        );
      }

      if (options?.screenshotOutDir && deps.manufacture) {
        const cap = await deps.manufacture.captureScreenshots(projectDir, {
          outDir: options.screenshotOutDir,
          doc: "both"
        });
        screenshots = cap.images;
        verifiedInClient.push(`客户端高清画布截图导出：共 ${cap.images.length} 张 PNG（可供多模态视觉自检）`);
      }

      const ok = offlineVerify.ok && (clientSchDrc ? clientSchDrc.ok : true);
      const baseReport: Omit<EdaDeliveryReport, "markdown"> = {
        ok,
        projectName: summary.projectName,
        projectDir: summary.projectDir,
        summary,
        offlineVerify,
        ...(clientSchDrc ? { clientSchDrc } : {}),
        ...(screenshots ? { screenshots } : {}),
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
