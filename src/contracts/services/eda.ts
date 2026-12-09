/**
 * LinEDA - EDA 领域业务服务契约 (eda)
 *
 * 严格保持契约层零向下依赖：仅定义 `.eprj3` 离线工程引擎、双尺度坐标、
 * 结构化设计规范（DesignSpec）、写盘前连通性预检与增量 Patch 的稳定接口。
 */

import { defineServiceKey } from "../plugin.ts";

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
  readonly recordId: string;
  readonly bbox: BoundingBox2D;
  readonly widthMil: PcbMil;
  readonly heightMil: PcbMil;
  readonly polygon: readonly PcbPoint[];
}

export interface Eprj3PcbGeometry {
  readonly pcbName: string;
  readonly relPath: string;
  readonly outline?: Eprj3PcbBoardOutline | undefined;
  readonly components: readonly Eprj3PcbComponentGeometry[];
  readonly tracks: readonly Eprj3PcbTrackGeometry[];
  readonly vias: readonly Eprj3PcbViaGeometry[];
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
  readonly ncPins?: readonly string[] | undefined;
  readonly customPins?: readonly DesignPinSpec[] | undefined;
  readonly customPads?: readonly DesignPadSpec[] | undefined;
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

export interface DesignBoardSpec {
  readonly widthMm: number;
  readonly heightMm: number;
  readonly layers?: 2 | 4 | undefined;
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
  readonly marginMil?: number | undefined;
  readonly clearanceMil?: number | undefined;
}

export interface DesignSpec {
  readonly projectName: string;
  readonly schematicTitle?: string | undefined;
  readonly pcbTitle?: string | undefined;
  readonly sheets?: readonly string[] | undefined;
  readonly board: DesignBoardSpec;
  readonly components: readonly DesignComponentSpec[];
  readonly nets: Readonly<Record<string, readonly string[]>>;
  readonly sch: {
    readonly place: readonly DesignSchPlaceSpec[];
    readonly wires: readonly DesignSchWireSpec[];
    readonly flags?: readonly DesignSchFlagSpec[] | undefined;
    /** 为 true 时根据 nets 与引脚坐标自动生成无断路、无异网短路的原理图连线与电源/地/网络端口符号 */
    readonly autoWire?: boolean | undefined;
  };
  readonly pcb?: {
    readonly place: readonly DesignPcbPlaceSpec[];
    readonly tracks?: readonly DesignPcbTrackSpec[] | undefined;
    readonly vias?: readonly DesignPcbViaSpec[] | undefined;
    /** 为 true 或提供边距/间距配置时，自动为未放置或全部器件生成无重叠、不越框的紧凑布局坐标 */
    readonly autoPlace?: boolean | DesignPcbAutoPlaceOptions | undefined;
  } | undefined;
  readonly intent?: readonly DesignIntentRule[] | undefined;
}

// ── 写盘前连通性预检、构建与记录级增量 Patch ────────────────────────────

export interface ConnectivityIssue {
  readonly code: "PRE001" | "PRE002" | "PRE003" | "PRE004" | "PRE005" | "PRE006" | "PRE007" | "PRE008";
  readonly severity: "error" | "warning";
  readonly sheet?: string | undefined;
  readonly net?: string | undefined;
  readonly ref?: string | undefined;
  readonly pin?: string | undefined;
  readonly coord?: { readonly x: number; readonly y: number; readonly unit: "sheet_10mil" | "pcb_mil" } | undefined;
  readonly message: string;
  readonly fixHint: string;
}

export interface Eprj3PlanReport {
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
  readonly projectDir: string;
  readonly planOnly?: boolean | undefined;
  readonly overwrite?: boolean | undefined;
  readonly allowConnectivityWarnings?: boolean | undefined;
  /** 构建模式：auto（默认，客户端就绪且含系统库器件时走官方客户端实例化）、client（强制客户端官方实例化）、offline（纯离线矢量构建） */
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
  inspectProject(projectDir: string): Promise<Eprj3ProjectSummary>;
  queryGeometry(projectDir: string): Promise<Eprj3GeometryReport>;
  planDesign(rawSpec: unknown): Eprj3PlanReport;
  buildDesign(rawSpec: unknown, options: Eprj3BuildOptions): Promise<Eprj3BuildResult>;
  patchProject(
    projectDir: string,
    operations: readonly Eprj3PatchOperation[]
  ): Promise<Eprj3PatchResult>;
  /** 获取该工程最近一次成功构建缓存的 DesignSpec，避免下游校验工具重复传递大段 JSON */
  getCachedDesignSpec?(projectDir: string): DesignSpec | undefined;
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
}

export interface JlcCliService {
  doctor(options?: { readonly bootIfDisconnected?: boolean | undefined }): Promise<JlcCliDoctorReport>;
  openHeadlessSession(projectDir?: string): Promise<JlcCliSessionInfo>;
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
}

export const JlcCliServiceKey = defineServiceKey<JlcCliService>("eda.cli");

// ── 官方系统器件库与几何解析契约 (eda.library) ───────────────────────────────

export interface EdaLibrarySearchOptions {
  readonly query?: string | undefined;
  readonly lcsc?: string | undefined;
  readonly preferredFootprint?: string | undefined;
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
  readonly manufacturer?: string | undefined;
  readonly manufacturerPart?: string | undefined;
  readonly description?: string | undefined;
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
}

export interface EdaClientDrcResult {
  readonly ok: boolean;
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

export interface EdaPcbRulesConfigRequest {
  readonly action: "get" | "configure";
  readonly trackRules?: readonly EdaPcbTrackRuleSpec[] | undefined;
  readonly copperZoneRules?: readonly EdaPcbCopperZoneRuleSpec[] | undefined;
  readonly clearanceMil?: number | undefined;
  readonly copperClearanceMil?: number | undefined;
  readonly boardEdgeClearanceMil?: number | undefined;
  readonly viaRule?: EdaPcbViaRuleSpec | undefined;
}

export interface EdaPcbRulesResult {
  readonly ok: boolean;
  readonly action: "get" | "configure";
  readonly ruleConfigName?: string | undefined;
  readonly appliedTrackRules?: readonly string[] | undefined;
  readonly appliedCopperRules?: readonly string[] | undefined;
  readonly summary: Readonly<Record<string, unknown>>;
  readonly message: string;
}

export interface EdaAutoRouteResult {
  readonly ok: boolean;
  readonly saved: boolean;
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
  readonly outDir: string;
  readonly doc?: "sch" | "pcb" | "both" | undefined;
}

export interface EdaScreenshotItem {
  readonly kind: "sch" | "pcb";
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
  readonly outDir: string;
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
}

export interface EdaManufactureExportResult {
  readonly ok: boolean;
  readonly outDir: string;
  readonly exportedFiles: readonly string[];
  readonly warnings: readonly string[];
}

export interface EdaManufactureService {
  exportClientNetlist(projectDir: string): Promise<EdaClientNetlistResult>;
  runClientSchDrc(projectDir: string): Promise<EdaClientDrcResult>;
  managePcbRules(projectDir: string, req: EdaPcbRulesConfigRequest): Promise<EdaPcbRulesResult>;
  createAndRebuildPour(projectDir: string, req: EdaCopperPourRequest): Promise<EdaCopperPourResult>;
  runClientAutoRoute(
    projectDir: string,
    options?: {
      readonly save?: boolean | undefined;
      readonly strategy?: "netclass_astar" | "client" | "client_ultrafast" | "auto" | undefined;
      readonly clearExisting?: boolean | undefined;
      readonly fanoutFinePitch?: boolean | undefined;
    }
  ): Promise<EdaAutoRouteResult>;
  captureScreenshots(projectDir: string, options: EdaScreenshotOptions): Promise<EdaScreenshotResult>;
  exportManufacturingPackage(
    projectDir: string,
    options: EdaManufactureExportOptions
  ): Promise<EdaManufactureExportResult>;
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
  readonly ok: boolean;
  readonly projectName: string;
  readonly projectDir: string;
  readonly summary: Eprj3ProjectSummary;
  readonly offlineVerify: EdaVerifyReport;
  readonly clientSchDrc?: EdaClientDrcResult | undefined;
  readonly screenshots?: readonly EdaScreenshotItem[] | undefined;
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
      readonly screenshotOutDir?: string | undefined;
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
