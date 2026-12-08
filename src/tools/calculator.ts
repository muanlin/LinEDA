/**
 * LinEDA - P3-1 练习：受控计算工具 (calculator)
 *
 * 严格使用明确运算分支，禁止 eval / Function 动态求值。
 */

import type { ToolDefinition } from "../contracts/tool.ts";

const ALLOWED_KEYS = new Set(["op", "a", "b"]);

export const calculatorTool: ToolDefinition = {
  name: "calculator",
  description: "执行基础四则运算。支持 add(加)、sub(减)、mul(乘)、div(除)。",
  metadata: { readOnly: true, category: "tool", shortDescription: "执行基础四则运算" },
  parameters: {
    type: "object",
    properties: {
      op: {
        type: "string",
        enum: ["add", "sub", "mul", "div"],
        description: "运算类型"
      },
      a: { type: "number", description: "左操作数" },
      b: { type: "number", description: "右操作数" }
    },
    required: ["op", "a", "b"],
    additionalProperties: false
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    for (const key of Object.keys(args)) {
      if (!ALLOWED_KEYS.has(key)) {
        throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
      }
    }

    const op = args["op"];
    const a = args["a"];
    const b = args["b"];

    if (typeof op !== "string") {
      throw new Error("参数校验失败: op 必须是字符串");
    }
    if (typeof a !== "number" || !Number.isFinite(a)) {
      throw new Error("参数校验失败: a 必须是有限数字");
    }
    if (typeof b !== "number" || !Number.isFinite(b)) {
      throw new Error("参数校验失败: b 必须是有限数字");
    }

    switch (op) {
      case "add":
        return String(a + b);
      case "sub":
        return String(a - b);
      case "mul":
        return String(a * b);
      case "div":
        if (b === 0) {
          throw new Error("运算错误: 除数不能为零");
        }
        return String(a / b);
      default:
        throw new Error(`参数校验失败: 不支持的运算类型 '${op}'`);
    }
  }
};
