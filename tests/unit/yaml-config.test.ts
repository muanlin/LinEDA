import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { parseYaml } from "../../src/config/yaml-parser.ts";
import {
  loadAppConfigFile,
  parseAppConfigText,
  validateAppConfig
} from "../../src/config/app-config.ts";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import {
  ModeServiceKey,
  PluginManagerKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";

describe("P14-2 YAML 配置解析与校验", () => {
  it("支持嵌套对象、序列内嵌映射、流式集合、URL、注释与块标量", () => {
    const yaml = `---
# 测试配置
autoDiscover:
  enabled: true
  dirs:
    - .lineda/plugins
    - custom/plugins
  disabled: [demo-skip, "other-skip"]

plugins:
  - id: model-openai # 行尾注释
    config:
      providerLabel: "XfyunSpark"
      baseUrl: https://maas-api.cn-huabei-1.xf-yun.com/v2
      retries: 2
      extra: { timeoutMs: 5000, tags: ["a", "b"] }
  - id: notes
    enabled: false
    config:
      text: |
        第一行
        第二行
      summary: >-
        hello
        world
`;

    const parsed = parseYaml(yaml) as Record<string, unknown>;
    const cfg = validateAppConfig(parsed);

    assert.equal(cfg.autoDiscover?.enabled, true);
    assert.deepEqual(cfg.autoDiscover?.dirs, [".lineda/plugins", "custom/plugins"]);
    assert.deepEqual(cfg.autoDiscover?.disabled, ["demo-skip", "other-skip"]);
    assert.equal(cfg.plugins.length, 2);

    const p0 = cfg.plugins[0]!;
    assert.equal(p0.id, "model-openai");
    assert.deepEqual(p0.config, {
      providerLabel: "XfyunSpark",
      baseUrl: "https://maas-api.cn-huabei-1.xf-yun.com/v2",
      retries: 2,
      extra: { timeoutMs: 5000, tags: ["a", "b"] }
    });

    const p1 = cfg.plugins[1]!;
    assert.equal(p1.id, "notes");
    assert.equal(p1.enabled, false);
    assert.deepEqual(p1.config, {
      text: "第一行\n第二行\n",
      summary: "hello world"
    });
  });

  it("检测 Tab 缩进、重复键与未闭合括号并给出行号报错", () => {
    assert.throws(() => parseYaml("plugins:\n\t- id: a\n"), /第 2 行.*Tab/);
    assert.throws(() => parseYaml("a: 1\na: 2\n"), /第 2 行.*重复键/);
    assert.throws(() => parseYaml("arr: [1, 2\n"), /第 1 行/);
  });

  it("安全与边界回归：拦截原型污染键、流式重复键/不平衡括号，正确处理块标量 Tab 与 |+", () => {
    // 块映射与流式对象均拦截 __proto__ / constructor / prototype
    assert.throws(() => parseYaml("__proto__:\n  polluted: true\n"), /保留原型键/);
    assert.throws(() => parseYaml("obj: { constructor: 1 }\n"), /保留原型键/);
    assert.throws(() => parseYaml("obj: { prototype: 1 }\n"), /保留原型键/);

    // 流式对象重复键拒绝
    assert.throws(() => parseYaml("obj: { a: 1, a: 2 }\n"), /重复键/);

    // 括号深度下溢与闭合后多余内容拒绝
    assert.throws(() => parseYaml("arr: [1], [2]\n"), /多余内容/);
    assert.throws(() => parseYaml("arr: [1 ] [ 2]\n"), /未匹配|多余内容/);

    // 块标量 |+ 保留末尾换行，且允许正文内含 Tab 缩进
    const blockParsed = parseYaml("code: |+\n  line1\n  \tindented\n\nnext: 1\n") as Record<
      string,
      unknown
    >;
    assert.equal(blockParsed["code"], "line1\n\tindented\n\n");
    assert.equal(blockParsed["next"], 1);
  });

  it("reject 校验非法 autoDiscover 字段类型", () => {
    assert.throws(
      () => parseAppConfigText("autoDiscover:\n  enabled: yes_invalid\nplugins: []\n", "app.yaml"),
      /autoDiscover\.enabled 必须是布尔值/
    );
    assert.throws(
      () => parseAppConfigText("autoDiscover:\n  dirs: [123]\nplugins: []\n", "app.yaml"),
      /autoDiscover\.dirs/
    );
  });

  it("configs/mock-tui.yaml 可加载并通过 startFromAppConfig 正常装配", async () => {
    const cfg = await loadAppConfigFile(resolve(process.cwd(), "configs/mock-tui.yaml"));
    const runtime = await startFromAppConfig(cfg, {
      includeCli: false,
      silentLogger: true,
      persistPluginState: false
    });

    assert.equal(runtime.getService(ModeServiceKey).getMode(), "build");
    assert.ok(runtime.getService(ToolRegistryKey).get("edit_file"));
    assert.ok(runtime.getService(PluginManagerKey));
    await runtime.shutdown();
  });
});
