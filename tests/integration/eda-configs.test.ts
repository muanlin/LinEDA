/**
 * LinEDA - 正式配置装配集成测试（独立 LinCode 宿主）
 *
 * 验证五套 eda-* 正式配置在独立宿主下：
 * 1. 全部可装配，EDA 插件按各配置预期数量经 LinEDA 包子路径加载；
 * 2. 模式与权限默认值符合产品约定（交互四套 build+auto-safe、基准 build+allow-all）；
 * 3. 产品默认 Build 模式放行 EDA 只读与写入工具，切回 Plan 后写入工具拒绝；
 * 4. 会话存储路径显式保留 .lineda（宿主默认 .lincode 不生效）；
 * 5. 硬件工作流提示词经 AgentInstructionRegistry 动态注入（宿主自动装配 agent-instructions）；
 * 6. TUI 产品版本与包版本同步，欢迎页 Logo 由应用插件提供。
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
  PolicyServiceKey,
  TuiLogoKey,
  ToolRegistryKey
} from "lincode/sdk";
import { resolveLinEdaPackageRoot } from "../../src/eda/shared/package-root.ts";
import { APP_VERSION } from "../../src/version.ts";

const APP_ROOT = resolveLinEdaPackageRoot(import.meta.url);

interface ConfigExpectation {
  readonly file: string;
  readonly edaPlugins: number;
  readonly hasWebPanel: boolean;
  readonly mode: "plan" | "build";
  readonly permission: "ask" | "allow-all" | "auto-safe";
  readonly sessionDir?: string;
}

const EXPECTATIONS: readonly ConfigExpectation[] = [
  { file: "eda-mock-tui.yaml", edaPlugins: 7, hasWebPanel: false, mode: "build", permission: "auto-safe" },
  { file: "eda-web.yaml", edaPlugins: 8, hasWebPanel: true, mode: "build", permission: "auto-safe", sessionDir: ".lineda/sessions" },
  { file: "eda-deepseek-tui.yaml", edaPlugins: 7, hasWebPanel: false, mode: "build", permission: "auto-safe", sessionDir: ".lineda/sessions" },
  { file: "eda-deepseek-web.yaml", edaPlugins: 8, hasWebPanel: true, mode: "build", permission: "auto-safe", sessionDir: ".lineda/sessions" },
  { file: "eda-benchmark.yaml", edaPlugins: 6, hasWebPanel: false, mode: "build", permission: "allow-all", sessionDir: ".lineda/benchmark-sessions" }
];

function ensureDistBuilt(): void {
  const entries = [
    "eda/plugins/eprj3", "eda/plugins/verify", "eda/plugins/cli", "eda/plugins/library",
    "eda/plugins/manufacture", "eda/plugins/workflow", "eda/plugins/web-panel",
    "eda/plugins/jlc-skill", "eda/contracts/eda", "tui/plugins/logo"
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

      // TUI 产品品牌化：productName 固定 LinEDA，productVersion 与包版本同步（防漂移）
      const isTui = expectation.file.endsWith("-tui.yaml");
      if (isTui) {
        const tui = appConfig.plugins.find((p) => p.id === "cli-tui");
        assert.ok(tui, "TUI 配置缺少 cli-tui");
        const brand = tui.config as Record<string, unknown>;
        assert.equal(brand["productName"], "LinEDA");
        assert.equal(brand["productVersion"], APP_VERSION, "cli-tui productVersion 须与 package.json 版本同步");
      }

      runtime = await startFromAppConfig(withTestWebPort(appConfig), {
        rootDir: ws,
        applicationRootDir: APP_ROOT,
        workspaceStateDir: ".lineda",
        includeCli: false,
        silentLogger: true,
        persistPluginState: false
      });

      assert.equal(runtime.hasService(TuiLogoKey), isTui);
      if (isTui) {
        const logo = runtime.getService(TuiLogoKey);
        const plainLines = logo.renderLines(false);
        const colorLines = logo.renderLines(true);
        assert.equal(plainLines.length, 4);
        assert.ok(plainLines.every((line) => /^[ █▀▄]{41}$/.test(line)));
        assert.deepEqual(colorLines.map((line) => line.replace(/\x1b\[[0-9;]+m/g, "")), plainLines);
        const coloredLogo = colorLines.join("\n");
        assert.ok(coloredLogo.includes("\x1b[38;5;246m"));
        assert.ok(coloredLogo.includes("\x1b[97m"));
        assert.ok(coloredLogo.includes(";48;5;238m"));
      }

      const toolRegistry = runtime.getService(ToolRegistryKey);
      assert.ok(toolRegistry.get("eda_project_retry_publish"));
      for (const name of ["eda_project_patch", "eda_skill_run", "run_command", "write_file", "edit_file"]) {
        assert.equal(toolRegistry.get(name), undefined, `${expectation.file} 不应注册绕开客户端的 ${name}`);
      }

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

      // 产品默认 Build 模式：只读放行、写入工具自动放行（auto-safe/allow-all）
      const policy = runtime.getService(PolicyServiceKey);
      const readDecision = await policy.evaluate("eda_project_inspect", { projectDir: "demo" });
      assert.equal(readDecision.decision, "allow");
      const writeDecision = await policy.evaluate("eda_project_build", {
        projectDir: "demo",
        design: { projectName: "x" }
      });
      assert.equal(writeDecision.decision, "allow", "产品默认 build 模式应放行写入（auto-safe/allow-all）");
      assert.equal((await policy.evaluate("eda_project_retry_publish", { stageDir: ".lineda-build-Abc123" })).decision, "allow");
      // Plan 门禁回归：切回 Plan 后写入工具必须拒绝
      const modeService = runtime.getService(ModeServiceKey);
      await modeService.setMode("plan");
      const planWrite = await policy.evaluate("eda_project_build", {
        projectDir: "demo",
        design: { projectName: "x" }
      });
      assert.equal(planWrite.decision, "deny");
      assert.equal((await policy.evaluate("eda_project_retry_publish", { stageDir: ".lineda-build-Abc123" })).decision, "deny");
      await modeService.setMode(expectation.mode);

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
