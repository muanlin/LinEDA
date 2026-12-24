/**
 * LinEDA - EDA 领域业务服务契约 (eda)
 *
 * 严格保持契约层零向下依赖：仅定义 `.eprj3` 离线工程引擎、双尺度坐标、
 * 结构化设计规范（DesignSpec）、写盘前连通性预检与增量 Patch 的稳定接口。
 * 服务键经宿主公开 SDK `lincode/sdk` 声明，可被独立 LinCode 宿主直接装配。
 */

import { defineServiceKey } from "lincode/sdk";

// ── 双尺度强类型坐标与基础几何 ────────────────────────────────────────

declare const SHEET_UNIT_BRAND: unique symbol;
declare const PCB_MIL_BRAND: unique symbol;

/** 原理图坐标单位（1 unit = 10 mil = 0.01 inch，Y 轴向上，旋转逆时针为正） */
export type SheetUnit = number & { readonly [SHEET_UNIT_BRAND]: true };

/** PCB 物理坐标单位（mil，旋转逆时针为正） */
export type PcbMil = number & { readonly [PCB_MIL_BRAND]: true };

export interface SheetPoint {
  readonly x: SheetUnit;
  readonly y: SheetUnit;
}

export interface PcbPoint {
  readonly x: PcbMil;
  readonly y: PcbMil;
}

export interface BoundingBox2D {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

// ── .eprj3 工程检查与几何提取视图 ──────────────────────────────────────

export interface Eprj3SheetSummary {
  readonly schematicName: string;
  readonly sheetName: string;
  readonly relPath: string;
  readonly componentCount: number;
  readonly wireCount: number;
  readonly powerCount: number;
  readonly portCount: number;
}

export interface Eprj3PcbSummary {
  readonly pcbName: string;
  readonly relPath: string;
  readonly componentCount: number;
  readonly trackCount: number;
  readonly viaCount: number;
  readonly pourCount: number;
  readonly hasBoardOutline: boolean;
  readonly hasBottomLayerComponents: boolean;
}

export interface Eprj3ProjectSummary {
  readonly projectName: string;
  readonly projectDir: string;
  readonly manifestPath: string;
  readonly format: string;
  readonly sheets: readonly Eprj3SheetSummary[];
  readonly pcbs: readonly Eprj3PcbSummary[];
}

export interface Eprj3PinGeometry {
  readonly pinId: string;
  readonly number: string;
  readonly name: string;
  readonly local: SheetPoint;
  readonly sheetAt: SheetPoint;
  readonly rotation: number;
  readonly length: number;
  readonly netName?: string | undefined;
}

export interface Eprj3SchComponentGeometry {
  readonly recordId: string;
  readonly designator: string;
  readonly value: string;
  readonly deviceName: string;
  readonly symbolUuid: string;
  readonly kind: "component" | "power" | "port" | "frame";
  readonly globalNet?: string | undefined;
  readonly origin: SheetPoint;
  readonly rotation: number;
  readonly isMirror: boolean;
  readonly pins: readonly Eprj3PinGeometry[];
  readonly bbox: BoundingBox2D;
}

export interface Eprj3WireGeometry {
  readonly recordId: string;
  readonly netName?: string | undefined;
  readonly segments: readonly {
    readonly start: SheetPoint;
    readonly end: SheetPoint;
  }[];
}

export interface Eprj3SheetGeometry {
  readonly schematicName: string;
  readonly sheetName: string;
  readonly relPath: string;
  readonly components: readonly Eprj3SchComponentGeometry[];
  readonly wires: readonly Eprj3WireGeometry[];
}

export interface Eprj3PadGeometry {
  readonly padId: string;
  readonly number: string;
  readonly layerId: number;
  readonly local: PcbPoint;
  readonly pcbAt: PcbPoint;
  readonly width: PcbMil;
  readonly height: PcbMil;
  /** 焊盘自身局部旋转角（度，官方 QFN/SOP 侧边焊盘常为 90/270），须与器件旋转角叠加折算 AABB */
  readonly padAngleDeg?: number | undefined;
  readonly holeDiameter?: PcbMil | undefined;
  readonly netName?: string | undefined;
}

export interface Eprj3PcbComponentGeometry {
  readonly recordId: string;
  readonly designator: string;
  readonly value: string;
  readonly footprintName: string;
  readonly footprintUuid: string;
  readonly layerId: number;
  readonly isBottomLayer: boolean;
  readonly locked: boolean;
  readonly origin: PcbPoint;
  readonly angle: number;
  readonly pads: readonly Eprj3PadGeometry[];
  readonly bbox: BoundingBox2D;
}

export interface Eprj3PcbTrackGeometry {
  readonly recordId: string;
  readonly netName: string;
  readonly layerId: number;
  readonly width: PcbMil;
  readonly start: PcbPoint;
  readonly end: PcbPoint;
  readonly locked: boolean;
}

export interface Eprj3PcbViaGeometry {
  readonly recordId: string;
  readonly netName: string;
  readonly center: PcbPoint;
  readonly holeDiameter: PcbMil;
  readonly viaDiameter: PcbMil;
  readonly locked: boolean;
}

export interface Eprj3PcbBoardOutline {
  readonly cornerRadiusMil?: number | undefined;
  readonly recordId: string;
  readonly bbox: BoundingBox2D;
  readonly widthMil: PcbMil;
  readonly heightMil: PcbMil;
  readonly polygon: readonly PcbPoint[];
}

export interface Eprj3PcbSlotGeometry {
  readonly id: string;
  readonly bbox: BoundingBox2D;
  /** 仅原始 CIRCLE 保留精确圆孔，其余槽形按包围盒避让。 */
  readonly circle?: { readonly center: PcbPoint; readonly radiusMil: number };
}

export interface Eprj3PcbGeometry {
  readonly pcbName: string;
  readonly relPath: string;
  readonly outline?: Eprj3PcbBoardOutline | undefined;
  readonly components: readonly Eprj3PcbComponentGeometry[];
  readonly tracks: readonly Eprj3PcbTrackGeometry[];
  readonly vias: readonly Eprj3PcbViaGeometry[];
  readonly topSilk?: readonly { readonly text: string; readonly anchor: PcbPoint; readonly box: BoundingBox2D }[];
  /** PCB 层 12 上的机械开槽，两层铜均须避让。 */
  readonly slots?: readonly Eprj3PcbSlotGeometry[] | undefined;
  readonly hasPours?: boolean | undefined;
  readonly pours?: readonly {
    readonly netName: string;
    readonly layerId: number;
    readonly path: unknown;
    readonly pourType: unknown;
    readonly width: unknown;
    readonly order: unknown;
    readonly keepIsland: unknown;
    readonly filled: boolean;
  }[] | undefined;
  readonly hasBottomLayerComponents: boolean;
  readonly warnings: readonly string[];
}

export interface Eprj3GeometryReport {
  readonly projectName: string;
  readonly projectDir: string;
  readonly sheets: readonly Eprj3SheetGeometry[];
  readonly pcbs: readonly Eprj3PcbGeometry[];
}

// ── 结构化设计规范 (DesignSpec) ────────────────────────────────────────

export interface DesignPinSpec {
  readonly number: string;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly rotation?: number | undefined;
  readonly length?: number | undefined;
}

export interface DesignPadSpec {
  readonly number: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly padAngleDeg?: number | undefined;
  readonly layerId?: number | undefined;
  readonly holeDiameter?: number | undefined;
  readonly shape?: "RECT" | "OVAL" | "ELLIPSE" | "POLYGON" | undefined;
}

export interface DesignComponentSpec {
  readonly ref: string;
  readonly value: string;
  readonly symbol: string;
  readonly footprint: string;
  readonly lcsc?: string | undefined;
  readonly device?: string | undefined;
  /**
   * 有意悬空的引脚，必须使用符号引脚编号字符串（如 ["6"]，不能用引脚名 "STDBY"）。
   * 输入侧也接受顶层 design.ncPins: { "U2": ["6"] } 语法糖，校验时合并到本字段。
   */
  readonly ncPins?: readonly string[] | undefined;
  /** 可选：来自官方库的独立标称值（用于与电路 value 交叉核验，不以库标题代替） */
  readonly libraryValue?: string | undefined;
  /** 可选：来自官方库的额定耐压文本（如 "16V"、"50V"），用于电容耐压核验 */
  readonly voltageRating?: string | undefined;
  /** 可选：来自官方库商品名称的生命周期状态标记 */
  readonly lifecycle?: "flagged" | "unreported" | "unknown" | undefined;
  /** 可选：来自官方库的现货库存数（0 表示当前无现货库存） */
  readonly stock?: number | undefined;
  readonly customPins?: readonly DesignPinSpec[] | undefined;
  readonly customPads?: readonly DesignPadSpec[] | undefined;
  /** 符号局部外框，原理图单位为 10 mil。 */
  readonly symbolBBox?: BoundingBox2D | undefined;
  /** 可选：来自官方封装几何的真实外框包围盒（mil），用于连通性布局防大端子/电感压丝印 */
  readonly footprintBBox?: BoundingBox2D | undefined;
}

export interface DesignSchPlaceSpec {
  readonly ref: string;
  readonly sheet?: string | undefined;
  readonly x: number;
  readonly y: number;
  readonly rotation?: number | undefined;
  readonly isMirror?: boolean | undefined;
}

export interface DesignSchWireSpec {
  readonly sheet?: string | undefined;
  readonly net?: string | undefined;
  readonly points: readonly (readonly [number, number])[];
}

export interface DesignSchFlagSpec {
  readonly sheet?: string | undefined;
  readonly net: string;
  readonly kind: "power" | "ground" | "port";
  readonly x: number;
  readonly y: number;
  readonly rotation?: number | undefined;
}

export interface DesignSchGroupBoxSpec {
  readonly sheet?: string | undefined;
  readonly title: string;
  /** 左下角（或包围盒起点）X 坐标（原理图 10 mil 单位） */
  readonly x: number;
  /** 左下角（或包围盒起点）Y 坐标（原理图 10 mil 单位） */
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DesignBoardSpec {
  readonly cornerRadiusMm?: number | undefined;
  readonly widthMm: number;
  readonly heightMm: number;
  readonly layers?: 2 | 4 | 6 | 8 | undefined;
  readonly originXMil?: number | undefined;
  readonly originYMil?: number | undefined;
}

export interface DesignPcbPlaceSpec {
  readonly ref: string;
  readonly xMil: number;
  readonly yMil: number;
  readonly angle?: number | undefined;
  readonly layer?: "top" | "bottom" | undefined;
  readonly locked?: boolean | undefined;
}

export interface DesignPcbTrackSpec {
  readonly net: string;
  readonly layer: "top" | "bottom" | number;
  readonly widthMil: number;
  readonly points: readonly (readonly [number, number])[];
  readonly locked?: boolean | undefined;
}

export interface DesignPcbViaSpec {
  readonly net: string;
  readonly xMil: number;
  readonly yMil: number;
  readonly holeMil: number;
  readonly diameterMil: number;
  readonly locked?: boolean | undefined;
}

export interface DesignIntentRule {
  readonly kind:
    | "usb_c_cc"
    | "ldo_decoupling"
    | "voltage_divider"
    | "led_current_limit"
    | "diff_pair"
    | "buck_converter";
  readonly description: string;
  readonly refs: readonly string[];
  readonly params?: Readonly<Record<string, string | number | boolean>> | undefined;
}

export interface DesignPcbAutoPlaceOptions {
  /** 主发光 LED 阵列布局，默认六颗及以上采用环形。 */
  readonly emitterArrayStyle?: "row" | "ring" | undefined;
  /** 仅在无预布铜的新双层板上对候选落点进行离线试布。 */
  readonly trialRoute?: boolean | undefined;
  /** 未硬性锁定机械外形时，按器件总占板面积自动收缩过大板框至合理紧凑尺寸（2 层板目标占板率 ~24%–32%）。 */
  readonly compactBoard?: boolean | undefined;
  /** 试布与正式布线共用，区别于器件外框间距 clearanceMil。 */
  readonly routeClearanceMil?: number | undefined;
  readonly trackRules?: readonly EdaPcbTrackRuleSpec[] | undefined;
  readonly marginMil?: number | undefined;
  readonly clearanceMil?: number | undefined;
  readonly proximity?: readonly DesignPcbProximity[] | undefined;
}

/** 同一 PCB 上两器件原点的最大直线距离。 */
export interface DesignPcbProximity {
  readonly ref: string;
  readonly nearRef: string;
  readonly maxDistanceMil: number;
  readonly pin?: string | undefined;
  readonly nearPin?: string | undefined;
}

export interface DesignBatteryCharging {
  readonly chargerRef: string;
  readonly cellMaxChargeVoltage: number;
  readonly cellMaxChargeCurrentMa: number;
  readonly usbInputLimitMa: number;
}

export interface DesignSelectionEvidence {
  readonly ref: string;
  readonly sourceUrl: string;
  readonly locator: string;
  readonly finding: string;
}

export interface DesignElectricalLdoSpec {
  readonly ref: string;
  readonly source: string;
  readonly vinPin: string;
  readonly voutPin: string;
  readonly vinMinV: number;
  readonly vinMaxV: number;
  readonly voutV: number;
  readonly ratedMa: number;
  readonly dropoutV: number;
  readonly peakMa: number;
  readonly limitW: number;
}

export interface DesignElectricalUsbSpec {
  readonly noChargeOnPC?: boolean | undefined;
  readonly reversible?: boolean | undefined;
  readonly voltageV?: number | undefined;
  readonly pcLimitMa?: number | undefined;
  readonly chargerLimitMa?: number | undefined;
  readonly systemMa?: number | undefined;
  readonly vbusNet?: string | undefined;
}

export interface DesignElectricalBatterySpec {
  readonly chargeMa?: number | undefined;
  readonly chargeV?: number | undefined;
  readonly minV?: number | undefined;
  readonly ccMinV?: number | undefined;
  readonly maxChargeMa?: number | undefined;
  readonly requireTemp?: boolean | undefined;
}

export interface DesignElectricalSpec {
  readonly usb?: DesignElectricalUsbSpec | undefined;
  readonly battery?: DesignElectricalBatterySpec | undefined;
  readonly ldos?: readonly DesignElectricalLdoSpec[] | undefined;
}

export interface DesignSpec {
  readonly projectName: string;
  readonly schematicTitle?: string | undefined;
  readonly pcbTitle?: string | undefined;
  readonly sheets?: readonly string[] | undefined;
  readonly board: DesignBoardSpec;
  readonly components: readonly DesignComponentSpec[];
  readonly nets: Readonly<Record<string, readonly string[]>>;
  /** 影响关键选型和电路决定的原厂资料章节及适用工况。 */
  readonly evidence?: readonly DesignSelectionEvidence[] | undefined;
  readonly batteryCharging?: DesignBatteryCharging | undefined;
  /** 可选：声明式工况包络（通用 LDO 压差/热耗、USB 禁充/电流预算、电池热耗与极性追踪） */
  readonly electrical?: DesignElectricalSpec | undefined;
  readonly sch: {
    readonly place: readonly DesignSchPlaceSpec[];
    readonly wires: readonly DesignSchWireSpec[];
    readonly flags?: readonly DesignSchFlagSpec[] | undefined;
    /** 可选：原理图功能分区方框与标题文字（由官方 SCH_SourcePrimitiveRectangle + Text 绘制） */
    readonly groups?: readonly DesignSchGroupBoxSpec[] | undefined;
    /** 为 true 时根据 nets 与引脚坐标自动生成无断路、无异网短路的原理图连线与电源/地/网络端口符号 */
    readonly autoWire?: boolean | undefined;
    /** 与 autoPlaceGroups 一一对应，用于自动生成分区方框。 */
    readonly groupTitles?: readonly string[] | undefined;
    /** 依电路功能排序的器件分组，用于补齐未手工放置的落点。 */
    readonly autoPlaceGroups?: readonly (readonly string[])[] | undefined;
  };
  readonly pcb?: {
    readonly place: readonly DesignPcbPlaceSpec[];
    readonly edgeAccess?: readonly DesignPcbEdgeAccess[] | undefined;
    readonly tracks?: readonly DesignPcbTrackSpec[] | undefined;
    readonly vias?: readonly DesignPcbViaSpec[] | undefined;
    /** 为 true 或提供边距/间距配置时，自动为未放置或全部器件生成无重叠、不越框的紧凑布局坐标 */
    readonly autoPlace?: boolean | DesignPcbAutoPlaceOptions | undefined;
  } | undefined;
  readonly intent?: readonly DesignIntentRule[] | undefined;
}

export interface DesignPcbEdgeAccess {
  readonly ref: string;
  readonly edge: "left" | "right" | "bottom" | "top";
  /** 插口面中心，使用封装本地坐标（mil，随器件 angle 旋转）。 */
  readonly mouthXMil: number;
  readonly mouthYMil: number;
  /**
   * 出线方向角，封装本地坐标：0=+X、逆时针为正，随器件 angle 一起旋转。
   * 板边期望朝向（板坐标系）：right=0、top=90、left=180、bottom=270；
   * 本地插拔方向由机械图确定，按「期望朝向 - 本地出线角」选择器件 angle。
   */
  readonly outwardAngle: number;
  readonly maxInsetMil: number;
}

// ── 写盘前连通性预检、构建与记录级增量 Patch ────────────────────────────

export interface ConnectivityIssue {
  readonly code:
    | "PRE001" | "PRE002" | "PRE003" | "PRE004" | "PRE005" | "PRE006" | "PRE007"
    | "PRE008" | "PRE009" | "PRE010" | "PRE011" | "PRE012" | "PRE013" | "PRE014" | "PRE015" | "PRE016" | "PRE017"
    | "PRE018" | "PRE019" | "PRE020" | "PRE021" | "PRE022" | "PRE023" | "PRE024" | "PRE025";
  readonly severity: "error" | "warning";
  readonly fieldPath?: string | undefined;
  readonly sheet?: string | undefined;
  readonly net?: string | undefined;
  readonly relatedNets?: readonly string[] | undefined;
  readonly ref?: string | undefined;
  readonly pin?: string | undefined;
  readonly coord?: { readonly x: number; readonly y: number; readonly unit: "sheet_10mil" | "pcb_mil" } | undefined;
  readonly message: string;
  readonly fixHint: string;
}

export interface Eprj3PlanReport {
  /** 自动布局物化后的板框，可能小于输入上限。 */
  readonly board?: DesignBoardSpec;
  readonly chargingEstimate?: {
    readonly ref: string;
    readonly programmingOhms: number;
    readonly formulaCurrentMa: number;
    readonly cellMaxChargeCurrentMa: number;
    readonly note: string;
  } | undefined;
  readonly placementTrials?: readonly {
    /** 仅计划以双面铺铜连通，尚未验证实际填充。 */
    readonly plannedPlaneNet?: string | undefined;
    readonly marginMil: number;
    readonly gapMil: number;
    readonly angleOffset: number;
    readonly drcErrors: readonly string[];
    readonly unroutedNets: readonly string[];
    readonly vias: number;
    readonly lengthMil: number;
    readonly selected: boolean;
  }[] | undefined;
  readonly ok: boolean;
  readonly projectName: string;
  readonly errors: readonly ConnectivityIssue[];
  readonly warnings: readonly ConnectivityIssue[];
  readonly resolvedPins: Readonly<
    Record<string, Readonly<Record<string, { readonly sheet: string; readonly x: number; readonly y: number }>>>
  >;
  readonly resolvedPads: Readonly<
    Record<string, Readonly<Record<string, { readonly xMil: number; readonly yMil: number; readonly layerId: number }>>>
  >;
}

export interface Eprj3BuildOptions {
  readonly projectDir?: string | undefined;
  readonly planOnly?: boolean | undefined;
  readonly overwrite?: boolean | undefined;
  readonly allowConnectivityWarnings?: boolean | undefined;
  /** 默认 client；auto 为兼容别名。offline 仅供 SDK 调用者显式生成校验草稿。 */
  readonly mode?: "auto" | "client" | "offline" | undefined;
}

export interface Eprj3BuildResult {
  readonly ok: boolean;
  readonly written: boolean;
  readonly projectDir: string;
  readonly manifestPath?: string | undefined;
  readonly instantiationMode?: "client" | "offline" | undefined;
  readonly clientNotes?: readonly string[] | undefined;
  readonly plan: Eprj3PlanReport;
  readonly summary?: Eprj3ProjectSummary | undefined;
}

export type Eprj3PatchOperation =
  | {
      readonly op: "move_pcb_component";
      readonly pcbName?: string | undefined;
      readonly ref: string;
      readonly xMil: number;
      readonly yMil: number;
      readonly angle?: number | undefined;
      readonly allowMoveLocked?: boolean | undefined;
    }
  | {
      readonly op: "move_sch_component";
      readonly sheetPath?: string | undefined;
      readonly ref: string;
      readonly x: number;
      readonly y: number;
      readonly rotation?: number | undefined;
    }
  | {
      readonly op: "add_pcb_track";
      readonly pcbName?: string | undefined;
      readonly net: string;
      readonly layerId: number;
      readonly widthMil: number;
      readonly startXMil: number;
      readonly startYMil: number;
      readonly endXMil: number;
      readonly endYMil: number;
    }
  | {
      readonly op: "add_pcb_via";
      readonly pcbName?: string | undefined;
      readonly net: string;
      readonly xMil: number;
      readonly yMil: number;
      readonly holeMil: number;
      readonly diameterMil: number;
    }
  | {
      readonly op: "update_attr";
      readonly fileRelPath: string;
      readonly ref: string;
      readonly key: string;
      readonly value: string;
    }
  | {
      readonly op: "delete_record";
      readonly fileRelPath: string;
      readonly recordId: string;
      readonly recordType: string;
    };

export interface Eprj3PatchResult {
  readonly ok: boolean;
  readonly projectDir: string;
  readonly modifiedFiles: readonly string[];
  readonly appliedCount: number;
  readonly warnings: readonly string[];
  readonly summary: Eprj3ProjectSummary;
}

export interface Eprj3EngineService {
  /** 仅供已通过预检的同一份原理图交接，失效标识不可读取。 */
  plannedSchematic?(planId: string): DesignSpec;
  inspectProject(projectDir: string): Promise<Eprj3ProjectSummary>;
  copyProject(projectDir: string, targetDir: string): Promise<Eprj3ProjectSummary>;
  queryGeometry(projectDir: string): Promise<Eprj3GeometryReport>;
  planDesign(rawSpec: unknown): Eprj3PlanReport;
  buildDesign(rawSpec: unknown, options: Eprj3BuildOptions): Promise<Eprj3BuildResult>;
  resolveReportOutputDir?(projectDir: string, outDir?: string): Promise<string>;
  retryPublish(stageDir: string, asNew?: boolean): Promise<Eprj3ProjectSummary>;
  patchProject(
    projectDir: string,
    operations: readonly Eprj3PatchOperation[]
  ): Promise<Eprj3PatchResult>;
  /** 获取该工程最近一次成功构建缓存的 DesignSpec，避免下游校验工具重复传递大段 JSON */
  getCachedDesignSpec?(projectDir: string): DesignSpec | undefined;
  /** 读取已缓存或持久化在工程快照中的 DesignSpec（重启恢复后不依赖内存缓存）。 */
  readDesignSpecSnapshot?(projectDir: string): Promise<DesignSpec | undefined>;
  /** 重启后仅为尚未布线的单板查找匹配的原理图快照，不恢复待写批次或移件权限。 */
  readUnroutedDesign?(projectDir: string): Promise<DesignSpec | undefined>;
  /** 仅本次新建客户端工程中由自动布局生成的位号。 */
  getAutoPlacedRefs?(projectDir: string): readonly string[] | undefined;
}

export const Eprj3EngineServiceKey = defineServiceKey<Eprj3EngineService>("eda.eprj3");

// ── 嘉立创EDA专业版 CLI 桥接与无头会话契约 (eda.cli) ─────────────────────────

export interface JlcCliDoctorReport {
  readonly ok: boolean;
  readonly cliPath?: string | undefined;
  readonly bridgeVersion?: string | undefined;
  readonly editorVersion?: string | undefined;
  readonly connected: boolean;
  readonly minRequiredVersion: string;
  readonly versionSatisfied: boolean;
  readonly message: string;
}

export interface JlcCliSessionInfo {
  readonly sessionId: string;
  readonly projectDir?: string | undefined;
  readonly headless: boolean;
  /** true 表示附着于用户可见桌面窗口（执行结束后保留窗口不销毁） */
  readonly attachedVisible?: boolean | undefined;
  readonly openedAt: number;
}

export interface JlcCliRemoteSession {
  readonly sessionId: string;
  readonly origin: "cli" | "user" | "unknown";
  readonly projectPath?: string | undefined;
  readonly title?: string | undefined;
  readonly headless?: boolean | undefined;
  readonly status?: string | undefined;
}

export interface JlcCliInvokeOptions {
  readonly args?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface JlcCliInvokeResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: { readonly code: string; readonly message: string } | undefined;
}

export interface JlcCliApiDocResult {
  readonly ok: boolean;
  readonly className: string;
  readonly content: string;
  /** search 无结果时给出的可直达类名提示 */
  readonly hint?: string | undefined;
}

export interface JlcCliDocQueryOptions {
  readonly namespace?: "api" | "format" | "external" | undefined;
  readonly className?: string | undefined;
  readonly methodName?: string | undefined;
  readonly search?: string | undefined;
}

export interface JlcCliServerControlResult {
  readonly ok: boolean;
  readonly action: "activate" | "stop";
  readonly message: string;
}

export interface JlcCliFunctionsResult {
  readonly ok: boolean;
  readonly extensions: readonly Readonly<Record<string, unknown>>[];
  readonly raw?: unknown;
  readonly message: string;
}

export interface JlcCliModeResult {
  readonly ok: boolean;
  readonly mode?: string | undefined;
  readonly previous?: string | undefined;
  readonly changed?: boolean | undefined;
  readonly message: string;
}

export interface JlcCliFormatValidateProblem {
  readonly severity: "error" | "warning" | "info";
  readonly line?: number | undefined;
  readonly recordId?: string | undefined;
  readonly field?: string | undefined;
  readonly message: string;
  readonly hint?: string | undefined;
}

export interface JlcCliFormatValidateResult {
  readonly ok: boolean;
  readonly status?: "passed" | "failed" | "unavailable" | undefined;
  readonly filePath: string;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly problems: readonly JlcCliFormatValidateProblem[];
  readonly raw?: unknown;
  readonly message: string;
}

export interface JlcCliCandidate {
  readonly path: string;
  readonly source: string;
}

export interface JlcCliConfigSnapshot {
  readonly configuredPath?: string | undefined;
  readonly envPath?: string | undefined;
  readonly effectivePath?: string | undefined;
  readonly source: "configured" | "env" | "detected" | "none";
  readonly configFilePath: string;
}

export interface JlcCliSetPathResult {
  readonly ok: boolean;
  readonly report: JlcCliDoctorReport;
  readonly persisted: boolean;
  readonly configFilePath: string;
  readonly warning?: string | undefined;
}

export interface JlcCliService {
  /** 仅约束模型提交的任意脚本，不影响制造服务内部的受控回读。 */
  registerInvokeGuard?(guard: (projectPath?: string) => void): () => void;
  doctor(options?: { readonly bootIfDisconnected?: boolean | undefined }): Promise<JlcCliDoctorReport>;
  /** 获取当前 CLI 路径配置快照（含持久化配置、环境变量与实际生效路径） */
  getCliConfig?(): Promise<JlcCliConfigSnapshot>;
  /** 热更新并持久化 CLI 可执行文件路径（传 null 表示清除自定义路径并恢复自动探测） */
  setCliPath?(cliPath: string | null): Promise<JlcCliSetPathResult>;
  /** 扫描本机可用嘉立创EDA CLI 候选路径（支持多盘符、Windows 注册表与 PATH） */
  detectCliCandidates?(): Promise<readonly JlcCliCandidate[]>;
  openHeadlessSession(projectDir?: string, options?: { readonly visible?: boolean }): Promise<JlcCliSessionInfo>;
  attachOrOpenVisibleSession(projectDir: string): Promise<JlcCliSessionInfo>;
  invokeSession(
    sessionId: string,
    code: string,
    options?: JlcCliInvokeOptions
  ): Promise<JlcCliInvokeResult>;
  closeSession(sessionId: string): Promise<void>;
  withHeadlessSession<T>(
    projectDir: string | undefined,
    fn: (session: JlcCliSessionInfo) => Promise<T>
  ): Promise<T>;
  listActiveSessions(): readonly JlcCliSessionInfo[];
  listRemoteSessions(): Promise<readonly JlcCliRemoteSession[]>;
  /** 回收远端残留的未托管无头 CLI 会话（origin=cli 且 headless=true），防止渲染器泄漏 */
  cleanupOrphanHeadlessSessions?(): Promise<number>;
  isLiveWatchEnabled(): boolean;
  setLiveWatch(enabled: boolean): void;
  closeAllSessions(): Promise<number>;
  openVisiblePreview(projectDir: string): Promise<{ readonly ok: boolean; readonly sessionId?: string | undefined; readonly message: string }>;
  queryApiDoc(className: string): Promise<JlcCliApiDocResult>;
  /** 渐进式查询官方 eda API 或 format 文档（支持 --class-name / --method-name / --search） */
  queryDoc?(options: JlcCliDocQueryOptions): Promise<JlcCliApiDocResult>;
  /** 查询当前客户端有效运行模式（ONLINE / OFFLINE / HALF_OFFLINE） */
  queryMode?(): Promise<JlcCliModeResult>;
  /** 热切换离线/半离线运行模式（立即生效并持久化至 config.json） */
  switchMode?(target: "offline" | "half_offline"): Promise<JlcCliModeResult>;
  /** 调用官方 lceda-pro format validate 校验 .esch2 / .epcb2 / .epan2 文件结构与引用完整性 */
  validateFormatFile?(
    filePath: string,
    options?: {
      readonly lenient?: boolean | undefined;
      readonly noSchema?: boolean | undefined;
      readonly maxProblems?: number | undefined;
    }
  ): Promise<JlcCliFormatValidateResult>;
  /** 列出客户端会话中全部扩展命令空间索引（lceda-pro functions） */
  listSessionFunctions?(projectDir?: string): Promise<JlcCliFunctionsResult>;
  /** 唤起编辑器窗口（activate）或优雅关闭本地桥接服务（stop） */
  controlServer?(action: "activate" | "stop"): Promise<JlcCliServerControlResult>;
}

export const JlcCliServiceKey = defineServiceKey<JlcCliService>("eda.cli");

// ── 官方系统器件库与几何解析契约 (eda.library) ───────────────────────────────

export interface EdaLibrarySearchOptions {
  readonly query?: string | undefined;
  readonly lcsc?: string | undefined;
  readonly preferredFootprint?: string | undefined;
  /** 严格模式：preferredFootprint 归一化后必须与结果封装名完全相同，未命中返回空列表。 */
  readonly requireFootprintMatch?: boolean | undefined;
  readonly requireLcsc?: boolean | undefined;
  /** 是否优先检索立创 SMT 基础库（basic / 基础）器件，降低贴片换料费并确保现货可购 */
  readonly preferBasic?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly page?: number | undefined;
}

export interface EdaLibraryDeviceItem {
  readonly uuid: string;
  readonly libraryUuid: string;
  readonly name: string;
  readonly supplierId?: string | undefined;
  readonly designatorPrefix?: string | undefined;
  readonly symbolUuid?: string | undefined;
  readonly symbolName?: string | undefined;
  readonly footprintUuid?: string | undefined;
  readonly footprintName?: string | undefined;
  /** 是否关联了官方 3D 模型（来自 lib_Footprint.get().model3D 或器件属性） */
  readonly has3DModel?: boolean | undefined;
  readonly model3dName?: string | undefined;
  readonly model3dUuid?: string | undefined;
  /** 是否为立创 SMT 基础库器件 */
  readonly isBasic?: boolean | undefined;
  /** 立创商城实时库存（若客户端返回） */
  readonly stock?: number | undefined;
  readonly manufacturer?: string | undefined;
  readonly manufacturerPart?: string | undefined;
  readonly description?: string | undefined;
  /** 来自官方库 otherProperty.Value 的独立标称值 */
  readonly libraryValue?: string | undefined;
  /** 来自官方库 otherProperty["LCSC Part Name"] 的商品名称 */
  readonly libraryPartName?: string | undefined;
  /** 依据商品名称/描述识别的停产/EOL/NRND 标记 */
  readonly lifecycle?: "flagged" | "unreported" | "unknown" | undefined;
  /** 来自官方库属性的电气额定值子集（Voltage Rating、Tolerance、Power(Watts) 等） */
  readonly ratings?: Readonly<Record<string, string>> | undefined;
}

export interface EdaLibraryDeviceGeometry {
  readonly device: EdaLibraryDeviceItem;
  readonly pins: readonly DesignPinSpec[];
  readonly pads: readonly DesignPadSpec[];
  readonly symbolBBox?: BoundingBox2D | undefined;
  readonly footprintBBox?: BoundingBox2D | undefined;
  readonly fromCache: boolean;
}

export interface EdaLibraryBatchResolveEntry {
  readonly ok: boolean;
  readonly query: {
    readonly lcsc?: string | undefined;
    readonly name?: string | undefined;
    readonly subPartName?: string | undefined;
  };
  readonly geometry?: EdaLibraryDeviceGeometry | undefined;
  readonly error?: string | undefined;
}

export interface EdaLibraryBatchSearchEntry {
  readonly query: EdaLibrarySearchOptions;
  readonly items: readonly EdaLibraryDeviceItem[];
  readonly fromCache: boolean;
}

export interface EdaLibraryCbbItem {
  readonly uuid: string;
  readonly libraryUuid?: string | undefined;
  readonly name: string;
  readonly description?: string | undefined;
  readonly classification?: string | undefined;
  readonly raw?: Readonly<Record<string, unknown>> | undefined;
}

export interface EdaLibraryService {
  searchDevices(options: EdaLibrarySearchOptions): Promise<readonly EdaLibraryDeviceItem[]>;
  searchDevicesBatch?(
    queries: readonly EdaLibrarySearchOptions[]
  ): Promise<readonly EdaLibraryBatchSearchEntry[]>;
  resolveDeviceGeometry(options: {
    readonly lcsc?: string | undefined;
    readonly name?: string | undefined;
    readonly subPartName?: string | undefined;
    readonly bypassCache?: boolean | undefined;
  }): Promise<EdaLibraryDeviceGeometry>;
  resolveDeviceGeometries?(
    items: readonly {
      readonly lcsc?: string | undefined;
      readonly name?: string | undefined;
      readonly subPartName?: string | undefined;
    }[],
    options?: { readonly bypassCache?: boolean | undefined }
  ): Promise<readonly EdaLibraryBatchResolveEntry[]>;
  getCachedGeometry?(options: {
    readonly lcsc?: string | undefined;
    readonly name?: string | undefined;
    readonly subPartName?: string | undefined;
  }): EdaLibraryDeviceGeometry | undefined;
  /** 搜索嘉立创官方复用电路模块库（LIB_Cbb.search） */
  searchCbb?(options: {
    readonly query: string;
    readonly limit?: number | undefined;
    readonly page?: number | undefined;
  }): Promise<readonly EdaLibraryCbbItem[]>;
  /** 读取单个复用电路模块详情（LIB_Cbb.get） */
  getCbb?(cbbUuid: string, libraryUuid?: string): Promise<EdaLibraryCbbItem | undefined>;
  clearCache(): void;
}

export const EdaLibraryServiceKey = defineServiceKey<EdaLibraryService>("eda.library");

// ── 五级离线校验引擎契约 (eda.verify) ─────────────────────────────────────────

export type EdaVerifyGate = "format" | "erc" | "lint" | "intent" | "netlist" | "drc";

export type EdaVerifySeverity = "error" | "warning" | "info";

export interface EdaVerifyFinding {
  readonly gate: EdaVerifyGate;
  readonly code: string;
  readonly severity: EdaVerifySeverity;
  readonly message: string;
  readonly location?: {
    readonly file?: string | undefined;
    readonly x?: number | undefined;
    readonly y?: number | undefined;
    readonly unit?: "sheet_10mil" | "pcb_mil" | undefined;
  } | undefined;
  readonly objects?: readonly string[] | undefined;
  readonly measured?: number | undefined;
  readonly threshold?: number | undefined;
  readonly fixHint: string;
}

export interface EdaDrcRules {
  /** 最小线宽（mil，默认 6） */
  readonly minTrackWidthMil?: number | undefined;
  /** 不同网络铜皮/走线/焊盘最小间距（mil，默认 6） */
  readonly minClearanceMil?: number | undefined;
  /** 铜元素距板边最小安全距离（mil，默认 12） */
  readonly minBoardEdgeClearanceMil?: number | undefined;
  /** 过孔最小钻孔直径（mil，默认 11.8 ≈ 0.3mm） */
  readonly minViaHoleMil?: number | undefined;
  /** 过孔最小焊环宽度（mil，默认 5） */
  readonly minViaAnnularRingMil?: number | undefined;
  /** 走线最小允许拐角（度，默认 45，拦截 <45° 锐角） */
  readonly minTrackAngleDeg?: number | undefined;
  /** 是否检查未布通飞线（默认 false；交付全布线板时设为 true） */
  readonly checkRouted?: boolean | undefined;
}

export interface EdaVerifyOptions {
  /** 指定要运行的门禁子集（省略则运行全部 6 个维度） */
  readonly gates?: readonly EdaVerifyGate[] | undefined;
  /** 可选 DesignSpec，用于逐脚网表审计（Design ↔ SCH ↔ PCB）与 Design Intent 检查 */
  readonly designSpec?: unknown;
  /** 工程已有设计，用于检查临时设计是否遗漏原有意图。 */
  readonly baselineDesignSpec?: DesignSpec | undefined;
  /** ERC 的有意悬空引脚，按实际原理图位号和引脚号填写。 */
  readonly ncPins?: Readonly<Record<string, readonly string[]>> | undefined;
  /** 可选 DRC 制造规则覆写 */
  readonly drcRules?: EdaDrcRules | undefined;
}

export interface EdaVerifyReport {
  readonly ok: boolean;
  readonly projectName: string;
  readonly projectDir: string;
  readonly gatesExecuted: readonly EdaVerifyGate[];
  readonly errorCount: number;
  readonly warningCount: number;
  readonly infoCount: number;
  readonly countsByGate: Readonly<Record<EdaVerifyGate, { readonly errors: number; readonly warnings: number }>>;
  readonly findings: readonly EdaVerifyFinding[];
  /** 本地离线引擎已确定性证明的检查项 */
  readonly verifiedLocally: readonly string[];
  readonly pendingLocally?: readonly string[] | undefined;
  /** 本地无证据、必须交由嘉立创EDA客户端或人工复核的检查项 */
  readonly mustVerifyInClient: readonly string[];
}

export interface EdaVerifyService {
  verifyProject(projectDir: string, options?: EdaVerifyOptions): Promise<EdaVerifyReport>;
}

export const EdaVerifyServiceKey = defineServiceKey<EdaVerifyService>("eda.verify");

// ── 客户端复核、铺铜、截图与制造交付契约 (eda.manufacture) ────────────────────

export interface EdaClientNetlistResult {
  readonly ok: boolean;
  readonly parts: readonly {
    readonly ref: string;
    readonly name: string;
    readonly device?: string | undefined;
    readonly footprint?: string | undefined;
  }[];
  readonly nets: Readonly<Record<string, readonly string[]>>;
}

export interface EdaClientDrcViolation {
  readonly rule: string;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly net?: string | undefined;
  readonly designator?: string | undefined;
  readonly category?: string | undefined;
  readonly objects?: readonly { readonly id: string; readonly type?: string | undefined }[] | undefined;
  readonly layerIds?: readonly number[] | undefined;
  /** 原样呈现客户端值，避免在规则未确定单位时误换算。 */
  readonly nativePosition?: { readonly x: number; readonly y: number } | undefined;
  readonly nativeDistance?: number | undefined;
  readonly nativeClearance?: number | undefined;
}

export interface EdaClientDrcResult {
  readonly ok: boolean;
  readonly status?: "passed" | "failed" | "unavailable" | undefined;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly violations: readonly EdaClientDrcViolation[];
}

export type EdaCopperConnectMode = "spoke" | "direct" | "none";

export interface EdaCopperPourRequest {
  readonly net: string;
  readonly layers: readonly number[];
  /** [minX, minY, maxX, maxY]（PCB mil 单位）；省略时按板框内缩 15 mil */
  readonly outlineMil?: readonly [number, number, number, number] | undefined;
  /** 覆铜填充方式：solid（实心，默认）、45grid（45°网格）、90grid（90°网格） */
  readonly fillMethod?: "solid" | "45grid" | "90grid" | undefined;
  /** 是否保留孤岛/死铜（默认 false，清除孤岛避免 EMI 天线） */
  readonly preserveSilos?: boolean | undefined;
  /** 同层铺铜优先级（0 最先，默认 5） */
  readonly priority?: number | undefined;
  /** 覆铜边框/网格线宽（mil，默认 10） */
  readonly lineWidthMil?: number | undefined;
  /** 铺铜与单层 SMD 焊盘的连接方式：spoke（发散/花焊盘，防立碑虚焊）| direct（全连接/直连，低阻散热）| none（无连接） */
  readonly padConnection?: EdaCopperConnectMode | undefined;
  /** 铺铜与多层通孔焊盘/过孔的连接方式（默认同 padConnection；大电流电源板推荐 SMD spoke + 通孔/过孔 direct） */
  readonly multiLayerPadConnection?: EdaCopperConnectMode | undefined;
  /** 花焊盘（spoke）连接桥宽度（mil，默认 10） */
  readonly spokeWidthMil?: number | undefined;
  /** 花焊盘（spoke）发散角度（90 或 45 度，默认 90） */
  readonly spokeAngleDeg?: 90 | 45 | undefined;
  /** 铺铜对异网铜皮/焊盘的安全间距（mil，默认 10） */
  readonly clearanceMil?: number | undefined;
  /** 铺铜前是否先清理目标层上同网络的既有旧铺铜，防止重复调用叠加多层铜皮导致客户端 DRC 假短路（默认 true） */
  readonly replaceExisting?: boolean | undefined;
}

export interface EdaCopperPourResult {
  readonly ok: boolean;
  readonly net: string;
  readonly layers: readonly number[];
  readonly rebuilt: boolean;
  readonly removedPreviousCount?: number | undefined;
  readonly fillMethod?: "solid" | "45grid" | "90grid" | undefined;
  readonly padConnection?: EdaCopperConnectMode | undefined;
  readonly multiLayerPadConnection?: EdaCopperConnectMode | undefined;
  readonly message: string;
}

export interface EdaPcbTrackRuleSpec {
  readonly name: string;
  readonly nets: readonly string[];
  readonly minMil: number;
  readonly defaultMil: number;
  readonly maxMil?: number | undefined;
}

export interface EdaPcbCopperZoneRuleSpec {
  readonly name?: string | undefined;
  /** 目标网络列表；省略或为空时修改默认全局铜区连接规则 */
  readonly nets?: readonly string[] | undefined;
  readonly padConnection: EdaCopperConnectMode;
  readonly multiLayerPadConnection?: EdaCopperConnectMode | undefined;
  readonly spokeWidthMil?: number | undefined;
  readonly clearanceMil?: number | undefined;
  readonly spokeAngleDeg?: 90 | 45 | undefined;
  readonly trackConnection?: "direct" | "spoke" | undefined;
}

export interface EdaPcbViaRuleSpec {
  readonly holeMinMil?: number | undefined;
  readonly holeDefaultMil?: number | undefined;
  readonly outerMinMil?: number | undefined;
  readonly outerDefaultMil?: number | undefined;
}

export interface EdaPcbDiffPairSpec {
  readonly name: string;
  readonly positiveNet: string;
  readonly negativeNet: string;
}

export interface EdaPcbEqualLengthGroupSpec {
  readonly name: string;
  readonly nets: readonly string[];
}

export interface EdaPcbKeepoutRegionSpec {
  readonly layers: readonly number[];
  readonly kind: "track" | "copper" | "via" | "all";
  readonly outlineMil: readonly [number, number, number, number];
}

export interface EdaPcbRulesConfigRequest {
  readonly action: "get" | "configure";
  readonly trackRules?: readonly EdaPcbTrackRuleSpec[] | undefined;
  readonly copperZoneRules?: readonly EdaPcbCopperZoneRuleSpec[] | undefined;
  readonly clearanceMil?: number | undefined;
  readonly copperClearanceMil?: number | undefined;
  readonly boardEdgeClearanceMil?: number | undefined;
  readonly viaRule?: EdaPcbViaRuleSpec | undefined;
  /** 可选：批量创建差分对（USB/ETH/MIPI/LVDS 等高速信号） */
  readonly differentialPairs?: readonly EdaPcbDiffPairSpec[] | undefined;
  /** 可选：批量创建等长网络组（DDR/SPI/SDIO 等总线） */
  readonly equalLengthGroups?: readonly EdaPcbEqualLengthGroupSpec[] | undefined;
  /** 可选：批量创建 PCB 禁布/挖空区（如功率电感下方、板载天线净空区） */
  readonly keepoutRegions?: readonly EdaPcbKeepoutRegionSpec[] | undefined;
}

export interface EdaPcbRulesResult {
  readonly ok: boolean;
  readonly action: "get" | "configure";
  readonly ruleConfigName?: string | undefined;
  readonly appliedTrackRules?: readonly string[] | undefined;
  readonly appliedCopperRules?: readonly string[] | undefined;
  readonly appliedDiffPairs?: readonly string[] | undefined;
  readonly appliedEqualLengthGroups?: readonly string[] | undefined;
  readonly appliedKeepoutCount?: number | undefined;
  readonly summary: Readonly<Record<string, unknown>>;
  readonly message: string;
}

export interface EdaPcbStackupRequest {
  readonly action: "get" | "configure";
  /** 目标铜箔层数（2 / 4 / 6 / 8 / 10 / 12），仅 configure 时有效 */
  readonly copperLayers?: 2 | 4 | 6 | 8 | 10 | 12 | undefined;
}

export interface EdaPcbStackupResult {
  readonly ok: boolean;
  readonly action: "get" | "configure";
  readonly copperLayerCount?: number | undefined;
  readonly totalThickness?: number | undefined;
  readonly unit?: string | undefined;
  readonly layers: readonly Readonly<Record<string, unknown>>[];
  readonly message: string;
}

export interface EdaPcbFanoutRequest {
  /** 可选：按位号列表（如 ["U1"]）指定要扇出的器件；省略时自动选中全部细间距多引脚 IC（>=8 引脚） */
  readonly refs?: readonly string[] | undefined;
  readonly bgaFanoutDirect?: "45" | "90" | undefined;
  readonly fanoutOuter2Rows?: boolean | undefined;
  readonly trackWidthMil?: number | undefined;
  readonly viaHoleMil?: number | undefined;
  readonly viaOuterMil?: number | undefined;
  readonly save?: boolean | undefined;
}

export interface EdaPcbFanoutResult {
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly jobId?: string | undefined;
  readonly targetRefs: readonly string[];
  readonly message: string;
}

export interface EdaPcbRatlinesResult {
  readonly ok: boolean;
  readonly total: number;
  readonly hasMore: boolean;
  readonly unroutedNets: readonly string[];
  readonly netLengths?: Readonly<Record<string, number>> | undefined;
  readonly items: readonly Readonly<Record<string, unknown>>[];
  /** 每条飞线两端对应的焊盘/过孔/走线端点、所在层与应执行的动作。 */
  readonly connections?: readonly Readonly<object>[] | undefined;
  /** 单网局部寻路候选，提交后仍须回读、检查飞线和 DRC。 */
  readonly operations?: readonly Readonly<Record<string, unknown>>[] | undefined;
  readonly message: string;
}

export interface EdaClientDfmIssue {
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly net?: string | undefined;
  readonly layer?: string | undefined;
}

export interface EdaClientDfmResult {
  readonly ok: boolean;
  readonly available: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly failedItems: number;
  readonly issues: readonly EdaClientDfmIssue[];
  readonly warnings: readonly string[];
  readonly message: string;
}

export interface EdaAutoRouteResult {
  readonly ok: boolean;
  readonly placementRepair?: Extract<EdaPcbTransactionOp, { op: "move_component" }> | undefined;
  /** null 表示客户端写入后尚未确认磁盘最终状态。 */
  readonly saved: boolean | null;
  readonly committed?: boolean | undefined;
  /** "saved"：走线已提交并保存，仅坐标逐条回读未能全部对应（以飞线判断是否连通）。 */
  readonly persistence?: "verified" | "saved" | "pending" | "partial" | undefined;
  readonly missingTracks?: number | undefined;
  /** 原生保存后、关闭客户端前的几何缺段数，独立于磁盘回读。 */
  readonly clientMissingTracks?: number | undefined;
  /** 替代铜线已核实，只有计划中的地平面待填充和复验。不能据此判定 DRC 通过。 */
  readonly pendingPlaneNet?: string | undefined;
  /** 客户端仍打开时，磁盘最后一次采样未匹配的线段数。 */
  readonly diskMissingBeforeClose?: number | undefined;
  readonly canResume?: boolean | undefined;
  readonly missingVias?: number | undefined;
  /** 客户端明确未能写入的走线与过孔数量（与仅回读未能对应的 missingTracks 不同）。 */
  readonly unconfirmed?: number | undefined;
  /** 增量写入后缺失走线与过孔均未减少：继续增量补线不会缩小缺口。 */
  readonly stalled?: boolean | undefined;
  /** 工具给出的下一步操作，调用方应直接照做。 */
  readonly nextStep?: string | undefined;
  readonly requestedStrategy?: "client" | "client_ultrafast" | undefined;
  readonly strategy?: "netclass_astar" | "client" | "client_ultrafast" | "auto" | undefined;
  readonly tracksAdded?: number | undefined;
  readonly viasAdded?: number | undefined;
  readonly fanoutApplied?: boolean | undefined;
  readonly ratlinesRemaining?: number | undefined;
  readonly routedNets?: readonly string[] | undefined;
  readonly unroutedNets?: readonly string[] | undefined;
  readonly warnings: readonly string[];
  readonly message: string;
}

export interface EdaScreenshotOptions {
  readonly outDir?: string | undefined;
  readonly doc?: "sch" | "pcb" | "both" | "pcb_2d" | "pcb_3d" | "all" | undefined;
  /** 可选：局部区域高清放大坐标（原理图为 10 mil，PCB 为 mil） */
  readonly region?: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  } | undefined;
  /** 可选：pcb_3d / all 模式下的 3D 渲染视角列表（默认 ["top", "iso"]） */
  readonly views3d?: readonly ("top" | "bottom" | "iso")[] | undefined;
}

export interface EdaScreenshotItem {
  readonly kind: "sch" | "pcb" | "pcb_2d" | "pcb_3d";
  readonly captureMethod?: "png" | "zip" | "viewport" | "region";
  readonly source?: "client" | "offline" | undefined;
  readonly title: string;
  readonly filePath: string;
  readonly anchorSummary: string;
}

export interface EdaScreenshotResult {
  readonly ok: boolean;
  readonly outDir: string;
  readonly images: readonly EdaScreenshotItem[];
}

export interface EdaManufactureExportOptions {
  readonly outDir?: string | undefined;
  readonly includeGerber?: boolean | undefined;
  readonly includeBom?: boolean | undefined;
  readonly includeCpl?: boolean | undefined;
  /** 是否同时导出嘉立创原生原理图 PDF（默认 false） */
  readonly includeSchPdf?: boolean | undefined;
  /** 是否同时导出嘉立创原生原理图 SVG（默认 false） */
  readonly includeSchSvg?: boolean | undefined;
  /** 是否同时导出嘉立创原生 PCB 矢量/装配图 PDF（默认 false） */
  readonly includePcbPdf?: boolean | undefined;
  /** 是否同时导出嘉立创原生 PCB 3D STEP 模型文件（默认 false） */
  readonly includeStep3d?: boolean | undefined;
  /** 是否同时导出嘉立创原生交互式 BOM (iBOM)（默认 false） */
  readonly includeIbom?: boolean | undefined;
  /** 是否同时导出 Specctra DSN 自动布线交换文件（默认 false） */
  readonly includeDsn?: boolean | undefined;
  /** 是否同时导出 ODB++ 制造数据包（默认 false） */
  readonly includeOdb?: boolean | undefined;
  /** 是否同时导出 IPC-D-356A 电气测试网表文件（默认 false） */
  readonly includeIpcD356A?: boolean | undefined;
}

export interface EdaManufactureExportResult {
  readonly ok: boolean;
  readonly missingArtifacts?: readonly string[] | undefined;
  readonly outDir: string;
  readonly exportedFiles: readonly string[];
  readonly nativeArtifacts?: Readonly<Record<string, { readonly path: string; readonly sha256: string }>> | undefined;
  readonly warnings: readonly string[];
}

export interface EdaSchComponentEditRequest {
  readonly action: "replace" | "update";
  readonly designator: string;
  readonly pageName?: string | undefined;
  /** action='replace' 时按立创 C 编号或精确器件名查找目标官方器件并原地替换（不丢坐标） */
  readonly lcsc?: string | undefined;
  readonly deviceName?: string | undefined;
  /** action='update' 时平移/旋转/镜像/改位号 */
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly rotation?: number | undefined;
  readonly mirror?: boolean | undefined;
  readonly newDesignator?: string | undefined;
}

export interface EdaSchComponentEditResult {
  readonly ok: boolean;
  readonly action: "replace" | "update";
  readonly designator: string;
  readonly primitiveId?: string | undefined;
  readonly targetDevice?: string | undefined;
  readonly message: string;
}

export interface EdaSchAutoLayoutRequest {
  readonly action: "auto_layout" | "auto_routing" | "both" | "list_groups" | "transform_group";
  readonly pageName?: string | undefined;
  /** action='transform_group' 时的功能分组 ID 及平移/旋转参数 */
  readonly groupId?: string | undefined;
  readonly dx?: number | undefined;
  readonly dy?: number | undefined;
  readonly rotation?: number | undefined;
  readonly save?: boolean | undefined;
}

export interface EdaSchAutoLayoutResult {
  readonly ok: boolean;
  readonly action: EdaSchAutoLayoutRequest["action"];
  readonly groups?: readonly Readonly<Record<string, unknown>>[] | undefined;
  readonly movedMembers?: number | undefined;
  readonly message: string;
}

export interface EdaPcbAutoLayoutRequest {
  readonly save?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface EdaPcbAutoLayoutResult {
  readonly ok: boolean;
  readonly saved: boolean;
  readonly jobId?: string | undefined;
  readonly message: string;
}

export type EdaPcbTransactionOp =
  | {
      readonly op: "move_component";
      readonly ref: string;
      readonly xMil?: number | undefined;
      readonly yMil?: number | undefined;
      readonly angle?: number | undefined;
      readonly layer?: "top" | "bottom" | undefined;
    }
  | {
      readonly op: "add_track";
      readonly net: string;
      readonly layerId: number;
      readonly startX: number;
      readonly startY: number;
      readonly endX: number;
      readonly endY: number;
      readonly widthMil: number;
    }
  | {
      readonly op: "add_polyline";
      readonly net: string;
      readonly layerId: number;
      readonly widthMil: number;
      readonly points: readonly { readonly x: number; readonly y: number }[];
    }
  | {
      readonly op: "add_via";
      readonly net: string;
      readonly xMil: number;
      readonly yMil: number;
      readonly holeMil: number;
      readonly diameterMil: number;
    }
  | {
      readonly op: "delete_track";
      readonly ids: readonly string[];
    }
  | {
      readonly op: "delete_via";
      readonly ids: readonly string[];
    }
  | {
      readonly op: "delete_net_routing";
      readonly nets: readonly string[];
    }
  | {
      readonly op: "route_net";
      readonly net: string;
      readonly widthMil: number;
      readonly minWidthMil?: number | undefined;
    }
  | {
      readonly op: "move_silkscreen";
      readonly ref: string;
      readonly xMil: number;
      readonly yMil: number;
      readonly angle?: number | undefined;
    }
  | {
      readonly op: "clear_routing";
    };

export interface EdaPcbTransactionRequest {
  /** 内部局部布局修复使用，提交前在写锁内比对原始板。 */
  readonly expectedBoard?: Eprj3PcbGeometry | undefined;
  readonly action: "execute" | "undo" | "redo";
  readonly name?: string | undefined;
  readonly operations?: readonly EdaPcbTransactionOp[] | undefined;
  /** 若任一步骤失败是否自动调用 rollbackCommandGroup 原子回滚（默认 true） */
  readonly rollbackOnError?: boolean | undefined;
  readonly save?: boolean | undefined;
  /** 仅离线试算碰撞与间距（不打开客户端、不写入画布） */
  readonly dryRun?: boolean | undefined;
}

export interface EdaPcbTransactionResult {
  readonly ok: boolean;
  readonly action: "execute" | "undo" | "redo";
  readonly dryRun?: boolean | undefined;
  readonly groupId?: string | undefined;
  readonly appliedCount: number;
  readonly rolledBack: boolean;
  readonly rollbackConfirmed?: boolean | undefined;
  readonly diskConfirmed?: boolean | undefined;
  readonly committed?: boolean | undefined;
  readonly saved?: boolean | undefined;
  readonly confirmedCount?: number | undefined;
  readonly drcNotices?: readonly string[] | undefined;
  readonly errors: readonly string[];
  readonly message: string;
}

export interface EdaPcbExchangeImportRequest {
  readonly format: "ses" | "route_json" | "layout_json";
  readonly filePath: string;
  readonly save?: boolean | undefined;
}

export interface EdaPcbExchangeImportResult {
  readonly ok: boolean;
  readonly format: "ses" | "route_json" | "layout_json";
  readonly filePath: string;
  readonly saved: boolean;
  readonly message: string;
}

export interface EdaSchMarkNcItem {
  readonly designator: string;
  readonly pins: readonly string[];
  readonly noConnected?: boolean | undefined;
  readonly pageName?: string | undefined;
}

export interface EdaSchMarkNcResult {
  readonly ok: boolean;
  readonly marked: number;
  readonly failed: readonly string[];
  readonly saved: boolean;
  readonly syncedToPcb?: boolean | undefined;
  readonly message: string;
}

export interface EdaPcbImportChangesResult {
  readonly ok: boolean;
  readonly imported: boolean;
  readonly saved: boolean;
  readonly componentCount?: number | undefined;
  readonly trackCount?: number | undefined;
  readonly viaCount?: number | undefined;
  readonly message: string;
}

export interface EdaManufactureService {
  fingerprintProject?(projectDir: string): Promise<string>;
  /** 在单次只读交付作用域内按需懒打开并复用同一无头会话，退出时必然关闭，消除多次冷启 */
  withReadOnlySessionScope?<T>(projectDir: string, fn: () => Promise<T>): Promise<T>;
  assertScriptAllowed?(projectPath?: string): void;
  exportClientNetlist(projectDir: string): Promise<EdaClientNetlistResult>;
  runClientSchDrc(projectDir: string): Promise<EdaClientDrcResult>;
  /** 运行官方客户端 PCB 详细 DRC（PCB_Drc.checkDetailed） */
  runClientPcbDrc?(projectDir: string): Promise<EdaClientDrcResult>;
  /** 运行官方嘉立创客户端 DFM 可制造性检查（PCB_Dfm.checkDfm） */
  runClientDfm?(
    projectDir: string,
    options?: { readonly rules?: readonly string[] | undefined }
  ): Promise<EdaClientDfmResult>;
  /** 查询或配置 PCB 物理叠层与铜箔层数（2/4/6/8+ 层，基于 PCB_Layer） */
  managePcbStackup?(
    projectDir: string,
    req: EdaPcbStackupRequest
  ): Promise<EdaPcbStackupResult>;
  managePcbRules(projectDir: string, req: EdaPcbRulesConfigRequest): Promise<EdaPcbRulesResult>;
  createAndRebuildPour(projectDir: string, req: EdaCopperPourRequest): Promise<EdaCopperPourResult>;
  /** 运行官方 PCB 批量扇出（PCB_Document.fanout + 作业状态等待） */
  runClientFanout?(
    projectDir: string,
    req?: EdaPcbFanoutRequest
  ): Promise<EdaPcbFanoutResult>;
  /** 查询客户端实时未连飞线与指定网络走线长度（PCB_Document.getRatlines + PCB_Net.getNetLength） */
  queryClientRatlines?(
    projectDir: string,
    options?: { readonly net?: string | undefined; readonly limit?: number | undefined; readonly planRepair?: boolean }
  ): Promise<EdaPcbRatlinesResult>;
  /** 原理图器件原地替换（SCH_SourcePrimitiveComponent.replace）或移动/旋转/镜像（update） */
  editSchComponent?(
    projectDir: string,
    req: EdaSchComponentEditRequest
  ): Promise<EdaSchComponentEditResult>;
  /** 原地给已有原理图引脚标注或取消 NC 无连接标记（SCH_PrimitivePin.modify），可选原地同步到 PCB */
  markSchNcPins?(
    projectDir: string,
    items: readonly EdaSchMarkNcItem[],
    options?: { readonly syncToPcb?: boolean | undefined }
  ): Promise<EdaSchMarkNcResult>;
  /** 原地将原理图增量变更同步到 PCB（PCB_Document.importChanges），保留已有走线、过孔与铺铜 */
  syncSchematicToPcb?(
    projectDir: string,
    options?: { readonly schematicName?: string | undefined }
  ): Promise<EdaPcbImportChangesResult>;
  /** 原理图官方自动布局/自动布线与功能分组整体变换（SCH_Document + SCH_SourceDocument） */
  runSchAutoLayout?(
    projectDir: string,
    req: EdaSchAutoLayoutRequest
  ): Promise<EdaSchAutoLayoutResult>;
  /** PCB 官方异步作业式自动布局（PCB_Document.startAutoLayout / autoLayout） */
  runPcbAutoLayout?(
    projectDir: string,
    req?: EdaPcbAutoLayoutRequest
  ): Promise<EdaPcbAutoLayoutResult>;
  /** 基于官方 PCB_Document 命令组事务（begin/commit/rollback/undo/redo）的原子级 PCB 批量编辑 */
  runPcbTransaction?(
    projectDir: string,
    req: EdaPcbTransactionRequest
  ): Promise<EdaPcbTransactionResult>;
  /** 导入外部专业布线/布局交换文件（Specctra SES / JRouter Route JSON / AutoLayout JSON） */
  importPcbExchangeFile?(
    projectDir: string,
    req: EdaPcbExchangeImportRequest
  ): Promise<EdaPcbExchangeImportResult>;
  runClientAutoRoute(
    projectDir: string,
    options?: {
      readonly save?: boolean | undefined;
      readonly strategy?: "netclass_astar" | "client" | "client_ultrafast" | "auto" | undefined;
      readonly clearExisting?: boolean | undefined;
      readonly fanoutFinePitch?: boolean | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly verifyOnly?: boolean | undefined;
      readonly resumePending?: boolean | undefined;
      readonly acknowledgePartial?: boolean | undefined;
      readonly forceClearPending?: boolean | undefined;
      readonly gndPlanePourPlanned?: boolean | undefined;
    }
  ): Promise<EdaAutoRouteResult>;
  captureScreenshots(projectDir: string, options: EdaScreenshotOptions): Promise<EdaScreenshotResult>;
  exportManufacturingPackage(
    projectDir: string,
    options: EdaManufactureExportOptions
  ): Promise<EdaManufactureExportResult>;
  /** 本次服务运行中该工程最后一次制造导出的结果。 */
  getLastManufacturingExport?(projectDir: string): Promise<EdaManufactureExportResult | undefined>;
}

export const EdaManufactureServiceKey = defineServiceKey<EdaManufactureService>("eda.manufacture");

// ── 多角色工作流、收敛守卫与透明交付报告契约 (eda.workflow) ───────────────────

export type EdaWorkflowRole = "schematic-engineer" | "pcb-layout-engineer" | "hardware-reviewer";

export interface EdaConvergenceStatus {
  readonly iteration: number;
  readonly maxIterations: number;
  readonly errorHistory: readonly number[];
  readonly shouldStop: boolean;
  readonly reason?: string | undefined;
}

export interface EdaDeliveryReport {
  readonly blockers?: readonly string[];
  readonly ok: boolean;
  readonly releaseStatus: "blocked" | "review-pending";
  readonly projectName: string;
  readonly projectDir: string;
  readonly summary: Eprj3ProjectSummary;
  readonly offlineVerify: EdaVerifyReport;
  readonly clientSchDrc?: EdaClientDrcResult | undefined;
  readonly ratlinesRemaining?: number | undefined;
  readonly clientPcbDrc?: EdaClientDrcResult | undefined;
  readonly clientDfm?: EdaClientDfmResult | undefined;
  readonly screenshots?: readonly EdaScreenshotItem[] | undefined;
  readonly lastManufacturingExport?: EdaManufactureExportResult | undefined;
  readonly pendingChecks?: readonly string[] | undefined;
  readonly verifiedLocally: readonly string[];
  readonly verifiedInClient: readonly string[];
  readonly mustVerifyInClient: readonly string[];
  readonly knownLimitations: readonly string[];
  readonly markdown: string;
}

export interface EdaWorkflowService {
  buildRolePrompt(role: EdaWorkflowRole, taskContext: string): string;
  evaluateConvergence(errorHistory: readonly number[], maxIterations?: number): EdaConvergenceStatus;
  generateDeliveryReport(
    projectDir: string,
    options?: {
      readonly designSpec?: unknown;
      readonly drcRules?: EdaDrcRules | undefined;
      readonly runClientChecks?: boolean | undefined;
      readonly requireManufacturingArtifacts?: boolean | undefined;
      readonly screenshotOutDir?: string | undefined;
      readonly includeScreenshots?: boolean | undefined;
    }
  ): Promise<EdaDeliveryReport>;
}

export const EdaWorkflowServiceKey = defineServiceKey<EdaWorkflowService>("eda.workflow");

// ── 嘉立创官方 easyeda-eprj3-skill 适配插件契约 (eda.jlc.skill) ────────────────

export interface EdaJlcSkillInfo {
  readonly name: string;
  readonly version: string;
  readonly upstreamRepo: string;
  readonly upstreamCommit?: string | undefined;
  readonly skillDir: string;
  readonly availableScripts: readonly string[];
  readonly availableRecipes: readonly string[];
  readonly availableDocs: readonly string[];
}

export interface EdaJlcSkillRecipeSummary {
  readonly name: string;
  readonly filePath: string;
  readonly description?: string | undefined;
}

export interface EdaJlcSkillRunRequest {
  readonly script: string;
  readonly args?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly readOnlyOnly?: boolean | undefined;
}

export interface EdaJlcSkillRunResult {
  readonly ok: boolean;
  readonly script: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly parsedJson?: unknown;
}

export interface EdaJlcSkillService {
  getInfo(): Promise<EdaJlcSkillInfo>;
  readGuide(docName?: string): Promise<{ readonly title: string; readonly content: string }>;
  listRecipes(): Promise<readonly EdaJlcSkillRecipeSummary[]>;
  getRecipe(name: string): Promise<Readonly<Record<string, unknown>>>;
  runScript(request: EdaJlcSkillRunRequest, signal?: AbortSignal): Promise<EdaJlcSkillRunResult>;
  dispose(): void;
}

export const EdaJlcSkillServiceKey = defineServiceKey<EdaJlcSkillService>("eda.jlc.skill");
