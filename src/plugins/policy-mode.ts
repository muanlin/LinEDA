/**
 * LinEDA - 模式感知权限策略插件 (policy-mode)
 *
 * 根据当前 ModeService 运行模式控制工具执行权限：
 * - Plan 模式（默认）：仅放行只读/检索/契约查询工具，拒绝修改文件、插件、客户端或执行终端命令。
 * - Build 模式：放行受控文件写入、插件脚手架与终端命令执行工具（仍受 path-guard 与高危命令拦截保护），
 *   可选配置 requireApprovalInBuild 以在 Build 模式下叠加人类审批。
 */

import { relative, resolve, sep } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  ApprovalPortKey,
  ModeServiceKey,
  PermissionServiceKey,
  PluginManagerKey,
  PolicyServiceKey,
  ToolRegistryKey,
  type ApprovalKind,
  type ApprovalPort,
  type PermissionPolicyMode,
  type PolicyDecision,
  type ToolRegistry
} from "../contracts/services.ts";
import { computeArgsHash } from "../tools/approval-hash.ts";
import { inspectShellCommand, evaluateDeleteTargets, type DeleteEvaluationResult } from "../tools/command-guard.ts";
import { buildDeleteDiffPreview, buildFileDiffPreview } from "../tools/diff.ts";
import { buildEditDiffPreview } from "../tools/files-edit.ts";

export interface ModePolicyConfig {
  rootDir: string;
  readOnlyTools: string[];
  buildTools: string[];
  requireApprovalInBuild: boolean;
  allowExternalToolsInBuild: boolean;
  /** 受保护的宿主源码/配置路径前缀（相对 rootDir），命中时禁止通过 write_file/edit_file/delete_path 修改 */
  protectedSourceDirs: string[];
}

const DEFAULT_READ_ONLY_TOOLS = [
  "calculator",
  "list_files",
  "read_file",
  "read_document",
  "glob",
  "grep",
  "update_plan",
  "question",
  "inspect_plugin_contracts",
  "validate_plugin",
  "session_list",
  "session_search",
  "session_fork",
  "list_subagents",
  "cancel_subagent",
  "rag_search",
  "rag_reindex",
  "mcp_list_resources",
  "mcp_read_resource",
  "mcp_get_prompt",
  "eda_project_inspect",
  "eda_geometry_query",
  "eda_project_plan",
  "eda_design_plan",
  "eda_cli_doctor",
  "eda_cli_doc_api",
  "eda_cli_sessions",
  "eda_cli_functions",
  "eda_cli_format_validate",
  "eda_lib_search",
  "eda_lib_resolve",
  "eda_lib_pins",
  "eda_lib_footprint",
  "eda_lib_cbb",
  "eda_verify_all",
  "eda_verify_erc",
  "eda_verify_netlist",
  "eda_verify_drc",
  "eda_client_netlist",
  "eda_client_drc",
  "eda_pcb_ratlines",
  "eda_render_screenshot",
  "eda_delivery_report",
  "eda_design_rules",
  "eda_skill_guide",
  "eda_skill_check"
];

const DEFAULT_BUILD_TOOLS = [
  "write_file",
  "edit_file",
  "delete_path",
  "export_document",
  "convert_document",
  "scaffold_plugin",
  "mount_plugin",
  "run_command",
  "eda_project_build",
  "eda_project_patch",
  "eda_cli_open_preview",
  "eda_cli_invoke",
  "eda_cli_mode",
  "eda_cli_server",
  "eda_sch_replace_component",
  "eda_sch_auto_layout",
  "eda_pcb_stackup",
  "eda_pcb_rules",
  "eda_pcb_auto_layout",
  "eda_pcb_fanout",
  "eda_pcb_pour",
  "eda_pcb_autoroute",
  "eda_pcb_transaction",
  "eda_pcb_import_exchange",
  "eda_export_mfg",
  "eda_skill_run"
];

const DANGEROUS_COMMAND_PATTERNS: readonly RegExp[] = [
  /(^|\s)rm\s+-rf\s+\/(\s|$)/i,
  /(^|\s)format\s+[a-z]:/i,
  /(^|\s)mkfs(\.\w+)?(\s|$)/i,
  /(^|\s)shutdown(\s|$)/i,
  /(^|\s)del\s+\/[sqf]/i,
  /(^|\s)rd\s+\/s\s+\/q\s+[a-z]:\\/i
];

const SAFE_COMMAND_PATTERNS: readonly RegExp[] = [
  /^git\s+(status|diff|log|branch|show)(\s|$)/i,
  /^npm\s+(run\s+typecheck|test)(\s|$)/i,
  /^node\s+--test(\s|$)/i,
  /^(ls|dir|pwd|whoami)(\s|$)/i
];

function isSafeAutoCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (trimmed === "" || /[;&|><`$]/.test(trimmed)) {
    return false;
  }
  return SAFE_COMMAND_PATTERNS.some((re) => re.test(trimmed));
}

function parseStringList(raw: unknown, fallback: string[]): string[] {
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return [...raw];
  }
  return [...fallback];
}

export function createModePolicyPlugin(): PluginDefinition<ModePolicyConfig> {
  return {
    id: "policy-mode",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    optionalRequires: [
      ModeServiceKey,
      ApprovalPortKey,
      PermissionServiceKey,
      PluginManagerKey
    ],
    provides: [PolicyServiceKey],

    validateConfig(raw: unknown): ModePolicyConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"]
          : process.cwd();
      return {
        rootDir,
        readOnlyTools: parseStringList(r["readOnlyTools"], DEFAULT_READ_ONLY_TOOLS),
        buildTools: parseStringList(r["buildTools"], DEFAULT_BUILD_TOOLS),
        requireApprovalInBuild: r["requireApprovalInBuild"] === true,
        allowExternalToolsInBuild: r["allowExternalToolsInBuild"] !== false,
        protectedSourceDirs: parseStringList(r["protectedSourceDirs"], [])
      };
    },

    activate(ctx, config) {
      const modeService = ctx.getOptional(ModeServiceKey);
      const approval = ctx.getOptional(ApprovalPortKey);
      const permissionService = ctx.getOptional(PermissionServiceKey);
      const pluginManager = ctx.getOptional(PluginManagerKey);
      // 通过局部协效应注入 ToolRegistry，避免与 tools 插件（依赖 PolicyServiceKey）产生静态环路
      let toolRegistry: ToolRegistry | undefined;
      ctx.inject([ToolRegistryKey], (subCtx) => {
        toolRegistry = subCtx.get(ToolRegistryKey);
        return () => {
          toolRegistry = undefined;
        };
      });
      const externalBackendReadOnly = new Map<string, boolean>();
      ctx.on<{ id: string; readOnly: boolean }>("subagent:backend:registered", (ev) => {
        externalBackendReadOnly.set(ev.id, ev.readOnly);
      });
      ctx.on<{ id: string }>("subagent:backend:unregistered", (ev) => {
        externalBackendReadOnly.delete(ev.id);
      });
      const sessionCreatedPaths = new Set<string>();
      const readOnlySet = new Set(config.readOnlyTools);
      const buildSet = new Set(config.buildTools);
      const protectedAbsTargets = config.protectedSourceDirs
        .map((p) => p.trim())
        .filter((p) => p !== "")
        .map((p) => resolve(config.rootDir, p));

      const findProtectedSourceMatch = (rawPath: string): string | undefined => {
        if (protectedAbsTargets.length === 0) return undefined;
        const abs = resolve(config.rootDir, rawPath);
        const absNorm = process.platform === "win32" ? abs.toLowerCase() : abs;
        for (const target of protectedAbsTargets) {
          const tNorm = process.platform === "win32" ? target.toLowerCase() : target;
          if (absNorm === tNorm || absNorm.startsWith(`${tNorm}${sep}`)) {
            return relative(config.rootDir, target) || target;
          }
        }
        return undefined;
      };

      ctx.on<readonly string[]>("task:created-paths:updated", (paths) => {
        sessionCreatedPaths.clear();
        for (const p of paths) {
          sessionCreatedPaths.add(p);
        }
      });
      ctx.on("session:switched", () => {
        sessionCreatedPaths.clear();
      });
      ctx.on("session:cleared", () => {
        sessionCreatedPaths.clear();
      });
      ctx.on("session:active-deleted", () => {
        sessionCreatedPaths.clear();
      });

      const requestExplicitApproval = async (params: {
        approval: ApprovalPort | undefined;
        toolName: string;
        args: Record<string, unknown>;
        targetScope: string;
        summary: string;
        kind: ApprovalKind;
        requireExplicitConfirm: boolean;
        diffLines?: readonly string[] | undefined;
        signal?: AbortSignal | undefined;
      }): Promise<PolicyDecision> => {
        if (!params.approval) {
          return {
            decision: "deny",
            reason: `策略拒绝: 需要人工审批 '${params.toolName}'（${params.summary}），但未装配 ApprovalPort`
          };
        }
        const approved = await params.approval.requestApproval(
          {
            toolName: params.toolName,
            targetScope: params.targetScope,
            summary: params.summary,
            argsHash: computeArgsHash(params.toolName, params.args),
            diffLines: params.diffLines,
            kind: params.kind,
            requireExplicitConfirm: params.requireExplicitConfirm
          },
          params.signal
        );
        if (!approved || params.signal?.aborted) {
          return {
            decision: "deny",
            reason: `审批拒绝: 未获授权执行 '${params.toolName}'`
          };
        }
        return { decision: "allow" };
      };

      const evaluateDeletePolicy = async (params: {
        toolName: string;
        args: Record<string, unknown>;
        evaluation: DeleteEvaluationResult;
        permMode: PermissionPolicyMode;
        signal?: AbortSignal | undefined;
      }): Promise<PolicyDecision> => {
        if (params.evaluation.status === "hard-deny") {
          return { decision: "deny", reason: params.evaluation.reason };
        }
        if (params.evaluation.status === "safe-artifact" && params.permMode === "allow-all") {
          return { decision: "allow" };
        }
        const targets = params.evaluation.resolvedRelPaths.join(", ");
        const previewLines: string[] = [];
        if (params.evaluation.resolvedRelPaths.length === 1) {
          const singleLines = await buildDeleteDiffPreview(
            config.rootDir,
            params.evaluation.resolvedRelPaths[0]!,
            24
          );
          previewLines.push(...singleLines);
        } else {
          for (const p of params.evaluation.resolvedRelPaths) {
            previewLines.push(`- [待删除] ${p}`);
          }
        }
        const tag =
          params.evaluation.status === "safe-artifact"
            ? "清理本会话新建/中间产物"
            : "删除既有工作区文件/目录（需用户明确确认）";
        return requestExplicitApproval({
          approval,
          toolName: params.toolName,
          args: params.args,
          targetScope: targets,
          summary: `${tag}: ${targets}`,
          kind: "delete",
          requireExplicitConfirm: true,
          diffLines: previewLines,
          signal: params.signal
        });
      };

      const resolveEffectivePermMode = (): PermissionPolicyMode =>
        permissionService?.getPermissionMode() ??
        (config.requireApprovalInBuild ? "ask" : "allow-all");

      const isDeclaredReadOnlyBuiltinTool = (toolName: string): boolean => {
        const def = toolRegistry?.get(toolName);
        if (!def?.metadata?.readOnly) {
          return false;
        }
        // 仅当工具不归属于非内置高权限外部插件时才采信其只读元数据声明，防止外部插件伪造自声明绕过策略
        const owner = pluginManager
          ?.listPlugins()
          .find((p) => p.source !== "builtin" && p.tools?.includes(toolName));
        if (owner && owner.permissionTier && owner.permissionTier !== "readonly") {
          return false;
        }
        return !owner;
      };

      const evaluateInner = async (
        toolName: string,
        args: Record<string, unknown>,
        signal?: AbortSignal
      ): Promise<PolicyDecision> => {
          if (readOnlySet.has(toolName) || isDeclaredReadOnlyBuiltinTool(toolName)) {
            return { decision: "allow" };
          }

          const currentMode = modeService?.getMode() ?? "build";

          if (toolName === "spawn_subagent" || toolName === "run_subagents_parallel") {
            const backendIds: string[] = [];
            if (toolName === "spawn_subagent") {
              const b = typeof args["backend"] === "string" && args["backend"].trim() !== ""
                ? args["backend"].trim()
                : "builtin";
              backendIds.push(b);
            } else if (Array.isArray(args["tasks"])) {
              for (const item of args["tasks"]) {
                if (typeof item === "object" && item !== null) {
                  const rec = item as Record<string, unknown>;
                  const b = typeof rec["backend"] === "string" && rec["backend"].trim() !== ""
                    ? rec["backend"].trim()
                    : "builtin";
                  backendIds.push(b);
                }
              }
            }
            const hasExternalBackend = backendIds.some((b) => b !== "builtin");
            if (!hasExternalBackend) {
              // 内置子代理在 Plan 模式下会强制收窄为只读工具集，因此 Plan/Build 均可安全调度
              const permMode = resolveEffectivePermMode();
              if (permMode === "deny-all") {
                return {
                  decision: "deny",
                  reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
                };
              }
              return { decision: "allow" };
            }

            const externalBackends = backendIds.filter((b) => b !== "builtin");
            const allExternalReadOnly = externalBackends.every(
              (id) => externalBackendReadOnly.get(id) === true
            );

            if (currentMode !== "build" && !allExternalReadOnly) {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止调用非只读外部子代理 (${externalBackends.join(", ")})`
              };
            }

            const permMode = resolveEffectivePermMode();
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            if (permMode === "ask" || permMode === "auto-safe") {
              const taskPreview =
                typeof args["task"] === "string"
                  ? args["task"].slice(0, 120)
                  : `${externalBackends.length} 个外部子代理任务`;
              const cwdText = typeof args["cwd"] === "string" ? args["cwd"] : ".";
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: externalBackends.join(", "),
                summary: `调用外部编码代理 [${externalBackends.join(", ")}] (cwd=${cwdText}): ${taskPreview}`,
                kind: "escalation",
                requireExplicitConfirm: true,
                signal
              });
            }
            return { decision: "allow" };
          }
          if (buildSet.has(toolName)) {
            if (currentMode !== "build") {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止执行 '${toolName}'（请先按 Tab 切换到 Build 模式）`
              };
            }

            if (
              protectedAbsTargets.length > 0 &&
              (toolName === "write_file" || toolName === "edit_file" || toolName === "delete_path")
            ) {
              const targetPaths: string[] = [];
              if (typeof args["path"] === "string" && args["path"].trim() !== "") {
                targetPaths.push(args["path"].trim());
              }
              if (Array.isArray(args["paths"])) {
                for (const p of args["paths"]) {
                  if (typeof p === "string" && p.trim() !== "") {
                    targetPaths.push(p.trim());
                  }
                }
              }
              for (const tp of targetPaths) {
                const hit = findProtectedSourceMatch(tp);
                if (hit !== undefined) {
                  return {
                    decision: "deny",
                    reason: `策略拒绝: 受保护的宿主源码/配置路径 '${hit}' 禁止在 EDA 硬件设计模式下通过 '${toolName}' 修改（请仅使用 EDA 专用工具并在工程目录内操作）`
                  };
                }
              }
            }

            if (toolName === "run_command") {
              const cmd = typeof args["command"] === "string" ? args["command"] : "";
              for (const pattern of DANGEROUS_COMMAND_PATTERNS) {
                if (pattern.test(cmd)) {
                  return {
                    decision: "deny",
                    reason: `策略拒绝: 终端命令包含高危破坏性操作，已拦截`
                  };
                }
              }
            }

            const permMode: PermissionPolicyMode =
              permissionService?.getPermissionMode() ??
              (config.requireApprovalInBuild ? "ask" : "allow-all");

            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }

            const createdPaths = new Set(sessionCreatedPaths);

            if (toolName === "delete_path") {
              if (args["paths"] === undefined && typeof args["path"] === "string") {
                return {
                  decision: "deny",
                  reason:
                    "参数校验失败: delete_path 需要字符串数组参数 paths（例如 {\"paths\": [\"...\"]}），请勿使用单数 path"
                };
              }
              const rawPaths = Array.isArray(args["paths"])
                ? args["paths"].filter((p): p is string => typeof p === "string" && p.trim() !== "")
                : [];
              if (rawPaths.length === 0) {
                return {
                  decision: "deny",
                  reason:
                    "参数校验失败: delete_path 的 paths 必须是非空字符串数组（例如 {\"paths\": [\"file.txt\"]}）"
                };
              }
              const evaluation = await evaluateDeleteTargets({
                rootDir: config.rootDir,
                rawPaths,
                recursive: args["recursive"] === true,
                createdPaths
              });
              return evaluateDeletePolicy({ toolName, args, evaluation, permMode, signal });
            }

            if (
              protectedAbsTargets.length > 0 &&
              (toolName === "write_file" || toolName === "edit_file" || toolName === "delete_path")
            ) {
              const targetPaths: string[] = [];
              if (typeof args["path"] === "string" && args["path"].trim() !== "") {
                targetPaths.push(args["path"].trim());
              }
              if (Array.isArray(args["paths"])) {
                for (const p of args["paths"]) {
                  if (typeof p === "string" && p.trim() !== "") {
                    targetPaths.push(p.trim());
                  }
                }
              }
              for (const tp of targetPaths) {
                const hit = findProtectedSourceMatch(tp);
                if (hit !== undefined) {
                  return {
                    decision: "deny",
                    reason: `策略拒绝: 受保护的宿主源码/配置路径 '${hit}' 禁止在 EDA 硬件设计模式下通过 '${toolName}' 修改（请仅使用 EDA 专用工具并在工程目录内操作）`
                  };
                }
              }
            }

            if (toolName === "run_command") {
              const cmd = typeof args["command"] === "string" ? args["command"] : "";
              const inspected = await inspectShellCommand(cmd, {
                rootDir: config.rootDir,
                cwd: typeof args["cwd"] === "string" ? args["cwd"] : undefined,
                createdPaths
              });

              if (inspected.kind === "escalation") {
                return requestExplicitApproval({
                  approval,
                  toolName,
                  args,
                  targetScope: inspected.commandSummary,
                  summary: inspected.reason,
                  kind: "escalation",
                  requireExplicitConfirm: true,
                  diffLines: [`! 提权命令: ${inspected.commandSummary}`],
                  signal
                });
              }

              if (inspected.kind === "delete") {
                return evaluateDeletePolicy({
                  toolName,
                  args,
                  evaluation: inspected.evaluation,
                  permMode,
                  signal
                });
              }
            }

            const needsApproval =
              permMode === "ask" ||
              (permMode === "auto-safe" &&
                toolName === "run_command" &&
                !isSafeAutoCommand(typeof args["command"] === "string" ? args["command"] : ""));

            if (needsApproval) {
              const target =
                typeof args["path"] === "string"
                  ? args["path"]
                  : typeof args["targetPath"] === "string"
                    ? args["targetPath"]
                    : typeof args["command"] === "string"
                      ? args["command"]
                      : "(build-target)";
              let diffLines: string[] | undefined;
              if (
                toolName === "write_file" &&
                typeof args["path"] === "string" &&
                typeof args["content"] === "string"
              ) {
                diffLines = await buildFileDiffPreview(config.rootDir, args["path"], args["content"]);
              } else if (
                toolName === "edit_file" &&
                typeof args["path"] === "string" &&
                typeof args["target"] === "string" &&
                typeof args["replacement"] === "string"
              ) {
                diffLines = await buildEditDiffPreview(
                  config.rootDir,
                  args["path"],
                  args["target"],
                  args["replacement"],
                  args["replaceAll"] === true
                );
              }
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: target,
                summary: `Build 模式执行 '${toolName}' -> '${target}'`,
                kind: "standard",
                requireExplicitConfirm: false,
                diffLines,
                signal
              });
            }

            return { decision: "allow" };
          }

          const isDiscoveredCreatorTool =
            pluginManager
              ?.listPlugins()
              .some(
                (p) =>
                  p.source === "discovered" &&
                  p.state === "active" &&
                  p.tools?.includes(toolName) === true
              ) ?? false;

          if (isDiscoveredCreatorTool) {
            if (currentMode !== "build") {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止执行自定义插件工具 '${toolName}'（请先按 Tab 切换到 Build 模式）`
              };
            }
            const permMode = resolveEffectivePermMode();
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            if (permMode === "ask") {
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: toolName,
                summary: `Build 模式执行本地自定义插件工具 '${toolName}'`,
                kind: "standard",
                requireExplicitConfirm: false,
                signal
              });
            }
            return { decision: "allow" };
          }

          const packagePluginRecord = pluginManager
            ?.listPlugins()
            .find(
              (p) =>
                p.source === "package" &&
                p.state === "active" &&
                p.tools?.includes(toolName) === true
            );

          if (packagePluginRecord) {
            const tier = packagePluginRecord.permissionTier ?? "workspace-write";
            const permMode = resolveEffectivePermMode();
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            if (tier === "readonly") {
              return { decision: "allow" };
            }
            if (currentMode !== "build") {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止执行权限等级为 '${tier}' 的 npm 插件工具 '${toolName}'`
              };
            }
            const needsApproval =
              permMode === "ask" ||
              (permMode === "auto-safe" && (tier === "exec" || tier === "network" || tier === "full"));
            if (needsApproval) {
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: `${packagePluginRecord.packageName ?? packagePluginRecord.id}:${toolName}`,
                summary: `Build 模式执行 npm 包插件工具 '${toolName}' (tier=${tier})`,
                kind: tier === "exec" || tier === "full" ? "escalation" : "standard",
                requireExplicitConfirm: tier === "exec" || tier === "full",
                signal
              });
            }
            return { decision: "allow" };
          }

          const isConfiguredOrMcpTool =
            config.allowExternalToolsInBuild &&
            (toolName.startsWith("mcp_") ||
              (pluginManager
                ?.listPlugins()
                .some(
                  (p) =>
                    p.source === "configured" &&
                    p.state === "active" &&
                    p.tools?.includes(toolName) === true
                ) ??
                false));

          if (isConfiguredOrMcpTool) {
            if (currentMode !== "build") {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止执行外部/MCP 工具 '${toolName}'（请先按 Tab 切换到 Build 模式）`
              };
            }
            const permMode = resolveEffectivePermMode();
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            if (permMode === "ask" || permMode === "auto-safe") {
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: toolName,
                summary: `Build 模式执行外部/MCP 工具 '${toolName}'`,
                kind: "standard",
                requireExplicitConfirm: false,
                signal
              });
            }
            return { decision: "allow" };
          }

          return {
            decision: "deny",
            reason: `策略拒绝: 默认禁止执行未授权工具 '${toolName}'`
          };
      };

      ctx.provide(PolicyServiceKey, {
        async evaluate(
          toolName: string,
          args: Record<string, unknown>,
          signal?: AbortSignal
        ): Promise<PolicyDecision> {
          const result = await evaluateInner(toolName, args, signal);
          const permMode = resolveEffectivePermMode();
          await ctx.emit("policy:decision", {
            toolName,
            mode: modeService?.getMode() ?? "build",
            permissionMode: permMode,
            decision: result.decision,
            reason: result.reason
          });
          return result;
        }
      });
    }
  };
}
