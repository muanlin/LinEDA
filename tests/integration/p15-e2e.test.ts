import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import {
  AgentRunnerKey,
  SubagentServiceKey,
  ToolExecutorKey
} from "../../src/contracts/services.ts";

const SAMPLE_PKG_SRC = resolve(process.cwd(), "examples/07-sample-npm-plugin");
const MOCK_CLI = resolve(process.cwd(), "examples/06-mock-external-agent/mock-cli-agent.mjs");

describe("P15 端到端集成测试 (内置子代理 + 外部 CLI 子代理 + npm 包插件)", () => {
  it("主 Agent 协同调度内置分叉子代理、外部 CLI 子代理与 npm 包工具并干净停机", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-p15-e2e-"));
    try {
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", private: true }));
      const pkgDest = join(dir, "node_modules", "lineda-plugin-sample-echo");
      await mkdir(pkgDest, { recursive: true });
      await cp(SAMPLE_PKG_SRC, pkgDest, { recursive: true });

      const runtime = await startFromAppConfig(
        {
          plugins: [
            {
              id: "model-mock",
              config: {
                replies: [
                  "主流程完成。",
                  "内置子代理分析完成。"
                ]
              }
            },
            { id: "mode-manager", config: { defaultMode: "plan" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "tools" },
            { id: "session-memory", config: { systemPrompt: "sys" } },
            { id: "context-basic" },
            { id: "agent-loop" },
            { id: "subagent" },
            {
              id: "subagent-external",
              config: {
                rootDir: dir,
                agents: [
                  {
                    id: "mock-ext",
                    driver: "generic-cli",
                    command: process.execPath,
                    args: [MOCK_CLI, "--mode", "ok", "--task", "{{task}}"],
                    readOnly: true
                  }
                ]
              }
            },
            { id: "plugin-manager" },
            { id: "sample-npm-echo", packageName: "lineda-plugin-sample-echo" }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      const runner = runtime.getService(AgentRunnerKey);
      const turn = await runner.runTurn("先执行主流程");
      assert.equal(turn.status, "completed");

      const subagent = runtime.getService(SubagentServiceKey);
      const builtinRes = await subagent.spawn({ task: "子任务", mode: "fork" });
      assert.equal(builtinRes.status, "completed");

      const executor = runtime.getService(ToolExecutorKey);
      const extRes = await executor.execute({
        id: "p15-ext",
        name: "spawn_subagent",
        rawArguments: JSON.stringify({ backend: "mock-ext", task: "ping" })
      });
      assert.equal(extRes.ok, true, extRes.output);
      assert.match(extRes.output, /ok-done:ping/);

      const npmRes = await executor.execute({
        id: "p15-npm",
        name: "sample_echo",
        rawArguments: '{"text":"e2e"}'
      });
      assert.equal(npmRes.ok, true, npmRes.output);
      assert.equal(npmRes.output, "[sample-npm] e2e");

      await runtime.shutdown();
      assert.equal(runtime.hasService(SubagentServiceKey), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
