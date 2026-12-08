import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  DialogServiceKey,
  ModelSwitcherKey,
  type SlashCommandIo
} from "../../src/contracts/services.ts";
import { ModelCatalog } from "../../src/model/model-catalog.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createDialogSelectorPlugin } from "../../src/plugins/dialog-selector.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createModelSwitcherPlugin } from "../../src/plugins/model-switcher.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";

describe("/models 独立模型切换插件 (model-switcher)", () => {
  it("ModelCatalog 支持分组列出提供商预设、校验环境变量并在运行时切换", async () => {
    let calledUrl = "";
    const mockFetch: typeof fetch = async (input) => {
      calledUrl = typeof input === "string" ? input : input.toString();
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "来自 DeepSeek" }, finish_reason: "stop" }]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const initial = new MockModelProvider(["来自 Mock"]);
    const catalog = new ModelCatalog(initial, {
      env: { DEEPSEEK_API_KEY: "ds-key-ok" },
      fetchImpl: mockFetch
    });

    const entries = catalog.listEntries();
    assert.ok(entries.some((e) => e.id === "initial" && e.active));
    assert.ok(entries.some((e) => e.id === "deepseek/deepseek-flash" && e.configured));
    assert.ok(entries.some((e) => e.id === "glm/glm-5.4" && !e.configured));

    assert.throws(() => catalog.switchModel("glm/glm-5.4"), /ZHIPU_API_KEY/);
    assert.equal(catalog.getCurrentProvider().name, initial.name);

    const switched = catalog.switchModel("deepseek/deepseek-v4-pro");
    assert.equal(switched.provider.name, "DeepSeek:deepseek-v4-pro");
    const reply = await switched.provider.complete({
      messages: [{ role: "user", content: "hi" }]
    });
    assert.equal(calledUrl, "https://api.deepseek.com/chat/completions");
    assert.equal(reply.content, "来自 DeepSeek");

    const back = catalog.switchModel("initial");
    assert.equal(back.provider, initial);
  });

  it("model-switcher 联合 dialog-selector 与 commands 支持弹窗选择与命令行切换", async () => {
    const savedZhipu = process.env["ZHIPU_API_KEY"];
    const savedAnthropic = process.env["ANTHROPIC_API_KEY"];
    const savedCredPath = process.env["LINEDA_CREDENTIALS_PATH"];
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const tempCredDir = mkdtempSync(join(tmpdir(), "lineda-cred-test-"));
    process.env["LINEDA_CREDENTIALS_PATH"] = join(tempCredDir, "credentials.json");
    process.env["ZHIPU_API_KEY"] = "zhipu-key-ok";
    delete process.env["ANTHROPIC_API_KEY"];

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createMockModelPlugin(), config: { replies: ["hi"] } },
        { plugin: createCommandsPlugin() },
        { plugin: createDialogSelectorPlugin() },
        { plugin: createModelSwitcherPlugin() }
      ]);

      const switcher = runtime.getService(ModelSwitcherKey);
      const commands = runtime.getService(CommandRegistryKey);
      const dialog = runtime.getService(DialogServiceKey);

      const logs: string[] = [];
      const io: SlashCommandIo = {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      };

      assert.equal(await commands.execute("/models", process.cwd(), io), true);
      assert.equal(dialog.isModalOpen(), true);
      const items = dialog.getRenderState?.()?.items ?? [];
      assert.ok(items.some((i) => i.isHeader && i.label === "DeepSeek"));
      assert.ok(items.some((i) => i.isHeader && i.label === "GLM"));

      // 选择未配置密钥项 -> 自动弹出 API Key 输入弹窗，填入后直接切换成功
      const unconfiguredIdx = items.findIndex((i) => i.id === "anthropic/claude-sonnet-5-5");
      assert.ok(unconfiguredIdx >= 0);
      dialog.handleSelectItem?.(unconfiguredIdx, items[unconfiguredIdx]!);
      assert.equal(dialog.isModalOpen(), true);
      assert.match(dialog.getRenderState?.()?.subtitle ?? "", /ANTHROPIC_API_KEY/);
      assert.equal(dialog.getRenderState?.()?.maskInput, true);
      for (const ch of "sk-ant-test-key-1234") {
        dialog.handleKey?.(ch, { name: ch });
      }
      dialog.handleKey?.("", { name: "return" });
      assert.equal(dialog.isModalOpen(), false);
      assert.equal(switcher.getCurrentModel().name, "Anthropic:claude-sonnet-5-5");

      // 重新打开 /models，对已配置模型按 Ctrl+K 更换 API Key 并刷新列表
      assert.equal(await commands.execute("/models", process.cwd(), io), true);
      const refreshedItems = dialog.getRenderState?.()?.items ?? [];
      const glmIdx = refreshedItems.findIndex((i) => i.id === "glm/glm-5.4");
      assert.ok(glmIdx >= 0);
      dialog.handleSelectItem?.(glmIdx, refreshedItems[glmIdx]!);
      assert.equal(dialog.isModalOpen(), true);
      const thinkingItems = dialog.getRenderState?.()?.items ?? [];
      const enabledIdx = thinkingItems.findIndex((i) => i.id === "enabled");
      assert.ok(enabledIdx >= 0);
      dialog.handleSelectItem?.(enabledIdx, thinkingItems[enabledIdx]!);
      assert.equal(dialog.isModalOpen(), false);
      assert.equal(switcher.getCurrentModel().name, "GLM:glm-5.4");
      assert.equal(switcher.getCurrentModel().thinkingLevel, "enabled");

      // 测试搜索过滤 + Ctrl+K 直接更换 GLM-5.4 的 API Key
      assert.equal(await commands.execute("/models", process.cwd(), io), true);
      for (const ch of "glm-5.4") {
        dialog.handleKey?.(ch, { name: ch });
      }
      dialog.handleKey?.("", { ctrl: true, name: "k" });
      assert.equal(dialog.isModalOpen(), true);
      assert.equal(dialog.getRenderState?.()?.isInputMode, true);
      for (const ch of "new-zhipu-key-9999") {
        dialog.handleKey?.(ch, { name: ch });
      }
      dialog.handleKey?.("", { name: "return" });
      assert.equal(switcher.getMaskedApiKey?.("ZHIPU_API_KEY"), "new...9999");
      dialog.closeModal();

      // 命令行直达切回 initial
      assert.equal(await commands.execute("/models initial", process.cwd(), io), true);
      assert.equal(switcher.getCurrentModel().name, "mock");
      assert.ok(logs.some((l) => l.includes("已切换模型")));
    } finally {
      if (savedZhipu === undefined) {
        delete process.env["ZHIPU_API_KEY"];
      } else {
        process.env["ZHIPU_API_KEY"] = savedZhipu;
      }
      if (savedAnthropic === undefined) {
        delete process.env["ANTHROPIC_API_KEY"];
      } else {
        process.env["ANTHROPIC_API_KEY"] = savedAnthropic;
      }
      if (savedCredPath === undefined) {
        delete process.env["LINEDA_CREDENTIALS_PATH"];
      } else {
        process.env["LINEDA_CREDENTIALS_PATH"] = savedCredPath;
      }
      rmSync(tempCredDir, { recursive: true, force: true });
      await runtime.shutdown();
    }
  });

  it("agent-loop 监听 model:switched 事件后立即使用新模型执行推理", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    let emitEvent: ((event: string, payload: unknown) => Promise<void>) | undefined;
    try {
      await runtime.startAll([
        { plugin: createMockModelPlugin(), config: { replies: ["旧模型回答"] } },
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createAgentLoopPlugin() },
        {
          plugin: {
            id: "test-model-emitter",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            activate(ctx) {
              emitEvent = (event, payload) => ctx.emit(event, payload);
            }
          }
        }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      const first = await runner.runTurn("第一句");
      assert.equal(first.reply, "旧模型回答");

      const nextProvider = new MockModelProvider(["新模型回答"]);
      await emitEvent!("model:switched", { provider: nextProvider, name: nextProvider.name });

      const second = await runner.runTurn("第二句");
      assert.equal(second.reply, "新模型回答");
    } finally {
      await runtime.shutdown();
    }
  });
});
