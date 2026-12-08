/**
 * LinEDA - Anthropic Messages API 协议模型适配器
 *
 * 适用于 Anthropic 官方 `/v1/messages` 协议及兼容网关。
 * 负责 system 顶层提取、tool_use / tool_result 协议转换、
 * x-api-key / anthropic-version 鉴权头、超时/取消与 SSE 流式解析。
 */

import type {
  ChatMessage,
  ContentPart,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelToolSpec,
  ModelUsage
} from "../contracts/model.ts";
import type { ToolCall } from "../contracts/tool.ts";
import { isTextLikeMimeType } from "../context/attachments.ts";
import { isRecord, readSseLines, sendJsonPost, type SendJsonPostResult } from "./http-transport.ts";
import { resolveModelContextSpecs } from "./model-specs.ts";

export interface AnthropicProviderOptions {
  providerLabel?: string | undefined;
  apiKey: string;
  baseUrl?: string | undefined;
  model: string;
  apiKeyEnvName?: string | undefined;
  anthropicVersion?: string | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  maxCalls?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

const DEFAULT_PROVIDER_LABEL = "Anthropic";
const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_API_KEY_ENV = "ANTHROPIC_API_KEY";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CALLS = 500;

interface AnthropicContentBlock {
  type: string;
  [key: string]: unknown;
}

interface AnthropicWireMessage {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

function safeParseToolInput(rawArguments: string): Record<string, unknown> {
  if (rawArguments.trim() === "") {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (isRecord(parsed) && !Array.isArray(parsed)) {
      return parsed;
    }
    return { value: parsed };
  } catch {
    return { raw: rawArguments };
  }
}

function appendUserBlock(
  out: AnthropicWireMessage[],
  block: AnthropicContentBlock
): void {
  const prev = out[out.length - 1];
  if (prev && prev.role === "user") {
    if (typeof prev.content === "string") {
      prev.content =
        prev.content.length > 0 ? [{ type: "text", text: prev.content }, block] : [block];
    } else {
      prev.content.push(block);
    }
    return;
  }
  out.push({ role: "user", content: [block] });
}

function serializePartsForAnthropic(
  fallbackText: string,
  parts: readonly ContentPart[]
): AnthropicContentBlock[] {
  const blocks: AnthropicContentBlock[] = [];
  const hasExplicitText = parts.some((p) => p.type === "text");
  if (!hasExplicitText && fallbackText.trim() !== "") {
    blocks.push({ type: "text", text: fallbackText });
  }
  for (const part of parts) {
    if (part.type === "text") {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      if (part.source.type === "base64") {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: part.source.mediaType,
            data: part.source.data
          }
        });
      } else {
        blocks.push({
          type: "image",
          source: {
            type: "url",
            url: part.source.url
          }
        });
      }
    } else if (part.type === "file") {
      if (part.source.type === "text") {
        blocks.push({
          type: "text",
          text: `[附件文件: ${part.filename} (${part.mimeType})]\n${part.source.text}`
        });
      } else if (part.source.type === "base64") {
        if (part.mimeType === "application/pdf") {
          blocks.push({
            type: "document",
            title: part.filename,
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: part.source.data
            }
          });
        } else if (isTextLikeMimeType(part.mimeType)) {
          const decoded = Buffer.from(part.source.data, "base64").toString("utf-8");
          blocks.push({
            type: "text",
            text: `[附件文件: ${part.filename} (${part.mimeType})]\n${decoded}`
          });
        } else {
          blocks.push({
            type: "text",
            text: `[二进制附件: ${part.filename} (${part.mimeType}, ${part.sizeBytes ?? 0} bytes)]`
          });
        }
      } else {
        blocks.push({
          type: "text",
          text: `[工作区文件附件: ${part.filename} (${part.source.path})]`
        });
      }
    }
  }
  return blocks;
}

export function serializeAnthropicRequestBody(messages: readonly ChatMessage[]): {
  system?: string;
  messages: AnthropicWireMessage[];
} {
  const systemParts: string[] = [];
  const wireMessages: AnthropicWireMessage[] = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content.trim() !== "") {
        systemParts.push(msg.content);
      }
      continue;
    }

    if (msg.role === "tool") {
      const toolContent =
        msg.parts && msg.parts.length > 0
          ? serializePartsForAnthropic(msg.content, msg.parts)
          : msg.content;
      appendUserBlock(wireMessages, {
        type: "tool_result",
        tool_use_id: msg.toolCallId ?? "",
        content: toolContent
      });
      continue;
    }

    if (msg.role === "user") {
      if (msg.parts && msg.parts.length > 0) {
        const blocks = serializePartsForAnthropic(msg.content, msg.parts);
        for (const block of blocks) {
          appendUserBlock(wireMessages, block);
        }
        continue;
      }
      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === "user") {
        appendUserBlock(wireMessages, { type: "text", text: msg.content });
      } else {
        wireMessages.push({ role: "user", content: msg.content });
      }
      continue;
    }

    if (msg.role === "assistant") {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const blocks: AnthropicContentBlock[] = [];
        if (msg.content.trim() !== "") {
          blocks.push({ type: "text", text: msg.content });
        }
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: safeParseToolInput(tc.rawArguments)
          });
        }
        wireMessages.push({ role: "assistant", content: blocks });
      } else {
        wireMessages.push({ role: "assistant", content: msg.content });
      }
    }
  }

  return systemParts.length > 0
    ? { system: systemParts.join("\n\n"), messages: wireMessages }
    : { messages: wireMessages };
}

function serializeAnthropicTools(tools: readonly ModelToolSpec[]): Record<string, unknown>[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters
  }));
}

function mapStopReason(reason: unknown): ModelResponse["finishReason"] {
  if (reason === "end_turn" || reason === "stop_sequence") {
    return "stop";
  }
  if (reason === "max_tokens") {
    return "length";
  }
  if (reason === "tool_use") {
    return "tool_calls";
  }
  return "unknown";
}

function parseAnthropicUsage(raw: unknown): ModelUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const inputTokens = raw["input_tokens"];
  const outputTokens = raw["output_tokens"];
  if (typeof inputTokens === "number" && typeof outputTokens === "number") {
    return {
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      totalTokens: inputTokens + outputTokens
    };
  }
  return undefined;
}

function buildMessagesEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  return clean.endsWith("/v1") ? `${clean}/messages` : `${clean}/v1/messages`;
}

export class AnthropicMessagesProvider implements ModelProvider {
  readonly name: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  private readonly providerLabel: string;
  private readonly apiKey: string;
  private readonly apiKeyEnvName: string;
  private readonly endpointUrl: string;
  private readonly anthropicVersion: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly defaultMaxTokens: number;
  private readonly maxCalls: number;
  private readonly fetchImpl: typeof fetch;
  private callCount = 0;

  constructor(options: AnthropicProviderOptions) {
    this.providerLabel = options.providerLabel ?? DEFAULT_PROVIDER_LABEL;
    this.apiKeyEnvName = options.apiKeyEnvName ?? DEFAULT_API_KEY_ENV;
    const trimmedKey = options.apiKey.trim();
    if (trimmedKey === "") {
      throw new Error(`缺少 ${this.apiKeyEnvName}，无法初始化 ${this.providerLabel}`);
    }

    const specs = resolveModelContextSpecs(options.model, {
      contextWindow: options.contextWindow,
      maxOutputTokens: options.maxOutputTokens,
      defaultMaxTokens: options.defaultMaxTokens
    });

    this.apiKey = trimmedKey;
    this.endpointUrl = buildMessagesEndpoint(options.baseUrl ?? DEFAULT_BASE_URL);
    this.anthropicVersion = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.model = options.model;
    this.name = `${this.providerLabel}:${this.model}`;
    this.contextWindow = specs.contextWindow;
    this.maxOutputTokens = specs.maxOutputTokens;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxTokens = options.defaultMaxTokens ?? specs.defaultMaxTokens;
    this.maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS;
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

    const { system, messages } = serializeAnthropicRequestBody(request.messages);
    const payload: Record<string, unknown> = {
      model: this.model,
      max_tokens: request.maxTokens ?? this.defaultMaxTokens,
      messages,
      stream
    };
    if (system !== undefined) {
      payload["system"] = system;
    }
    if (request.tools && request.tools.length > 0) {
      payload["tools"] = serializeAnthropicTools(request.tools);
    }

    return sendJsonPost({
      url: this.endpointUrl,
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": this.anthropicVersion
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

    if (!isRecord(parsed) || !Array.isArray(parsed["content"])) {
      throw new Error(`${this.providerLabel} 响应缺少 content 数组`);
    }

    let content = "";
    const toolCalls: ToolCall[] = [];

    for (const block of parsed["content"]) {
      if (!isRecord(block)) {
        continue;
      }
      if (block["type"] === "text" && typeof block["text"] === "string") {
        content += block["text"];
      } else if (block["type"] === "tool_use") {
        const id = block["id"];
        const name = block["name"];
        const input = block["input"];
        if (typeof id !== "string" || typeof name !== "string") {
          throw new Error(`${this.providerLabel} 响应中的 tool_use 缺少 id 或 name`);
        }
        toolCalls.push({
          id,
          name,
          rawArguments: JSON.stringify(input ?? {})
        });
      }
    }

    const usage = parseAnthropicUsage(parsed["usage"]);
    const result: ModelResponse = {
      content,
      finishReason: mapStopReason(parsed["stop_reason"])
    };
    if (toolCalls.length > 0) {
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
    let finishReason: ModelResponse["finishReason"] = "unknown";
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let currentEventType = "";
    const toolCallMap = new Map<number, { id: string; name: string; rawArguments: string }>();

    try {
      for await (const rawLine of readSseLines(response.body, {
        timeoutSignal,
        signal: request.signal,
        providerLabel: this.providerLabel,
        timeoutMs: this.timeoutMs,
        touchTimeout,
        clearTimeout: clearReqTimeout
      })) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith(":")) {
        if (line === "") {
          currentEventType = "";
        }
        continue;
      }
      if (line.startsWith("event:")) {
        currentEventType = line.slice(6).trim();
        continue;
      }
      if (!line.startsWith("data:")) {
        continue;
      }

      const dataStr = line.slice(5).trim();
      let chunk: unknown;
      try {
        chunk = JSON.parse(dataStr);
      } catch {
        continue;
      }
      if (!isRecord(chunk)) {
        continue;
      }

      const eventType =
        typeof chunk["type"] === "string" ? chunk["type"] : currentEventType;

      if (eventType === "error") {
        const errObj = chunk["error"];
        const errMsg =
          isRecord(errObj) && typeof errObj["message"] === "string"
            ? errObj["message"]
            : "未知流式错误";
        throw new Error(`${this.providerLabel} 流式响应错误: ${errMsg}`);
      }

      if (eventType === "message_start") {
        const msg = chunk["message"];
        if (isRecord(msg) && isRecord(msg["usage"])) {
          if (typeof msg["usage"]["input_tokens"] === "number") {
            inputTokens = msg["usage"]["input_tokens"];
          }
          if (typeof msg["usage"]["output_tokens"] === "number") {
            outputTokens = msg["usage"]["output_tokens"];
          }
        }
        continue;
      }

      if (eventType === "content_block_start") {
        const idx = chunk["index"];
        const block = chunk["content_block"];
        if (typeof idx === "number" && isRecord(block) && block["type"] === "tool_use") {
          const id = typeof block["id"] === "string" ? block["id"] : "";
          const name = typeof block["name"] === "string" ? block["name"] : "";
          toolCallMap.set(idx, { id, name, rawArguments: "" });
        }
        continue;
      }

      if (eventType === "content_block_delta") {
        const idx = chunk["index"];
        const delta = chunk["delta"];
        if (!isRecord(delta)) {
          continue;
        }
        if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
          const textDelta = delta["text"];
          if (textDelta.length > 0) {
            content += textDelta;
            yield { type: "text_delta", delta: textDelta };
          }
        } else if (
          delta["type"] === "input_json_delta" &&
          typeof delta["partial_json"] === "string" &&
          typeof idx === "number"
        ) {
          const entry = toolCallMap.get(idx);
          if (entry) {
            entry.rawArguments += delta["partial_json"];
          }
        }
        continue;
      }

      if (eventType === "message_delta") {
        const delta = chunk["delta"];
        if (isRecord(delta) && delta["stop_reason"] !== undefined) {
          finishReason = mapStopReason(delta["stop_reason"]);
        }
        if (isRecord(chunk["usage"]) && typeof chunk["usage"]["output_tokens"] === "number") {
          outputTokens = chunk["usage"]["output_tokens"];
        }
        continue;
      }

      if (eventType === "message_stop") {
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
              rawArguments: tc.rawArguments.trim() === "" ? "{}" : tc.rawArguments
            }))
        : undefined;

    const finalResponse: ModelResponse = {
      content,
      finishReason
    };
    if (toolCalls !== undefined) {
      finalResponse.toolCalls = toolCalls;
    }
    if (inputTokens !== undefined && outputTokens !== undefined) {
      finalResponse.usage = {
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        totalTokens: inputTokens + outputTokens
      };
    }

    yield { type: "done", response: finalResponse };
  }
}
