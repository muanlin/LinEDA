/**
 * LinEDA - 插件微内核运行时 (PluginRuntime)
 *
 * 核心能力：
 * 1. 时间可组合性 (Temporal Composability)：基于 PluginScope、ctx.effect、ctx.onDispose 与逆操作链精确回滚副作用
 * 2. 空间可组合性 (Spatial Composability)：基于 requires 级联休眠/波次激活与 ctx.inject 局部响应式协效应作用域
 * 3. 子树组合与事务性热重载：支持 ctx.plugin 作用域绑定子插件，以及 reload() 失败自动回滚旧版本
 * 4. 故障隔离与防御边界：生命周期超时保护、opQueue 重入死锁拦截、runtime:* 事件命名空间隔离、作用域关闭守卫
 * 5. 静态全有或全无启动 (startAll) 与动态挂载/卸载 (mount / mountAll / unmount) 双模式兼容
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { LinEdaError } from "../contracts/errors.ts";
import {
  type Disposer,
  type PluginContext,
  type PluginDefinition,
  type PluginLifecycleState,
  type PluginLogger,
  type ServiceKey
} from "../contracts/plugin.ts";
import {
  collectRequiredDependentIds,
  resolveActivationOrder,
  sortPluginsTopological,
  type PluginRegistration
} from "./dependency-graph.ts";
import { PluginScope } from "./scope.ts";
import { RuntimeEventBus } from "./event-bus.ts";
import { RuntimeServiceRegistry } from "./service-registry.ts";

export interface PluginRuntimeOptions {
  loggerFactory?: ((pluginId: string) => PluginLogger) | undefined;
  /** 单个插件 activate() 超时上限（ms，默认 30000；传 0 表示不限制） */
  activateTimeoutMs?: number | undefined;
  /** 单个插件 start() 超时上限（ms，默认 30000；传 0 表示不限制） */
  startTimeoutMs?: number | undefined;
  /** 单个插件 stop() / saveState() 超时上限（ms，默认 10000；传 0 表示不限制） */
  stopTimeoutMs?: number | undefined;
  /** 单个插件 scope.dispose() 超时上限（ms，默认 10000；传 0 表示不限制） */
  disposeTimeoutMs?: number | undefined;
  /** 单个事件监听器超时上限（ms，默认 30000；传 0 表示不限制） */
  listenerTimeoutMs?: number | undefined;
}

const DEFAULT_ACTIVATE_TIMEOUT_MS = 30_000;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 10_000;
const DEFAULT_DISPOSE_TIMEOUT_MS = 10_000;
const DEFAULT_LISTENER_TIMEOUT_MS = 30_000;

async function withLifecycleTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void
): Promise<T> {
  if (timeoutMs <= 0) {
    return task;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new LinEdaError("TIMEOUT", `${label} 超时 (${timeoutMs}ms)`));
        }, timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

interface ManagedPlugin {
  plugin: PluginDefinition;
  validatedConfig: unknown;
  scope: PluginScope | undefined;
  controller: AbortController | undefined;
  state: PluginLifecycleState;
  error?: string | undefined;
  activationSeq: number;
  started: boolean;
  pendingTasks: Promise<void>[];
  stateSaver?: (() => Promise<unknown> | unknown) | undefined;
  restoredState?: unknown;
}

export interface StartAllOptions {
  /** 仅完成静态校验与 activate()，暂不执行 start()（留待追加动态插件后再调用 startDeferred()） */
  skipStart?: boolean | undefined;
  /** 可选钩子：单个插件激活前回调（供组合根采集工具增量等元数据） */
  onBeforePluginActivate?: ((pluginId: string) => void) | undefined;
  /** 可选钩子：单个插件激活成功后回调 */
  onAfterPluginActivate?: ((pluginId: string) => void) | undefined;
}

export interface ShutdownResult {
  errors: Error[];
}

export interface MountOptions {
  /**
   * 为 true 时若缺失必需服务则直接抛错；
   * 默认 false：缺失必需服务时进入 dormant 休眠态，待依赖就绪后自动激活。
   */
  strict?: boolean | undefined;
  /** 热重载传入的上次实例状态快照 */
  restoredState?: unknown;
}

export interface MountFailure {
  id: string;
  error: string;
}

export interface MountResult {
  id: string;
  state: PluginLifecycleState;
  activated: string[];
  dormant: string[];
  failed: MountFailure[];
}

export interface MountAllResult {
  activated: string[];
  dormant: string[];
  failed: MountFailure[];
}

export interface UnmountResult {
  id: string;
  unmounted: string[];
  dormant: string[];
  errors: Error[];
}

export interface PluginRuntimeInfo {
  id: string;
  version: string;
  apiVersion: string;
  state: PluginLifecycleState;
  provides: string[];
  requires: string[];
  optionalRequires: string[];
  missingRequires: string[];
  error?: string | undefined;
}

function isPluginDefinition(value: unknown): value is PluginDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { activate?: unknown }).activate === "function"
  );
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

export class PluginRuntime {
  private readonly services = new RuntimeServiceRegistry();
  private readonly eventBus: RuntimeEventBus;
  private readonly managed = new Map<string, ManagedPlugin>();
  private startedAll = false;
  private shuttingDown = false;
  private shutdownPromise: Promise<ShutdownResult> | undefined;
  private seqCounter = 0;
  private opQueue: Promise<void> = Promise.resolve();
  private readonly opLockStorage = new AsyncLocalStorage<{ active: boolean }>();
  private readonly loggerFactory: (pluginId: string) => PluginLogger;
  private readonly activateTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly disposeTimeoutMs: number;

  constructor(
    loggerFactoryOrOptions?: ((pluginId: string) => PluginLogger) | PluginRuntimeOptions
  ) {
    const opts: PluginRuntimeOptions =
      typeof loggerFactoryOrOptions === "function"
        ? { loggerFactory: loggerFactoryOrOptions }
        : (loggerFactoryOrOptions ?? {});

    this.loggerFactory =
      opts.loggerFactory ??
      ((pluginId: string): PluginLogger => ({
        info: (msg) => console.log(`[${pluginId}] ${msg}`),
        warn: (msg) => console.warn(`[${pluginId}] ${msg}`),
        error: (msg) => console.error(`[${pluginId}] ${msg}`)
      }));

    this.activateTimeoutMs = opts.activateTimeoutMs ?? DEFAULT_ACTIVATE_TIMEOUT_MS;
    this.startTimeoutMs = opts.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.disposeTimeoutMs = opts.disposeTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS;

    const listenerTimeoutMs = opts.listenerTimeoutMs ?? DEFAULT_LISTENER_TIMEOUT_MS;
    this.eventBus = new RuntimeEventBus({
      listenerTimeoutMs,
      onListenerError: (event, err, ownerId) => {
        this.loggerFactory(ownerId ?? "runtime").error(
          `事件 '${event}' 监听器执行失败: ${err.message}`
        );
      }
    });
  }

  getState(pluginId: string): PluginLifecycleState | undefined {
    return this.managed.get(pluginId)?.state;
  }

  getPluginError(pluginId: string): string | undefined {
    return this.managed.get(pluginId)?.error;
  }

  listPlugins(): PluginRuntimeInfo[] {
    return Array.from(this.managed.values()).map((entry) => {
      const requires = (entry.plugin.requires ?? []).map((k) => k.id);
      const missingRequires = requires.filter((id) => !this.services.has(id));
      return {
        id: entry.plugin.id,
        version: entry.plugin.version,
        apiVersion: entry.plugin.apiVersion,
        state: entry.state,
        provides: (entry.plugin.provides ?? []).map((k) => k.id),
        requires,
        optionalRequires: (entry.plugin.optionalRequires ?? []).map((k) => k.id),
        missingRequires,
        error: entry.error
      };
    });
  }

  listServices(): Array<{ id: string; ownerId: string }> {
    return this.services.list().map((r) => ({ id: r.serviceId, ownerId: r.ownerId }));
  }

  getService<T>(key: ServiceKey<T>): T {
    return this.services.get(key);
  }

  hasService(key: ServiceKey<unknown>): boolean {
    return this.services.has(key.id);
  }

  listenerCount(event: string): number {
    return this.eventBus.listenerCount(event);
  }

  private enqueueOperation<T>(task: () => Promise<T>, opName = "operation"): Promise<T> {
    // 禁止在持有 opQueue 串行锁的生命周期回调内同步重入外部变更 API，避免永久死锁；
    // 使用可变活跃标记而非永久 boolean，防止 start() 派生的后台事件循环/输入循环在 start 返回后误触重入保护
    if (this.opLockStorage.getStore()?.active === true) {
      return Promise.reject(
        new LinEdaError(
          "RUNTIME_REENTRANCY",
          `禁止在插件生命周期回调内同步重入调用 PluginRuntime.${opName}()；请改用异步调度（如 queueMicrotask/setImmediate）或 ctx.plugin()`
        )
      );
    }
    const exec = (): Promise<T> => {
      const token = { active: true };
      return this.opLockStorage.run(token, async () => {
        try {
          return await task();
        } finally {
          token.active = false;
        }
      });
    };
    const run = this.opQueue.then(exec, exec);
    this.opQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * 校验、拓扑排序、激活并启动全部插件（严格全有或全无启动）；任一环节失败时逆序回滚已取得资源。
   */
  startAll(
    registrations: readonly PluginRegistration[],
    options: StartAllOptions = {}
  ): Promise<void> {
    return this.enqueueOperation(async () => {
      if (this.startedAll || this.managed.size > 0) {
        throw new Error("PluginRuntime 不支持重复调用 startAll()");
      }
      if (this.shuttingDown) {
        throw new Error("PluginRuntime 已停机，无法启动插件");
      }

      // 1. 静态检查：ID、API 版本、服务唯一性、依赖图与拓扑排序
      const ordered = resolveActivationOrder(registrations);

      // 2. 启动前校验所有插件配置（尚未执行任何插件代码）
      const validatedConfigs = new Map<string, unknown>();
      for (const reg of ordered) {
        try {
          const cfg = reg.plugin.validateConfig
            ? reg.plugin.validateConfig(reg.config)
            : reg.config;
          validatedConfigs.set(reg.plugin.id, cfg);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new LinEdaError(
            "VALIDATION_ERROR",
            `插件 '${reg.plugin.id}' 配置校验失败: ${msg}`,
            { cause: err }
          );
        }
      }

      // 3. 按拓扑序依次激活
      const activated: ManagedPlugin[] = [];
      for (const reg of ordered) {
        const { plugin } = reg;
        const entry: ManagedPlugin = {
          plugin,
          validatedConfig: validatedConfigs.get(plugin.id),
          scope: undefined,
          controller: undefined,
          state: "registered",
          activationSeq: 0,
          started: false,
          pendingTasks: []
        };
        this.managed.set(plugin.id, entry);
        activated.push(entry);

        try {
          options.onBeforePluginActivate?.(plugin.id);
          await this.activateEntry(entry);
          options.onAfterPluginActivate?.(plugin.id);
          await this.emitLifecycle("runtime:plugin:activated", { pluginId: plugin.id });
          for (const key of plugin.provides ?? []) {
            await this.emitLifecycle("runtime:service:ready", {
              serviceId: key.id,
              ownerId: plugin.id
            });
          }
        } catch (err: unknown) {
          entry.state = "failed";
          const originalMsg = err instanceof Error ? err.message : String(err);
          entry.error = originalMsg;
          const rollback = await this.disposeEntriesReverse(activated);
          if (rollback.errors.length > 0) {
            const rbMsg = rollback.errors.map((e) => e.message).join("; ");
            throw new Error(
              `插件 '${plugin.id}' 激活失败: ${originalMsg}（回滚时另有错误: ${rbMsg}）`,
              { cause: err }
            );
          }
          throw new Error(`插件 '${plugin.id}' 激活失败: ${originalMsg}`, { cause: err });
        }
      }

      this.startedAll = true;

      if (options.skipStart) {
        return;
      }

      // 4. 全部激活后进入启动工作阶段
      for (const entry of activated) {
        if (!entry.plugin.start || entry.started) {
          continue;
        }
        try {
          entry.started = true;
          await withLifecycleTimeout(
            Promise.resolve(entry.plugin.start()),
            this.startTimeoutMs,
            `插件 '${entry.plugin.id}' start()`,
            () => entry.controller?.abort()
          );
        } catch (err: unknown) {
          entry.started = false;
          const originalMsg = err instanceof Error ? err.message : String(err);
          entry.state = "failed";
          entry.error = originalMsg;
          this.shuttingDown = true;
          const rollback = await this.runShutdown();
          if (rollback.errors.length > 0) {
            const rbMsg = rollback.errors.map((e) => e.message).join("; ");
            throw new Error(
              `插件 '${entry.plugin.id}' 启动失败: ${originalMsg}（回滚时另有错误: ${rbMsg}）`,
              { cause: err }
            );
          }
          throw new Error(`插件 '${entry.plugin.id}' 启动失败: ${originalMsg}`, { cause: err });
        }
      }
    }, "startAll");
  }

  /**
   * 对已处于 active 且尚未执行过 start() 的插件按拓扑激活顺序执行 start()（配合 startAll(..., { skipStart: true })）。
   */
  startDeferred(): Promise<void> {
    return this.enqueueOperation(async () => {
      if (this.shuttingDown) {
        return;
      }
      const pending = Array.from(this.managed.values())
        .filter((e) => e.state === "active" && !e.started && e.plugin.start)
        .sort((a, b) => a.activationSeq - b.activationSeq);

      for (const entry of pending) {
        if (entry.state !== "active" || entry.started || !entry.plugin.start) {
          continue;
        }
        try {
          entry.started = true;
          await withLifecycleTimeout(
            Promise.resolve(entry.plugin.start()),
            this.startTimeoutMs,
            `插件 '${entry.plugin.id}' start()`,
            () => entry.controller?.abort()
          );
        } catch (err: unknown) {
          entry.started = false;
          const originalMsg = err instanceof Error ? err.message : String(err);
          await this.suspendDependentsAndDispose(entry.plugin.id, "failed", originalMsg);
          throw new Error(`插件 '${entry.plugin.id}' 启动失败: ${originalMsg}`, { cause: err });
        }
      }
    }, "startDeferred");
  }

  /**
   * 动态挂载单个插件：
   * - 依赖已就绪时立即激活并级联唤醒等待该服务的休眠插件；
   * - 依赖暂缺且非 strict 模式时进入 dormant 休眠态，待服务就绪后自动激活。
   */
  mount<TConfig = unknown>(
    registration: PluginRegistration<TConfig>,
    options?: MountOptions
  ): Promise<MountResult>;
  mount<TConfig = unknown>(
    plugin: PluginDefinition<TConfig>,
    config?: unknown,
    options?: MountOptions
  ): Promise<MountResult>;
  mount(
    pluginOrReg: PluginDefinition | PluginRegistration,
    configOrOptions?: unknown,
    maybeOptions?: MountOptions
  ): Promise<MountResult> {
    const reg: PluginRegistration = isPluginDefinition(pluginOrReg)
      ? { plugin: pluginOrReg, config: configOrOptions }
      : pluginOrReg;
    const options: MountOptions = isPluginDefinition(pluginOrReg)
      ? (maybeOptions ?? {})
      : ((configOrOptions as MountOptions | undefined) ?? {});

    return this.enqueueOperation(() => this.runMount(reg, options), "mount");
  }

  /**
   * 时空可组合批量挂载：允许缺失外部依赖的插件先以 dormant 状态注册，
   * 并在同批或后续服务就绪时自动按拓扑顺序激活。
   */
  mountAll(registrations: readonly PluginRegistration[]): Promise<MountAllResult> {
    return this.enqueueOperation(async () => {
      if (this.shuttingDown) {
        throw new Error("PluginRuntime 已停机，无法挂载插件");
      }

      const existingRegs = this.collectLiveRegistrations();
      for (const reg of registrations) {
        const existing = this.managed.get(reg.plugin.id);
        if (existing && existing.state !== "disposed") {
          throw new Error(
            `插件 '${reg.plugin.id}' 已存在（当前状态: ${existing.state}），请先卸载或使用 reload()`
          );
        }
      }
      resolveActivationOrder([...existingRegs, ...registrations], { allowMissingRequires: true });

      const validated = new Map<string, unknown>();
      for (const reg of registrations) {
        const cfg = reg.plugin.validateConfig
          ? reg.plugin.validateConfig(reg.config)
          : reg.config;
        validated.set(reg.plugin.id, cfg);
      }

      for (const reg of registrations) {
        this.managed.set(reg.plugin.id, {
          plugin: reg.plugin,
          validatedConfig: validated.get(reg.plugin.id),
          scope: undefined,
          controller: undefined,
          state: "dormant",
          activationSeq: 0,
          started: false,
          pendingTasks: []
        });
      }

      const wave = await this.activateReadyDormantWaves(new Set());
      const dormant = Array.from(this.managed.values())
        .filter((e) => e.state === "dormant")
        .map((e) => e.plugin.id);

      for (const id of dormant) {
        if (registrations.some((r) => r.plugin.id === id)) {
          await this.emitLifecycle("runtime:plugin:dormant", {
            pluginId: id,
            missingRequires: this.getMissingRequires(this.managed.get(id)!.plugin)
          });
        }
      }

      return {
        activated: wave.activated,
        dormant,
        failed: wave.failed
      };
    });
  }

  /**
   * 运行时动态卸载插件：
   * 先将直接/间接强依赖它的活跃插件级联休眠（逆拓扑序 stop + Scope 回收），
   * 再停止并释放目标插件自身全部资源与提供服务。
   */
  unmount(pluginId: string): Promise<UnmountResult> {
    return this.enqueueOperation(() => this.runUnmount(pluginId), "unmount");
  }

  /**
   * 事务性原子热重载 (Transactional HMR)：
   * 1. 先静态校验新定义、配置、依赖环路与服务冲突；
   * 2. 卸载旧实例（级联休眠消费者）；
   * 3. 挂载新实例并自动唤醒消费者；若新实例激活/启动失败，自动事务回滚至旧实例与原消费者。
   */
  reload<TConfig = unknown>(
    registration: PluginRegistration<TConfig>,
    options?: MountOptions
  ): Promise<MountResult>;
  reload<TConfig = unknown>(
    plugin: PluginDefinition<TConfig>,
    config?: unknown,
    options?: MountOptions
  ): Promise<MountResult>;
  reload(
    pluginOrReg: PluginDefinition | PluginRegistration,
    configOrOptions?: unknown,
    maybeOptions?: MountOptions
  ): Promise<MountResult> {
    const reg: PluginRegistration = isPluginDefinition(pluginOrReg)
      ? { plugin: pluginOrReg, config: configOrOptions }
      : pluginOrReg;
    const options: MountOptions = isPluginDefinition(pluginOrReg)
      ? (maybeOptions ?? {})
      : ((configOrOptions as MountOptions | undefined) ?? {});

    return this.enqueueOperation(async () => {
      if (this.shuttingDown) {
        throw new Error("PluginRuntime 已停机，无法重载插件");
      }

      // 先静态校验新定义与新配置（仅执行一次，避免 reload 中重复调用 validateConfig）
      const existingExcludingTarget = this.collectLiveRegistrations(reg.plugin.id);
      resolveActivationOrder([...existingExcludingTarget, reg], { allowMissingRequires: true });
      const prevalidatedConfig = reg.plugin.validateConfig
        ? reg.plugin.validateConfig(reg.config)
        : reg.config;

      const prev = this.managed.get(reg.plugin.id);
      const prevSnapshot =
        prev && (prev.state === "active" || prev.state === "dormant")
          ? { plugin: prev.plugin, config: prev.validatedConfig }
          : undefined;
      const savedState =
        prev && prev.state === "active" ? await this.capturePluginState(reg.plugin.id) : undefined;

      if (prev && prev.state !== "disposed") {
        const unmountRes = await this.runUnmount(reg.plugin.id);
        if (unmountRes.errors.length > 0) {
          const errText = unmountRes.errors.map((e) => e.message).join("; ");
          throw new Error(`热重载 '${reg.plugin.id}' 卸载旧实例时出错: ${errText}`);
        }
      }

      try {
        return await this.runMount(
          reg,
          { ...options, restoredState: savedState },
          { hasPrevalidated: true, value: prevalidatedConfig }
        );
      } catch (mountErr: unknown) {
        const origMsg = mountErr instanceof Error ? mountErr.message : String(mountErr);
        if (prevSnapshot) {
          if (this.managed.get(reg.plugin.id)?.state === "failed") {
            await this.runUnmount(reg.plugin.id);
          }
          try {
            await this.runMount(
              { plugin: prevSnapshot.plugin, config: prevSnapshot.config },
              { restoredState: savedState },
              { hasPrevalidated: true, value: prevSnapshot.config }
            );
          } catch (rollbackErr: unknown) {
            const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
            throw new Error(
              `热重载 '${reg.plugin.id}' 失败: ${origMsg}（事务回滚旧实例也失败: ${rbMsg}）`,
              { cause: mountErr }
            );
          }
          throw new Error(`热重载 '${reg.plugin.id}' 失败（已回滚至旧版本）: ${origMsg}`, {
            cause: mountErr
          });
        }
        throw mountErr;
      }
    }, "reload");
  }

  /**
   * 有序停机：标记 stopping -> 触发取消信号 -> 逆拓扑序 stop() -> 逆拓扑序释放 Scope。
   */
  shutdown(): Promise<ShutdownResult> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shutdownPromise = this.enqueueOperation(async () => {
      this.shuttingDown = true;
      return this.runShutdown();
    }, "shutdown");
    return this.shutdownPromise;
  }

  private collectLiveRegistrations(excludePluginId?: string): PluginRegistration[] {
    const regs: PluginRegistration[] = [];
    for (const entry of this.managed.values()) {
      if (entry.plugin.id === excludePluginId) {
        continue;
      }
      if (entry.state === "disposed" || entry.state === "failed") {
        continue;
      }
      regs.push({ plugin: entry.plugin, config: entry.validatedConfig });
    }
    return regs;
  }

  private getMissingRequires(plugin: PluginDefinition): string[] {
    return (plugin.requires ?? [])
      .map((k) => k.id)
      .filter((id) => !this.services.has(id));
  }

  private async capturePluginState(pluginId: string): Promise<unknown> {
    const entry = this.managed.get(pluginId);
    if (!entry) {
      return undefined;
    }
    const saver = entry.stateSaver ?? entry.plugin.saveState;
    if (!saver) {
      return undefined;
    }
    try {
      return await withLifecycleTimeout(
        Promise.resolve(saver()),
        this.stopTimeoutMs,
        `插件 '${pluginId}' saveState()`
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.loggerFactory(pluginId).warn(`热重载保存状态快照失败，将跳过状态迁移: ${msg}`);
      return undefined;
    }
  }

  private async runMount(
    reg: PluginRegistration,
    options: MountOptions,
    prevalidated?: { hasPrevalidated: true; value: unknown }
  ): Promise<MountResult> {
    if (this.shuttingDown) {
      throw new Error("PluginRuntime 已停机，无法挂载插件");
    }

    const { plugin } = reg;
    const existing = this.managed.get(plugin.id);
    if (existing && existing.state !== "disposed") {
      throw new Error(
        `插件 '${plugin.id}' 已存在（当前状态: ${existing.state}），请先卸载或使用 reload()`
      );
    }

    const liveRegs = this.collectLiveRegistrations();
    resolveActivationOrder([...liveRegs, reg], { allowMissingRequires: true });

    const validatedConfig = prevalidated?.hasPrevalidated
      ? prevalidated.value
      : plugin.validateConfig
        ? plugin.validateConfig(reg.config)
        : reg.config;
    const missing = this.getMissingRequires(plugin);

    const entry: ManagedPlugin = {
      plugin,
      validatedConfig,
      scope: undefined,
      controller: undefined,
      state: "dormant",
      activationSeq: 0,
      started: false,
      pendingTasks: [],
      restoredState: options.restoredState
    };

    if (missing.length > 0) {
      if (options.strict) {
        throw new Error(
          `缺少必需服务: 插件 '${plugin.id}' 依赖 '${missing.join(", ")}'，但当前未注册`
        );
      }
      this.managed.set(plugin.id, entry);
      await this.emitLifecycle("runtime:plugin:dormant", {
        pluginId: plugin.id,
        missingRequires: missing
      });
      return {
        id: plugin.id,
        state: "dormant",
        activated: [],
        dormant: this.listDormantIds(),
        failed: []
      };
    }

    this.managed.set(plugin.id, entry);

    const wave = await this.activateReadyDormantWaves(new Set([plugin.id]));
    const current = this.managed.get(plugin.id)!;
    if (current.state === "failed") {
      throw new Error(current.error ?? `插件 '${plugin.id}' 激活失败`);
    }

    return {
      id: plugin.id,
      state: current.state,
      activated: wave.activated,
      dormant: this.listDormantIds(),
      failed: wave.failed
    };
  }

  private listDormantIds(): string[] {
    return Array.from(this.managed.values())
      .filter((e) => e.state === "dormant")
      .map((e) => e.plugin.id);
  }

  private async activateReadyDormantWaves(
    strictTargetIds: ReadonlySet<string>
  ): Promise<{ activated: string[]; failed: MountFailure[] }> {
    const activatedEntries: ManagedPlugin[] = [];
    const failed: MountFailure[] = [];
    const attemptedInCall = new Set<string>();

    // 按波次激活：前一波注册的服务在下一波立即可见
    while (true) {
      const readyEntries = Array.from(this.managed.values()).filter(
        (entry) =>
          entry.state === "dormant" &&
          !attemptedInCall.has(entry.plugin.id) &&
          this.getMissingRequires(entry.plugin).length === 0
      );
      if (readyEntries.length === 0) {
        break;
      }

      const ordered = sortPluginsTopological(readyEntries.map((e) => e.plugin));
      for (const plugin of ordered) {
        attemptedInCall.add(plugin.id);
        const entry = this.managed.get(plugin.id)!;
        if (this.getMissingRequires(plugin).length > 0) {
          continue;
        }

        try {
          await this.activateEntry(entry);
          activatedEntries.push(entry);
          await this.emitLifecycle("runtime:plugin:activated", { pluginId: plugin.id });
          for (const key of plugin.provides ?? []) {
            await this.emitLifecycle("runtime:service:ready", {
              serviceId: key.id,
              ownerId: plugin.id
            });
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          entry.state = "failed";
          entry.error = msg;
          await this.disposeEntriesReverse([entry]);

          if (strictTargetIds.has(plugin.id)) {
            const targetMsg = `插件 '${plugin.id}' 激活失败: ${msg}`;
            entry.error = targetMsg;
            throw new Error(targetMsg, { cause: err });
          }

          failed.push({ id: plugin.id, error: msg });
          this.loggerFactory(plugin.id).error(`自动激活失败: ${msg}`);
          await this.emitLifecycle("runtime:plugin:failed", {
            pluginId: plugin.id,
            error: msg
          });
        }
      }
    }

    // 全部就绪波次激活后按激活顺序调用 start()
    for (const entry of activatedEntries) {
      if (entry.state !== "active" || entry.started || !entry.plugin.start) {
        continue;
      }
      try {
        entry.started = true;
        await withLifecycleTimeout(
          Promise.resolve(entry.plugin.start()),
          this.startTimeoutMs,
          `插件 '${entry.plugin.id}' start()`,
          () => entry.controller?.abort()
        );
      } catch (err: unknown) {
        entry.started = false;
        const msg = err instanceof Error ? err.message : String(err);
        await this.suspendDependentsAndDispose(entry.plugin.id, "failed", msg);

        if (strictTargetIds.has(entry.plugin.id)) {
          const targetMsg = `插件 '${entry.plugin.id}' 启动失败: ${msg}`;
          entry.error = targetMsg;
          throw new Error(targetMsg, { cause: err });
        }

        failed.push({ id: entry.plugin.id, error: msg });
        this.loggerFactory(entry.plugin.id).error(`自动启动失败: ${msg}`);
        await this.emitLifecycle("runtime:plugin:failed", {
          pluginId: entry.plugin.id,
          error: msg
        });
      }
    }

    return {
      activated: activatedEntries
        .filter((e) => e.state === "active")
        .map((e) => e.plugin.id),
      failed
    };
  }

  private async runUnmount(pluginId: string): Promise<UnmountResult> {
    const entry = this.managed.get(pluginId);
    if (!entry || entry.state === "disposed") {
      return { id: pluginId, unmounted: [], dormant: [], errors: [] };
    }

    if (entry.state === "dormant" || entry.state === "failed") {
      const cleanupErrors: Error[] = [];
      if (entry.scope && !entry.scope.isClosed) {
        const res = await entry.scope.dispose();
        cleanupErrors.push(...res.errors);
      }
      entry.scope = undefined;
      entry.controller = undefined;
      entry.state = "disposed";
      entry.error = undefined;
      await this.emitLifecycle("runtime:plugin:unmounted", { pluginId });
      return {
        id: pluginId,
        unmounted: [pluginId],
        dormant: [],
        errors: cleanupErrors
      };
    }

    const { suspendedIds, removedServices, errors } = await this.suspendDependentsAndDispose(
      pluginId,
      "disposed"
    );

    for (const svc of removedServices) {
      await this.emitLifecycle("runtime:service:disposed", svc);
    }
    for (const depId of suspendedIds) {
      const depEntry = this.managed.get(depId);
      if (depEntry?.state === "dormant") {
        await this.emitLifecycle("runtime:plugin:dormant", {
          pluginId: depId,
          missingRequires: this.getMissingRequires(depEntry.plugin)
        });
      }
    }

    const finalState = this.getState(pluginId);
    if (finalState === "disposed") {
      await this.emitLifecycle("runtime:plugin:unmounted", { pluginId });
    } else if (finalState === "failed") {
      await this.emitLifecycle("runtime:plugin:failed", {
        pluginId,
        error: this.getPluginError(pluginId) ?? "卸载清理失败"
      });
    }

    return {
      id: pluginId,
      unmounted: finalState === "disposed" ? [pluginId] : [],
      dormant: suspendedIds,
      errors
    };
  }

  private async suspendDependentsAndDispose(
    rootPluginId: string,
    rootTargetState: "disposed" | "failed",
    rootError?: string
  ): Promise<{
    suspendedIds: string[];
    removedServices: Array<{ serviceId: string; ownerId: string }>;
    errors: Error[];
  }> {
    const activeEntries = Array.from(this.managed.values()).filter(
      (e) => e.state === "active" || e.state === "activating"
    );
    const activePlugins = activeEntries.map((e) => e.plugin);
    const dependentIds = collectRequiredDependentIds(rootPluginId, activePlugins);
    const affectedSet = new Set<string>([rootPluginId, ...dependentIds]);
    const affectedEntries = activeEntries.filter((e) => affectedSet.has(e.plugin.id));

    const seqById = new Map(affectedEntries.map((e) => [e.plugin.id, e.activationSeq]));
    const orderedForward = sortPluginsTopological(
      affectedEntries.map((e) => e.plugin),
      (a, b) => (seqById.get(a) ?? 0) - (seqById.get(b) ?? 0)
    );
    const orderedEntries = orderedForward.map((p) => this.managed.get(p.id)!);

    // 卸载前先通知局部 ctx.inject 协效应作用域在服务销毁前收尾
    for (const e of [...orderedEntries].reverse()) {
      for (const svcKey of e.plugin.provides ?? []) {
        if (this.services.getOwner(svcKey.id) === e.plugin.id) {
          await this.emitLifecycle("runtime:service:disposing", {
            serviceId: svcKey.id,
            ownerId: e.plugin.id
          });
        }
      }
    }

    const targetStates = new Map<string, "disposed" | "dormant">();
    for (const depId of dependentIds) {
      targetStates.set(depId, "dormant");
    }
    if (rootTargetState === "disposed") {
      targetStates.set(rootPluginId, "disposed");
    }

    const rootEntry = this.managed.get(rootPluginId);
    if (rootEntry && rootTargetState === "failed") {
      rootEntry.state = "failed";
      rootEntry.error = rootError;
    }

    const { errors, removedServices } = await this.disposeEntriesReverse(
      orderedEntries,
      targetStates
    );

    const suspendedIds = [...orderedEntries]
      .reverse()
      .map((e) => e.plugin.id)
      .filter((id) => id !== rootPluginId && this.managed.get(id)?.state === "dormant");

    return { suspendedIds, removedServices, errors };
  }

  private async runShutdown(): Promise<ShutdownResult> {
    const activeEntries = Array.from(this.managed.values()).filter(
      (e) => e.state === "active" || e.state === "activating"
    );
    const seqById = new Map(activeEntries.map((e) => [e.plugin.id, e.activationSeq]));
    const orderedForward = sortPluginsTopological(
      activeEntries.map((e) => e.plugin),
      (a, b) => (seqById.get(a) ?? 0) - (seqById.get(b) ?? 0)
    );
    const orderedEntries = orderedForward.map((p) => this.managed.get(p.id)!);

    // 停机前同样通知 ctx.inject 局部协效应作用域收尾，保证提供者 stop() 前消费者已完成清理
    for (const e of [...orderedEntries].reverse()) {
      for (const svcKey of e.plugin.provides ?? []) {
        if (this.services.getOwner(svcKey.id) === e.plugin.id) {
          await this.emitLifecycle("runtime:service:disposing", {
            serviceId: svcKey.id,
            ownerId: e.plugin.id
          });
        }
      }
    }

    const result = await this.disposeEntriesReverse(orderedEntries);

    for (const entry of this.managed.values()) {
      if (entry.state === "failed" && entry.scope) {
        // 失败插件可能仍持有激活过程中登记的资源；停机时兜底释放，避免 scope 泄漏。
        entry.controller?.abort();
        const cleanup = await entry.scope.dispose();
        result.errors.push(...cleanup.errors);
        entry.scope = undefined;
        entry.controller = undefined;
      }
      if (entry.state === "dormant" || entry.state === "registered") {
        entry.state = "disposed";
        entry.scope = undefined;
        entry.controller = undefined;
      }
    }

    return { errors: result.errors };
  }

  private async activateEntry(entry: ManagedPlugin): Promise<void> {
    const { plugin } = entry;
    const scope = new PluginScope(plugin.id, (err, ownerId) => {
      this.loggerFactory(ownerId).error(`Scope 关闭后迟到资源清理失败: ${err.message}`);
    });
    const controller = new AbortController();
    entry.scope = scope;
    entry.controller = controller;
    entry.state = "activating";
    entry.error = undefined;
    entry.started = false;
    entry.pendingTasks = [];

    const ctx = this.createContext(
      plugin,
      scope,
      controller.signal,
      undefined,
      entry.pendingTasks,
      entry
    );
    try {
      await withLifecycleTimeout(
        Promise.resolve(plugin.activate(ctx, entry.validatedConfig)),
        this.activateTimeoutMs,
        `插件 '${plugin.id}' activate()`,
        () => controller.abort()
      );
    } finally {
      entry.restoredState = undefined;
    }

    while (entry.pendingTasks.length > 0) {
      const batch = entry.pendingTasks.splice(0, entry.pendingTasks.length);
      await Promise.all(batch);
    }

    for (const providedKey of plugin.provides ?? []) {
      if (this.services.getOwner(providedKey.id) !== plugin.id) {
        throw new Error(
          `插件 '${plugin.id}' 声明提供 '${providedKey.id}'，但 activate() 结束时未注册该服务`
        );
      }
    }

    entry.state = "active";
    this.seqCounter += 1;
    entry.activationSeq = this.seqCounter;
  }

  private async disposeEntriesReverse(
    entries: readonly ManagedPlugin[],
    targetStates?: ReadonlyMap<string, "disposed" | "dormant">
  ): Promise<{
    errors: Error[];
    removedServices: Array<{ serviceId: string; ownerId: string }>;
  }> {
    const errors: Error[] = [];
    const removedServices: Array<{ serviceId: string; ownerId: string }> = [];
    const reversed = [...entries].reverse();

    // 1. 先向所有待释放插件发出停止信号，拒绝新请求并取消在途任务
    for (const entry of reversed) {
      if (entry.state === "active" || entry.state === "activating") {
        entry.state = "stopping";
      }
      entry.controller?.abort();
    }

    // 2. 消费者先、提供者后调用 stop()（此时依赖服务尚未销毁）
    for (const entry of reversed) {
      if (entry.plugin.stop) {
        try {
          await withLifecycleTimeout(
            Promise.resolve(entry.plugin.stop()),
            this.stopTimeoutMs,
            `插件 '${entry.plugin.id}' stop()`
          );
        } catch (err: unknown) {
          errors.push(err instanceof Error ? err : new Error(String(err)));
        }
      }
    }

    // 3. 消费者先、提供者后逆序释放 Scope 内资源
    for (const entry of reversed) {
      const ownedBefore = this.services
        .listIdsByOwner(entry.plugin.id)
        .map((serviceId) => ({ serviceId, ownerId: entry.plugin.id }));

      let result: { errors: Error[] } = { errors: [] };
      if (entry.scope) {
        try {
          result = await withLifecycleTimeout(
            entry.scope.dispose(),
            this.disposeTimeoutMs,
            `插件 '${entry.plugin.id}' scope.dispose()`
          );
        } catch (err: unknown) {
          result = { errors: [err instanceof Error ? err : new Error(String(err))] };
        }
      }
      entry.scope = undefined;
      entry.controller = undefined;
      entry.started = false;

      for (const svc of ownedBefore) {
        if (!this.services.has(svc.serviceId)) {
          removedServices.push(svc);
        }
      }

      const desired = targetStates?.get(entry.plugin.id) ?? "disposed";
      if (result.errors.length > 0) {
        errors.push(...result.errors);
        entry.state = "failed";
        entry.error = result.errors.map((e) => e.message).join("; ");
      } else if (entry.state !== "failed") {
        entry.state = desired;
        if (desired === "dormant") {
          entry.error = undefined;
        }
      }
    }

    return { errors, removedServices };
  }

  private async emitLifecycle<TPayload>(event: string, payload: TPayload): Promise<void> {
    await this.eventBus.emit(event, payload);
  }

  private createContext(
    plugin: PluginDefinition,
    scope: PluginScope,
    signal: AbortSignal,
    extraRequires?: readonly ServiceKey<unknown>[],
    pendingTasks?: Promise<void>[],
    entryRef?: ManagedPlugin
  ): PluginContext {
    const allowedRequires = new Set([
      ...(plugin.requires ?? []).map((k) => k.id),
      ...(extraRequires ?? []).map((k) => k.id)
    ]);
    const allowedOptional = new Set((plugin.optionalRequires ?? []).map((k) => k.id));
    const allowedProvides = new Set((plugin.provides ?? []).map((k) => k.id));
    const logger = this.loggerFactory(plugin.id);

    return {
      pluginId: plugin.id,
      signal,
      logger,

      get: <T>(key: ServiceKey<T>): T => {
        if (scope.isClosed) {
          throw new LinEdaError(
            "SCOPE_CLOSED",
            `插件 '${plugin.id}' 的作用域已关闭，禁止访问服务 '${key.id}'`
          );
        }
        if (!allowedRequires.has(key.id) && !allowedOptional.has(key.id)) {
          throw new Error(
            `插件 '${plugin.id}' 试图获取未在 requires 中声明的服务 '${key.id}'`
          );
        }
        return this.getService(key);
      },

      has: <T>(key: ServiceKey<T>): boolean => {
        if (scope.isClosed) {
          return false;
        }
        if (!allowedRequires.has(key.id) && !allowedOptional.has(key.id)) {
          return false;
        }
        return this.services.has(key.id);
      },

      getOptional: <T>(key: ServiceKey<T>): T | undefined => {
        if (scope.isClosed) {
          throw new LinEdaError(
            "SCOPE_CLOSED",
            `插件 '${plugin.id}' 的作用域已关闭，禁止访问服务 '${key.id}'`
          );
        }
        if (!allowedRequires.has(key.id) && !allowedOptional.has(key.id)) {
          throw new Error(
            `插件 '${plugin.id}' 试图获取未在 requires/optionalRequires 中声明的服务 '${key.id}'`
          );
        }
        if (!this.services.has(key.id)) {
          return undefined;
        }
        return this.getService(key);
      },

      provide: <T>(key: ServiceKey<T>, implementation: T): Disposer => {
        if (scope.isClosed) {
          throw new Error(`插件 '${plugin.id}' 的作用域已关闭，禁止提供服务 '${key.id}'`);
        }
        if (!allowedProvides.has(key.id)) {
          throw new Error(
            `插件 '${plugin.id}' 试图提供未在 provides 中声明的服务 '${key.id}'`
          );
        }
        const disposer = this.services.register(key, plugin.id, implementation);
        return scope.add(disposer);
      },

      onDispose: (disposer: Disposer): Disposer => {
        return scope.add(disposer);
      },

      effect: (
        callback: (effectSignal: AbortSignal) => Disposer | void | Promise<Disposer | void>
      ): Disposer => {
        if (scope.isClosed) {
          return () => {};
        }

        const effectScope = scope.fork(`${plugin.id}:effect`);
        const effectController = new AbortController();
        const onParentAbort = (): void => {
          effectController.abort();
        };

        if (signal.aborted) {
          effectController.abort();
        } else {
          signal.addEventListener("abort", onParentAbort, { once: true });
        }

        effectScope.add(() => {
          signal.removeEventListener("abort", onParentAbort);
          effectController.abort();
        });

        let cancelled = false;
        const stopEffect: Disposer = () => {
          cancelled = true;
          effectController.abort();
          return effectScope.dispose().then((res) => {
            for (const err of res.errors) {
              logger.error(`ctx.effect 清理失败: ${err.message}`);
            }
          });
        };

        let result: Disposer | void | Promise<Disposer | void>;
        try {
          result = callback(effectController.signal);
        } catch (syncErr: unknown) {
          // 同步抛错时立即回滚 effectScope，避免父级 AbortSignal 监听器泄漏
          cancelled = true;
          effectController.abort();
          void effectScope.dispose();
          throw syncErr;
        }
        if (typeof result === "function") {
          effectScope.add(result);
        } else if (isPromiseLike(result)) {
          Promise.resolve(result).then(
            (lateDisposer) => {
              if (typeof lateDisposer === "function") {
                if (cancelled || effectScope.isClosed || scope.isClosed) {
                  Promise.resolve()
                    .then(() => lateDisposer())
                    .catch((err: unknown) => {
                      const msg = err instanceof Error ? err.message : String(err);
                      logger.error(`ctx.effect 迟到清理失败: ${msg}`);
                    });
                } else {
                  effectScope.add(lateDisposer);
                }
              }
            },
            (err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              logger.error(`ctx.effect 异步执行失败: ${msg}`);
            }
          );
        }

        return stopEffect;
      },

      inject: (
        keys: readonly ServiceKey<unknown>[],
        callback: (subCtx: PluginContext) => Disposer | void | Promise<Disposer | void>
      ): Disposer => {
        if (scope.isClosed) {
          return () => {};
        }

        const injectScope = scope.fork(`${plugin.id}:inject`);
        const requiredIds = keys.map((k) => k.id);
        const requiredSet = new Set(requiredIds);
        const combinedExtra = [...(extraRequires ?? []), ...keys];

        let activeBlockScope: PluginScope | undefined;
        let activeBlockController: AbortController | undefined;
        let disposed = false;
        let blockQueue: Promise<void> = Promise.resolve();

        const runSerial = (fn: () => Promise<void>): Promise<void> => {
          const next = blockQueue.then(fn, fn);
          blockQueue = next.then(
            () => undefined,
            () => undefined
          );
          return next;
        };

        const areAllReady = (): boolean => requiredIds.every((id) => this.services.has(id));

        const teardownBlock = async (): Promise<void> => {
          if (!activeBlockScope) {
            return;
          }
          const blockScope = activeBlockScope;
          const blockController = activeBlockController;
          activeBlockScope = undefined;
          activeBlockController = undefined;
          blockController?.abort();
          const res = await blockScope.dispose();
          for (const err of res.errors) {
            logger.error(`ctx.inject 作用域清理失败: ${err.message}`);
          }
        };

        const activateBlock = async (): Promise<void> => {
          if (disposed || injectScope.isClosed || scope.isClosed || activeBlockScope || !areAllReady()) {
            return;
          }
          const blockScope = injectScope.fork(`${plugin.id}:inject:active`);
          const blockController = new AbortController();
          const onOuterAbort = (): void => {
            blockController.abort();
          };
          if (signal.aborted) {
            blockController.abort();
          } else {
            signal.addEventListener("abort", onOuterAbort, { once: true });
          }
          blockScope.add(() => {
            signal.removeEventListener("abort", onOuterAbort);
            blockController.abort();
          });

          activeBlockScope = blockScope;
          activeBlockController = blockController;

          const blockTasks: Promise<void>[] = [];
          const subCtx = this.createContext(
            plugin,
            blockScope,
            blockController.signal,
            combinedExtra,
            blockTasks
          );

          try {
            const maybeDisposer = await callback(subCtx);
            while (blockTasks.length > 0) {
              const batch = blockTasks.splice(0, blockTasks.length);
              await Promise.all(batch);
            }
            if (typeof maybeDisposer === "function") {
              blockScope.add(maybeDisposer);
            }
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error(`ctx.inject 局部激活失败: ${msg}`);
            if (activeBlockScope === blockScope) {
              activeBlockScope = undefined;
              activeBlockController = undefined;
            }
            blockController.abort();
            await blockScope.dispose();
          }
        };

        const addInjectListener = <TPayload>(
          eventName: string,
          handler: (payload: TPayload) => void | Promise<void>
        ): void => {
          injectScope.add(this.eventBus.subscribe(eventName, handler, `${plugin.id}:inject`));
        };

        addInjectListener<{ serviceId: string }>("runtime:service:ready", (ev) => {
          if (!requiredSet.has(ev.serviceId)) {
            return;
          }
          return runSerial(activateBlock);
        });

        addInjectListener<{ serviceId: string }>("runtime:service:disposing", (ev) => {
          if (!requiredSet.has(ev.serviceId)) {
            return;
          }
          return runSerial(teardownBlock);
        });

        addInjectListener<{ serviceId: string }>("runtime:service:disposed", (ev) => {
          if (!requiredSet.has(ev.serviceId)) {
            return;
          }
          return runSerial(teardownBlock);
        });

        if (areAllReady()) {
          const initPromise = runSerial(activateBlock);
          if (pendingTasks && this.managed.get(plugin.id)?.state === "activating") {
            pendingTasks.push(initPromise);
          }
        }

        return () => {
          disposed = true;
          return runSerial(async () => {
            await teardownBlock();
            await injectScope.dispose();
          });
        };
      },

      plugin: <TConfig = unknown>(
        definition: PluginDefinition<TConfig>,
        config?: unknown
      ): Disposer => {
        if (scope.isClosed) {
          return () => {};
        }

        const reg: PluginRegistration = {
          plugin: definition as PluginDefinition,
          config
        };

        // 仅当本次调用实际创建了子插件实例时才记录所有权，防止冲突失败后误卸载既有插件
        let mountedEntry: ManagedPlugin | undefined;
        const mountTask = (async (): Promise<void> => {
          if (this.opLockStorage.getStore()?.active === true) {
            await this.runMount(reg, {});
          } else {
            await this.mount(reg, {});
          }
          mountedEntry = this.managed.get(definition.id);
        })();

        if (pendingTasks && this.managed.get(plugin.id)?.state === "activating") {
          pendingTasks.push(mountTask);
        } else {
          mountTask.catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error(`ctx.plugin 挂载子插件 '${definition.id}' 失败: ${msg}`);
          });
        }

        return scope.add(async () => {
          // 等待子插件挂起挂载流程结束后再执行级联卸载，避免竞态残留
          await mountTask.catch(() => undefined);
          if (!mountedEntry || this.managed.get(definition.id) !== mountedEntry) {
            return;
          }
          if (this.opLockStorage.getStore()?.active === true) {
            await this.runUnmount(definition.id);
          } else {
            await this.unmount(definition.id);
          }
        });
      },

      on: ((
        event: string,
        listener: (payload: unknown) => void | Promise<void>
      ): Disposer => {
        if (scope.isClosed) {
          return () => {};
        }
        return scope.add(this.eventBus.subscribe(event, listener, plugin.id));
      }) as PluginContext["on"],

      emit: (async (event: string, payload: unknown): Promise<void> => {
        if (event.startsWith("runtime:")) {
          throw new LinEdaError(
            "EVENT_NAMESPACE_RESERVED",
            `插件 '${plugin.id}' 禁止派发内核保留命名空间事件 '${event}'`
          );
        }
        if (scope.isClosed) {
          logger.warn(`作用域已关闭，已忽略插件 '${plugin.id}' 迟到派发的事件 '${event}'`);
          return;
        }
        await this.emitLifecycle(event, payload);
      }) as PluginContext["emit"],

      getRestoredState: <T = unknown>(): T | undefined => {
        return entryRef?.restoredState as T | undefined;
      },

      onSaveState: (saver: () => Promise<unknown> | unknown): Disposer => {
        if (scope.isClosed || !entryRef) {
          return () => {};
        }
        entryRef.stateSaver = saver;
        return scope.add(() => {
          if (entryRef.stateSaver === saver) {
            entryRef.stateSaver = undefined;
          }
        });
      }
    };
  }
}
