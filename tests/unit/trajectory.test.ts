import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  DialogServiceKey,
  TrajectoryServiceKey,
  type SlashCommandIo
} from "../../src/contracts/services.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createDialogSelectorPlugin } from "../../src/plugins/dialog-selector.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createCalculatorToolPlugin } from "../../src/plugins/tool-calculator.ts";
import { createTrajectoryPlugin } from "../../src/plugins/trajectory.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import {
  TrajectoryRecorder,
  buildTrajectoryFromHistory
} from "../../src/storage/trajectory-recorder.ts";

describe("独立执行轨迹插件与采集器 (Trajectory)", () => {
  it("TrajectoryRecorder 完整记录 Prompt、工具调用、审批决策与分叉复制", () => {
    const rec = new TrajectoryRecorder();

    rec.onTurnStart("s1", "查看 package.json");
    rec.onStepStart("s1", 1);
    rec.onPromptBuilt("s1", {
      step: 1,
      messageCount: 3,
      systemPrompts: ["Build 模式提示"],
      toolNames: ["read_file", "run_command"]
    });
    rec.onToolStart("s1", {
      callId: "c1",
      name: "read_file",
      rawArguments: '{"path":"package.json"}'
    });
    rec.onPolicyDecision("s1", {
      toolName: "read_file",
      mode: "build",
      permissionMode: "auto-safe",
      decision: "allow"
    });
    rec.onToolEnd("s1", {
      callId: "c1",
      ok: true,
      outputPreview: '{"name":"lineda"}'
    });
    rec.onStepEnd("s1", {
      step: 1,
      replyPreview: "已读取 package.json",
      usage: { promptTokens: 120, completionTokens: 35, totalTokens: 155 }
    });
    rec.onTurnEnd("s1", "completed");

    const turns = rec.getTurns("s1");
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.status, "completed");
    assert.equal(turns[0]?.steps.length, 1);
    assert.equal(turns[0]?.steps[0]?.promptInfo?.messageCount, 3);
    assert.equal(turns[0]?.steps[0]?.tools[0]?.policy?.decision, "allow");
    assert.equal(turns[0]?.steps[0]?.usage?.promptTokens, 120);

    rec.forkSession("s1", "s1-fork");
    rec.clearSession("s1");
    assert.equal(rec.getTurns("s1").length, 0);
    assert.equal(rec.getTurns("s1-fork").length, 1);
  });

  it("buildTrajectoryFromHistory 能从持久化消息重建基础轨迹与 Token 用量", () => {
    const turns = buildTrajectoryFromHistory([
      { role: "system", content: "sys" },
      { role: "user", content: "搜索代码" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "t1", name: "grep", rawArguments: '{"pattern":"foo"}' }],
        usage: { promptTokens: 80, completionTokens: 20, totalTokens: 100 }
      },
      { role: "tool", toolCallId: "t1", content: "src/a.ts:1" },
      {
        role: "assistant",
        content: "找到 1 处匹配",
        usage: { promptTokens: 90, completionTokens: 30, totalTokens: 120 }
      }
    ]);

    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.source, "history");
    assert.equal(turns[0]?.steps.length, 2);
    assert.equal(turns[0]?.steps[0]?.tools[0]?.name, "grep");
    assert.equal(turns[0]?.steps[0]?.tools[0]?.ok, true);
    assert.equal(turns[0]?.steps[0]?.usage?.totalTokens, 100);
    assert.equal(turns[0]?.steps[1]?.usage?.totalTokens, 120);
  });

  it("trajectory 插件端到端采集工具与审批轨迹，并支持弹窗钻取与纯文本输出", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createMockModelPlugin(),
          config: {
            replies: [
              {
                content: "",
                toolCalls: [{ id: "tc_calc", name: "calculator", rawArguments: '{"op":"add","a":2,"b":3}' }]
              },
              "2+3=5"
            ]
          }
        },
        { plugin: createModeManagerPlugin() },
        { plugin: createModePolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createCalculatorToolPlugin() },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "sys" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createAgentLoopPlugin() },
        { plugin: createCommandsPlugin() },
        { plugin: createDialogSelectorPlugin() },
        { plugin: createTrajectoryPlugin() }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      const trajectory = runtime.getService(TrajectoryServiceKey);
      const commands = runtime.getService(CommandRegistryKey);
      const dialog = runtime.getService(DialogServiceKey);

      const res = await runner.runTurn("算 2+3");
      assert.equal(res.reply, "2+3=5");

      const turns = trajectory.getTurns();
      assert.equal(turns.length, 1);
      assert.equal(turns[0]?.steps.length, 2);
      assert.equal(turns[0]?.steps[0]?.tools[0]?.name, "calculator");
      assert.equal(turns[0]?.steps[0]?.tools[0]?.policy?.decision, "allow");

      const logs: string[] = [];
      const io: SlashCommandIo = {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      };

      // 通过 /trajectory 打开弹窗并钻取二级详情
      assert.equal(await commands.execute("/trajectory", process.cwd(), io), true);
      assert.equal(dialog.isModalOpen(), true);
      const firstItem = dialog.getRenderState?.()?.items[0];
      assert.ok(firstItem);
      dialog.handleSelectItem?.(0, firstItem);
      assert.equal(dialog.getRenderState?.()?.canGoBack, true);
      assert.ok(dialog.getRenderState?.()?.lines?.some((l) => l.includes("提示词 (Prompt)")));
      dialog.closeModal();

      // 无弹窗场景下的纯文本输出
      const cliRuntime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      try {
        await cliRuntime.startAll([
          { plugin: createMemorySessionPlugin(), config: { systemPrompt: "sys" } },
          { plugin: createCommandsPlugin() },
          { plugin: createTrajectoryPlugin() }
        ]);
        const cliLogs: string[] = [];
        await cliRuntime.getService(CommandRegistryKey).execute("/trace", process.cwd(), {
          info: (m) => cliLogs.push(m),
          warn: (m) => cliLogs.push(m),
          error: (m) => cliLogs.push(m),
          raw: (m) => cliLogs.push(m)
        });
        assert.ok(cliLogs.some((l) => l.includes("暂无执行轨迹记录")));
      } finally {
        await cliRuntime.shutdown();
      }
    } finally {
      await runtime.shutdown();
    }
  });
});
