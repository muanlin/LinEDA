/**
 * LinEDA - Mock 模型提供者
 *
 * 支持纯文本字符串或完整 ModelResponse（包含 toolCalls），用于离线测试 Agent 循环。
 */

import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent
} from "../contracts/model.ts";

export type MockReply = string | ModelResponse;

export class MockModelProvider implements ModelProvider {
  readonly name = "mock";
  private readonly replies: MockReply[];
  private cursor = 0;
  readonly recordedRequests: ModelRequest[] = [];

  constructor(replies: MockReply[]) {
    if (replies.length === 0) {
      throw new Error("MockModelProvider 至少需要一条预设响应");
    }
    this.replies = [...replies];
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    if (request.signal?.aborted) {
      throw new Error("请求已取消 (aborted)");
    }

    this.recordedRequests.push({
      ...request,
      messages: request.messages.map((m) => ({ ...m }))
    });

    const reply = this.replies[this.cursor];
    if (reply === undefined) {
      throw new Error(`Mock 预设响应已耗尽 (已调用 ${this.cursor} 次)`);
    }
    this.cursor += 1;

    if (typeof reply === "string") {
      return {
        content: reply,
        finishReason: "stop",
        usage: {
          promptTokens: request.messages.reduce((sum, m) => sum + m.content.length, 0),
          completionTokens: reply.length,
          totalTokens: request.messages.reduce((sum, m) => sum + m.content.length, 0) + reply.length
        }
      };
    }

    return reply;
  }

  async *completeStream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.complete(request);
    if (response.content.length > 0) {
      const chunkSize = 4;
      for (let i = 0; i < response.content.length; i += chunkSize) {
        if (request.signal?.aborted) {
          throw new Error("请求已取消 (aborted)");
        }
        yield {
          type: "text_delta",
          delta: response.content.slice(i, i + chunkSize)
        };
      }
    }
    yield { type: "done", response };
  }
}
