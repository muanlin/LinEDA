/**
 * LinEDA - 交互式用户提问工具插件 (tool-question)
 *
 * 参考 OpenCode `question` 工具设计：
 * 模型在执行过程中可通过该工具向用户发起结构化单选/多选或自定义文本提问，
 * 通过事件总线 `ui:question:request` 在底部输入框区域渲染选择面板并等待用户响应。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  ToolRegistryKey,
  type QuestionOptionItem,
  type QuestionPromptItem,
  type QuestionUiEvent
} from "../contracts/services.ts";

const CUSTOM_OPTION_LABELS = new Set([
  "自定义",
  "自定义输入",
  "自定义答案",
  "其他",
  "其它",
  "custom",
  "other",
  "type your own answer"
]);

function parseQuestionItems(args: Record<string, unknown>): QuestionPromptItem[] {
  const rawList = Array.isArray(args["questions"])
    ? args["questions"]
    : typeof args["question"] === "string"
      ? [args]
      : undefined;

  if (!rawList || rawList.length === 0) {
    throw new Error("参数校验失败: questions 必须是非空数组（或提供 question 字符串）");
  }

  const parsed: QuestionPromptItem[] = [];
  for (const item of rawList) {
    if (typeof item !== "object" || item === null) {
      throw new Error("参数校验失败: questions 中的每一项必须是对象");
    }
    const rec = item as Record<string, unknown>;
    const question = rec["question"];
    if (typeof question !== "string" || question.trim() === "") {
      throw new Error("参数校验失败: question 必须是非空字符串");
    }
    const rawOptions = rec["options"];
    const options: QuestionOptionItem[] = [];
    const seenLabels = new Set<string>();
    let sawCustomPlaceholder = false;
    if (rawOptions !== undefined) {
      if (!Array.isArray(rawOptions)) {
        throw new Error("参数校验失败: options 必须是数组");
      }
      for (const opt of rawOptions) {
        let label = "";
        let description: string | undefined;
        if (typeof opt === "string" && opt.trim() !== "") {
          label = opt.trim();
        } else if (typeof opt === "object" && opt !== null) {
          const oRec = opt as Record<string, unknown>;
          if (typeof oRec["label"] === "string" && oRec["label"].trim() !== "") {
            label = oRec["label"].trim();
            description =
              typeof oRec["description"] === "string" && oRec["description"].trim() !== ""
                ? oRec["description"].trim()
                : undefined;
          }
        }
        if (label === "") {
          throw new Error("参数校验失败: options 中的每一项必须包含非空 label");
        }
        const normalized = label.toLowerCase();
        if (CUSTOM_OPTION_LABELS.has(normalized)) {
          sawCustomPlaceholder = true;
          continue;
        }
        if (seenLabels.has(normalized)) {
          continue;
        }
        seenLabels.add(normalized);
        options.push({ label, description });
      }
    }
    const allowCustom =
      options.length === 0 || sawCustomPlaceholder
        ? true
        : typeof rec["allowCustom"] === "boolean"
          ? rec["allowCustom"]
          : true;
    parsed.push({
      question: question.trim(),
      header: typeof rec["header"] === "string" ? rec["header"].trim() : undefined,
      options,
      multiple: typeof rec["multiple"] === "boolean" ? rec["multiple"] : false,
      allowCustom
    });
  }
  return parsed;
}

export function createQuestionToolPlugin(): PluginDefinition {
  return {
    id: "tool-question",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    activate(ctx) {
      const registry = ctx.get(ToolRegistryKey);
      ctx.onDispose(
        registry.register({
          name: "question",
          interactive: true,
          description:
            "向用户发起结构化单选/多选或自定义文本提问（如确认方案、偏好或补充信息），在底部输入区展示选项并等待用户作答。",
          parameters: {
            type: "object",
            properties: {
              questions: {
                type: "array",
                description: "要向用户提出的问题列表",
                items: {
                  type: "object",
                  properties: {
                    question: { type: "string", description: "完整问题文本" },
                    header: { type: "string", description: "简短标题标签（可选）" },
                    multiple: { type: "boolean", description: "是否允许多选，默认 false" },
                    allowCustom: { type: "boolean", description: "是否允许自定义输入，默认 true" },
                    options: {
                      type: "array",
                      description:
                        "必须提供 2-4 个具体可选答案供用户选择（无需包含“自定义/其他”，系统会自动追加 Type your own answer）",
                      items: {
                        type: "object",
                        properties: {
                          label: { type: "string", description: "简短选项名称（1-5 词）" },
                          description: {
                            type: "string",
                            description: "选项下方展示的简短说明或注释（建议填写）"
                          }
                        },
                        required: ["label"]
                      }
                    }
                  },
                  required: ["question", "options"]
                }
              }
            },
            required: ["questions"],
            additionalProperties: true
          },
          async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
            const questions = parseQuestionItems(args);
            if (signal?.aborted || ctx.signal.aborted) {
              return "用户取消了提问（执行已中止）。";
            }

            const answers = await new Promise<string[][] | null>((resolve) => {
              let settled = false;
              const settle = (value: string[][] | null): void => {
                if (settled) {
                  return;
                }
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                ctx.signal.removeEventListener("abort", onAbort);
                resolve(value);
              };
              const onAbort = (): void => {
                settle(null);
              };
              signal?.addEventListener("abort", onAbort, { once: true });
              ctx.signal.addEventListener("abort", onAbort, { once: true });

              void ctx
                .emit<QuestionUiEvent>("ui:question:request", {
                  request: { questions },
                  signal,
                  respond: settle
                })
                .then(() => {
                  if (!settled) {
                    settle(null);
                  }
                })
                .catch(() => {
                  settle(null);
                });
            });

            if (!answers) {
              return "用户取消了提问（Esc 关闭），未提供回答。请勿重复强制弹窗，可直接询问或按默认方案说明。";
            }

            const blocks = questions.map((q, idx) => {
              const ans = answers[idx] ?? [];
              const answerText = ans.length > 0 ? ans.join(", ") : "(未选择)";
              return `${q.question}\n${answerText}`;
            });
            return `# Questions\n\n${blocks.join("\n\n")}`;
          }
        })
      );
    }
  };
}
