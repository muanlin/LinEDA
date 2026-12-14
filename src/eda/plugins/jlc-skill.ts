/**
 * LinEDA Official Plugin - 嘉立创官方 `easyeda-eprj3-skill` 适配插件 (eda-jlc-skill)
 *
 * 将上游官方 `easyeda/easyeda-eprj3-skill`（完整原版代码保留于 `vendor/easyeda-eprj3-skill/`）
 * 以标准 LinCode 插件形态挂载到微内核：
 * - 提供 `EdaJlcSkillServiceKey` 服务契约；
 * - 注册只读工具 `eda_skill_guide`（阅读官方 SKILL.md / docs / 18 套官方 Recipe）与 `eda_skill_check`（执行只读官方校验与检索脚本）；
 * - 注册 `/eda-skill` 斜杠命令查看上游版本、Recipe 与可用脚本清单。
 */

import { resolve } from "node:path";
import {
  CommandRegistryKey,
  definePlugin,
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition,
  type ToolDefinition
} from "lincode/sdk";
import { EdaJlcSkillServiceKey, JlcCliServiceKey } from "../contracts/eda.ts";
import { createEdaJlcSkillService } from "../skill/jlc-skill-adapter.ts";

export interface EdaJlcSkillPluginConfig {
  readonly rootDir: string;
  readonly skillDir?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStringArray(raw: unknown): readonly string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error("args 必须是字符串数组");
  }
  return raw.map((item, idx) => {
    if (typeof item !== "string") {
      throw new Error(`args[${idx}] 必须是字符串`);
    }
    return item;
  });
}

export function createEdaJlcSkillPlugin(): PluginDefinition<EdaJlcSkillPluginConfig> {
  return definePlugin({
    id: "eda-jlc-skill",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [JlcCliServiceKey, CommandRegistryKey],
    provides: [EdaJlcSkillServiceKey],

    validateConfig(raw: unknown): EdaJlcSkillPluginConfig {
      const defaultRoot = process.env["EDA_PROJECTS_DIR"]?.trim() || process.cwd();
      if (raw === undefined || raw === null) {
        return { rootDir: resolve(defaultRoot) };
      }
      if (!isPlainObj(raw)) {
        throw new Error("eda-jlc-skill 配置必须是对象");
      }
      const rootDirRaw = raw["rootDir"];
      if (rootDirRaw !== undefined && typeof rootDirRaw !== "string") {
        throw new Error("eda-jlc-skill.rootDir 必须是字符串");
      }
      const skillDirRaw = raw["skillDir"];
      if (skillDirRaw !== undefined && typeof skillDirRaw !== "string") {
        throw new Error("eda-jlc-skill.skillDir 必须是字符串");
      }
      const timeoutRaw = raw["defaultTimeoutMs"];
      if (
        timeoutRaw !== undefined &&
        (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0)
      ) {
        throw new Error("eda-jlc-skill.defaultTimeoutMs 必须是正数");
      }
      return {
        rootDir: resolve(rootDirRaw && rootDirRaw.trim() !== "" ? rootDirRaw : defaultRoot),
        ...(skillDirRaw && skillDirRaw.trim() !== "" ? { skillDir: resolve(skillDirRaw) } : {}),
        ...(timeoutRaw !== undefined ? { defaultTimeoutMs: Math.floor(timeoutRaw) } : {})
      };
    },

    activate(ctx, config) {
      const service = createEdaJlcSkillService({
        workspaceRoot: config.rootDir,
        ...(config.skillDir !== undefined ? { skillDir: config.skillDir } : {}),
        ...(config.defaultTimeoutMs !== undefined ? { defaultTimeoutMs: config.defaultTimeoutMs } : {}),
        getCli: () => ctx.getOptional(JlcCliServiceKey)
      });

      ctx.provide(EdaJlcSkillServiceKey, service);
      ctx.onDispose(() => {
        service.dispose();
      });

      const tools = ctx.get(ToolRegistryKey);

      const guideTool: ToolDefinition = {
        name: "eda_skill_guide",
        description:
          "按需查询嘉立创官方 `easyeda-eprj3-skill` 索引、章节与参考电路 Recipe（action='info' 查看索引，action='doc' 不传 name 返回章节索引、传章节名读取对应 docs/*.md、传 SKILL 读取完整指南；action='recipes' 列出 Recipe，action='recipe' 读取指定 JSON）。",
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["info", "doc", "recipes", "recipe"],
              description: "查询动作（默认 info）"
            },
            name: {
              type: "string",
              description: "当 action='doc' 时为文档名（如 SKILL / ai-layout / build / checks / cli / format-reference / workflow）；当 action='recipe' 时为 Recipe 名（如 buck-5v / ldo-3v3 / usb-c-power）"
            }
          },
          additionalProperties: false
        },
        async execute(args) {
          const action = typeof args["action"] === "string" ? args["action"] : "info";
          const name = typeof args["name"] === "string" ? args["name"] : undefined;
          if (action === "info") {
            return JSON.stringify(await service.getInfo(), null, 2);
          }
          if (action === "doc") {
            const doc = await service.readGuide(name);
            const note = /(?:ai-layout|build)(?:\.md)?$/i.test(doc.title)
              ? "LinEDA 补充说明：以下文档描述底层脚本。eda_design_plan 在调用底层写入前已执行 pcb.autoPlace，布局失败应修正设计约束，不能靠直接 build 解决。\n\n"
              : "";
            return `${note}# ${doc.title}\n\n${doc.content}`;
          }
          if (action === "recipes") {
            return JSON.stringify(await service.listRecipes(), null, 2);
          }
          if (action === "recipe") {
            if (!name || name.trim() === "") {
              throw new Error("action='recipe' 时必须提供 name 参数（例如 'buck-5v'）");
            }
            return JSON.stringify(await service.getRecipe(name), null, 2);
          }
          throw new Error(`不支持的 action: '${action}'`);
        }
      };

      const checkTool: ToolDefinition = {
        name: "eda_skill_check",
        description:
          "以只读安全模式直接运行嘉立创官方 `easyeda-eprj3-skill` 原版检验/查询脚本（支持 validate / erc / drc / lint-layout / netlist / netcheck / intent / report / pins / recipe，以及 build --geometry/--plan 和 eda status/doctor/netlist/sch-drc/pins/screenshot）。所有路径参数均受 path-guard 保护并自动注入 --cli。",
        parameters: {
          type: "object",
          properties: {
            script: {
              type: "string",
              description: "官方脚本名（不含 .js 后缀），如 validate / erc / drc / lint-layout / netlist / report / recipe / pins / build / eda"
            },
            args: {
              type: "array",
              items: { type: "string" },
              description: "透传给官方脚本的参数数组，如 ['--dir', 'MyProj', '--design', 'MyProj/design.json']"
            },
            timeoutMs: {
              type: "number",
              description: "可选超时（毫秒，默认 180000）"
            }
          },
          required: ["script"],
          additionalProperties: false
        },
        async execute(args, signal) {
          const script = String(args["script"] ?? "");
          const cliArgs = parseStringArray(args["args"]);
          if (cliArgs.some((arg) => /^--(?:cli|out|out-dir|output|save)(?:=|$)/i.test(arg))) {
            throw new Error("官方只读检查使用配置的嘉立创EDA CLI 并将结果返回给调用方，不接收 CLI 或写盘参数");
          }
          const timeoutMs = typeof args["timeoutMs"] === "number" ? args["timeoutMs"] : undefined;
          const res = await service.runScript(
            {
              script,
              args: cliArgs,
              readOnlyOnly: true,
              ...(timeoutMs !== undefined ? { timeoutMs } : {})
            },
            signal
          );
          const normalized = script.trim().replace(/\.js$/i, "").toLowerCase();
          const hasDesignArg = cliArgs.some((arg) => arg === "--design" || arg.startsWith("--design="));
          if (normalized === "netcheck" && !hasDesignArg) {
            return JSON.stringify(
              {
                ...res,
                linEdaNote:
                  "注意：底层 netcheck 未传入 --design 时无法识别 LinEDA 的 ncPins 声明，会将所有有意悬空引脚误报为 PIN_FLOATING / PAD_NO_NET。请以 eda_verify_netlist（自动读取 DesignSpec 缓存中的 ncPins）为准；若确实漏标 NC，请用 eda_sch_mark_nc 原地修补，严禁仅因本脚本输出推倒重建已布线工程。"
              },
              null,
              2
            );
          }
          return JSON.stringify(res, null, 2);
        }
      };

      for (const tool of [guideTool, checkTool]) {
        ctx.onDispose(tools.register(tool));
      }

      const commands = ctx.getOptional(CommandRegistryKey);
      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/eda-skill",
            description: "查看已挂载的嘉立创官方 easyeda-eprj3-skill 插件状态、版本与 Recipe 清单",
            usage: "/eda-skill",
            execute: async ({ io }) => {
              const info = await service.getInfo();
              io.info(
                `[eda-jlc-skill] ${info.name}@${info.version} (commit=${info.upstreamCommit?.slice(0, 10) ?? "unknown"})`
              );
              io.raw(`  目录: ${info.skillDir}`);
              io.raw(`  上游: ${info.upstreamRepo}`);
              io.raw(`  官方脚本 (${info.availableScripts.length}): ${info.availableScripts.join(", ")}`);
              io.raw(`  官方 Recipe (${info.availableRecipes.length}): ${info.availableRecipes.join(", ")}`);
              io.raw(`  官方文档 (${info.availableDocs.length}): SKILL, ${info.availableDocs.join(", ")}`);
            }
          })
        );
      }
    }
  });
}

/** 公开子路径入口默认导出：独立 LinCode 宿主经 `packageName` + `subpath` 装配。 */
export default createEdaJlcSkillPlugin();
