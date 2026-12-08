/**
 * LinEDA - P20-2 声明式生命周期钩子插件 (hooks)
 *
 * 在不破坏插件隔离边界与 fail-closed 策略原则的前提下，提供声明式的
 * PreToolUse / PostToolUse / TurnEnd 生命周期扩展点：
 * - PreToolUse 仅在 PolicyService 放行之后执行，可追加阻断，但绝不可绕过或覆盖策略拒绝。
 * - TurnEnd 通过 PluginRuntime 事件总线监听 agent:turn:end 自动触发。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  HookServiceKey,
  type DialogOption,
  type HookOutcome,
  type HookPhase,
  type HookRuleInfo,
  type HookService
} from "../contracts/services.ts";

export interface HookRuleConfig {
  id: string;
  phase: HookPhase;
  matcher?: string | undefined;
  command: string;
  timeoutMs: number;
  blocking: boolean;
  failClosed: boolean;
}

export interface HooksPluginConfig {
  hooks: HookRuleConfig[];
  cwd?: string | undefined;
}

interface CompiledHookRule {
  info: HookRuleInfo;
  regex?: RegExp | undefined;
  runs: number;
  blockedCount: number;
  errorCount: number;
  lastDurationMs?: number | undefined;
}

const VALID_PHASES: ReadonlySet<HookPhase> = new Set(["PreToolUse", "PostToolUse", "TurnEnd"]);
const DEFAULT_HOOK_TIMEOUT_MS = 5_000;
const MAX_CAPTURE_CHARS = 4_000;

function compileMatcher(raw: unknown, label: string): RegExp | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`hooks ${label} matcher 必须是非空字符串`);
  }
  const pattern = raw.trim();
  try {
    // 支持 "/regex/" 写法，以及包含 ^ $ ( [ | \ + 的正则模式
    if (pattern.startsWith("/") && pattern.lastIndexOf("/") > 0) {
      const lastSlash = pattern.lastIndexOf("/");
      const body = pattern.slice(1, lastSlash);
      const flags = pattern.slice(lastSlash + 1);
      return new RegExp(body, flags);
    }
    if (/[\^$([|\\+]/.test(pattern)) {
      return new RegExp(pattern);
    }
    // 否则按 glob / 精确工具名匹配（* 与 ?）
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp(`^${escaped}$`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`hooks ${label} matcher 非法 ('${pattern}'): ${msg}`);
  }
}

function parseRule(raw: unknown, idx: number): HookRuleConfig {
  const label = `hooks[${idx}]`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${label} 必须是对象`);
  }
  const r = raw as Record<string, unknown>;
  const phase = r["phase"];
  if (typeof phase !== "string" || !VALID_PHASES.has(phase as HookPhase)) {
    throw new Error(`${label}.phase 必须是 PreToolUse | PostToolUse | TurnEnd`);
  }

  const command = r["command"];
  if (typeof command !== "string" || command.trim() === "") {
    throw new Error(`${label}.command 必须是非空字符串`);
  }

  const idRaw = r["id"];
  const id = typeof idRaw === "string" && idRaw.trim() !== "" ? idRaw.trim() : `${phase.toLowerCase()}-${idx + 1}`;
  compileMatcher(r["matcher"], label);

  const timeoutMs =
    typeof r["timeoutMs"] === "number" && Number.isFinite(r["timeoutMs"]) && r["timeoutMs"] > 0
      ? Math.floor(r["timeoutMs"])
      : DEFAULT_HOOK_TIMEOUT_MS;
  const blocking = typeof r["blocking"] === "boolean" ? r["blocking"] : phase === "PreToolUse";
  const failClosed = typeof r["failClosed"] === "boolean" ? r["failClosed"] : blocking;

  return {
    id,
    phase: phase as HookPhase,
    matcher: typeof r["matcher"] === "string" ? r["matcher"].trim() : undefined,
    command: command.trim(),
    timeoutMs,
    blocking,
    failClosed
  };
}

interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string | undefined;
}

function sanitizeHookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    // 遵循最小暴露：过滤常见密钥环境变量，避免传给第三方声明式钩子脚本
    if (/(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD)(?:_|$)/i.test(k)) {
      continue;
    }
    env[k] = v;
  }
  return { ...env, ...extra };
}

function appendCapped(acc: string, chunk: Buffer): string {
  if (acc.length >= MAX_CAPTURE_CHARS) return acc;
  return (acc + chunk.toString("utf8")).slice(0, MAX_CAPTURE_CHARS);
}

function parseJsonDirective(
  stdout: string
): { allow?: boolean | undefined; reason?: string | undefined; note?: string | undefined } | undefined {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const decision = parsed["decision"];
    const allowField = parsed["allow"];
    const reason = typeof parsed["reason"] === "string" ? parsed["reason"] : undefined;
    const note = typeof parsed["note"] === "string" ? parsed["note"] : undefined;
    if (allowField === false || decision === "deny" || decision === "block") {
      return { allow: false, reason, note };
    }
    if (allowField === true || decision === "allow") {
      return { allow: true, reason, note };
    }
    return { reason, note };
  } catch {
    return undefined;
  }
}

/** 创建声明式生命周期钩子插件 (`hooks`) */
export function createHooksPlugin(): PluginDefinition<HooksPluginConfig> {
  return {
    id: "hooks",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    optionalRequires: [CommandRegistryKey, DialogServiceKey],
    provides: [HookServiceKey],

    validateConfig(raw: unknown): HooksPluginConfig {
      if (raw === undefined || raw === null) {
        return { hooks: [] };
      }
      if (typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("hooks 配置必须是对象");
      }
      const r = raw as Record<string, unknown>;
      const rawList = r["hooks"];
      if (rawList !== undefined && !Array.isArray(rawList)) {
        throw new Error("hooks.hooks 必须是数组");
      }
      const hooks = (rawList ?? []).map((item, idx) => parseRule(item, idx));
      const seenIds = new Set<string>();
      for (const h of hooks) {
        if (seenIds.has(h.id)) {
          throw new Error(`hooks 配置存在重复的规则 id: '${h.id}'`);
        }
        seenIds.add(h.id);
      }
      const cwd = typeof r["cwd"] === "string" && r["cwd"].trim() !== "" ? r["cwd"].trim() : undefined;
      return { hooks, cwd };
    },

    activate(ctx, config) {
      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);
      const hookCwd = resolve(config.cwd ?? process.cwd());
      const activeChildren = new Set<ChildProcess>();

      const compiledRules: CompiledHookRule[] = config.hooks.map((h) => ({
        info: { ...h },
        regex: compileMatcher(h.matcher, h.id),
        runs: 0,
        blockedCount: 0,
        errorCount: 0
      }));

      const killChild = (child: ChildProcess): void => {
        if (child.killed || child.exitCode !== null) return;
        try {
          child.kill("SIGTERM");
        } catch {
          // 忽略已退出进程
        }
      };

      ctx.onDispose(() => {
        for (const child of activeChildren) {
          killChild(child);
        }
        activeChildren.clear();
      });

      const runCommandRule = (
        rule: HookRuleInfo,
        payload: Record<string, unknown>,
        signal?: AbortSignal
      ): Promise<ExecResult> => {
        if (ctx.signal.aborted || signal?.aborted) {
          return Promise.resolve({
            exitCode: null,
            stdout: "",
            stderr: "",
            timedOut: false,
            aborted: true
          });
        }

        return new Promise<ExecResult>((resolveExec) => {
          const envExtra: Record<string, string> = {
            LINEDA_HOOK_ID: rule.id,
            LINEDA_HOOK_PHASE: rule.phase
          };
          if (typeof payload["toolName"] === "string") {
            envExtra["LINEDA_HOOK_TOOL"] = payload["toolName"];
          }
          if (typeof payload["callId"] === "string") {
            envExtra["LINEDA_HOOK_CALL_ID"] = payload["callId"];
          }

          let stdout = "";
          let stderr = "";
          let timedOut = false;
          let aborted = false;
          let settled = false;

          const child = spawn(rule.command, {
            shell: true,
            cwd: hookCwd,
            env: sanitizeHookEnv(envExtra),
            stdio: ["pipe", "pipe", "pipe"]
          });
          activeChildren.add(child);

          const cleanupListeners = (): void => {
            clearTimeout(timer);
            ctx.signal.removeEventListener("abort", onAbort);
            signal?.removeEventListener("abort", onAbort);
            activeChildren.delete(child);
          };

          const finish = (res: ExecResult): void => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            resolveExec(res);
          };

          const onAbort = (): void => {
            aborted = true;
            killChild(child);
          };

          const timer = setTimeout(() => {
            timedOut = true;
            killChild(child);
          }, rule.timeoutMs);
          timer.unref();

          ctx.signal.addEventListener("abort", onAbort, { once: true });
          signal?.addEventListener("abort", onAbort, { once: true });

          child.stdout?.on("data", (chunk: Buffer) => {
            stdout = appendCapped(stdout, chunk);
          });
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr = appendCapped(stderr, chunk);
          });

          child.on("error", (err) => {
            finish({
              exitCode: null,
              stdout,
              stderr,
              timedOut,
              aborted,
              spawnError: err.message
            });
          });

          child.on("close", (code) => {
            finish({
              exitCode: code,
              stdout,
              stderr,
              timedOut,
              aborted
            });
          });

          try {
            child.stdin?.end(`${JSON.stringify(payload)}\n`);
          } catch {
            // 忽略早期退出子进程 stdin 管道错误
          }
        });
      };

      const evaluateToolPhase = async (
        phase: "PreToolUse" | "PostToolUse",
        input: {
          callId: string;
          toolName: string;
          args: Record<string, unknown>;
          ok?: boolean;
          output?: string;
        },
        signal?: AbortSignal
      ): Promise<HookOutcome> => {
        const notes: string[] = [];

        for (const entry of compiledRules) {
          if (entry.info.phase !== phase) continue;
          if (entry.regex && !entry.regex.test(input.toolName)) continue;

          const startMs = Date.now();
          entry.runs += 1;
          const res = await runCommandRule(entry.info, { phase, ...input }, signal);
          const durationMs = Date.now() - startMs;
          entry.lastDurationMs = durationMs;

          let blockedReason: string | undefined;
          let failedExec = false;

          if (res.aborted) {
            blockedReason = `钩子 '${entry.info.id}' 已随请求中止`;
            failedExec = true;
          } else if (res.spawnError || res.timedOut) {
            failedExec = true;
            const detail = res.timedOut
              ? `超时 (${entry.info.timeoutMs}ms)`
              : `启动失败 (${res.spawnError ?? "unknown"})`;
            if (entry.info.failClosed) {
              blockedReason = `钩子 '${entry.info.id}' 执行${detail}，按 fail-closed 拦截`;
            } else {
              ctx.logger.warn(`[hooks:${entry.info.id}] ${detail}，按 fail-open 放行`);
            }
          } else if (res.exitCode !== 0) {
            const detail = res.stderr.trim() || res.stdout.trim() || `exit=${String(res.exitCode)}`;
            if (entry.info.blocking) {
              blockedReason = `钩子 '${entry.info.id}' (${phase}) 拒绝执行: ${detail}`;
            } else {
              notes.push(`[${entry.info.id}] 警告: ${detail}`);
            }
          } else {
            const directive = parseJsonDirective(res.stdout);
            if (directive?.allow === false && entry.info.blocking) {
              blockedReason =
                directive.reason ?? `钩子 '${entry.info.id}' (${phase}) 返回 allow=false`;
            } else if (directive?.note) {
              notes.push(directive.note);
            } else if (!directive && res.stdout.trim() !== "" && phase === "PostToolUse") {
              notes.push(res.stdout.trim());
            }
          }

          if (failedExec) {
            entry.errorCount += 1;
          }
          if (blockedReason) {
            entry.blockedCount += 1;
          }

          void ctx
            .emit("hook:executed", {
              hookId: entry.info.id,
              phase,
              toolName: input.toolName,
              allow: blockedReason === undefined,
              durationMs,
              ...(blockedReason ? { reason: blockedReason } : {})
            })
            .catch((emitErr: unknown) => {
              ctx.logger.warn(
                `[hooks:${entry.info.id}] 派发 hook:executed 事件失败: ${emitErr instanceof Error ? emitErr.message : String(emitErr)}`
              );
            });

          if (blockedReason) {
            return {
              allow: false,
              reason: blockedReason,
              ...(notes.length > 0 ? { notes } : {})
            };
          }
        }

        return {
          allow: true,
          ...(notes.length > 0 ? { notes } : {})
        };
      };

      const service: HookService = {
        runPreToolUse(input, signal) {
          return evaluateToolPhase("PreToolUse", input, signal);
        },
        runPostToolUse(input, signal) {
          return evaluateToolPhase("PostToolUse", input, signal);
        },
        listHooks() {
          return compiledRules.map((r) => ({ ...r.info }));
        }
      };

      ctx.provide(HookServiceKey, service);

      // TurnEnd 阶段通过事件总线触发，保持与其他模块零直接依赖
      ctx.onDispose(
        ctx.on<Record<string, unknown>>("agent:turn:end", async (ev) => {
          for (const entry of compiledRules) {
            if (entry.info.phase !== "TurnEnd") continue;
            const startMs = Date.now();
            entry.runs += 1;
            const res = await runCommandRule(
              entry.info,
              { phase: "TurnEnd", ...ev },
              ctx.signal
            );
            const durationMs = Date.now() - startMs;
            entry.lastDurationMs = durationMs;
            const ok = !res.aborted && !res.timedOut && !res.spawnError && res.exitCode === 0;
            if (!ok) {
              entry.errorCount += 1;
              ctx.logger.warn(
                `[hooks:${entry.info.id}] TurnEnd 执行异常: ${res.stderr.trim() || res.spawnError || (res.timedOut ? "timeout" : `exit=${String(res.exitCode)}`)}`
              );
            }
            void ctx
              .emit("hook:executed", {
                hookId: entry.info.id,
                phase: "TurnEnd",
                allow: true,
                ok,
                durationMs
              })
              .catch((emitErr: unknown) => {
                ctx.logger.warn(
                  `[hooks:${entry.info.id}] 派发 TurnEnd 事件失败: ${emitErr instanceof Error ? emitErr.message : String(emitErr)}`
                );
              });
          }
        })
      );

      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/hooks",
            description: "查看声明式生命周期钩子与执行统计",
            usage: "/hooks",
            execute: async ({ io }) => {
              if (compiledRules.length === 0) {
                if (dialog) {
                  dialog.openModal({
                    title: "声明式生命周期钩子 (/hooks)",
                    subtitle: "共 0 条规则",
                    size: "medium",
                    lines: [
                      "当前未配置任何声明式钩子规则。",
                      "可在配置文件 `hooks` 插件的 `hooks` 数组中声明 PreToolUse / PostToolUse / TurnEnd 规则。"
                    ],
                    footerHint: "Esc 关闭"
                  });
                  return;
                }
                io.info("当前未配置任何声明式钩子规则。");
                return;
              }
              if (dialog) {
                const items: DialogOption[] = compiledRules.map((r) => ({
                  id: r.info.id,
                  label: `[${r.info.phase}] ${r.info.id}`,
                  description: `matcher=${r.info.matcher ?? "*"} · runs=${r.runs} · blocked=${r.blockedCount} · cmd=${r.info.command}`,
                  badge: r.info.blocking ? "blocking" : "observe"
                }));
                dialog.openModal({
                  title: "声明式生命周期钩子 (/hooks)",
                  subtitle: `共 ${compiledRules.length} 条规则`,
                  searchable: true,
                  items,
                  footerHint: "↑/↓ 选择 · Esc 关闭"
                });
                return;
              }
              for (const r of compiledRules) {
                io.raw(
                  `  [${r.info.phase}] ${r.info.id} matcher=${r.info.matcher ?? "*"} blocking=${String(r.info.blocking)} runs=${r.runs} blocked=${r.blockedCount}`
                );
              }
            }
          })
        );
      }
    }
  };
}
