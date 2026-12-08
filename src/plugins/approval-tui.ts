/**
 * LinEDA - TUI 交互式审批端口插件 (approval-tui)
 *
 * 通过事件总线向 cli-tui 发起人类确认弹窗，避免在插件依赖图中引入循环依赖；
 * 若当前处于非 TTY 环境或未装配 UI 监听方，则安全回退为拒绝 (false)。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  ApprovalPortKey,
  type ApprovalRequest,
  type ApprovalUiEvent
} from "../contracts/services.ts";

export type { ApprovalUiEvent };

export function createTuiApprovalPlugin(): PluginDefinition {
  return {
    id: "approval-tui",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ApprovalPortKey],

    activate(ctx) {
      ctx.provide(ApprovalPortKey, {
        async requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<boolean> {
          if (signal?.aborted || ctx.signal.aborted) {
            return false;
          }

          return new Promise<boolean>((resolve) => {
            let settled = false;
            const settle = (approved: boolean): void => {
              if (settled) {
                return;
              }
              settled = true;
              signal?.removeEventListener("abort", onAbort);
              ctx.signal.removeEventListener("abort", onAbort);
              resolve(approved);
            };

            const onAbort = (): void => {
              settle(false);
            };

            signal?.addEventListener("abort", onAbort, { once: true });
            ctx.signal.addEventListener("abort", onAbort, { once: true });

            void ctx
              .emit<ApprovalUiEvent>("ui:approval:request", {
                request,
                signal,
                respond: settle
              })
              .then(() => {
                // 若没有任何 UI 监听器处理该事件，安全默认拒绝
                if (!settled) {
                  settle(false);
                }
              })
              .catch(() => {
                settle(false);
              });
          });
        }
      });
    }
  };
}
