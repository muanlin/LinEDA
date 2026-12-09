/**
 * LinEDA - P0/P1 全链路修复回归测试套件
 *
 * 覆盖：
 * 1. SSE 分片空闲超时（持续活跃流超过 wall-clock 不误杀；停滞流触发空闲超时）与 progress 心跳事件
 * 2. Agent 循环面对思考耗尽 max_tokens (finishReason="length", content="", toolCalls=[]) 自动扩容续跑与显式报错
 * 3. sch.autoWire + pcb.autoPlace + PRE007 异网短路拦截 + PRE006 PCB 布局预检 + 新增贴片预设 + 库缓存自动注入
 * 4. Gate 4 Buck 拓扑暗知识校验（I006 BOOT、I007 SW 大电容、I008 RT 定时电阻、I009 续流二极管反接）
 * 5. 客户端原理图 DRC 自动打开图页与无头截图离线 PNG 渲染兜底
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DesignPinSpec, DesignSpec } from "../../src/contracts/services/eda.ts";
import type { ModelProvider, ModelRequest, ModelResponse } from "../../src/contracts/model.ts";
import {
  AgentRunnerKey,
  EdaManufactureServiceKey,
  ModelProviderKey,
  PLUGIN_API_VERSION,
  ToolExecutorKey,
  type PluginDefinition
} from "../../src/sdk.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { OpenAICompatibleProvider } from "../../src/model/openai-compatible-provider.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createEdaCliPlugin } from "../../src/plugins/eda-cli.ts";
import { createEdaEprj3Plugin } from "../../src/plugins/eda-eprj3.ts";
import { createEdaLibraryPlugin } from "../../src/plugins/eda-library.ts";
import { createEdaManufacturePlugin } from "../../src/plugins/eda-manufacture.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { createEdaVerifyService } from "../../src/eda/verify/service.ts";
import { resolveFootprintPads } from "../../src/eda/design/presets.ts";
import type { CliExecOutput, CliProcessRunner } from "../../src/eda/cli/locator.ts";

function makeSilentRuntime(): PluginRuntime {
  return new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
}

const BUCK_IC_PINS: readonly DesignPinSpec[] = [
  { number: "1", name: "BOOT", x: -40, y: 20, rotation: 180, length: 10 },
  { number: "2", name: "VIN", x: -40, y: 10, rotation: 180, length: 10 },
  { number: "3", name: "EN", x: -40, y: 0, rotation: 180, length: 10 },
  { number: "4", name: "RT", x: -40, y: -10, rotation: 180, length: 10 },
  { number: "5", name: "FB", x: 40, y: -10, rotation: 0, length: 10 },
  { number: "6", name: "SS", x: 40, y: 0, rotation: 0, length: 10 },
  { number: "7", name: "GND", x: 40, y: 10, rotation: 0, length: 10 },
  { number: "8", name: "SW", x: 40, y: 20, rotation: 0, length: 10 }
];

test("P0-1a: SSE 分片空闲超时 — 活跃长流不误杀，进度心跳正常派发", async () => {
  const encoder = new TextEncoder();
  const mockFetch: typeof fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        // 连续 4 段间隔 55ms（总计 >220ms，大于 timeoutMs=120ms），但单段间隔 <120ms 不应超时
        const chunks = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "A".repeat(1600) } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "B".repeat(1600) } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "hello " } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "world" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`
        ];
        for (const chunk of chunks) {
          await new Promise((r) => setTimeout(r, 55));
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      }
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" }
    });
  };

  const provider = new OpenAICompatibleProvider({
    providerLabel: "MockDS",
    apiKey: "test-key",
    baseUrl: "https://mock.local",
    model: "deepseek-flash",
    timeoutMs: 120,
    fetchImpl: mockFetch
  });

  const progressEvents: { phase: string; chars: number }[] = [];
  let doneContent = "";
  for await (const ev of provider.completeStream({
    messages: [{ role: "user", content: "hi" }]
  })) {
    if (ev.type === "progress") {
      progressEvents.push({ phase: ev.phase, chars: ev.chars });
    } else if (ev.type === "done") {
      doneContent = ev.response.content;
    }
  }

  assert.equal(doneContent, "hello world");
  assert.ok(progressEvents.length >= 2, `应派发思考进度心跳，实际: ${progressEvents.length}`);
  assert.equal(progressEvents[0]?.phase, "reasoning");
});

test("P0-1b: Agent 循环拦截思考耗尽 max_tokens 空输出 — 自动扩容续跑，连续耗尽则显式报错", async () => {
  const seenMaxTokens: (number | undefined)[] = [];
  let callIdx = 0;

  const recoveringModel: ModelProvider = {
    name: "Mock:recover",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    async complete(req: ModelRequest): Promise<ModelResponse> {
      callIdx += 1;
      seenMaxTokens.push(req.maxTokens);
      if (callIdx === 1) {
        return {
          content: "",
          reasoningContent: "thinking exhausted...",
          finishReason: "length",
          usage: { promptTokens: 500, completionTokens: 16_384, totalTokens: 16_884 }
        };
      }
      return {
        content: "已精简思考并完成回复",
        finishReason: "stop",
        usage: { promptTokens: 600, completionTokens: 120, totalTokens: 720 }
      };
    }
  };

  const runtime = makeSilentRuntime();
  const modelPlugin: PluginDefinition = {
    id: "test-recover-model",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],
    activate(ctx) {
      ctx.provide(ModelProviderKey, recoveringModel);
    }
  };

  await runtime.startAll([
    { plugin: modelPlugin },
    { plugin: createMemorySessionPlugin(), config: { systemPrompt: "sys" } },
    { plugin: createBasicContextPlugin() },
    { plugin: createToolsPlugin() },
    { plugin: createModePolicyPlugin() },
    { plugin: createAgentLoopPlugin() }
  ]);

  const runner = runtime.getService(AgentRunnerKey);
  const res = await runner.runTurn("design buck");
  assert.equal(res.status, "completed");
  assert.equal(res.reply, "已精简思考并完成回复");
  assert.equal(seenMaxTokens[0], undefined);
  assert.ok((seenMaxTokens[1] ?? 0) >= 32_768, `重试应扩容 maxTokens，实际: ${seenMaxTokens[1]}`);
  await runtime.shutdown();

  // 连续 3 次全空 length 截断 -> 必须显式抛错而非静默 completed 空回复
  const alwaysEmptyModel: ModelProvider = {
    name: "Mock:empty-length",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    async complete(): Promise<ModelResponse> {
      return {
        content: "",
        reasoningContent: "forever thinking...",
        finishReason: "length",
        usage: { promptTokens: 500, completionTokens: 32_768, totalTokens: 33_268 }
      };
    }
  };
  const rt2 = makeSilentRuntime();
  await rt2.startAll([
    {
      plugin: {
        id: "test-always-empty",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        provides: [ModelProviderKey],
        activate(ctx) {
          ctx.provide(ModelProviderKey, alwaysEmptyModel);
        }
      }
    },
    { plugin: createMemorySessionPlugin(), config: { systemPrompt: "sys" } },
    { plugin: createBasicContextPlugin() },
    { plugin: createToolsPlugin() },
    { plugin: createModePolicyPlugin() },
    { plugin: createAgentLoopPlugin() }
  ]);

  await assert.rejects(
    () => rt2.getService(AgentRunnerKey).runTurn("design buck"),
    /耗尽单次输出 Token 上限/
  );
  await rt2.shutdown();
});

test("P0-2 & P0-4 & P1-2: sch.autoWire + pcb.autoPlace + 新增预设 + PRE007 异网短路 + Gate 4 Buck I006-I009", async () => {
  // 1. 验证新增常用封装预设与别名归一化
  for (const fp of ["C0805", "R0805", "C1206", "R1206", "LED0805", "SOD-123", "SMB", "SOT-23", "SOIC-8"]) {
    assert.ok(resolveFootprintPads(fp).length >= 2, `应内置封装预设 ${fp}`);
  }

  const workDir = await mkdtemp(join(tmpdir(), "lineda-buck-fixes-"));
  try {
    const eprj3 = createEprj3EngineService(workDir);
    const verify = createEdaVerifyService(workDir);

    // 2. 正确接线的 12V->5V Buck 工程：仅声明 sch.autoWire=true + pcb.autoPlace=true（零手算坐标）
    const cleanBuckSpec: DesignSpec = {
      projectName: "Clean_Buck_12V_5V",
      board: { widthMm: 32, heightMm: 22, layers: 2 },
      components: [
        { ref: "J1", value: "VIN_HDR", symbol: "HDR2", footprint: "HDR2" },
        { ref: "U1", value: "LMR14030", symbol: "LMR14030", footprint: "SOIC8", customPins: BUCK_IC_PINS },
        { ref: "C1", value: "10uF 25V", symbol: "CAP", footprint: "C1206" },
        { ref: "C2", value: "100nF", symbol: "CAP", footprint: "C0603" },
        { ref: "C3", value: "100nF", symbol: "CAP", footprint: "C0603" }, // BOOT-SW 自举电容
        { ref: "C4", value: "22uF", symbol: "CAP", footprint: "C1206" },
        { ref: "C5", value: "10nF", symbol: "CAP", footprint: "C0603" }, // SS 软启动
        { ref: "L1", value: "10uH", symbol: "IND", footprint: "SMB" },
        { ref: "D1", value: "SS54", symbol: "DIODE", footprint: "SMB" },
        { ref: "R1", value: "68k", symbol: "RES", footprint: "R0603" },
        { ref: "R2", value: "12k", symbol: "RES", footprint: "R0603" },
        { ref: "R3", value: "40.2k", symbol: "RES", footprint: "R0603" }, // RT 下拉到 GND
        { ref: "R4", value: "1.5k", symbol: "RES", footprint: "R0603" },
        { ref: "LED1", value: "LED_GREEN", symbol: "LED", footprint: "LED0805" },
        { ref: "J2", value: "VOUT_HDR", symbol: "HDR2", footprint: "HDR2" }
      ],
      nets: {
        VIN: ["J1.1", "U1.2", "U1.3", "C1.1", "C2.1"],
        BOOT: ["U1.1", "C3.1"],
        SW: ["U1.8", "C3.2", "L1.1", "D1.1"],
        RT: ["U1.4", "R3.1"],
        SS: ["U1.6", "C5.1"],
        FB: ["U1.5", "R1.2", "R2.1"],
        VOUT: ["L1.2", "C4.1", "R1.1", "R4.1", "J2.1"],
        LED_A: ["R4.2", "LED1.1"],
        GND: ["J1.2", "U1.7", "C1.2", "C2.2", "C4.2", "C5.2", "D1.2", "R2.2", "R3.2", "LED1.2", "J2.2"]
      },
      sch: {
        autoWire: true,
        place: [
          { ref: "J1", x: 100, y: 400 },
          { ref: "C1", x: 200, y: 440, rotation: 270 },
          { ref: "C2", x: 260, y: 440, rotation: 270 },
          { ref: "U1", x: 400, y: 400 },
          { ref: "C3", x: 400, y: 500 },
          { ref: "R3", x: 300, y: 320, rotation: 270 },
          { ref: "C5", x: 500, y: 320, rotation: 270 },
          { ref: "L1", x: 560, y: 440 },
          { ref: "D1", x: 520, y: 360, rotation: 270 },
          { ref: "C4", x: 660, y: 420, rotation: 270 },
          { ref: "R1", x: 740, y: 440, rotation: 270 },
          { ref: "R2", x: 740, y: 340, rotation: 270 },
          { ref: "R4", x: 840, y: 440 },
          { ref: "LED1", x: 920, y: 440, rotation: 180 },
          { ref: "J2", x: 1020, y: 420 }
        ],
        wires: []
      },
      pcb: {
        autoPlace: true,
        place: []
      },
      intent: [
        { kind: "buck_converter", description: "主电感接开关节点 SW", refs: ["U1", "L1"] }
      ]
    };

    const planClean = eprj3.planDesign(cleanBuckSpec);
    assert.equal(planClean.ok, true, `预期 plan 0 错误，实际: ${JSON.stringify(planClean.errors)}`);
    assert.equal(planClean.warnings.length, 0, `预期 autoPlace 0 PCB 布局警告，实际: ${JSON.stringify(planClean.warnings)}`);

    const builtClean = await eprj3.buildDesign(cleanBuckSpec, { projectDir: "clean-buck" });
    assert.equal(builtClean.ok, true);
    assert.equal(builtClean.written, true);

    const reportClean = await verify.verifyProject("clean-buck", { designSpec: cleanBuckSpec });
    assert.equal(
      reportClean.ok,
      true,
      `预期五级全离线校验 0 Error，实际: ${JSON.stringify(reportClean.findings)}`
    );
    assert.equal(reportClean.errorCount, 0);

    // 3. 写盘前异网短路拦截（PRE007）
    const shortedSpec: DesignSpec = {
      projectName: "Shorted_Sch",
      board: { widthMm: 30, heightMm: 20, layers: 2 },
      components: [
        { ref: "R1", value: "1k", symbol: "RES", footprint: "R0603" },
        { ref: "R2", value: "1k", symbol: "RES", footprint: "R0603" }
      ],
      nets: {
        VIN: ["R1.1", "R2.1"],
        GND: ["R1.2", "R2.2"]
      },
      sch: {
        place: [
          { ref: "R1", x: 100, y: 200 },
          { ref: "R2", x: 200, y: 200 }
        ],
        wires: [
          { net: "VIN", points: [[80, 200], [80, 240], [180, 240], [180, 200]] },
          { net: "GND", points: [[120, 200], [120, 240], [220, 240], [220, 200]] } // y=240 撞线导致 VIN 与 GND 短路！
        ]
      }
    };
    const planShort = eprj3.planDesign(shortedSpec);
    assert.equal(planShort.ok, false);
    assert.ok(planShort.errors.some((e) => e.code === "PRE007"), `应触发 PRE007 异网短路拦截，实际: ${JSON.stringify(planShort.errors)}`);

    // 4. Buck 硬件暗知识反例：精准拦截 I006(BOOT接地) + I007(SW并10uF电容) + I008(RT接VIN) + I009(续流二极管反接)
    const badBuckSpec: DesignSpec = {
      ...cleanBuckSpec,
      projectName: "Bad_Buck_Topology",
      nets: {
        VIN: ["J1.1", "U1.2", "U1.3", "C2.1", "R3.2"], // R3 上拉到 VIN -> I008
        BOOT: ["U1.1", "C3.1"], // C3.2 接 GND -> I006
        SW: ["U1.8", "C1.1", "L1.1", "D1.2"], // C1(10uF) 接 SW->GND -> I007; D1 阳极(2)接 SW -> I009
        RT: ["U1.4", "R3.1"],
        SS: ["U1.6", "C5.1"],
        FB: ["U1.5", "R1.2", "R2.1"],
        VOUT: ["L1.2", "C4.1", "R1.1", "R4.1", "J2.1"],
        LED_A: ["R4.2", "LED1.1"],
        GND: ["J1.2", "U1.7", "C1.2", "C2.2", "C3.2", "C4.2", "C5.2", "D1.1", "R2.2", "LED1.2", "J2.2"]
      }
    };
    const builtBad = await eprj3.buildDesign(badBuckSpec, { projectDir: "bad-buck" });
    assert.equal(builtBad.ok, true);
    const badReport = await verify.verifyProject("bad-buck", {
      gates: ["intent"],
      designSpec: badBuckSpec
    });
    const badCodes = new Set(badReport.findings.map((f) => f.code));
    assert.ok(badCodes.has("I006"), "应拦截 BOOT 电容接地 (I006)");
    assert.ok(badCodes.has("I007"), "应拦截 SW 节点并 10uF 电容 (I007)");
    assert.ok(badCodes.has("I008"), "应拦截 RT 定时电阻接 VIN (I008)");
    assert.ok(badCodes.has("I009"), "应拦截续流二极管极性反接 (I009)");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("P0-3 & P0-4 & P1-1: 器件库缓存自动注入、客户端 DRC 先打开图页、无头截图离线 PNG 兜底", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "lineda-mfg-fixes-"));
  const runtime = makeSilentRuntime();
  let schDrcOpenedPage = false;

  const mockRunner: CliProcessRunner = {
    async exec(_bin: string, args: readonly string[]): Promise<CliExecOutput> {
      const cmd = args[0];
      if (cmd === "--help") return { exitCode: 0, stdout: "ok", stderr: "" };
      if (cmd === "doctor") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, value: { bridgeVersion: "4.1.126", connected: true } }),
          stderr: ""
        };
      }
      if (cmd === "open") {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: { sessionId: "s-1" } }), stderr: "" };
      }
      if (cmd === "session" && (args[1] === "close" || args[1] === "abort")) {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: true }), stderr: "" };
      }
      if (cmd === "invoke") {
        const cfIdx = args.indexOf("--code-file");
        const codeFile = cfIdx >= 0 ? args[cfIdx + 1] : undefined;
        const code = codeFile ? await readFile(codeFile, "utf-8") : "";

        if (code.includes("lib_Symbol.getGeometry")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              value: {
                device: { uuid: "dev-1", name: "CUSTOM_IC", supplierId: "C999999" },
                symbol: {
                  pins: [
                    { number: "1", name: "IN", x: -20, y: 0 },
                    { number: "2", name: "OUT", x: 20, y: 0 }
                  ]
                },
                footprint: {
                  pads: [
                    { number: "1", x: -30, y: 0, width: 30, height: 30, layerId: 1 },
                    { number: "2", x: 30, y: 0, width: 30, height: 30, layerId: 1 }
                  ]
                }
              }
            }),
            stderr: ""
          };
        }
        if (code.includes("sch_Drc.check")) {
          schDrcOpenedPage =
            code.includes("getAllSchematicPagesInfo") && code.includes("openDocument");
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, value: { passed: true, violations: [], checkedPages: 1 } }),
            stderr: ""
          };
        }
        if (code.includes("getCurrentRenderedAreaImage")) {
          // 模拟无头客户端返回空画布帧
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              value: { captured: [{ kind: "sch", title: "P1", base64: null }, { kind: "pcb", title: "PCB1", base64: null }] }
            }),
            stderr: ""
          };
        }
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected call" };
    },
    spawnDetached(): void {}
  };

  try {
    await runtime.startAll([
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build" } },
      { plugin: createModePolicyPlugin(), config: { rootDir: workDir, requireApprovalInBuild: false } },
      { plugin: createToolsPlugin(), config: {} },
      { plugin: createEdaCliPlugin(), config: { rootDir: workDir, binaryPath: "mock-lceda", runner: mockRunner } },
      { plugin: createEdaLibraryPlugin(), config: {} },
      { plugin: createEdaEprj3Plugin(), config: { rootDir: workDir } },
      { plugin: createEdaManufacturePlugin(), config: { rootDir: workDir } }
    ]);

    const executor = runtime.getService(ToolExecutorKey);
    // 1. 先解析 C999999 写入器件库缓存
    const libRes = await executor.execute({
      id: "lib-1",
      name: "eda_lib_resolve",
      rawArguments: JSON.stringify({ lcsc: "C999999" })
    });
    assert.equal(libRes.ok, true, libRes.output);

    // 2. DesignSpec 中仅填 lcsc: "C999999" 且不传 customPins/customPads，离线混合模式下也应自动注入成功
    const buildRes = await executor.execute({
      id: "build-1",
      name: "eda_project_build",
      rawArguments: JSON.stringify({
        projectDir: "cached-ic-proj",
        mode: "offline",
        design: {
          projectName: "Cached_IC_Proj",
          board: { widthMm: 25, heightMm: 20, layers: 2 },
          components: [
            { ref: "U1", value: "CUSTOM_IC", symbol: "MY_CUSTOM_SYM", footprint: "MY_CUSTOM_FP", lcsc: "C999999" },
            { ref: "R1", value: "10k", symbol: "RES", footprint: "R0805" }
          ],
          nets: {
            VIN: ["U1.1", "R1.1"],
            GND: ["U1.2", "R1.2"]
          },
          sch: {
            autoWire: true,
            place: [
              { ref: "U1", x: 100, y: 200 },
              { ref: "R1", x: 220, y: 200 }
            ]
          },
          pcb: {
            autoPlace: true
          }
        }
      })
    });
    assert.equal(buildRes.ok, true, buildRes.output);
    const parsedBuild = JSON.parse(buildRes.output) as { ok: boolean; written: boolean };
    assert.equal(parsedBuild.ok, true);
    assert.equal(parsedBuild.written, true);

    // 3. 客户端原理图 DRC 脚本必须先打开图页再执行 check
    const mfg = runtime.getService(EdaManufactureServiceKey);
    const drcRes = await mfg.runClientSchDrc("cached-ic-proj");
    assert.equal(drcRes.ok, true);
    assert.equal(schDrcOpenedPage, true, "CLIENT_SCH_DRC_SCRIPT 必须先 getAllSchematicPagesInfo 并 openDocument");

    // 4. 无头截图返回空帧时自动降级为真实有效 PNG 离线渲染预览
    const shotRes = await mfg.captureScreenshots("cached-ic-proj", {
      outDir: "shots",
      doc: "both"
    });
    assert.equal(shotRes.ok, true);
    assert.equal(shotRes.images.length, 2);
    for (const img of shotRes.images) {
      assert.ok(existsSync(img.filePath), `应写出离线预览 PNG: ${img.filePath}`);
      assert.match(img.anchorSummary, /离线几何渲染预览/);
      const bytes = await readFile(img.filePath);
      // 校验 PNG 文件魔数 89 50 4E 47 0D 0A 1A 0A
      assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    }
  } finally {
    await runtime.shutdown();
    await rm(workDir, { recursive: true, force: true });
  }
});
