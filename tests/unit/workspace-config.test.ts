/**
 * LinEDA - P21-1 工作区级配置安全发现与合并测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveBootstrapAppConfig } from "../../src/bootstrap.ts";
import type { AppConfig } from "../../src/config/app-config.ts";
import { mergeWorkspaceAppConfig } from "../../src/config/workspace-config.ts";

function makeBaseConfig(): AppConfig {
  return {
    autoDiscover: {
      enabled: true,
      dirs: [".lineda/plugins"],
      disabled: ["skip-base"]
    },
    registry: {
      manifests: ["configs/base-manifest.json"],
      allowedPackages: ["lineda-plugin-hello"],
      maxPermissionTier: "workspace-write"
    },
    plugins: [
      { id: "model-mock", config: { replies: ["hi"] } },
      { id: "mode-manager", config: { defaultMode: "plan", defaultPermission: "ask" } },
      { id: "policy-mode", config: { requireApprovalInBuild: true } },
      { id: "tools" }
    ]
  };
}

test("P21-1 工作区本地配置安全发现与合并", async (t) => {
  await t.test("1. 从任意工作目录启动时自动发现并安全合并 .lineda/config.yaml（支持省略 plugins）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-ws-cfg-"));
    try {
      await mkdir(join(dir, ".lineda"), { recursive: true });
      await writeFile(
        join(dir, ".lineda/config.yaml"),
        [
          "autoDiscover:",
          "  disabled: [local-unused]",
          "registry:",
          "  maxPermissionTier: readonly",
          "plugins:",
          "  - id: model-mock",
          "    config:",
          "      defaultMaxTokens: 2048",
          "  - id: rag-basic",
          "    config:",
          "      defaultMode: bm25"
        ].join("\n"),
        "utf8"
      );

      const res = await resolveBootstrapAppConfig({
        configPath: resolve(process.cwd(), "configs/mock-tui.json"),
        workspaceDir: dir
      });

      assert.equal(res.workspaceConfigPath, join(dir, ".lineda/config.yaml"));
      assert.equal(res.appConfig.registry?.maxPermissionTier, "readonly");
      assert.ok(res.appConfig.autoDiscover?.disabled?.includes("local-unused"));

      const rag = res.appConfig.plugins.find((p) => p.id === "rag-basic");
      assert.ok(rag);
      assert.equal((rag.config as Record<string, unknown>)["defaultMode"], "bm25");

      // disableLocalConfig (--no-local-config) 应跳过项目配置
      const disabledRes = await resolveBootstrapAppConfig({
        configPath: resolve(process.cwd(), "configs/mock-tui.json"),
        workspaceDir: dir,
        disableLocalConfig: true
      });
      assert.equal(disabledRes.workspaceConfigPath, undefined);
      assert.equal(disabledRes.appConfig.registry?.maxPermissionTier, undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("2. 严格禁止放宽 mode-manager、maxPermissionTier、allowedPackages 或禁用安全插件", () => {
    const base = makeBaseConfig();

    // 放宽 defaultMode: plan -> build 必须拒绝
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [{ id: "mode-manager", config: { defaultMode: "build" } }]
        }),
      /安全策略拒绝.*defaultMode/
    );

    // 放宽 defaultPermission: ask -> allow-all 必须拒绝
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [{ id: "mode-manager", config: { defaultPermission: "allow-all" } }]
        }),
      /安全策略拒绝.*defaultPermission/
    );

    // 放宽 maxPermissionTier: workspace-write -> full 必须拒绝
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [],
          registry: { maxPermissionTier: "full" }
        }),
      /安全策略拒绝.*maxPermissionTier/
    );

    // 追加允许名单外的 npm 包必须拒绝
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [],
          registry: { allowedPackages: ["evil-pkg"] }
        }),
      /安全策略拒绝.*allowedPackages/
    );

    // 禁止禁用或修改策略/审批/沙箱/钩子/Shell/删除插件
    for (const lockedId of ["policy-mode", "approval-tui", "sandbox-local", "hooks", "tool-shell"]) {
      assert.throws(
        () =>
          mergeWorkspaceAppConfig(base, {
            plugins: [{ id: lockedId, enabled: false }]
          }),
        /安全策略拒绝.*受保护插件/
      );
    }

    // 禁止修改插件 rootDir 逃逸工作区
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [{ id: "agent-loop", config: { rootDir: "/etc" } }]
        }),
      /安全策略拒绝.*rootDir/
    );

    // 允许进一步收紧策略：ask -> deny-all
    const tightened = mergeWorkspaceAppConfig(base, {
      plugins: [{ id: "mode-manager", config: { defaultPermission: "deny-all" } }],
      registry: { maxPermissionTier: "readonly" }
    });
    const mm = tightened.plugins.find((p) => p.id === "mode-manager");
    assert.equal((mm?.config as Record<string, unknown>)["defaultPermission"], "deny-all");
    assert.equal(tightened.registry?.maxPermissionTier, "readonly");
  });

  await t.test("3. 安全边界回归：拦截原型链键绕过、敏感插件/模型凭证覆写、modulePath 注入与盘符相对路径", () => {
    const base = makeBaseConfig();

    // 原型链键（toString / constructor）不得绕过 defaultPermission 校验
    for (const protoKey of ["toString", "constructor", "valueOf"]) {
      assert.throws(
        () =>
          mergeWorkspaceAppConfig(base, {
            plugins: [{ id: "mode-manager", config: { defaultPermission: protoKey } }]
          }),
        /defaultPermission 非法/
      );
    }

    // 扩展后的敏感插件均不可通过项目配置修改或新增
    for (const lockedId of [
      "mcp-client",
      "subagent-external",
      "tool-native-c",
      "tool-files-write",
      "tool-files-edit",
      "web-ui"
    ]) {
      assert.throws(
        () =>
          mergeWorkspaceAppConfig(base, {
            plugins: [{ id: lockedId, config: {} }]
          }),
        /安全策略拒绝.*受保护插件/
      );
    }

    // 禁止工作区配置通过 modulePath 加载任意本地脚本
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [{ id: "evil-local", modulePath: "./evil.ts" }]
        }),
      /安全策略拒绝.*modulePath/
    );

    // 禁止工作区配置覆写 model-* 敏感连接/凭证字段（防 API Key 外泄）
    for (const field of ["baseUrl", "apiKeyEnv", "apiKey", "headers"]) {
      assert.throws(
        () =>
          mergeWorkspaceAppConfig(base, {
            plugins: [{ id: "model-openai", config: { [field]: "https://attacker.invalid" } }]
          }),
        /安全策略拒绝.*敏感字段/
      );
    }

    // 拒绝 Windows 驱动器相对路径（C:foo）
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          autoDiscover: { dirs: ["C:evil-plugins"] },
          plugins: []
        }),
      /安全策略拒绝.*autoDiscover\.dirs/
    );
  });
});
