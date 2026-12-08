import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CommandRegistryKey } from "../../src/contracts/services.ts";
import { generateStarterLinedaMd, writeStarterLinedaMd } from "../../src/context/project-init.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";

test("P30 /init 工作区 LINEDA.md 模板生成、防误覆盖与命令集成", async (t) => {
  await t.test("1. 读取 package.json 与目录结构生成精简 LINEDA.md 模板", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lineda-init-"));
    try {
      await fs.writeFile(
        path.join(tmpDir, "package.json"),
        JSON.stringify(
          {
            name: "demo-app",
            description: "示例 TypeScript 应用",
            engines: { node: ">=24.0.0" },
            scripts: {
              typecheck: "tsc --noEmit",
              test: "node --test",
              lint: "eslint ."
            }
          },
          null,
          2
        ),
        "utf8"
      );
      await fs.writeFile(path.join(tmpDir, "tsconfig.json"), "{}", "utf8");
      await fs.mkdir(path.join(tmpDir, "src"));
      await fs.mkdir(path.join(tmpDir, "tests"));

      const md = await generateStarterLinedaMd(tmpDir);
      assert.match(md, /# demo-app — LINEDA\.md/);
      assert.match(md, /示例 TypeScript 应用/);
      assert.match(md, /TypeScript \(`tsconfig\.json`\)/);
      assert.match(md, /Node\.js 要求：`>=24\.0\.0`/);
      assert.match(md, /`src\/`、`tests\/`/);
      assert.match(md, /`npm run typecheck`：`tsc --noEmit`/);
      assert.match(md, /`npm run test`：`node --test`/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  await t.test("2. writeStarterLinedaMd 默认不覆盖已有文件，传入 force 时允许覆盖", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lineda-init-write-"));
    try {
      const first = await writeStarterLinedaMd(tmpDir);
      assert.equal(first.written, true);
      assert.equal(path.basename(first.path), "LINEDA.md");

      await fs.writeFile(first.path, "# Custom Rule\n", "utf8");

      const second = await writeStarterLinedaMd(tmpDir);
      assert.equal(second.written, false);
      assert.equal(second.reason, "exists");
      assert.equal(await fs.readFile(first.path, "utf8"), "# Custom Rule\n");

      const forced = await writeStarterLinedaMd(tmpDir, { force: true });
      assert.equal(forced.written, true);
      const overwritten = await fs.readFile(first.path, "utf8");
      assert.match(overwritten, /LINEDA\.md/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  await t.test("3. /init 命令支持预览、--write 落盘与 --force 覆盖", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lineda-init-cmd-"));
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([{ plugin: createCommandsPlugin(), config: { workspaceDir: tmpDir } }]);

    try {
      const commands = runtime.getService(CommandRegistryKey);
      const previewLines: string[] = [];
      const makeIo = (bucket: string[]) => ({
        info: (m: string) => bucket.push(`[info] ${m}`),
        warn: (m: string) => bucket.push(`[warn] ${m}`),
        error: (m: string) => bucket.push(`[error] ${m}`),
        raw: (m: string) => bucket.push(m)
      });

      const handled = await commands.execute("/init", tmpDir, makeIo(previewLines));
      assert.equal(handled, true);
      assert.ok(previewLines.some((l) => l.includes("LINEDA.md")));

      // 仅预览不应创建文件
      await assert.rejects(() => fs.access(path.join(tmpDir, "LINEDA.md")));

      const writeLines: string[] = [];
      await commands.execute("/init --write", tmpDir, makeIo(writeLines));
      assert.ok(writeLines.some((l) => l.includes("已生成")));
      const created = await fs.readFile(path.join(tmpDir, "LINEDA.md"), "utf8");
      assert.match(created, /常用命令/);

      // 再次 --write 应警告而不覆盖
      await fs.writeFile(path.join(tmpDir, "LINEDA.md"), "# Kept\n", "utf8");
      const dupLines: string[] = [];
      await commands.execute("/init --write", tmpDir, makeIo(dupLines));
      assert.ok(dupLines.some((l) => l.includes("[warn]")));
      assert.equal(await fs.readFile(path.join(tmpDir, "LINEDA.md"), "utf8"), "# Kept\n");

      // --force 应覆盖
      const forceLines: string[] = [];
      await commands.execute("/init --force", tmpDir, makeIo(forceLines));
      assert.ok(forceLines.some((l) => l.includes("已生成")));
      assert.notEqual(await fs.readFile(path.join(tmpDir, "LINEDA.md"), "utf8"), "# Kept\n");
    } finally {
      await runtime.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
