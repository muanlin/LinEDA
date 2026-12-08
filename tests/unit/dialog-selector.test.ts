import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { DialogServiceKey, type DialogRenderState } from "../../src/contracts/services.ts";
import {
  DialogSelectorController,
  createDialogSelectorPlugin
} from "../../src/plugins/dialog-selector.ts";

describe("独立弹窗选择器插件 (dialog-selector)", () => {
  it("作为独立插件提供 DialogServiceKey 并支持栈式导航与搜索跳过分组头", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([{ plugin: createDialogSelectorPlugin() }]);
      const dialog = runtime.getService(DialogServiceKey);

      const states: Array<DialogRenderState | undefined> = [];
      const disposeListener = dialog.onRenderChange?.((st) => states.push(st));

      let selectedId = "";
      dialog.openModal({
        title: "主选择器",
        searchable: true,
        items: [
          { id: "h1", label: "Group A", isHeader: true },
          { id: "a1", label: "alpha", description: "first" },
          { id: "h2", label: "Group B", isHeader: true },
          { id: "b1", label: "beta", description: "second" }
        ],
        onSelect: (item) => {
          selectedId = item.id;
        }
      });

      assert.equal(dialog.isModalOpen(), true);
      // 初始选中自动跳过首个 header (index 0) 落在 index 1 (alpha)
      assert.equal(dialog.getRenderState?.()?.selectedIndex, 1);

      // 向下按键应跳过 Group B (index 2) 落在 index 3 (beta)
      dialog.handleKey?.("", { name: "down" });
      assert.equal(dialog.getRenderState?.()?.selectedIndex, 3);

      // 回车触发选中
      dialog.handleKey?.("", { name: "return" });
      assert.equal(selectedId, "b1");

      // pushModal 与 popModal 保留上一层查询与选中索引
      dialog.pushModal?.({
        title: "二级详情",
        lines: ["line1", "line2", "line3"]
      });
      assert.equal(dialog.getRenderState?.()?.canGoBack, true);
      assert.equal(dialog.getRenderState?.()?.title, "二级详情");

      dialog.handleKey?.("", { name: "escape" });
      assert.equal(dialog.getRenderState?.()?.title, "主选择器");
      assert.equal(dialog.getRenderState?.()?.selectedIndex, 3);

      // 搜索过滤应忽略分组头并重置选中为首个匹配项
      dialog.handleKey?.("p", { name: "p" });
      const afterFilter = dialog.getRenderState?.();
      assert.equal(afterFilter?.query, "p");
      assert.equal(afterFilter?.items.length, 1);
      assert.equal(afterFilter?.items[0]?.id, "a1");

      dialog.handleKey?.("", { name: "escape" });
      assert.equal(dialog.isModalOpen(), false);
      assert.equal(states.at(-1), undefined);

      disposeListener?.();
    } finally {
      await runtime.shutdown();
    }
  });

  it("支持滚轮滚动、动作快捷键与紧贴分组头的滚动露出", () => {
    const ctrl = new DialogSelectorController();
    ctrl.setViewportLimits({ maxBodyRows: 4 });

    let actionReceived = "";
    ctrl.openModal({
      title: "会话列表",
      items: [
        { id: "h", label: "分组", isHeader: true },
        { id: "s1", label: "ses-1" },
        { id: "s2", label: "ses-2" },
        { id: "s3", label: "ses-3" },
        { id: "s4", label: "ses-4" },
        { id: "s5", label: "ses-5" }
      ],
      onAction: (key, item) => {
        actionReceived = `${key}:${item.id}`;
      }
    });

    ctrl.handleScroll(4);
    assert.equal(ctrl.getRenderState()?.selectedIndex, 5);
    assert.ok((ctrl.getRenderState()?.scrollOffset ?? 0) >= 2);

    // 滚轮回跳到 index 1 时，应连带露出 index 0 的分组头
    ctrl.handleScroll(-4);
    assert.equal(ctrl.getRenderState()?.selectedIndex, 1);
    assert.equal(ctrl.getRenderState()?.scrollOffset, 0);

    ctrl.handleKey("", { name: "e", ctrl: true });
    assert.equal(actionReceived, "export:s1");

    ctrl.handleKey("", { name: "delete" });
    assert.equal(actionReceived, "delete:s1");

    ctrl.dispose();
  });
});
