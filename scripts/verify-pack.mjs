/**
 * LinEDA - 产品入口打包安装验收脚本（跨版本复用）
 *
 * 用法：node scripts/verify-pack.mjs [--tgz <已打好的 lineda 包路径>]
 *       [--lincode-tgz <另一个 LinCode 运行时包，替换嵌套依赖后验证同一插件产物>]
 * 流程：npm pack（可跳过）→ 仓库外临时目录安装 → 从独立工程目录启动产品入口
 *       headless 冒烟与 --version → 经 lincode/host 装配 LinEDA 插件子路径并跑
 *       Type-C LDO 离线链路（构建/解析/几何/全量校验）→ 断言单位红线与落点 → 清理。
 * 仅本地离线验证；嘉立创EDA客户端实机复核不在本脚本范围。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const tgzArgIndex = argv.indexOf("--tgz");
const parent = mkdtempSync(join(tmpdir(), "lineda-pack-"));
const npmCliJs = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");

function run(args, cwd) {
  // 优先以当前 node 直接执行 npm-cli.js，避免 Windows .cmd shim 需要 shell 拼接参数
  const res = existsSync(npmCliJs)
    ? spawnSync(process.execPath, [npmCliJs, ...args], { cwd, stdio: "inherit" })
    : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
        cwd, stdio: "inherit", shell: process.platform === "win32"
      });
  assert.equal(res.status, 0, `npm ${args.join(" ")} 失败（cwd=${cwd}）`);
}

try {
  // 1. 打包（prepack 自动构建 dist）
  let tgzPath;
  if (tgzArgIndex >= 0 && argv[tgzArgIndex + 1]) {
    tgzPath = resolve(argv[tgzArgIndex + 1]);
    assert.ok(existsSync(tgzPath), `指定的包不存在: ${tgzPath}`);
  } else {
    run(["pack", "--pack-destination", parent], repoRoot);
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8"));
    tgzPath = join(parent, `${pkg.name}-${pkg.version}.tgz`);
    assert.ok(existsSync(tgzPath), `打包产物缺失: ${tgzPath}`);
  }

  // 2. 仓库外安装应用包
  const appDir = join(parent, "app");
  const projectDir = join(parent, "project");
  mkdirSync(appDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "le-pack-app", private: true, version: "0.0.0" }, null, 2));
  run(["install", tgzPath], appDir);
  const appRoot = join(appDir, "node_modules", "lineda");
  assert.ok(existsSync(join(appRoot, "dist/bin/lineda.js")), "产品入口未随包发布");

  // 2b. 可选：替换嵌套 LinCode 运行时为另一版本（同一 LinEDA 插件产物的跨版本验证）
  const lcIdx = argv.indexOf("--lincode-tgz");
  let swappedLinCode = false;
  if (lcIdx >= 0 && argv[lcIdx + 1]) {
    const lcTgz = resolve(argv[lcIdx + 1]);
    assert.ok(existsSync(lcTgz), `LinCode 包不存在: ${lcTgz}`);
    const nested = join(appRoot, "node_modules", "lincode");
    rmSync(nested, { recursive: true, force: true });
    mkdirSync(nested, { recursive: true });
    const untar = spawnSync("tar", ["-xzf", lcTgz, "-C", nested, "--strip-components=1"], { stdio: "inherit" });
    assert.equal(untar.status, 0, "替换 LinCode 运行时失败");
    swappedLinCode = true;
    console.log(`[verify-pack] 已替换嵌套 LinCode 运行时: ${lcTgz}`);
  }

  // 3. 从独立工程目录 headless 冒烟（Mock 配置，固定回复）+ 产品版本输出
  const smoke = spawnSync(
    process.execPath,
    [join(appRoot, "dist/bin/lineda.js"), "--config", join(appRoot, "configs/eda-mock-tui.yaml"),
      "--no-local-config", "--print", "你好", "--no-update-check"],
    { cwd: projectDir, encoding: "utf-8", env: { ...process.env, LINEDA_DEFAULT_PROFILE: "mock" } }
  );
  assert.equal(smoke.status, 0, `产品入口冒烟失败: ${smoke.stderr}`);
  assert.ok(smoke.stdout.includes("已就绪 LinEDA"), `冒烟回复异常: ${smoke.stdout}`);
  const versionOut = spawnSync(
    process.execPath,
    [join(appRoot, "dist/bin/lineda.js"), "--version"],
    { cwd: projectDir, encoding: "utf-8" }
  );
  assert.equal(versionOut.status, 0);
  assert.ok(/^LinEDA v\d/.test(versionOut.stdout.trim()), `产品版本输出异常: ${versionOut.stdout}`);
  assert.ok(versionOut.stdout.includes("LinCode runtime v"), `缺少运行时版本: ${versionOut.stdout}`);
  console.log(`[verify-pack] headless 冒烟通过 · ${versionOut.stdout.trim()}`);

  // 工作区没有 .env 时，从独立凭证名装配百炼；退出交互，不发送模型请求。
  const credentialsPath = join(parent, "test-credentials.json");
  writeFileSync(credentialsPath, JSON.stringify({ BAILIAN_API_KEY: "offline-pack-test" }));
  const bailianEnv = { ...process.env, LINCODE_CREDENTIALS_PATH: credentialsPath, LINEDA_MODEL_PREF_PATH: "off",
    LINCODE_MODELS_CONFIG_PATH: join(parent, "models.json"), LINCODE_CLIENT_PREFS_PATH: join(parent, "prefs.json") };
  delete bailianEnv.DASHSCOPE_API_KEY;
  delete bailianEnv.LINEDA_DEFAULT_PROFILE;
  delete bailianEnv.DEEPSEEK_API_KEY;
  delete bailianEnv.BAILIAN_API_KEY;
  const bailian = spawnSync(
    process.execPath,
    [join(appRoot, "dist/bin/lineda.js"), "--config", join(appRoot, "configs/eda-deepseek-tui.yaml"), "--no-update-check"],
    { cwd: projectDir, env: bailianEnv, input: "/exit\n", encoding: "utf-8", timeout: 15_000 }
  );
  assert.equal(bailian.status, 0, `百炼凭证装配失败: ${bailian.stderr}`);
  assert.match(bailian.stdout, /阿里云百炼.*deepseek-v4-pro/i);

  // 4. 装配 + LDO 离线链路（脚本置于应用目录，cwd 为工程目录）
  copyFileSync(join(repoRoot, "examples/08-typec-ldo-benchmark/design.spec.json"), join(projectDir, "design.spec.json"));
  const probePath = join(appDir, "verify-pack-probe.mjs");
  writeFileSync(probePath, `
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Eprj3EngineServiceKey, EdaVerifyServiceKey } from "lineda/sdk";
const appRoot = resolve(import.meta.dirname, "node_modules/lineda");
const req = createRequire(resolve(appRoot, "package.json"));
const { startFromAppConfig, resolveBootstrapAppConfig } = await import(pathToFileURL(req.resolve("lincode/host")).href);
const { CommandRegistryKey, ToolRegistryKey, TuiLogoKey } = await import(pathToFileURL(req.resolve("lincode/sdk")).href);
const lcPkg = JSON.parse(await readFile(req.resolve("lincode/package.json"), "utf-8"));
const ws = process.cwd();
const { appConfig } = await resolveBootstrapAppConfig({
  configPath: resolve(appRoot, "configs/eda-mock-tui.yaml"),
  workspaceDir: ws, workspaceStateDir: ".lineda"
});
const runtime = await startFromAppConfig(appConfig, {
  rootDir: ws, applicationRootDir: appRoot, workspaceStateDir: ".lineda",
  includeCli: false, silentLogger: true
});
try {
  const requests = [];
  const notices = [];
  const originalFetch = globalThis.fetch;
  let updateCheck;
  try {
    globalThis.fetch = async (url, init) => {
      requests.push(String(url));
      if (String(url) === 'https://github.com/muanlin/LinCode/releases/latest') {
        if (init?.method !== 'HEAD' || init.redirect !== 'manual') throw new Error('Unexpected release probe options');
        return Response.redirect('https://github.com/muanlin/LinCode/releases/tag/v' + lcPkg.version);
      }
      throw new Error('Unexpected network request in package smoke test');
    };
    const capture = (line) => notices.push(line);
    const commands = runtime.getService(CommandRegistryKey);
    for (const name of ["/eda-new", "/eda-layout"]) {
      if (!commands.list().some((cmd) => cmd.name === name)) throw new Error("缺少设计命令 " + name);
    }
    assertUpdateMenu(commands.search('/up'));
    updateCheck = await commands.executeWithResult('/update rely', ws, {
      info: capture, warn: capture, error: capture, raw: capture
    });
  } finally { globalThis.fetch = originalFetch; }
  const names = runtime.getService(ToolRegistryKey).list().map((t) => t.name);
  const spec = JSON.parse(await readFile(resolve(ws, "design.spec.json"), "utf-8"));
  const eprj3 = runtime.getService(Eprj3EngineServiceKey);
  const verify = runtime.getService(EdaVerifyServiceKey);
  const build = await eprj3.buildDesign(spec, { projectDir: "typec-ldo", mode: "offline" });
  const report = await verify.verifyProject(build.projectDir, { designSpec: spec });
  const geometry = await eprj3.queryGeometry(build.projectDir);
  const schJ1 = geometry.sheets[0].components.find((c) => c.designator === "J1");
  const pcbJ1 = geometry.pcbs[0].components.find((c) => c.designator === "J1");
  console.log("RESULT:" + JSON.stringify({
    lincodeVersion: lcPkg.version,
    updateCheck: updateCheck.handled && updateCheck.action === 'none' && requests.length === 1 &&
      requests[0].includes('/muanlin/LinCode/') && notices.some((line) => line.includes('无需升级')),
    logoRows: runtime.getService(TuiLogoKey).renderLines(false).length,
    tools: names.filter((n) => n.startsWith("eda_")),
    buildOk: build.ok, written: build.written, mode: build.instantiationMode,
    projectDir: build.projectDir, verifyOk: report.ok,
    errors: report.errorCount, warnings: report.warningCount,
    gates: report.gatesExecuted, schJ1: schJ1.origin, pcbJ1: pcbJ1.origin
  }));
} finally { await runtime.shutdown(); }
function assertUpdateMenu(entries) {
  if (!entries.some((entry) => entry.name === '/update rely')) throw new Error('更新菜单缺少 /update rely');
}
`);
  const probe = spawnSync(process.execPath, [probePath], { cwd: projectDir, encoding: "utf-8" });
  assert.equal(probe.status, 0, `打包态链路验证失败: ${probe.stderr}`);
  const line = probe.stdout.split("\n").find((l) => l.startsWith("RESULT:"));
  assert.ok(line, `缺少结果输出: ${probe.stdout}`);
  const result = JSON.parse(line.slice("RESULT:".length));
  assert.equal(result.updateCheck, true, "安装包启动后 /update rely 应只访问 LinCode 发布渠道");

  // 5. 断言：工具集、离线链路、单位红线、工程落点
  assert.equal(result.logoRows, 4, "安装包应能装配 LinEDA TUI Logo 插件");
  for (const name of [
    "eda_design_workflow", "eda_project_inspect", "eda_geometry_query", "eda_design_plan", "eda_project_build",
    "eda_verify_all", "eda_verify_erc", "eda_verify_netlist", "eda_verify_drc"
  ]) {
    assert.ok(result.tools.includes(name), `缺少工具 ${name}`);
  }
  assert.equal(result.buildOk, true);
  assert.equal(result.written, true);
  assert.equal(result.mode, "offline");
  assert.equal(result.verifyOk, true);
  assert.equal(result.errors, 0);
  assert.deepEqual([...result.gates].sort(), ["drc", "erc", "format", "intent", "lint", "netlist"]);
  assert.deepEqual(result.schJ1, { x: 100, y: 400 }, "原理图坐标必须为 10 mil 单位");
  assert.deepEqual(result.pcbJ1, { x: 260, y: 580 }, "PCB 坐标必须为 mil 单位");
  assert.equal(relative(realpathSync(result.projectDir), realpathSync(join(projectDir, "typec-ldo"))), "", "工程必须写入启动目录");
  assert.ok(existsSync(join(projectDir, "typec-ldo/.lineda-offline-draft.json")), "离线草稿标记缺失");
  console.log(`[verify-pack] 打包安装 + 产品入口 + LDO 离线链路全部通过（LinCode 运行时 v${result.lincodeVersion}${swappedLinCode ? "，替换版本" : "，随包版本"}）`);
  console.log(`[verify-pack] 包: ${tgzPath}`);
} finally {
  rmSync(parent, { recursive: true, force: true });
}
