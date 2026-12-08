/**
 * LinEDA - 插件依赖图校验与拓扑排序
 *
 * 在执行任何插件的 activate() 之前，静态校验：
 * 1. 插件 ID 唯一性
 * 2. apiVersion 兼容性
 * 3. 单值服务提供者不冲突
 * 4. 必需依赖均存在提供者
 * 5. 无循环依赖（存在环时输出完整环路链）
 */

import {
  PLUGIN_API_VERSION,
  isApiVersionCompatible,
  type PluginDefinition
} from "../contracts/plugin.ts";

export interface PluginRegistration<TConfig = unknown> {
  plugin: PluginDefinition<TConfig>;
  config?: unknown;
}

export interface ResolveOrderOptions {
  /** 允许暂缺 requires 提供者（用于动态挂载/休眠模式，仅做静态冲突与环路校验） */
  allowMissingRequires?: boolean | undefined;
}

function topoSortByIds(
  ids: readonly string[],
  depsOf: ReadonlyMap<string, readonly string[]>
): string[] {
  const visitState = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const orderedIds: string[] = [];

  const dfs = (id: string): void => {
    const state = visitState.get(id) ?? 0;
    if (state === 2) {
      return;
    }
    if (state === 1) {
      const cycleStart = stack.indexOf(id);
      const cycleChain = [...stack.slice(cycleStart), id].join(" -> ");
      throw new Error(`检测到插件循环依赖: ${cycleChain}`);
    }

    visitState.set(id, 1);
    stack.push(id);

    for (const depId of depsOf.get(id) ?? []) {
      dfs(depId);
    }

    stack.pop();
    visitState.set(id, 2);
    orderedIds.push(id);
  };

  for (const id of ids) {
    dfs(id);
  }

  return orderedIds;
}

export function resolveActivationOrder(
  registrations: readonly PluginRegistration[],
  options: ResolveOrderOptions = {}
): PluginRegistration[] {
  const byId = new Map<string, PluginRegistration>();
  const providerByService = new Map<string, string>();

  // 1. 校验 ID 唯一性、API 版本与服务提供者唯一性
  for (const reg of registrations) {
    const { plugin } = reg;
    if (byId.has(plugin.id)) {
      throw new Error(`插件 ID 重复: '${plugin.id}'`);
    }
    if (!isApiVersionCompatible(plugin.apiVersion)) {
      throw new Error(
        `插件 '${plugin.id}' 的 apiVersion '${plugin.apiVersion}' 不受支持（当前运行时要求 '${PLUGIN_API_VERSION}'）`
      );
    }
    byId.set(plugin.id, reg);

    for (const service of plugin.provides ?? []) {
      const existingOwner = providerByService.get(service.id);
      if (existingOwner !== undefined) {
        throw new Error(
          `服务提供者冲突: 服务 '${service.id}' 同时由 '${existingOwner}' 与 '${plugin.id}' 提供`
        );
      }
      providerByService.set(service.id, plugin.id);
    }
  }

  // 2. 构建有向依赖边：consumer -> providers
  const depsOf = new Map<string, string[]>();
  const sortedIds = Array.from(byId.keys()).sort((a, b) => a.localeCompare(b));

  for (const id of sortedIds) {
    const reg = byId.get(id)!;
    const deps: string[] = [];
    for (const req of reg.plugin.requires ?? []) {
      const owner = providerByService.get(req.id);
      if (owner === undefined) {
        if (options.allowMissingRequires) {
          continue;
        }
        throw new Error(
          `缺少必需服务: 插件 '${id}' 依赖 '${req.id}'，但没有任何已注册插件提供该服务`
        );
      }
      if (owner === id) {
        throw new Error(`循环依赖: 插件 '${id}' 不能依赖自己提供的服务 '${req.id}'`);
      }
      if (!deps.includes(owner)) {
        deps.push(owner);
      }
    }
    for (const optReq of reg.plugin.optionalRequires ?? []) {
      const owner = providerByService.get(optReq.id);
      if (owner === undefined) {
        continue;
      }
      if (owner === id) {
        throw new Error(`循环依赖: 插件 '${id}' 不能依赖自己提供的服务 '${optReq.id}'`);
      }
      if (!deps.includes(owner)) {
        deps.push(owner);
      }
    }
    deps.sort((a, b) => a.localeCompare(b));
    depsOf.set(id, deps);
  }

  // 3. DFS 拓扑排序与环检测
  const orderedIds = topoSortByIds(sortedIds, depsOf);
  return orderedIds.map((id) => byId.get(id)!);
}

/**
 * 对给定插件子集做拓扑排序（提供者在前、消费者在后），可传入 tieBreaker 保持稳定顺序。
 */
export function sortPluginsTopological(
  plugins: readonly PluginDefinition[],
  tieBreaker?: (a: string, b: string) => number
): PluginDefinition[] {
  const byId = new Map<string, PluginDefinition>();
  const providerByService = new Map<string, string>();
  for (const plugin of plugins) {
    byId.set(plugin.id, plugin);
    for (const service of plugin.provides ?? []) {
      providerByService.set(service.id, plugin.id);
    }
  }

  const ids = Array.from(byId.keys()).sort(tieBreaker ?? ((a, b) => a.localeCompare(b)));
  const depsOf = new Map<string, string[]>();
  for (const id of ids) {
    const plugin = byId.get(id)!;
    const deps: string[] = [];
    for (const key of [...(plugin.requires ?? []), ...(plugin.optionalRequires ?? [])]) {
      const owner = providerByService.get(key.id);
      if (owner !== undefined && owner !== id && !deps.includes(owner)) {
        deps.push(owner);
      }
    }
    deps.sort(tieBreaker ?? ((a, b) => a.localeCompare(b)));
    depsOf.set(id, deps);
  }

  const orderedIds = topoSortByIds(ids, depsOf);
  return orderedIds.map((id) => byId.get(id)!);
}

/**
 * 收集直接或间接强依赖 (requires) 目标插件所提供服务的全部消费者插件 ID（不含目标自身）。
 */
export function collectRequiredDependentIds(
  rootPluginId: string,
  plugins: readonly PluginDefinition[]
): string[] {
  const providerByService = new Map<string, string>();
  for (const plugin of plugins) {
    for (const service of plugin.provides ?? []) {
      providerByService.set(service.id, plugin.id);
    }
  }

  const reverseDeps = new Map<string, Set<string>>();
  for (const plugin of plugins) {
    for (const req of plugin.requires ?? []) {
      const owner = providerByService.get(req.id);
      if (owner !== undefined && owner !== plugin.id) {
        let consumers = reverseDeps.get(owner);
        if (!consumers) {
          consumers = new Set();
          reverseDeps.set(owner, consumers);
        }
        consumers.add(plugin.id);
      }
    }
  }

  const visited = new Set<string>([rootPluginId]);
  const queue: string[] = [rootPluginId];
  const dependents: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const consumerId of reverseDeps.get(current) ?? []) {
      if (!visited.has(consumerId)) {
        visited.add(consumerId);
        dependents.push(consumerId);
        queue.push(consumerId);
      }
    }
  }

  return dependents;
}
