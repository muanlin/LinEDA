/**
 * LinEDA - 无头单轮 CLI 执行辅助 (`--print` / `-p` 与 `--json`)
 *
 * 允许在 CI、Shell 管道与脚本场景下免除交互式 TUI/Web 界面，
 * 执行单轮 Agent 推理、可选绑定/恢复指定会话并干净关闭运行时。
 */

import type { ContentPart, ModelUsage } from "../contracts/model.ts";
import {
  AgentRunnerKey,
  SessionManagerKey,
  SessionServiceKey,
  type AgentTurnResult
} from "../contracts/services.ts";
import type { PluginRuntime } from "../runtime/plugin-runtime.ts";

export interface HeadlessTurnPayload {
  ok: boolean;
  status: AgentTurnResult["status"] | "error";
  sessionId: string;
  reply: string;
  steps: number;
  toolCallsExecuted: number;
  usage?: ModelUsage | undefined;
  error?: string | undefined;
}

export interface HeadlessTurnExecution {
  exitCode: number;
  payload: HeadlessTurnPayload;
}

export interface RunHeadlessPrintOptions {
  runtime: PluginRuntime;
  prompt: string;
  attachments?: readonly ContentPart[] | undefined;
  sessionId?: string | undefined;
  json?: boolean | undefined;
  writeStdout?: ((text: string) => void) | undefined;
  writeStderr?: ((text: string) => void) | undefined;
}

/** 从内联参数或非 TTY 管道 stdin 读取无头模式提示词 */
export async function resolveHeadlessPrompt(
  cliPrompt: string | undefined,
  options?: {
    isTTY?: boolean | undefined;
    readStdin?: (() => Promise<string>) | undefined;
  }
): Promise<string> {
  if (typeof cliPrompt === "string" && cliPrompt.trim() !== "") {
    return cliPrompt.trim();
  }

  const isTTY = options?.isTTY ?? Boolean(process.stdin.isTTY);
  if (!isTTY) {
    const raw = options?.readStdin ? await options.readStdin() : await readDefaultStdin();
    if (raw.trim() !== "") {
      return raw.trim();
    }
  }

  throw new Error("无头模式 (--print / -p) 需要提供非空提示词参数或通过 stdin 管道输入");
}

async function readDefaultStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * 执行单轮无头 Agent 推理并输出文本或 JSON，结束后保证释放 runtime 资源。
 */
export async function runHeadlessPrintTurn(
  options: RunHeadlessPrintOptions
): Promise<HeadlessTurnExecution> {
  const writeStdout = options.writeStdout ?? ((text: string) => process.stdout.write(text));
  const writeStderr = options.writeStderr ?? ((text: string) => process.stderr.write(text));
  const { runtime } = options;

  try {
    const runner = runtime.getService(AgentRunnerKey);
    const session = runtime.hasService(SessionServiceKey)
      ? runtime.getService(SessionServiceKey)
      : undefined;

    if (options.sessionId && session?.getSessionId?.() !== options.sessionId) {
      if (runtime.hasService(SessionManagerKey)) {
        const manager = runtime.getService(SessionManagerKey);
        await manager.switchSession(options.sessionId);
      }
    }

    const result = await runner.runTurn(
      options.prompt,
      undefined,
      options.attachments && options.attachments.length > 0
        ? { attachments: options.attachments }
        : undefined
    );
    const activeSessionId = session?.getSessionId?.() ?? options.sessionId ?? "default";
    const ok = result.status === "completed";
    const payload: HeadlessTurnPayload = {
      ok,
      status: result.status,
      sessionId: activeSessionId,
      reply: result.reply,
      steps: result.steps,
      toolCallsExecuted: result.toolCallsExecuted,
      ...(result.usage ? { usage: result.usage } : {})
    };

    if (options.json) {
      writeStdout(`${JSON.stringify(payload)}\n`);
    } else {
      if (result.reply.length > 0) {
        writeStdout(result.reply.endsWith("\n") ? result.reply : `${result.reply}\n`);
      }
      if (!ok && result.reply.trim() === "") {
        writeStderr(`[LinEDA] 推理未完成，状态: ${result.status}\n`);
      }
    }

    return {
      exitCode: ok ? 0 : 1,
      payload
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const session = runtime.hasService(SessionServiceKey)
      ? runtime.getService(SessionServiceKey)
      : undefined;
    const payload: HeadlessTurnPayload = {
      ok: false,
      status: "error",
      sessionId: session?.getSessionId?.() ?? options.sessionId ?? "default",
      reply: "",
      steps: 0,
      toolCallsExecuted: 0,
      error: message
    };
    if (options.json) {
      writeStdout(`${JSON.stringify(payload)}\n`);
    } else {
      writeStderr(`[LinEDA] 执行失败: ${message}\n`);
    }
    return {
      exitCode: 1,
      payload
    };
  } finally {
    await runtime.shutdown();
  }
}
