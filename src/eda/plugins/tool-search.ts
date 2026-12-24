/**
 * LinEDA - 按需工具检索插件 (eda-tool-search)
 *
 * 配合模型适配器按需懒加载：首轮仅向模型注入核心高频工具定义，
 * 其余专项工具通过 `eda_tool_search` 按关键词、分类或精确名称检索后再加载其完整定义。
 */

import {
  AgentInstructionRegistryKey,
  definePlugin,
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition,
  type ToolDefinition
} from "lincode/sdk";

type ToolCategory = "all" | "library" | "design" | "pcb" | "verify" | "manufacture" | "cli" | "workspace";

const VALID_CATEGORIES = new Set<ToolCategory>([
  "all",
  "library",
  "design",
  "pcb",
  "verify",
  "manufacture",
  "cli",
  "workspace"
]);

function classifyTool(name: string): Exclude<ToolCategory, "all"> {
  if (name.startsWith("eda_lib_")) return "library";
  if (name.startsWith("eda_pcb_") || name === "eda_route_design") return "pcb";
  if (
    name.startsWith("eda_verify_") ||
    name.startsWith("eda_client_") ||
    name === "eda_quality_audit" ||
    name === "eda_independent_review" ||
    name === "eda_render_screenshot"
  ) {
    return "verify";
  }
  if (name === "eda_export_mfg" || name === "eda_delivery_report") return "manufacture";
  if (name.startsWith("eda_cli_")) return "cli";
  if (
    name.startsWith("eda_design_") ||
    name.startsWith("eda_project_") ||
    name.startsWith("eda_sch_") ||
    name === "eda_geometry_query" ||
    name === "eda_workflow_stage" ||
    name === "eda_circuit_blocks" ||
    name === "eda_circuit_calc" ||
    name === "eda_decision_log" ||
    name === "eda_research" ||
    name.startsWith("eda_skill_")
  ) {
    return "design";
  }
  return "workspace";
}

function scoreMatch(name: string, description: string, tokens: readonly string[]): number {
  if (tokens.length === 0) return 1;
  const lowerName = name.toLowerCase();
  const lowerDesc = description.toLowerCase();
  let score = 0;
  let matchedTokens = 0;
  for (const token of tokens) {
    if (lowerName === token) {
      score += 20;
      matchedTokens += 1;
    } else if (lowerName.includes(token)) {
      score += 8;
      matchedTokens += 1;
    } else if (lowerDesc.includes(token)) {
      score += 3;
      matchedTokens += 1;
    }
  }
  if (matchedTokens === 0) return 0;
  // 全部关键词均命中时给予额外加权，同时允许单次查询用空格拼接多个意图词一次检出多个工具
  return matchedTokens === tokens.length ? score + 10 : score;
}

export function createEdaToolSearchPlugin(): PluginDefinition<Record<string, never>> {
  return {
    id: "eda-tool-search",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [AgentInstructionRegistryKey],
    validateConfig(): Record<string, never> {
      return {};
    },
    activate(ctx) {
      const registry = ctx.get(ToolRegistryKey);

      const searchTool: ToolDefinition = {
        name: "eda_tool_search",
        metadata: { readOnly: true },
        description:
          "按关键词、分类或精确名称检索已注册的 LinEDA / 工作区工具，并返回匹配工具说明；命中工具的完整参数定义会在下一轮自动加载到上下文中，无需首轮全量注入。",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "检索关键词（支持空格分隔多词，如 '铺铜'、'飞线'、'drc'、'screenshot'、'export'、'pcb transaction'）"
            },
            category: {
              type: "string",
              enum: ["all", "library", "design", "pcb", "verify", "manufacture", "cli", "workspace"],
              description: "可选工具分类过滤：library（器件库）、design（原理图/工程/规划）、pcb（布线/铺铜/飞线/手修）、verify（校验/DRC/截图）、manufacture（制造导出/交付报告）、cli（客户端桥接）、workspace（文件/搜索/文档）"
            },
            names: {
              type: "array",
              items: { type: "string" },
              description: "可选精确工具名列表（如 ['eda_pcb_pour', 'eda_pcb_ratlines']），直接激活对应工具定义"
            },
            includeSchema: {
              type: "boolean",
              description: "是否在返回正文附带完整 parameters schema（默认 false，仅在需要立刻查看参数结构时设 true）"
            },
            limit: {
              type: "number",
              description: "最多返回条数（默认 12，最大 30）"
            }
          },
          additionalProperties: false
        },
        async execute(args) {
          const rawQuery = typeof args["query"] === "string" ? args["query"].trim() : "";
          const rawCategory = typeof args["category"] === "string" ? args["category"].trim() : "all";
          const category: ToolCategory = VALID_CATEGORIES.has(rawCategory as ToolCategory)
            ? (rawCategory as ToolCategory)
            : "all";
          const rawNames = Array.isArray(args["names"])
            ? args["names"].filter((item): item is string => typeof item === "string" && item.trim() !== "").map((s) => s.trim())
            : [];
          const nameSet = new Set(rawNames);
          const includeSchema = args["includeSchema"] === true;
          const limitRaw = typeof args["limit"] === "number" && Number.isFinite(args["limit"]) ? Math.floor(args["limit"]) : 12;
          const limit = Math.max(1, Math.min(30, limitRaw));

          const allTools = registry.list();
          const tokens = rawQuery
            ? rawQuery.toLowerCase().split(/[\s,，、/]+/).filter(Boolean)
            : [];

          const scored: Array<{ readonly tool: ToolDefinition; readonly cat: Exclude<ToolCategory, "all">; readonly score: number }> = [];
          for (const tool of allTools) {
            const cat = classifyTool(tool.name);
            if (nameSet.size > 0) {
              if (!nameSet.has(tool.name)) continue;
              scored.push({ tool, cat, score: 100 });
              continue;
            }
            if (category !== "all" && cat !== category) continue;
            const s = scoreMatch(tool.name, tool.description, tokens);
            if (s <= 0) continue;
            scored.push({ tool, cat, score: s });
          }

          scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
          const selected = scored.slice(0, limit);

          return JSON.stringify({
            ok: true,
            query: rawQuery || undefined,
            category,
            totalRegistered: allTools.length,
            matchedCount: scored.length,
            count: selected.length,
            tools: selected.map(({ tool, cat }) => ({
              name: tool.name,
              category: cat,
              description: tool.description,
              ...(includeSchema ? { parameters: tool.parameters } : {})
            })),
            nextStep: selected.length
              ? "命中工具的完整参数定义已在下一轮自动加载，可直接调用。"
              : "未匹配到工具，请更换关键词或传 category='all' 查看可用分类。"
          });
        }
      };

      const disposers: Array<() => void> = [registry.register(searchTool)];

      const instructions = ctx.getOptional(AgentInstructionRegistryKey);
      if (instructions) {
        disposers.push(
          instructions.register({
            id: "eda-tool-search-lazy-loading",
            contribute() {
              return [
                "当需要快速定位铺铜（eda_pcb_pour）、飞线（eda_pcb_ratlines）、手动修线（eda_pcb_transaction）、走线精修（eda_pcb_optimize）、原理图文字精修（eda_sch_polish）、品质自检（eda_quality_audit）、独立评审（eda_independent_review）、客户端 DRC/网表（eda_client_drc/eda_client_netlist）、截图（eda_render_screenshot）、交付报告（eda_delivery_report）、制造导出（eda_export_mfg）、几何查询（eda_geometry_query）或 CLI/器件库专项工具时，可使用 eda_tool_search(query/category/names) 检索。"
              ];
            }
          })
        );
      }

      ctx.onDispose(() => {
        for (const dispose of disposers) dispose();
      });
    }
  };
}

export const edaToolSearchPlugin = createEdaToolSearchPlugin();
export default definePlugin(edaToolSearchPlugin);
