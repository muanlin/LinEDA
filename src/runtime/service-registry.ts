/**
 * LinEDA - 运行时单值服务注册表 (RuntimeServiceRegistry)
 *
 * 维护 ServiceKey 到唯一提供者插件及实现的映射，提供所有权校验与幂等注销。
 */

import type { Disposer, ServiceKey } from "../contracts/plugin.ts";

export interface ServiceRecord {
  ownerId: string;
  implementation: unknown;
}

export class RuntimeServiceRegistry {
  private readonly records = new Map<string, ServiceRecord>();

  has(serviceId: string): boolean {
    return this.records.has(serviceId);
  }

  get<T>(key: ServiceKey<T>): T {
    const record = this.records.get(key.id);
    if (!record) {
      throw new Error(`服务 '${key.id}' 尚未注册`);
    }
    return record.implementation as T;
  }

  getOwner(serviceId: string): string | undefined {
    return this.records.get(serviceId)?.ownerId;
  }

  register<T>(key: ServiceKey<T>, ownerId: string, implementation: T): Disposer {
    if (this.records.has(key.id)) {
      const existing = this.records.get(key.id)!;
      throw new Error(`服务 '${key.id}' 已被 '${existing.ownerId}' 占用，单值服务禁止重复提供`);
    }
    this.records.set(key.id, { ownerId, implementation });

    let disposed = false;
    return () => {
      if (disposed) {
        return;
      }
      disposed = true;
      const current = this.records.get(key.id);
      if (current && current.ownerId === ownerId && current.implementation === implementation) {
        this.records.delete(key.id);
      }
    };
  }

  list(): Array<{ serviceId: string; ownerId: string }> {
    return Array.from(this.records.entries()).map(([serviceId, record]) => ({
      serviceId,
      ownerId: record.ownerId
    }));
  }

  listIdsByOwner(ownerId: string): string[] {
    const ids: string[] = [];
    for (const [serviceId, record] of this.records.entries()) {
      if (record.ownerId === ownerId) {
        ids.push(serviceId);
      }
    }
    return ids;
  }
}
