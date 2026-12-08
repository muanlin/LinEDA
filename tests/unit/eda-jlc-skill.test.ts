/**
 * 嘉立创官方 easyeda-eprj3-skill 适配插件 (eda-jlc-skill) 单元与集成测试
 *
 * 覆盖：
 * 1. 插件在 PluginRuntime 中正常挂载、提供 EdaJlcSkillServiceKey、注册 3 个工具与 /eda-skill；
 * 2. 原样读取官方 SKILL.md、docs/*.md 与 18 套官方 recipe/*.json（含 buck-5v）；
 * 3. 直接执行未改动的上游官方 scripts/recipe.js、scripts/init.js、scripts/validate.js；
 * 4. 安全边界：拦截非白名单脚本、只读入口拒绝写脚本、path-guard 拦截越界路径与目录穿越。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createEdaJlcSkillPlugin } from "../../src/plugins/eda-jlc-skill.ts";
import {
  CommandRegistryKey,
  EdaJlcSkillServiceKey,
  ToolRegistryKey
} from "../../src/sdk.ts";

describe("eda-jlc-skill 官方 Skill 适配插件", () => {
  it("1. 正常挂载提供服务、注册工具与 /eda-skill，并完整读取官方原版文档与 Recipe", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-jlc-skill-"));
    const runtime = new PluginRuntime();
    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: {} },
        { plugin: createToolsPlugin(), config: {} },
        { plugin: createCommandsPlugin(), config: {} },
        { plugin: createEdaJlcSkillPlugin(), config: { rootDir: workDir } }
      ]);

      assert.equal(runtime.hasService(EdaJlcSkillServiceKey), true);
      const skill = runtime.getService(EdaJlcSkillServiceKey);
      const tools = runtime.getService(ToolRegistryKey);
      const commands = runtime.getService(CommandRegistryKey);

      assert.ok(tools.get("eda_skill_guide"));
      assert.ok(tools.get("eda_skill_check"));
      assert.ok(tools.get("eda_skill_run"));
      assert.ok(commands.get("/eda-skill"));

      const info = await skill.getInfo();
      assert.equal(info.name, "easyeda-eprj3-skill");
      assert.ok(info.availableScripts.includes("build"));
      assert.ok(info.availableScripts.includes("eda"));
      assert.ok(info.availableScripts.includes("validate"));
      assert.ok(info.availableRecipes.includes("buck-5v"));
      assert.ok(info.availableRecipes.length >= 15);
      assert.ok(info.availableDocs.includes("ai-layout"));

      const guide = await skill.readGuide("SKILL");
      assert.equal(guide.title, "SKILL.md");
      assert.ok(guide.content.includes("EasyEDA Pro eprj3"));

      const layoutDoc = await skill.readGuide("ai-layout");
      assert.equal(layoutDoc.title, "docs/ai-layout.md");
      assert.ok(layoutDoc.content.length > 200);

      const recipes = await skill.listRecipes();
      assert.ok(recipes.some((r) => r.name === "buck-5v"));

      const buckRecipe = await skill.getRecipe("buck-5v");
      assert.equal(typeof buckRecipe, "object");
      assert.ok(Object.keys(buckRecipe).length > 0);
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("2. 直接运行未改动的上游官方脚本（recipe.js / init.js / validate.js）并正确校验输出", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-jlc-skill-run-"));
    const runtime = new PluginRuntime();
    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: {} },
        { plugin: createToolsPlugin(), config: {} },
        { plugin: createEdaJlcSkillPlugin(), config: { rootDir: workDir } }
      ]);

      const skill = runtime.getService(EdaJlcSkillServiceKey);

      // (a) 只读执行官方 recipe.js list
      const recRes = await skill.runScript({
        script: "recipe",
        args: ["list"],
        readOnlyOnly: true
      });
      assert.equal(recRes.ok, true, `recipe.js 应正常退出: stderr=${recRes.stderr}`);
      assert.ok(recRes.stdout.includes("buck-5v"));

      // (b) 写模式执行官方 init.js 创建空工程，再用官方 validate.js 只读校验
      const initRes = await skill.runScript({
        script: "init",
        args: ["--dir", "OfficialSmoke", "--name", "OfficialSmoke"],
        readOnlyOnly: false
      });
      assert.equal(initRes.ok, true, `init.js 应正常创建官方骨架: stderr=${initRes.stderr}`);

      const valRes = await skill.runScript({
        script: "validate",
        args: ["--dir", "OfficialSmoke"],
        readOnlyOnly: true
      });
      assert.equal(valRes.ok, true, `validate.js 应通过官方骨架校验: stderr=${valRes.stderr}`);
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("3. 安全边界守卫：拦截非白名单脚本、只读模式写脚本与 path-guard 目录穿越", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-jlc-skill-sec-"));
    const runtime = new PluginRuntime();
    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: {} },
        { plugin: createToolsPlugin(), config: {} },
        { plugin: createEdaJlcSkillPlugin(), config: { rootDir: workDir } }
      ]);

      const skill = runtime.getService(EdaJlcSkillServiceKey);

      // 非白名单脚本拒绝
      await assert.rejects(
        () => skill.runScript({ script: "eval", args: [] }),
        /不在官方 easyeda-eprj3-skill 白名单内/
      );
      await assert.rejects(
        () => skill.runScript({ script: "../package", args: [] }),
        /非法官方脚本名称/
      );

      // 只读模式拒绝写脚本
      await assert.rejects(
        () => skill.runScript({ script: "init", args: ["--dir", "X"], readOnlyOnly: true }),
        /不允许通过只读入口执行/
      );
      await assert.rejects(
        () => skill.runScript({ script: "eda", args: ["route", "--dir", "X"], readOnlyOnly: true }),
        /只读模式下 eda\.js 仅允许只读子命令/
      );

      // 路径穿越拒绝
      await assert.rejects(
        () => skill.runScript({ script: "validate", args: ["--dir", "../../outside"], readOnlyOnly: true }),
        /超出允许的工作目录|越界/
      );
      await assert.rejects(
        () => skill.readGuide("../package"),
        /非法 文档 名称/
      );
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
