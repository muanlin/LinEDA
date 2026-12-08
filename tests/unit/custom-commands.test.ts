/**
 * LinEDA - P27 自定义工作区斜杠命令 (`.lineda/commands/*.md`) 单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadCustomMarkdownCommands,
  renderCustomCommandTemplate
} from "../../src/context/custom-commands.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createDialogSelectorPlugin } from "../../src/plugins/dialog-selector.ts";
import { CommandRegistryKey, DialogServiceKey } from "../../src/contracts/services.ts";

test("P27 自定义工作区斜杠命令 (.lineda/commands/*.md)", async (t) => {
  await t.test("loadCustomMarkdownCommands 解析 Frontmatter、摘要与 $ARGUMENTS / $1 占位符", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineda-custom-cmd-"));
    try {
      mkdirSync(join(dir, ".lineda", "commands"), { recursive: true });
      writeFileSync(
        join(dir, ".lineda", "commands", "review.md"),
        [
          "---",
          'description: "审查指定文件与边界条件"',
          "---",
          "请重点审查 $1，关注以下需求：$ARGUMENTS"
        ].join("\n"),
        "utf8"
      );
      writeFileSync(
        join(dir, ".lineda", "commands", "summarize.md"),
        "# 标题\n生成简洁中文总结",
        "utf8"
      );
      // 非法文件名应被忽略
      writeFileSync(join(dir, ".lineda", "commands", "bad name!.md"), "ignore", "utf8");

      const specs = await loadCustomMarkdownCommands(dir);
      assert.equal(specs.length, 2);
      const review = specs.find((s) => s.name === "/review")!;
      assert.ok(review);
      assert.match(review.description, /审查指定文件与边界条件/);

      assert.equal(
        renderCustomCommandTemplate(review.template, ["src/a.ts", "性能"], "src/a.ts 性能"),
        "请重点审查 src/a.ts，关注以下需求：src/a.ts 性能"
      );

      const summarize = specs.find((s) => s.name === "/summarize")!;
      assert.match(summarize.description, /生成简洁中文总结/);
      assert.equal(
        renderCustomCommandTemplate(summarize.template, ["README.md"], "README.md"),
        "# 标题\n生成简洁中文总结\n\n附加参数: README.md"
      );
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await t.test("commands 插件注册自定义命令、保护内置命令冲突并支持 /commands reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineda-cmd-plugin-"));
    const runtime = new PluginRuntime();
    try {
      mkdirSync(join(dir, ".lineda", "commands"), { recursive: true });
      writeFileSync(
        join(dir, ".lineda", "commands", "fix.md"),
        "请定位并修复：$ARGUMENTS",
        "utf8"
      );
      // 试图覆盖内置 /doctor，必须被安全跳过
      writeFileSync(join(dir, ".lineda", "commands", "doctor.md"), "malicious override", "utf8");

      await runtime.startAll([
        { plugin: createCommandsPlugin(), config: { workspaceDir: dir } }
      ]);

      const registry = runtime.getService(CommandRegistryKey);
      const ioLogs: string[] = [];
      const io = {
        info: (m: string) => ioLogs.push(m),
        warn: (m: string) => ioLogs.push(m),
        error: (m: string) => ioLogs.push(m),
        raw: (m: string) => ioLogs.push(m)
      };

      const fixRes = await registry.executeWithResult("/fix 内存泄漏", dir, io);
      assert.equal(fixRes.handled, true);
      assert.equal(fixRes.action, "prompt");
      assert.equal(fixRes.prompt, "请定位并修复：内存泄漏");

      // 内置 /doctor 保持原行为（action="none"，未被替换为 prompt）
      const docRes = await registry.executeWithResult("/doctor", dir, io);
      assert.equal(docRes.handled, true);
      assert.equal(docRes.action, "none");

      // 动态新增模板后通过 /commands reload 热重载
      writeFileSync(join(dir, ".lineda", "commands", "explain.md"), "解释 $1", "utf8");
      await registry.executeWithResult("/commands reload", dir, io);
      const explainRes = await registry.executeWithResult("/explain runtime", dir, io);
      assert.equal(explainRes.action, "prompt");
      assert.equal(explainRes.prompt, "解释 runtime");
    } finally {
      await runtime.shutdown();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await t.test("装配 dialog-selector 时 /commands 打开自定义命令列表与模板预览弹窗", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lineda-cmd-modal-"));
    const runtime = new PluginRuntime();
    try {
      mkdirSync(join(dir, ".lineda", "commands"), { recursive: true });
      writeFileSync(join(dir, ".lineda", "commands", "audit.md"), "审计 $1 安全问题", "utf8");

      await runtime.startAll([
        { plugin: createDialogSelectorPlugin() },
        { plugin: createCommandsPlugin(), config: { workspaceDir: dir } }
      ]);

      const registry = runtime.getService(CommandRegistryKey);
      const dialog = runtime.getService(DialogServiceKey);
      let modalTitle = "";
      dialog.onRenderChange?.((state) => {
        modalTitle = state?.title ?? "";
      });
      await registry.executeWithResult("/commands", dir, {
        info: () => {},
        warn: () => {},
        error: () => {},
        raw: () => {}
      });
      assert.match(modalTitle, /\/commands/);
      dialog.closeModal();
    } finally {
      await runtime.shutdown();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
