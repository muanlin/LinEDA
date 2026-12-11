import { Buffer } from "node:buffer";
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
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelSwitcherService,
  type ModelToolSpec,
  type ModelUsage,
  type PluginContext,
  type ToolCall
} from "lincode/sdk";
import { BAILIAN_SHARED_DEFAULTS, type BailianProfile } from "../eda/shared/bailian-config.ts";

interface BailianModelConfig {
  readonly providerLabel: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyEnvName: string;
  readonly enableThinking: boolean;
  readonly timeoutMs: number;
  readonly maxCalls: number;
  readonly defaultMaxTokens: number;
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
  const timeoutMs = raw["timeoutMs"];
  const maxCalls = raw["maxCalls"];
  const defaultMaxTokens = raw["defaultMaxTokens"];

  if (
    typeof providerLabel !== "string" ||
    providerLabel.trim() === "" ||
    typeof baseUrl !== "string" ||
    typeof model !== "string" ||
    model.trim() === "" ||
    typeof apiKeyEnvName !== "string" ||
    apiKeyEnvName.trim() === "" ||
    typeof enableThinking !== "boolean"
  ) {
    throw new Error(
      "model-bailian 配置必须包含 providerLabel、baseUrl、model、apiKeyEnvName 字符串和 enableThinking 布尔值"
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
    apiKeyEnvName: apiKeyEnvName.trim(),
    enableThinking,
    timeoutMs: typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : BAILIAN_SHARED_DEFAULTS.timeoutMs,
    maxCalls: typeof maxCalls === "number" ? maxCalls : BAILIAN_SHARED_DEFAULTS.maxCalls,
    defaultMaxTokens:
      typeof defaultMaxTokens === "number" && defaultMaxTokens > 0
        ? defaultMaxTokens
        : BAILIAN_SHARED_DEFAULTS.defaultMaxTokens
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

function serializeMessages(messages: readonly ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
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
    }
    if (message.role === "tool" && message.toolCallId) {
      out["tool_call_id"] = message.toolCallId;
    }
    return out;
  });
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
    return { promptTokens, completionTokens, totalTokens };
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
    if (!isRecord(item) || typeof item["id"] !== "string" || !isRecord(item["function"])) {
      throw new Error("阿里云百炼响应中的 tool_calls 缺少 id 或 function");
    }
    const fn = item["function"];
    if (typeof fn["name"] !== "string" || typeof fn["arguments"] !== "string") {
      throw new Error("阿里云百炼响应中的 tool_calls 缺少 name 或 arguments");
    }
    return { id: item["id"], name: fn["name"], rawArguments: fn["arguments"] };
  });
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

async function* readSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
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
  private callsUsed = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly options: BailianProviderOptions;

  constructor(options: BailianProviderOptions) {
    if (options.apiKey.trim() === "") {
      throw new Error(`缺少 ${options.apiKeyEnvName}，无法初始化 ${options.providerLabel}`);
    }
    this.options = options;
    this.name = `${options.providerLabel}:${options.model}`;
    this.thinkingLevel = options.enableThinking ? "enabled" : "disabled";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async send(request: ModelRequest, stream: boolean): Promise<Response> {
    if (request.signal?.aborted) {
      throw new Error("阿里云百炼请求在发送前已取消");
    }
    if (this.options.maxCalls > 0 && this.callsUsed >= this.options.maxCalls) {
      throw new Error(`已达到单次会话最大模型调用次数限制 (${this.options.maxCalls} 次)`);
    }
    this.callsUsed += 1;

    const timeoutSignal = AbortSignal.timeout(this.options.timeoutMs);
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : timeoutSignal;
    const payload: Record<string, unknown> = {
      model: this.options.model,
      messages: serializeMessages(request.messages),
      max_tokens: request.maxTokens ?? this.options.defaultMaxTokens,
      stream,
      enable_thinking: this.options.enableThinking
    };
    if (request.tools && request.tools.length > 0) {
      payload["tools"] = serializeTools(request.tools);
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
        signal
      });
    } catch (error) {
      if (request.signal?.aborted) {
        throw new Error("阿里云百炼请求已取消");
      }
      if (timeoutSignal.aborted) {
        throw new Error(`阿里云百炼请求超时 (${this.options.timeoutMs}ms)`);
      }
      throw error;
    }

    if (!response.ok) {
      let detail: string | undefined;
      try {
        detail = errorMessage(await response.json());
      } catch {
        detail = undefined;
      }
      throw new Error(
        detail
          ? `阿里云百炼请求失败 (HTTP ${response.status}): ${detail}`
          : `阿里云百炼请求失败 (HTTP ${response.status})`
      );
    }
    return response;
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const response = await this.send(request, false);
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error("阿里云百炼响应不是合法的 JSON");
    }
    if (!isRecord(parsed) || !Array.isArray(parsed["choices"]) || parsed["choices"].length === 0) {
      throw new Error("阿里云百炼响应缺少 choices 字段");
    }
    const choice = parsed["choices"][0];
    if (!isRecord(choice) || !isRecord(choice["message"])) {
      throw new Error("阿里云百炼响应格式异常：缺少 message");
    }
    const message = choice["message"];
    const content = message["content"];
    const reasoning = message["reasoning_content"];
    const toolCalls = parseToolCalls(message["tool_calls"]);
    if (
      typeof content !== "string" &&
      typeof reasoning !== "string" &&
      (!toolCalls || toolCalls.length === 0)
    ) {
      throw new Error("阿里云百炼响应格式异常：缺少 content、reasoning_content 或 tool_calls");
    }

    const result: ModelResponse = {
      content: typeof content === "string" ? content : "",
      finishReason: parseFinishReason(choice["finish_reason"])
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
    const response = await this.send(request, true);
    if (!response.body) {
      throw new Error("阿里云百炼流式响应缺少 body");
    }
    let content = "";
    let reasoningContent = "";
    let finishReason: ModelResponse["finishReason"] = "unknown";
    let usage: ModelUsage | undefined;
    const toolCalls = new Map<number, StreamToolCall>();

    for await (const data of readSseData(response.body)) {
      if (data === "[DONE]") {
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
        yield { type: "text_delta", delta: textDelta };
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

    const responseBody: ModelResponse = { content, finishReason };
    if (reasoningContent.length > 0) {
      responseBody.reasoningContent = reasoningContent;
    }
    if (toolCalls.size > 0) {
      responseBody.toolCalls = [...toolCalls.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, call]) => ({ ...call }));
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
    const initialProvider = new BailianModelProvider({ ...providerConfig, apiKey });
    let activeModel = config.model;
    let provider = initialProvider;
    const models = [...new Set([config.model, ...BAILIAN_SHARED_DEFAULTS.models])];
    const listeners = new Set<(current: ModelProvider) => void>();
    const entryFor = (model: string): ModelCatalogEntry => ({
      id: `bailian/${model}`,
      providerKind: "bailian",
      providerLabel: config.providerLabel,
      model,
      displayName: `${config.providerLabel}:${model}`,
      description: `百炼模型 ID ${model}`,
      envNames: [config.apiKeyEnvName],
      thinking: config.enableThinking ? "enabled" : "disabled",
      configured: true,
      active: model === activeModel
    });
    const providers = new Map<string, BailianModelProvider>([[activeModel, initialProvider]]);
    const switcher: ModelSwitcherService = {
      getCurrentModel: () => provider,
      listEntries: () => models.map(entryFor),
      switchModel(target) {
        const query = target.trim().toLowerCase();
        const model = query === "initial" ? config.model : models.find((name) => {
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
      description: "查看或切换阿里云百炼模型",
      usage: "/models [模型ID]",
      execute({ rawArgs, io }) {
        const select = (target: string) => {
          try {
            const result = switcher.switchModel(target);
            dialog?.closeModal();
            io.info(`已切换模型为 '${result.provider.name}'。`);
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
