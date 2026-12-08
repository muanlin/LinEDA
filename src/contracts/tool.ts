/**
 * LinEDA - 工具契约定义 (ToolDefinition / ToolCall / ToolResult)
 */

import type { ContentPart } from "./model.ts";

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  rawArguments: string;
}

export type ToolArtifactKind = "image" | "svg" | "json" | "table" | "file" | "markdown";

/**
 * 工具产生的结构化富产物（如 SVG 图纸、PNG 截图、BOM 表格、JSON 报告或导出文件）。
 * 富产物不受 `ToolExecutor.maxOutputChars` 文本截断破坏，并通过事件总线推送给 UI 与下游插件。
 */
export interface ToolArtifact {
  readonly id: string;
  readonly kind: ToolArtifactKind;
  readonly title: string;
  readonly mimeType: string;
  /** 内联文本/SVG/JSON/Base64 内容（受单产物安全上限约束） */
  readonly content?: string | undefined;
  /** 可选工作区相对文件路径 */
  readonly path?: string | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * 工具富输出对象：允许工具同时返回给模型的文本摘要、面向前端的富产物以及用于视觉自检的多模态块。
 */
export interface ToolRichOutput {
  readonly output: string;
  readonly artifacts?: readonly ToolArtifact[] | undefined;
  readonly contentParts?: readonly ContentPart[] | undefined;
}

export interface ToolResult {
  callId: string;
  toolName: string;
  ok: boolean;
  output: string;
  artifacts?: readonly ToolArtifact[] | undefined;
  contentParts?: readonly ContentPart[] | undefined;
}

export interface ToolMetadata {
  /** 是否纯只读无副作用（供策略与只读子代理参考，无需在多处硬编码工具名白名单） */
  readonly readOnly?: boolean | undefined;
  /** 工具归类，用于 UI 分组与帮助面板展示 */
  readonly category?: "core" | "tool" | "mcp" | "plugin" | undefined;
  /** 是否在交互界面默认工具列表中隐藏 */
  readonly hidden?: boolean | undefined;
  /** 用于 UI 紧凑面板显示的简短中文/英文摘要 */
  readonly shortDescription?: string | undefined;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonSchemaObject;
  /** 交互式工具（如 question）需要无限等待用户决策，不应用默认执行超时。 */
  readonly interactive?: boolean | undefined;
  /** 可选声明式能力元数据，用于解耦策略判断与 UI 展示。 */
  readonly metadata?: ToolMetadata | undefined;
  /** 标准纯文本执行入口（向后兼容全部既有工具与直接调用方） */
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  /** 可选富产物执行入口：同时返回文本输出、结构化 artifacts 与视觉 contentParts */
  executeRich?(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolRichOutput>;
}

/**
 * 声明富产物工具的便捷辅助函数：自动桥接 `execute()`（纯文本兼容）与 `executeRich()`（富产物 + 多模态）。
 */
export function defineRichTool(
  spec: Omit<ToolDefinition, "execute" | "executeRich"> & {
    execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolRichOutput>;
  }
): ToolDefinition {
  return {
    ...spec,
    async execute(args, signal) {
      const res = await spec.execute(args, signal);
      return res.output;
    },
    executeRich: spec.execute
  };
}
