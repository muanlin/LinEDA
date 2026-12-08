/**
 * LinEDA - P9 端到端完整验收场景测试
 *
 * 复现 README 第一版完整场景：
 * 限定工作目录内检索 -> 读取示例文本 -> 回答并批准写入总结 -> 停机重启恢复历史 -> 验证可替换配置
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  AgentRunnerKey,
  ApprovalPortKey,
  SessionServiceKey
} from "../../src/contracts/services.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createLocalPolicyPlugin } from "../../src/plugins/policy-local.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createFilesReadToolPlugin } from "../../src/plugins/tool-files-read.ts";
import { createFilesWriteToolPlugin } from "../../src/plugins/tool-files-write.ts";
import { createJsonlSessionPlugin } from "../../src/plugins/storage-jsonl.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

test("P9 第一版完整场景端到端测试", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "lineda-p9-work-"));
  const sessionDir = await mkdtemp(join(tmpdir(), "lineda-p9-sess-"));
  await writeFile(join(workDir, "guide.txt"), "LinEDA 核心原则：一切皆插件。", "utf-8");

  try {
    const approveSummaryPlugin: PluginDefinition = {
      id: "approval-summary",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ApprovalPortKey],
      activate(ctx) {
        ctx.provide(ApprovalPortKey, {
          async requestApproval(req) {
            return req.targetScope === "summary.md";
          }
        });
      }
    };

    // 第一阶段：启动 -> 列举文件 -> 读取 guide.txt -> 批准写入 summary.md -> 停机
    const rt1 = new PluginRuntime(silentLogger);
    await rt1.startAll([
      {
        plugin: createMockModelPlugin(),
        config: {
          replies: [
            {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [{ id: "step-1", name: "list_files", rawArguments: "{}" }]
            },
            {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [{ id: "step-2", name: "read_file", rawArguments: '{"path":"guide.txt"}' }]
            },
            {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "step-3",
                  name: "write_file",
                  rawArguments: '{"path":"summary.md","content":"总结：LinEDA 采用一切皆插件架构。"}'
                }
              ]
            },
            {
              content: "已阅读 guide.txt 并经批准写入 summary.md。",
              finishReason: "stop"
            }
          ]
        }
      },
      { plugin: approveSummaryPlugin },
      { plugin: createLocalPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createFilesReadToolPlugin(), config: { rootDir: workDir } },
      { plugin: createFilesWriteToolPlugin(), config: { rootDir: workDir } },
      {
        plugin: createJsonlSessionPlugin(),
        config: { dir: sessionDir, sessionId: "p9-demo", systemPrompt: "系统" }
      },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() }
    ]);

    const res = await rt1
      .getService(AgentRunnerKey)
      .runTurn("请查看目录并读取 guide.txt，然后把总结写入 summary.md");

    assert.equal(res.status, "completed");
    assert.equal(res.steps, 4);
    assert.equal(res.toolCallsExecuted, 3);
    assert.equal(
      await readFile(join(workDir, "summary.md"), "utf-8"),
      "总结：LinEDA 采用一切皆插件架构。"
    );
    await rt1.shutdown();

    // 第二阶段：模拟重启，恢复同一会话并确认历史完整保留
    const rt2 = new PluginRuntime(silentLogger);
    await rt2.startAll([
      { plugin: createMockModelPlugin(), config: { replies: ["第二阶段重启恢复成功"] } },
      { plugin: approveSummaryPlugin },
      { plugin: createLocalPolicyPlugin() },
      { plugin: createToolsPlugin() },
      {
        plugin: createJsonlSessionPlugin(),
        config: { dir: sessionDir, sessionId: "p9-demo", systemPrompt: "系统" }
      },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() }
    ]);

    const restoredHistory = rt2.getService(SessionServiceKey).getHistory();
    assert.ok(restoredHistory.some((m) => m.content.includes("guide.txt")));
    assert.ok(restoredHistory.some((m) => m.content.includes("summary.md")));

    const res2 = await rt2.getService(AgentRunnerKey).runTurn("确认恢复");
    assert.equal(res2.reply, "第二阶段重启恢复成功");
    await rt2.shutdown();
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await rm(sessionDir, { recursive: true, force: true });
  }
});
