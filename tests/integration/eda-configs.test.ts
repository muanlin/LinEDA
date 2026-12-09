/**
 * LinEDA - 正式配置装配集成测试（独立 LinCode 宿主）
 *
 * 验证五套 eda-* 正式配置在独立宿主下：
 * 1. 全部可装配，EDA 插件按各配置预期数量经 LinEDA 包子路径加载；
 * 2. 模式与权限默认值符合产品约定（plan/build、ask/allow-all）；
 * 3. Plan 模式放行 EDA 只读工具、拒绝写入工具；
 * 4. 会话存储路径显式保留 .lineda（宿主默认 .lincode 不生效）；
 * 5. 硬件工作流提示词经 AgentInstructionRegistry 动态注入（宿主自动装配 agent-instructions）。
 *
 * Web 配置的固定端口在测试中替换为随机高位端口，避免与运行中的工作台冲突。
 * 前置：需要 dist 构建产物（缺失或过期时自动执行 scripts/build.mjs）。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  startFromAppConfig,
  resolveBootstrapAppConfig,
  type AppConfig,
  type PluginEntryConfig
} from "lincode/host";
import {
  AgentInstructionRegistryKey,
  ModeServiceKey,
  PermissionServiceKey,
  PluginManagerKey,
  PolicyServiceKey
} from "lincode/sdk";
import { resolveLinEdaPackageRoot } from "../../src/eda/shared/package-root.ts";

const APP_ROOT = resolveLinEdaPackageRoot(import.meta.url);

interface ConfigExpectation {
  readonly file: string;
  readonly edaPlugins: number;
  readonly hasWebPanel: boolean;
  readonly mode: "plan" | "build";
  readonly permission: "ask" | "allow-all";
  readonly sessionDir?: string;
}

const EXPECTATIONS: readonly ConfigExpectation[] = [
  { file: "eda-mock-tui.yaml", edaPlugins: 7, hasWebPanel: false, mode: "plan", permission: "allow-all" },
  { file: "eda-web.yaml", edaPlugins: 8, hasWebPanel: true, mode: "plan", permission: "allow-all", sessionDir: ".lineda/sessions" },
  { file: "eda-deepseek-tui.yaml", edaPlugins: 7, hasWebPanel: false, mode: "plan", permission: "ask", sessionDir: ".lineda/sessions" },
  { file: "eda-deepseek-web.yaml", edaPlugins: 8, hasWebPanel: true, mode: "plan", permission: "ask", sessionDir: ".lineda/sessions" },
  { file: "eda-benchmark.yaml", edaPlugins: 6, hasWebPanel: false, mode: "build", permission: "allow-all", sessionDir: ".lineda/benchmark-sessions" }
];

function ensureDistBuilt(): void {
  const entries = [
    "eda/plugins/eprj3", "eda/plugins/verify", "eda/plugins/cli", "eda/plugins/library",
    "eda/plugins/manufacture", "eda/plugins/workflow", "eda/plugins/web-panel",
    "eda/plugins/jlc-skill", "eda/contracts/eda"
  ];
  const stale = entries.some((rel) => {
    const distFile = resolve(APP_ROOT, "dist/src", `${rel}.js`);
    const srcFile = resolve(APP_ROOT, "src", `${rel}.ts`);
    return !existsSync(distFile) || statSync(distFile).mtimeMs < statSync(srcFile).mtimeMs;
  });
  if (!stale) return;
  const result = spawnSync(process.execPath, [resolve(APP_ROOT, "scripts/build.mjs")], {
    cwd: APP_ROOT,
    stdio: "inherit"
  });
  assert.equal(result.status, 0, "dist 构建失败，无法运行正式配置装配测试");
}

/** Web 配置的固定端口替换为随机高位端口（仅测试环境）。 */
function withTestWebPort(appConfig: AppConfig): AppConfig {
  const port = 39000 + Math.floor(Math.random() * 2000);
  return {
    ...appConfig,
    plugins: appConfig.plugins.map((entry: PluginEntryConfig) =>
      entry.id === "web-ui"
        ? { ...entry, config: { ...(entry.config as Record<string, unknown> | undefined), port } }
        : entry
    )
  };
}

for (const expectation of EXPECTATIONS) {
  test(`正式配置: ${expectation.file} 独立宿主装配与默认值`, async () => {
    ensureDistBuilt();
    const ws = await mkdtemp(join(tmpdir(), "lineda-cfg-"));
    // DeepSeek provider 构造要求非空密钥；装配阶段不发网络请求，用占位值离线验证
    const prevApiKey = process.env["DEEPSEEK_API_KEY"];
    if (expectation.file.includes("deepseek") || expectation.file.includes("benchmark")) {
      process.env["DEEPSEEK_API_KEY"] = prevApiKey ?? "offline-assembly-placeholder";
    }
    let runtime: Awaited<ReturnType<typeof startFromAppConfig>> | undefined;
    try {
      const { appConfig } = await resolveBootstrapAppConfig({
        configPath: resolve(APP_ROOT, "configs", expectation.file),
        workspaceDir: ws,
        workspaceStateDir: ".lineda"
      });

      // 会话路径显式保留 .lineda（不落入宿主默认 .lincode）
      if (expectation.sessionDir) {
        const storage = appConfig.plugins.find((p) => p.id === "storage-jsonl");
        assert.ok(storage, "配置缺少 storage-jsonl");
        assert.equal((storage.config as Record<string, unknown>)["dir"], expectation.sessionDir);
      }

      runtime = await startFromAppConfig(withTestWebPort(appConfig), {
        rootDir: ws,
        applicationRootDir: APP_ROOT,
        workspaceStateDir: ".lineda",
        includeCli: false,
        silentLogger: true,
        persistPluginState: false
      });

      // EDA 插件数量与来源（基准配置不装配 plugin-manager，来源断言仅在服务可用时执行）
      const runtimeEda = runtime.listPlugins().filter((p) => p.id.startsWith("eda-"));
      assert.equal(runtimeEda.length, expectation.edaPlugins, `${expectation.file} EDA 插件数量不符`);
      assert.equal(
        runtimeEda.some((p) => p.id === "eda-web-panel"),
        expectation.hasWebPanel
      );
      if (runtime.hasService(PluginManagerKey)) {
        const managed = runtime.getService(PluginManagerKey).listPlugins();
        for (const record of managed.filter((p) => p.id.startsWith("eda-"))) {
          assert.equal(record.source, "package");
          assert.equal(record.packageName, "lineda");
        }
      }

      // 模式与权限默认值
      assert.equal(runtime.getService(ModeServiceKey).getMode(), expectation.mode);
      assert.equal(runtime.getService(PermissionServiceKey).getPermissionMode(), expectation.permission);

      // Plan 模式权限（benchmark 为 build+allow-all，跳过 Plan 断言）
      const policy = runtime.getService(PolicyServiceKey);
      if (expectation.mode === "plan") {
        const readDecision = await policy.evaluate("eda_project_inspect", { projectDir: "demo" });
        assert.equal(readDecision.decision, "allow");
        const writeDecision = await policy.evaluate("eda_project_build", {
          projectDir: "demo",
          design: { projectName: "x" }
        });
        assert.equal(writeDecision.decision, "deny");
      } else {
        const writeDecision = await policy.evaluate("eda_project_build", {
          projectDir: "demo",
          design: { projectName: "x" }
        });
        assert.equal(writeDecision.decision, "allow", "基准配置 build+allow-all 应放行写入");
      }

      // 硬件工作流提示词经宿主动态上下文接口注入
      const instructions = runtime.getService(AgentInstructionRegistryKey);
      const collected = await instructions.collect(
        { sessionId: "cfg-test", mode: expectation.mode, input: "设计一个 5V 转 3.3V 电源" },
        10000
      );
      assert.ok(
        collected.some((text) => text.includes("eda_workflow_stage")),
        "缺少 eda-workflow 动态指令贡献"
      );
    } finally {
      await runtime?.shutdown();
      await rm(ws, { recursive: true, force: true });
      if (prevApiKey === undefined) delete process.env["DEEPSEEK_API_KEY"];
      else process.env["DEEPSEEK_API_KEY"] = prevApiKey;
    }
  });
}