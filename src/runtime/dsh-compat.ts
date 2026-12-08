/**
 * LinEDA - DeepSeek Harness (dsh / Cordis 风格) 插件兼容层
 *
 * 参考 deepseek-ai/deepseek-harness 的「一切皆插件」与 Cordis 生命周期设计：
 * - 支持 `export const name / inject / provide` + `export function apply(ctx, config)` 模块格式
 * - 支持 `export default { name, inject, apply }` 对象格式与函数式插件格式
 * - 为 `ctx` 提供与 dsh 一致的服务属性快捷访问（`ctx.tools`、`ctx.session`、`ctx.commands`、`ctx.sessions` 等）与 `ctx.effect(...)`
 * - 底层仍严格映射到 LinEDA 的 PluginDefinition、ServiceKey 与 PluginScope，保持依赖校验与逆序回滚保证
 */

import {
  PLUGIN_API_VERSION,
  defineServiceKey,
  isTaggedPluginDefinition,
  type Disposer,
  type PluginContext,
  type PluginDefinition,
  type ServiceKey
} from "../contracts/plugin.ts";
import {
  AgentRunnerKey,
  ApprovalPortKey,
  CommandRegistryKey,
  CompactionServiceKey,
  ContextBuilderKey,
  DialogServiceKey,
  EdaJlcSkillServiceKey,
  EdaLibraryServiceKey,
  EdaManufactureServiceKey,
  EdaVerifyServiceKey,
  EdaWorkflowServiceKey,
  Eprj3EngineServiceKey,
  HookServiceKey,
  JlcCliServiceKey,
  ModeServiceKey,
  ModelProviderKey,
  ModelSwitcherKey,
  PermissionServiceKey,
  PluginManagerKey,
  PolicyServiceKey,
  RagServiceKey,
  SandboxServiceKey,
  SessionManagerKey,
  SessionServiceKey,
  SubagentServiceKey,
  TaskPlanServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  TrajectoryServiceKey,
  UpdaterServiceKey,
  WebServerServiceKey,
  type AgentRunner,
  type ApprovalPort,
  type CommandRegistry,
  type ContextBuilder,
  type DialogService,
  type ModeService,
  type PolicyService,
  type SessionManager,
  type SessionService,
  type ToolExecutor,
  type ToolRegistry
} from "../contracts/services.ts";
import type { ModelProvider } from "../contracts/model.ts";
import type { ToolDefinition } from "../contracts/tool.ts";

export type DshInjectSpec =
  | readonly (string | ServiceKey<unknown>)[]
  | {
      readonly required?: readonly (string | ServiceKey<unknown>)[] | undefined;
      readonly optional?: readonly (string | ServiceKey<unknown>)[] | undefined;
    };

export interface DshContext extends PluginContext {
  readonly name: string;
  readonly model: ModelProvider;
  readonly tools: ToolRegistry;
  readonly toolRegistry: ToolRegistry;
  readonly toolExecutor: ToolExecutor;
  readonly session: SessionService;
  readonly sessions: SessionManager;
  readonly sessionManager: SessionManager;
  readonly commands: CommandRegistry;
  readonly dialog: DialogService;
  readonly agent: AgentRunner;
  readonly policy: PolicyService;
  readonly approval: ApprovalPort;
  readonly context: ContextBuilder;
  set<T>(keyOrName: string | ServiceKey<T>, implementation: T): Disposer;
  injectEffect(
    keys: readonly (string | ServiceKey<unknown>)[],
    callback: (ctx: DshContext) => Disposer | void | Promise<Disposer | void>
  ): Disposer;
  usePlugin<TConfig = unknown>(
    specOrPlugin: PluginDefinition<TConfig> | DshPluginSpec<TConfig>,
    config?: unknown
  ): Disposer;
}

export interface DshPluginSpec<TConfig = unknown> {
  readonly name?: string | undefined;
  readonly id?: string | undefined;
  readonly version?: string | undefined;
  readonly inject?: DshInjectSpec | undefined;
  readonly provide?: readonly (string | ServiceKey<unknown>)[] | undefined;
  readonly validateConfig?: ((raw: unknown) => TConfig) | undefined;
  readonly schema?: ((raw: unknown) => TConfig) | undefined;
  apply(ctx: DshContext, config: TConfig): Promise<Disposer | void> | Disposer | void;
  start?: (() => Promise<void> | void) | undefined;
  stop?: (() => Promise<void> | void) | undefined;
}

const DSH_SERVICE_MAP = new Map<string, ServiceKey<unknown>>([
  ["model", ModelProviderKey],
  ["llm", ModelProviderKey],
  ["modelProvider", ModelProviderKey],
  ["model.provider", ModelProviderKey],
  ["modelSwitcher", ModelSwitcherKey],
  ["model.switcher", ModelSwitcherKey],
  ["trajectory", TrajectoryServiceKey],
  ["agent.trajectory", TrajectoryServiceKey],
  ["plugins", PluginManagerKey],
  ["pluginManager", PluginManagerKey],
  ["plugin.manager", PluginManagerKey],
  ["tools", ToolRegistryKey],
  ["toolRegistry", ToolRegistryKey],
  ["tool.registry", ToolRegistryKey],
  ["toolExecutor", ToolExecutorKey],
  ["tool.executor", ToolExecutorKey],
  ["session", SessionServiceKey],
  ["session.service", SessionServiceKey],
  ["sessions", SessionManagerKey],
  ["sessionManager", SessionManagerKey],
  ["session.manager", SessionManagerKey],
  ["subagent", SubagentServiceKey],
  ["subagents", SubagentServiceKey],
  ["agent.subagent", SubagentServiceKey],
  ["rag", RagServiceKey],
  ["rag.service", RagServiceKey],
  ["commands", CommandRegistryKey],
  ["commandManager", CommandRegistryKey],
  ["command.manager", CommandRegistryKey],
  ["commandRegistry", CommandRegistryKey],
  ["command.registry", CommandRegistryKey],
  ["dialog", DialogServiceKey],
  ["modal", DialogServiceKey],
  ["ui.dialog", DialogServiceKey],
  ["agent", AgentRunnerKey],
  ["agentRunner", AgentRunnerKey],
  ["agent.runner", AgentRunnerKey],
  ["policy", PolicyServiceKey],
  ["policy.service", PolicyServiceKey],
  ["approval", ApprovalPortKey],
  ["approval.port", ApprovalPortKey],
  ["context", ContextBuilderKey],
  ["context.builder", ContextBuilderKey],
  ["mode", ModeServiceKey],
  ["runtime.mode", ModeServiceKey],
  ["permission", PermissionServiceKey],
  ["permission.service", PermissionServiceKey],
  ["plan", TaskPlanServiceKey],
  ["task.plan", TaskPlanServiceKey],
  ["sandbox", SandboxServiceKey],
  ["eda.eprj3", Eprj3EngineServiceKey],
  ["edaEprj3", Eprj3EngineServiceKey],
  ["eprj3", Eprj3EngineServiceKey],
  ["eda.cli", JlcCliServiceKey],
  ["jlcCli", JlcCliServiceKey],
  ["edaCli", JlcCliServiceKey],
  ["eda.library", EdaLibraryServiceKey],
  ["edaLibrary", EdaLibraryServiceKey],
  ["eda.verify", EdaVerifyServiceKey],
  ["edaVerify", EdaVerifyServiceKey],
  ["eda.manufacture", EdaManufactureServiceKey],
  ["edaManufacture", EdaManufactureServiceKey],
  ["eda.workflow", EdaWorkflowServiceKey],
  ["edaWorkflow", EdaWorkflowServiceKey],
  ["eda.jlc.skill", EdaJlcSkillServiceKey],
  ["edaJlcSkill", EdaJlcSkillServiceKey],
  ["jlcSkill", EdaJlcSkillServiceKey],
  ["edaEprj3", Eprj3EngineServiceKey],
  ["sandbox.service", SandboxServiceKey],
  ["hooks", HookServiceKey],
  ["runtime.hooks", HookServiceKey],
  ["updater", UpdaterServiceKey],
  ["runtime.updater", UpdaterServiceKey],
  ["compaction", CompactionServiceKey],
  ["context.compaction", CompactionServiceKey],
  ["web", WebServerServiceKey],
  ["webServer", WebServerServiceKey],
  ["web.server", WebServerServiceKey],
  ["ui.web.server", WebServerServiceKey]
]);

export function resolveDshServiceKey(keyOrName: string | ServiceKey<unknown>): ServiceKey<unknown> {
  if (typeof keyOrName !== "string") {
    return keyOrName;
  }
  return DSH_SERVICE_MAP.get(keyOrName) ?? defineServiceKey(keyOrName);
}

function normalizeInject(inject?: DshInjectSpec): {
  required: ServiceKey<unknown>[];
  optional: ServiceKey<unknown>[];
} {
  if (!inject) {
    return { required: [], optional: [] };
  }
  if (Array.isArray(inject)) {
    return {
      required: inject.map((item) => resolveDshServiceKey(item)),
      optional: []
    };
  }
  const obj = inject as {
    required?: readonly (string | ServiceKey<unknown>)[] | undefined;
    optional?: readonly (string | ServiceKey<unknown>)[] | undefined;
  };
  return {
    required: (obj.required ?? []).map((item) => resolveDshServiceKey(item)),
    optional: (obj.optional ?? []).map((item) => resolveDshServiceKey(item))
  };
}

export function createDshContext(
  ctx: PluginContext,
  optionalIds: ReadonlySet<string>
): DshContext {
  const readService = <T>(key: ServiceKey<T>): T => {
    if (optionalIds.has(key.id)) {
      return ctx.getOptional(key) as T;
    }
    return ctx.get(key);
  };

  const dshCtx = {
    pluginId: ctx.pluginId,
    name: ctx.pluginId,
    signal: ctx.signal,
    logger: ctx.logger,
    get: ctx.get.bind(ctx),
    has: ctx.has.bind(ctx),
    getOptional: ctx.getOptional.bind(ctx),
    provide: ctx.provide.bind(ctx),
    set: <T>(keyOrName: string | ServiceKey<T>, implementation: T): Disposer => {
      const key = resolveDshServiceKey(keyOrName) as ServiceKey<T>;
      return ctx.provide(key, implementation);
    },
    onDispose: ctx.onDispose.bind(ctx),
    effect: ctx.effect.bind(ctx),
    inject: ctx.inject.bind(ctx),
    plugin: ctx.plugin.bind(ctx),
    injectEffect: (
      keys: readonly (string | ServiceKey<unknown>)[],
      callback: (subCtx: DshContext) => Disposer | void | Promise<Disposer | void>
    ): Disposer => {
      const resolvedKeys = keys.map((item) => resolveDshServiceKey(item));
      const resolvedIds = new Set(resolvedKeys.map((k) => k.id));
      const subOptionalIds = new Set([...optionalIds].filter((id) => !resolvedIds.has(id)));
      return ctx.inject(resolvedKeys, (innerCtx) =>
        callback(createDshContext(innerCtx, subOptionalIds))
      );
    },
    usePlugin: <TConfig = unknown>(
      specOrPlugin: PluginDefinition<TConfig> | DshPluginSpec<TConfig>,
      config?: unknown
    ): Disposer => {
      const def = isLinEDAPluginDefinition(specOrPlugin)
        ? specOrPlugin
        : adaptDshPlugin(specOrPlugin);
      return ctx.plugin(def, config);
    },
    on: ctx.on.bind(ctx),
    emit: ctx.emit.bind(ctx)
  };

  const serviceAliases: Array<[string, ServiceKey<unknown>]> = [
    ["model", ModelProviderKey],
    ["tools", ToolRegistryKey],
    ["toolRegistry", ToolRegistryKey],
    ["toolExecutor", ToolExecutorKey],
    ["session", SessionServiceKey],
    ["sessions", SessionManagerKey],
    ["sessionManager", SessionManagerKey],
    ["commands", CommandRegistryKey],
    ["dialog", DialogServiceKey],
    ["agent", AgentRunnerKey],
    ["policy", PolicyServiceKey],
    ["approval", ApprovalPortKey],
    ["context", ContextBuilderKey]
  ];

  for (const [prop, key] of serviceAliases) {
    Object.defineProperty(dshCtx, prop, {
      enumerable: true,
      get: () => readService(key)
    });
  }

  return dshCtx as DshContext;
}

export function adaptDshPlugin<TConfig = unknown>(
  spec: DshPluginSpec<TConfig>,
  fallbackId?: string
): PluginDefinition<TConfig> {
  const id = spec.id ?? spec.name ?? fallbackId;
  if (!id || id.trim() === "") {
    throw new Error("DSH 插件缺少有效的 name 或 id");
  }

  const { required, optional } = normalizeInject(spec.inject);
  const optionalIds = new Set(optional.map((k) => k.id));
  const provides = (spec.provide ?? []).map((item) => resolveDshServiceKey(item));
  const validator = spec.validateConfig ?? spec.schema;

  const def: PluginDefinition<TConfig> = {
    id,
    version: spec.version ?? "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: required.length > 0 ? required : undefined,
    optionalRequires: optional.length > 0 ? optional : undefined,
    provides: provides.length > 0 ? provides : undefined,
    async activate(ctx, config) {
      const dshCtx = createDshContext(ctx, optionalIds);
      const maybeDisposer = (await spec.apply(dshCtx, config)) as unknown;
      if (typeof maybeDisposer === "function") {
        ctx.onDispose(maybeDisposer as Disposer);
      }
    }
  };
  if (validator) {
    def.validateConfig = validator;
  }
  if (spec.start) {
    def.start = spec.start;
  }
  if (spec.stop) {
    def.stop = spec.stop;
  }
  return def;
}

export function defineTool(definition: ToolDefinition): ToolDefinition {
  return definition;
}

function isLinEDAPluginDefinition(value: unknown): value is PluginDefinition<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { activate?: unknown }).activate === "function"
  );
}

function isDshPluginObject(value: unknown): value is DshPluginSpec<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { apply?: unknown }).apply === "function"
  );
}

/**
 * 统一适配外部插件模块（与 scripts/verify-plugin-pkg.mjs 保持严格一致）：
 * 1. LinEDA 原生定义：`export default definePlugin({ ... })` / `export const plugin = definePlugin({ ... })`
 * 2. LinEDA 工厂函数：`export default () => PluginDefinition` / `export function createPlugin()`
 * 3. DSH 次级兼容：对象导出、函数式导出或命名导出 (`export function apply(ctx, cfg) {}`)
 */
export function adaptPluginModule(
  mod: Record<string, unknown>,
  fallbackId: string
): PluginDefinition<unknown> {
  const def = mod["default"];

  if (isTaggedPluginDefinition(def) || isLinEDAPluginDefinition(def)) {
    return def;
  }

  if (isDshPluginObject(def)) {
    return adaptDshPlugin(def, fallbackId);
  }

  if (typeof def === "function") {
    const fn = def as ((...args: unknown[]) => unknown) & {
      id?: string;
      name?: string;
      version?: string;
      inject?: DshInjectSpec;
      provide?: readonly (string | ServiceKey<unknown>)[];
      validateConfig?: (raw: unknown) => unknown;
      schema?: (raw: unknown) => unknown;
      start?: () => Promise<void> | void;
      stop?: () => Promise<void> | void;
    };

    const looksLikeDshFunction =
      fn.inject !== undefined ||
      fn.provide !== undefined ||
      fn.id !== undefined ||
      fn.length >= 1;

    if (looksLikeDshFunction) {
      return adaptDshPlugin(
        {
          id: fn.id,
          name: fn.name && fn.name !== "default" ? fn.name : fallbackId,
          version: fn.version,
          inject: fn.inject,
          provide: fn.provide,
          validateConfig: fn.validateConfig,
          schema: fn.schema,
          apply: fn as (ctx: DshContext, config: unknown) => Promise<Disposer | void> | Disposer | void,
          start: fn.start,
          stop: fn.stop
        },
        fallbackId
      );
    }

    const produced = fn();
    if (isTaggedPluginDefinition(produced) || isLinEDAPluginDefinition(produced)) {
      return produced;
    }
    if (isDshPluginObject(produced)) {
      return adaptDshPlugin(produced, fallbackId);
    }
    throw new Error(`外部插件 '${fallbackId}' 的默认导出工厂未返回有效的插件定义`);
  }

  // 支持命名导出 `export const plugin = definePlugin(...)` 与 `export function createPlugin()`
  const namedPlugin = mod["plugin"];
  if (isTaggedPluginDefinition(namedPlugin) || isLinEDAPluginDefinition(namedPlugin)) {
    return namedPlugin;
  }
  if (isDshPluginObject(namedPlugin)) {
    return adaptDshPlugin(namedPlugin, fallbackId);
  }
  if (typeof mod["createPlugin"] === "function") {
    const produced = (mod["createPlugin"] as () => unknown)();
    if (isTaggedPluginDefinition(produced) || isLinEDAPluginDefinition(produced)) {
      return produced;
    }
    if (isDshPluginObject(produced)) {
      return adaptDshPlugin(produced, fallbackId);
    }
    throw new Error(`外部插件 '${fallbackId}' 的 createPlugin() 未返回有效的插件定义`);
  }

  if (typeof mod["apply"] === "function") {
    return adaptDshPlugin(
      {
        id: typeof mod["id"] === "string" ? mod["id"] : undefined,
        name: typeof mod["name"] === "string" ? mod["name"] : fallbackId,
        version: typeof mod["version"] === "string" ? mod["version"] : undefined,
        inject: mod["inject"] as DshInjectSpec | undefined,
        provide: mod["provide"] as readonly (string | ServiceKey<unknown>)[] | undefined,
        validateConfig:
          typeof mod["validateConfig"] === "function"
            ? (mod["validateConfig"] as (raw: unknown) => unknown)
            : undefined,
        schema:
          typeof mod["schema"] === "function"
            ? (mod["schema"] as (raw: unknown) => unknown)
            : undefined,
        apply: mod["apply"] as (ctx: DshContext, config: unknown) => Promise<Disposer | void> | Disposer | void,
        start: typeof mod["start"] === "function" ? (mod["start"] as () => Promise<void> | void) : undefined,
        stop: typeof mod["stop"] === "function" ? (mod["stop"] as () => Promise<void> | void) : undefined
      },
      fallbackId
    );
  }

  throw new Error(
    `外部插件 '${fallbackId}' 格式无效：需导出 LinEDA 插件工厂/定义，或 DSH 风格的 apply(ctx, config)`
  );
}
