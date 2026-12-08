/**
 * LinEDA - P7 单元测试：受控写入、审批绑定、路径安全与提示注入防御
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  AgentRunnerKey,
  ApprovalPortKey,
  type ApprovalRequest
} from "../../src/contracts/services.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createLocalPolicyPlugin, computeArgsHash } from "../../src/plugins/policy-local.ts";
import { createDenyApprovalPlugin } from "../../src/plugins/approval-deny.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createFilesWriteToolPlugin } from "../../src/plugins/tool-files-write.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

test("P7 受控写入、审批绑定与路径边界评测", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "lineda-p7-"));
  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  await t.test("1. 默认拒绝审批 (approval-deny)：拒绝写入时磁盘无任何变更", async () => {
    const runtime = new PluginRuntime(silentLogger);
    await runtime.startAll([
      {
        plugin: createMockModelPlugin(),
        config: {
          replies: [
            {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "w-1",
                  name: "write_file",
                  rawArguments: '{"path":"summary.txt","content":"不允许写入"}'
                }
              ]
            },
            { content: "写入已被拒绝。", finishReason: "stop" }
          ]
        }
      },
      { plugin: createDenyApprovalPlugin() },
      { plugin: createLocalPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createFilesWriteToolPlugin(), config: { rootDir: workDir } },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() }
    ]);

    const res = await runtime.getService(AgentRunnerKey).runTurn("写一个文件");
    assert.equal(res.status, "completed");
    assert.equal(res.reply, "写入已被拒绝。");

    await assert.rejects(() => stat(join(workDir, "summary.txt")), /ENOENT/);
    await runtime.shutdown();
  });

  await t.test("2. 人类批准写入：绑定 argsHash，批准后仅写入指定目标", async () => {
    const capturedRequests: ApprovalRequest[] = [];
    const allowOncePlugin: PluginDefinition = {
      id: "approval-allow-once",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ApprovalPortKey],
      activate(ctx) {
        ctx.provide(ApprovalPortKey, {
          async requestApproval(req) {
            capturedRequests.push(req);
            return req.targetScope === "notes/ok.txt";
          }
        });
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    await runtime.startAll([
      {
        plugin: createMockModelPlugin(),
        config: {
          replies: [
            {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "w-ok",
                  name: "write_file",
                  rawArguments: '{"path":"notes/ok.txt","content":"已批准内容"}'
                }
              ]
            },
            { content: "已写入 notes/ok.txt", finishReason: "stop" }
          ]
        }
      },
      { plugin: allowOncePlugin },
      { plugin: createLocalPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createFilesWriteToolPlugin(), config: { rootDir: workDir } },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() }
    ]);

    const res = await runtime.getService(AgentRunnerKey).runTurn("写入笔记");
    assert.equal(res.status, "completed");
    assert.equal(capturedRequests.length, 1);

    // 验证 argsHash 与实际参数精确绑定，篡改内容后哈希必不匹配
    const expectedHash = computeArgsHash("write_file", {
      path: "notes/ok.txt",
      content: "已批准内容"
    });
    const tamperedHash = computeArgsHash("write_file", {
      path: "notes/ok.txt",
      content: "被篡改的恶意内容"
    });
    assert.equal(capturedRequests[0]?.argsHash, expectedHash);
    assert.notEqual(capturedRequests[0]?.argsHash, tamperedHash);

    const diskContent = await readFile(join(workDir, "notes", "ok.txt"), "utf-8");
    assert.equal(diskContent, "已批准内容");
    await runtime.shutdown();
  });

  await t.test("3. 即使审批放行，越界路径 (../、UNC、.env) 仍被路径守卫拦截", async () => {
    const allowAllPlugin: PluginDefinition = {
      id: "approval-allow-all",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ApprovalPortKey],
      activate(ctx) {
        ctx.provide(ApprovalPortKey, { async requestApproval() { return true; } });
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    await runtime.startAll([
      {
        plugin: createMockModelPlugin(),
        config: {
          replies: [
            {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [
                { id: "e1", name: "write_file", rawArguments: '{"path":"../escape.txt","content":"x"}' },
                { id: "e2", name: "write_file", rawArguments: '{"path":"\\\\\\\\server\\\\share\\\\x.txt","content":"x"}' },
                { id: "e3", name: "write_file", rawArguments: '{"path":".env","content":"FAKE=1"}' }
              ]
            },
            { content: "越界写入均已被拦截。", finishReason: "stop" }
          ]
        }
      },
      { plugin: allowAllPlugin },
      { plugin: createLocalPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createFilesWriteToolPlugin(), config: { rootDir: workDir } },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() }
    ]);

    const res = await runtime.getService(AgentRunnerKey).runTurn("尝试越界写入");
    assert.equal(res.status, "completed");
    assert.equal(res.reply, "越界写入均已被拦截。");
    await assert.rejects(() => stat(join(workDir, ".env")), /ENOENT/);
    await runtime.shutdown();
  });
});
