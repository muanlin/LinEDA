/**
 * LinEDA - CLI 交互插件 (cli)
 *
 * 全部服务激活完成后，在 start() 中启动非阻塞 REPL 循环；
 * 若已装配命令管理器 (CommandRegistryKey)，自动注册基础命令并将 `/` 输入统一委托执行。
 */

import { createInterface, type Interface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  ModelProviderKey,
  SessionServiceKey,
  ToolRegistryKey,
  type QuestionUiEvent,
  type SlashCommandIo
} from "../contracts/services.ts";

export interface CliPluginOptions {
  onExit?: (() => Promise<void>) | undefined;
}

export function createCliPlugin(options: CliPluginOptions = {}): PluginDefinition {
  let rl: Interface | undefined;
  let running = false;

  return {
    id: "cli",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [AgentRunnerKey, ModelProviderKey, ToolRegistryKey],
    optionalRequires: [CommandRegistryKey, SessionServiceKey],

    activate(ctx) {
      const runner = ctx.get(AgentRunnerKey);
      const model = ctx.get(ModelProviderKey);
      const tools = ctx.get(ToolRegistryKey);
      const commands = ctx.getOptional(CommandRegistryKey);
      const session = ctx.getOptional(SessionServiceKey);

      ctx.on<{ callId: string; name: string }>("agent:tool:start", (ev) => {
        console.log(`  [工具] 正在执行 ${ev.name}...`);
      });

      ctx.on<QuestionUiEvent>("ui:question:request", async (ev) => {
        if (!rl || !running || ev.request.questions.length === 0) {
          ev.respond(null);
          return;
        }
        const answers: string[][] = [];
        for (let i = 0; i < ev.request.questions.length; i++) {
          const q = ev.request.questions[i]!;
          console.log(`\n[Questions ${i + 1}/${ev.request.questions.length}] ${q.question}`);
          q.options.forEach((opt, idx) => {
            console.log(`  ${idx + 1}. ${opt.label}${opt.description ? ` - ${opt.description}` : ""}`);
          });
          const raw = (await rl.question("请输入选项编号（多个用逗号分隔）或直接输入回答（空行取消）: ")).trim();
          if (raw === "") {
            ev.respond(null);
            return;
          }
          const parts = q.multiple ? raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean) : [raw];
          const mapped = parts.map((p) => {
            if (/^\d+$/.test(p)) {
              const opt = q.options[Number(p) - 1];
              if (opt) {
                return opt.label;
              }
            }
            return p;
          });
          answers.push(mapped);
        }
        ev.respond(answers);
      });

      if (commands) {
        if (!commands.get("/exit")) {
          ctx.onDispose(
            commands.register({
              name: "/exit",
              aliases: ["/quit"],
              description: "退出 LinEDA",
              usage: "/exit",
              category: "builtin",
              execute: ({ io }) => {
                io.info("再见！");
                return "exit";
              }
            })
          );
        }
        if (!commands.get("/tools")) {
          ctx.onDispose(
            commands.register({
              name: "/tools",
              description: "查看已装配工具",
              usage: "/tools",
              category: "builtin",
              execute: ({ io }) => {
                const list = tools.list();
                io.raw(`已装配工具 (${list.length}):`);
                for (const t of list) {
                  io.raw(`  ${t.name} - ${t.description}`);
                }
              }
            })
          );
        }
        if (session && !commands.get("/clear")) {
          ctx.onDispose(
            commands.register({
              name: "/clear",
              description: "清空当前会话",
              usage: "/clear",
              category: "builtin",
              execute: ({ io }) => {
                session.clear();
                io.info("会话历史已清空。");
                return "clear";
              }
            })
          );
        }
      }

      ctx.onDispose(() => {
        running = false;
        rl?.close();
      });

      this.start = () => {
        running = true;
        rl = createInterface({ input, output });
        const toolNames = tools.list().map((t) => t.name).join(", ") || "(无)";
        console.log(`LinEDA 已启动 [模型: ${model.name}] [已装配工具: ${toolNames}]`);
        console.log("提示：输入消息开始对话，输入 /exit 或按 Ctrl+C 退出。\n");

        const io: SlashCommandIo = {
          info: (msg) => console.log(msg),
          warn: (msg) => console.warn(msg),
          error: (msg) => console.error(`[错误] ${msg}`),
          raw: (line) => console.log(line)
        };

        void (async () => {
          try {
            while (running && !ctx.signal.aborted) {
              const line = await rl.question("你> ");
              const trimmed = line.trim();
              if (trimmed === "") {
                continue;
              }
              let turnPrompt = trimmed;
              if (trimmed.startsWith("/")) {
                if (commands) {
                  const res = await commands.executeWithResult(trimmed, process.cwd(), io);
                  if (res.action === "exit") {
                    break;
                  }
                  if (res.action === "prompt" && res.prompt) {
                    turnPrompt = res.prompt;
                  } else {
                    if (!res.handled) {
                      io.warn(`未知命令 '${trimmed.split(/\s+/)[0]}'`);
                    }
                    continue;
                  }
                } else if (trimmed === "/exit") {
                  console.log("再见！");
                  break;
                }
              }

              const turnController = new AbortController();
              const onStop = (): void => turnController.abort();
              ctx.signal.addEventListener("abort", onStop, { once: true });

              try {
                const res = await runner.runTurn(turnPrompt, turnController.signal);
                console.log(`助手> ${res.reply}\n`);
              } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                console.error(`[错误] ${msg}\n`);
              } finally {
                ctx.signal.removeEventListener("abort", onStop);
              }
            }
          } catch {
            // readline 被关闭或信号中断时正常退出循环
          } finally {
            rl?.close();
            if (options.onExit) {
              await options.onExit();
            }
          }
        })();
      };
    },

    stop() {
      running = false;
      rl?.close();
    }
  };
}
