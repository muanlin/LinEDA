/**
 * LinEDA - 插件契约 (Plugin Contract)
 *
 * 对应 docs/PLUGIN_CONTRACT.md：
 * 定义插件元数据、类型化服务键 (ServiceKey)、上下文 (PluginContext) 与生命周期状态。
 */

import type { LinEdaEventMap, LinEdaEventName } from "./events.ts";

export const PLUGIN_API_VERSION = "1.0";

/**
 * 原生 LinEDA 插件定义标识符号，用于 `definePlugin()` 显式标记，
 * 避免模块加载器依赖脆弱的 `fn.length` 启发式规则区分原生工厂与 DSH 函数插件。
 */
export const LINEDA_PLUGIN_BRAND = Symbol.for("lineda.plugin.definition");

/**
 * 判断插件声明的 `apiVersion`（主.次）是否与当前宿主运行时兼容：
 * 主版本号必须完全一致，次版本号不得高于宿主版本。
 */
export function isApiVersionCompatible(
  declared: string,
  host: string = PLUGIN_API_VERSION
): boolean {
  const parse = (v: string): [number, number] | undefined => {
    const m = /^(\d+)\.(\d+)$/.exec(v.trim());
    if (!m) return undefined;
    return [Number(m[1]), Number(m[2])];
  };
  const d = parse(declared);
  const h = parse(host);
  if (!d || !h) {
    return false;
  }
  return d[0] === h[0] && d[1] <= h[1];
}

export type PluginLifecycleState =
  | "registered"
  | "dormant"
  | "activating"
  | "active"
  | "stopping"
  | "disposed"
  | "failed";

export type Disposer = () => void | Promise<void>;

/**
 * 类型化服务键：通过编译期幽灵字段 `__type` 绑定服务契约接口，
 * 运行期仅以全局唯一 `id`（推荐采用 `<domain>.<service>` 命名空间）进行单值查找。
 */
export interface ServiceKey<T> {
  readonly id: string;
  readonly __type?: T;
}

/**
 * 声明一个新的类型化服务键。第三方插件可扩展自定义 ServiceKey 供其他插件消费，
 * 建议为自定义服务键加上组织或插件前缀（例如 `acme.cache`）以避免与核心键冲突。
 */
export function defineServiceKey<T>(id: string): ServiceKey<T> {
  return { id };
}

export interface PluginLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/**
 * 运行时注入到每个插件 `activate()` 的受控上下文门面。
 * 所有服务访问受 `requires`/`optionalRequires` 声明约束，所有副作用注册均绑定到插件独立 `PluginScope`，
 * 确保卸载、休眠或停机时严格逆序 (LIFO) 回收，防止劣质插件泄漏资源或越权访问。
 */
export interface PluginContext {
  readonly pluginId: string;
  /** 插件卸载、休眠或宿主停机时立即触发取消，供异步任务与子进程感知退出。 */
  readonly signal: AbortSignal;
  readonly logger: PluginLogger;

  /** 获取已在 `requires` 或 `optionalRequires` 中声明的必需服务；作用域关闭后抛 `SCOPE_CLOSED`。 */
  get<T>(key: ServiceKey<T>): T;
  /** 检查已声明服务当前是否就绪；未声明或作用域已关闭时返回 `false`。 */
  has<T>(key: ServiceKey<T>): boolean;
  /** 安全读取可选依赖服务，未就绪时返回 `undefined`；作用域关闭后抛 `SCOPE_CLOSED`。 */
  getOptional<T>(key: ServiceKey<T>): T | undefined;
  /** 注册已在 `provides` 中声明的单值服务实现，随插件作用域自动注销。 */
  provide<T>(key: ServiceKey<T>, implementation: T): Disposer;
  /** 登记幂等清理函数，插件停用/回滚时按 LIFO 逆序执行。 */
  onDispose(disposer: Disposer): Disposer;
  /** 创建绑定到当前作用域的独立子效应，自动关联取消信号与异常回滚。 */
  effect(
    callback: (signal: AbortSignal) => Disposer | void | Promise<Disposer | void>
  ): Disposer;
  /**
   * 空间可组合性（Reactive Coeffects）：声明局部服务依赖子作用域。
   * 当所需服务全部就绪时激活回调；任一依赖卸载时立即回滚该子作用域副作用，待恢复后重新激活。
   */
  inject(
    keys: readonly ServiceKey<unknown>[],
    callback: (ctx: PluginContext) => Disposer | void | Promise<Disposer | void>
  ): Disposer;
  /**
   * 在当前插件作用域内挂载子插件；父插件卸载或休眠时自动级联卸载该子插件。
   */
  plugin<TConfig = unknown>(
    definition: PluginDefinition<TConfig>,
    config?: unknown
  ): Disposer;
  on<K extends LinEdaEventName>(
    event: K,
    listener: (payload: LinEdaEventMap[K]) => void | Promise<void>
  ): Disposer;
  on<TPayload = unknown>(
    event: string,
    listener: (payload: TPayload) => void | Promise<void>
  ): Disposer;
  emit<K extends LinEdaEventName>(event: K, payload: LinEdaEventMap[K]): Promise<void>;
  emit<TPayload = unknown>(event: string, payload: TPayload): Promise<void>;
  /** 读取热重载前保存的运行态快照（仅在 reload 重建周期内可用） */
  getRestoredState?<T = unknown>(): T | undefined;
  /** 注册热重载前导出运行态快照的回调（随 PluginScope 自动清理） */
  onSaveState?(saver: () => Promise<unknown> | unknown): Disposer;
}

export interface PluginDefinition<TConfig = unknown> {
  readonly [LINEDA_PLUGIN_BRAND]?: true | undefined;
  readonly id: string;
  readonly version: string;
  readonly apiVersion: string;
  readonly provides?: readonly ServiceKey<unknown>[] | undefined;
  readonly requires?: readonly ServiceKey<unknown>[] | undefined;
  readonly optionalRequires?: readonly ServiceKey<unknown>[] | undefined;

  validateConfig?(rawConfig: unknown): TConfig;
  activate(ctx: PluginContext, config: TConfig): Promise<void> | void;
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
  saveState?(): Promise<unknown> | unknown;
}

/**
 * LinEDA 原生插件声明辅助函数：提供完整类型推导并附带 `LINEDA_PLUGIN_BRAND` 显式标记。
 * 推荐所有第三方与内置插件优先使用本辅助函数（或返回其结果的工厂函数）。
 */
export function definePlugin<TConfig = unknown>(
  definition: Omit<PluginDefinition<TConfig>, typeof LINEDA_PLUGIN_BRAND>
): PluginDefinition<TConfig> {
  return {
    ...definition,
    [LINEDA_PLUGIN_BRAND]: true
  };
}

export function isTaggedPluginDefinition(value: unknown): value is PluginDefinition<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[LINEDA_PLUGIN_BRAND] === true &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { activate?: unknown }).activate === "function"
  );
}
