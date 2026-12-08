/**
 * LinEDA - P24 诊断自检 (/doctor) 与 /cost 开销统计单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { AgentRunnerKey, CommandRegistryKey, DialogServiceKey } from "../../src/contracts/services.ts";
import { formatDoctorReportLines, runDoctorDiagnostics } from "../../src/diagnostics/doctor.ts";

test("P24 /doctor 诊断与 /cost Token 统计", async (t) => {
  await t.test("1. runDoctorDiagnostics 检查运行环境、密钥就绪度与工作区安全边界（不泄露明文密钥）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-doctor-"));
    const prevKey = process.env["DEEPSEEK_API_KEY"];
    process.env["DEEPSEEK_API_KEY"] = "sk-secret-do-not-print-doctor";
    try {
      await mkdir(join(dir, ".lineda"), { recursive: true });
      await writeFile(
        join(dir, ".lineda/config.yaml"),
        "plugins:\n  - id: mode-manager\n    config:\n      defaultPermission: allow-all\n",
        "utf8"
      );

      const unsafeReport = await runDoctorDiagnostics({
        workspaceDir: dir,
        baseConfig: {
          plugins: [{ id: "mode-manager", config: { defaultPermission: "ask" } }]
        }
      });
      assert.equal(unsafeReport.ok, false);
      const unsafeText = formatDoctorReportLines(unsafeReport).join("\n");
      assert.match(unsafeText, /安全策略拒绝.*defaultPermission/);
      assert.ok(!unsafeText.includes("sk-secret-do-not-print-doctor"));

      // 修复为安全工作区配置后通过
      await writeFile(
        join(dir, ".lineda/config.yaml"),
        "plugins:\n  - id: rag-basic\n    config:\n      defaultMode: hybrid\n",
        "utf8"
      );
      const safeReport = await runDoctorDiagnostics({ workspaceDir: dir });
      assert.equal(safeReport.ok, true);
      const safeText = formatDoctorReportLines(safeReport).join("\n");
      assert.match(safeText, /DEEPSEEK_API_KEY/);
      assert.ok(!safeText.includes("sk-secret-do-not-print-doctor"));
    } finally {
      if (prevKey === undefined) delete process.env["DEEPSEEK_API_KEY"];
      else process.env["DEEPSEEK_API_KEY"] = prevKey;
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("2. 运行期 /doctor 与 /cost 斜杠命令输出正确且干净卸载", async () => {
    const runtime = await startFromAppConfig(
      {
        plugins: [
          { id: "model-mock", config: { replies: ["Hello Cost"] } },
          { id: "session-memory" },
          { id: "context-basic" },
          { id: "commands" },
          { id: "policy-readonly" },
          { id: "tools" },
          { id: "trajectory" },
          { id: "agent-loop" }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    try {
      const runner = runtime.getService(AgentRunnerKey);
      const commands = runtime.getService(CommandRegistryKey);

      await runner.runTurn("测试 /cost");

      const costLines: string[] = [];
      const okCost = await commands.execute("/cost", process.cwd(), {
        info: (m) => costLines.push(m),
        warn: (m) => costLines.push(m),
        error: (m) => costLines.push(m),
        raw: (m) => costLines.push(m)
      });
      assert.equal(okCost, true);
      assert.ok(costLines.some((l) => l.includes("Turn #1") && l.includes("tokens=")));
      assert.ok(costLines.some((l) => l.includes("累计合计: turns=1")));

      const docLines: string[] = [];
      const okDoc = await commands.execute("/doctor", process.cwd(), {
        info: (m) => docLines.push(m),
        warn: (m) => docLines.push(m),
        error: (m) => docLines.push(m),
        raw: (m) => docLines.push(m)
      });
      assert.equal(okDoc, true);
      assert.ok(docLines.some((l) => l.includes("LinEDA Doctor")));
      assert.ok(docLines.some((l) => l.includes("Node.js 运行环境")));
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("3. 装配 dialog-selector 时 /doctor 与空 /hooks 优先弹出交互弹窗", async () => {
    const runtime = await startFromAppConfig(
      {
        plugins: [
          { id: "dialog-selector" },
          { id: "commands" },
          { id: "hooks", config: { hooks: [] } }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    try {
      const commands = runtime.getService(CommandRegistryKey);
      const dialog = runtime.getService(DialogServiceKey);
      let modalState: { title: string; lines?: readonly string[] | undefined } | undefined;
      dialog.onRenderChange?.((state) => {
        modalState = state ? { title: state.title, lines: state.lines } : undefined;
      });
      const io = {
        info: () => {},
        warn: () => {},
        error: () => {},
        raw: () => {}
      };

      assert.equal(await commands.execute("/doctor", process.cwd(), io), true);
      assert.match(modalState?.title ?? "", /\/doctor/);
      dialog.closeModal();

      assert.equal(await commands.execute("/hooks", process.cwd(), io), true);
      assert.match(modalState?.title ?? "", /\/hooks/);
      assert.match((modalState?.lines ?? []).join("\n"), /未配置任何声明式钩子/);
      dialog.closeModal();
    } finally {
      await runtime.shutdown();
    }
  });
});
