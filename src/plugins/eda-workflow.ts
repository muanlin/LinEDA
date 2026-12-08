/**
 * LinEDA - 多角色硬件子代理工作流与交付报告插件 (eda-workflow)
 *
 * 提供 `EdaWorkflowServiceKey`，注册：
 * - 工具：`eda_delivery_report`（生成含双栏透明边界的 Markdown + JSON 交付报告）
 * - 斜杠命令：`/eda-new`、`/eda-verify`、`/eda-review`、`/eda-deliver`
 */

import {
  CommandRegistryKey,
  definePlugin,
  EdaManufactureServiceKey,
  EdaVerifyServiceKey,
  EdaWorkflowServiceKey,
  Eprj3EngineServiceKey,
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition
} from "../sdk.ts";
import { createEdaWorkflowService } from "../eda/workflow/orchestrator.ts";

export function createEdaWorkflowPlugin(): PluginDefinition {
  return definePlugin({
    id: "eda-workflow",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [Eprj3EngineServiceKey, EdaVerifyServiceKey],
    optionalRequires: [EdaManufactureServiceKey, ToolRegistryKey, CommandRegistryKey],
    provides: [EdaWorkflowServiceKey],

    activate(ctx) {
      const eprj3 = ctx.get(Eprj3EngineServiceKey);
      const verify = ctx.get(EdaVerifyServiceKey);
      const manufacture = ctx.getOptional(EdaManufactureServiceKey);
      const workflow = createEdaWorkflowService({ eprj3, verify, manufacture });
      ctx.provide(EdaWorkflowServiceKey, workflow);

      const disposers: (() => void)[] = [];

      const tools = ctx.getOptional(ToolRegistryKey);
      if (tools) {
        disposers.push(
          tools.register({
            name: "eda_delivery_report",
            description:
              "汇总离线五级校验结果、可选客户端 DRC 与画布截图，生成包含「本地已证明 / 客户端已复核 / 必须客户端人工复核 / 已知限制」的透明硬件交付报告（只读）。",
            parameters: {
              type: "object",
              properties: {
                projectDir: { type: "string", description: "工作区内的 .eprj3 工程目录相对路径" },
                designSpec: { type: "object", description: "可选：DesignSpec 用于逐脚网表与设计意图核对" },
                runClientChecks: { type: "boolean", description: "是否同时运行客户端原理图 DRC（需客户端就绪）" },
                screenshotOutDir: { type: "string", description: "可选：同时导出原理图/PCB PNG 截图的目录" }
              },
              required: ["projectDir"],
              additionalProperties: false
            },
            execute: async (args) => {
              const projectDir = args["projectDir"];
              if (typeof projectDir !== "string" || projectDir.trim() === "") {
                throw new Error("projectDir 必须是非空字符串");
              }
              const report = await workflow.generateDeliveryReport(projectDir.trim(), {
                ...(args["designSpec"] !== undefined ? { designSpec: args["designSpec"] } : {}),
                ...(args["runClientChecks"] === true ? { runClientChecks: true } : {}),
                ...(typeof args["screenshotOutDir"] === "string" && args["screenshotOutDir"].trim() !== ""
                  ? { screenshotOutDir: args["screenshotOutDir"].trim() }
                  : {})
              });
              return report.markdown;
            }
          })
        );
      }

      const commands = ctx.getOptional(CommandRegistryKey);
      if (commands) {
        disposers.push(
          commands.register({
            name: "/eda-new",
            description: "启动新硬件板卡设计工作流（需求澄清 → 查库查脚 → 原理图 → PCB → 校验交付）",
            usage: "/eda-new <需求描述>",
            execute: (cmdCtx) => {
              const brief = cmdCtx.rawArgs.trim() || "请先询问我的目标电路功能、电源规格、接口、板框尺寸与工艺要求。";
              return {
                action: "prompt",
                prompt: workflow.buildRolePrompt(
                  "schematic-engineer",
                  `用户新板卡需求：${brief}\n请按 LinEDA 规范分阶段完成：需求确认 → 器件库查询(eda_lib_pins/eda_lib_footprint) → DesignSpec 规划与 eda_design_plan 预检 → 构建与五级校验。`
                )
              };
            }
          }),

          commands.register({
            name: "/eda-verify",
            description: "对指定 .eprj3 工程目录执行全量五级离线校验并打印分级摘要",
            usage: "/eda-verify <projectDir>",
            execute: async (cmdCtx) => {
              const projectDir = cmdCtx.args[0]?.trim();
              if (!projectDir) {
                cmdCtx.io.warn("用法: /eda-verify <projectDir>");
                return;
              }
              const report = await verify.verifyProject(projectDir);
              if (report.ok) {
                cmdCtx.io.info(
                  `[EDA Verify] PASS — ${report.projectName}: 0 errors, ${report.warningCount} warnings`
                );
              } else {
                cmdCtx.io.warn(
                  `[EDA Verify] FAIL — ${report.projectName}: ${report.errorCount} errors, ${report.warningCount} warnings`
                );
                for (const f of report.findings.slice(0, 12)) {
                  cmdCtx.io.raw(`  [${f.severity.toUpperCase()}][${f.code}] ${f.message} | 建议: ${f.fixHint}`);
                }
              }
            }
          }),

          commands.register({
            name: "/eda-review",
            description: "以独立只读硬件评审员角色对指定 .eprj3 工程执行深度规则与视觉评审",
            usage: "/eda-review <projectDir>",
            execute: (cmdCtx) => {
              const projectDir = cmdCtx.args[0]?.trim() || ".";
              return {
                action: "prompt",
                prompt: workflow.buildRolePrompt(
                  "hardware-reviewer",
                  `请评审工程目录 '${projectDir}'：运行 eda_verify_all 与 eda_geometry_query，如有条件调用 eda_render_screenshot 进行带坐标锚点的视觉审图，输出独立评审结论。`
                )
              };
            }
          }),

          commands.register({
            name: "/eda-deliver",
            description: "生成指定 .eprj3 工程的透明交付报告（区分本地已证明与客户端必须复核项）",
            usage: "/eda-deliver <projectDir> [--client]",
            execute: async (cmdCtx) => {
              const projectDir = cmdCtx.args.find((a) => !a.startsWith("--"));
              if (!projectDir) {
                cmdCtx.io.warn("用法: /eda-deliver <projectDir> [--client]");
                return;
              }
              const runClientChecks = cmdCtx.args.includes("--client");
              const report = await workflow.generateDeliveryReport(projectDir, { runClientChecks });
              cmdCtx.io.raw(report.markdown);
            }
          })
        );
      }

      ctx.onDispose(() => {
        for (const dispose of disposers) {
          dispose();
        }
      });
    }
  });
}
