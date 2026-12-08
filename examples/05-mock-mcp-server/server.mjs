/**
 * LinEDA - P8-2 本地模拟 MCP (Model Context Protocol) Stdio JSON-RPC 2.0 测试服务
 *
 * 用于离线测试 mcp-client 插件的握手、工具列举、工具调用与停机清理。
 */

import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function sendResponse(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function sendError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  // 通知消息没有 id，不需要回复
  if (req.id === undefined || req.id === null) {
    return;
  }

  switch (req.method) {
    case "initialize":
      sendResponse(req.id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-mcp-server", version: "1.0.0" }
      });
      break;

    case "tools/list":
      sendResponse(req.id, {
        tools: [
          {
            name: "reverse_text",
            description: "将输入字符串反转",
            inputSchema: {
              type: "object",
              properties: {
                text: { type: "string", description: "要反转的文本" }
              },
              required: ["text"]
            }
          }
        ]
      });
      break;

    case "tools/call": {
      const name = req.params?.name;
      const args = req.params?.arguments ?? {};
      if (name === "reverse_text") {
        const text = typeof args.text === "string" ? args.text : "";
        sendResponse(req.id, {
          content: [{ type: "text", text: [...text].reverse().join("") }]
        });
      } else {
        sendError(req.id, -32601, `未知 MCP 工具: ${String(name)}`);
      }
      break;
    }

    default:
      sendError(req.id, -32601, `不支持的方法: ${String(req.method)}`);
  }
});
