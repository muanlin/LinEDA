/**
 * LinEDA - 独立弹窗选择器插件 (dialog-selector)
 *
 * 向容器提供 DialogServiceKey，统一负责全系统居中模态弹窗的状态管理、
 * 多层导航栈、搜索过滤与选择分发。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { DialogServiceKey } from "../contracts/services.ts";
import {
  DialogSelectorController,
  filterDialogItems,
  stepSelectableDialogIndex
} from "../ui/dialog-controller.ts";

export { DialogSelectorController, filterDialogItems, stepSelectableDialogIndex };

export function createDialogSelectorPlugin(): PluginDefinition {
  return {
    id: "dialog-selector",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [DialogServiceKey],

    activate(ctx) {
      const controller = new DialogSelectorController();
      ctx.provide(DialogServiceKey, controller);

      ctx.on("session:active-deleted", () => {
        controller.closeModal();
      });

      ctx.onDispose(() => {
        controller.dispose();
      });
    }
  };
}
