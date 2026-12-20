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
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import {
  startFromAppConfig,
  resolveBootstrapAppConfig,
  type AppConfig,
  type PluginEntryConfig
} from "lincode/host";
import {
  AgentInstructionRegistryKey,
  AgentRunnerKey,
  CompactionServiceKey,
  CommandRegistryKey,
  ModeServiceKey,
  PermissionServiceKey,
  PluginManagerKey,
  PolicyServiceKey,
  TuiLogoKey,
  ModelProviderKey,
  ModelSwitcherKey,
  ToolExecutorKey,
  ToolRegistryKey
} from "lincode/sdk";
import { Eprj3EngineServiceKey } from "../../src/eda/contracts/eda.ts";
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
  { file: "eda-mock-tui.yaml", edaPlugins: 8, hasWebPanel: false, mode: "build", permission: "auto-safe" },
  { file: "eda-web.yaml", edaPlugins: 9, hasWebPanel: true, mode: "build", permission: "auto-safe", sessionDir: ".lineda/sessions" },
  { file: "eda-deepseek-tui.yaml", edaPlugins: 8, hasWebPanel: false, mode: "build", permission: "auto-safe", sessionDir: ".lineda/sessions" },
  { file: "eda-deepseek-web.yaml", edaPlugins: 9, hasWebPanel: true, mode: "build", permission: "auto-safe", sessionDir: ".lineda/sessions" },
  { file: "eda-bailian-pro-tui.yaml", edaPlugins: 8, hasWebPanel: false, mode: "build", permission: "auto-safe", sessionDir: ".lineda/sessions" },
  { file: "eda-bailian-pro-web.yaml", edaPlugins: 9, hasWebPanel: true, mode: "build", permission: "auto-safe", sessionDir: ".lineda/sessions" },
  { file: "eda-benchmark.yaml", edaPlugins: 7, hasWebPanel: false, mode: "build", permission: "allow-all", sessionDir: ".lineda/benchmark-sessions" }
];

function ensureDistBuilt(): void {
  const entries = [
    "eda/plugins/eprj3", "eda/plugins/verify", "eda/plugins/cli", "eda/plugins/library",
    "eda/plugins/manufacture", "eda/plugins/workflow", "eda/plugins/web-panel",
    "eda/plugins/jlc-skill", "eda/plugins/tool-search", "eda/contracts/eda", "tui/plugins/logo", "plugins/model-bailian"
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


test("LinCode 可选能力：内置文件补丁按需装配，工作区信任、工程路径和 Plan 保护仍生效", async () => {
  ensureDistBuilt();
  const ws = await mkdtemp(join(tmpdir(), "lineda-framework-"));
  const cwd = process.cwd();
  const dump = (...args: string[]) => spawnSync(process.execPath, [
    "--conditions=lineda-source", resolve(APP_ROOT, "bin/lineda.ts"), "--dump-config", ...args
  ], {
    cwd: ws, encoding: "utf8",
    env: {
      ...process.env, LINEDA_DEFAULT_PROFILE: "mock", LINCODE_TRUST_STORE_PATH: join(ws, "trust.json"),
      LINCODE_CREDENTIALS_PATH: join(ws, "no-credentials.json"), BAILIAN_API_KEY: "offline", DEEPSEEK_API_KEY: "offline"
    }
  });
  const start = async (...args: string[]) => {
    const result = dump(...args);
    assert.equal(result.status, 0, result.stderr);
    const { appConfig, workspaceTrusted }: { appConfig: AppConfig; workspaceTrusted: boolean } = JSON.parse(result.stdout);
    return startFromAppConfig(appConfig, {
      rootDir: ws, applicationRootDir: APP_ROOT, workspaceStateDir: ".lineda", workspaceTrusted,
      includeCli: false, silentLogger: true, persistPluginState: false
    });
  };
  const rulesSeen = async (runtime: Awaited<ReturnType<typeof start>>) => {
    const mock = runtime.getService(ModelProviderKey);
    assert.equal(mock.name, "mock");
    await runtime.getService(AgentRunnerKey).runTurn("只验证规则注入");
    assert.ok("recordedRequests" in mock);
    return JSON.stringify(mock.recordedRequests);
  };
  try {
    process.chdir(ws);
    await mkdir(".lineda");
    await writeFile(".lineda/config.json", JSON.stringify({ plugins: [
      { id: "tool-calculator", enabled: true }, { id: "agent-loop", config: { inheritLinCodeRules: true } }
    ] }));
    await writeFile("AGENTS.md", "ROOT_RULE_MARK");
    await mkdir(".lincode/rules", { recursive: true });
    await writeFile(".lincode/rules/demo.md", "LINCODE_RULE_MARK");
    assert.notEqual(dump("--framework-files", "--patch", "other.json").status, 0);
    const runtime = await start("--framework-files", "--no-trust-workspace");
    try {
      const registry = runtime.getService(ToolRegistryKey);
      for (const name of ["eda_project_copy", "copy_file", "move_file", "create_directory"]) assert.ok(registry.get(name), name);
      for (const name of ["calculator", "write_file", "edit_file", "run_command", "delete_path"]) assert.equal(registry.get(name), undefined, name);
      const execute = (name: string, args: Record<string, unknown>) => runtime.getService(ToolExecutorKey).execute({
        id: "framework-" + name, name, rawArguments: JSON.stringify(args)
      });
      const dirs = await execute("create_directory", { paths: ["incoming", "copies"] });
      assert.ok(dirs.ok, dirs.output);
      await writeFile("incoming/a.txt", "sample");
      await writeFile("b.txt", "file");
      const items = [{ path: "incoming", targetPath: "copies/folder" }, { path: "b.txt", targetPath: "copies/b.txt" }];
      const copied = await execute("copy_file", { items });
      assert.ok(copied.ok, copied.output);
      assert.equal(await readFile("copies/folder/a.txt", "utf8"), "sample");
      assert.equal(await readFile("copies/b.txt", "utf8"), "file");
      assert.equal((await execute("create_directory", { paths: ["okay", "output/blocked"] })).ok, false);
      assert.equal(existsSync("okay"), false);
      await writeFile("incoming/board.eprj3", "{}");
      assert.equal((await execute("copy_file", { path: "incoming", targetPath: "blocked" })).ok, false);
      assert.equal(existsSync("blocked"), false);
      await runtime.getService(ModeServiceKey).setMode("plan");
      assert.equal((await execute("create_directory", { paths: ["plan-test"] })).ok, false);
      assert.doesNotMatch(await rulesSeen(runtime), /LINCODE_RULE_MARK/);
    } finally {
      await runtime.shutdown();
    }

    // 普通工作区配置可选用内置插件和规则，不能自行启用受保护的写入插件。
    const trusted = await start("--trust-workspace");
    try {
      assert.ok(trusted.getService(ToolRegistryKey).get("calculator"));
      assert.equal(trusted.getService(ToolRegistryKey).get("copy_file"), undefined);
      const prompt = await rulesSeen(trusted);
      assert.match(prompt, /ROOT_RULE_MARK/);
      assert.match(prompt, /LINCODE_RULE_MARK/);
    } finally {
      await trusted.shutdown();
    }

    await writeFile("custom.json", JSON.stringify({ plugins: [
      { id: "tool-calculator", enabled: false }, { id: "agent-loop", config: { workspaceRules: false } }
    ] }));
    const custom = await start("--trust-workspace", "--patch", "custom.json");
    try {
      assert.equal(custom.getService(ToolRegistryKey).get("calculator"), undefined);
      const prompt = await rulesSeen(custom);
      assert.doesNotMatch(prompt, /ROOT_RULE_MARK|LINCODE_RULE_MARK/);
      assert.match(prompt, /eda_workflow_stage/);
    } finally {
      await custom.shutdown();
    }
    await writeFile(".lineda/config.json", JSON.stringify({ plugins: [{ id: "tool-files-write", enabled: true }] }));
    assert.match(dump("--trust-workspace").stderr, /受保护插件.*tool-files-write/);
  } finally {
    process.chdir(cwd);
    await rm(ws, { recursive: true, force: true });
  }
});

for (const expectation of EXPECTATIONS) {
  test(`正式配置: ${expectation.file} 独立宿主装配与默认值`, async () => {
    ensureDistBuilt();
    const ws = await mkdtemp(join(tmpdir(), "lineda-cfg-"));
    // 模型 provider 构造要求非空密钥；装配阶段不发网络请求，用占位值离线验证
    const isManagedModelConfig =
      expectation.file.includes("deepseek") || expectation.file.includes("bailian-pro");
    const apiKeyEnvName = expectation.file === "eda-benchmark.yaml"
      ? "DEEPSEEK_API_KEY"
      : isManagedModelConfig
        ? "DASHSCOPE_API_KEY"
        : undefined;
    const prevApiKey = apiKeyEnvName === undefined ? undefined : process.env[apiKeyEnvName];
    const prevModelPref = process.env["LINEDA_MODEL_PREF_PATH"];
    process.env["LINEDA_MODEL_PREF_PATH"] = "off";
    if (apiKeyEnvName !== undefined) {
      process.env[apiKeyEnvName] = prevApiKey ?? "offline-assembly-placeholder";
    }
    const originalCwd = process.cwd();
    let runtime: Awaited<ReturnType<typeof startFromAppConfig>> | undefined;
    try {
      process.chdir(ws);
      const { appConfig } = await resolveBootstrapAppConfig({
        configPath: resolve(APP_ROOT, "configs", expectation.file),
        workspaceDir: ws,
        workspaceStateDir: ".lineda"
      });

      if (isManagedModelConfig) {
        const model = appConfig.plugins.find((plugin) => plugin.id === "model-manager");
        assert.ok(model, "交互配置应装配 LinCode 原生 model-manager");
        assert.ok(appConfig.plugins.some((plugin) => plugin.id === "loop-guard"), "交互配置应装配 loop-guard");
        const loopCfg = appConfig.plugins.find((plugin) => plugin.id === "agent-loop")?.config as Record<string, unknown> | undefined;
        assert.equal(loopCfg?.["workspaceRules"], false, "交互硬件配置应关闭 workspaceRules 防止仓库 AGENTS.md 污染");
        if (expectation.file.includes("bailian-pro")) {
          assert.deepEqual(model.config, { providerId: "bailian", modelId: "deepseek-v4-pro", thinkingLevel: "high" });
        }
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

      if (isManagedModelConfig) {
        const provider = runtime.getService(ModelProviderKey);
        const switcher = runtime.getService(ModelSwitcherKey);
        assert.equal(switcher.getCurrentModel(), provider);
        const providers = switcher.listProviders();
        assert.ok(providers.length >= 6, `model-manager 应支持全部内置多提供商，实际: ${providers.length}`);
        assert.ok(typeof switcher.setThinkingLevel === "function", "model-manager 必须支持动态调整思考强度");
        assert.ok(typeof switcher.setApiKey === "function", "model-manager 必须支持动态配置 API Key");
        if (expectation.file.includes("bailian-pro")) {
          assert.equal(provider.name, "阿里云百炼 (DashScope):deepseek-v4-pro");
          assert.equal(provider.thinkingLevel, "high");
          const lowered = switcher.setThinkingLevel("low");
          assert.equal(lowered.provider.thinkingLevel, "low");
          const restored = switcher.setThinkingLevel("high");
          assert.equal(restored.provider.thinkingLevel, "high");
        }
        if (runtime.hasService(CommandRegistryKey)) {
          const cmdNames = runtime.getService(CommandRegistryKey).list().map((c) => c.name);
          assert.ok(cmdNames.includes("/models"), "缺少 /models 命令");
          assert.ok(cmdNames.includes("/thinking"), "缺少 /thinking 思考强度调节命令");
        }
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

      const manager = appConfig.plugins.find((p) => p.id === "session-manager");
      if (expectation.file !== "eda-benchmark.yaml") {
        assert.equal((manager?.config as Record<string, unknown>)["exportDir"], ".lineda/exports");
      }
      const toolRegistry = runtime.getService(ToolRegistryKey);
      if (expectation.file === "eda-mock-tui.yaml") {
        const mock = runtime.getService(ModelProviderKey);
        await runtime.getService(AgentRunnerKey).runTurn("检查初始工具列表");
        assert.ok("recordedRequests" in mock && Array.isArray(mock.recordedRequests));
        const request: unknown = mock.recordedRequests[0];
        assert.ok(request && typeof request === "object" && "tools" in request && Array.isArray(request.tools));
        const names = request.tools.map((t: { name: string }) => t.name);
        assert.ok(names.includes("eda_tool_search") && names.includes("eda_design_plan"));
        assert.ok(!names.includes("eda_pcb_transaction") && toolRegistry.get("eda_pcb_transaction"));
        assert.ok(JSON.stringify(request.tools).length < JSON.stringify(toolRegistry.listSpecs()).length / 2);
      }
      assert.ok(toolRegistry.get("web_search")?.parameters.properties["maxResults"]);
      assert.ok(toolRegistry.get("web_fetch"));
      assert.ok(toolRegistry.get("eda_tool_search"));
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
      for (const name of ["read_tool_output", "discover_tools"]) {
        assert.equal((await policy.evaluate(name, {})).decision, "allow", name);
      }
      if (expectation.file.includes("deepseek") || expectation.file.includes("bailian-pro") || expectation.file.includes("benchmark")) {
        const context = appConfig.plugins.find((plugin) => plugin.id === "context-basic")?.config as Record<string, unknown>;
        assert.equal(context["maxTotalChars"], 85000);
        assert.equal(context["recentToolGroups"], 3);
        assert.equal(context["historicalToolChars"], 400);
        assert.equal(context["historicalToolArgChars"], 360);
        assert.equal(context["historicalReasoningChars"], 240);
        assert.equal(context["historicalBatchSize"], 4);
        assert.equal(context["maxToolOutputChars"], expectation.file.includes("benchmark") ? 14000 : 16000);
      }

      if (expectation.file.includes("bailian-pro")) {
        // 结果超过上下文的单工具限额时，必须在投影前生成可回取的引用。
        const executor = runtime.getService(ToolExecutorKey);
        // LinCode 1.5 按行编号并限制单行长度，使用多行覆盖整段输出截断。
        const lines = Array.from({ length: 18 }, () => "x".repeat(1000));
        const offset = lines.slice(0, 9).map((line, i) => `${i + 1}\t${line}\n`).join("").length + "10\t".length;
        lines[9] = "middle" + lines[9];
        await writeFile(join(ws, "long.txt"), lines.join("\n"));
        const result = await executor.execute({ id: "long", name: "read_file", rawArguments: '{"path":"long.txt"}' });
        assert.ok(result.outputReference);
        assert.ok(result.output.includes(result.outputReference));
        assert.doesNotMatch(result.output, /middle/);
        const chunk = await executor.execute({
          id: "chunk", name: "read_tool_output",
          rawArguments: JSON.stringify({ reference: result.outputReference, offset, length: 6 })
        });
        assert.ok(chunk.ok);
        assert.match(chunk.output, /middle$/);
        await writeFile(join(ws, "image.png"), Buffer.from([137, 80, 78, 71, 0, 1]));
        const binary = await executor.execute({ id: "binary", name: "read_file", rawArguments: '{"path":"image.png"}' });
        assert.equal(binary.ok, false);
        assert.match(binary.output, /无法按文本读取/);
      }
      const readDecision = await policy.evaluate("eda_project_inspect", { projectDir: "demo" });
      assert.equal(readDecision.decision, "allow");
      const writeDecision = await policy.evaluate("eda_project_build", {
        projectDir: "demo",
        design: { projectName: "x" }
      });
      assert.equal(writeDecision.decision, "allow", "产品默认 build 模式应放行写入（auto-safe/allow-all）");
      assert.equal((await policy.evaluate("eda_project_retry_publish", { stageDir: ".lineda-build-Abc123" })).decision, "allow");

      const copyArgs = { projectDir: "output/original", targetDir: "output/retest" };
      assert.equal((await policy.evaluate("eda_project_copy", copyArgs)).decision, "allow");
      assert.ok(toolRegistry.get("eda_project_copy"), "安装运行时后，应用还须注册工程复制工具");
      if (expectation.file !== "eda-benchmark.yaml") {
        assert.ok(toolRegistry.get("file_info"));
        assert.ok(toolRegistry.get("compare_files"));
      }
      for (const tool of ["copy_file", "move_file", "create_directory"]) {
        assert.equal(toolRegistry.get(tool), undefined, "工程复制不能顺带开放通用文件写入");
      }

      if (expectation.file === "eda-bailian-pro-tui.yaml") {
        const executor = runtime.getService(ToolExecutorKey);
        const execute = (name: string, args: Record<string, unknown>) => executor.execute({
          id: "cfg-copy-" + name, name, rawArguments: JSON.stringify(args)
        });
        for (const query of ["eda_project_copy", "复制", "复制 文件 目录 copy", "project copy backup duplicate", "复制工程 副本 备份"]) {
          const discovered = await execute("discover_tools", { query });
          assert.ok(discovered.ok);
          const hits: readonly { name: string }[] = JSON.parse(discovered.output);
          assert.ok(hits.some((hit) => hit.name === "eda_project_copy"), query);
        }

        const engine = runtime.getService(Eprj3EngineServiceKey);
        const spec: unknown = JSON.parse(await readFile(resolve(APP_ROOT, "examples/08-typec-ldo-benchmark/design.spec.json"), "utf8"));
        const original = await engine.buildDesign(spec, { projectDir: copyArgs.projectDir, mode: "offline" });
        assert.ok(original.ok && original.written, "构造可读的离线工程");
        const snapshot = async (dir: string) => {
          const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
          return new Map(await Promise.all(files.map(async ({ parentPath, name }) => {
            const absolute = join(parentPath, name);
            return [relative(dir, absolute), await readFile(absolute)] as const;
          })));
        };
        const before = await snapshot(original.projectDir);
        const copied = await execute("eda_project_copy", copyArgs);
        assert.ok(copied.ok, copied.output);
        const target = join(ws, copyArgs.targetDir);
        const copyResult: { ok: boolean; projectDir: string } = JSON.parse(copied.output);
        assert.equal(copyResult.ok, true);
        assert.equal(await realpath(copyResult.projectDir), await realpath(target));
        assert.deepEqual(await snapshot(target), before);
        assert.ok(existsSync(join(target, ".lineda-offline-draft.json")), "副本不能丢失离线草稿护栏");
        assert.equal((await engine.inspectProject(copyArgs.targetDir)).projectName, (await engine.inspectProject(copyArgs.projectDir)).projectName);

        for (const targetDir of [copyArgs.targetDir, "outside-copy", "output/original/subfolder", "../escaped-copy"]) {
          const rejected = await execute("eda_project_copy", { ...copyArgs, targetDir });
          assert.ok(!rejected.ok, "不应接受副本目标 " + targetDir);
        }
        assert.deepEqual(await snapshot(original.projectDir), before);
        assert.deepEqual(await snapshot(target), before);

        const empty = join(ws, "output/empty-manifest");
        await mkdir(empty);
        await writeFile(join(empty, "empty.eprj3"), "{}");
        const invalidProject = await execute("eda_project_copy", {
          projectDir: "output/empty-manifest", targetDir: "output/empty-copy"
        });
        assert.ok(!invalidProject.ok, "只有索引没有工程图纸的目录不应当作工程复制");
        assert.ok(!existsSync(join(ws, "output/empty-copy")));
        assert.ok(!(await readdir(join(ws, "output"))).some((name) => name.startsWith(".lineda-copy-")));
      }

      // Plan 门禁回归：切回 Plan 后写入工具必须拒绝
      const modeService = runtime.getService(ModeServiceKey);
      await modeService.setMode("plan");
      const planWrite = await policy.evaluate("eda_project_build", {
        projectDir: "demo",
        design: { projectName: "x" }
      });
      assert.equal(planWrite.decision, "deny");
      assert.equal((await policy.evaluate("eda_project_copy", copyArgs)).decision, "deny");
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
      assert.match(edaInstructions, /eda_project_copy\(projectDir=.*targetDir=/);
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
      assert.match((JSON.parse(pcb) as { guidance: string }).guidance, /不要盲目清空整板走线/);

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
        const history = Array.from({ length: 16 }, () => ({
          role: "user" as const,
          content: "x".repeat(120_000)
        }));
        const pressure = compaction.evaluatePressure(history, "cfg-pressure");
        assert.equal(pressure.maxContextTokens, 500_000);
        assert.ok(pressure.needsCompaction, "上下文达到 500k 的 80%（400k tokens）时应触发压缩");
        const compactionConfig = appConfig.plugins.find((plugin) => plugin.id === "compaction-basic")?.config as
          | Record<string, unknown>
          | undefined;
        const loop = appConfig.plugins.find((plugin) => plugin.id === "agent-loop")?.config as Record<string, unknown>;
        assert.equal(loop["budgetRunwaySteps"], 16);
        assert.equal(compactionConfig?.["thresholdRatio"], 0.8);
        assert.equal(compactionConfig?.["preserveRecentGroups"], 3);
      } else {
        assert.equal(hasDeepSeekOverlay, false, "其他模型 profile 不应注入 V4 Pro 专用提示");
      }

      if (runtime.hasService(CommandRegistryKey)) {
        const commands = runtime.getService(CommandRegistryKey);
        if (expectation.file === "eda-mock-tui.yaml") {
          await commands.executeWithResult("/export md", ws, { info() {}, warn() {}, error: assert.fail, raw() {} });
          assert.ok(existsSync(join(ws, ".lineda", "exports", "default.md")));
          assert.equal(existsSync(join(ws, "output", "sessions")), false);
        }
        const newBoard = await commands.executeWithResult("/eda-new 设计一个 5V 转 3.3V 电源", ws, {
          info() {}, warn() {}, error() {}, raw() {}
        });
        assert.equal(newBoard.action, "prompt");
        assert.match(newBoard.prompt ?? "", /output\/<工程名>/);
      }
      assert.match(edaInstructions, /不要向用户逐段输出内部推演/);
    } finally {
      await runtime?.shutdown();
      process.chdir(originalCwd);
      await rm(ws, { recursive: true, force: true });
      if (prevModelPref === undefined) delete process.env["LINEDA_MODEL_PREF_PATH"];
      else process.env["LINEDA_MODEL_PREF_PATH"] = prevModelPref;
      if (apiKeyEnvName !== undefined) {
        if (prevApiKey === undefined) delete process.env[apiKeyEnvName];
        else process.env[apiKeyEnvName] = prevApiKey;
      }
    }
  });
}
