/**
 * LinEDA - EDA 测试共享运行时装配辅助
 *
 * 框架副本删除后，测试运行时一律经 lincode/host 公共宿主 API 装配：
 * 内置插件（tools / mode-manager / policy-mode / model-mock 等）以配置条目声明，
 * EDA 插件以源码态定义对象动态 mount（保持与 src/eda 服务同一模块实例，避免 instanceof 跨副本失真）。
 */

import { startFromAppConfig } from "lincode/host";
import type { PluginDefinition } from "lincode/sdk";
import { resolveLinEdaPackageRoot } from "../../src/eda/shared/package-root.ts";

export const APP_ROOT = resolveLinEdaPackageRoot(import.meta.url);

export type EdaTestRuntime = Awaited<ReturnType<typeof startFromAppConfig>>;

export interface BuiltinEntry {
  id: string;
  config?: unknown;
}

export interface EdaMount {
  plugin: PluginDefinition;
  config?: unknown;
}

/** EDA 只读工具名单（与 configs/eda-*.yaml 的 additionalReadOnlyTools 保持一致） */
export const EDA_READ_ONLY_TOOLS: readonly string[] = [
  "eda_project_inspect", "eda_geometry_query", "eda_project_plan", "eda_design_plan",
  "eda_decision_log",
  "eda_cli_doctor", "eda_cli_doc_api", "eda_cli_sessions", "eda_cli_functions", "eda_cli_format_validate",
  "eda_lib_search", "eda_lib_resolve", "eda_lib_pins", "eda_lib_footprint", "eda_lib_cbb",
  "eda_verify_all", "eda_verify_erc", "eda_verify_netlist", "eda_verify_drc",
  "eda_client_netlist", "eda_client_drc", "eda_pcb_ratlines",
  "eda_render_screenshot", "eda_delivery_report", "eda_design_rules", "eda_research",
  "web_search", "web_fetch",
  "eda_workflow_stage", "eda_independent_review", "eda_skill_guide", "eda_skill_check"
];

/** EDA 写入工具名单（与 configs/eda-*.yaml 的 additionalBuildTools 保持一致） */
export const EDA_BUILD_TOOLS: readonly string[] = [
  "eda_design_workflow", "eda_project_build", "eda_project_copy", "eda_project_retry_publish",
  "eda_cli_open_preview", "eda_cli_invoke", "eda_cli_mode", "eda_cli_server",
  "eda_sch_replace_component", "eda_sch_auto_layout",
  "eda_pcb_stackup", "eda_pcb_rules", "eda_pcb_auto_layout", "eda_pcb_fanout", "eda_pcb_pour",
  "eda_pcb_autoroute", "eda_route_design", "eda_pcb_transaction", "eda_pcb_import_exchange",
  "eda_export_mfg"
];

function toStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export async function startEdaTestRuntime(
  rootDir: string,
  builtins: readonly BuiltinEntry[],
  edaPlugins: readonly EdaMount[] = []
): Promise<EdaTestRuntime> {
  // LinCode 宿主目录的 policy-mode 以 trustToolMetadata:false 装配，EDA 工具分类必须经名单显式声明；
  // 这里自动注入与产品配置一致的 EDA 只读/写入名单，测试可用 additional* 字段继续追加。
  const plugins = builtins.map((entry) => {
    if (entry.id !== "policy-mode") return { ...entry };
    const cfg: Record<string, unknown> =
      typeof entry.config === "object" && entry.config !== null ? (entry.config as Record<string, unknown>) : {};
    return {
      ...entry,
      config: {
        ...cfg,
        additionalReadOnlyTools: [...EDA_READ_ONLY_TOOLS, ...toStringList(cfg["additionalReadOnlyTools"])],
        additionalBuildTools: [...EDA_BUILD_TOOLS, ...toStringList(cfg["additionalBuildTools"])]
      }
    };
  });
  const runtime = await startFromAppConfig(
    { plugins },
    {
      rootDir,
      applicationRootDir: APP_ROOT,
      workspaceStateDir: ".lineda",
      includeCli: false,
      silentLogger: true,
      persistPluginState: false
    }
  );
  for (const mount of edaPlugins) {
    await runtime.mount({
      plugin: mount.plugin,
      ...(mount.config !== undefined ? { config: mount.config } : {})
    });
  }
  return runtime;
}
