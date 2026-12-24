import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import {
  CommandRegistryKey,
  definePlugin,
  DialogServiceKey,
  ModelProviderKey,
  ModelSwitcherKey,
  PLUGIN_API_VERSION,
  type ChatMessage,
  type ModelCatalogEntry,
  type ModelProvider,
  type ModelProviderConfig,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelSwitcherService,
  type ModelToolSpec,
  type ModelUsage,
  type PluginContext,
  type ProviderModelConfig,
  type ProviderSummary,
  type ToolCall
} from "lincode/sdk";
import {
  BAILIAN_SHARED_DEFAULTS,
  clearPersistedBailianModel,
  readPersistedBailianModel,
  writePersistedBailianModel,
  type BailianProfile
} from "../eda/shared/bailian-config.ts";

type BailianWebSearchMode = "off" | "bailian" | "deepseek";
type BailianReasoningEffort = "low" | "high" | "max";

interface BailianModelConfig {
  readonly providerLabel: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly apiKeyEnvName: string;
  readonly enableThinking: boolean;
  /** 空闲超时：响应连续这么久没有收到新数据就中断 */
  readonly timeoutMs: number;
  /** 单次请求总时长上限 */
  readonly maxRequestMs: number;
  readonly webSearch: BailianWebSearchMode;
  /** 仅在配置时发送 reasoning_effort（百炼上 deepseek-v4-pro-0813 默认 high，可选 low/high/max） */
  readonly reasoningEffort: BailianReasoningEffort | undefined;
  readonly maxCalls: number;
  readonly defaultMaxTokens: number;
  readonly temperature?: number | undefined;
  readonly compactTools?: boolean | undefined;
  readonly hasExplicitModel?: boolean | undefined;
}

interface BailianProviderOptions extends BailianModelConfig {
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch;
}

interface StreamToolCall {
  id: string;
  name: string;
  rawArguments: string;
}

type BailianAbortKind = "cancelled" | "idle" | "total";

/** 单次请求的超时控制：空闲计时每收到一段数据就重置，另设不受数据到达影响的总时长上限 */
interface RequestDeadline {
  readonly signal: AbortSignal;
  touch(): void;
  dispose(): void;
  failure(): BailianAbortKind | undefined;
  timing(): string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readConfig(raw: unknown): BailianModelConfig {
  if (!isRecord(raw)) {
    throw new Error("model-bailian 配置必须是对象");
  }
  const rawProfile = raw["profile"];
  if (rawProfile !== undefined && rawProfile !== "flash" && rawProfile !== "pro") {
    throw new Error("model-bailian.profile 必须是 flash 或 pro");
  }
  const profile: BailianProfile = rawProfile === "pro" ? "pro" : "flash";
  const providerLabel = raw["providerLabel"] ?? BAILIAN_SHARED_DEFAULTS.providerLabel;
  const baseUrl = raw["baseUrl"] ?? BAILIAN_SHARED_DEFAULTS.baseUrl;
  const model = raw["model"] ?? BAILIAN_SHARED_DEFAULTS.profiles[profile];
  const apiKeyEnvName = raw["apiKeyEnvName"] ?? BAILIAN_SHARED_DEFAULTS.apiKeyEnvName;
  const enableThinking = raw["enableThinking"] ?? BAILIAN_SHARED_DEFAULTS.enableThinking;
  const contextWindow = raw["contextWindow"] ?? BAILIAN_SHARED_DEFAULTS.contextWindow;
  const maxOutputTokens = raw["maxOutputTokens"] ?? BAILIAN_SHARED_DEFAULTS.maxOutputTokens;
  const timeoutMs = raw["timeoutMs"];
  const maxRequestMs = raw["maxRequestMs"];
  const rawWebSearch = raw["webSearch"] ?? BAILIAN_SHARED_DEFAULTS.webSearch;
  const rawReasoningEffort = raw["reasoningEffort"] ?? BAILIAN_SHARED_DEFAULTS.reasoningEffort;
  const maxCalls = raw["maxCalls"];
  const defaultMaxTokens = raw["defaultMaxTokens"];
  const temperature = raw["temperature"];
  const compactTools = raw["compactTools"] ?? false;
  if (typeof compactTools !== "boolean") throw new Error("compactTools 必须为布尔值");
  if (temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature) ||
      temperature < 0 || temperature > 2)) throw new Error("temperature 必须在 0 到 2 之间");
  if (defaultMaxTokens !== undefined && (typeof defaultMaxTokens !== "number" ||
      !Number.isSafeInteger(defaultMaxTokens) || defaultMaxTokens < 1)) throw new Error("defaultMaxTokens 必须为正整数");

  if (rawWebSearch !== "off" && rawWebSearch !== "bailian" && rawWebSearch !== "deepseek") {
    throw new Error("model-bailian.webSearch 必须是 off、bailian 或 deepseek");
  }
  if (
    rawReasoningEffort !== undefined &&
    rawReasoningEffort !== "low" &&
    rawReasoningEffort !== "high" &&
    rawReasoningEffort !== "max"
  ) {
    throw new Error("model-bailian.reasoningEffort 必须是 low、high 或 max");
  }
  const webSearch: BailianWebSearchMode =
    rawWebSearch === "bailian" || rawWebSearch === "deepseek" ? rawWebSearch : "off";
  const reasoningEffort: BailianReasoningEffort | undefined =
    rawReasoningEffort === "low" || rawReasoningEffort === "high" || rawReasoningEffort === "max"
      ? rawReasoningEffort
      : undefined;

  if (
    typeof providerLabel !== "string" ||
    providerLabel.trim() === "" ||
    typeof baseUrl !== "string" ||
    typeof model !== "string" ||
    model.trim() === "" ||
    typeof apiKeyEnvName !== "string" ||
    apiKeyEnvName.trim() === "" ||
    typeof enableThinking !== "boolean" ||
    typeof contextWindow !== "number" ||
    !Number.isFinite(contextWindow) ||
    contextWindow < 1024 ||
    typeof maxOutputTokens !== "number" ||
    !Number.isFinite(maxOutputTokens) ||
    maxOutputTokens < 256
  ) {
    throw new Error(
      "model-bailian 配置必须包含有效的 providerLabel、baseUrl、model、apiKeyEnvName、enableThinking、contextWindow 和 maxOutputTokens"
    );
  }

  let endpoint: URL;
  try {
    endpoint = new URL(baseUrl);
  } catch {
    throw new Error("model-bailian baseUrl 必须是有效的 HTTPS URL");
  }
  if (endpoint.protocol !== "https:") {
    throw new Error("model-bailian baseUrl 必须使用 HTTPS");
  }

  return {
    providerLabel: providerLabel.trim(),
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model: model.trim(),
    contextWindow: Math.floor(contextWindow),
    maxOutputTokens: Math.floor(maxOutputTokens),
    apiKeyEnvName: apiKeyEnvName.trim(),
    enableThinking,
    timeoutMs: typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : BAILIAN_SHARED_DEFAULTS.timeoutMs,
    maxRequestMs:
      typeof maxRequestMs === "number" && maxRequestMs > 0 ? maxRequestMs : BAILIAN_SHARED_DEFAULTS.maxRequestMs,
    webSearch,
    compactTools,
    temperature,
    reasoningEffort,
    maxCalls: typeof maxCalls === "number" ? maxCalls : BAILIAN_SHARED_DEFAULTS.maxCalls,
    defaultMaxTokens:
      typeof defaultMaxTokens === "number" && defaultMaxTokens > 0
        ? defaultMaxTokens
        : BAILIAN_SHARED_DEFAULTS.defaultMaxTokens,
    hasExplicitModel: typeof raw["model"] === "string" && raw["model"].trim() !== ""
  };
}

function filePartText(part: NonNullable<ChatMessage["parts"]>[number]): string {
  if (part.type !== "file") {
    return "";
  }
  if (part.source.type === "text") {
    return `[附件文件: ${part.filename} (${part.mimeType})]\n${part.source.text}`;
  }
  if (part.source.type === "path") {
    return `[工作区文件附件: ${part.filename} (${part.source.path})]`;
  }
  if (part.mimeType.startsWith("text/") || part.mimeType === "application/json") {
    const text = Buffer.from(part.source.data, "base64").toString("utf8");
    return `[附件文件: ${part.filename} (${part.mimeType})]\n${text}`;
  }
  return `[二进制附件: ${part.filename} (${part.mimeType}, ${part.sizeBytes ?? 0} bytes)]`;
}

function serializeContent(message: ChatMessage): string | Array<Record<string, unknown>> {
  const parts = message.parts;
  if (!parts || parts.length === 0) {
    return message.content;
  }

  const blocks: Array<Record<string, unknown>> = [];
  const hasTextPart = parts.some((part) => part.type === "text");
  if (!hasTextPart && message.content.trim() !== "") {
    blocks.push({ type: "text", text: message.content });
  }
  for (const part of parts) {
    if (part.type === "text") {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      const url =
        part.source.type === "url"
          ? part.source.url
          : `data:${part.source.mediaType};base64,${part.source.data}`;
      blocks.push({
        type: "image_url",
        image_url: { url, ...(part.detail ? { detail: part.detail } : {}) }
      });
    } else {
      blocks.push({ type: "text", text: filePartText(part) });
    }
  }
  return blocks;
}

function normalizeHistoryToolCalls(messages: readonly ChatMessage[]): ChatMessage[] {
  const normalized = messages.map((message) => ({
    ...message,
    ...(message.toolCalls ? { toolCalls: message.toolCalls.map((call) => ({ ...call })) } : {})
  }));
  const seen = new Set<string>();
  const matchedToolResults = new Set<number>();
  const reserved = new Set<string>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) if (call.id.trim()) reserved.add(call.id.trim());
    if (message.role === "tool" && message.toolCallId?.trim()) reserved.add(message.toolCallId.trim());
  }
  for (let index = 0; index < normalized.length; index += 1) {
    const message = normalized[index]!;
    if (message.role === "assistant" && message.toolCalls?.length) {
      const calls = message.toolCalls;
      const callIds = calls.map((call) => call.id.trim());
      const hasMissing = callIds.some((id) => id === "");
      if (callIds.some((id, callIndex) => id !== "" && callIds.indexOf(id) !== callIndex)) {
        throw new Error("百炼请求历史包含重复 tool_call id，无法安全匹配工具结果");
      }
      const toolResults: ChatMessage[] = [];
      for (let resultIndex = index + 1; resultIndex < normalized.length; resultIndex += 1) {
        const result = normalized[resultIndex]!;
        if (result.role !== "tool") break;
        toolResults.push(result);
      }
      if (hasMissing && toolResults.length !== calls.length) {
        throw new Error("百炼请求历史包含缺失 tool_call id，且没有数量完全匹配的连续工具结果可按顺序修复");
      }
      if (toolResults.length > 0 && toolResults.length !== calls.length) {
        throw new Error("百炼请求历史中的工具结果数量与 tool_calls 不一致");
      }
      if (hasMissing) {
        for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
          const call = calls[callIndex]!;
          const result = toolResults[callIndex]!;
          const callId = callIds[callIndex]!;
          const resultId = result.toolCallId?.trim() ?? "";
          if (result.toolName !== call.name) {
            throw new Error("百炼请求历史中的工具结果名称与对应 tool_call 不一致，无法按顺序修复");
          }
          if (callId && resultId && callId !== resultId) {
            throw new Error("百炼请求历史中的 tool_call 与工具结果顺序或 ID 不一致");
          }
          let id = callId || resultId;
          if (!id) {
            const base = `bailian_history_${createHash("sha256")
              .update(JSON.stringify({ calls, groupIndex: index, callIndex, toolName: result.toolName }))
              .digest("hex")
              .slice(0, 24)}`;
            id = base;
            let suffix = 1;
            while (reserved.has(id) || seen.has(id)) {
              id = `${base}_${suffix++}`;
            }
          }
          if (resultId && resultId !== id) {
            throw new Error("百炼请求历史中的工具结果 ID 无法安全匹配");
          }
          calls[callIndex] = { ...call, id };
          normalized[index + 1 + callIndex] = { ...result, toolCallId: id };
          matchedToolResults.add(index + 1 + callIndex);
        }
      } else if (toolResults.length > 0) {
        const callsById = new Map(calls.map((call) => [call.id, call]));
        const resultIds = new Set<string>();
        for (let resultIndex = 0; resultIndex < toolResults.length; resultIndex += 1) {
          const result = toolResults[resultIndex]!;
          const resultId = result.toolCallId?.trim() ?? "";
          const positionalCall = calls[resultIndex]!;
          const call = resultId ? callsById.get(resultId) : positionalCall;
          if (!call || (resultId && !callsById.has(resultId))) {
            throw new Error("百炼请求历史中的工具结果引用了不存在的 tool_call id");
          }
          if (resultIds.has(call.id)) {
            throw new Error("百炼请求历史重复返回同一个 tool_call，无法安全匹配");
          }
          if (!resultId && (!result.toolName || result.toolName !== positionalCall.name)) {
            throw new Error("百炼请求历史工具结果缺少 ID，且工具名称无法证明其顺序匹配");
          }
          if (result.toolName && result.toolName !== call.name) {
            throw new Error("百炼请求历史中的工具结果名称与 tool_call 不一致");
          }
          resultIds.add(call.id);
          if (!resultId) normalized[index + 1 + resultIndex] = { ...result, toolCallId: call.id };
          matchedToolResults.add(index + 1 + resultIndex);
        }
      }
      for (const call of calls) {
        if (seen.has(call.id)) {
          throw new Error("百炼请求历史复用了 tool_call id，无法安全匹配工具结果");
        }
        seen.add(call.id);
      }
    }
  }
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized[index]!.role === "tool" && !matchedToolResults.has(index)) {
      throw new Error("百炼请求历史包含无法关联到前序 tool_call 的工具结果");
    }
  }
  return normalized;
}

function readHistoryToolCallIds(messages: readonly ChatMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) if (call.id.trim()) ids.add(call.id.trim());
    if (message.role === "tool" && message.toolCallId?.trim()) ids.add(message.toolCallId.trim());
  }
  return ids;
}

function serializeMessages(messages: readonly ChatMessage[], thinking: boolean): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === "tool") {
      // OpenAI /chat/completions 规范中 tool 消息仅允许字符串 content；若工具返回图像/文件多模态块，紧随其后注入瞬态 user 消息
      result.push({
        role: "tool",
        ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
        content: message.content
      });
      if (message.parts && message.parts.length > 0) {
        const media = serializeContent({ ...message, content: `[工具调用 ${message.toolCallId ?? ""} 返回的图像与附件]` });
        if (Array.isArray(media) && media.length > 0) {
          result.push({ role: "user", content: media });
        }
      }
      continue;
    }
    const out: Record<string, unknown> = {
      role: message.role,
      content: serializeContent(message)
    };
    if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
      out["tool_calls"] = message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.rawArguments }
      }));
      if (thinking && typeof message.reasoningContent === "string" && message.reasoningContent.trim().length > 0) {
        out["reasoning_content"] = message.reasoningContent;
      }
    }
    result.push(out);
  }
  return result;
}

function preflightStop(messages: ModelRequest["messages"]): string | undefined {
  const last = messages.at(-1);
  if (last?.role !== "tool" || !["eda_design_plan", "eda_route_design"].includes(last.toolName ?? "")) return;
  if (last.toolName === "eda_route_design" && !/"stage"\s*:\s*"netlist"/.test(last.content)) return;
  return routeStopped([last]);
}

/** 仅消费当前工具组的结构化终止信号，下一条用户消息恢复工具。 */
function routeStopped(messages: ModelRequest["messages"]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "tool") break;
    if (message.toolName !== "eda_route_design" && message.toolName !== "eda_pcb_autoroute" && message.toolName !== "eda_design_plan") continue;
    try {
      const result: unknown = JSON.parse(message.content);
      if (isRecord(result) && isRecord(result["outcome"]) &&
          result["outcome"]["code"] === "convergence-stop" && result["ok"] === false) {
        if (message.toolName === "eda_design_plan" || result["stage"] === "netlist") {
          const reason = isRecord(result["convergence"]) && typeof result["convergence"]["reason"] === "string"
            ? result["convergence"]["reason"]
            : "";
          const rawErrors = Array.isArray(result["errors"]) ? result["errors"] : [];
          const details = rawErrors
            .filter((item): item is Record<string, unknown> => isRecord(item))
            .slice(0, 5)
            .map((issue, idx) => {
              const code = typeof issue["code"] === "string" ? `[${issue["code"]}] ` : "";
              const msg = typeof issue["message"] === "string" ? issue["message"] : "";
              const hint = typeof issue["fixHint"] === "string" ? `（建议：${issue["fixHint"]}）` : "";
              return `${idx + 1}. ${code}${msg}${hint}`;
            })
            .filter(Boolean);
          const summary = typeof result["outcome"]["summary"] === "string" ? result["outcome"]["summary"] : "";
          const lines = [
            `预检未收敛，已暂停自动重试${reason ? `（${reason}）` : ""}。`,
            ...(details.length ? ["当前剩余问题：", ...details] : summary ? [summary] : []),
            "你可以直接回复「继续修复」或给出具体修改要求，模型将基于当前草稿继续调用工具修正。"
          ];
          return lines.join("\n");
        }
        const route = isRecord(result["route"]) ? result["route"] : result;
        const nets = route["unroutedNets"];
        const missing = route["missingTracks"];
        const missingVias = route["missingVias"];
        const detail = typeof route["message"] === "string" ? route["message"] : "";
        const counts = typeof missing === "number" && !detail.includes("未确认走线")
          ? `磁盘未确认 ${missing} 段走线${typeof missingVias === "number" ? `、${missingVias} 个过孔` : ""}。` : "";
        return [...new Set([
          "布线未通过，已停止自动操作。",
          counts,
          Array.isArray(nets) && nets.length ? `未连网络：${nets.join("、")}。` : "",
          detail,
          ...(Array.isArray(route["warnings"]) ? route["warnings"].filter((w) => typeof w === "string").slice(0, 3) : []),
          typeof result["next"] === "string" ? result["next"] : "",
          "你可以直接回复「手动调整布局/补线」让模型读取精确坐标后通过 eda_pcb_transaction 手动移动器件或补全剩余走线；也可在客户端复核保存状态、飞线和 DRC，当前不能确认制造交付。"
        ].filter(Boolean))].join("\n");
      }
    } catch {
      // 截断的返回值不能证明已停止。
    }
  }
  return undefined;
}

const CORE_LAZY_TOOLS = new Set<string>([
  "eda_tool_search",
  "discover_tools",
  "read_tool_output",
  "update_plan",
  "question",
  "read_file",
  "list_files",
  "eda_workflow_stage",
  "eda_design_workflow",
  "eda_design_rules",
  "eda_circuit_blocks",
  "eda_circuit_calc",
  "eda_decision_log",
  "eda_research",
  "web_search",
  "eda_lib_search",
  "eda_lib_resolve",
  "eda_lib_footprint",
  "eda_design_plan",
  "eda_project_build",
  "eda_project_inspect",
  "eda_route_design",
  "eda_pcb_ratlines",
  "eda_verify_all",
  "eda_client_drc",
  "eda_delivery_report",
  "eda_quality_audit",
  "eda_sch_polish",
  "eda_pcb_optimize"
]);

// 仅缩减发往模型的工具定义（按需懒加载：首轮仅注入核心工具，其余经 eda_tool_search / discover_tools 检索后再加载）。
// 宿主仍负责工具注册、权限和实际执行。
function toolsForRequest(request: ModelRequest, compact: boolean): readonly ModelToolSpec[] {
  const tools = request.tools ?? [];
  const hasSearchTool = tools.some((t) => t.name === "eda_tool_search" || t.name === "discover_tools");
  if (!compact || !hasSearchTool || !tools.some((t) => t.name === "eda_design_plan")) return tools;
  const requested = new Set<string>();
  const turn = request.messages.slice(Math.max(0, request.messages.findLastIndex((m) => m.role === "user")));
  for (const message of turn) {
    if (message.role === "user") {
      for (const tool of tools) if (message.content.includes(tool.name)) requested.add(tool.name);
    }
    for (const call of message.toolCalls ?? []) requested.add(call.name);
    if (message.role === "tool" && (message.toolName === "discover_tools" || message.toolName === "eda_tool_search")) {
      try {
        const parsed: unknown = JSON.parse(message.content);
        const items = Array.isArray(parsed)
          ? parsed
          : isRecord(parsed) && Array.isArray(parsed["tools"])
            ? parsed["tools"]
            : [];
        for (const item of items) {
          if (isRecord(item) && typeof item["name"] === "string") requested.add(item["name"]);
        }
      } catch { /* 截断时仍可用精确名称再次发现 */ }
    }
  }
  return tools.filter(({ name }) => CORE_LAZY_TOOLS.has(name) || requested.has(name));
}

function serializeTools(tools: readonly ModelToolSpec[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    }
  }));
}

function parseUsage(raw: unknown): ModelUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const promptTokens = raw["prompt_tokens"];
  const completionTokens = raw["completion_tokens"];
  const totalTokens = raw["total_tokens"];
  if (
    typeof promptTokens === "number" &&
    typeof completionTokens === "number" &&
    typeof totalTokens === "number"
  ) {
    const details = raw["prompt_tokens_details"];
    const hit = (isRecord(details) ? details["cached_tokens"] : undefined) ?? raw["prompt_cache_hit_tokens"];
    return { promptTokens, completionTokens, totalTokens,
      ...(typeof hit === "number" && Number.isSafeInteger(hit) && hit >= 0 && hit <= promptTokens
        ? { cachedPromptTokens: hit } : {}) };
  }
  return undefined;
}

function parseToolCalls(raw: unknown): ToolCall[] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error("阿里云百炼响应中的 tool_calls 格式异常");
  }
  return raw.map((item): ToolCall => {
    if (!isRecord(item) || !isRecord(item["function"])) {
      throw new Error("阿里云百炼响应中的 tool_calls 缺少 function");
    }
    const fn = item["function"];
    if (typeof fn["name"] !== "string" || typeof fn["arguments"] !== "string") {
      throw new Error("阿里云百炼响应中的 tool_calls 缺少 name 或 arguments");
    }
    return {
      id: typeof item["id"] === "string" ? item["id"].trim() : "",
      name: fn["name"],
      rawArguments: fn["arguments"]
    };
  });
}

const DSML_MARKER_RE = /<\s*\/?\s*[｜|]\s*DSML\s*[｜|]/i;

function hasLeakedDsml(text: string): boolean {
  return DSML_MARKER_RE.test(text);
}

function stripLeakedDsml(text: string): string {
  return text
    .replace(/<\s*[｜|]\s*DSML\s*[｜|]\s*calls\s*>[\s\S]*?(?:<\s*\/\s*[｜|]\s*DSML\s*[｜|]\s*calls\s*>|$)/gi, "")
    .replace(/<\s*[｜|]\s*DSML\s*[｜|]\s*invoke[\s\S]*?(?:<\s*\/\s*[｜|]\s*DSML\s*[｜|]\s*invoke\s*>|$)/gi, "")
    .trim();
}

function parseLeakedDsmlToolCalls(
  text: string,
  allowedTools: readonly ModelToolSpec[] | undefined
): ToolCall[] | undefined {
  if (!allowedTools?.length || !hasLeakedDsml(text)) return undefined;
  const allowedNames = new Set(allowedTools.map((t) => t.name));
  const calls: ToolCall[] = [];
  const invokeRe =
    /<\s*[｜|]\s*DSML\s*[｜|]\s*invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\s*\/\s*[｜|]\s*DSML\s*[｜|]\s*invoke\s*>/gi;
  const paramRe =
    /<\s*[｜|]\s*DSML\s*[｜|]\s*parameter\s+name="([^"]+)"(?:\s+string="(true|false)")?[^>]*>([\s\S]*?)<\s*\/\s*[｜|]\s*DSML\s*[｜|]\s*parameter\s*>/gi;
  for (const match of text.matchAll(invokeRe)) {
    const name = match[1]?.trim();
    if (!name || !allowedNames.has(name)) return undefined;
    const body = match[2] ?? "";
    const args: Record<string, unknown> = {};
    for (const param of body.matchAll(paramRe)) {
      const key = param[1]?.trim();
      if (!key) continue;
      const isString = param[2] !== "false";
      const rawVal = param[3] ?? "";
      if (isString) {
        args[key] = rawVal;
      } else {
        try {
          args[key] = JSON.parse(rawVal.trim());
        } catch {
          return undefined;
        }
      }
    }
    calls.push({ id: "", name, rawArguments: JSON.stringify(args) });
  }
  return calls.length > 0 ? calls : undefined;
}

function parseFinishReason(raw: unknown): ModelResponse["finishReason"] {
  if (raw === "stop" || raw === "length" || raw === "tool_calls") {
    return raw;
  }
  return "unknown";
}

function errorMessage(raw: unknown): string | undefined {
  if (!isRecord(raw) || !isRecord(raw["error"])) {
    return undefined;
  }
  const message = raw["error"]["message"];
  return typeof message === "string" ? message : undefined;
}

async function* readSseData(
  body: ReadableStream<Uint8Array>,
  onChunk: () => void
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) onChunk();
      buffered += decoder.decode(value, { stream: !done });
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline).replace(/\r$/, "").trim();
        buffered = buffered.slice(newline + 1);
        if (line.startsWith("data:")) {
          yield line.slice(5).trim();
        }
        newline = buffered.indexOf("\n");
      }
      if (done) {
        const line = buffered.replace(/\r$/, "").trim();
        if (line.startsWith("data:")) {
          yield line.slice(5).trim();
        }
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export class BailianModelProvider implements ModelProvider {
  readonly name: string;
  readonly thinkingLevel: "enabled" | "disabled";
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  private callsUsed = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly options: BailianProviderOptions;

  private normalizeResponseToolCalls(calls: readonly ToolCall[], priorIds: ReadonlySet<string> = new Set()): ToolCall[] {
    const used = new Set(priorIds);
    return calls.map((call) => {
      const candidate = call.id.trim();
      const id = candidate && !used.has(candidate) ? candidate : `bailian_${randomUUID()}`;
      used.add(id);
      // 只读预检偶发多余的尾部右花括号。仅接受可独立解析的完整对象，不补齐截断参数。
      if (call.name === "eda_design_plan") {
        const raw = call.rawArguments.trimEnd();
        for (let extra = 0; extra <= 2; extra++) {
          const candidate = raw.slice(0, raw.length - extra);
          if (!candidate.endsWith("}")) break;
          try {
            const args: unknown = JSON.parse(candidate);
            if (extra > 0 && isRecord(args) && (isRecord(args["design"]) || isRecord(args["patch"]))) {
              return { ...call, id, rawArguments: candidate };
            }
            break;
          } catch { /* 其余格式错误交给工具执行器报告 */ }
        }
      }
      return { ...call, id };
    });
  }

  constructor(options: BailianProviderOptions) {
    if (options.apiKey.trim() === "") {
      throw new Error(`缺少 ${options.apiKeyEnvName}，无法初始化 ${options.providerLabel}`);
    }
    this.options = options;
    this.name = `${options.providerLabel}:${options.model}`;
    this.thinkingLevel = options.enableThinking ? "enabled" : "disabled";
    this.contextWindow = options.contextWindow;
    this.maxOutputTokens = options.maxOutputTokens;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /**
   * 超时控制：旧实现用总时长一刀切，模型持续输出思考时也会在 timeoutMs 被掐断。
   * 现在空闲计时随数据到达重置，总时长由 maxRequestMs 单独兜底。
   */
  private createDeadline(external: AbortSignal | undefined): RequestDeadline {
    const controller = new AbortController();
    let kind: BailianAbortKind | undefined;
    const start = Date.now();
    let headers: number | undefined;
    let firstChunk: number | undefined;
    let lastChunk: number | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        kind ??= "idle";
        controller.abort();
      }, this.options.timeoutMs);
    };
    const totalTimer = setTimeout(() => {
      kind ??= "total";
      controller.abort();
    }, this.options.maxRequestMs);
    arm();
    return {
      signal: external ? AbortSignal.any([external, controller.signal]) : controller.signal,
      touch: () => {
        const now = Date.now();
        if (headers === undefined) headers = now;
        else {
          firstChunk ??= now;
          lastChunk = now;
        }
        arm();
      },
      timing: () => {
        const elapsed = (time: number | undefined) => time === undefined ? "未收到" : `${time - start}ms`;
        return `请求耗时 ${elapsed(Date.now())}，响应头 ${elapsed(headers)}，首块 ${elapsed(firstChunk)}，末块 ${elapsed(lastChunk)}。`;
      },
      dispose: () => {
        clearTimeout(totalTimer);
        if (idleTimer !== undefined) clearTimeout(idleTimer);
      },
      failure: () => (external?.aborted ? "cancelled" : kind)
    };
  }

  private translateError(error: unknown, deadline: RequestDeadline): unknown {
    const failure = deadline.failure();
    if (failure === "cancelled") return new Error("阿里云百炼请求已取消");
    if (failure === "idle") {
      return new Error(
        `阿里云百炼响应空闲超时：连续 ${this.options.timeoutMs}ms 未收到新数据，已中断本次请求。${deadline.timing()}`
      );
    }
    if (failure === "total") {
      return new Error(
        `阿里云百炼请求达到总时长上限 (${this.options.maxRequestMs}ms)，已停止等待；` +
          "可调大 maxRequestMs，或设置 reasoningEffort 降低思考强度。" + deadline.timing()
      );
    }
    // 连接被服务端或网络中途断开（undici 报 terminated）：不是本地超时，说明原因并给出接续方式
    const detail = error instanceof Error ? error.message : String(error);
    if (/terminated|socket hang up|other side closed|ECONNRESET/i.test(detail)) {
      return new Error(
        "阿里云百炼连接在响应中途被断开，本步已输出的内容未保存。" + deadline.timing() +
          "可回复「继续」从已确认的工具结果接续。涉及写入时先检查实际保存状态。"
      );
    }
    return error;
  }

  private async send(request: ModelRequest, stream: boolean): Promise<{ response: Response; deadline: RequestDeadline }> {
    if (request.signal?.aborted) {
      throw new Error("阿里云百炼请求在发送前已取消");
    }
    if (this.options.maxCalls > 0 && this.callsUsed >= this.options.maxCalls) {
      throw new Error(`已达到单次会话最大模型调用次数限制 (${this.options.maxCalls} 次)`);
    }
    this.callsUsed += 1;

    const deadline = this.createDeadline(request.signal);
    const payload: Record<string, unknown> = {
      model: this.options.model,
      messages: serializeMessages(normalizeHistoryToolCalls(request.messages), this.options.enableThinking),
      max_tokens: Math.min(request.maxTokens ?? this.options.defaultMaxTokens, this.options.maxOutputTokens),
      stream,
      enable_thinking: this.options.enableThinking
    };
    if (stream) payload["stream_options"] = { include_usage: true };
    if (!this.options.enableThinking && this.options.temperature !== undefined) {
      payload["temperature"] = this.options.temperature;
    }
    const effort = request.reasoningEffort ?? this.options.reasoningEffort;
    if (this.options.enableThinking && effort) {
      payload["reasoning_effort"] = effort;
    }
    const wrapUp = routeStopped(request.messages);
    if (!request.restrictTools && !wrapUp && this.options.webSearch === "bailian") {
      payload["enable_search"] = true;
    }
    const functionTools = wrapUp ? [] : serializeTools(toolsForRequest(request, this.options.compactTools === true));
    if (!request.restrictTools && !wrapUp && this.options.webSearch === "deepseek") {
      payload["tools"] = [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }, ...functionTools];
    } else if (functionTools.length > 0) {
      payload["tools"] = functionTools;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.options.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload),
        signal: deadline.signal
      });
    } catch (error) {
      deadline.dispose();
      throw this.translateError(error, deadline);
    }
    if (!response.ok) {
      let detail: string | undefined;
      try {
        detail = errorMessage(await response.json());
      } catch {
        if (deadline.failure()) throw this.translateError(new Error("读取错误响应失败"), deadline);
        detail = undefined;
      } finally {
        deadline.dispose();
      }
      throw new Error(
        detail
          ? `阿里云百炼请求失败 (HTTP ${response.status}): ${detail}`
          : `阿里云百炼请求失败 (HTTP ${response.status})`
      );
    }
    // 响应头已到达：正文尚未开始传输，空闲计时从此刻重新起算
    deadline.touch();
    return { response, deadline };
  }

  // 只接续只读查询或可修订预检之后的明显残句。不能以任务尚未交付为由重放写操作。
  private async continueFragment(request: ModelRequest, first: ModelResponse): Promise<ModelResponse> {
    const last = request.messages.at(-1);
    const text = first.content.trim();
    // 检索结果通常只有 count/items，没有 ok。只接受明确表示下一步将核验引脚的场景。
    const pendingPins = last?.toolName === "eda_lib_search" &&
      /(?:让我|我将|先)(?:调用\s*eda_lib_resolve|核验|核实|确认|检查)[^。！？\n]{0,24}(?:引脚|pinMap)[。！.]?$/iu.test(text);
    if (this.options.enableThinking || !request.tools?.length || first.finishReason !== "stop" ||
        first.toolCalls?.length || last?.role !== "tool" || request.signal?.aborted ||
        (this.options.maxCalls > 0 && this.callsUsed >= this.options.maxCalls) ||
        !["eda_design_plan", "eda_pcb_ratlines", "eda_geometry_query", "eda_lib_search", "eda_lib_resolve"].includes(last.toolName ?? "") ||
        /停止|阻塞|无法继续|请确认|等待|需授权|请提供|是否|请问|不能继续/.test(text) ||
        !pendingPins && !(/(?:修正|提交|调用|执行|应用|补充|更新|修改)[^。！？\n]{0,40}[：:]$/u.test(text) ||
          (text.length <= 32 && /[：:][^。！？\n]*(?:已经|正在|准备|将要|需要|已将|已|未)[\p{Script=Han}]{0,1}$/u.test(text)))) return first;
    if (routeStopped(request.messages)) return first;
    const truncated = /\[输出已截断；完整引用: tool-output-\d+，用 read_tool_output 分块回取\]\s*$/u.test(last.content);
    const tools = truncated ? request.tools.filter((t) => t.name === "read_tool_output") :
      pendingPins ? request.tools.filter((t) => t.name === "eda_lib_resolve") : request.tools;
    if (!tools.length) return first;
    if (!truncated) {
      let receipt: unknown;
      try { receipt = JSON.parse(last.content); } catch { return first; }
      if (!isRecord(receipt) || receipt["convergence"] || receipt["stalled"] || receipt["persistence"] === "pending" ||
          (isRecord(receipt["outcome"]) && receipt["outcome"]["code"] === "convergence-stop") ||
          (receipt["ok"] !== true && !(last.toolName === "eda_design_plan" && receipt["draftId"]) &&
            !(pendingPins && receipt["ok"] !== false && Array.isArray(receipt["items"]) && receipt["items"].length))) return first;
    }
    const selectedParts = new Set<string>();
    if (pendingPins && !truncated) {
      const mentioned = new Set(text.match(/C\d{3,}/g));
      for (let i = request.messages.length - 1; i >= 0; i--) {
        const result = request.messages[i];
        if (result?.role !== "tool") break;
        if (result.toolName !== "eda_lib_search") continue;
        for (const [, code] of result.content.matchAll(/"supplierId"\s*:\s*"(C\d{3,})"/g)) {
          if (code && mentioned.has(code)) selectedParts.add(code);
        }
      }
      if (!selectedParts.size) return first;
    }
    const next = await this.completeOnce({ ...request, tools, messages: [
      ...request.messages, { role: "assistant", content: first.content },
      { role: "user", content: truncated ? "工具结果截断，仅用 read_tool_output 按引用读取所需片段。" :
        pendingPins ? `仅对已选料号 ${[...selectedParts].join("、")} 调用 eda_lib_resolve，按 lcsc 核验引脚。` :
        "上一段输出意外结束。遵守原任务和工具回执，接续未完成的步骤，不重复已执行的操作。若已完成或受阻则直接报告。" }
    ] });
    if (next.toolCalls?.some((call) => !tools.some((tool) => tool.name === call.name))) {
      next.toolCalls = undefined;
      next.finishReason = "stop";
      next.content = "续接返回了未提供的工具，已停止，未执行该调用。";
    }
    if (selectedParts.size && next.toolCalls?.length) {
      next.toolCalls = next.toolCalls.filter((call) => {
        try {
          const args: unknown = JSON.parse(call.rawArguments);
          if (!isRecord(args)) return false;
          const parts = Array.isArray(args["items"]) ? args["items"] : [args];
          return parts.length > 0 && parts.every((part: unknown) => isRecord(part) &&
            typeof part["lcsc"] === "string" && selectedParts.has(part["lcsc"]));
        } catch { return false; }
      });
      if (!next.toolCalls.length) {
        next.finishReason = "stop";
        next.content = "续接未匹配已选料号，未执行核验。";
      }
    }
    const a = first.usage, b = next.usage;
    return { ...next, content: first.content + "\n" + next.content, usage: a && b ? {
      promptTokens: a.promptTokens + b.promptTokens, completionTokens: a.completionTokens + b.completionTokens,
      totalTokens: a.totalTokens + b.totalTokens
    } : b ?? a };
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const stop = preflightStop(request.messages);
    if (stop) return { content: stop, finishReason: "stop" };
    return this.continueFragment(request, await this.completeOnce(request));
  }

  private async completeOnce(request: ModelRequest): Promise<ModelResponse> {
    const messages = normalizeHistoryToolCalls(request.messages);
    const { response, deadline } = await this.send({ ...request, messages }, false);
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      deadline.dispose();
      throw this.translateError(error, deadline);
    }
    deadline.dispose();
    if (!isRecord(parsed) || !Array.isArray(parsed["choices"]) || parsed["choices"].length === 0) {
      throw new Error("阿里云百炼响应缺少 choices 字段");
    }
    const choice = parsed["choices"][0];
    if (!isRecord(choice) || !isRecord(choice["message"])) {
      throw new Error("阿里云百炼响应格式异常：缺少 message");
    }
    const message = choice["message"];
    // 部分模型在未提供 tools 时仍返回工具调用或将 DSML 工具标记泄漏到正文。终态不能把这些调用送进执行器或裸露给用户。
    const stopped = routeStopped(messages);
    const content = message["content"];
    if (stopped && (choice["finish_reason"] === "tool_calls" ||
        (Array.isArray(message["tool_calls"]) && message["tool_calls"].length) ||
        typeof content !== "string" || !content.trim() || hasLeakedDsml(content))) {
      return { content: stopped, finishReason: "stop", usage: parseUsage(parsed["usage"]) };
    }
    const reasoning = message["reasoning_content"];
    const rawToolCalls = parseToolCalls(message["tool_calls"]);
    const priorIds = readHistoryToolCallIds(messages);
    let toolCalls = rawToolCalls ? this.normalizeResponseToolCalls(rawToolCalls, priorIds) : undefined;
    let finalContent = typeof content === "string" ? content : "";
    let finalFinishReason = parseFinishReason(choice["finish_reason"]);
    if (!stopped && (!toolCalls || toolCalls.length === 0) && hasLeakedDsml(finalContent)) {
      const recovered = parseLeakedDsmlToolCalls(finalContent, request.tools);
      const cleaned = stripLeakedDsml(finalContent);
      if (recovered) {
        toolCalls = this.normalizeResponseToolCalls(recovered, priorIds);
        finalContent = cleaned;
        finalFinishReason = "tool_calls";
      } else {
        finalContent = cleaned
          ? `${cleaned}\n模型输出了未执行的原始 DSML 工具标记，已拦截，未执行该调用。`
          : "模型输出了未执行的原始 DSML 工具标记，已拦截，未执行该调用。";
        finalFinishReason = "stop";
      }
    }
    if (
      typeof content !== "string" &&
      typeof reasoning !== "string" &&
      (!toolCalls || toolCalls.length === 0)
    ) {
      throw new Error("阿里云百炼响应格式异常：缺少 content、reasoning_content 或 tool_calls");
    }

    const result: ModelResponse = {
      content: finalContent,
      finishReason: finalFinishReason
    };
    if (typeof reasoning === "string" && reasoning.length > 0) {
      result.reasoningContent = reasoning;
    }
    if (toolCalls !== undefined) {
      result.toolCalls = toolCalls;
    }
    const usage = parseUsage(parsed["usage"]);
    if (usage !== undefined) {
      result.usage = usage;
    }
    return result;
  }

  async *completeStream(request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
    const messages = normalizeHistoryToolCalls(request.messages);
    const stop = preflightStop(messages);
    if (stop) {
      yield { type: "text_delta", delta: stop };
      yield { type: "done", response: { content: stop, finishReason: "stop" } };
      return;
    }
    const { response, deadline } = await this.send({ ...request, messages }, true);
    try {
      // 流式读取阶段的超时与取消同样归类为可读错误，不再透出底层 AbortError 文本
      for await (const event of this.readStreamEvents(response, deadline, messages, request.tools)) {
        if (event.type !== "done") {
          yield event;
          continue;
        }
        deadline.dispose();
        const result = await this.continueFragment(request, event.response);
        if (result !== event.response) yield { type: "text_delta", delta: result.content.slice(event.response.content.length) };
        yield { type: "done", response: result };
      }
    } catch (error) {
      throw this.translateError(error, deadline);
    } finally {
      deadline.dispose();
    }
  }

  private async *readStreamEvents(
    response: Response,
    deadline: RequestDeadline,
    messages: readonly ChatMessage[],
    allowedTools?: readonly ModelToolSpec[]
  ): AsyncGenerator<ModelStreamEvent> {
    if (!response.body) {
      throw new Error("阿里云百炼流式响应缺少 body");
    }
    let content = "";
    let reasoningContent = "";
    let finishReason: ModelResponse["finishReason"] = "unknown";
    let done = false;
    let usage: ModelUsage | undefined;
    const toolCalls = new Map<number, StreamToolCall>();
    const stopped = routeStopped(messages);
    let suppressTextDelta = false;

    for await (const data of readSseData(response.body, deadline.touch)) {
      if (data === "[DONE]") {
        done = true;
        break;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        throw new Error("阿里云百炼流式响应包含无效 JSON");
      }
      if (!isRecord(parsed)) {
        throw new Error("阿里云百炼流式响应格式异常");
      }
      const chunkUsage = parseUsage(parsed["usage"]);
      if (chunkUsage !== undefined) {
        usage = chunkUsage;
      }
      if (!Array.isArray(parsed["choices"]) || parsed["choices"].length === 0) {
        continue;
      }
      const choice = parsed["choices"][0];
      if (!isRecord(choice)) {
        continue;
      }
      if (choice["finish_reason"] !== undefined && choice["finish_reason"] !== null) {
        finishReason = parseFinishReason(choice["finish_reason"]);
      }
      const delta = choice["delta"];
      if (!isRecord(delta)) {
        continue;
      }
      const reasoningDelta = delta["reasoning_content"];
      if (typeof reasoningDelta === "string" && reasoningDelta.length > 0) {
        reasoningContent += reasoningDelta;
        yield { type: "reasoning_delta", delta: reasoningDelta };
      }
      const textDelta = delta["content"];
      if (typeof textDelta === "string" && textDelta.length > 0) {
        content += textDelta;
        if (!suppressTextDelta && hasLeakedDsml(content)) suppressTextDelta = true;
        if (!stopped && !suppressTextDelta) yield { type: "text_delta", delta: textDelta };
        // 27a7：同一轮反复预告查询同一工具，却没有发出调用。仅检查正文，不截断工具参数。
        if (!stopped && !toolCalls.size && messages.at(-1)?.role === "tool" &&
            content.length >= 300 && /[。！？\n]/.test(textDelta) && !delta["tool_calls"]) {
          const intents = content.slice(-1800).matchAll(/让我[^。！？\n]{0,24}?(eda_\w+)/g);
          const counts = new Map<string, number>();
          for (const [, name] of intents) {
            if (!name) continue;
            const count = (counts.get(name) ?? 0) + 1;
            if (count >= 5) {
              const notice = "\n已停止重复推演。本轮多次提到 " + name + "，未发出实际调用，未执行本轮写入。";
              yield { type: "text_delta", delta: notice };
              yield { type: "done", response: { content: content + notice, finishReason: "stop", usage } };
              return;
            }
            counts.set(name, count);
          }
        }
      }
      const toolDeltas = delta["tool_calls"];
      if (Array.isArray(toolDeltas)) {
        for (const item of toolDeltas) {
          if (!isRecord(item) || typeof item["index"] !== "number") {
            throw new Error("阿里云百炼流式 tool_calls 缺少 index");
          }
          const entry = toolCalls.get(item["index"]) ?? { id: "", name: "", rawArguments: "" };
          if (typeof item["id"] === "string") {
            entry.id = item["id"];
          }
          if (isRecord(item["function"])) {
            if (typeof item["function"]["name"] === "string") {
              entry.name += item["function"]["name"];
            }
            if (typeof item["function"]["arguments"] === "string") {
              entry.rawArguments += item["function"]["arguments"];
            }
          }
          toolCalls.set(item["index"], entry);
        }
      }
    }

    if (!done && finishReason === "unknown") {
      throw new Error(`百炼流提前结束，未收到结束标记（文本 ${content.length} 字符，推理 ${reasoningContent.length} 字符，工具片段 ${toolCalls.size} 组）。不执行残缺调用，请从上次确认的工具结果继续。`);
    }
    if (stopped) {
      if (toolCalls.size || finishReason === "tool_calls" || !content.trim() || hasLeakedDsml(content)) {
        content = stopped;
      }
      yield { type: "text_delta", delta: content };
      yield { type: "done", response: { content, finishReason: "stop", usage } };
      return;
    }
    const responseBody: ModelResponse = { content, finishReason };
    if (reasoningContent.length > 0) {
      responseBody.reasoningContent = reasoningContent;
    }
    if (toolCalls.size > 0) {
      responseBody.toolCalls = [...toolCalls.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, call]) => ({ ...call }));
      const priorIds = readHistoryToolCallIds(messages);
      responseBody.toolCalls = this.normalizeResponseToolCalls(responseBody.toolCalls, priorIds);
    } else if (hasLeakedDsml(content)) {
      const recovered = parseLeakedDsmlToolCalls(content, allowedTools);
      const cleaned = stripLeakedDsml(content);
      if (recovered) {
        const priorIds = readHistoryToolCallIds(messages);
        responseBody.toolCalls = this.normalizeResponseToolCalls(recovered, priorIds);
        responseBody.content = cleaned;
        responseBody.finishReason = "tool_calls";
      } else {
        const notice = "模型输出了未执行的原始 DSML 工具标记，已拦截，未执行该调用。";
        responseBody.content = cleaned ? `${cleaned}\n${notice}` : notice;
        responseBody.finishReason = "stop";
        yield { type: "text_delta", delta: cleaned ? `\n${notice}` : notice };
      }
    }
    if (usage !== undefined) {
      responseBody.usage = usage;
    }
    yield { type: "done", response: responseBody };
  }
}

export default definePlugin({
  id: "model-bailian",
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION,
  provides: [ModelProviderKey, ModelSwitcherKey],
  optionalRequires: [CommandRegistryKey, DialogServiceKey],

  validateConfig: readConfig,

  activate(ctx: PluginContext, config: BailianModelConfig) {
    const apiKey = process.env[config.apiKeyEnvName] ?? "";
    const endpoint = process.env["BAILIAN_BASE_URL"]?.trim();
    const providerConfig = endpoint ? readConfig({ ...config, baseUrl: endpoint }) : config;
    const persistedModel = config.hasExplicitModel ? undefined : readPersistedBailianModel();
    const initialModel = persistedModel ?? config.model;
    const initialProvider = new BailianModelProvider({ ...providerConfig, model: initialModel, apiKey });
    let activeModel = initialModel;
    let provider = initialProvider;
    const models = [...new Set([initialModel, config.model, ...BAILIAN_SHARED_DEFAULTS.models])];
    const listeners = new Set<(current: ModelProvider) => void>();
    const entryFor = (model: string): ModelCatalogEntry => ({
      id: `bailian/${model}`,
      providerKind: "bailian",
      providerLabel: config.providerLabel,
      model,
      displayName: `${config.providerLabel}:${model}`,
      description: `百炼模型 ID ${model}`,
      envNames: [config.apiKeyEnvName],
      contextWindow: config.contextWindow,
      maxOutputTokens: config.maxOutputTokens,
      thinking: config.enableThinking ? "enabled" : "disabled",
      configured: true,
      active: model === activeModel
    });
    const providers = new Map<string, BailianModelProvider>([[activeModel, initialProvider]]);
    const maskApiKey = (raw: string): string | undefined => {
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}****`;
      return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
    };
    const providerModels = (): ProviderModelConfig[] => models.map((model) => ({
      id: model,
      displayName: `${config.providerLabel}:${model}`,
      description: `百炼模型 ID ${model}`,
      contextWindow: config.contextWindow,
      maxOutputTokens: config.maxOutputTokens,
      defaultMaxTokens: config.defaultMaxTokens,
      thinking: config.enableThinking ? "enabled" : "disabled"
    }));
    const bailianProviderConfig = (): ModelProviderConfig => ({
      id: "bailian",
      displayName: config.providerLabel,
      api: "openai-completions",
      baseUrl: providerConfig.baseUrl,
      apiKeyEnv: config.apiKeyEnvName,
      thinkingStyle: "toggle",
      builtin: true,
      timeoutMs: config.timeoutMs,
      temperature: config.temperature,
      defaultMaxTokens: config.defaultMaxTokens,
      maxCalls: config.maxCalls,
      models: providerModels()
    });
    const bailianProviderSummary = (): ProviderSummary => {
      const base = bailianProviderConfig();
      const maskedApiKey = maskApiKey(apiKey);
      return {
        ...base,
        hasApiKey: Boolean(maskedApiKey),
        maskedApiKey,
        apiKeySource: maskedApiKey ? "env" : "missing",
        active: true,
        activeModelId: activeModel
      };
    };
    const switcher: ModelSwitcherService = {
      getCurrentModel: () => provider,
      listEntries: () => models.map(entryFor),
      listProviders: () => [bailianProviderSummary()],
      getProvider: (providerId) => providerId.trim().toLowerCase() === "bailian" ? bailianProviderConfig() : undefined,
      upsertProvider: () => {
        throw new Error("LinEDA 百炼模型配置为固定预设，不支持动态新增或修改提供商");
      },
      deleteProvider: () => false,
      resetProvider: (providerId) => providerId.trim().toLowerCase() === "bailian" ? bailianProviderSummary() : undefined,
      discoverModels: async () => models.map((id) => ({
        id,
        name: `${config.providerLabel}:${id}`,
        contextWindow: config.contextWindow,
        maxOutputTokens: config.maxOutputTokens
      })),
      adoptProviderModels: (providerId) => {
        if (providerId.trim().toLowerCase() !== "bailian") throw new Error(`未知模型提供商 '${providerId}'`);
        return bailianProviderSummary();
      },
      getActiveSelection: () => ({
        providerId: "bailian",
        modelId: activeModel,
        thinkingLevel: provider.thinkingLevel
      }),
      switchModel(target) {
        const query = target.trim().toLowerCase();
        const isReset = query === "initial";
        const model = isReset ? config.model : models.find((name) => {
          const entry = entryFor(name);
          return [entry.id, entry.model, entry.displayName].some((value) => value.toLowerCase() === query);
        });
        if (!model) throw new Error(`阿里云百炼配置中没有模型 '${target}'`);
        if (model !== activeModel) {
          provider = providers.get(model) ?? new BailianModelProvider({ ...providerConfig, model, apiKey });
          providers.set(model, provider);
          activeModel = model;
          for (const listener of listeners) {
            try { listener(provider); } catch { /* 界面监听器不阻断切换 */ }
          }
          void ctx.emit("model:switched", {
            provider, name: provider.name, presetId: entryFor(model).id, thinkingLevel: provider.thinkingLevel
          }).catch(() => {});
        }
        if (isReset) {
          clearPersistedBailianModel();
        } else {
          writePersistedBailianModel(model);
        }
        return { provider, entry: entryFor(model) };
      },
      onChange(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      }
    };
    ctx.provide(ModelProviderKey, initialProvider);
    ctx.provide(ModelSwitcherKey, switcher);
    ctx.onDispose(() => { listeners.clear(); });

    const commands = ctx.getOptional(CommandRegistryKey);
    const dialog = ctx.getOptional(DialogServiceKey);
    if (commands) ctx.onDispose(commands.register({
      name: "/models",
      aliases: ["/model"],
      description: "查看或切换阿里云百炼模型（切换后持久化生效）",
      usage: "/models [模型ID]",
      execute({ rawArgs, io }) {
        const select = (target: string) => {
          try {
            const result = switcher.switchModel(target);
            dialog?.closeModal();
            const isReset = target.trim().toLowerCase() === "initial";
            io.info(isReset
              ? `已重置模型为 '${result.provider.name}'。`
              : `已切换模型为 '${result.provider.name}'（已保存，下次启动继续生效）。`);
          } catch (error) {
            io.error(error instanceof Error ? error.message : String(error));
          }
        };
        if (rawArgs.trim()) return select(rawArgs);
        const entries = switcher.listEntries();
        if (dialog) {
          dialog.openModal({
            title: "阿里云百炼模型",
            items: entries.map(({ id, model, active }) => ({ id, label: model, ...(active ? { badge: "当前" } : {}) })),
            onSelect: ({ id }) => select(id)
          });
        } else {
          for (const entry of entries) io.raw(`${entry.active ? "*" : " "} ${entry.id}`);
        }
      }
    }));
  }
});
