/**
 * LinEDA - P15-1 隔离上下文子代理推理循环执行器
 *
 * 独立于主 SessionService 运行：不修改主会话历史，支持只读收窄、
 * 局部与共享预算双重约束、父子取消传播与工具调用成对闭合。
 */

import type { ChatMessage, ModelProvider, ModelResponse, ModelUsage } from "../contracts/model.ts";
import type {
  ContextBuilder,
  SubagentSpawnRequest,
  SubagentStatus,
  ToolExecutor,
  ToolRegistry
} from "../contracts/services.ts";
import type { ToolDefinition, ToolResult } from "../contracts/tool.ts";
import type { JsonlSessionStore } from "../storage/jsonl-store.ts";
import type { SharedBudgetTracker } from "./budget.ts";

const NESTED_SPAWN_TOOLS = new Set([
  "spawn_subagent",
  "run_subagents_parallel",
  "cancel_subagent"
]);

export interface IsolatedSubagentRunOptions {
  model: ModelProvider;
  registry: ToolRegistry;
  executor: ToolExecutor;
  contextBuilder: ContextBuilder;
  initialMessages: ChatMessage[];
  request: SubagentSpawnRequest;
  effectiveBudget: { maxSteps: number; maxToolCalls: number };
  sharedBudget: SharedBudgetTracker;
  restrictToReadOnlyTools?: ReadonlySet<string> | undefined;
  signal: AbortSignal;
  persistStore?: JsonlSessionStore | undefined;
  onProgress?:
    | ((
        message: string,
        metrics?: { steps?: number | undefined; toolCallsExecuted?: number | undefined }
      ) => void)
    | undefined;
}

export interface IsolatedSubagentRunResult {
  status: Exclude<SubagentStatus, "queued" | "running">;
  reply: string;
  steps: number;
  toolCallsExecuted: number;
  usage?: ModelUsage | undefined;
  error?: string | undefined;
}

function filterAllowedTools(
  registry: ToolRegistry,
  request: SubagentSpawnRequest,
  restrictToReadOnlyTools?: ReadonlySet<string>
): ToolDefinition[] {
  const allowSet = request.allowedTools ? new Set(request.allowedTools) : undefined;
  const denySet = request.deniedTools ? new Set(request.deniedTools) : undefined;

  return registry.list().filter((tool) => {
    if (tool.interactive) {
      return false;
    }
    if (request.allowNestedSpawn !== true && NESTED_SPAWN_TOOLS.has(tool.name)) {
      return false;
    }
    if (allowSet && !allowSet.has(tool.name)) {
      return false;
    }
    if (denySet && denySet.has(tool.name)) {
      return false;
    }
    if (restrictToReadOnlyTools && !restrictToReadOnlyTools.has(tool.name)) {
      return false;
    }
    return true;
  });
}

async function runModelOnce(
  model: ModelProvider,
  messages: ChatMessage[],
  tools: ToolDefinition[],
  signal: AbortSignal
): Promise<ModelResponse> {
  const req = {
    messages,
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters
    })),
    signal
  };

  if (typeof model.complete === "function") {
    return await model.complete(req);
  }
  if (typeof model.completeStream === "function") {
    let finalResponse: ModelResponse | undefined;
    for await (const ev of model.completeStream(req)) {
      if (ev.type === "done") {
        finalResponse = ev.response;
      }
    }
    if (!finalResponse) {
      throw new Error("子代理模型流式响应未返回完成事件");
    }
    return finalResponse;
  }
  throw new Error("当前模型提供者未实现 complete 或 completeStream");
}

export async function runIsolatedSubagentTurn(
  options: IsolatedSubagentRunOptions
): Promise<IsolatedSubagentRunResult> {
  const messages: ChatMessage[] = [...options.initialMessages];
  if (options.persistStore) {
    for (const msg of messages) {
      await options.persistStore.appendMessage(msg);
    }
  }

  const appendMessage = async (msg: ChatMessage): Promise<void> => {
    messages.push(msg);
    if (options.persistStore) {
      await options.persistStore.appendMessage(msg);
    }
  };

  let steps = 0;
  let toolCallsExecuted = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let hasUsage = false;

  const buildUsage = (): ModelUsage | undefined =>
    hasUsage
      ? {
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          totalTokens: totalPromptTokens + totalCompletionTokens
        }
      : undefined;

  const allowedTools = filterAllowedTools(
    options.registry,
    options.request,
    options.restrictToReadOnlyTools
  );
  const allowedToolNames = new Set(allowedTools.map((t) => t.name));

  try {
    while (steps < options.effectiveBudget.maxSteps) {
      if (options.signal.aborted) {
        return { status: "cancelled", reply: "", steps, toolCallsExecuted, usage: buildUsage() };
      }
      if (!options.sharedBudget.tryConsumeStep()) {
        return {
          status: "budget_exhausted",
          reply: "已达到父子共享推理步数上限，子代理停止执行。",
          steps,
          toolCallsExecuted,
          usage: buildUsage()
        };
      }

      steps += 1;
      options.onProgress?.(`step ${steps}/${options.effectiveBudget.maxSteps}`, {
        steps,
        toolCallsExecuted
      });
      const modelMessages = options.contextBuilder.buildMessages(messages);
      const response = await runModelOnce(options.model, modelMessages, allowedTools, options.signal);

      if (response.usage) {
        hasUsage = true;
        totalPromptTokens += response.usage.promptTokens;
        totalCompletionTokens += response.usage.completionTokens;
      }

      await appendMessage({
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls
      });

      if (!response.toolCalls || response.toolCalls.length === 0) {
        return {
          status: "completed",
          reply: response.content,
          steps,
          toolCallsExecuted,
          usage: buildUsage()
        };
      }

      const toolCalls = response.toolCalls;
      const appendCancelledTail = async (startIndex: number): Promise<void> => {
        for (let i = startIndex; i < toolCalls.length; i += 1) {
          const pending = toolCalls[i]!;
          await appendMessage({
            role: "tool",
            toolCallId: pending.id,
            content: "错误: 子代理执行已取消"
          });
        }
      };

      let hitBudget = false;
      for (let callIndex = 0; callIndex < toolCalls.length; callIndex += 1) {
        const call = toolCalls[callIndex]!;
        if (options.signal.aborted) {
          await appendCancelledTail(callIndex);
          return { status: "cancelled", reply: "", steps, toolCallsExecuted, usage: buildUsage() };
        }

        if (
          toolCallsExecuted >= options.effectiveBudget.maxToolCalls ||
          !options.sharedBudget.tryConsumeToolCall()
        ) {
          hitBudget = true;
          await appendMessage({
            role: "tool",
            toolCallId: call.id,
            content: "错误: 已超出子代理工具调用预算上限"
          });
          continue;
        }

        if (!allowedToolNames.has(call.name)) {
          await appendMessage({
            role: "tool",
            toolCallId: call.id,
            content: `策略拒绝: 子代理无权调用工具 '${call.name}'`
          });
          continue;
        }

        toolCallsExecuted += 1;
        options.onProgress?.(`tool ${call.name}`, { steps, toolCallsExecuted });
        let result: ToolResult;
        try {
          result = await options.executor.execute(call, options.signal);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          result = {
            callId: call.id,
            toolName: call.name,
            ok: false,
            output: `错误: 工具执行异常: ${message}`
          };
        }

        await appendMessage({
          role: "tool",
          toolCallId: result.callId,
          content: result.output
        });
      }

      if (hitBudget) {
        return {
          status: "budget_exhausted",
          reply: "已达到子代理工具调用预算上限，停止继续执行。",
          steps,
          toolCallsExecuted,
          usage: buildUsage()
        };
      }
    }

    return {
      status: "budget_exhausted",
      reply: `已达到子代理单轮最大步数上限 (${options.effectiveBudget.maxSteps})，停止继续执行。`,
      steps,
      toolCallsExecuted,
      usage: buildUsage()
    };
  } catch (err: unknown) {
    if (options.signal.aborted) {
      return { status: "cancelled", reply: "", steps, toolCallsExecuted, usage: buildUsage() };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: "failed",
      reply: "",
      steps,
      toolCallsExecuted,
      usage: buildUsage(),
      error: msg
    };
  } finally {
    if (options.persistStore) {
      await options.persistStore.flush().catch(() => {});
    }
  }
}
