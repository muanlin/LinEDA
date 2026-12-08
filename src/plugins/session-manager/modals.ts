/**
 * LinEDA - session-manager 弹窗视图构建器
 */

import { resolve } from "node:path";
import type { ChatMessage } from "../../contracts/model.ts";
import type {
  DialogOption,
  DialogService,
  SessionManager,
  SessionSummary
} from "../../contracts/services.ts";

export function toSessionModalOptions(list: readonly SessionSummary[]): DialogOption[] {
  return list.map((item) => ({
    id: item.sessionId,
    label: item.sessionId,
    badge: item.active ? "*" : undefined,
    description: `(${item.messageCount} 条) ${item.preview}`
  }));
}

export function openActiveDeleteConfirmModal(
  dialog: DialogService | undefined,
  manager: SessionManager,
  targetId: string,
  usePush: boolean,
  onFinished?: (confirmed: boolean) => void
): void {
  if (!dialog) {
    onFinished?.(false);
    return;
  }
  let settled = false;
  const finish = (confirmed: boolean): void => {
    if (settled) {
      return;
    }
    settled = true;
    onFinished?.(confirmed);
  };
  const spec = {
    title: "⚠️ 确认删除当前活跃会话",
    subtitle: `将永久删除 '${targetId}'、打断当前输出、重置所有工具状态并返回欢迎页`,
    items: [
      {
        id: "confirm",
        label: "确认删除并重置",
        description: "永久删除当前会话记录，清空工具/任务状态并刷新欢迎页"
      },
      {
        id: "cancel",
        label: "取消",
        description: usePush ? "返回会话列表" : "保留当前会话"
      }
    ],
    footerHint: "↑/↓ 选择 · Enter 确认 · Esc 取消",
    onSelect: async (choice: DialogOption) => {
      if (choice.id === "confirm") {
        finish(true);
        dialog.closeModal();
        await manager.deleteActiveSession!();
        return;
      }
      finish(false);
      if (usePush && dialog.popModal) {
        dialog.popModal();
      } else {
        dialog.closeModal();
      }
    },
    onClose: () => {
      finish(false);
    }
  };
  if (usePush && dialog.pushModal) {
    dialog.pushModal(spec);
  } else {
    dialog.openModal(spec);
  }
}

export async function openSessionListModal(
  dialog: DialogService | undefined,
  manager: SessionManager,
  exportDir: string,
  initialQuery = "",
  statusMessage?: string
): Promise<void> {
  if (!dialog) {
    return;
  }
  const list = await manager.listSessions();
  dialog.openModal({
    title: "Search sessions",
    subtitle: `Sessions (${list.length})`,
    searchable: true,
    initialQuery,
    items: toSessionModalOptions(list),
    statusMessage,
    actions: [
      { key: "switch", label: "enter switch" },
      { key: "export", label: "ctrl+e export" },
      { key: "delete", label: "del delete" }
    ],
    onSelect: async (item) => {
      await manager.switchSession(item.id);
      dialog.closeModal();
    },
    onAction: async (actionKey, item) => {
      try {
        if (actionKey === "switch") {
          await manager.switchSession(item.id);
          dialog.closeModal();
          return;
        }
        if (actionKey === "export") {
          const outPath = resolve(exportDir, `${item.id}.md`);
          const res = await manager.exportSession({
            sessionId: item.id,
            format: "md",
            outputPath: outPath
          });
          dialog.updateModal({
            statusMessage: `✓ 已导出 '${res.sessionId}' -> ${res.outputPath}`
          });
          return;
        }
        if (actionKey === "delete") {
          if (item.id === manager.getCurrentSessionId()) {
            openActiveDeleteConfirmModal(dialog, manager, item.id, true);
            return;
          }
          await manager.deleteSession(item.id);
          const updated = await manager.listSessions();
          dialog.updateModal({
            subtitle: `共 ${updated.length} 个会话`,
            items: toSessionModalOptions(updated),
            statusMessage: `✓ 已删除会话 '${item.id}'`
          });
        }
      } catch (err: unknown) {
        dialog.updateModal({
          statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }
  });
}

export function openForkNodeModal(
  dialog: DialogService | undefined,
  manager: SessionManager,
  history: readonly ChatMessage[],
  statusMessage?: string
): void {
  if (!dialog) {
    return;
  }
  const items: DialogOption[] = [];
  for (let idx = history.length - 1; idx >= 0; idx -= 1) {
    const msg = history[idx]!;
    if (msg.role === "system") {
      continue;
    }
    const singleLine = msg.content.replace(/\r?\n/g, " ").trim();
    const summary =
      singleLine.length > 52
        ? `${singleLine.slice(0, 49)}...`
        : singleLine || (msg.toolCalls ? `(调用 ${msg.toolCalls.length} 个工具)` : "(空)");
    items.push({
      id: String(idx),
      label: `#${idx} [${msg.role}] ${summary}`,
      badge: idx === history.length - 1 ? "最新" : undefined
    });
  }
  if (items.length === 0) {
    dialog.openModal({
      title: "分叉会话 (Fork)",
      subtitle: `当前会话 '${manager.getCurrentSessionId()}' 暂无可分叉的对话节点`,
      lines: ["请先发送至少一条消息后再执行 /fork。"],
      footerHint: "Esc 关闭"
    });
    return;
  }
  dialog.openModal({
    title: "分叉会话 (Fork)",
    subtitle: `源会话: ${manager.getCurrentSessionId()} · 选择分叉节点 (Append-only)`,
    searchable: true,
    items,
    statusMessage,
    footerHint: "↑/↓ 选择节点 · Enter 从该节点分叉并切换 · Esc 取消",
    onSelect: async (item) => {
      try {
        const upToIndex = Number(item.id);
        await manager.forkSession!({ upToIndex });
        dialog.closeModal();
      } catch (err: unknown) {
        dialog.updateModal({
          statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }
  });
}
