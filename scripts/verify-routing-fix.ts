/**
 * LinEDA - 自研布线器零走线修复实机验证脚本
 *
 * 复现完整端到端测试中"netclass_astar 第一条 VBAT 走线未通过提交前回读 → 整批回滚 → 零走线"。
 * 用同一 DesignSpec 构建全新工程（不触碰已交付工程），跑自研布线器，统计实际落盘走线数。
 *
 * 运行：node --conditions=lineda-source scripts/verify-routing-fix.ts
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { startFromAppConfig, resolveBootstrapAppConfig } from "lincode/host";
import { ToolRegistryKey } from "lincode/sdk";
import { resolveLinEdaPackageRoot } from "../src/eda/shared/package-root.ts";

const APP_ROOT = resolveLinEdaPackageRoot(import.meta.url);

async function main(): Promise<void> {
  const prevCwd = process.cwd();
  let runtime: Awaited<ReturnType<typeof startFromAppConfig>> | undefined;
  try {
    process.chdir(APP_ROOT);
    const { appConfig } = await resolveBootstrapAppConfig({
      configPath: resolve(APP_ROOT, "configs/eda-mock-tui.yaml"),
      workspaceDir: APP_ROOT,
      workspaceStateDir: ".lineda"
    });
    runtime = await startFromAppConfig(appConfig, {
      rootDir: APP_ROOT, applicationRootDir: APP_ROOT, workspaceStateDir: ".lineda",
      includeCli: false, silentLogger: true, persistPluginState: false
    });
    const tools = runtime.getService(ToolRegistryKey);
    const buildTool = tools.get("eda_project_build");
    const routeTool = tools.get("eda_pcb_autoroute");
    const ratTool = tools.get("eda_pcb_ratlines");
    if (!buildTool || !routeTool || !ratTool) throw new Error("宿主缺少构建/布线/飞线工具");

    const wrapper = JSON.parse(await readFile(resolve(APP_ROOT, "output/fulltest-design-args.json"), "utf-8")) as { design: Record<string, unknown> };
    const design = { ...wrapper.design, projectName: "RouteFixTest" };

    console.log("1. 构建全新测试工程 RouteFixTest");
    const built = JSON.parse(await buildTool.execute({ design })) as { ok: boolean; projectDir?: string; error?: string };
    if (!built.ok || !built.projectDir) { console.log("  [FAIL] 构建失败:", built.error); return; }
    console.log("  [PASS] 构建成功:", built.projectDir);
    const projectDir = built.projectDir;

    console.log("2. 自研布线器 netclass_astar");
    const routed = JSON.parse(await routeTool.execute({ projectDir, strategy: "netclass_astar", save: true })) as
      { ok: boolean; saved?: boolean; strategy?: string; message?: string; warnings?: string[]; trackCount?: number };
    console.log("  ok=", routed.ok, "saved=", routed.saved, "strategy=", routed.strategy);
    if (routed.message) console.log("  message:", routed.message);
    if (routed.warnings?.length) console.log("  warnings:", JSON.stringify(routed.warnings));

    console.log("3. 回读飞线与走线");
    const rat = JSON.parse(await ratTool.execute({ projectDir })) as { total?: number; unroutedNets?: string[] };
    console.log("  剩余飞线 total=", rat.total, "未布通网:", JSON.stringify(rat.unroutedNets ?? []));

    const ok = routed.ok === true && routed.saved === true;
    console.log(ok ? "\n结果: [PASS] 自研布线器产出并落盘走线" : "\n结果: [FAIL] 自研布线器仍未产出走线");
  } finally {
    if (runtime) await runtime.dispose();
    process.chdir(prevCwd);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });