/**
 * LinEDA - 工具注册与统一执行流水线插件 (tools)
 *
 * 依赖 PolicyServiceKey，提供 ToolRegistryKey 与 ToolExecutorKey。
 * 所有工具调用必须经过统一流水线：查表 -> 参数 JSON 校验 -> 策略评估 -> 超时执行。
 */

import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  HookServiceKey,
  PolicyServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type ToolExecutor,
  type ToolRegistry
} from "../contracts/services.ts";
import type { ContentPart, ModelToolSpec } from "../contracts/model.ts";
import type {
  ToolArtifact,
  ToolCall,
  ToolDefinition,
  ToolResult,
  ToolRichOutput
} from "../contracts/tool.ts";
import { validateToolArguments } from "../tools/schema-validator.ts";

export interface ToolsPluginConfig {
  toolTimeoutMs: number;
  maxOutputChars: number;
}

const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_CHARS = 48_000;
const MAX_INLINE_ARTIFACT_CHARS = 2 * 1024 * 1024; // 2 MiB per inline artifact

function isToolRichOutput(value: unknown): value is ToolRichOutput {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { output?: unknown }).output === "string"
  );
}

function sanitizeArtifacts(
  artifacts: readonly ToolArtifact[] | undefined
): readonly ToolArtifact[] | undefined {
  if (!artifacts || artifacts.length === 0) {
    return undefined;
  }
  return artifacts.map((item) => {
    if (typeof item.content === "string" && item.content.length > MAX_INLINE_ARTIFACT_CHARS) {
      return {
        ...item,
        content: item.content.slice(0, MAX_INLINE_ARTIFACT_CHARS)
      };
    }
    return item;
  });
}

function truncateToolOutput(output: string, maxChars: number): string {
  if (output.length <= maxChars) {
    return output;
  }
  // 保留头部结构与尾部关键报错/测试总结（55% 头 + 45% 尾），避免传统尾部截断丢失根因
  const notice = `\n...[输出已截断（保留头尾），原长 ${output.length} 字符，上限 ${maxChars} 字符]...\n`;
  const usable = Math.max(0, maxChars - notice.length);
  if (usable < 200) {
    return `${output.slice(0, usable)}${notice}`;
  }
  const headChars = Math.floor(usable * 0.55);
  const tailChars = usable - headChars;
  return `${output.slice(0, headChars)}${notice}${output.slice(output.length - tailChars)}`;
}

async function executeWithAbortRace(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string | ToolRichOutput> {
  if (signal?.aborted) {
    throw new Error("工具执行已取消");
  }

  const useTimeout = !tool.interactive && timeoutMs > 0;
  const timeoutSignal = useTimeout ? AbortSignal.timeout(timeoutMs) : undefined;
  const combined =
    signal && timeoutSignal
      ? AbortSignal.any([signal, timeoutSignal])
      : (signal ?? timeoutSignal);

  return await new Promise<string | ToolRichOutput>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(
        new Error(
          timeoutSignal?.aborted
            ? `工具 '${tool.name}' 执行超时 (${timeoutMs}ms)`
            : `工具 '${tool.name}' 执行已取消`
        )
      );
    };

    combined?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(
        (): Promise<string | ToolRichOutput> =>
          tool.executeRich ? tool.executeRich(args, combined) : tool.execute(args, combined)
      )
      .then((res) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(res);
      })
      .catch((err: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        reject(err);
      })
      .finally(() => {
        combined?.removeEventListener("abort", onAbort);
      });
  });
}

function parseArgs(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    const trimmed = raw.trim();
    const looksTruncated =
      trimmed.length > 0 && (!trimmed.endsWith("}") || /Unexpected end of JSON|Unterminated string/i.test(String(err)));
    if (looksTruncated) {
      throw new Error(
        `工具参数不是合法的 JSON（疑似输出截断，已接收 ${raw.length} 字符）。请缩小单次参数体积、拆分写入或改用 edit_file 增量修改。`
      );
    }
    throw new Error("工具参数不是合法的 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("工具参数根节点必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

export function createToolsPlugin(): PluginDefinition<ToolsPluginConfig> {
  return {
    id: "tools",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [PolicyServiceKey],
    optionalRequires: [HookServiceKey],
    provides: [ToolRegistryKey, ToolExecutorKey],

    validateConfig(raw: unknown): ToolsPluginConfig {
      let toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS;
      let maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS;
      if (typeof raw === "object" && raw !== null) {
        const r = raw as Record<string, unknown>;
        if (typeof r["toolTimeoutMs"] === "number" && r["toolTimeoutMs"] > 0) {
          toolTimeoutMs = r["toolTimeoutMs"];
        }
        if (typeof r["maxOutputChars"] === "number" && r["maxOutputChars"] > 0) {
          maxOutputChars = Math.floor(r["maxOutputChars"]);
        }
      }
      return { toolTimeoutMs, maxOutputChars };
    },

    activate(ctx, config) {
      const policy = ctx.get(PolicyServiceKey);
      const hooks = ctx.getOptional(HookServiceKey);
      const map = new Map<string, ToolDefinition>();

      const registry: ToolRegistry = {
        register(tool: ToolDefinition): Disposer {
          if (map.has(tool.name)) {
            throw new Error(`工具 '${tool.name}' 已注册，禁止重复注册`);
          }
          map.set(tool.name, tool);
          let removed = false;
          return () => {
            if (removed) {
              return;
            }
            removed = true;
            if (map.get(tool.name) === tool) {
              map.delete(tool.name);
            }
          };
        },

        list(): ToolDefinition[] {
          return Array.from(map.values());
        },

        listSpecs(): ModelToolSpec[] {
          return Array.from(map.values()).map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters
          }));
        },

        get(name: string): ToolDefinition | undefined {
          return map.get(name);
        }
      };

      const executor: ToolExecutor = {
        async execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
          const tool = map.get(call.name);
          if (!tool) {
            return {
              callId: call.id,
              toolName: call.name,
              ok: false,
              output: `错误: 未知工具 '${call.name}'`
            };
          }

          let parsedArgs: Record<string, unknown> | undefined;
          let policyAllowed = false;
          try {
            const args = parseArgs(call.rawArguments);
            parsedArgs = args;
            validateToolArguments(tool.parameters, args);
            const decision = await policy.evaluate(call.name, args, signal);
            if (decision.decision === "deny") {
              return {
                callId: call.id,
                toolName: call.name,
                ok: false,
                output: decision.reason ?? `策略拒绝执行工具 '${call.name}'`
              };
            }
            policyAllowed = true;

            if (hooks) {
              const preOutcome = await hooks.runPreToolUse(
                { callId: call.id, toolName: call.name, args },
                signal
              );
              if (!preOutcome.allow) {
                return {
                  callId: call.id,
                  toolName: call.name,
                  ok: false,
                  output: preOutcome.reason ?? `PreToolUse 钩子拦截工具 '${call.name}'`
                };
              }
            }

            const rawResult = await executeWithAbortRace(tool, args, config.toolTimeoutMs, signal);
            const rawOutput = isToolRichOutput(rawResult) ? rawResult.output : rawResult;
            const artifacts = isToolRichOutput(rawResult)
              ? sanitizeArtifacts(rawResult.artifacts)
              : undefined;
            const contentParts: readonly ContentPart[] | undefined =
              isToolRichOutput(rawResult) &&
              rawResult.contentParts &&
              rawResult.contentParts.length > 0
                ? rawResult.contentParts
                : undefined;

            let output = truncateToolOutput(rawOutput, config.maxOutputChars);
            if (hooks) {
              const postOutcome = await hooks.runPostToolUse(
                { callId: call.id, toolName: call.name, args, ok: true, output },
                signal
              );
              if (!postOutcome.allow) {
                return {
                  callId: call.id,
                  toolName: call.name,
                  ok: false,
                  output: postOutcome.reason ?? `PostToolUse 钩子拦截工具 '${call.name}'`
                };
              }
              if (postOutcome.notes && postOutcome.notes.length > 0) {
                output = truncateToolOutput(
                  `${output}\n\n[Hook 提示]\n${postOutcome.notes.join("\n")}`,
                  config.maxOutputChars
                );
              }
            }
            if (artifacts && artifacts.length > 0) {
              await ctx.emit("agent:artifact:created", {
                callId: call.id,
                toolName: call.name,
                artifacts
              });
            }
            return {
              callId: call.id,
              toolName: call.name,
              ok: true,
              output,
              ...(artifacts ? { artifacts } : {}),
              ...(contentParts ? { contentParts } : {})
            };
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (hooks && policyAllowed && parsedArgs !== undefined) {
              try {
                await hooks.runPostToolUse(
                  { callId: call.id, toolName: call.name, args: parsedArgs, ok: false, output: msg },
                  signal
                );
              } catch {
                // 工具已失败时忽略非致命 PostToolUse 通知异常
              }
            }
            return {
              callId: call.id,
              toolName: call.name,
              ok: false,
              output: `错误: ${msg}`
            };
          }
        }
      };

      ctx.provide(ToolRegistryKey, registry);
      ctx.provide(ToolExecutorKey, executor);
    }
  };
}
