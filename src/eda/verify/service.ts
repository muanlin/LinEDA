/**
 * LinEDA - 五级离线校验引擎总调度服务 (service)
 *
 * 组合 Format / ERC / Layout Lint / Design Intent / Netlist Audit / Local DRC，
 * 输出统一结构化 `EdaVerifyReport`，强制附带「本地已证明 vs 客户端必须复核」双栏边界声明。
 */

import type {
  DesignSpec,
  EdaVerifyFinding,
  EdaVerifyGate,
  EdaVerifyOptions,
  EdaVerifyReport,
  EdaVerifyService
} from "../contracts/eda.ts";
import { isDeepStrictEqual } from "node:util";
import { validateDesignSpec } from "../design/spec-validator.ts";
import { changedEdgePlacements } from "../design/edge-access.ts";
import { extractProjectGeometry } from "../eprj3/geometry.ts";
import { readDesignSnapshot } from "../eprj3/project-metadata.ts";
import { loadEprj3Project } from "../eprj3/project-loader.ts";
import { runErcAndLint } from "./erc-lint.ts";
import { runFormatGate } from "./format-gate.ts";
import { runDesignIntentGate, runNetlistAudit } from "./intent-netlist.ts";
import { runLocalDrcGate } from "./local-drc.ts";

const ALL_GATES: readonly EdaVerifyGate[] = [
  "format",
  "erc",
  "lint",
  "intent",
  "netlist",
  "drc"
];

export const CLIENT_PCB_DRC_CHECK = "嘉立创EDA客户端真实 PCB DRC（按当前工程规则）";
const MUST_VERIFY_IN_CLIENT: readonly string[] = [
  CLIENT_PCB_DRC_CHECK,
  "铺铜实际填充结果、孤岛检测、散热花焊盘连接与回流路径连续性",
  "板厂叠层参数、特征阻抗、差分对等长与 SI / PI / EMC 电磁兼容",
  "3D 结构干涉、装配空间、器件高度与机械禁布区",
  "底层（BottomLayer）贴装器件的精确镜像焊盘与丝印方向（本地引擎仅作近似换算）"
];

const GATE_LOCAL_CLAIMS: Readonly<Record<EdaVerifyGate, string>> = {
  format: "Format Gate (F001–F007)：.eprj3 清单无重复节点/UUID 冲突、文档头、嵌入符号/封装引用、标准 A4 图框、板框存在性与嵌入库 META.source 来源一致性",
  erc: "ERC (E001–E006)：原理图悬空引脚、单脚网络、电源-地短路、悬空导线、跨页端口与重复位号",
  lint: "Layout Lint (L001–L013)：原理图元件重叠、导线穿体、PCB 重复位号、电源/地朝向、属性完整性、符号非空、文字/标签碰撞、超长显示名、A4 越界/标题栏侵入、电感/电容布局方向、四路十字交点、电源/地误用普通标签与同框信号碎片化提醒",
  intent: "Design Intent (I001–I011)：已执行适用的设计意图规则，未覆盖项和警告见问题清单",
  netlist: "Netlist Audit (N001–N004)：DesignSpec ↔ 原理图 ↔ PCB 逐脚网表全量比对与 NC 隔离验证",
  drc: "Local AABB DRC (D001–D021)：线宽、间距、板边、过孔、锐角、器件重叠、丝印、铺铜记录与同网钻孔压盘检查（AABB 近似）"
};

export function createEdaVerifyService(workspaceRoot: string): EdaVerifyService {
  return {
    async verifyProject(
      projectDir: string,
      options: EdaVerifyOptions = {}
    ): Promise<EdaVerifyReport> {
      const gatesExecuted: readonly EdaVerifyGate[] =
        options.gates && options.gates.length > 0 ? [...new Set(options.gates)] : ALL_GATES;
      const gateSet = new Set<EdaVerifyGate>(gatesExecuted);

      const loaded = await loadEprj3Project(workspaceRoot, projectDir);
      const geometry = extractProjectGeometry(loaded);
      const baseline = options.baselineDesignSpec ?? await readDesignSnapshot(workspaceRoot, loaded);
      const spec: DesignSpec | undefined =
        options.designSpec !== undefined ? validateDesignSpec(options.designSpec) : baseline;

      const findings: EdaVerifyFinding[] = [];

      if (gateSet.has("format")) {
        findings.push(...runFormatGate(loaded, geometry));
      }

      const needSchAnalysis =
        gateSet.has("erc") ||
        gateSet.has("lint") ||
        gateSet.has("intent") ||
        gateSet.has("netlist");

      if (needSchAnalysis) {
        const { netlist, ercFindings, lintFindings } = runErcAndLint(geometry, spec, loaded, options.ncPins);
        if (gateSet.has("erc")) {
          findings.push(...ercFindings);
        }
        if (gateSet.has("lint")) {
          findings.push(...lintFindings);
        }
        if (gateSet.has("netlist")) {
          findings.push(...runNetlistAudit(geometry, netlist, spec));
        }
        if (gateSet.has("intent")) {
          findings.push(...runDesignIntentGate(geometry, netlist, spec));
          if (options.designSpec !== undefined && baseline && spec) {
            for (const rule of baseline.intent ?? []) {
              const retained = spec.intent?.some((candidate) => candidate.kind === rule.kind &&
                isDeepStrictEqual(candidate.refs, rule.refs) && isDeepStrictEqual(candidate.params, rule.params));
              if (!retained) findings.push({
                gate: "intent", code: "I012", severity: "error",
                message: `临时设计未保留工程原有意图 '${rule.kind}'（${rule.refs.join(", ")}），意图校验不完整`,
                objects: [...rule.refs],
                fixHint: "请保留原有意图重新校验，或通过设计构建流程明确更新工程意图"
              });
            }
          }
        }
      }

      if (gateSet.has("drc")) {
        // 交接草稿可能还没有自动落点。以构建时保存的板边姿态核对实际 PCB。
        const board = geometry.pcbs[0];
        if (board && geometry.pcbs.length === 1 && baseline?.pcb?.edgeAccess?.length &&
            baseline.pcb.edgeAccess.every(e => baseline.pcb?.place.some(p => p.ref === e.ref && p.locked))) {
          for (const issue of changedEdgePlacements(board, baseline)) {
            findings.push({ gate: "drc", code: issue.code, message: issue.message, severity: "error", objects: [issue.ref],
              location: { file: board.relPath }, fixHint: "核对原始封装、机械约束与实际板边姿态，不要在已布线板上强移锁定器件。" });
          }
        }
        const placement = spec?.pcb?.autoPlace;
        const clearance = typeof placement === "object" ? placement.routeClearanceMil : undefined;
        findings.push(...runLocalDrcGate(geometry, { ...options.drcRules,
          ...(clearance ? { minClearanceMil: Math.max(clearance, options.drcRules?.minClearanceMil ?? 0) } : {})
        }, loaded));
      }

      const countsByGate: Record<EdaVerifyGate, { errors: number; warnings: number }> = {
        format: { errors: 0, warnings: 0 },
        erc: { errors: 0, warnings: 0 },
        lint: { errors: 0, warnings: 0 },
        intent: { errors: 0, warnings: 0 },
        netlist: { errors: 0, warnings: 0 },
        drc: { errors: 0, warnings: 0 }
      };

      let errorCount = 0;
      let warningCount = 0;
      let infoCount = 0;
      for (const f of findings) {
        if (f.severity === "error") {
          errorCount += 1;
          countsByGate[f.gate].errors += 1;
        } else if (f.severity === "warning") {
          warningCount += 1;
          countsByGate[f.gate].warnings += 1;
        } else {
          infoCount += 1;
        }
      }

      const verifiedLocally = gatesExecuted.filter((gate) => countsByGate[gate].errors === 0).map((gate) => {
        if (gate === "netlist" && !spec) return "Netlist Audit (N001–N002)：原理图 ↔ PCB 双向网表比对";
        if (gate === "intent" && !spec) return "Design Intent：根据工程中实际识别的器件执行规则检查";
        if (gate === "drc" && options.drcRules?.checkRouted === true) {
          return `${GATE_LOCAL_CLAIMS[gate]}，含走线及过孔布通检查（D011）`;
        }
        return GATE_LOCAL_CLAIMS[gate];
      });
      const pendingLocally: string[] = [];
      if (gateSet.has("netlist") && !spec) pendingLocally.push("缺少 DesignSpec，设计网表与显式 NC 隔离核对（N003–N004）待执行");
      if (gateSet.has("drc") && options.drcRules?.checkRouted !== true) pendingLocally.push("走线及过孔布通检查（D011）待执行");

      return {
        ok: errorCount === 0,
        projectName: loaded.projectName,
        projectDir: loaded.projectDir,
        gatesExecuted,
        errorCount,
        warningCount,
        infoCount,
        countsByGate,
        findings,
        verifiedLocally,
        pendingLocally,
        mustVerifyInClient: MUST_VERIFY_IN_CLIENT
      };
    }
  };
}
