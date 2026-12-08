/**
 * LinEDA - P26 工作区项目记忆与 `@file` 引用上下文注入单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAtFileContextHint,
  extractAtFileMentions,
  listSafeWorkspaceFiles,
  loadWorkspaceInstructions
} from "../../src/context/project-memory.ts";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { AgentRunnerKey, ModelProviderKey, SessionServiceKey } from "../../src/contracts/services.ts";
import type { MockModelProvider } from "../../src/model/mock-provider.ts";

test("P26 工作区项目记忆与 @file 上下文引用", async (t) => {
  await t.test("loadWorkspaceInstructions 按优先级聚合规范文件并控制字符预算", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineda-proj-mem-"));
    try {
      mkdirSync(join(dir, ".lineda", "rules"), { recursive: true });
      writeFileSync(join(dir, "LINEDA.md"), "主规范：优先运行测试。", "utf8");
      writeFileSync(join(dir, "AGENTS.md"), "代理约束：禁止自动提交。", "utf8");
      writeFileSync(join(dir, ".lineda", "rules", "01-style.md"), "风格：函数简短单一职责。", "utf8");

      const full = await loadWorkspaceInstructions(dir, 5000);
      assert.ok(full);
      assert.match(full, /--- LINEDA\.md ---/);
      assert.match(full, /主规范：优先运行测试。/);
      assert.match(full, /--- AGENTS\.md ---/);
      assert.match(full, /--- \.lineda\/rules\/01-style\.md ---/);
      assert.ok(full.indexOf("LINEDA.md") < full.indexOf("AGENTS.md"));
      assert.ok(full.indexOf("AGENTS.md") < full.indexOf("01-style.md"));
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await t.test("extractAtFileMentions 与 buildAtFileContextHint 过滤邮箱并严守敏感与越界拦截", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineda-at-file-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, ".git"), { recursive: true });
      writeFileSync(join(dir, "src", "hello.ts"), "export const answer = 42;\n", "utf8");
      writeFileSync(join(dir, ".env"), "SECRET_TOKEN=super-secret-value\n", "utf8");
      writeFileSync(join(dir, ".git", "config"), "[core]\n", "utf8");
      writeFileSync(join(dir, "bin.dat"), Buffer.from([0x01, 0x00, 0x02]));

      const mentions = extractAtFileMentions(
        "联系 dev@example.com ，请看 @src/hello.ts，顺便检查 @.env 和 @../escape.txt 以及 @bin.dat。"
      );
      assert.deepEqual(mentions, ["src/hello.ts", ".env", "../escape.txt", "bin.dat"]);

      const hint = await buildAtFileContextHint(
        dir,
        "请阅读 @src/hello.ts ，并尝试 @.env @.git/config @../escape.txt @bin.dat"
      );
      assert.ok(hint);
      assert.match(hint, /export const answer = 42;/);
      assert.match(hint, /权限拒绝.*@?\.env|拒绝访问敏感路径/);
      assert.doesNotMatch(hint, /super-secret-value/);
      assert.match(hint, /拒绝访问敏感路径|权限拒绝/);
      assert.match(hint, /已跳过二进制文件/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await t.test("agent-loop 瞬态注入 LINEDA.md 与 @file 内容，同时保持会话历史干净", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineda-loop-mem-"));
    try {
      writeFileSync(join(dir, "LINEDA.md"), "始终用中文简洁作答。", "utf8");
      writeFileSync(join(dir, "notes.txt"), "KEY_FACT=alpha-99", "utf8");

      const runtime = await startFromAppConfig(
        {
          plugins: [
            { id: "model-mock", config: { replies: ["已读取 notes.txt"] } },
            { id: "policy-readonly" },
            { id: "tools" },
            { id: "session-memory" },
            { id: "context-basic" },
            { id: "agent-loop", config: { rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir }
      );

      try {
        const runner = runtime.getService(AgentRunnerKey);
        const session = runtime.getService(SessionServiceKey);
        const mockProvider = runtime.getService(ModelProviderKey) as MockModelProvider;

        const res = await runner.runTurn("请结合 @notes.txt 总结重点");
        assert.equal(res.status, "completed");

        const sentSystems = mockProvider.recordedRequests[0]!.messages
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join("\n");
        assert.match(sentSystems, /始终用中文简洁作答/);
        assert.match(sentSystems, /KEY_FACT=alpha-99/);

        const persistedHistory = session.getHistory();
        assert.equal(
          persistedHistory.some((m) => m.content.includes("KEY_FACT=alpha-99")),
          false
        );
      } finally {
        await runtime.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await t.test("listSafeWorkspaceFiles 过滤敏感/依赖目录并按前缀优先返回安全相对路径", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineda-list-files-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, ".git"), { recursive: true });
      mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(dir, "src", "app.ts"), "export {};\n", "utf8");
      writeFileSync(join(dir, "src", "api.ts"), "export {};\n", "utf8");
      writeFileSync(join(dir, "README.md"), "# readme\n", "utf8");
      writeFileSync(join(dir, ".env"), "SECRET=1\n", "utf8");
      writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/master\n", "utf8");
      writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "", "utf8");

      const allSafe = await listSafeWorkspaceFiles(dir, "", 20);
      assert.deepEqual(allSafe, ["README.md", "src/api.ts", "src/app.ts"]);

      const queried = await listSafeWorkspaceFiles(dir, "src/ap", 10);
      assert.deepEqual(queried, ["src/api.ts", "src/app.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
