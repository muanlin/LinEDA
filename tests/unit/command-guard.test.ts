import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  ApprovalPortKey,
  PolicyServiceKey,
  TaskPlanServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type ApprovalRequest
} from "../../src/contracts/services.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createTaskPlanPlugin } from "../../src/plugins/task-plan.ts";
import { createFilesDeleteToolPlugin } from "../../src/plugins/tool-files-delete.ts";
import { createFilesWriteToolPlugin } from "../../src/plugins/tool-files-write.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { startFromAppConfig, validateAppConfig } from "../../src/bootstrap.ts";

function createRecordingApprovalPlugin(onRequest: (req: ApprovalRequest) => boolean): PluginDefinition {
  return {
    id: "test-approval",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ApprovalPortKey],
    activate(ctx) {
      ctx.provide(ApprovalPortKey, {
        async requestApproval(request: ApprovalRequest): Promise<boolean> {
          return onRequest(request);
        }
      });
    }
  };
}

test("allow-all 模式下硬阻止未命中目录/父目录/通配符/变量展开/cd串联删除", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "lineda-guard-deny-"));
  mkdirSync(path.join(rootDir, "src"), { recursive: true });
  writeFileSync(path.join(rootDir, "src", "app.ts"), "export const x = 1;\n", "utf8");
  writeFileSync(path.join(rootDir, ".env"), "SECRET=1\n", "utf8");

  let approvalCount = 0;
  const runtime = new PluginRuntime();
  await runtime.startAll([
    { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "allow-all" } },
    { plugin: createRecordingApprovalPlugin(() => { approvalCount += 1; return true; }) },
    { plugin: createTaskPlanPlugin() },
    { plugin: createModePolicyPlugin(), config: { rootDir } },
    { plugin: createToolsPlugin() },
    { plugin: createFilesDeleteToolPlugin(), config: { rootDir } }
  ]);

  try {
    const policy = runtime.getService(PolicyServiceKey);
    const dangerousCommands = [
      "rm -rf .",
      "rm -rf ..",
      "rm -rf *",
      "rm -rf $BUILD_DIR/out",
      "cd missing && rm -rf src",
      "cd src; rm -rf app.ts",
      "rm -rf does-not-exist-dir",
      "find . -name '*.ts' -delete",
      "rm -rf .env",
      "cmd /c del .env",
      "cmd.exe /c rd /s /q ..",
      "powershell -Command \"Remove-Item -Recurse -Force .env\"",
      "pwsh -EncodedCommand ZgBvAG8A",
      "bash -c \"rm -rf .\"",
      "bash -c \"rm -rf *\"",
      "sh -c \"rm -rf /\"",
      "env bash -c \"rm -rf .\"",
      "nohup sh -c \"rm -rf /\"",
      "wsl bash -c \"rm -rf *\"",
      "timeout 5 rm -rf ."
    ];

    for (const cmd of dangerousCommands) {
      const res = await policy.evaluate("run_command", { command: cmd });
      assert.equal(res.decision, "deny", `应硬拒绝高危命令: ${cmd}`);
    }

    const dangerousToolCalls: Array<Record<string, unknown>> = [
      { paths: [".."] },
      { paths: ["src/*.ts"] },
      { paths: ["not-found-folder"], recursive: true },
      { paths: [".env"] }
    ];
    for (const args of dangerousToolCalls) {
      const res = await policy.evaluate("delete_path", args);
      assert.equal(res.decision, "deny", `应硬拒绝高危 delete_path: ${JSON.stringify(args)}`);
    }

    assert.equal(approvalCount, 0, "硬拦截场景不应进入人工弹窗");
  } finally {
    await runtime.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("allow-all 模式下自动放行本会话新建文件与中间产物删除，删既有文件仍须明确弹窗确认", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "lineda-guard-artifact-"));
  mkdirSync(path.join(rootDir, "src"), { recursive: true });
  mkdirSync(path.join(rootDir, "dist"), { recursive: true });
  writeFileSync(path.join(rootDir, "src", "existing.ts"), "export const keep = true;\n", "utf8");
  writeFileSync(path.join(rootDir, "dist", "bundle.js"), "console.log(1);\n", "utf8");

  const approvalCalls: ApprovalRequest[] = [];
  let nextApprove = false;

  const runtime = new PluginRuntime();
  await runtime.startAll([
    { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "allow-all" } },
    {
      plugin: createRecordingApprovalPlugin((req) => {
        approvalCalls.push(req);
        return nextApprove;
      })
    },
    { plugin: createTaskPlanPlugin() },
    { plugin: createModePolicyPlugin(), config: { rootDir } },
    { plugin: createToolsPlugin() },
    { plugin: createFilesWriteToolPlugin(), config: { rootDir } },
    { plugin: createFilesDeleteToolPlugin(), config: { rootDir } }
  ]);

  try {
    const executor = runtime.getService(ToolExecutorKey);
    const taskPlan = runtime.getService(TaskPlanServiceKey);

    // 1. 本会话新建文件 src/draft.ts -> 直接写入 -> 允许在 allow-all 下免弹窗删掉（重做）
    const writeNew = await executor.execute({
      id: "call-1",
      name: "write_file",
      rawArguments: JSON.stringify({ path: "src/draft.ts", content: "export const draft = 1;\n" })
    });
    assert.equal(writeNew.ok, true);
    assert.ok(taskPlan.getCreatedPaths?.().includes("src/draft.ts"));

    const deleteDraft = await executor.execute({
      id: "call-2",
      name: "delete_path",
      rawArguments: JSON.stringify({ paths: ["src/draft.ts"], reason: "重做草稿" })
    });
    assert.equal(deleteDraft.ok, true, deleteDraft.output);
    assert.equal(existsSync(path.join(rootDir, "src", "draft.ts")), false);
    assert.equal(approvalCalls.length, 0);

    // 2. 构建中间产物 dist/bundle.js -> allow-all 下免弹窗删除
    const deleteDist = await executor.execute({
      id: "call-3",
      name: "delete_path",
      rawArguments: JSON.stringify({ paths: ["dist"], recursive: true })
    });
    assert.equal(deleteDist.ok, true, deleteDist.output);
    assert.equal(existsSync(path.join(rootDir, "dist")), false);
    assert.equal(approvalCalls.length, 0);

    // 3. 覆盖写已有文件 src/existing.ts (kind="write" 而非 "create") 后尝试删除 -> 仍须弹窗确认
    const overwriteExisting = await executor.execute({
      id: "call-4",
      name: "write_file",
      rawArguments: JSON.stringify({ path: "src/existing.ts", content: "export const keep = false;\n" })
    });
    assert.equal(overwriteExisting.ok, true);

    nextApprove = false;
    const deniedDelete = await executor.execute({
      id: "call-5",
      name: "delete_path",
      rawArguments: JSON.stringify({ paths: ["src/existing.ts"] })
    });
    assert.equal(deniedDelete.ok, false);
    assert.equal(existsSync(path.join(rootDir, "src", "existing.ts")), true);
    assert.equal(approvalCalls.length, 1);
    assert.equal(approvalCalls[0]!.kind, "delete");
    assert.equal(approvalCalls[0]!.requireExplicitConfirm, true);

    // 4. 用户弹窗批准后才允许删除既有文件
    nextApprove = true;
    const approvedDelete = await executor.execute({
      id: "call-6",
      name: "delete_path",
      rawArguments: JSON.stringify({ paths: ["src/existing.ts"] })
    });
    assert.equal(approvedDelete.ok, true, approvedDelete.output);
    assert.equal(existsSync(path.join(rootDir, "src", "existing.ts")), false);
    assert.equal(approvalCalls.length, 2);
    const delRecord = taskPlan.getFileChanges().find((c) => c.path === "src/existing.ts");
    assert.equal(delRecord?.kind, "delete");
    assert.equal(delRecord?.removedLines, 1);
    assert.ok(delRecord?.diffLines.some((l) => l.includes("- export const keep = false;")));

    const badArgRes = await executor.execute({
      id: "call-7",
      name: "delete_path",
      rawArguments: JSON.stringify({ path: "src/existing.ts" })
    });
    assert.equal(badArgRes.ok, false);
    assert.match(badArgRes.output, /paths/);
  } finally {
    await runtime.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("allow-all 模式下尝试提权必须弹窗向用户申请授权", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "lineda-guard-escalate-"));
  const requests: ApprovalRequest[] = [];
  let allowEscalation = false;

  const runtime = new PluginRuntime();
  await runtime.startAll([
    { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "allow-all" } },
    {
      plugin: createRecordingApprovalPlugin((req) => {
        requests.push(req);
        return allowEscalation;
      })
    },
    { plugin: createModePolicyPlugin(), config: { rootDir } }
  ]);

  try {
    const policy = runtime.getService(PolicyServiceKey);

    const sudoDenied = await policy.evaluate("run_command", { command: "sudo npm install -g demo" });
    assert.equal(sudoDenied.decision, "deny");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.kind, "escalation");
    assert.equal(requests[0]!.requireExplicitConfirm, true);

    const envSudoDenied = await policy.evaluate("run_command", {
      command: "env sudo npm install -g demo"
    });
    assert.equal(envSudoDenied.decision, "deny");
    assert.equal(requests.length, 2);
    assert.equal(requests[1]!.kind, "escalation");

    allowEscalation = true;
    const runasAllowed = await policy.evaluate("run_command", { command: "runas /user:Administrator cmd" });
    assert.equal(runasAllowed.decision, "allow");
    assert.equal(requests.length, 3);
    assert.equal(requests[2]!.kind, "escalation");
  } finally {
    await runtime.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("delete_path 非空目录必须显式 recursive=true 且 configs/build-tui.json 默认挂载 tool-files-delete", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "lineda-guard-dir-"));
  mkdirSync(path.join(rootDir, "tmp", "nested"), { recursive: true });
  writeFileSync(path.join(rootDir, "tmp", "nested", "a.txt"), "hello\n", "utf8");

  const runtime = new PluginRuntime();
  await runtime.startAll([
    { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "allow-all" } },
    { plugin: createTaskPlanPlugin() },
    { plugin: createModePolicyPlugin(), config: { rootDir } },
    { plugin: createToolsPlugin() },
    { plugin: createFilesDeleteToolPlugin(), config: { rootDir } }
  ]);

  try {
    const executor = runtime.getService(ToolExecutorKey);
    const nonRecRes = await executor.execute({
      id: "dir-1",
      name: "delete_path",
      rawArguments: JSON.stringify({ paths: ["tmp/nested"] })
    });
    assert.equal(nonRecRes.ok, false);
    assert.match(nonRecRes.output, /recursive/);

    const recRes = await executor.execute({
      id: "dir-2",
      name: "delete_path",
      rawArguments: JSON.stringify({ paths: ["tmp/nested"], recursive: true })
    });
    assert.equal(recRes.ok, true);
    assert.equal(existsSync(path.join(rootDir, "tmp", "nested")), false);
  } finally {
    await runtime.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }

  const rawCfg = JSON.parse(readFileSync(path.resolve("configs/build-tui.json"), "utf8"));
  const cfgRuntime = await startFromAppConfig(validateAppConfig(rawCfg), {
    includeCli: false,
    silentLogger: true
  });
  try {
    const tool = cfgRuntime.getService(ToolRegistryKey).get("delete_path");
    assert.ok(tool, "configs/build-tui.json 应自动注册 delete_path 工具");
  } finally {
    await cfgRuntime.shutdown();
  }
});
