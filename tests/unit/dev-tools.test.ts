import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  ApprovalPortKey,
  CommandRegistryKey,
  PolicyServiceKey,
  TaskPlanServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type ApprovalRequest,
  type SlashCommandIo
} from "../../src/contracts/services.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createFilesEditToolPlugin } from "../../src/plugins/tool-files-edit.ts";
import { createFilesWriteToolPlugin } from "../../src/plugins/tool-files-write.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createTaskPlanPlugin } from "../../src/plugins/task-plan.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createGlobTool, createGrepTool } from "../../src/tools/code-search.ts";
import { createEditFileTool } from "../../src/tools/files-edit.ts";

describe("P11-2 edit_file 与 grep / glob 开发者工具", () => {
  it("edit_file 支持唯一性校验、replaceAll、CRLF 保留、行号/Diff 输出与路径越界拦截", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-edit-"));
    try {
      await writeFile(
        join(dir, "sample.ts"),
        "const a = 1;\nconst target = 'old';\nconst b = 2;\n",
        "utf-8"
      );
      await writeFile(join(dir, ".env"), "SECRET=123\n", "utf-8");

      const edit = createEditFileTool({ rootDir: dir });

      // 1. 正常唯一替换
      const res = await edit.execute({
        path: "sample.ts",
        target: "const target = 'old';",
        replacement: "const target = 'new';"
      });
      assert.ok(res.includes("L2"));
      assert.ok(res.includes("- const target = 'old';"));
      assert.ok(res.includes("+ const target = 'new';"));
      assert.equal(
        await readFile(join(dir, "sample.ts"), "utf-8"),
        "const a = 1;\nconst target = 'new';\nconst b = 2;\n"
      );

      // 2. 不存在的 target 应报错
      await assert.rejects(
        () => edit.execute({ path: "sample.ts", target: "not_exists", replacement: "x" }),
        /未在目标文件中找到匹配/
      );

      // 3. 重复匹配默认拒绝，传 replaceAll=true 后全量替换
      await writeFile(join(dir, "dup.txt"), "foo\nbar\nfoo\n", "utf-8");
      await assert.rejects(
        () => edit.execute({ path: "dup.txt", target: "foo", replacement: "baz" }),
        /出现 2 次/
      );
      const resAll = await edit.execute({
        path: "dup.txt",
        target: "foo",
        replacement: "baz",
        replaceAll: true
      });
      assert.ok(resAll.includes("替换 2 处"));
      assert.equal(await readFile(join(dir, "dup.txt"), "utf-8"), "baz\nbar\nbaz\n");

      // 4. CRLF 兼容并保留原有 CRLF 换行
      await writeFile(join(dir, "win.txt"), "line1\r\nline2\r\nline3\r\n", "utf-8");
      await edit.execute({
        path: "win.txt",
        target: "line1\nline2",
        replacement: "line1\nLINE2"
      });
      assert.equal(await readFile(join(dir, "win.txt"), "utf-8"), "line1\r\nLINE2\r\nline3\r\n");

      // 5. 路径越界与 .env 拦截
      await assert.rejects(
        () => edit.execute({ path: "../outside.txt", target: "a", replacement: "b" }),
        /权限拒绝/
      );
      await assert.rejects(
        () => edit.execute({ path: ".env", target: "123", replacement: "456" }),
        /敏感路径/
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("glob 与 grep 支持模式检索、正则/字面量搜索、忽略敏感目录及非法正则防御", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-search-"));
    try {
      await mkdir(join(dir, "src", "utils"), { recursive: true });
      await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
      await writeFile(join(dir, "README.md"), "# LinEDA\nhello world\n", "utf-8");
      await writeFile(
        join(dir, "src", "index.ts"),
        "export function main() {\n  return 'Hello';\n}\n",
        "utf-8"
      );
      await writeFile(
        join(dir, "src", "utils", "math.ts"),
        "export const add = (a: number, b: number) => a + b;\n// TODO: optimize [a+b]\n",
        "utf-8"
      );
      await writeFile(join(dir, "src", "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
      await writeFile(join(dir, "node_modules", "pkg", "index.js"), "hello", "utf-8");
      await writeFile(join(dir, ".env"), "API_KEY=hello", "utf-8");

      const globTool = createGlobTool({ rootDir: dir });
      const grepTool = createGrepTool({ rootDir: dir });

      // 1. glob 匹配 **/*.ts，自动跳过 node_modules 与 .env
      const tsFiles = await globTool.execute({ pattern: "**/*.ts" });
      assert.ok(tsFiles.includes("src/index.ts"));
      assert.ok(tsFiles.includes("src/utils/math.ts"));
      assert.ok(!tsFiles.includes("node_modules"));
      assert.ok(!tsFiles.includes(".env"));

      // 2. grep 忽略大小写 + glob 过滤 + 跳过二进制与 .env
      const grepRes = await grepTool.execute({
        pattern: "hello",
        caseSensitive: false,
        glob: "**/*.ts"
      });
      assert.equal(grepRes, "src/index.ts:2:   return 'Hello';");

      // 3. grep 字面量模式搜索特殊正则字符 [a+b]
      const litRes = await grepTool.execute({
        pattern: "[a+b]",
        literal: true
      });
      assert.ok(litRes.includes("src/utils/math.ts:2:"));

      // 4. 非法正则抛出明确校验错误
      await assert.rejects(
        () => grepTool.execute({ pattern: "[unclosed" }),
        /无效正则表达式/
      );

      // 5. 越界与敏感路径拦截
      await assert.rejects(() => globTool.execute({ pattern: "*", path: ".." }), /权限拒绝/);
      await assert.rejects(() => grepTool.execute({ pattern: "API", path: ".env" }), /敏感路径/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("policy-mode 放行 Plan 模式下的 glob/grep，并在 ask 模式下为 edit_file 生成 Diff 审批预览", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-policy-edit-"));
    const prevCwd = process.cwd();
    try {
      await writeFile(join(dir, "demo.ts"), "const v = 1;\n", "utf-8");
      process.chdir(dir);

      const captured: ApprovalRequest[] = [];
      const mockApprovalPlugin: PluginDefinition = {
        id: "test-approval-capture",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        provides: [ApprovalPortKey],
        activate(ctx) {
          ctx.provide(ApprovalPortKey, {
            async requestApproval(req) {
              captured.push(req);
              return true;
            }
          });
        }
      };

      const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      await runtime.startAll([
        {
          plugin: createModeManagerPlugin(),
          config: { defaultMode: "plan", defaultPermission: "ask" }
        },
        { plugin: mockApprovalPlugin },
        { plugin: createModePolicyPlugin() }
      ]);

      const mode = runtime.getService(
        (await import("../../src/contracts/services.ts")).ModeServiceKey
      );
      const policy = runtime.getService(PolicyServiceKey);

      assert.equal((await policy.evaluate("glob", { pattern: "*.ts" })).decision, "allow");
      assert.equal((await policy.evaluate("grep", { pattern: "const" })).decision, "allow");
      assert.equal(
        (await policy.evaluate("edit_file", { path: "demo.ts", target: "1", replacement: "2" }))
          .decision,
        "deny"
      );

      mode.setMode("build");
      const buildEval = await policy.evaluate("edit_file", {
        path: "demo.ts",
        target: "const v = 1;",
        replacement: "const v = 2;"
      });
      assert.equal(buildEval.decision, "allow");
      assert.equal(captured.length, 1);
      assert.ok(captured[0]!.diffLines?.includes("- const v = 1;"));
      assert.ok(captured[0]!.diffLines?.includes("+ const v = 2;"));

      await runtime.shutdown();
    } finally {
      process.chdir(prevCwd);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("configs/build-tui.json 自动装配 edit_file、glob 与 grep 工具", async () => {
    const raw = await readFile("configs/build-tui.json", "utf-8");
    const runtime = await startFromAppConfig(JSON.parse(raw), {
      includeCli: false,
      silentLogger: true
    });
    const names = runtime
      .getService(ToolRegistryKey)
      .list()
      .map((t) => t.name);
    assert.ok(names.includes("edit_file"));
    assert.ok(names.includes("glob"));
    assert.ok(names.includes("grep"));
    assert.ok(names.includes("update_plan"));
    assert.ok(runtime.hasService(TaskPlanServiceKey));
    await runtime.shutdown();
  });

  it("task-plan 插件支持 update_plan、/tasks、write_file/edit_file 变更追踪与会话切换清理", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-task-plan-"));
    try {
      let busEmit: (<T>(event: string, payload: T) => Promise<void>) | undefined;
      const busProbe: PluginDefinition = {
        id: "test-plan-bus",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        activate(ctx) {
          busEmit = (ev, payload) => ctx.emit(ev, payload);
        }
      };

      const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      await runtime.startAll([
        { plugin: createCommandsPlugin() },
        { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "allow-all" } },
        { plugin: createModePolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createTaskPlanPlugin() },
        { plugin: createFilesWriteToolPlugin(), config: { rootDir: dir } },
        { plugin: createFilesEditToolPlugin(), config: { rootDir: dir } },
        { plugin: busProbe }
      ]);

      const taskPlan = runtime.getService(TaskPlanServiceKey);
      const executor = runtime.getService(ToolExecutorKey);
      const commands = runtime.getService(CommandRegistryKey);

      const planSnapshots: number[] = [];
      const fileChangeCounts: number[] = [];
      const disposePlan = taskPlan.onPlanChange((p) => planSnapshots.push(p.steps.length));
      const disposeFiles = taskPlan.onFileChanges((c) => fileChangeCounts.push(c.length));

      // 1. update_plan 工具调用（Plan / Build 均可）
      const planRes = await executor.execute({
        id: "c1",
        name: "update_plan",
        rawArguments: JSON.stringify({
          goal: "实现用户认证",
          steps: [
            { title: "编写 auth.ts", status: "in_progress", preview: "新增校验函数" },
            { title: "补充单元测试", status: "pending" }
          ]
        })
      });
      assert.equal(planRes.ok, true);
      assert.ok(planRes.output.includes("0/2 完成"));
      assert.equal(taskPlan.getPlan().goal, "实现用户认证");
      assert.deepEqual(planSnapshots, [2]);

      // 2. write_file 与 edit_file 自动记录文件 Diff 统计
      const writeRes = await executor.execute({
        id: "c2",
        name: "write_file",
        rawArguments: JSON.stringify({ path: "auth.ts", content: "export const ok = true;\n" })
      });
      assert.equal(writeRes.ok, true);

      const editRes = await executor.execute({
        id: "c3",
        name: "edit_file",
        rawArguments: JSON.stringify({
          path: "auth.ts",
          target: "export const ok = true;",
          replacement: "export const ok = false;"
        })
      });
      assert.equal(editRes.ok, true);

      const changes = taskPlan.getFileChanges();
      assert.equal(changes.length, 1);
      assert.equal(changes[0]!.path, "auth.ts");
      assert.equal(changes[0]!.kind, "edit");
      assert.equal(changes[0]!.addedLines, 1);
      assert.equal(changes[0]!.removedLines, 1);
      assert.deepEqual(fileChangeCounts, [1, 1]);

      // 3. /tasks 斜杠命令输出摘要
      const logs: string[] = [];
      const io: SlashCommandIo = {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      };
      assert.equal(await commands.execute("/tasks", dir, io), true);
      assert.ok(logs.some((l) => l.includes("实现用户认证")));
      assert.ok(logs.some((l) => l.includes("auth.ts (+1 / -1)")));

      // 4. session:switched 自动清空任务规划与文件变更记录
      await busEmit!("session:switched", { sessionId: "s2" });
      assert.equal(taskPlan.getPlan().steps.length, 0);
      assert.equal(taskPlan.getFileChanges().length, 0);

      disposePlan();
      disposeFiles();
      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
