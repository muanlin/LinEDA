export default {
  name: "sample-npm-echo",
  version: "1.0.0",
  apiVersion: "1.0",
  inject: ["tools"],
  apply(ctx) {
    return ctx.tools.register({
      name: "sample_echo",
      description: "示例 npm 包只读工具：原样回显并附加前缀",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "要回显的文本" }
        },
        required: ["text"],
        additionalProperties: false
      },
      async execute(args) {
        return `[sample-npm] ${String(args.text ?? "")}`;
      }
    });
  }
};
