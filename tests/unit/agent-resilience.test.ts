/**
 * LinEDA - Agent 韧性、动态模型上下文压缩、复杂任务预算与残缺文件保护单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import type { ModelProvider, ModelRequest, ModelResponse } from "../../src/contracts/model.ts";
import {
  AgentRunnerKey,
  CompactionServiceKey,
  ContextBuilderKey,
  ModelProviderKey,
  PolicyServiceKey,
  SessionServiceKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { BUILTIN_MODEL_PRESETS } from "../../src/model/model-catalog.ts";
import {
  computeDynamicContextBudget,
  resolveModelContextSpecs
} from "../../src/model/model-specs.ts";
import { createCompactionBasicPlugin } from "../../src/plugins/compaction-basic.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createWriteFileTool } from "../../src/tools/files-write.ts";
import {
  atomicWriteTextFile,
  extractPartialWriteCall,
  FILE_BACKUPS_REL_DIR,
  INTERRUPTED_WRITES_REL_DIR,
  validateWriteIntegrity
} from "../../src/tools/atomic-write.ts";

function makeSilentRuntime(): PluginRuntime {
  return new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
}

test("1. 内置模型官方上下文窗口规格与动态压缩预算随模型切换实时更新", async () => {
  const byId = new Map(BUILTIN_MODEL_PRESETS.map((p) => [p.id, p]));
  assert.equal(byId.get("xfyun/spark-x2.6-4b")?.contextWindow, 1_000_000);
  assert.equal(byId.get("xfyun/xopqwen36v35b")?.contextWindow, 262_144);
  assert.equal(byId.get("glm/glm-5.4")?.contextWindow, 1_000_000);
  assert.equal(byId.get("glm/glm-4.7")?.contextWindow, 200_000);
  assert.equal(byId.get("glm/glm-4.7-flash")?.contextWindow, 131_072);
  assert.equal(byId.get("deepseek/deepseek-v4-pro")?.contextWindow, 1_000_000);
  assert.equal(byId.get("anthropic/claude-sonnet-5-5")?.contextWindow, 1_000_000);

  // 小模型自动推断 32K 窗口并提前至 0.75 压缩
  const smallSpec = resolveModelContextSpecs("local:qwen2.5-3b-instruct");
  assert.equal(smallSpec.contextWindow, 32_768);
  const smallBudget = computeDynamicContextBudget(smallSpec);
  assert.equal(smallBudget.thresholdRatio, 0.75);
  assert.ok(smallBudget.compactTriggerTokens < 25_000);

  // 动态切换模型时，compaction-basic 与 context-basic 实时感知新窗口
  const bigModel: ModelProvider = {
    name: "GLM:glm-5.4",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    async complete(): Promise<ModelResponse> {
      return { content: "summary", finishReason: "stop" };
    }
  };
  const tinyModel: ModelProvider = {
    name: "Local:tiny-3b",
    contextWindow: 8_192,
    maxOutputTokens: 2_048,
    async complete(): Promise<ModelResponse> {
      return { content: "summary", finishReason: "stop" };
    }
  };

  let emitSwitch: ((p: ModelProvider) => Promise<void>) | undefined;
  const modelPlugin: PluginDefinition = {
    id: "test-model-switchable",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],
    activate(ctx) {
      ctx.provide(ModelProviderKey, bigModel);
      emitSwitch = async (next) => {
        await ctx.emit("model:switched", { provider: next, name: next.name });
      };
    }
  };

  const runtime = makeSilentRuntime();
  await runtime.startAll([
    { plugin: modelPlugin },
    { plugin: createMemorySessionPlugin(), config: { systemPrompt: "sys" } },
    { plugin: createCompactionBasicPlugin() },
    { plugin: createBasicContextPlugin() }
  ]);

  const session = runtime.getService(SessionServiceKey);
  const compaction = runtime.getService(CompactionServiceKey);
  const contextBuilder = runtime.getService(ContextBuilderKey);

  // 写入 ~6000 tokens 历史（约 24000 英文字符）
  for (let i = 0; i < 6; i += 1) {
    session.append({ role: "user", content: `U${i}: ` + "a".repeat(2000) });
    session.append({ role: "assistant", content: `A${i}: ` + "b".repeat(2000) });
  }

  const pBig = compaction.evaluatePressure(session.getHistory());
  assert.ok(pBig.maxContextTokens > 900_000, `1M 模型可用窗口应 > 900K，实际 ${pBig.maxContextTokens}`);
  assert.equal(pBig.needsCompaction, false);

  // 热切换到 8K 小模型后，同一段历史立即触发压缩判定
  await emitSwitch!(tinyModel);
  const pTiny = compaction.evaluatePressure(session.getHistory());
  assert.ok(pTiny.maxContextTokens < 8_192, `8K 模型可用窗口应 < 8192，实际 ${pTiny.maxContextTokens}`);
  assert.equal(pTiny.needsCompaction, true);

  // 切回 1M 模型后，context-basic 保留超过旧 24 条消息上限的完整历史
  await emitSwitch!(bigModel);
  for (let i = 0; i < 20; i += 1) {
    session.append({ role: "user", content: `step ${i}` });
    session.append({ role: "assistant", content: `ok ${i}` });
  }
  const built = contextBuilder.buildMessages(session.getHistory());
  assert.ok(built.length > 30, `1M 模型上下文不应再被旧 24 条消息截断，实际保留 ${built.length} 条`);

  await runtime.shutdown();
});

test("2. 默认 Build 模式：policy-mode 未装配 mode-manager 时默认按 build 模式处理", async () => {
  const runtime = makeSilentRuntime();
  await runtime.startAll([{ plugin: createModePolicyPlugin() }]);
  const policy = runtime.getService(PolicyServiceKey);
  const res = await policy.evaluate("write_file", { path: "demo.ts", content: "export const a = 1;\n" });
  assert.equal(res.decision, "allow");
  await runtime.shutdown();
});

test("3. 残缺文件保护：原子写入、覆写备份、非法 JSON/截断代码拦截与草稿抢救", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lineda-atomic-write-"));
  try {
    // 3a. 原子写入与覆写前滚动备份
    const target = resolve(dir, "config.json");
    await writeFile(target, '{"v":1}\n', "utf-8");
    const res1 = await atomicWriteTextFile(target, '{"v":2}\n', { rootDir: dir });
    assert.ok(res1.backupRelPath?.startsWith(FILE_BACKUPS_REL_DIR));
    assert.equal(await readFile(target, "utf-8"), '{"v":2}\n');
    assert.equal(await readFile(resolve(dir, res1.backupRelPath!), "utf-8"), '{"v":1}\n');

    // 中止信号触发时不得破坏原文件
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => atomicWriteTextFile(target, '{"v":3}\n', { rootDir: dir, signal: ac.signal }),
      /已取消/
    );
    assert.equal(await readFile(target, "utf-8"), '{"v":2}\n');

    // 3b. write_file 拦截截断 JSON 并保存草稿，原文件完好
    const writeTool = createWriteFileTool({ rootDir: dir });
    await assert.rejects(
      () => writeTool.execute({ path: "config.json", content: '{"v": 999, "broken": ' }),
      /残缺文件保护已拦截写入/
    );
    assert.equal(await readFile(target, "utf-8"), '{"v":2}\n');
    assert.ok(existsSync(resolve(dir, INTERRUPTED_WRITES_REL_DIR)));

    // 3c. write_file 拦截大括号严重未闭合的截断代码与省略覆写
    const bigFileLines = Array.from({ length: 60 }, (_, i) => `export const line${i} = ${i};`).join("\n");
    await writeFile(resolve(dir, "app.ts"), bigFileLines, "utf-8");

    const omittedCheck = validateWriteIntegrity(
      "app.ts",
      "export const line0 = 0;\n// ... rest of file unchanged\n",
      bigFileLines
    );
    assert.equal(omittedCheck.ok, false);
    assert.equal(omittedCheck.kind, "omission_placeholder");

    const truncatedTsCheck = validateWriteIntegrity(
      "app.ts",
      "export function a() {\n  if (true) {\n    for (;;) {\n      console.log('cut'",
      null
    );
    assert.equal(truncatedTsCheck.ok, false);
    assert.equal(truncatedTsCheck.kind, "unbalanced_braces");

    // 3d. 从截断 JSON 参数中容错提取已生成内容
    const extracted = extractPartialWriteCall(
      "write_file",
      '{"path":"src/demo.ts","content":"export const x = 1;\\nexport const y = 2;'
    );
    assert.equal(extracted?.truncatedJson, true);
    assert.equal(extracted?.path, "src/demo.ts");
    assert.equal(extracted?.content, "export const x = 1;\nexport const y = 2;");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("4. Agent 循环优化：高上限默认预算、截断 write_file 拦截抢救、只读并行、防死循环与溢出压缩重试", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lineda-agent-resilience-"));
  try {
    await writeFile(join(dir, "keep.ts"), "export const safe = true;\n", "utf-8");

    const observedPrompts: string[][] = [];
    let callStep = 0;
    let inFlightReadOnly = 0;
    let maxParallelReadOnly = 0;

    const scriptedModel: ModelProvider = {
      name: "Scripted:resilience",
      contextWindow: 128_000,
      async complete(req: ModelRequest): Promise<ModelResponse> {
        callStep += 1;
        observedPrompts.push(req.messages.filter((m) => m.role === "system").map((m) => m.content));

        // Step 1: 并发调用 2 个只读工具
        if (callStep === 1) {
          return {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [
              { id: "r1", name: "slow_ro", rawArguments: JSON.stringify({ key: "A" }) },
              { id: "r2", name: "slow_ro", rawArguments: JSON.stringify({ key: "B" }) }
            ]
          };
        }
        // Step 2: 模拟 max_tokens (length) 截断了 write_file 工具调用
        if (callStep === 2) {
          return {
            content: "",
            finishReason: "length",
            toolCalls: [
              {
                id: "w_cut",
                name: "write_file",
                rawArguments: '{"path":"keep.ts","content":"export const corrupted = '
              }
            ]
          };
        }
        // Step 3-5: 连续 3 次以完全相同参数调用同一工具触发 Doom-Loop 提示
        if (callStep >= 3 && callStep <= 5) {
          return {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [{ id: `dup_${callStep}`, name: "slow_ro", rawArguments: '{"key":"SAME"}' }]
          };
        }
        // Step 6: 模拟上下文溢出，触发自动强制压缩后重试
        if (callStep === 6) {
          throw new Error("HTTP 400: maximum context length exceeded");
        }
        // Step 7: 重试成功并完成
        return { content: "任务已安全完成。", finishReason: "stop" };
      }
    };

    const customPlugin: PluginDefinition = {
      id: "test-resilience-harness",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ToolRegistryKey],
      provides: [ModelProviderKey],
      activate(ctx) {
        ctx.provide(ModelProviderKey, scriptedModel);
        const tools = ctx.get(ToolRegistryKey);
        ctx.onDispose(
          tools.register({
            name: "slow_ro",
            description: "只读延迟测试工具",
            metadata: { readOnly: true },
            parameters: {
              type: "object",
              properties: { key: { type: "string" } },
              required: ["key"]
            },
            async execute(args) {
              inFlightReadOnly += 1;
              if (inFlightReadOnly > maxParallelReadOnly) {
                maxParallelReadOnly = inFlightReadOnly;
              }
              await new Promise((r) => setTimeout(r, 35));
              inFlightReadOnly -= 1;
              return `ro:${String(args["key"])}`;
            }
          })
        );
        ctx.onDispose(tools.register(createWriteFileTool({ rootDir: dir })));
      }
    };

    const runtime = makeSilentRuntime();
    await runtime.startAll([
      { plugin: createModePolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: customPlugin },
      { plugin: createMemorySessionPlugin(), config: { systemPrompt: "sys" } },
      { plugin: createCompactionBasicPlugin(), config: { preserveRecentGroups: 1, enableLlmSummary: false } },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin(), config: { rootDir: dir } }
    ]);

    const runner = runtime.getService(AgentRunnerKey);
    const turn = await runner.runTurn("执行复杂多步测试");

    assert.equal(turn.status, "completed");
    assert.equal(turn.reply, "任务已安全完成。");

    // 1. 只读工具确实并发执行（>= 2 并发）
    assert.ok(maxParallelReadOnly >= 2, `期望只读工具并发执行，实际最大并发=${maxParallelReadOnly}`);

    // 2. length 截断的 write_file 未覆写原文件，且抢救草稿落盘
    assert.equal(await readFile(join(dir, "keep.ts"), "utf-8"), "export const safe = true;\n");
    assert.ok(existsSync(join(dir, INTERRUPTED_WRITES_REL_DIR)));

    // 3. 连续 3 次重复调用后，第 6 次请求注入了防死循环提示
    const hasDoomHint = observedPrompts.some((sysList) =>
      sysList.some((s) => s.includes("[防死循环提示]"))
    );
    assert.equal(hasDoomHint, true, "应在连续 3 次相同调用后注入防死循环提示");

    await runtime.shutdown();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("5. 模型流式连接遭遇 undici terminated / premature close 断流时自动瞬态重试并正常完成", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lineda-resilience-term-"));
  try {
    let calls = 0;
    const flakyModel: ModelProvider = {
      name: "Mock:FlakyStream",
      contextWindow: 128_000,
      maxOutputTokens: 4_096,
      async complete(): Promise<ModelResponse> {
        calls += 1;
        if (calls === 1) {
          throw new TypeError("terminated");
        }
        return { content: "断流重试后恢复成功", finishReason: "stop" };
      }
    };

    const providerPlugin: PluginDefinition = {
      id: "test-flaky-model",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ModelProviderKey],
      activate(ctx) {
        ctx.provide(ModelProviderKey, flakyModel);
      }
    };

    const runtime = makeSilentRuntime();
    await runtime.startAll([
      { plugin: createModePolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: providerPlugin },
      { plugin: createMemorySessionPlugin(), config: { systemPrompt: "sys" } },
      { plugin: createCompactionBasicPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin(), config: { rootDir: dir } }
    ]);

    const runner = runtime.getService(AgentRunnerKey);
    const turn = await runner.runTurn("测试流式断流重连");
    assert.equal(turn.status, "completed");
    assert.equal(turn.reply, "断流重试后恢复成功");
    assert.equal(calls, 2, "遇到 TypeError: terminated 应触发一次瞬态重试");
    await runtime.shutdown();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
