/**
 * LinEDA - JSONL 持久化会话插件 (storage-jsonl)
 *
 * 与 session-memory 提供完全相同的 SessionServiceKey，可无缝替换。
 */

import { randomBytes } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { SessionServiceKey } from "../contracts/services.ts";
import type { ChatMessage } from "../contracts/model.ts";
import { JsonlSessionStore } from "../storage/jsonl-store.ts";
import { assertValidSessionId, buildForkSlice } from "../storage/fork-helper.ts";

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

function createFreshSessionId(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `session-${stamp}-${randomBytes(2).toString("hex")}`;
}

export interface JsonlSessionConfig {
  dir: string;
  sessionId: string;
  systemPrompt: string;
}

async function recoverAndPersistSession(
  store: JsonlSessionStore,
  sessionId: string,
  logger: { warn(message: string): void }
): Promise<{ messages: ChatMessage[]; persistedCount: number }> {
  const report = await store.recover();
  let persistedCount = report.messages.length - report.unfinishedToolCallsRecovered;

  if (report.truncatedTail) {
    logger.warn(`检测到会话 '${sessionId}' 尾部存在未完整写入的半行，已安全忽略`);
  }
  if (report.unfinishedToolCallsRecovered > 0) {
    logger.warn(
      `恢复时发现 ${report.unfinishedToolCallsRecovered} 个未完成工具调用，已标记效果未知`
    );
    // 合成结果必须落盘，否则下次恢复时若历史已继续推进，未配对的 toolCalls 将无法再被补齐。
    for (const msg of report.messages.slice(persistedCount)) {
      await store.appendMessage(msg);
    }
    await store.flush();
    persistedCount = report.messages.length;
  }

  return {
    messages: [...report.messages],
    persistedCount
  };
}

export function createJsonlSessionPlugin(): PluginDefinition<JsonlSessionConfig> {
  return {
    id: "storage-jsonl",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [SessionServiceKey],

    validateConfig(raw: unknown): JsonlSessionConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const dir =
        typeof r["dir"] === "string" && r["dir"].trim() !== ""
          ? resolve(r["dir"])
          : resolve(process.cwd(), ".lineda", "sessions");
      const sessionId =
        typeof r["sessionId"] === "string" && r["sessionId"].trim() !== ""
          ? r["sessionId"]
          : createFreshSessionId();
      const systemPrompt =
        typeof r["systemPrompt"] === "string"
          ? r["systemPrompt"]
          : "你是 LinEDA 本地编程助手。";
      return { dir, sessionId, systemPrompt };
    },

    async activate(ctx, config) {
      let currentSessionId = config.sessionId;
      let store = new JsonlSessionStore(config.dir, currentSessionId);
      const initial = await recoverAndPersistSession(store, currentSessionId, ctx.logger);
      const messages: ChatMessage[] = initial.messages;
      let persistedCount = initial.persistedCount;

      const seedSystemPrompt = (): void => {
        if (messages.length === 0 && config.systemPrompt.trim() !== "") {
          messages.push({ role: "system", content: config.systemPrompt });
        }
      };

      // 仅在内存中预置 systemPrompt，直到出现首条真实对话消息时再懒落盘，避免空会话产生冗余文件
      seedSystemPrompt();

      ctx.onDispose(async () => {
        await store.flush();
      });

      ctx.provide(SessionServiceKey, {
        getHistory() {
          return messages;
        },
        append(message: ChatMessage) {
          messages.push(message);
          const toPersist = messages.slice(persistedCount);
          persistedCount = messages.length;
          const activeStore = store;
          for (const msg of toPersist) {
            void activeStore.appendMessage(msg).catch((err: unknown) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              ctx.logger.error(`JSONL 追加写入失败: ${errMsg}`);
            });
          }
        },
        clear() {
          messages.length = 0;
          persistedCount = 0;
          const activeStore = store;
          seedSystemPrompt();
          void activeStore.clear().catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            ctx.logger.error(`JSONL 清空失败: ${msg}`);
          });
        },
        getSessionId() {
          return currentSessionId;
        },
        getStorageDir() {
          return config.dir;
        },
        async listSessionIds() {
          try {
            const entries = await readdir(config.dir, { withFileTypes: true });
            const ids = entries
              .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
              .map((e) => e.name.slice(0, -".jsonl".length))
              .filter((id) => SESSION_ID_PATTERN.test(id));
            return [...new Set([currentSessionId, ...ids])];
          } catch (err: unknown) {
            if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
              return [currentSessionId];
            }
            throw err;
          }
        },
        async getSessionMessages(targetSessionId: string) {
          if (targetSessionId === currentSessionId) {
            return [...messages];
          }
          const targetReport = await new JsonlSessionStore(config.dir, targetSessionId).recover();
          return targetReport.messages.length > 0 ? targetReport.messages : undefined;
        },
        async deleteSession(targetSessionId: string) {
          const validId = assertValidSessionId(targetSessionId);
          if (validId === currentSessionId) {
            return false;
          }
          try {
            await unlink(resolve(config.dir, `${validId}.jsonl`));
            return true;
          } catch (err: unknown) {
            if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
              return false;
            }
            throw err;
          }
        },
        async switchSession(targetSessionId: string) {
          await store.flush();
          const nextStore = new JsonlSessionStore(config.dir, targetSessionId);
          const recovered = await recoverAndPersistSession(nextStore, targetSessionId, ctx.logger);
          const created = recovered.messages.length === 0;

          store = nextStore;
          currentSessionId = targetSessionId;
          messages.length = 0;
          messages.push(...recovered.messages);
          persistedCount = recovered.persistedCount;
          seedSystemPrompt();

          return {
            sessionId: currentSessionId,
            messages: [...messages],
            created
          };
        },
        async forkSession(newSessionId: string, upToIndex?: number) {
          await store.flush();
          const validId = assertValidSessionId(newSessionId);
          const nextStore = new JsonlSessionStore(config.dir, validId);
          const existing = await nextStore.recover();
          if (existing.messages.length > 0) {
            throw new Error(`目标分叉会话 '${validId}' 已存在，禁止覆盖`);
          }

          const sourceSessionId = currentSessionId;
          const { messages: forkedMessages, forkedUpToIndex } = buildForkSlice(messages, upToIndex);

          const hasNonSystem = forkedMessages.some((m) => m.role !== "system");
          if (hasNonSystem) {
            for (const msg of forkedMessages) {
              await nextStore.appendMessage(msg);
            }
            await nextStore.flush();
          }

          store = nextStore;
          currentSessionId = validId;
          messages.length = 0;
          messages.push(...forkedMessages);
          persistedCount = hasNonSystem ? forkedMessages.length : 0;

          return {
            sourceSessionId,
            sessionId: currentSessionId,
            forkedUpToIndex,
            messages: [...messages]
          };
        }
      });
    }
  };
}
