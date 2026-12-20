/**
 * LinEDA - Phase 3 嘉立创EDA CLI 桥接、无头会话零泄漏与官方器件库离线测试
 *
 * 全程使用内存 Mock CliProcessRunner（不依赖本机客户端进程、不联网），
 * 覆盖版本门禁、--owner 冷启动重试、异常/热重载会话零泄漏、路径与参数守卫、官方库缓存与策略联动。
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  CommandRegistryKey,
  definePlugin,
  EdaLibraryServiceKey,
  JlcCliServiceKey,
  ModeServiceKey,
  PLUGIN_API_VERSION,
  ToolExecutorKey,
  ToolRegistryKey,
  type JlcCliRemoteSession,
  type SlashCommandIo
} from "../../src/sdk.ts";
import { startEdaTestRuntime } from "../helpers/eda-runtime.ts";
import edaCliPlugin from "../../src/eda/plugins/cli.ts";
import edaLibraryPlugin from "../../src/eda/plugins/library.ts";
import type { EdaEventMap } from "../../src/eda/contracts/events.ts";
import {
  isVersionAtLeast,
  parseCliJsonEnvelope,
  type CliExecOutput,
  type CliProcessRunner
} from "../../src/eda/cli/locator.ts";
import { rankAndFilterLibraryItems } from "../../src/eda/cli/library.ts";

interface MockCliState {
  version: string;
  connected: boolean;
  connectAfterBoot: boolean;
  nextSessionNum: number;
  ownerSpawnCount: number;
  openCount: number;
  openHeadlessCount: number;
  openVisibleCount: number;
  closeCount: number;
  invokeCount: number;
  closedSessionIds: string[];
  remoteSessions: JlcCliRemoteSession[];
  lastCodeFilePath?: string | undefined;
  runScript?: ((code: string) => Promise<unknown>) | undefined;
  invocations: { readonly args: readonly string[] }[];
}

function createMockCliRunner(initial?: Partial<MockCliState>): {
  readonly runner: CliProcessRunner;
  readonly state: MockCliState;
} {
  const state: MockCliState = {
    version: initial?.version ?? "4.1.94",
    connected: initial?.connected ?? true,
    connectAfterBoot: initial?.connectAfterBoot ?? true,
    nextSessionNum: 1,
    ownerSpawnCount: 0,
    openCount: 0,
    openHeadlessCount: 0,
    openVisibleCount: 0,
    closeCount: 0,
    invokeCount: 0,
    closedSessionIds: [],
    remoteSessions: initial?.remoteSessions ? [...initial.remoteSessions] : [],
    invocations: []
  };

  const runner: CliProcessRunner = {
    async exec(_bin: string, args: readonly string[]): Promise<CliExecOutput> {
      state.invocations.push({ args });
      const cmd = args[0];

      if (cmd === "--help") {
        return { exitCode: 0, stdout: "lceda-pro mock help", stderr: "" };
      }

      if (cmd === "doctor") {
        // 故意夹杂一行非 JSON 告警，验证信封容错解析
        const payload = JSON.stringify({
          ok: true,
          value: {
            bridgeVersion: state.version,
            editorVersion: state.version,
            connected: state.connected
          }
        });
        return { exitCode: 0, stdout: `[warn] GPU fallback\n${payload}\n`, stderr: "" };
      }

      if (cmd === "open") {
        state.openCount += 1;
        if (args.includes("--headless")) {
          state.openHeadlessCount += 1;
        } else {
          state.openVisibleCount += 1;
        }
        const sessionId = `sess-${state.nextSessionNum++}`;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, value: { sessionId } }),
          stderr: ""
        };
      }

      if (cmd === "session" && args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, value: state.remoteSessions }),
          stderr: ""
        };
      }

      if (cmd === "session" && args[1] === "close") {
        state.closeCount += 1;
        const sIdx = args.indexOf("--session");
        const sid = sIdx >= 0 ? args[sIdx + 1] : undefined;
        if (sid) {
          state.closedSessionIds.push(sid);
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, value: { closed: sid ?? null } }),
          stderr: ""
        };
      }

      if (cmd === "doc" && args[1] === "api") {
        const cIdx = args.indexOf("--class-name");
        const className = cIdx >= 0 ? args[cIdx + 1] : "Unknown";
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            value: `class ${className} { static getAll(): Promise<unknown[]>; }`
          }),
          stderr: ""
        };
      }

      if (cmd === "invoke") {
        state.invokeCount += 1;
        const cfIdx = args.indexOf("--code-file");
        if (cfIdx >= 0) {
          state.lastCodeFilePath = args[cfIdx + 1];
        }
        if (state.runScript && state.lastCodeFilePath) {
          try {
            const value = await state.runScript(readFileSync(state.lastCodeFilePath, "utf8"));
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, value }), stderr: "" };
          } catch (error: unknown) {
            return { exitCode: 0, stdout: JSON.stringify({ ok: false, error: { code: "MOCK_SCRIPT", message: String(error) } }), stderr: "" };
          }
        }
        const aIdx = args.indexOf("--args");
        const parsedArgs: Record<string, unknown> =
          aIdx >= 0 && args[aIdx + 1] ? (JSON.parse(args[aIdx + 1]!) as Record<string, unknown>) : {};

        // 器件检索脚本模拟（含 limit/page）
        if ("limit" in parsedArgs) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              value: [
                {
                  uuid: "dev-ams1117",
                  libraryUuid: "sys-lib",
                  name: "AMS1117-3.3",
                  supplierId: "C6186",
                  designator: "U?",
                  symbolUuid: "sym-ams1117",
                  symbolName: "AMS1117-3.3",
                  footprintUuid: "fp-sot223",
                  footprintName: "SOT-223-3"
                }
              ]
            }),
            stderr: ""
          };
        }

        // 批量器件几何解析脚本模拟（queries）
        if (Array.isArray(parsedArgs["queries"])) {
          const qs = parsedArgs["queries"] as Array<Record<string, unknown>>;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              value: qs.map((q) => {
                const lcsc = typeof q["lcsc"] === "string" ? q["lcsc"] : "C9999";
                if (lcsc === "C_MISSING") {
                  return { notFound: true };
                }
                return {
                  device: {
                    uuid: `dev-${lcsc}`,
                    libraryUuid: "sys-lib",
                    name: `PART-${lcsc}`,
                    supplierId: lcsc,
                    designator: "U?",
                    symbolUuid: `sym-${lcsc}`,
                    symbolName: `PART-${lcsc}`,
                    footprintUuid: `fp-${lcsc}`,
                    footprintName: "SOT-23"
                  },
                  symbol: {
                    bbox: { minX: -20, minY: -20, maxX: 20, maxY: 20 },
                    pins: [{ number: "1", name: "IN", x: -20, y: 0, rotation: 180, length: 10 }]
                  },
                  footprint: {
                    bbox: { minX: -50, minY: -50, maxX: 50, maxY: 50 },
                    pads: [{ number: "1", x: -30, y: 0, width: 20, height: 20, layerId: 1, shape: "RECT" }]
                  }
                };
              })
            }),
            stderr: ""
          };
        }

        // 器件几何解析脚本模拟（lcsc/name）
        if ("lcsc" in parsedArgs || "name" in parsedArgs) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              value: {
                device: {
                  uuid: "dev-ams1117",
                  libraryUuid: "sys-lib",
                  name: "AMS1117-3.3",
                  supplierId: "C6186",
                  designator: "U?",
                  symbolUuid: "sym-ams1117",
                  symbolName: "AMS1117-3.3",
                  footprintUuid: "fp-sot223",
                  footprintName: "SOT-223-3"
                },
                symbol: {
                  bbox: { minX: -40, minY: -30, maxX: 40, maxY: 20 },
                  pins: [
                    { number: "1", name: "GND", x: 0, y: -30, rotation: 270, length: 10 },
                    { number: "2", name: "VOUT", x: 40, y: 10, rotation: 0, length: 10 },
                    { number: "3", name: "VIN", x: -40, y: 10, rotation: 180, length: 10 },
                    { number: "4", name: "TAB", x: 40, y: -10, rotation: 0, length: 10 }
                  ]
                },
                footprint: {
                  bbox: { minX: -120, minY: -170, maxX: 120, maxY: 170 },
                  pads: [
                    { number: "1", x: -90.5, y: -116.9, width: 43.3, height: 98.4, layerId: 1, shape: "RECT" },
                    { number: "2", x: 0, y: -116.9, width: 43.3, height: 98.4, layerId: 1, shape: "RECT" },
                    { number: "3", x: 90.5, y: -116.9, width: 43.3, height: 98.4, layerId: 1, shape: "RECT" },
                    { number: "4", x: 0, y: 116.9, width: 141.7, height: 92.1, layerId: 1, shape: "RECT" }
                  ]
                }
              }
            }),
            stderr: ""
          };
        }

        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, value: { echoed: parsedArgs } }),
          stderr: ""
        };
      }

      return { exitCode: 1, stdout: "", stderr: `unknown command ${String(cmd)}` };
    },

    spawnDetached(_bin: string, args: readonly string[]): void {
      if (args.includes("--owner")) {
        state.ownerSpawnCount += 1;
        if (state.connectAfterBoot) {
          state.connected = true;
        }
      }
    }
  };

  return { runner, state };
}

test("LED 有明确颜色要求时排除相反证据，未知颜色仍允许核对", () => {
  const items = ["LED0805-RD_GREEN", "LED0805_RGB", "LED0805", "LED0805_WHITE"].map((name) =>
    ({ name, uuid: name, libraryUuid: "sys-lib", footprintName: name }));
  const filtered = rankAndFilterLibraryItems(items, { query: "白色 LED 0805", limit: 6 });
  assert.deepEqual(filtered.map((i) => i.name).sort(), ["LED0805", "LED0805_WHITE"]);
  assert.equal(rankAndFilterLibraryItems(items, { query: "LED 0805", limit: 6 }).length, 4);
});

test("器件库严格封装模式拒绝错误封装类别并保留默认宽松检索", () => {
  const item = {
    uuid: "dev-sot23",
    libraryUuid: "sys-lib",
    name: "Example IC",
    supplierId: "C12345",
    footprintName: "SOT-23-6"
  };
  const defaults = rankAndFilterLibraryItems([item], {
    query: "Example IC",
    preferredFootprint: "SOT-23",
    limit: 4
  });
  assert.equal(defaults.length, 1, "默认仍把 preferredFootprint 当作排序偏好");
  const strict = rankAndFilterLibraryItems([item], {
    query: "Example IC",
    preferredFootprint: "SOT-23",
    requireFootprintMatch: true,
    limit: 4
  });
  assert.deepEqual(strict, [], "严格模式不得把 SOT-23-6 当成 SOT-23");
});

test("Phase 3: 嘉立创EDA CLI 桥接、版本门禁、会话零泄漏与官方器件库", async (t) => {
  await t.test("1. 版本门禁与非纯净 stdout JSON 信封解析", () => {
    assert.equal(isVersionAtLeast("4.1.94"), true);
    assert.equal(isVersionAtLeast("4.2.0-beta.1"), true);
    assert.equal(isVersionAtLeast("4.1.93"), false);
    assert.equal(isVersionAtLeast("3.9.99"), false);
    assert.equal(isVersionAtLeast(undefined), false);

    const env = parseCliJsonEnvelope('some warning line\n{"ok":true,"value":{"sessionId":"s1"}}\n');
    assert.ok(env);
    assert.equal(env.ok, true);
    assert.deepEqual(env.value, { sessionId: "s1" });
  });

  await t.test("2. 低版本客户端被严格拦截，冷启动时自动 --owner 后台拉起桥接", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-cli-ver-"));
    try {
      // 2a. 低版本拒绝
      const lowMock = createMockCliRunner({ version: "4.1.80", connected: true });
      const rtLow = await startEdaTestRuntime(workDir, [], [
        { plugin: edaCliPlugin, config: { rootDir: workDir, cliPath: "mock-lceda-pro", runner: lowMock.runner } }
      ]);
      try {
        const cli = rtLow.getService(JlcCliServiceKey);
        const doc = await cli.doctor();
        assert.equal(doc.ok, false);
        assert.equal(doc.versionSatisfied, false);
        assert.match(doc.message, /4\.1\.94/);
        await assert.rejects(() => cli.openHeadlessSession(), /版本不满足要求/);
      } finally {
        await rtLow.shutdown();
      }

      // 2b. 未连接时自动 --owner 拉起并重试成功
      const coldMock = createMockCliRunner({
        version: "4.1.94",
        connected: false,
        connectAfterBoot: true
      });
      const rtCold = await startEdaTestRuntime(workDir, [], [
        {
          plugin: edaCliPlugin,
          config: {
            rootDir: workDir,
            cliPath: "mock-lceda-pro",
            bridgePollAttempts: 3,
            bridgePollIntervalMs: 5,
            runner: coldMock.runner
          }
        }
      ]);
      try {
        const cli = rtCold.getService(JlcCliServiceKey);
        const doc = await cli.doctor({ bootIfDisconnected: true });
        assert.equal(doc.ok, true);
        assert.equal(doc.connected, true);
        assert.equal(coldMock.state.ownerSpawnCount, 1);
      } finally {
        await rtCold.shutdown();
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  await t.test("3. 无头会话异常回收、临时脚本清理、PluginScope 停机/热重载零泄漏与安全守卫", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-cli-scope-"));
    const prjDir = join(workDir, "demo-board");
    await mkdir(prjDir, { recursive: true });
    await writeFile(join(prjDir, "demo.eprj3"), JSON.stringify({ format: "folder", name: "demo" }), "utf-8");

    const mock = createMockCliRunner({ version: "4.1.96", connected: true });
    const lifecycleEvents: string[] = [];
    const spyPlugin = definePlugin({
      id: "test-cli-event-spy",
      version: "0.1.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        ctx.on<EdaEventMap["eda:cli:session:opened"]>("eda:cli:session:opened", (p) => {
          lifecycleEvents.push(`open:${p.sessionId}`);
        });
        ctx.on<EdaEventMap["eda:cli:session:closed"]>("eda:cli:session:closed", (p) => {
          lifecycleEvents.push(`close:${p.sessionId}:${p.reason}`);
        });
      }
    });

    const runtime = await startEdaTestRuntime(workDir, [], [
      { plugin: edaCliPlugin, config: { rootDir: workDir, cliPath: "mock-lceda-pro", runner: mock.runner } },
      { plugin: spyPlugin, config: {} }
    ]);
    try {

      const cli = runtime.getService(JlcCliServiceKey);

      // 3a. 异常抛出后 withHeadlessSession 仍保证关闭并销毁会话，临时脚本必须已清理
      await assert.rejects(
        () =>
          cli.withHeadlessSession("demo-board", async (sess) => {
            const res = await cli.invokeSession(sess.sessionId, "return 1;", { args: { a: 1 } });
            assert.equal(res.ok, true);
            assert.ok(mock.state.lastCodeFilePath);
            assert.equal(existsSync(mock.state.lastCodeFilePath), false, "临时 --code-file 必须在 finally 中清理");
            throw new Error("boom");
          }),
        /boom/
      );
      assert.equal(cli.listActiveSessions().length, 0);
      assert.equal(mock.state.closeCount, 1);
      assert.ok(lifecycleEvents.includes("close:sess-1:error"));

      // 3b. 路径越界与非法 API 类名必须在调用 CLI 前拦截
      await assert.rejects(() => cli.openHeadlessSession("../outside"), /超出允许的工作目录/);
      await assert.rejects(() => cli.queryApiDoc("EPCB_LayerId; rm -rf /"), /非法 API 类名/);

      // 3c. 故意泄漏一个未手动关闭的会话，验证 PluginRuntime.reload() / shutdown() 时由 PluginScope 自动回收
      const leaked = await cli.openHeadlessSession("demo-board");
      assert.equal(cli.listActiveSessions().length, 1);

      await runtime.reload({
        plugin: edaCliPlugin,
        config: { rootDir: workDir, cliPath: "mock-lceda-pro", runner: mock.runner }
      });
      assert.ok(mock.state.closedSessionIds.includes(leaked.sessionId), "热重载时旧会话必须被回收");
      assert.ok(lifecycleEvents.includes(`close:${leaked.sessionId}:dispose`));
      assert.equal(runtime.getService(JlcCliServiceKey).listActiveSessions().length, 0);
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  await t.test("4. eda-library 官方库检索、几何标准化、缓存命中与 policy-mode + /eda-doctor 联动", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-lib-test-"));
    const mock = createMockCliRunner({ version: "4.1.94", connected: true });
    const runtime = await startEdaTestRuntime(workDir, [
      { id: "commands", config: {} },
      { id: "mode-manager", config: { defaultMode: "plan" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false } },
      { id: "tools", config: {} }
    ], [
      { plugin: edaCliPlugin, config: { rootDir: workDir, cliPath: "mock-lceda-pro", runner: mock.runner } },
      { plugin: edaLibraryPlugin, config: {} }
    ]);

    try {

      assert.equal(runtime.hasService(JlcCliServiceKey), true);
      assert.equal(runtime.hasService(EdaLibraryServiceKey), true);

      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      const mode = runtime.getService(ModeServiceKey);
      const commands = runtime.getService(CommandRegistryKey);

      for (const toolName of [
        "eda_cli_doctor",
        "eda_cli_doc_api",
        "eda_cli_open_preview",
        "eda_cli_invoke",
        "eda_lib_search",
        "eda_lib_resolve",
        "eda_lib_pins",
        "eda_lib_footprint"
      ]) {
        assert.ok(registry.get(toolName), `应注册工具 ${toolName}`);
      }

      // Plan 模式下只读工具全部放行，含 eda_lib_resolve 批量引脚+封装一次拉取
      const searchRes = await executor.execute({
        id: "t-search",
        name: "eda_lib_search",
        rawArguments: JSON.stringify({ lcsc: "C6186" })
      });
      assert.equal(searchRes.ok, true);
      assert.match(searchRes.output, /AMS1117-3\.3/);

      const strictFootprintRes = await executor.execute({
        id: "t-search-strict-footprint",
        name: "eda_lib_search",
        rawArguments: JSON.stringify({
          lcsc: "C6186",
          preferredFootprint: "SOT-23",
          requireFootprintMatch: true
        })
      });
      assert.equal(strictFootprintRes.ok, true);
      assert.match(strictFootprintRes.output, /"noMatch":true/);
      assert.match(strictFootprintRes.output, /"count":0/);

      const passiveNoMatch = await executor.execute({
        id: "t-passive-no-match",
        name: "eda_lib_search",
        rawArguments: JSON.stringify({ query: "100nF 0603" })
      });
      assert.equal(passiveNoMatch.ok, true);
      assert.match(passiveNoMatch.output, /"noMatch":true/);
      assert.match(passiveNoMatch.output, /100nF 0603/);
      assert.match(passiveNoMatch.output, /不要凭记忆猜测 C 编号/);

      const invokesBeforePins = mock.state.invokeCount;
      const ambiguous = await executor.execute({
        id: "t-ambiguous", name: "eda_lib_resolve",
        rawArguments: JSON.stringify({ items: [{ name: "10nF 0603" }] })
      });
      assert.match(ambiguous.output, /eda_lib_search/);
      assert.equal(mock.state.invokeCount, invokesBeforePins);
      const pinsRes = await executor.execute({
        id: "t-pins",
        name: "eda_lib_pins",
        rawArguments: JSON.stringify({ lcsc: "C6186" })
      });
      assert.equal(pinsRes.ok, true);
      assert.match(pinsRes.output, /"fromCache": false/);
      assert.match(pinsRes.output, /"name": "VIN"/);
      assert.equal(mock.state.invokeCount, invokesBeforePins + 1);

      // eda_lib_resolve 批量解析同器件命中缓存并同时返回 pins + pads
      const batchResolveRes = await executor.execute({
        id: "t-resolve-batch",
        name: "eda_lib_resolve",
        rawArguments: JSON.stringify({ items: [{ lcsc: "C6186" }] })
      });
      assert.equal(batchResolveRes.ok, true);
      assert.match(batchResolveRes.output, /"fromCache":true/);
      assert.match(batchResolveRes.output, /"cacheRef":\{"lcsc":"C6186"\}/);
      assert.match(batchResolveRes.output, /"pinCount":/);
      // 默认即带引脚号与名称表，整板核对不必再逐颗调用 eda_lib_pins
      assert.match(batchResolveRes.output, /"pinMap":\[\{"n":/);
      assert.doesNotMatch(batchResolveRes.output, /"pins":\[/);
      assert.equal(mock.state.invokeCount, invokesBeforePins + 1, "批量解析缓存命中不应额外调用 CLI");

      const fullResolveRes = await executor.execute({
        id: "t-resolve-full",
        name: "eda_lib_resolve",
        rawArguments: JSON.stringify({ items: [{ lcsc: "C6186" }], includeGeometry: true })
      });
      assert.equal(fullResolveRes.ok, true);
      assert.match(fullResolveRes.output, /"pins":\[/);
      assert.match(fullResolveRes.output, /"pads":\[/);
      assert.equal(mock.state.invokeCount, invokesBeforePins + 1, "展开缓存几何不应额外调用 CLI");

      // 紧接着查同一颗器件的封装应命中缓存，不再额外触发 CLI invoke
      const fpRes = await executor.execute({
        id: "t-fp",
        name: "eda_lib_footprint",
        rawArguments: JSON.stringify({ lcsc: "C6186" })
      });
      assert.equal(fpRes.ok, true);
      assert.match(fpRes.output, /"fromCache": true/);
      assert.match(fpRes.output, /"x": -90\.5/);
      assert.equal(mock.state.invokeCount, invokesBeforePins + 1, "缓存命中不应再次调用 CLI");

      // eda_lib_resolve 批量解析多颗未命中缓存器件（含 1 颗不存在）仅打开 1 个无头会话完成单次 invoke
      const opensBeforeBatch = mock.state.openCount;
      const invokesBeforeBatch = mock.state.invokeCount;
      const multiBatchRes = await executor.execute({
        id: "t-resolve-multi",
        name: "eda_lib_resolve",
        rawArguments: JSON.stringify({
          items: [{ lcsc: "C1001" }, { lcsc: "C1002" }, { lcsc: "C_MISSING" }]
        })
      });
      assert.equal(multiBatchRes.ok, true);
      assert.match(multiBatchRes.output, /PART-C1001/);
      assert.match(multiBatchRes.output, /PART-C1002/);
      assert.match(multiBatchRes.output, /未找到器件/);
      assert.equal(mock.state.openCount, opensBeforeBatch + 1, "多颗批量解析应复用单个无头会话");
      assert.equal(mock.state.invokeCount, invokesBeforeBatch + 1, "多颗批量解析应合并为单次 CLI invoke");

      // Plan 模式下拒绝 eda_cli_invoke
      const invokeDenied = await executor.execute({
        id: "t-invoke-deny",
        name: "eda_cli_invoke",
        rawArguments: JSON.stringify({ code: "return 42;" })
      });
      assert.equal(invokeDenied.ok, false);
      assert.match(invokeDenied.output, /Plan 只读模式/);

      // Build 模式下允许 eda_cli_invoke
      mode.setMode("build");
      const invokeAllowed = await executor.execute({
        id: "t-invoke-ok",
        name: "eda_cli_invoke",
        rawArguments: JSON.stringify({ code: "return __CLI__.args;", args: { ping: true } })
      });
      assert.equal(invokeAllowed.ok, true);
      assert.match(invokeAllowed.output, /"ping": true/);

      const manifest = join(workDir, "ready-board", "ready-board.eprj3");
      await mkdir(join(workDir, "ready-board", "pcb"), { recursive: true });
      await writeFile(manifest, "{}");
      await writeFile(join(workDir, "ready-board", "pcb", "PCB1.epcb2"),
        '{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","uuid":"pcb-1"}|\n');
      for (const ready of [true, false]) {
        const events: string[] = [];
        let time = 0;
        mock.state.runScript = async (code) => runInNewContext(`(async () => {\n${code}\n})()`, {
          ran: () => { events.push("user-script"); return "pcb-ready"; },
          Date: { now: () => time },
          setTimeout: (resume: () => void) => { time += 12_000; resume(); },
          eda: {
            dmt_Project: {
              getCurrentProjectInfo: async () => ({ uuid: "active-project" }),
              waitForReady: async (uuid: string, timeout: number) => {
                assert.equal(uuid, "active-project");
                assert.equal(timeout, 1000);
                events.push("project");
                return false;
              }
            },
            dmt_Pcb: { getAllPcbsInfo: async () => [{ uuid: ready ? "pcb-1" : "wrong-pcb" }] },
            dmt_EditorControl: {
              openDocument: async () => { events.push("open"); return "tab-1"; },
              waitForDocumentReady: async () => { events.push("document"); return true; }
            }
          }
        });
        const result = await executor.execute({
          id: "invoke-project-ready",
          name: "eda_cli_invoke",
          rawArguments: JSON.stringify({ projectDir: "ready-board", document: "pcb", code: "return ran();" })
        });
        assert.deepEqual(events, ready ? ["project", "open", "document", "user-script"] : ["project"]);
        assert.match(result.output, ready ? /pcb-ready/ : /目标工程未就绪/);
      }
      mock.state.runScript = undefined;

      // /eda-doctor 斜杠命令执行验证
      const logs: string[] = [];
      const io: SlashCommandIo = {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      };
      assert.equal(await commands.execute("/eda-doctor", workDir, io), true);
      assert.ok(logs.some((l) => l.includes("[EDA Doctor] OK")));
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  await t.test("5. Live Watch 实时观战模式：附着用户可见窗口不销毁、未打开时可见打开、裸会话仍无头与 /eda-watch 联动", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-live-watch-"));
    const watchedDir = join(workDir, "watched-board");
    const newBoardDir = join(workDir, "fresh-board");
    await mkdir(watchedDir, { recursive: true });
    await mkdir(newBoardDir, { recursive: true });
    const watchedEprj3 = join(watchedDir, "watched.eprj3");
    await writeFile(watchedEprj3, JSON.stringify({ format: "folder", name: "watched" }), "utf-8");
    await writeFile(join(newBoardDir, "fresh.eprj3"), JSON.stringify({ format: "folder", name: "fresh" }), "utf-8");

    const mock = createMockCliRunner({
      version: "4.1.126",
      connected: true,
      remoteSessions: [
        {
          sessionId: "user-win-99",
          origin: "user",
          projectPath: watchedEprj3,
          title: "watched - JLCEDA Pro",
          headless: false
        }
      ]
    });

    const runtime = await startEdaTestRuntime(workDir, [
      { id: "commands", config: {} },
      { id: "mode-manager", config: { defaultMode: "plan" } },
      { id: "policy-mode", config: { rootDir: workDir, requireApprovalInBuild: false } },
      { id: "tools", config: {} }
    ], [
      {
        plugin: edaCliPlugin,
        config: {
          rootDir: workDir,
          cliPath: "mock-lceda-pro",
          liveWatch: true,
          runner: mock.runner
        }
      }
    ]);
    try {

      const cli = runtime.getService(JlcCliServiceKey);
      const executor = runtime.getService(ToolExecutorKey);
      const commands = runtime.getService(CommandRegistryKey);

      assert.equal(cli.isLiveWatchEnabled(), true);

      // 5a. Plan 模式下只读工具 eda_cli_sessions 放行并返回用户已打开的桌面窗口
      const sessRes = await executor.execute({
        id: "t-sessions",
        name: "eda_cli_sessions",
        rawArguments: "{}"
      });
      assert.equal(sessRes.ok, true);
      assert.match(sessRes.output, /user-win-99/);
      assert.match(sessRes.output, /"liveWatch": true/);

      // 5b. 工程已在用户桌面打开：直接附着 user-win-99，不新弹窗口，结束后绝不调用 session close --destroy
      const attachedId = await cli.withHeadlessSession("watched-board", async (sess) => {
        assert.equal(sess.sessionId, "user-win-99");
        assert.equal(sess.headless, false);
        assert.equal(sess.attachedVisible, true);
        const invokeRes = await cli.invokeSession(sess.sessionId, "return 1;", { args: { watch: true } });
        assert.equal(invokeRes.ok, true);
        return sess.sessionId;
      });
      assert.equal(attachedId, "user-win-99");
      assert.equal(mock.state.openCount, 0, "命中已打开用户窗口时不应重复 open");
      assert.equal(mock.state.closeCount, 0, "Live Watch 解绑时绝不能销毁用户桌面窗口");

      // 5c. 工程尚未在桌面打开：Live Watch 自动以可见窗口打开（无 --headless），结束后同样不销毁
      await cli.withHeadlessSession("fresh-board", async (sess) => {
        assert.equal(sess.headless, false);
        assert.equal(sess.attachedVisible, true);
      });
      assert.equal(mock.state.openVisibleCount, 1);
      assert.equal(mock.state.openHeadlessCount, 0);
      assert.equal(mock.state.closeCount, 0);

      // 5d. 裸会话（无具体工程，例如器件库查询）依然走无头会话并自动销毁，不打扰桌面
      await cli.withHeadlessSession(undefined, async (sess) => {
        assert.equal(sess.headless, true);
        assert.notEqual(sess.attachedVisible, true);
      });
      assert.equal(mock.state.openHeadlessCount, 1);
      assert.equal(mock.state.closeCount, 1);

      // 5e. /eda-watch 斜杠命令动态切换与查询
      const logs: string[] = [];
      const io: SlashCommandIo = {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      };
      assert.equal(await commands.execute("/eda-watch off", workDir, io), true);
      assert.equal(cli.isLiveWatchEnabled(), false);
      assert.equal(await commands.execute("/eda-watch status", workDir, io), true);
      assert.ok(logs.some((l) => l.includes("[EDA Watch] 当前状态: 关闭")));
      assert.ok(logs.some((l) => l.includes("user-win-99 [user, visible]")));
      assert.equal(await commands.execute("/eda-watch on", workDir, io), true);
      assert.equal(cli.isLiveWatchEnabled(), true);

      // 5f. Live Watch 构建阶段临时可见窗口：openHeadlessSession(dir, { visible: true }) 打开可见窗口，关闭时仍销毁以释放暂存目录文件锁
      const visibleBefore = mock.state.openVisibleCount;
      const closeBefore = mock.state.closeCount;
      const buildVis = await cli.openHeadlessSession("fresh-board", { visible: true });
      assert.equal(buildVis.headless, false);
      assert.equal(buildVis.attachedVisible, undefined);
      assert.equal(mock.state.openVisibleCount, visibleBefore + 1);
      await cli.closeSession(buildVis.sessionId);
      assert.equal(mock.state.closeCount, closeBefore + 1);
    } finally {
      await runtime.shutdown();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
