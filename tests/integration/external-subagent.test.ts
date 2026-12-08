import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  ApprovalPortKey,
  ModeServiceKey,
  ModelProviderKey,
  PermissionServiceKey,
  ToolExecutorKey
} from "../../src/contracts/services.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createSubagentPlugin } from "../../src/plugins/subagent.ts";
import { createExternalSubagentPlugin } from "../../src/plugins/subagent-external.ts";

const MOCK_CLI = resolve(process.cwd(), "examples/06-mock-external-agent/mock-cli-agent.mjs");

function createDummyModelPlugin(): PluginDefinition {
  return {
    id: "dummy-model",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],
    activate(ctx) {
      ctx.provide(ModelProviderKey, {
        name: "dummy",
        async complete() {
          return { content: "ok", finishReason: "stop" };
        }
      });
    }
  };
}

describe("P15-2 外部编码 Agent 子代理接入 (subagent-external)", () => {
  it("1. 端到端调用外部 Mock CLI 并解析 JSON 结果与 usage", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createDummyModelPlugin() },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createModeManagerPlugin(), config: { defaultMode: "build" } },
        { plugin: createModePolicyPlugin(), config: { rootDir: process.cwd(), requireApprovalInBuild: false } },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin() },
        {
          plugin: createExternalSubagentPlugin(),
          config: {
            rootDir: process.cwd(),
            agents: [
              {
                id: "mock-codex",
                driver: "codex",
                command: process.execPath,
                args: [MOCK_CLI, "--mode", "json", "--task", "{{task}}"]
              }
            ]
          }
        }
      ]);

      const executor = runtime.getService(ToolExecutorKey);
      const res = await executor.execute({
        id: "ext-1",
        name: "spawn_subagent",
        rawArguments: JSON.stringify({ backend: "mock-codex", task: "analyze $(whoami)" })
      });
      assert.equal(res.ok, true, res.output);
      const parsed = JSON.parse(res.output) as {
        status: string;
        reply: string;
        backend: string;
      };
      assert.equal(parsed.status, "completed");
      assert.equal(parsed.backend, "mock-codex");
      assert.equal(parsed.reply, "json-done:analyze $(whoami)");
    } finally {
      await runtime.shutdown();
    }
  });

  it("2. 环境变量清洗隔离：剥离 SECRET_TOKEN，仅透传白名单变量", async () => {
    const prevSecret = process.env["SECRET_TOKEN"];
    const prevAllowed = process.env["ALLOWED_MOCK_KEY"];
    process.env["SECRET_TOKEN"] = "top-secret-value";
    process.env["ALLOWED_MOCK_KEY"] = "safe-value";

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createDummyModelPlugin() },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createModeManagerPlugin(), config: { defaultMode: "build" } },
        { plugin: createModePolicyPlugin(), config: { rootDir: process.cwd(), requireApprovalInBuild: false } },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin() },
        {
          plugin: createExternalSubagentPlugin(),
          config: {
            rootDir: process.cwd(),
            agents: [
              {
                id: "mock-env",
                driver: "generic-cli",
                command: process.execPath,
                args: [MOCK_CLI, "--mode", "env", "--task", "{{task}}"],
                extraEnvKeys: ["ALLOWED_MOCK_KEY"]
              }
            ]
          }
        }
      ]);

      const res = await runtime.getService(ToolExecutorKey).execute({
        id: "ext-env",
        name: "spawn_subagent",
        rawArguments: JSON.stringify({ backend: "mock-env", task: "check" })
      });
      assert.equal(res.ok, true, res.output);
      const parsed = JSON.parse(res.output) as { reply: string };
      assert.equal(parsed.reply, "SECRET=NONE|ALLOWED=safe-value");
    } finally {
      if (prevSecret === undefined) delete process.env["SECRET_TOKEN"];
      else process.env["SECRET_TOKEN"] = prevSecret;
      if (prevAllowed === undefined) delete process.env["ALLOWED_MOCK_KEY"];
      else process.env["ALLOWED_MOCK_KEY"] = prevAllowed;
      await runtime.shutdown();
    }
  });

  it("3. 路径越界拦截与超时/取消保护", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createDummyModelPlugin() },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createModeManagerPlugin(), config: { defaultMode: "build" } },
        { plugin: createModePolicyPlugin(), config: { rootDir: process.cwd(), requireApprovalInBuild: false } },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin() },
        {
          plugin: createExternalSubagentPlugin(),
          config: {
            rootDir: process.cwd(),
            agents: [
              {
                id: "mock-slow",
                driver: "generic-cli",
                command: process.execPath,
                args: [MOCK_CLI, "--mode", "slow"],
                timeoutMs: 120
              }
            ]
          }
        }
      ]);

      const executor = runtime.getService(ToolExecutorKey);
      const escapeRes = await executor.execute({
        id: "ext-esc",
        name: "spawn_subagent",
        rawArguments: JSON.stringify({ backend: "mock-slow", task: "x", cwd: "../outside" })
      });
      const escapeParsed = JSON.parse(escapeRes.output) as { status: string; error?: string };
      assert.equal(escapeParsed.status, "failed");
      assert.match(escapeParsed.error ?? "", /越界|不存在|权限拒绝/);

      const timeoutRes = await executor.execute({
        id: "ext-timeout",
        name: "spawn_subagent",
        rawArguments: JSON.stringify({ backend: "mock-slow", task: "x" })
      });
      const timeoutParsed = JSON.parse(timeoutRes.output) as { status: string; error?: string };
      assert.equal(timeoutParsed.status, "failed");
      assert.match(timeoutParsed.error ?? "", /超时/);
    } finally {
      await runtime.shutdown();
    }
  });

  it("4. Plan 模式拦截非只读外部后端，Build + ask 模式触发 ApprovalPort 审批", async () => {
    let approvalCalls = 0;
    let nextApprove = false;
    const approvalPlugin: PluginDefinition = {
      id: "mock-approval",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ApprovalPortKey],
      activate(ctx) {
        ctx.provide(ApprovalPortKey, {
          async requestApproval() {
            approvalCalls += 1;
            return nextApprove;
          }
        });
      }
    };

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createDummyModelPlugin() },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createModeManagerPlugin(), config: { defaultMode: "plan" } },
        { plugin: approvalPlugin },
        { plugin: createModePolicyPlugin(), config: { rootDir: process.cwd(), requireApprovalInBuild: true } },
        { plugin: createToolsPlugin() },
        { plugin: createSubagentPlugin() },
        {
          plugin: createExternalSubagentPlugin(),
          config: {
            rootDir: process.cwd(),
            agents: [
              {
                id: "mock-claude",
                driver: "claude-code",
                command: process.execPath,
                args: [MOCK_CLI, "--mode", "ok", "--task", "{{task}}"]
              }
            ]
          }
        }
      ]);

      const executor = runtime.getService(ToolExecutorKey);
      const mode = runtime.getService(ModeServiceKey);

      const planDenied = await executor.execute({
        id: "ext-plan",
        name: "spawn_subagent",
        rawArguments: JSON.stringify({ backend: "mock-claude", task: "edit" })
      });
      assert.equal(planDenied.ok, false);
      assert.match(planDenied.output, /Plan 只读模式/);

      mode.setMode("build");
      runtime.getService(PermissionServiceKey).setPermissionMode("ask");
      nextApprove = false;
      const askDenied = await executor.execute({
        id: "ext-ask-deny",
        name: "spawn_subagent",
        rawArguments: JSON.stringify({ backend: "mock-claude", task: "edit" })
      });
      assert.equal(askDenied.ok, false);
      assert.equal(approvalCalls, 1);

      nextApprove = true;
      const askAllowed = await executor.execute({
        id: "ext-ask-allow",
        name: "spawn_subagent",
        rawArguments: JSON.stringify({ backend: "mock-claude", task: "edit" })
      });
      assert.equal(askAllowed.ok, true);
      assert.equal(approvalCalls, 2);
    } finally {
      await runtime.shutdown();
    }
  });
});
