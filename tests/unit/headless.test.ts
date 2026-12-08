/**
 * LinEDA - P26 无头单轮 CLI 执行单元测试 (`--print` / `-p`, `--json`, `--session`)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { applyCliConfigOverrides } from "../../src/config/cli-args.ts";
import { resolveHeadlessPrompt, runHeadlessPrintTurn } from "../../src/cli/headless.ts";
import type { AppConfig } from "../../src/config/app-config.ts";

test("P26 无头单轮执行与管道输入测试", async (t) => {
  await t.test("resolveHeadlessPrompt 支持内联提示词、管道 stdin 与空输入报错", async () => {
    assert.equal(await resolveHeadlessPrompt("  hello world  "), "hello world");
    assert.equal(
      await resolveHeadlessPrompt(undefined, {
        isTTY: false,
        readStdin: async () => "  piped input  \n"
      }),
      "piped input"
    );
    await assert.rejects(
      () =>
        resolveHeadlessPrompt(undefined, {
          isTTY: true
        }),
      /无头模式/
    );
  });

  await t.test("runHeadlessPrintTurn 执行 Mock 工具调用并返回结构化 JSON 与释放运行时", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "lineda-headless-"));
    try {
      const base: AppConfig = {
        plugins: [
          {
            id: "model-mock",
            config: {
              replies: [
                {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "h-1", name: "calculator", rawArguments: '{"op":"add","a":6,"b":7}' }]
                },
                {
                  content: "计算结果为 13。",
                  finishReason: "stop",
                  usage: { promptTokens: 20, completionTokens: 8, totalTokens: 28 }
                }
              ]
            }
          },
          { id: "policy-readonly" },
          { id: "tools" },
          { id: "tool-calculator" },
          { id: "storage-jsonl", config: { dir: join(tempDir, "sessions") } },
          { id: "session-manager", config: { dir: join(tempDir, "sessions") } },
          { id: "context-basic" },
          { id: "agent-loop", config: { rootDir: tempDir } }
        ]
      };

      const appConfig = applyCliConfigOverrides(base, {
        headless: true,
        sessionId: "ci-run-42"
      });
      const runtime = await startFromAppConfig(appConfig, {
        includeCli: false,
        silentLogger: true,
        rootDir: tempDir
      });

      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      const res = await runHeadlessPrintTurn({
        runtime,
        prompt: "计算 6 + 7",
        sessionId: "ci-run-42",
        json: true,
        writeStdout: (s) => stdoutChunks.push(s),
        writeStderr: (s) => stderrChunks.push(s)
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.payload.ok, true);
      assert.equal(res.payload.sessionId, "ci-run-42");
      assert.equal(res.payload.reply, "计算结果为 13。");
      assert.equal(res.payload.toolCallsExecuted, 1);
      assert.equal(res.payload.usage?.totalTokens, 28);
      assert.equal(stderrChunks.length, 0);

      const parsedOut = JSON.parse(stdoutChunks.join(""));
      assert.equal(parsedOut.ok, true);
      assert.equal(parsedOut.sessionId, "ci-run-42");
      assert.equal(parsedOut.reply, "计算结果为 13。");
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
