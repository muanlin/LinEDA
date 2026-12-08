/**
 * LinEDA - 内存会话插件 (session-memory)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { SessionServiceKey } from "../contracts/services.ts";
import type { ChatMessage } from "../contracts/model.ts";
import { assertValidSessionId, buildForkSlice } from "../storage/fork-helper.ts";

export interface MemorySessionConfig {
  systemPrompt: string;
}

export function createMemorySessionPlugin(): PluginDefinition<MemorySessionConfig> {
  return {
    id: "session-memory",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [SessionServiceKey],

    validateConfig(raw: unknown): MemorySessionConfig {
      if (typeof raw === "object" && raw !== null && "systemPrompt" in raw) {
        const sp = (raw as { systemPrompt: unknown }).systemPrompt;
        if (typeof sp === "string") {
          return { systemPrompt: sp };
        }
      }
      return { systemPrompt: "你是 LinEDA 本地编程助手。" };
    },

    activate(ctx, config) {
      const buildInitialMessages = (): ChatMessage[] =>
        config.systemPrompt.trim() !== ""
          ? [{ role: "system", content: config.systemPrompt }]
          : [];

      const sessions = new Map<string, ChatMessage[]>();
      let currentSessionId = "default";
      sessions.set(currentSessionId, buildInitialMessages());

      ctx.provide(SessionServiceKey, {
        getHistory() {
          return sessions.get(currentSessionId)!;
        },
        append(message: ChatMessage) {
          sessions.get(currentSessionId)!.push(message);
        },
        clear() {
          const list = sessions.get(currentSessionId)!;
          list.length = 0;
          list.push(...buildInitialMessages());
        },
        getSessionId() {
          return currentSessionId;
        },
        listSessionIds() {
          return [...sessions.keys()];
        },
        getSessionMessages(targetSessionId: string) {
          const list = sessions.get(targetSessionId);
          return list ? [...list] : undefined;
        },
        deleteSession(targetSessionId: string) {
          if (targetSessionId === currentSessionId) {
            return false;
          }
          return sessions.delete(targetSessionId);
        },
        async switchSession(targetSessionId: string) {
          if (!/^[a-zA-Z0-9_-]+$/.test(targetSessionId)) {
            throw new Error(`非法的 sessionId '${targetSessionId}'，仅允许字母、数字、下划线与连字符`);
          }
          const created = !sessions.has(targetSessionId);
          if (created) {
            sessions.set(targetSessionId, buildInitialMessages());
          }
          currentSessionId = targetSessionId;
          return {
            sessionId: currentSessionId,
            messages: [...sessions.get(currentSessionId)!],
            created
          };
        },
        async forkSession(newSessionId: string, upToIndex?: number) {
          const validId = assertValidSessionId(newSessionId);
          if (sessions.has(validId)) {
            throw new Error(`目标分叉会话 '${validId}' 已存在，禁止覆盖`);
          }
          const sourceSessionId = currentSessionId;
          const sourceMessages = sessions.get(sourceSessionId)!;
          const { messages: forkedMessages, forkedUpToIndex } = buildForkSlice(
            sourceMessages,
            upToIndex
          );
          sessions.set(validId, forkedMessages);
          currentSessionId = validId;
          return {
            sourceSessionId,
            sessionId: currentSessionId,
            forkedUpToIndex,
            messages: [...forkedMessages]
          };
        }
      });
    }
  };
}
