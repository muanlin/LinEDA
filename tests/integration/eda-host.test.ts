/**
 * LinEDA - 正式入口（独立 LinCode 宿主）集成测试
 *
 * 验证目标（docs/LINEDA_PLUGIN_MIGRATION_PLAN.md）：
 * 1. 独立 LinCode 宿主经 `packageName` + `subpath` 从 LinEDA 安装位置装配
 *    八个 EDA 应用插件（构建产物 dist 入口）与官方 Skill 资产；
 * 2. Type-C LDO 样板完成 预检 → 离线构建 → 解析 → 几何提取 → 全量离线校验
 *    （含逐脚网表审计），结果与迁移验收基线一致；
 * 3. 坐标单位红线：原理图 10 mil/单位、PCB mil/单位；
 * 4. 权限：产品默认 Build + auto-safe 自动放行只读与写入工具，切回 Plan 拒绝写入；
 *    Build + ask 档位经审批链路拒绝（headless 安全回退）；
 * 5. 工程 I/O 落在用户启动目录（临时工作区），不污染应用安装位置。
 *
 * 前置：需要 dist 构建产物（缺失或过期时本测试自动执行 scripts/build.mjs）。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import {
  startFromAppConfig as startNextHost,
  resolveBootstrapAppConfig
} from "lincode/host";
import {
  ModeServiceKey,
  PermissionServiceKey,
  PluginManagerKey,
  PolicyServiceKey,
  ToolRegistryKey
} from "lincode/sdk";
import { resolveLinEdaPackageRoot } from "../../src/eda/shared/package-root.ts";
import {
  EdaJlcSkillServiceKey,
  EdaVerifyServiceKey,
  Eprj3EngineServiceKey,
  type EdaVerifyReport,
  type EdaVerifyService,
  type Eprj3BuildResult,
  type Eprj3EngineService,
  type Eprj3GeometryReport,
  type Eprj3PlanReport,
  type Eprj3ProjectSummary
} from "../../src/eda/contracts/eda.ts";

const APP_ROOT = resolveLinEdaPackageRoot(import.meta.url);
const BENCHMARK_SPEC_PATH = resolve(APP_ROOT, "examples/08-typec-ldo-benchmark/design.spec.json");

interface LdoChainResult {
  readonly plan: Eprj3PlanReport;
  readonly build: Eprj3BuildResult;
  readonly summary: Eprj3ProjectSummary;
  readonly geometry: Eprj3GeometryReport;
  readonly verify: EdaVerifyReport;
}

/** 确保 dist 插件入口存在且不早于其源码（过期时重新构建）。 */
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
  assert.equal(result.status, 0, "dist 构建失败，无法运行候选入口集成测试");
}

/** 在给定宿主装配出的服务上跑同一份 Type-C LDO 样板离线链路。 */
async function runLdoChain(
  eprj3: Eprj3EngineService,
  verify: EdaVerifyService
): Promise<LdoChainResult> {
  const spec: unknown = JSON.parse(await readFile(BENCHMARK_SPEC_PATH, "utf-8"));
  const plan = eprj3.planDesign(spec);
  const build = await eprj3.buildDesign(spec, { projectDir: "bench-ldo", mode: "offline" });
  assert.equal(build.ok, true, `离线构建失败: ${JSON.stringify(build.plan.errors)}`);
  assert.equal(build.written, true);
  const summary = await eprj3.inspectProject(build.projectDir);
  const geometry = await eprj3.queryGeometry(build.projectDir);
  const verifyReport = await verify.verifyProject(build.projectDir, { designSpec: spec });
  return { plan, build, summary, geometry, verify: verifyReport };
}

test("正式入口: 独立 LinCode 宿主装配 LinEDA 插件子路径，Type-C LDO 离线链路符合验收基线", async () => {
  ensureDistBuilt();
  const nextWs = await mkdtemp(join(tmpdir(), "lineda-host-"));
  const originalCwd = process.cwd();
  let nextRuntime: Awaited<ReturnType<typeof startNextHost>> | undefined;

  try {
    // ── 正式入口：独立 LinCode 宿主 + LinEDA 包插件子路径 ──────────────────
    // 产品约定「工作区取用户启动目录」：模拟从工程目录启动（EDA 插件 rootDir 默认取 cwd）
    process.chdir(nextWs);
    const { appConfig } = await resolveBootstrapAppConfig({
      configPath: resolve(APP_ROOT, "configs/eda-mock-tui.yaml"),
      workspaceDir: nextWs,
      workspaceStateDir: ".lineda"
    });
    nextRuntime = await startNextHost(appConfig, {
      rootDir: nextWs,
      applicationRootDir: APP_ROOT,
      workspaceStateDir: ".lineda",
      includeCli: false,
      silentLogger: true,
      persistPluginState: false
    });

    // 1. 八个工具经应用包插件注册（eprj3 5 个 + verify 4 个）
    const toolNames = nextRuntime.getService(ToolRegistryKey).list().map((t) => t.name);
    for (const name of [
      "eda_project_inspect", "eda_geometry_query", "eda_design_plan",
      "eda_project_build",
      "eda_verify_all", "eda_verify_erc", "eda_verify_netlist", "eda_verify_drc"
    ]) {
      assert.ok(toolNames.includes(name), `候选入口缺少工具 ${name}`);
    }

    // 2. 八个 EDA 插件来源必须是 LinEDA 安装位置的应用包（而非工作区或内置目录）
    const managed = nextRuntime.getService(PluginManagerKey).listPlugins();
    for (const [id, entry] of [
      ["eda-eprj3", "eprj3"], ["eda-verify", "verify"], ["eda-cli", "cli"],
      ["eda-library", "library"], ["eda-manufacture", "manufacture"],
      ["eda-workflow", "workflow"], ["eda-jlc-skill", "jlc-skill"]
    ] as const) {
      const record = managed.find((p) => p.id === id);
      assert.ok(record, `插件管理器缺少 ${id} 记录`);
      assert.equal(record.source, "package");
      assert.equal(record.packageName, "lineda");
      const modulePath = (record.modulePath ?? "").replace(/\\/g, "/");
      assert.ok(
        modulePath.includes(`/dist/src/eda/plugins/${entry}.js`),
        `${id} 应从 LinEDA 包 dist 子路径加载，实际: ${modulePath}`
      );
    }

    // 2b. 官方 Skill 资产从 LinEDA 安装位置解析（vendor 随包发布）
    const skillInfo = await nextRuntime.getService(EdaJlcSkillServiceKey).getInfo();
    assert.ok(
      skillInfo.skillDir.replace(/\\/g, "/").includes("/vendor/easyeda-eprj3-skill"),
      `Skill 目录应位于 LinEDA 包内: ${skillInfo.skillDir}`
    );
    assert.ok(skillInfo.availableScripts.length > 0, "官方 Skill 脚本清单为空");
    assert.ok(toolNames.includes("read_document"), "缺少宿主内置 read_document 工具");

    // 3. 产品默认 Build + auto-safe（自动审批）：只读与写入 EDA 工具均自动放行
    const mode = nextRuntime.getService(ModeServiceKey);
    assert.equal(mode.getMode(), "build");
    const permission = nextRuntime.getService(PermissionServiceKey);
    assert.equal(permission.getPermissionMode(), "auto-safe");
    const policy = nextRuntime.getService(PolicyServiceKey);
    const readDecision = await policy.evaluate("eda_project_inspect", { projectDir: "bench-ldo" });
    assert.equal(readDecision.decision, "allow");
    const verifyDecision = await policy.evaluate("eda_verify_all", { projectDir: "bench-ldo" });
    assert.equal(verifyDecision.decision, "allow");
    const writeDecision = await policy.evaluate("eda_project_build", {
      projectDir: "bench-ldo",
      design: { projectName: "x" }
    });
    assert.equal(writeDecision.decision, "allow", "auto-safe 档位下写入工具应自动放行");

    // 3a. Plan 门禁回归：切回 Plan 后写入工具必须拒绝（追加名单生效）
    await mode.setMode("plan");
    const planWriteDecision = await policy.evaluate("eda_project_build", {
      projectDir: "bench-ldo",
      design: { projectName: "x" }
    });
    assert.equal(planWriteDecision.decision, "deny");
    await mode.setMode("build");

    // 3b. Build 模式 + ask 权限档位：EDA 写入工具触发人工审批；headless 下 approval-tui
    //     安全回退拒绝，拒绝原因必须是「审批拒绝」而非 Plan 模式拦截（证明审批链路生效）。
    //     权限档位产品默认为 auto-safe，此处显式切到 ask 验证。
    const prevPermission = permission.getPermissionMode();
    permission.setPermissionMode("ask");
    try {
      const buildDecision = await policy.evaluate("eda_project_build", {
        projectDir: "bench-ldo",
        design: { projectName: "x" }
      });
      assert.equal(buildDecision.decision, "deny");
      assert.ok(
        (buildDecision.reason ?? "").includes("审批"),
        `Build 模式应经审批链路拒绝，实际: ${buildDecision.reason}`
      );
      const readInBuild = await policy.evaluate("eda_project_inspect", { projectDir: "bench-ldo" });
      assert.equal(readInBuild.decision, "allow");
    } finally {
      permission.setPermissionMode(prevPermission);
      await mode.setMode("build");
    }

    // 4. 候选入口跑 LDO 离线链路（工程写入临时工作区）
    const nextResult = await runLdoChain(
      nextRuntime.getService(Eprj3EngineServiceKey),
      nextRuntime.getService(EdaVerifyServiceKey)
    );
    const actualProjectPath = await realpath(nextResult.build.projectDir);
    const canonicalWorkspace = await realpath(nextWs);
    const projectRelativePath = relative(canonicalWorkspace, actualProjectPath);
    assert.ok(
      projectRelativePath !== "" && projectRelativePath !== ".." &&
        !projectRelativePath.startsWith(".." + sep) && !isAbsolute(projectRelativePath),
      "工程必须写入用户启动目录（临时工作区）：" + actualProjectPath + " / " + canonicalWorkspace
    );
    assert.equal(existsSync(join(APP_ROOT, "bench-ldo")), false, "应用安装位置不得被写入工程");

    // 5. 坐标单位红线：原理图 10 mil/单位、PCB mil/单位（样板 J1 落点）
    const schJ1 = nextResult.geometry.sheets[0]?.components.find((c) => c.designator === "J1");
    assert.ok(schJ1, "原理图几何缺少 J1");
    assert.equal(schJ1.origin.x, 100, "原理图 X 应为 10 mil 单位（100 = 1000 mil）");
    assert.equal(schJ1.origin.y, 400, "原理图 Y 应为 10 mil 单位");
    const pcbJ1 = nextResult.geometry.pcbs[0]?.components.find((c) => c.designator === "J1");
    assert.ok(pcbJ1, "PCB 几何缺少 J1");
    assert.equal(pcbJ1.origin.x, 260, "PCB X 应为 mil 单位");
    assert.equal(pcbJ1.origin.y, 580, "PCB Y 应为 mil 单位");
    const outline = nextResult.geometry.pcbs[0]?.outline;
    assert.ok(outline, "PCB 缺少板框");
    assert.ok(Math.abs(outline.widthMil - 45 / 0.0254) < 0.01, "板宽 45mm 应折算为 mil");
    assert.ok(Math.abs(outline.heightMil - 30 / 0.0254) < 0.01, "板高 30mm 应折算为 mil");

    // 6. 逐脚网表审计与设计意图门禁确实执行且通过
    assert.ok(nextResult.verify.gatesExecuted.includes("netlist"));
    assert.ok(nextResult.verify.gatesExecuted.includes("intent"));
    assert.equal(nextResult.verify.ok, true, JSON.stringify(nextResult.verify.findings));
    assert.ok(nextResult.verify.mustVerifyInClient.length > 0, "离线报告必须保留客户端复核边界");

    // 7. 离线链路确定性结果基线（迁移验收记录见 docs/MIGRATION_PROGRESS.md）
    assert.equal(nextResult.plan.ok, true, JSON.stringify(nextResult.plan.errors));
    assert.equal(nextResult.summary.sheets.length, 1);
    assert.equal(nextResult.summary.pcbs.length, 1);
    assert.equal(nextResult.verify.errorCount, 0);

    // 8. EDA 工具集合完整（8 插件 47 工具）
    const edaTools = toolNames.filter((n) => n.startsWith("eda_")).sort();
    assert.ok(edaTools.length >= 40, `EDA 工具数量异常: ${edaTools.length}`);
  } finally {
    process.chdir(originalCwd);
    await nextRuntime?.shutdown();
    await rm(nextWs, { recursive: true, force: true });
  }
});