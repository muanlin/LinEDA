/**
 * LinEDA - Gate 1: `.eprj3` 格式与结构引用完整性校验 (format-gate)
 *
 * 规则码：
 * - `F001`：工程缺少原理图页或 PCB 文件
 * - `F002`：原理图元件引用的嵌入 `Symbol` UUID 在对应 `.esch2` 文件中缺失
 * - `F003`：PCB 元件引用的嵌入 `Footprint` UUID 在对应 `.epcb2` 文件中缺失
 * - `F004`：PCB 文档缺少 `BOARD_OUTLINE` 板框轮廓
 * - `F005`：`.eprj3` 清单存在重复 `boards`/`schematics`/`pcbs` 节点、UUID 悬空冲突或非官方冗余字段（会致客户端打不开 PCB）
 * - `F006`：原理图页缺少标准图框（`Drawing-Symbol_A4` / `docType: 20`）
 * - `F007`：嵌入 `DEVICE`/`SYMBOL`/`FOOTPRINT` 的 `META.source` 库来源或立创料号不一致，或存在 EOL/NRND 停产标记
 */

import type {
  EdaVerifyFinding,
  Eprj3GeometryReport
} from "../contracts/eda.ts";
import type { LoadedEprj3Project } from "../eprj3/project-loader.ts";
import { traceSheetLibraryOrigins } from "./origin-trace.ts";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkManifestIntegrity(project: LoadedEprj3Project, findings: EdaVerifyFinding[]): void {
  const profile = isPlainRecord(project.manifest["profile"]) ? project.manifest["profile"] : undefined;
  if (!profile) return;

  const boards = isPlainRecord(profile["boards"]) ? profile["boards"] : {};
  const schematics = isPlainRecord(profile["schematics"]) ? profile["schematics"] : {};
  const sheets = isPlainRecord(profile["sheets"]) ? profile["sheets"] : {};
  const pcbs = isPlainRecord(profile["pcbs"]) ? profile["pcbs"] : {};

  // 1. 检查同名重复节点（不同 UUID 指向同一个 title/name，嘉立创客户端打开 PCB 会阻塞/失败）
  const checkDuplicates = (
    sectionName: string,
    entries: Record<string, unknown>,
    labelKey: string
  ): void => {
    const byLabel = new Map<string, string[]>();
    for (const [uuid, raw] of Object.entries(entries)) {
      if (!isPlainRecord(raw)) continue;
      const label = typeof raw[labelKey] === "string" ? raw[labelKey].trim() : "";
      if (!label) continue;
      const list = byLabel.get(label) ?? [];
      list.push(uuid);
      byLabel.set(label, list);
    }
    for (const [label, uuids] of byLabel.entries()) {
      if (uuids.length > 1) {
        findings.push({
          gate: "format",
          code: "F005",
          severity: "error",
          message: `.eprj3 清单 profile.${sectionName} 存在重复条目 '${label}'（冲突 UUID: ${uuids.join(", ")}），会导致嘉立创客户端无法正常打开文档`,
          location: { file: project.manifestPath },
          objects: uuids,
          fixHint: "请清理重复 UUID 条目或使用新版骨架重建工程（overwrite=true 会自动清理旧清单）"
        });
      }
    }
  };

  checkDuplicates("boards", boards, "title");
  checkDuplicates("schematics", schematics, "name");
  checkDuplicates("pcbs", pcbs, "title");

  // 2. 检查 profile.boards[*]` 是否含非官方冗余字段（如 schematic/pcb）
  for (const [uuid, raw] of Object.entries(boards)) {
    if (!isPlainRecord(raw)) continue;
    const redundant = ["schematic", "pcb"].filter((k) => k in raw);
    if (redundant.length > 0) {
      findings.push({
        gate: "format",
        code: "F005",
        severity: "error",
        message: `.eprj3 清单 profile.boards['${uuid}'] 包含非官方冗余字段 (${redundant.join(", ")})，客户端保存时可能合并出重复节点`,
        location: { file: project.manifestPath },
        objects: [uuid],
        fixHint: "profile.boards 条目应仅保留 { uuid, title, zIndex }（对齐官方 project-index.eprj3）"
      });
    }
  }

  // 3. 检查 sheets.schematic_uuid 是否全部指向存在的 schematic，且无孤立 schematic
  const schUuids = new Set(Object.keys(schematics));
  const referencedSchUuids = new Set<string>();
  for (const [sheetUuid, raw] of Object.entries(sheets)) {
    if (!isPlainRecord(raw)) continue;
    const refSch = typeof raw["schematic_uuid"] === "string" ? raw["schematic_uuid"] : "";
    if (schUuids.size > 0 && (!refSch || !schUuids.has(refSch))) {
      findings.push({
        gate: "format",
        code: "F005",
        severity: "error",
        message: `.eprj3 清单 profile.sheets['${sheetUuid}'] 指向不存在的 schematic_uuid '${refSch || "(空)"}'`,
        location: { file: project.manifestPath },
        objects: [sheetUuid],
        fixHint: "请确保每张图页的 schematic_uuid 与 profile.schematics 中唯一原理图 UUID 一致"
      });
    } else if (refSch) {
      referencedSchUuids.add(refSch);
    }
  }
  if (Object.keys(sheets).length > 0) {
    for (const schUuid of schUuids) {
      if (!referencedSchUuids.has(schUuid)) {
        findings.push({
          gate: "format",
          code: "F005",
          severity: "error",
          message: `.eprj3 清单 profile.schematics['${schUuid}'] 未被任何图页引用（疑似残留重复原理图节点）`,
          location: { file: project.manifestPath },
          objects: [schUuid],
          fixHint: "请移除未绑定任何 sheets 的多余 schematic 条目"
        });
      }
    }
  }

  // 4. 检查 profile.pcbs[*].board 引用与磁盘 PCB 文件一致性
  const boardUuids = new Set(Object.keys(boards));
  for (const [pcbUuid, raw] of Object.entries(pcbs)) {
    if (!isPlainRecord(raw)) continue;
    const refBoard = typeof raw["board"] === "string" ? raw["board"] : "";
    if (boardUuids.size > 0 && (!refBoard || !boardUuids.has(refBoard))) {
      findings.push({
        gate: "format",
        code: "F005",
        severity: "error",
        message: `.eprj3 清单 profile.pcbs['${pcbUuid}'] 指向不存在的 board '${refBoard || "(空)"}'`,
        location: { file: project.manifestPath },
        objects: [pcbUuid],
        fixHint: "请确保 profile.pcbs 条目的 board 字段指向 profile.boards 中存在的 UUID"
      });
    }
  }

  const pcbDiskNames = new Set(project.pcbs.map((p) => p.pcbName));
  const manifestPcbCount = Object.keys(pcbs).length;
  if (manifestPcbCount > 0 && pcbDiskNames.size > 0 && manifestPcbCount !== pcbDiskNames.size) {
    findings.push({
      gate: "format",
      code: "F005",
      severity: "error",
      message: `.eprj3 清单登记了 ${manifestPcbCount} 个 PCB 节点，但磁盘 pcb/ 目录实际有 ${pcbDiskNames.size} 个 .epcb2 文件（存在幽灵或重复 PCB 条目）`,
      location: { file: project.manifestPath },
      fixHint: "请清理多余的 profile.pcbs 条目或重新生成一致的 .eprj3 骨架"
    });
  }
}

export function runFormatGate(
  project: LoadedEprj3Project,
  geometry: Eprj3GeometryReport
): readonly EdaVerifyFinding[] {
  const findings: EdaVerifyFinding[] = [];

  checkManifestIntegrity(project, findings);

  if (project.sheets.length === 0) {
    findings.push({
      gate: "format",
      code: "F001",
      severity: "error",
      message: `工程 '${project.projectName}' 不包含任何原理图页 (.esch2)`,
      location: { file: project.manifestPath },
      fixHint: "请在 sch/<SchematicTitle>/ 下构建至少一张 .esch2 原理图页"
    });
  }

  if (project.pcbs.length === 0) {
    findings.push({
      gate: "format",
      code: "F001",
      severity: "warning",
      message: `工程 '${project.projectName}' 不包含 PCB (.epcb2) 文件`,
      location: { file: project.manifestPath },
      fixHint: "如需交付 PCB 布局布线，请在 pcb/ 下生成对应 .epcb2 文件"
    });
  }

  for (let i = 0; i < project.sheets.length; i += 1) {
    const sheet = project.sheets[i]!;
    const sheetGeom = geometry.sheets[i];
    if (!sheetGeom) continue;

    const hasFrame = sheetGeom.components.some((c) => c.kind === "frame");
    if (!hasFrame) {
      findings.push({
        gate: "format",
        code: "F006",
        severity: "warning",
        message: `原理图 '${sheet.relPath}' 缺少标准图框组件（Drawing-Symbol_A4 / docType=20）`,
        location: { file: sheet.relPath },
        fixHint: "请使用官方原生 Drawing-Symbol_A4 模板构建原理图页，确保图框与标题栏可见"
      });
    }

    for (const comp of sheetGeom.components) {
      if (comp.kind === "frame" || comp.deviceName === "_NETLABEL_") continue;
      if (!comp.symbolUuid || !sheet.embeddedDocsByUuid.has(comp.symbolUuid)) {
        findings.push({
          gate: "format",
          code: "F002",
          severity: "error",
          message: `原理图 '${sheet.relPath}' 中的元件 '${comp.designator}' 引用的符号 UUID '${comp.symbolUuid || "(空)"}' 未嵌入当前文档`,
          location: {
            file: sheet.relPath,
            x: comp.origin.x,
            y: comp.origin.y,
            unit: "sheet_10mil"
          },
          objects: [comp.designator, comp.recordId],
          fixHint: `请检查 '${comp.designator}' 的 Symbol ATTR 并确保对应 DOCHEAD SYMBOL 文档已嵌入 '${sheet.relPath}'`
        });
      }
    }

    // F007: 追溯原生缓存短 ID 的 META.source 库来源、料号一致性与停产生命周期标记
    const originTrace = traceSheetLibraryOrigins(sheet);
    for (const mismatch of originTrace.mismatches) {
      findings.push({
        gate: "format",
        code: "F007",
        severity: "error",
        message: `原理图 '${sheet.relPath}' 库来源溯源异常：${mismatch.message}`,
        location: { file: sheet.relPath },
        objects: [mismatch.ref, mismatch.kind],
        fixHint: "请核对原生器件/符号/封装是否来自同一官方库身份，必要时通过官方库重新实例化"
      });
    }
    for (const lw of originTrace.lifecycleWarnings) {
      findings.push({
        gate: "format",
        code: "F007",
        severity: "warning",
        message: `原理图 '${sheet.relPath}' 器件 '${lw.ref}'${lw.lcsc ? ` (${lw.lcsc})` : ""} 嵌入库商品名称含停产/EOL/NRND 标记：${lw.partName}`,
        location: { file: sheet.relPath },
        objects: [lw.ref, ...(lw.lcsc ? [lw.lcsc] : [])],
        fixHint: "请复核立创商城在售状态及替代料号"
      });
    }
  }

  for (let i = 0; i < project.pcbs.length; i += 1) {
    const pcb = project.pcbs[i]!;
    const pcbGeom = geometry.pcbs[i];
    if (!pcbGeom) continue;

    if (!pcbGeom.outline) {
      findings.push({
        gate: "format",
        code: "F004",
        severity: "error",
        message: `PCB '${pcb.relPath}' 缺少板框轮廓（BOARD_OUTLINE / layerId=11）`,
        location: { file: pcb.relPath },
        fixHint: "请在 PCB 中定义合法的 POLY BOARD_OUTLINE（layerId=11）板框"
      });
    }

    for (const comp of pcbGeom.components) {
      if (!comp.footprintUuid || !pcb.embeddedDocsByUuid.has(comp.footprintUuid)) {
        findings.push({
          gate: "format",
          code: "F003",
          severity: "error",
          message: `PCB '${pcb.relPath}' 中的器件 '${comp.designator}' 引用的封装 UUID '${comp.footprintUuid || "(空)"}' 未嵌入当前文档`,
          location: {
            file: pcb.relPath,
            x: comp.origin.x,
            y: comp.origin.y,
            unit: "pcb_mil"
          },
          objects: [comp.designator, comp.recordId],
          fixHint: `请确保 '${comp.designator}' 关联的 DOCHEAD FOOTPRINT 文档已嵌入 '${pcb.relPath}'`
        });
      }
    }
  }

  return findings;
}
