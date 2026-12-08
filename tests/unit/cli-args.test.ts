/**
 * LinEDA - P25/P26 CLI 启动参数解析与模式覆盖单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  applyCliConfigOverrides,
  applyWebModeOverride,
  formatCliHelpText,
  parseBootstrapCliArgs
} from "../../src/config/cli-args.ts";
import type { AppConfig } from "../../src/config/app-config.ts";

test("P25/P26 CLI 启动参数解析与运行模式覆盖", () => {
  const parsed = parseBootstrapCliArgs([
    "--config=configs/mock-tui.json",
    "--web",
    "--port",
    "4123",
    "--session",
    "dev_session-01",
    "--no-local-config"
  ]);
  assert.equal(parsed.configPath, "configs/mock-tui.json");
  assert.equal(parsed.web, true);
  assert.equal(parsed.port, 4123);
  assert.equal(parsed.sessionId, "dev_session-01");
  assert.equal(parsed.disableLocalConfig, true);
  assert.equal(parsed.help, false);
  assert.equal(parsed.version, false);

  const printShort = parseBootstrapCliArgs(["-p", "总结包配置", "--json", "--resume=sess-2"]);
  assert.equal(printShort.print, true);
  assert.equal(printShort.prompt, "总结包配置");
  assert.equal(printShort.json, true);
  assert.equal(printShort.sessionId, "sess-2");

  const printPositional = parseBootstrapCliArgs(["--print", "--output-format=json", "列出接口"]);
  assert.equal(printPositional.print, true);
  assert.equal(printPositional.json, true);
  assert.equal(printPositional.prompt, "列出接口");

  assert.equal(parseBootstrapCliArgs(["-h"]).help, true);
  assert.equal(parseBootstrapCliArgs(["--version"]).version, true);
  assert.equal(parseBootstrapCliArgs(["--doctor"]).doctor, true);
  assert.equal(parseBootstrapCliArgs(["-c"]).continueSession, true);
  assert.equal(parseBootstrapCliArgs(["--continue"]).continueSession, true);

  assert.throws(() => parseBootstrapCliArgs(["--port", "80"]), /1024–65535/);
  assert.throws(() => parseBootstrapCliArgs(["--config"]), /缺少配置文件路径/);
  assert.throws(() => parseBootstrapCliArgs(["--web", "--print", "hi"]), /不能同时使用/);
  assert.throws(() => parseBootstrapCliArgs(["-c", "--session", "s1"]), /不能同时使用/);
  assert.throws(() => parseBootstrapCliArgs(["--session", "../escape"]), /非法会话 ID/);
  assert.throws(() => parseBootstrapCliArgs(["--output-format", "xml"]), /不支持的输出格式/);
  assert.throws(() => parseBootstrapCliArgs(["--config", "--web"]), /缺少配置文件路径/);
  assert.throws(() => parseBootstrapCliArgs(["--unknown-flag"]), /未知 CLI 选项/);

  const helpText = formatCliHelpText("1.2.16");
  assert.match(helpText, /LinEDA v1\.2\.16/);
  assert.match(helpText, /--output-format/);
  assert.match(helpText, /--continue/);
  assert.match(helpText, /--print/);
  assert.match(helpText, /--json/);
  assert.match(helpText, /--session/);
  assert.match(helpText, /--web/);
  assert.match(helpText, /--doctor/);

  const base: AppConfig = {
    plugins: [
      { id: "model-mock", config: { replies: ["hi"] } },
      { id: "cli-tui", enabled: true },
      { id: "web-ui", enabled: true },
      { id: "storage-jsonl", config: { dir: ".lineda/sessions" } },
      { id: "tools" }
    ]
  };
  const webCfg = applyWebModeOverride(base, 4123);
  assert.equal(webCfg.plugins.find((p) => p.id === "cli-tui")?.enabled, false);
  const webUi = webCfg.plugins.find((p) => p.id === "web-ui");
  assert.equal(webUi?.enabled, true);
  assert.equal((webUi?.config as Record<string, unknown>)["port"], 4123);

  const headlessCfg = applyCliConfigOverrides(base, {
    headless: true,
    sessionId: "smoke-99"
  });
  assert.equal(headlessCfg.plugins.find((p) => p.id === "cli-tui")?.enabled, false);
  assert.equal(headlessCfg.plugins.find((p) => p.id === "web-ui")?.enabled, false);
  assert.equal(
    (headlessCfg.plugins.find((p) => p.id === "storage-jsonl")?.config as Record<string, unknown>)[
      "sessionId"
    ],
    "smoke-99"
  );
});
