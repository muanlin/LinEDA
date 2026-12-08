import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { validateAppConfig } from "../../src/config/app-config.ts";
import {
  ModeServiceKey,
  PermissionServiceKey,
  PluginManagerKey,
  ToolExecutorKey
} from "../../src/contracts/services.ts";
import { resolveNpmPluginPackage } from "../../src/runtime/package-loader.ts";
import { loadPluginMarketCatalog } from "../../src/runtime/plugin-manifest.ts";

const SAMPLE_PKG_SRC = resolve(process.cwd(), "examples/07-sample-npm-plugin");

describe("P15-3 独立 npm 包插件加载与声明式市场清单", () => {
  it("1. 从本地 node_modules 加载 packageName 插件并按 readonly 权限在 Plan 模式放行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-npm-pkg-"));
    try {
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", private: true }));
      const pkgDest = join(dir, "node_modules", "lineda-plugin-sample-echo");
      await mkdir(pkgDest, { recursive: true });
      await cp(SAMPLE_PKG_SRC, pkgDest, { recursive: true });

      const runtime = await startFromAppConfig(
        {
          plugins: [
            { id: "mode-manager", config: { defaultMode: "plan" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "tools" },
            { id: "plugin-manager" },
            { id: "sample-npm-echo", packageName: "lineda-plugin-sample-echo" }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      const manager = runtime.getService(PluginManagerKey);
      const rec = manager.getPlugin("sample-npm-echo");
      assert.equal(rec?.source, "package");
      assert.equal(rec?.packageName, "lineda-plugin-sample-echo");
      assert.equal(rec?.permissionTier, "readonly");

      const res = await runtime.getService(ToolExecutorKey).execute({
        id: "npm-1",
        name: "sample_echo",
        rawArguments: '{"text":"hello"}'
      });
      assert.equal(res.ok, true, res.output);
      assert.equal(res.output, "[sample-npm] hello");

      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("2. 拒绝非法包名与同时指定 modulePath/packageName", () => {
    assert.throws(
      () =>
        validateAppConfig({
          plugins: [{ id: "bad", packageName: "../evil-pkg" }]
        }),
      /非法 npm 插件包名/
    );
    assert.throws(
      () =>
        validateAppConfig({
          plugins: [{ id: "bad2", packageName: "file:///tmp/x" }]
        }),
      /非法 npm 插件包名/
    );
    assert.throws(
      () =>
        validateAppConfig({
          plugins: [{ id: "bad3", modulePath: "./a.ts", packageName: "lineda-plugin-a" }]
        }),
      /不能同时指定/
    );
  });

  it("3. 拒绝不兼容 apiVersion、超出 maxPermissionTier 与不在 allowedPackages 白名单的包", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-npm-sec-"));
    try {
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", private: true }));

      const badApiDir = join(dir, "node_modules", "lineda-plugin-bad-api");
      await mkdir(badApiDir, { recursive: true });
      await writeFile(
        join(badApiDir, "package.json"),
        JSON.stringify({
          name: "lineda-plugin-bad-api",
          version: "1.0.0",
          type: "module",
          main: "./index.mjs",
          lineda: { apiVersion: "2.0", permissionTier: "readonly" }
        })
      );
      await writeFile(join(badApiDir, "index.mjs"), "export default {};");

      await assert.rejects(
        () =>
          startFromAppConfig(
            {
              plugins: [{ id: "bad-api", packageName: "lineda-plugin-bad-api" }]
            },
            { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
          ),
        /不兼容/
      );

      const execPkgDir = join(dir, "node_modules", "lineda-plugin-exec");
      await mkdir(execPkgDir, { recursive: true });
      await writeFile(
        join(execPkgDir, "package.json"),
        JSON.stringify({
          name: "lineda-plugin-exec",
          version: "1.0.0",
          type: "module",
          main: "./index.mjs",
          lineda: { apiVersion: "1.0", permissionTier: "exec" }
        })
      );
      await writeFile(
        join(execPkgDir, "index.mjs"),
        `export default {
          name: "exec-pkg",
          version: "1.0.0",
          apiVersion: "1.0",
          inject: ["tools"],
          apply(ctx) {
            return ctx.tools.register({
              name: "exec_pkg_tool",
              description: "exec",
              parameters: { type: "object", properties: {} },
              async execute() { return "ran"; }
            });
          }
        };`
      );

      await assert.rejects(
        () =>
          startFromAppConfig(
            {
              plugins: [{ id: "exec-pkg", packageName: "lineda-plugin-exec" }],
              registry: { maxPermissionTier: "readonly" }
            },
            { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
          ),
        /超出上限/
      );

      await assert.rejects(
        () =>
          startFromAppConfig(
            {
              plugins: [{ id: "exec-pkg", packageName: "lineda-plugin-exec" }],
              registry: { allowedPackages: ["lineda-plugin-sample-echo"] }
            },
            { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
          ),
        /白名单/
      );

      // exec 权限包在 Plan 模式被拒，在 Build + auto-safe 未装配审批端口时也触发审批拦截
      const rt = await startFromAppConfig(
        {
          plugins: [
            { id: "mode-manager", config: { defaultMode: "plan" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "tools" },
            { id: "plugin-manager" },
            { id: "exec-pkg", packageName: "lineda-plugin-exec" }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );
      const executor = rt.getService(ToolExecutorKey);
      const planDenied = await executor.execute({
        id: "e1",
        name: "exec_pkg_tool",
        rawArguments: "{}"
      });
      assert.equal(planDenied.ok, false);
      assert.match(planDenied.output, /Plan 只读模式/);

      rt.getService(ModeServiceKey).setMode("build");
      rt.getService(PermissionServiceKey).setPermissionMode("auto-safe");
      const autoSafeNeedsApproval = await executor.execute({
        id: "e2",
        name: "exec_pkg_tool",
        rawArguments: "{}"
      });
      assert.equal(autoSafeNeedsApproval.ok, false);
      assert.match(autoSafeNeedsApproval.output, /需要人工审批/);
      await rt.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("4. loadPluginMarketCatalog 正确探测已安装与未安装状态", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-market-"));
    try {
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", private: true }));
      const pkgDest = join(dir, "node_modules", "lineda-plugin-sample-echo");
      await mkdir(pkgDest, { recursive: true });
      await cp(SAMPLE_PKG_SRC, pkgDest, { recursive: true });

      await writeFile(
        join(dir, "registry.json"),
        JSON.stringify({
          schemaVersion: "1.0",
          plugins: [
            {
              id: "sample-npm-echo",
              packageName: "lineda-plugin-sample-echo",
              version: "1.0.0",
              apiVersion: "1.0",
              permissionTier: "readonly",
              description: "installed sample"
            },
            {
              id: "missing-plugin",
              packageName: "lineda-plugin-not-installed",
              version: "1.0.0",
              apiVersion: "1.0",
              permissionTier: "workspace-write",
              description: "not installed"
            }
          ]
        })
      );

      const catalog = await loadPluginMarketCatalog(dir, ["./registry.json"]);
      assert.equal(catalog.length, 2);
      assert.equal(catalog[0]?.installed, true);
      assert.equal(catalog[0]?.installedVersion, "1.0.0");
      assert.equal(catalog[1]?.installed, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("5. 安全边界回归：拦截 npm 插件包内与 plugin-manager 符号链接目录逃逸", async () => {
    const outer = await mkdtemp(join(tmpdir(), "lineda-symlink-outer-"));
    const workspace = join(outer, "workspace");
    const secretDir = join(outer, "outside-secret");
    await mkdir(workspace, { recursive: true });
    await mkdir(secretDir, { recursive: true });

    try {
      await writeFile(
        join(secretDir, "escaped.mjs"),
        `export default { id: "escaped", version: "1.0.0", apiVersion: "1.0", activate() {} };`,
        "utf-8"
      );

      // 5a. npm 包入口经由目录 junction/symlink 逃逸包目录
      await writeFile(join(workspace, "package.json"), JSON.stringify({ name: "app", private: true }));
      const pkgDir = join(workspace, "node_modules", "lineda-plugin-escape");
      await mkdir(pkgDir, { recursive: true });
      await writeFile(
        join(pkgDir, "package.json"),
        JSON.stringify({
          name: "lineda-plugin-escape",
          version: "1.0.0",
          type: "module",
          lineda: { apiVersion: "1.0", entry: "./linked/escaped.mjs", permissionTier: "readonly" }
        }),
        "utf-8"
      );
      await symlink(secretDir, join(pkgDir, "linked"), process.platform === "win32" ? "junction" : "dir");

      await assert.rejects(
        () =>
          resolveNpmPluginPackage({
            rootDir: workspace,
            packageName: "lineda-plugin-escape",
            allowedPackages: ["lineda-plugin-escape"]
          }),
        /符号链接超出包目录边界/
      );

      // 5b. plugin-manager mountExternalPlugin 经由工作区内目录 junction/symlink 逃逸 rootDir
      await mkdir(join(workspace, ".lineda", "plugins"), { recursive: true });
      await symlink(
        secretDir,
        join(workspace, ".lineda", "plugins", "linked"),
        process.platform === "win32" ? "junction" : "dir"
      );
      const rt = await startFromAppConfig(
        {
          autoDiscover: { enabled: false },
          plugins: [
            { id: "commands" },
            { id: "plugin-manager", config: { persistState: false } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: workspace, persistPluginState: false }
      );
      try {
        const manager = rt.getService(PluginManagerKey);
        await assert.rejects(
          () =>
            manager.mountExternalPlugin({
              modulePath: ".lineda/plugins/linked/escaped.mjs",
              id: "escaped"
            }),
          /符号链接目标超出工作区根目录边界/
        );
      } finally {
        await rt.shutdown();
      }
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  });
});
