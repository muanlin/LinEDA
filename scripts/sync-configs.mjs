
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 这里是正式预设的唯一维护入口。七个 YAML 仍可单独传给 LinCode 宿主。
const root = new URL("../", import.meta.url);

const readOnlyTools = [
  "read_tool_output", "discover_tools", "eda_tool_search",
  "eda_project_inspect", "eda_geometry_query", "eda_project_plan", "eda_decision_log",
  "eda_independent_review", "eda_design_plan",
  "eda_cli_doctor", "eda_cli_doc_api", "eda_cli_sessions", "eda_cli_functions", "eda_cli_format_validate",
  "eda_lib_search", "eda_lib_resolve", "eda_lib_pins", "eda_lib_footprint", "eda_lib_cbb",
  "eda_verify_all", "eda_verify_erc", "eda_verify_netlist", "eda_verify_drc",
  "eda_client_netlist", "eda_client_drc", "eda_pcb_ratlines", "eda_render_screenshot",
  "eda_delivery_report", "eda_design_rules", "eda_research", "web_search", "web_fetch",
  "eda_workflow_stage", "eda_skill_guide", "eda_skill_check"
];
const buildTools = [
  "eda_project_build", "eda_project_copy", "eda_project_retry_publish", "eda_cli_open_preview", "eda_cli_invoke",
  "eda_cli_mode", "eda_cli_server", "eda_sch_replace_component", "eda_sch_mark_nc", "eda_sch_auto_layout",
  "eda_pcb_import_changes", "eda_pcb_stackup", "eda_pcb_rules", "eda_pcb_auto_layout", "eda_pcb_fanout", "eda_pcb_pour",
  "eda_pcb_autoroute", "eda_route_design", "eda_pcb_transaction", "eda_pcb_import_exchange", "eda_export_mfg"
];
const protectedSourceDirs = ["src", "bin", "scripts", "tests", "configs", "package.json", "tsconfig.json"];
const reviewTools = [
  "eda_project_inspect", "eda_geometry_query", "eda_verify_all", "eda_verify_erc", "eda_verify_netlist",
  "eda_verify_drc", "eda_client_drc", "eda_client_netlist", "eda_pcb_ratlines", "eda_render_screenshot", "eda_design_rules"
];

const plugin = (id, config) => config === undefined ? { id } : { id, config };
const host = (...ids) => ids.map((id) => plugin(id));
const app = (id, subpath, config) => ({
  id, packageName: "lineda", subpath, ...(config === undefined ? {} : { config })
});
const eda = (name, config) => app("eda-" + name, "./eda/plugins/" + name, config);
const policy = ({ benchmark = false, protectedSources = false } = {}) => plugin("policy-mode", {
  ...(benchmark ? {} : { requireApprovalInBuild: true }),
  ...(protectedSources ? { protectedSourceDirs } : {}),
  additionalReadOnlyTools: readOnlyTools,
  additionalBuildTools: buildTools
});
const mode = (defaultPermission = "auto-safe") => plugin("mode-manager", { defaultMode: "build", defaultPermission });
const storage = (dir = ".lineda/sessions") => plugin("storage-jsonl", { dir });
const sessions = plugin("session-manager", { exportDir: ".lineda/exports" });
const tools = (maxOutputChars) => plugin("tools", { toolTimeoutMs: 300000, maxOutputChars });
const context = (maxMessages, maxToolOutputChars, maxTotalChars) => plugin("context-basic", {
  maxMessages, maxToolOutputChars, ...(maxTotalChars === undefined ? {} : { maxTotalChars })
});
const compaction = (maxContextTokens, thresholdRatio, preserveRecentGroups, maxUncompactedMessages) =>
  plugin("compaction-basic", { maxContextTokens, thresholdRatio, preserveRecentGroups, maxUncompactedMessages });
const loop = (maxSteps, maxToolCalls, budgetRunwaySteps) => plugin("agent-loop", {
  maxSteps, ...(budgetRunwaySteps === undefined ? {} : { budgetRunwaySteps }), maxToolCalls
});

const workspaceTools = host("tool-files-read", "tool-document", "tool-code-search", "tool-question");
const edaTools = (workflowConfig) => [
  ...["eprj3", "verify", "cli", "library", "manufacture", "tool-search"].map((name) => eda(name)),
  plugin("tool-web"), eda("workflow", workflowConfig), eda("jlc-skill")
];
const tui = (version) => [
  app("lineda-tui-logo", "./tui/plugins/logo"),
  app("lineda-updater", "./tui/plugins/update"),
  plugin("cli-tui", { productName: "LinEDA", productVersion: version })
];
const web = [plugin("web-ui", { host: "127.0.0.1", port: 3847 }), eda("web-panel")];

function mockProfile(isTui, version) {
  const reply = isTui
    ? "已就绪 LinEDA（Mock 模型 · 独立 LinCode 宿主），可使用 eda_design_plan / eda_project_inspect / eda_geometry_query / eda_verify_all 进行离线工程分析。"
    : "LinEDA Web 工作台已启动（Mock 模型 · 独立 LinCode 宿主），可通过 /models 切换真实多模态模型。";
  return [
    plugin("model-mock", { replies: [reply] }), mode(), ...(isTui ? host("approval-tui") : []),
    policy(), tools(6000), ...workspaceTools, ...edaTools(), plugin("sandbox-local"),
    isTui ? plugin("session-memory") : storage(),
    context(80, 6000, 160000), compaction(500000, 0.8, 6, 32), loop(100, 160),
    ...host("commands", "dialog-selector", "task-plan"), sessions, plugin("plugin-manager"),
    ...(isTui ? tui(version) : web)
  ];
}

function bailianProfile(profile, isTui, version) {
  // Pro 默认直接执行工具，启用思考时才发送 reasoningEffort；Flash 与 Pro 均默认启用按需工具懒加载与 500k/80% 自动压缩。
  const pro = profile === "pro";
  const model = pro
    ? { profile, enableThinking: false, temperature: 0.3, compactTools: true, reasoningEffort: "low" }
    : { profile, compactTools: true };
  return [
    app("model-bailian", "./plugins/model-bailian", model),
    storage(), mode(), ...(isTui ? host("approval-tui") : []), policy({ protectedSources: true }),
    tools(16000), plugin("sandbox-local"), ...workspaceTools,
    ...edaTools(pro ? { decisionProfile: "deepseek-v4-pro" } : undefined),
    context(1000, 16000, 2000000),
    compaction(500000, 0.8, pro ? 3 : 6, 0),
    ...host("task-plan", "trajectory", "hooks", "commands", ...(isTui ? ["dialog-selector"] : [])),
    sessions, plugin("plugin-manager"), loop(100, 160, pro ? 16 : undefined),
    plugin("subagent", { readOnlyTools: reviewTools }), ...(isTui ? tui(version) : web)
  ];
}

// 无人值守基准的 allow-all 只用于隔离工程。原厂 DeepSeek 配置通过 LinCode v1.6.0 model-manager 装配，不使用百炼适配器。
const benchmark = [
  plugin("model-manager", { providerId: "deepseek", modelId: "deepseek-flash", thinkingLevel: "low" }),
  storage(".lineda/benchmark-sessions"), mode("allow-all"), policy({ benchmark: true }),
  tools(14000), plugin("tool-document"), ...["cli", "library", "eprj3", "verify", "manufacture"].map((name) => eda(name)),
  plugin("tool-web"), eda("workflow"), context(200, 14000), plugin("trajectory"), loop(60, 90)
];

// 只通过显式 --framework-files / --patch 加载，不改七套产品预设。
const frameworkFiles = {
  plugins: [
    { id: "tool-files-write", enabled: true, config: { enabledTools: ["copy_file", "move_file", "create_directory"] } },
    plugin("policy-mode", {
      protectedSourceDirs: [...protectedSourceDirs, "package-lock.json", "deps", "node_modules", ".lineda", ".lincode", "output"],
      permissionRules: [
        { tool: "write_file", effect: "deny" },
        ...["copy_file", "move_file", "create_directory"].flatMap((tool) =>
          ["*.eprj3", "*.esch2", "*.epcb2", "*.epan2", "*.ecfg", "*.evar", ".lineda-offline-draft.json"]
            .map((name) => ({ tool, path: "**/" + name, effect: "deny" })))
      ]
    })
  ]
};

function configLines(config) {
  return Object.entries(config).flatMap(([key, value]) => Array.isArray(value)
    ? ["      " + key + ":", ...value.map((item) => "        - " + JSON.stringify(item))]
    : ["      " + key + ": " + JSON.stringify(value)]);
}

function syncFile(name, output, check) {
  const path = new URL("configs/" + name, root);
  if (!check) {
    writeFileSync(path, output, "utf8");
  } else if (readFileSync(path, "utf8").replace(/\r\n/g, "\n") !== output) {
    throw new Error(name + " 与预设不同步，请运行 npm run configs:sync");
  }
}

export function syncConfigs({ check = false } = {}) {
  const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const profiles = {
    "eda-mock-tui.yaml": mockProfile(true, version),
    "eda-web.yaml": mockProfile(false, version),
    "eda-deepseek-tui.yaml": bailianProfile("flash", true, version),
    "eda-deepseek-web.yaml": bailianProfile("flash", false, version),
    "eda-bailian-pro-tui.yaml": bailianProfile("pro", true, version),
    "eda-bailian-pro-web.yaml": bailianProfile("pro", false, version),
    "eda-benchmark.yaml": benchmark
  };
  for (const [name, plugins] of Object.entries(profiles)) {
    const lines = ["# 由 scripts/sync-configs.mjs 生成，请编辑源文件后运行 npm run configs:sync。", "plugins:"];
    for (const { id, packageName, subpath, config } of plugins) {
      lines.push("  - id: " + id);
      if (packageName) lines.push("    packageName: " + packageName, "    subpath: " + subpath);
      if (config) lines.push("    config:", ...configLines(config));
    }
    syncFile(name, lines.join("\n") + "\n", check);
  }
  syncFile("framework-files.json", JSON.stringify(frameworkFiles, null, 2) + "\n", check);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncConfigs({ check: process.argv.includes("--check") });
}
