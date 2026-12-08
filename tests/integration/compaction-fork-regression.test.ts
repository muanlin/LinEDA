import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "../../src/contracts/model.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  AgentRunnerKey,
  ApprovalPortKey,
  CompactionServiceKey,
  ContextBuilderKey,
  SessionManagerKey,
  SessionServiceKey
} from "../../src/contracts/services.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createCompactionBasicPlugin } from "../../src/plugins/compaction-basic.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createSessionManagerPlugin } from "../../src/plugins/session-manager.ts";
import { createJsonlSessionPlugin } from "../../src/plugins/storage-jsonl.ts";
import { createFilesReadToolPlugin } from "../../src/plugins/tool-files-read.ts";
import { createFilesWriteToolPlugin } from "../../src/plugins/tool-files-write.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

/** 校验消息序列中所有 tool 调用与结果严格成对，绝无孤立 tool 消息或未闭合 toolCalls */
function assertPairedToolHistory(messages: readonly ChatMessage[]): void {
  const pendingIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      assert.equal(pendingIds.size, 0, "上一批 toolCalls 必须在下一条 assistant 前全部闭合");
      for (const tc of msg.toolCalls) {
        pendingIds.add(tc.id);
      }
      continue;
    }
    if (msg.role === "tool") {
      assert.ok(msg.toolCallId, "tool 消息必须携带 toolCallId");
      assert.ok(pendingIds.has(msg.toolCallId), `出现孤立 tool 消息: ${msg.toolCallId}`);
      pendingIds.delete(msg.toolCallId);
      continue;
    }
    if (msg.role === "user" || msg.role === "assistant") {
      assert.equal(pendingIds.size, 0, "非 tool 消息出现前不得遗留未配对 toolCalls");
    }
  }
  assert.equal(pendingIds.size, 0, "投影历史尾部不得遗留未配对 toolCalls");
}

describe("P19 长程回归：多轮 /compact 与 /fork 工具配对及事实保留", () => {
  it("连续两次压缩并分叉（含未闭合 toolCalls 切点）后仍保持历史配对完整与关键事实可继续对话", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-p19-compact-fork-"));
    const sessionDir = join(dir, "sessions");
    const runtime = new PluginRuntime(silentLogger);

    const approveAllPlugin: PluginDefinition = {
      id: "approve-all",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ApprovalPortKey],
      activate(ctx) {
        ctx.provide(ApprovalPortKey, {
          async requestApproval() {
            return true;
          }
        });
      }
    };

    try {
      await runtime.startAll([
        {
          plugin: createMockModelPlugin(),
          config: {
            replies: [
              // 第 1 轮：写入核心模块 auth-core.ts
              {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "tc-1",
                    name: "write_file",
                    rawArguments: '{"path":"auth-core.ts","content":"export const TOKEN_TTL = 3600;\\n"}'
                  }
                ]
              },
              "已创建 auth-core.ts，令牌有效期设为 3600。",
              // 第 2 轮：读取校验
              {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [{ id: "tc-2", name: "read_file", rawArguments: '{"path":"auth-core.ts"}' }]
              },
              "已核对 auth-core.ts 中的 TOKEN_TTL 为 3600。",
              // 第 3 轮（第 1 次 /compact LLM 摘要）
              "- 目标: 维护 auth-core.ts\n- 事实: TOKEN_TTL = 3600",
              // 第 4 轮：继续追加功能文件 rate-limit.ts
              {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "tc-3",
                    name: "write_file",
                    rawArguments: '{"path":"rate-limit.ts","content":"export const MAX_RPM = 120;\\n"}'
                  }
                ]
              },
              "已创建 rate-limit.ts，限流阈值 MAX_RPM 为 120。",
              // 第 5 轮：再次读取
              {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [{ id: "tc-4", name: "read_file", rawArguments: '{"path":"rate-limit.ts"}' }]
              },
              "已核对 rate-limit.ts 中的 MAX_RPM 为 120。",
              // 第 6 轮（第 2 次 /compact LLM 摘要）
              "- 目标: 维护 auth-core.ts 与 rate-limit.ts\n- 事实: TOKEN_TTL = 3600, MAX_RPM = 120",
              // 第 7 轮（分叉新会话继续执行）
              "分叉会话已承接上下文并继续完成校验。"
            ]
          }
        },
        { plugin: approveAllPlugin },
        { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "ask" } },
        { plugin: createModePolicyPlugin(), config: { rootDir: dir, requireApprovalInBuild: true } },
        { plugin: createToolsPlugin() },
        { plugin: createFilesReadToolPlugin(), config: { rootDir: dir } },
        { plugin: createFilesWriteToolPlugin(), config: { rootDir: dir } },
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: sessionDir, sessionId: "long-main", systemPrompt: "系统提示" }
        },
        { plugin: createSessionManagerPlugin(), config: { dir: sessionDir } },
        { plugin: createBasicContextPlugin() },
        {
          plugin: createCompactionBasicPlugin(),
          config: { maxContextTokens: 100_000, preserveRecentGroups: 1, enableLlmSummary: true }
        },
        { plugin: createAgentLoopPlugin(), config: { rootDir: dir } }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const manager = runtime.getService(SessionManagerKey);
      const compaction = runtime.getService(CompactionServiceKey);
      const contextBuilder = runtime.getService(ContextBuilderKey);

      await runner.runTurn("创建 auth-core.ts");
      await runner.runTurn("读取 auth-core.ts");
      const rawCountAfterTurn2 = session.getHistory().length;

      const c1 = await compaction.compact({ force: true, instructions: "保留 auth-core.ts 与 TOKEN_TTL" });
      assert.equal(c1.compacted, true);
      assert.equal(session.getHistory().length, rawCountAfterTurn2, "第 1 次压缩绝不篡改原始历史");

      const projected1 = contextBuilder.buildMessages(session.getHistory());
      assertPairedToolHistory(projected1);
      assert.ok(projected1.some((m) => m.content.includes("TOKEN_TTL = 3600")));

      await runner.runTurn("创建 rate-limit.ts");
      await runner.runTurn("读取 rate-limit.ts");
      const rawHistoryBeforeC2 = [...session.getHistory()];

      const c2 = await compaction.compact({ force: true, instructions: "保留两个文件路径与参数" });
      assert.equal(c2.compacted, true);
      assert.equal(session.getHistory().length, rawHistoryBeforeC2.length, "第 2 次压缩绝不篡改原始历史");

      const projected2 = contextBuilder.buildMessages(session.getHistory());
      assertPairedToolHistory(projected2);
      assert.ok(projected2.some((m) => m.content.includes("auth-core.ts")));
      assert.ok(projected2.some((m) => m.content.includes("MAX_RPM = 120")));

      // 从原始历史中正好落在 assistant.toolCalls 后一条的位置分叉（未包含对应 tool 结果）
      const fullHistory = session.getHistory();
      const toolAssistantIdx = fullHistory.findIndex(
        (m) => m.role === "assistant" && (m.toolCalls?.length ?? 0) > 0
      );
      assert.ok(toolAssistantIdx > 0);

      const forked = await manager.forkSession!({
        upToIndex: toolAssistantIdx,
        newSessionId: "long-branch"
      });
      assert.equal(forked.sessionId, "long-branch");
      assertPairedToolHistory(forked.messages);

      // 分叉后新会话继续对话，不受父会话压缩水位干扰且不污染父会话
      const branchTurn = await runner.runTurn("在分叉分支继续执行");
      assert.equal(branchTurn.status, "completed");
      assert.equal(branchTurn.reply, "分叉会话已承接上下文并继续完成校验。");

      const parentMessages = await session.getSessionMessages!("long-main");
      assert.equal(parentMessages?.length, rawHistoryBeforeC2.length);
      assert.ok(
        (await readFile(join(dir, "rate-limit.ts"), "utf-8")).includes("MAX_RPM = 120")
      );
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
