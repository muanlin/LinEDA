/**
 * LinEDA - 插件构建模板与契约摘要渲染器 (plugin-builder-templates)
 *
 * 为 plugin-builder 提供可独立测试的契约摘要与 single-file / standalone npm 包模板生成。
 */

import { relative } from "node:path";
import { PLUGIN_API_VERSION } from "../contracts/plugin.ts";
import type { PluginPermissionTier } from "../contracts/services.ts";

export const CONTRACT_SUMMARY = {
  apiVersion: PLUGIN_API_VERSION,
  sdkEntry: "src/sdk.ts",
  guideDoc: "docs/PLUGIN_BUILDING_GUIDE.md",
  serviceKeys: [
    { key: "ModelProviderKey", id: "model.provider", dshNames: ["model", "llm", "modelProvider"] },
    { key: "ModelSwitcherKey", id: "model.switcher", dshNames: ["modelSwitcher", "model.switcher"] },
    { key: "ToolRegistryKey", id: "tool.registry", dshNames: ["tools", "toolRegistry"] },
    { key: "ToolExecutorKey", id: "tool.executor", dshNames: ["toolExecutor"] },
    { key: "PolicyServiceKey", id: "policy.service", dshNames: ["policy"] },
    { key: "ApprovalPortKey", id: "approval.port", dshNames: ["approval"] },
    { key: "SessionServiceKey", id: "session.service", dshNames: ["session"] },
    { key: "SessionManagerKey", id: "session.manager", dshNames: ["sessions", "sessionManager"] },
    { key: "CommandRegistryKey", id: "command.registry", dshNames: ["commands", "commandRegistry"] },
    { key: "DialogServiceKey", id: "ui.dialog", dshNames: ["dialog", "modal"] },
    { key: "ContextBuilderKey", id: "context.builder", dshNames: ["context", "context.builder"] },
    { key: "CompactionServiceKey", id: "context.compaction", dshNames: ["compaction", "context.compaction"] },
    { key: "AgentRunnerKey", id: "agent.runner", dshNames: ["agent", "agentRunner", "agent.runner"] },
    { key: "SubagentServiceKey", id: "agent.subagent", dshNames: ["subagent", "subagents", "agent.subagent"] },
    { key: "RagServiceKey", id: "rag.service", dshNames: ["rag", "rag.service"] },
    { key: "ModeServiceKey", id: "runtime.mode", dshNames: ["mode", "runtime.mode"] },
    { key: "PermissionServiceKey", id: "permission.service", dshNames: ["permission", "permission.service"] },
    { key: "TaskPlanServiceKey", id: "task.plan", dshNames: ["plan", "task.plan"] },
    { key: "SandboxServiceKey", id: "sandbox.service", dshNames: ["sandbox", "sandbox.service"] },
    { key: "HookServiceKey", id: "runtime.hooks", dshNames: ["hooks", "runtime.hooks"] },
    { key: "UpdaterServiceKey", id: "runtime.updater", dshNames: ["updater", "runtime.updater"] },
    { key: "TrajectoryServiceKey", id: "agent.trajectory", dshNames: ["trajectory", "agent.trajectory"] },
    { key: "PluginManagerKey", id: "plugin.manager", dshNames: ["plugins", "pluginManager", "plugin.manager"] },
    { key: "WebServerServiceKey", id: "ui.web.server", dshNames: ["web", "webServer", "ui.web.server"] },
    { key: "Eprj3EngineServiceKey", id: "eda.eprj3", dshNames: ["eprj3", "edaEprj3", "eda.eprj3"] },
    { key: "JlcCliServiceKey", id: "eda.cli", dshNames: ["jlcCli", "edaCli", "eda.cli"] },
    { key: "EdaLibraryServiceKey", id: "eda.library", dshNames: ["edaLibrary", "eda.library"] },
    { key: "EdaVerifyServiceKey", id: "eda.verify", dshNames: ["edaVerify", "eda.verify"] },
    { key: "EdaManufactureServiceKey", id: "eda.manufacture", dshNames: ["edaManufacture", "eda.manufacture"] },
    { key: "EdaWorkflowServiceKey", id: "eda.workflow", dshNames: ["edaWorkflow", "eda.workflow"] },
    { key: "EdaJlcSkillServiceKey", id: "eda.jlc.skill", dshNames: ["jlcSkill", "edaJlcSkill", "eda.jlc.skill"] }
  ],
  pluginStyles: {
    native: "export default function createPlugin(): PluginDefinition { id, version, apiVersion: PLUGIN_API_VERSION, requires, optionalRequires, provides, validateConfig, activate(ctx, config) }",
    dsh: "export const name = '...'; export const inject = ['tools']; export function apply(ctx, config) { ctx.effect(...); }",
    npm: "package.json (type='module', lineda.apiVersion='1.0', lineda.entry='./index.mjs') + index.mjs (ESM createPlugin / apply)"
  }
};

export function toPosixImport(fromDir: string, sdkAbsPath: string): string {
  let rel = relative(fromDir, sdkAbsPath).replace(/\\/g, "/");
  if (!rel.startsWith(".")) {
    rel = `./${rel}`;
  }
  return rel;
}

export function toSafeIdentifier(pluginId: string): string {
  const cleaned = pluginId.replace(/[^a-zA-Z0-9_]/g, "_");
  return cleaned.length > 0 && !/^[0-9]/.test(cleaned) ? cleaned : `plugin_${cleaned}`;
}

export function renderNativeTemplate(
  pluginId: string,
  kind: "tool" | "command" | "service",
  sdkImportPath: string,
  description: string
): string {
  const fnName = `create_${toSafeIdentifier(pluginId)}_plugin`;
  if (kind === "command") {
    return `import {
  CommandRegistryKey,
  PLUGIN_API_VERSION,
  type PluginDefinition
} from "${sdkImportPath}";

export default function ${fnName}(): PluginDefinition {
  return {
    id: ${JSON.stringify(pluginId)},
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [CommandRegistryKey],

    activate(ctx) {
      const commands = ctx.get(CommandRegistryKey);
      ctx.onDispose(
        commands.register({
          name: "/${pluginId}",
          description: ${JSON.stringify(description)},
          usage: "/${pluginId} [arg]",
          execute(cmdCtx) {
            cmdCtx.io.info(\`[${pluginId}] 收到参数: \${cmdCtx.rawArgs || "(无)"}\`);
          }
        })
      );
    }
  };
}
`;
  }

  if (kind === "service") {
    return `import {
  PLUGIN_API_VERSION,
  defineServiceKey,
  type PluginDefinition
} from "${sdkImportPath}";

export interface CustomService {
  ping(): string;
}

export const CustomServiceKey = defineServiceKey<CustomService>("custom.${pluginId}");

export default function ${fnName}(): PluginDefinition {
  return {
    id: ${JSON.stringify(pluginId)},
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [CustomServiceKey],

    activate(ctx) {
      ctx.provide(CustomServiceKey, {
        ping: () => "pong"
      });
    }
  };
}
`;
  }

  const toolName = toSafeIdentifier(pluginId);
  return `import {
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition
} from "${sdkImportPath}";

export default function ${fnName}(): PluginDefinition {
  return {
    id: ${JSON.stringify(pluginId)},
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    activate(ctx) {
      const registry = ctx.get(ToolRegistryKey);
      ctx.onDispose(
        registry.register({
          name: ${JSON.stringify(toolName)},
          description: ${JSON.stringify(description)},
          parameters: {
            type: "object",
            properties: {
              input: { type: "string", description: "输入文本" }
            },
            required: ["input"],
            additionalProperties: false
          },
          async execute(args) {
            const input = args["input"];
            if (typeof input !== "string") {
              throw new Error("参数校验失败: input 必须是字符串");
            }
            return \`[${pluginId}] \${input}\`;
          }
        })
      );
    }
  };
}
`;
}

export function renderDshTemplate(
  pluginId: string,
  kind: "tool" | "command" | "service",
  sdkImportPath: string,
  description: string
): string {
  if (kind === "command") {
    return `import type { DshContext } from "${sdkImportPath}";

export const name = ${JSON.stringify(pluginId)};
export const inject = ["commands"] as const;

export function apply(ctx: DshContext): void {
  ctx.effect(() =>
    ctx.commands.register({
      name: "/${pluginId}",
      description: ${JSON.stringify(description)},
      usage: "/${pluginId} [arg]",
      execute(cmdCtx) {
        cmdCtx.io.info(\`[${pluginId}] 收到参数: \${cmdCtx.rawArgs || "(无)"}\`);
      }
    })
  );
}
`;
  }

  if (kind === "service") {
    return `import type { DshContext } from "${sdkImportPath}";

export const name = ${JSON.stringify(pluginId)};
export const provide = ["custom.${pluginId}"] as const;

export function apply(ctx: DshContext): void {
  ctx.set("custom.${pluginId}", {
    ping: () => "pong"
  });
}
`;
  }

  const toolName = toSafeIdentifier(pluginId);
  return `import { defineTool, type DshContext } from "${sdkImportPath}";

export const name = ${JSON.stringify(pluginId)};
export const inject = ["tools"] as const;

export function apply(ctx: DshContext): void {
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: ${JSON.stringify(toolName)},
        description: ${JSON.stringify(description)},
        parameters: {
          type: "object",
          properties: {
            input: { type: "string", description: "输入文本" }
          },
          required: ["input"],
          additionalProperties: false
        },
        async execute(args) {
          const input = args["input"];
          if (typeof input !== "string") {
            throw new Error("参数校验失败: input 必须是字符串");
          }
          return \`[${pluginId}] \${input}\`;
        }
      })
    )
  );
}
`;
}

export function renderNpmEntryMjs(
  pluginId: string,
  style: "native" | "dsh",
  kind: "tool" | "command" | "service",
  description: string
): string {
  const toolName = toSafeIdentifier(pluginId);
  if (style === "dsh") {
    if (kind === "command") {
      return `export const name = ${JSON.stringify(pluginId)};
export const inject = ["commands"];

export function apply(ctx) {
  ctx.effect(() =>
    ctx.commands.register({
      name: "/${pluginId}",
      description: ${JSON.stringify(description)},
      usage: "/${pluginId} [arg]",
      execute(cmdCtx) {
        cmdCtx.io.info(\`[${pluginId}] 收到参数: \${cmdCtx.rawArgs || "(无)"}\`);
      }
    })
  );
}

export default { name, inject, apply };
`;
    }
    if (kind === "service") {
      return `export const name = ${JSON.stringify(pluginId)};
export const provide = ["custom.${pluginId}"];

export function apply(ctx) {
  ctx.set("custom.${pluginId}", {
    ping: () => "pong"
  });
}

export default { name, provide, apply };
`;
    }
    return `import { defineTool } from "lineda/sdk";

export const name = ${JSON.stringify(pluginId)};
export const inject = ["tools"];

export function apply(ctx) {
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: ${JSON.stringify(toolName)},
        description: ${JSON.stringify(description)},
        parameters: {
          type: "object",
          properties: {
            input: { type: "string", description: "输入文本" }
          },
          required: ["input"],
          additionalProperties: false
        },
        async execute(args) {
          const input = args.input;
          if (typeof input !== "string") {
            throw new Error("参数校验失败: input 必须是字符串");
          }
          return \`[${pluginId}] \${input}\`;
        }
      })
    )
  );
}

export default { name, inject, apply };
`;
  }

  if (kind === "command") {
    return `import {
  CommandRegistryKey,
  PLUGIN_API_VERSION
} from "lineda/sdk";

export function createPlugin() {
  return {
    id: ${JSON.stringify(pluginId)},
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [CommandRegistryKey],

    activate(ctx) {
      const commands = ctx.get(CommandRegistryKey);
      ctx.onDispose(
        commands.register({
          name: "/${pluginId}",
          description: ${JSON.stringify(description)},
          usage: "/${pluginId} [arg]",
          execute(cmdCtx) {
            cmdCtx.io.info(\`[${pluginId}] 收到参数: \${cmdCtx.rawArgs || "(无)"}\`);
          }
        })
      );
    }
  };
}

export default createPlugin;
`;
  }

  if (kind === "service") {
    return `import {
  PLUGIN_API_VERSION,
  defineServiceKey
} from "lineda/sdk";

export const CustomServiceKey = defineServiceKey("custom.${pluginId}");

export function createPlugin() {
  return {
    id: ${JSON.stringify(pluginId)},
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [CustomServiceKey],

    activate(ctx) {
      ctx.provide(CustomServiceKey, {
        ping: () => "pong"
      });
    }
  };
}

export default createPlugin;
`;
  }

  return `import {
  PLUGIN_API_VERSION,
  ToolRegistryKey
} from "lineda/sdk";

export function createPlugin() {
  return {
    id: ${JSON.stringify(pluginId)},
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    activate(ctx) {
      const registry = ctx.get(ToolRegistryKey);
      ctx.onDispose(
        registry.register({
          name: ${JSON.stringify(toolName)},
          description: ${JSON.stringify(description)},
          parameters: {
            type: "object",
            properties: {
              input: { type: "string", description: "输入文本" }
            },
            required: ["input"],
            additionalProperties: false
          },
          async execute(args) {
            const input = args.input;
            if (typeof input !== "string") {
              throw new Error("参数校验失败: input 必须是字符串");
            }
            return \`[${pluginId}] \${input}\`;
          }
        })
      );
    }
  };
}

export default createPlugin;
`;
}

export function renderNpmPackageJson(params: {
  packageName: string;
  pluginId: string;
  permissionTier: PluginPermissionTier;
  description: string;
  style: "native" | "dsh";
  kind: "tool" | "command" | "service";
}): string {
  return `${JSON.stringify(
    {
      name: params.packageName,
      version: "1.0.0",
      description: params.description,
      type: "module",
      main: "./index.mjs",
      exports: {
        ".": "./index.mjs",
        "./package.json": "./package.json"
      },
      peerDependencies: {
        lineda: ">=1.0.0"
      },
      lineda: {
        apiVersion: PLUGIN_API_VERSION,
        pluginId: params.pluginId,
        entry: "./index.mjs",
        permissionTier: params.permissionTier,
        displayName: params.pluginId,
        description: params.description,
        tags: ["lineda-plugin", params.style, params.kind]
      }
    },
    null,
    2
  )}\n`;
}
