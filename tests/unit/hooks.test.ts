/**
 * LinEDA - P20-2 声明式生命周期钩子插件测试 (hooks)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  HookServiceKey,
  ToolExecutorKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";

test("P20-2 hooks 声明式钩子插件", async (t) => {
  await t.test("1. PreToolUse 可拦截被策略放行的工具，且不能绕过 PolicyService 拒绝", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-hooks-pre-"));
    const guardScript = join(dir, "pre-guard.mjs");
    const policyMarker = join(dir, "policy-bypass-check.txt");

    await writeFile(
      guardScript,
      [
        'import { appendFileSync } from "node:fs";',
        'let input = "";',
        'process.stdin.on("data", (c) => (input += c));',
        'process.stdin.on("end", () => {',
        "  const req = JSON.parse(input);",
        `  if (req.toolName === "write_file") {`,
        `    appendFileSync(${JSON.stringify(policyMarker)}, "ran\\n", "utf8");`,
        '    process.stdout.write(JSON.stringify({ allow: true }));',
        "    return;",
        "  }",
        "  const text = String(req.args?.text ?? '');",
        '  if (text.includes("blocked")) {',
        '    process.stdout.write(JSON.stringify({ allow: false, reason: "自定义钩子禁止包含 blocked" }));',
        "    return;",
        "  }",
        "  if (text === 'exit2') {",
        '    process.stderr.write("exit2 refused");',
        "    process.exit(2);",
        "  }",
        "});"
      ].join("\n"),
      "utf8"
    );

    const runtime = await startFromAppConfig(
      {
        plugins: [
          {
            id: "external-echo-upper",
            modulePath: "./examples/04-external-plugin/hello-tool-plugin.ts"
          },
          // 刻意把 tools 放在 hooks 前面，验证依赖图拓扑顺序
          { id: "tools" },
          {
            id: "hooks",
            config: {
              hooks: [
                {
                  id: "guard-all",
                  phase: "PreToolUse",
                  matcher: "echo_*|write_*",
                  command: `node ${JSON.stringify(guardScript)}`,
                  blocking: true
                }
              ]
            }
          },
          { id: "policy-readonly", config: { allowedTools: ["echo_upper"] } }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    try {
      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      const hooks = runtime.getService(HookServiceKey);

      assert.equal(hooks.listHooks().length, 1);

      // 注册一个 write_file 工具但不在 policy-readonly 白名单中
      registry.register({
        name: "write_file",
        description: "dummy write",
        parameters: { type: "object", properties: {}, required: [] },
        async execute() {
          return "written";
        }
      });

      // 1) 未被 PolicyService 放行的工具：直接被策略拒绝，PreToolUse 不应被执行
      const policyDenied = await executor.execute({
        id: "c-policy-deny",
        name: "write_file",
        rawArguments: "{}"
      });
      assert.equal(policyDenied.ok, false);
      assert.match(policyDenied.output, /策略拒绝/);
      await assert.rejects(() => readFile(policyMarker, "utf8"));

      // 2) JSON allow=false 拦截
      const hookBlockedJson = await executor.execute({
        id: "c-hook-json",
        name: "echo_upper",
        rawArguments: '{"text":"blocked content"}'
      });
      assert.equal(hookBlockedJson.ok, false);
      assert.match(hookBlockedJson.output, /自定义钩子禁止包含 blocked/);

      // 3) 非零退出码拦截
      const hookBlockedExit = await executor.execute({
        id: "c-hook-exit",
        name: "echo_upper",
        rawArguments: '{"text":"exit2"}'
      });
      assert.equal(hookBlockedExit.ok, false);
      assert.match(hookBlockedExit.output, /exit2 refused/);

      // 4) 合法参数通过策略与 PreToolUse 执行成功
      const okRes = await executor.execute({
        id: "c-hook-ok",
        name: "echo_upper",
        rawArguments: '{"text":"hello"}'
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.output, "HELLO");
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("2. PostToolUse 附加诊断输出 + TurnEnd 异步触发 + /hooks 命令与超时 failClosed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-hooks-post-"));
    const postScript = join(dir, "post-hook.mjs");
    const turnEndScript = join(dir, "turn-end.mjs");
    const slowScript = join(dir, "slow-hook.mjs");
    const turnLogPath = join(dir, "turn-end-log.jsonl");

    await writeFile(
      postScript,
      [
        'let input = "";',
        'process.stdin.on("data", (c) => (input += c));',
        'process.stdin.on("end", () => {',
        "  const ev = JSON.parse(input);",
        '  process.stdout.write(JSON.stringify({ note: `audited:${ev.toolName}:ok=${ev.ok}` }));',
        "});"
      ].join("\n"),
      "utf8"
    );

    await writeFile(
      turnEndScript,
      [
        'import { appendFileSync } from "node:fs";',
        'let input = "";',
        'process.stdin.on("data", (c) => (input += c));',
        'process.stdin.on("end", () => {',
        `  appendFileSync(${JSON.stringify(turnLogPath)}, input.trim() + "\\n", "utf8");`,
        "});"
      ].join("\n"),
      "utf8"
    );

    await writeFile(slowScript, "setTimeout(() => {}, 5000);", "utf8");

    const hookEvents: Array<{ hookId?: string; phase?: string; allow?: boolean }> = [];

    const runtime = await startFromAppConfig(
      {
        plugins: [
          {
            id: "external-echo-upper",
            modulePath: "./examples/04-external-plugin/hello-tool-plugin.ts"
          },
          { id: "model-mock", config: { replies: ["Turn completed"] } },
          { id: "session-memory" },
          { id: "context-basic" },
          { id: "commands" },
          { id: "policy-readonly", config: { allowedTools: ["echo_upper"] } },
          { id: "tools" },
          { id: "agent-loop" },
          {
            id: "hooks",
            config: {
              hooks: [
                {
                  id: "post-audit",
                  phase: "PostToolUse",
                  matcher: "echo_*",
                  command: `node ${JSON.stringify(postScript)}`
                },
                {
                  id: "turn-audit",
                  phase: "TurnEnd",
                  command: `node ${JSON.stringify(turnEndScript)}`
                },
                {
                  id: "slow-guard",
                  phase: "PreToolUse",
                  matcher: "missing_*",
                  command: `node ${JSON.stringify(slowScript)}`,
                  timeoutMs: 80,
                  blocking: true,
                  failClosed: true
                }
              ]
            }
          }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    try {
      const executor = runtime.getService(ToolExecutorKey);
      const hooks = runtime.getService(HookServiceKey);
      const runner = runtime.getService(AgentRunnerKey);
      const commands = runtime.getService(CommandRegistryKey);

      await runtime.mount({
        plugin: {
          id: "hook-observer",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          activate(ctx) {
            ctx.onDispose(
              ctx.on<{ hookId?: string; phase?: string; allow?: boolean }>("hook:executed", (ev) => {
                hookEvents.push(ev);
              })
            );
          }
        }
      });

      const res = await executor.execute({
        id: "post-1",
        name: "echo_upper",
        rawArguments: '{"text":"ping"}'
      });
      assert.equal(res.ok, true);
      assert.match(res.output, /PING/);
      assert.match(res.output, /audited:echo_upper:ok=true/);

      // 验证超时 failClosed 拦截
      const timeoutRes = await hooks.runPreToolUse({
        callId: "pre-timeout",
        toolName: "missing_tool",
        args: {}
      });
      assert.equal(timeoutRes.allow, false);
      assert.match(timeoutRes.reason ?? "", /超时.*fail-closed/);

      // 触发完整 Turn -> TurnEnd 钩子应写入日志文件
      const turnRes = await runner.runTurn("你好");
      assert.equal(turnRes.status, "completed");

      // 等待异步 event listener 完成 TurnEnd 命令写入
      for (let i = 0; i < 30; i += 1) {
        try {
          const logText = await readFile(turnLogPath, "utf8");
          if (logText.includes('"phase":"TurnEnd"')) break;
        } catch {
          // 尚未写入
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      const turnLog = await readFile(turnLogPath, "utf8");
      assert.match(turnLog, /"phase":"TurnEnd"/);
      assert.match(turnLog, /"status":"completed"/);

      // /hooks 命令输出检查
      const lines: string[] = [];
      const ok = await commands.execute("/hooks", process.cwd(), {
        info: (m) => lines.push(m),
        warn: (m) => lines.push(m),
        error: (m) => lines.push(m),
        raw: (m) => lines.push(m)
      });
      assert.equal(ok, true);
      assert.ok(lines.some((l) => l.includes("post-audit") && l.includes("PostToolUse")));
      assert.ok(hookEvents.some((e) => e.hookId === "post-audit" && e.phase === "PostToolUse"));
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
