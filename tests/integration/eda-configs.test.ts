/**
 * LinEDA - 正式配置装配集成测试（独立 LinCode 宿主）
 *
 * 验证七套 eda-* 正式配置在独立宿主下：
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
  CompactionServiceKey,
  CommandRegistryKey,
  ModeServiceKey,
  PermissionServiceKey,
  PluginManagerKey,
  PolicyServiceKey,
  TuiLogoKey,
  ModelProviderKey,
  ModelSwitcherKey,
  ToolRegistryKey
} from "lincode/sdk";
import { BAILIAN_SHARED_DEFAULTS } from "../../src/eda/shared/bailian-config.ts";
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
  { file: "eda-bailian-pro-tui.yaml", edaPlugins: 7, hasWebPanel: false, mode: "build", permission: "auto-safe", sessionDir: ".lineda/sessions" },
  { file: "eda-bailian-pro-web.yaml", edaPlugins: 8, hasWebPanel: true, mode: "build", permission: "auto-safe", sessionDir: ".lineda/sessions" },
  { file: "eda-benchmark.yaml", edaPlugins: 6, hasWebPanel: false, mode: "build", permission: "allow-all", sessionDir: ".lineda/benchmark-sessions" }
];

function ensureDistBuilt(): void {
  const entries = [
    "eda/plugins/eprj3", "eda/plugins/verify", "eda/plugins/cli", "eda/plugins/library",
    "eda/plugins/manufacture", "eda/plugins/workflow", "eda/plugins/web-panel",
    "eda/plugins/jlc-skill", "eda/contracts/eda", "tui/plugins/logo", "plugins/model-bailian"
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
    // 模型 provider 构造要求非空密钥；装配阶段不发网络请求，用占位值离线验证
    const isBailianConfig =
      expectation.file.includes("deepseek") || expectation.file.includes("bailian-pro");
    const apiKeyEnvName = expectation.file === "eda-benchmark.yaml"
      ? "DEEPSEEK_API_KEY"
      : isBailianConfig
        ? "BAILIAN_API_KEY"
        : undefined;
    const prevApiKey = apiKeyEnvName === undefined ? undefined : process.env[apiKeyEnvName];
    if (apiKeyEnvName !== undefined) {
      process.env[apiKeyEnvName] = prevApiKey ?? "offline-assembly-placeholder";
    }
    let runtime: Awaited<ReturnType<typeof startFromAppConfig>> | undefined;
    try {
      const { appConfig } = await resolveBootstrapAppConfig({
        configPath: resolve(APP_ROOT, "configs", expectation.file),
        workspaceDir: ws,
        workspaceStateDir: ".lineda"
      });

      if (isBailianConfig) {
        const model = appConfig.plugins.find((plugin) => plugin.id === "model-bailian");
        assert.ok(model, "百炼配置缺少 model-bailian");
        const modelConfig = model.config as Record<string, unknown>;
        const profile = expectation.file.includes("bailian-pro") ? "pro" : "flash";
        const expectedModel = BAILIAN_SHARED_DEFAULTS.profiles[profile];
        assert.deepEqual(modelConfig, { profile });
        assert.equal(model.packageName, "lineda");
        assert.equal(model.subpath, "./plugins/model-bailian");
      }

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

      if (isBailianConfig) {
        const provider = runtime.getService(ModelProviderKey);
        assert.equal(provider.name, `阿里云百炼:${expectation.file.includes("bailian-pro") ? "deepseek-v4-pro-0813" : "deepseek-v4.1-flash-1017"}`);
        assert.equal(provider.thinkingLevel, "enabled");
        assert.equal(provider.contextWindow, 1_000_000);
        assert.equal(provider.maxOutputTokens, 384_000);
        const switcher = runtime.getService(ModelSwitcherKey);
        assert.equal(switcher.getCurrentModel(), provider);
        assert.deepEqual(new Set(switcher.listEntries().map((entry) => entry.id)), new Set([
          "bailian/deepseek-v4-pro", "bailian/deepseek-v4-pro-0813", "bailian/deepseek-v4.1-flash-1017"
        ]));
        assert.equal(switcher.switchModel("bailian/deepseek-v4-pro-0813").entry.active, true);
        assert.equal(switcher.switchModel("deepseek-v4-pro").provider.name, "阿里云百炼:deepseek-v4-pro");
        assert.equal(switcher.switchModel("initial").provider, provider);
      }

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
      const edaInstructions = collected.find((text) => text.includes("eda_workflow_stage"));
      const hasDeepSeekOverlay = collected.some((text) => text.includes("DeepSeek V4 Pro 执行补充"));
      assert.ok(
        edaInstructions,
        "缺少 eda-workflow 动态指令贡献"
      );
      assert.ok(edaInstructions.length < 2000, "全局 EDA 指令应保持精简，具体规范按需读取");
      assert.match(edaInstructions, /question 工具/);
      assert.match(edaInstructions, /output\/<工程名>/);
      assert.match(edaInstructions, /未经用户明确授权不得覆盖/);
      assert.match(edaInstructions, /convergence-stop/);
      assert.doesNotMatch(edaInstructions, /500mA/);
      assert.match(edaInstructions, /eda_design_rules\(domain='defaults'\)/);

      const stageTool = runtime.getService(ToolRegistryKey).get("eda_workflow_stage");
      assert.ok(stageTool);
      const research = await stageTool.execute({ stage: "research" });
      assert.equal(typeof research, "string");
      assert.match(research, /output\/<工程名>.*eda_research/);
      const researchStage = JSON.parse(research) as { stage: string; nextTool: string; nextStage: string; nextWhen: string };
      assert.equal(researchStage.stage, "research");
      assert.equal(researchStage.nextTool, "eda_research");
      assert.equal(researchStage.nextStage, "schematic");
      assert.match(researchStage.nextWhen, /DesignSpec/);
      const schematic = await stageTool.execute({ stage: "schematic" });
      assert.ok(typeof schematic === "string");
      assert.match((JSON.parse(schematic) as { guidance: string }).guidance, /每个引脚只属于一个网络/);
      const pcb = await stageTool.execute({ stage: "pcb" });
      assert.ok(typeof pcb === "string");
      assert.match((JSON.parse(pcb) as { guidance: string }).guidance, /铺铜创建成功不等于网络已连通/);
      assert.match((JSON.parse(pcb) as { guidance: string }).guidance, /不得清空整板走线/);

      const rulesTool = runtime.getService(ToolRegistryKey).get("eda_design_rules");
      assert.ok(rulesTool);
      const defaultRules = await rulesTool.execute({});
      assert.match(defaultRules, /默认决策/);
      assert.doesNotMatch(defaultRules, /原理图规范|热回路/);
      const powerRules = await rulesTool.execute({ domain: "power" });
      assert.match(powerRules, /热回路/);
      assert.doesNotMatch(powerRules, /USB D\+/);

      if (expectation.file.includes("bailian-pro")) {
        assert.ok(hasDeepSeekOverlay, "Pro profile 应注入专用决策提示");
        const compaction = runtime.getService(CompactionServiceKey);
        const history = Array.from({ length: 7 }, () => ({
          role: "user" as const,
          content: "x".repeat(68_000)
        }));
        const pressure = compaction.evaluatePressure(history, "cfg-pressure");
        assert.equal(pressure.maxContextTokens, 262_144);
        assert.ok(pressure.needsCompaction, "Pro profile 应在约 118K tokens 的运行预算前压缩");
        const compactionConfig = appConfig.plugins.find((plugin) => plugin.id === "compaction-basic")?.config as
          | Record<string, unknown>
          | undefined;
        assert.equal(compactionConfig?.["thresholdRatio"], 0.45);
        assert.equal(compactionConfig?.["preserveRecentGroups"], 6);
      } else {
        assert.equal(hasDeepSeekOverlay, false, "其他模型 profile 不应注入 V4 Pro 专用提示");
      }

      if (runtime.hasService(CommandRegistryKey)) {
        const commands = runtime.getService(CommandRegistryKey);
        const newBoard = await commands.executeWithResult("/eda-new 设计一个 5V 转 3.3V 电源", ws, {
          info() {}, warn() {}, error() {}, raw() {}
        });
        assert.equal(newBoard.action, "prompt");
        assert.match(newBoard.prompt ?? "", /output\/<工程名>/);
      }
      assert.match(edaInstructions, /不要向用户逐段输出内部推演/);
    } finally {
      await runtime?.shutdown();
      await rm(ws, { recursive: true, force: true });
      if (apiKeyEnvName !== undefined) {
        if (prevApiKey === undefined) delete process.env[apiKeyEnvName];
        else process.env[apiKeyEnvName] = prevApiKey;
      }
    }
  });
}
