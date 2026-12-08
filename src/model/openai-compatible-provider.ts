/**
 * LinEDA - OpenAI 兼容协议通用 HTTP 模型适配器
 *
 * 适用于支持 `/chat/completions` 协议的平台（如 DeepSeek、讯飞星辰 MaaS 等）。
 * 统一负责请求构造（含 tools/tool_calls）、取消与超时组合、HTTP 错误脱敏映射与响应校验。
 */

import type {
  ChatMessage,
  ContentPart,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelUsage,
  ThinkingLevel
} from "../contracts/model.ts";
import type { ToolCall } from "../contracts/tool.ts";
import { isTextLikeMimeType } from "../context/attachments.ts";
import { isRecord, readSseLines, sendJsonPost, type SendJsonPostResult } from "./http-transport.ts";
import { resolveModelContextSpecs } from "./model-specs.ts";

export interface OpenAICompatibleOptions {
  providerLabel: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  apiKeyEnvName?: string | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  maxCalls?: number | undefined;
  extraHeaders?: Record<string, string> | undefined;
  extraBody?: Record<string, unknown> | undefined;
  thinkingLevel?: ThinkingLevel | undefined;
  fetchImpl?: typeof fetch | undefined;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CALLS = 500;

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

function mapFinishReason(reason: unknown): ModelResponse["finishReason"] {
  if (reason === "stop" || reason === "length" || reason === "tool_calls") {
    return reason;
  }
  return "unknown";
}

function formatFilePartAsOpenAIBlock(
  part: Extract<ContentPart, { type: "file" }>
): Record<string, unknown> {
  if (part.source.type === "text") {
    return {
      type: "text",
      text: `[附件文件: ${part.filename} (${part.mimeType})]\n${part.source.text}`
    };
  }
  if (part.source.type === "base64") {
    if (isTextLikeMimeType(part.mimeType)) {
      const decoded = Buffer.from(part.source.data, "base64").toString("utf-8");
      return {
        type: "text",
        text: `[附件文件: ${part.filename} (${part.mimeType})]\n${decoded}`
      };
    }
    if (part.mimeType === "application/pdf") {
      return {
        type: "file",
        file: {
          filename: part.filename,
          file_data: `data:${part.mimeType};base64,${part.source.data}`
        }
      };
    }
    return {
      type: "text",
      text: `[二进制附件: ${part.filename} (${part.mimeType}, ${part.sizeBytes ?? 0} bytes)]`
    };
  }
  return {
    type: "text",
    text: `[工作区文件附件: ${part.filename} (${part.source.path})]`
  };
}

function serializePartsForOpenAI(
  fallbackText: string,
  parts: readonly ContentPart[]
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  const hasExplicitText = parts.some((p) => p.type === "text");
  if (!hasExplicitText && fallbackText.trim() !== "") {
    blocks.push({ type: "text", text: fallbackText });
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
        image_url: {
          url,
          ...(part.detail ? { detail: part.detail } : {})
        }
      });
    } else if (part.type === "file") {
      blocks.push(formatFilePartAsOpenAIBlock(part));
    }
  }
  return blocks;
}

export function serializeOpenAIMessages(
  messages: readonly ChatMessage[]
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (msg.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId ?? "",
        content: msg.content
      });
      // OpenAI chat/completions 规范中 tool 消息仅允许字符串 content；
      // 若工具返回了图像或文件多模态块，紧随其后注入一条瞬态 user 消息供视觉模型自检
      if (msg.parts && msg.parts.length > 0) {
        const mediaBlocks = serializePartsForOpenAI(
          `[工具调用 ${msg.toolCallId ?? ""} 返回的附件]`,
          msg.parts
        );
        if (mediaBlocks.length > 0) {
          out.push({ role: "user", content: mediaBlocks });
        }
      }
      continue;
    }

    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: msg.content || null,
        ...(msg.reasoningContent ? { reasoning_content: msg.reasoningContent } : {}),
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.rawArguments
          }
        }))
      });
      continue;
    }

    if (msg.role === "user" && msg.parts && msg.parts.length > 0) {
      out.push({
        role: "user",
        content: serializePartsForOpenAI(msg.content, msg.parts)
      });
      continue;
    }

    out.push({
      role: msg.role,
      content: msg.content
    });
  }
  return out;
}

function parseToolCalls(raw: unknown): ToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const calls: ToolCall[] = [];
  for (const item of raw) {
    if (!isRecord(item) || !isRecord(item["function"])) {
      throw new Error("模型响应中的 tool_calls 项格式异常");
    }
    const id = item["id"];
    const name = item["function"]["name"];
    const args = item["function"]["arguments"];
    if (typeof id !== "string" || typeof name !== "string" || typeof args !== "string") {
      throw new Error("模型响应中的 tool_calls 缺少 id / name / arguments");
    }
    calls.push({ id, name, rawArguments: args });
  }
  return calls;
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly name: string;
  readonly thinkingLevel?: ThinkingLevel | undefined;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  private readonly providerLabel: string;
  private readonly apiKey: string;
  private readonly apiKeyEnvName: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly defaultMaxTokens: number;
  private readonly maxCalls: number;
  private readonly extraHeaders: Record<string, string> | undefined;
  private readonly extraBody: Record<string, unknown> | undefined;
  private readonly fetchImpl: typeof fetch;
  private callCount = 0;

  constructor(options: OpenAICompatibleOptions) {
    const trimmedKey = options.apiKey.trim();
    this.apiKeyEnvName = options.apiKeyEnvName ?? "API_KEY";
    if (trimmedKey === "") {
      throw new Error(`缺少 ${this.apiKeyEnvName}，无法初始化 ${options.providerLabel}`);
    }

    const specs = resolveModelContextSpecs(options.model, {
      contextWindow: options.contextWindow,
      maxOutputTokens: options.maxOutputTokens,
      defaultMaxTokens: options.defaultMaxTokens
    });

    this.providerLabel = options.providerLabel;
    this.apiKey = trimmedKey;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.model = options.model;
    this.name = `${options.providerLabel}:${this.model}`;
    this.contextWindow = specs.contextWindow;
    this.maxOutputTokens = specs.maxOutputTokens;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxTokens = options.defaultMaxTokens ?? specs.defaultMaxTokens;
    this.maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS;
    this.extraHeaders = options.extraHeaders;
    this.extraBody = options.extraBody;
    this.thinkingLevel = options.thinkingLevel;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get callsUsed(): number {
    return this.callCount;
  }

  private async sendRequest(
    request: ModelRequest,
    stream: boolean
  ): Promise<SendJsonPostResult> {
    if (request.signal?.aborted) {
      throw new Error("请求在发送前已取消");
    }
    if (this.maxCalls > 0 && this.callCount >= this.maxCalls) {
      throw new Error(`已达到单次会话最大调用次数限制 (${this.maxCalls} 次)`);
    }

    this.callCount += 1;

    const maxTokens = request.maxTokens ?? this.defaultMaxTokens;
    const url = `${this.baseUrl}/chat/completions`;

    const payload: Record<string, unknown> = {
      ...(this.extraBody ?? {}),
      model: this.model,
      messages: serializeOpenAIMessages(request.messages),
      max_tokens: maxTokens,
      stream
    };

    if (request.tools && request.tools.length > 0) {
      payload["tools"] = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters
        }
      }));
    }

    return sendJsonPost({
      url,
      headers: {
        ...(this.extraHeaders ?? {}),
        Authorization: `Bearer ${this.apiKey}`
      },
      payload,
      timeoutMs: this.timeoutMs,
      signal: request.signal,
      providerLabel: this.providerLabel,
      apiKeyEnvName: this.apiKeyEnvName,
      fetchImpl: this.fetchImpl
    });
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const { response, clearTimeout: clearReqTimeout } = await this.sendRequest(request, false);

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error(`${this.providerLabel} 响应不是合法的 JSON`);
    } finally {
      clearReqTimeout();
    }

    if (!isRecord(parsed) || !Array.isArray(parsed["choices"]) || parsed["choices"].length === 0) {
      throw new Error(`${this.providerLabel} 响应缺少 choices 字段`);
    }

    const firstChoice: unknown = parsed["choices"][0];
    if (!isRecord(firstChoice) || !isRecord(firstChoice["message"])) {
      throw new Error(`${this.providerLabel} 响应格式异常: 缺少 message`);
    }

    const rawContent = firstChoice["message"]["content"];
    const rawReasoning = firstChoice["message"]["reasoning_content"];
    const toolCalls = parseToolCalls(firstChoice["message"]["tool_calls"]);
    const content = typeof rawContent === "string" ? rawContent : "";
    const reasoningContent =
      typeof rawReasoning === "string" && rawReasoning.length > 0 ? rawReasoning : undefined;

    if (
      typeof rawContent !== "string" &&
      reasoningContent === undefined &&
      (!toolCalls || toolCalls.length === 0)
    ) {
      throw new Error(`${this.providerLabel} 响应格式异常: content 不是字符串`);
    }

    const usage = parseUsage(parsed["usage"]);
    const result: ModelResponse = {
      content,
      finishReason: mapFinishReason(firstChoice["finish_reason"])
    };
    if (reasoningContent !== undefined) {
      result.reasoningContent = reasoningContent;
    }
    if (toolCalls !== undefined) {
      result.toolCalls = toolCalls;
    }
    if (usage !== undefined) {
      result.usage = usage;
    }

    return result;
  }

  async *completeStream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const { response, timeoutSignal, touchTimeout, clearTimeout: clearReqTimeout } =
      await this.sendRequest(request, true);
    if (!response.body) {
      clearReqTimeout();
      throw new Error(`${this.providerLabel} 流式响应缺少 body`);
    }

    let content = "";
    let reasoningContent = "";
    let finishReason: ModelResponse["finishReason"] = "unknown";
    let usage: ModelUsage | undefined;
    const toolCallMap = new Map<number, { id: string; name: string; rawArguments: string }>();
    let lastReasoningProgressAt = 0;
    let lastReasoningProgressChars = 0;
    let lastToolProgressAt = 0;
    let lastToolProgressChars = 0;

    const processLine = function* (rawLine: string): Generator<ModelStreamEvent | "DONE"> {
      const line = rawLine.trim();
      if (line === "" || line.startsWith(":")) {
        return;
      }
      if (!line.startsWith("data:")) {
        return;
      }
      const dataStr = line.slice(5).trim();
      if (dataStr === "[DONE]") {
        yield "DONE";
        return;
      }

      let chunk: unknown;
      try {
        chunk = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (!isRecord(chunk)) {
        return;
      }

      const chunkUsage = parseUsage(chunk["usage"]);
      if (chunkUsage) {
        usage = chunkUsage;
      }

      const choices = chunk["choices"];
      if (!Array.isArray(choices) || choices.length === 0) {
        return;
      }
      const firstChoice = choices[0];
      if (!isRecord(firstChoice)) {
        return;
      }
      if (firstChoice["finish_reason"] !== undefined && firstChoice["finish_reason"] !== null) {
        finishReason = mapFinishReason(firstChoice["finish_reason"]);
      }

      const delta = firstChoice["delta"];
      if (!isRecord(delta)) {
        return;
      }

      const deltaReasoning = delta["reasoning_content"];
      if (typeof deltaReasoning === "string" && deltaReasoning.length > 0) {
        reasoningContent += deltaReasoning;
        const now = Date.now();
        if (
          now - lastReasoningProgressAt >= 2_000 ||
          reasoningContent.length - lastReasoningProgressChars >= 1_500
        ) {
          lastReasoningProgressAt = now;
          lastReasoningProgressChars = reasoningContent.length;
          yield { type: "progress", phase: "reasoning", chars: reasoningContent.length };
        }
      }

      const deltaContent = delta["content"];
      if (typeof deltaContent === "string" && deltaContent.length > 0) {
        content += deltaContent;
        yield { type: "text_delta", delta: deltaContent };
      }

      const deltaTools = delta["tool_calls"];
      if (Array.isArray(deltaTools)) {
        let totalToolChars = 0;
        for (const item of deltaTools) {
          if (!isRecord(item) || typeof item["index"] !== "number") {
            continue;
          }
          const idx = item["index"];
          const entry = toolCallMap.get(idx) ?? { id: "", name: "", rawArguments: "" };
          if (typeof item["id"] === "string") {
            entry.id = item["id"];
          }
          const fn = item["function"];
          if (isRecord(fn)) {
            if (typeof fn["name"] === "string") {
              entry.name += fn["name"];
            }
            if (typeof fn["arguments"] === "string") {
              entry.rawArguments += fn["arguments"];
            }
          }
          toolCallMap.set(idx, entry);
        }
        for (const tc of toolCallMap.values()) {
          totalToolChars += tc.rawArguments.length;
        }
        const now = Date.now();
        if (
          totalToolChars > 0 &&
          (now - lastToolProgressAt >= 2_000 || totalToolChars - lastToolProgressChars >= 1_500)
        ) {
          lastToolProgressAt = now;
          lastToolProgressChars = totalToolChars;
          yield { type: "progress", phase: "tool_call", chars: totalToolChars };
        }
      }
    };

    try {
      for await (const line of readSseLines(response.body, {
        timeoutSignal,
        signal: request.signal,
        providerLabel: this.providerLabel,
        timeoutMs: this.timeoutMs,
        touchTimeout,
        clearTimeout: clearReqTimeout
      })) {
        let reachedDone = false;
        for (const ev of processLine(line)) {
          if (ev === "DONE") {
            reachedDone = true;
            break;
          }
          yield ev;
        }
        if (reachedDone) {
          break;
        }
      }
    } catch (streamErr: unknown) {
      if (toolCallMap.size > 0 && streamErr instanceof Error) {
        const partialCalls: ToolCall[] = [...toolCallMap.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, tc]) => ({
            id: tc.id,
            name: tc.name,
            rawArguments: tc.rawArguments
          }));
        (streamErr as Error & { partialToolCalls?: readonly ToolCall[] }).partialToolCalls =
          partialCalls;
      }
      throw streamErr;
    }

    const toolCalls =
      toolCallMap.size > 0
        ? [...toolCallMap.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, tc]) => ({
              id: tc.id,
              name: tc.name,
              rawArguments: tc.rawArguments
            }))
        : undefined;

    const finalResponse: ModelResponse = {
      content,
      finishReason
    };
    if (reasoningContent.length > 0) {
      finalResponse.reasoningContent = reasoningContent;
    }
    if (toolCalls !== undefined) {
      finalResponse.toolCalls = toolCalls;
    }
    if (usage !== undefined) {
      finalResponse.usage = usage;
    }

    yield { type: "done", response: finalResponse };
  }
}
