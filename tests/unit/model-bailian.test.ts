import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ModelRequest } from "lincode/sdk";
import { BailianModelProvider } from "../../src/plugins/model-bailian.ts";
import {
  clearPersistedBailianModel,
  readPersistedBailianModel,
  resolveLinEdaProfile,
  writePersistedBailianModel
} from "../../src/eda/shared/bailian-config.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const commonOptions = {
  providerLabel: "阿里云百炼",
  baseUrl: "https://bailian.example/v1",
  model: "deepseek-v4-pro-0813",
  contextWindow: 1_000_000,
  maxOutputTokens: 384_000,
  apiKeyEnvName: "BAILIAN_API_KEY",
  apiKey: "test-key",
  enableThinking: true,
  timeoutMs: 1000,
  maxRequestMs: 30_000,
  webSearch: "off",
  reasoningEffort: undefined,
  maxCalls: 5,
  defaultMaxTokens: 128
} as const;

test("独立角色的工具白名单不被百炼或 DeepSeek 内置搜索扩展", async () => {
  for (const webSearch of ["bailian", "deepseek"] as const) {
    const provider = new BailianModelProvider({
      ...commonOptions, webSearch,
      fetchImpl: async (_, init) => {
        const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        assert.equal(payload["enable_search"], undefined);
        assert.equal(payload["tools"], undefined);
        return Response.json({ choices: [{ finish_reason: "stop", message: { content: "完成" } }] });
      }
    });
    await provider.complete({ messages: [{ role: "user", content: "审核" }], tools: [], restrictTools: true });
  }
});

test("解析百炼缓存命中量，缺失时保持未知", async () => {
  for (const [cache, expected] of [
    [{ prompt_tokens_details: { cached_tokens: 7 } }, 7],
    [{ prompt_cache_hit_tokens: 4 }, 4],
    [{ prompt_tokens_details: { cached_tokens: 0 } }, 0],
    [{}, undefined],
    [{ prompt_tokens_details: { cached_tokens: "7" } }, undefined],
    [{ prompt_cache_hit_tokens: -1 }, undefined],
    [{ prompt_cache_hit_tokens: 11 }, undefined]
  ] as const) {
    const provider = new BailianModelProvider({
      ...commonOptions,
      fetchImpl: async () => Response.json({
        choices: [{ finish_reason: "stop", message: { content: "完成" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, ...cache }
      })
    });
    const response = await provider.complete({ messages: [{ role: "user", content: "测试" }] });
    assert.equal(response.usage?.cachedPromptTokens, expected);
  }
});

test("流式百炼响应保留缓存命中量", async () => {
  const data = { choices: [{ finish_reason: "stop", delta: { content: "完成" } }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_cache_hit_tokens: 4 } };
  const provider = new BailianModelProvider({ ...commonOptions,
    fetchImpl: async () => new Response("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n") });
  let cached: number | undefined;
  for await (const event of provider.completeStream({ messages: [{ role: "user", content: "测试" }] })) {
    if (event.type === "done") cached = event.response.usage?.cachedPromptTokens;
  }
  assert.equal(cached, 4);
});

test("按百炼凭据与持久化偏好选择默认全局配置", () => {
  assert.equal(resolveLinEdaProfile(undefined, true), "bailian-flash");
  assert.equal(resolveLinEdaProfile(undefined, false), "mock");
  assert.equal(resolveLinEdaProfile(undefined, true, "deepseek-v4-pro-0813"), "bailian-pro");
  assert.equal(resolveLinEdaProfile(undefined, true, "deepseek-v4.1-flash-1214"), "bailian-flash");
  assert.equal(resolveLinEdaProfile("bailian-pro", false), "bailian-pro");
  assert.equal(resolveLinEdaProfile("bailian-flash", true, "deepseek-v4-pro-0813"), "bailian-flash");
  assert.throws(() => resolveLinEdaProfile("unknown", false), /LINEDA_DEFAULT_PROFILE/);

  const dir = mkdtempSync(join(tmpdir(), "lineda-pref-"));
  const prefPath = join(dir, "model-preference.json");
  try {
    assert.equal(readPersistedBailianModel(prefPath), undefined);
    assert.equal(writePersistedBailianModel("deepseek-v4-pro-0813", prefPath), true);
    assert.equal(readPersistedBailianModel(prefPath), "deepseek-v4-pro-0813");
    assert.equal(writePersistedBailianModel("deepseek-v4.1-flash-1017", prefPath), true);
    assert.equal(readPersistedBailianModel(prefPath), "deepseek-v4.1-flash-1017");
    clearPersistedBailianModel(prefPath);
    assert.equal(readPersistedBailianModel(prefPath), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("仅对只读预检移除冗余闭括号，不修补截断、混合文本或写入调用", async () => {
  const valid = JSON.stringify({ design: { projectName: "sensor}" } });
  const inputs = [valid, valid + "}", valid + "}}", valid.slice(0, -1), valid + "txt}", valid + "}"];
  const provider = new BailianModelProvider({
    ...commonOptions, fetchImpl: async () => Response.json({ choices: [{ finish_reason: "tool_calls",
      message: { content: "", tool_calls: inputs.map((args, i) => ({
        id: String(i), type: "function",
        function: { name: i === 5 ? "eda_project_build" : "eda_design_plan", arguments: args }
      })) }
    }] })
  });
  const result = await provider.complete({ messages: [{ role: "user", content: "check" }] });
  assert.deepEqual(result.toolCalls?.map((c) => c.rawArguments), [valid, valid, valid, ...inputs.slice(3)]);
});

test("Pro 精简首轮工具，发现后恢复完整定义，不能超出本轮注册范围", async () => {
  const sent: string[][] = [];
  const provider = new BailianModelProvider({
    ...commonOptions, compactTools: true, enableThinking: false, temperature: 0.3, reasoningEffort: "low",
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      assert.equal(body["temperature"], 0.3);
      assert.equal(body["enable_thinking"], false);
      assert.equal(body["reasoning_effort"], undefined);
      sent.push((body["tools"] as { function: { name: string } }[]).map((t) => t.function.name));
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
    }
  });
  const tools = ["discover_tools", "eda_design_plan", "eda_cli_invoke", "eda_pcb_rules"].map((name) =>
    ({ name, description: name, parameters: { type: "object" as const, properties: {} } }));
  const messages: ModelRequest["messages"] = [{ role: "user", content: "设计" }];
  await provider.complete({ messages, tools });
  await provider.complete({ messages: [...messages,
    { role: "assistant", content: "", toolCalls: [{ id: "d", name: "discover_tools", rawArguments: '{"query":"规则"}' }] },
    { role: "tool", toolName: "discover_tools", toolCallId: "d", content: '[{"name":"eda_pcb_rules"},{"name":"fake"}]' }
  ], tools });
  await provider.complete({ messages: [{ role: "user", content: "请使用 eda_cli_invoke" }], tools });
  assert.deepEqual(sent, [["discover_tools", "eda_design_plan"],
    ["discover_tools", "eda_design_plan", "eda_pcb_rules"], ["discover_tools", "eda_design_plan", "eda_cli_invoke"]]);
});

test("eda_tool_search 懒加载首轮仅发送核心工具，检索命中后动态注入对应工具完整定义", async () => {
  const sent: string[][] = [];
  const provider = new BailianModelProvider({
    ...commonOptions, compactTools: true,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push((body["tools"] as { function: { name: string } }[]).map((t) => t.function.name));
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
    }
  });
  const tools = ["eda_tool_search", "eda_design_plan", "eda_pcb_pour", "eda_render_screenshot", "eda_export_mfg"].map((name) =>
    ({ name, description: name, parameters: { type: "object" as const, properties: {} } }));
  const messages: ModelRequest["messages"] = [{ role: "user", content: "设计并铺铜" }];
  await provider.complete({ messages, tools });
  await provider.complete({
    messages: [
      ...messages,
      { role: "assistant", content: "", toolCalls: [{ id: "ts1", name: "eda_tool_search", rawArguments: '{"query":"铺铜"}' }] },
      { role: "tool", toolName: "eda_tool_search", toolCallId: "ts1", content: JSON.stringify({ ok: true, tools: [{ name: "eda_pcb_pour" }, { name: "nonexistent" }] }) }
    ],
    tools
  });
  assert.deepEqual(sent, [
    ["eda_tool_search", "eda_design_plan"],
    ["eda_tool_search", "eda_design_plan", "eda_pcb_pour"]
  ]);
});

test("布线终止回执只让当前请求收尾，不受普通文本干扰，不影响下一轮", async () => {
  const flags: boolean[] = [];
  const provider = new BailianModelProvider({
    ...commonOptions, webSearch: "deepseek",
    fetchImpl: async (_input, init) => {
      const body: unknown = JSON.parse(String(init?.body));
      flags.push(isRecord(body) && Array.isArray(body["tools"]));
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "done" } }] });
    }
  });
  const content = '{"ok":false,"outcome":{"code":"convergence-stop"}}';
  const messages: ModelRequest["messages"] = [
    { role: "assistant", content: "", toolCalls: [{ id: "r", name: "eda_route_design", rawArguments: "{}" }] },
    { role: "tool", toolName: "eda_route_design", toolCallId: "r", content }
  ];
  const tools: ModelRequest["tools"] = [{ name: "eda_cli_invoke", description: "CLI", parameters: { type: "object", properties: {} } }];
  await provider.complete({ messages, tools });
  await provider.complete({ messages: [...messages, { role: "user", content }], tools });
  await provider.complete({ messages: [
    { role: "assistant", content: "", toolCalls: [{ id: "v", name: "eda_pcb_autoroute", rawArguments: "{}" }] },
    { role: "tool", toolName: "eda_pcb_autoroute", toolCallId: "v", content: JSON.stringify({
      ok: false, stalled: true, persistence: "pending", outcome: { code: "repair-required" }
    }) }
  ], tools });
  assert.deepEqual(flags, [false, true, true]);
});

test("8df2 收尾请求即使百炼仍返回未知工具也不执行，流式与非流式一致", async () => {
  const call = { index: 0, id: "bad", function: { name: "eda_project_query", arguments: "{}" } };
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      const delta = { content: "继续调用", tool_calls: [call] };
      const data = { choices: [{ finish_reason: "tool_calls", message: delta, delta }] };
      return String(init?.body).includes('"stream":true')
        ? new Response("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n") : Response.json(data);
    }
  });
  const req: ModelRequest = { messages: [
    { role: "assistant", content: "", toolCalls: [{ id: "r", name: "eda_route_design", rawArguments: "{}" }] },
    { role: "tool", toolName: "eda_route_design", toolCallId: "r",
      content: '{"ok":false,"route":{"missingTracks":26,"unroutedNets":["CC2"]},"outcome":{"code":"convergence-stop"}}' }
  ] };
  const result = await provider.complete(req);
  assert.equal(result.toolCalls, undefined);
  assert.match(result.content, /26 段.*CC2/s);
  let final;
  for await (const event of provider.completeStream(req)) final = event;
  assert.ok(final?.type === "done" && final.response.finishReason === "stop" && !final.response.toolCalls);
  assert.equal(final.response.content, result.content);
  const message = "落盘待核对：未确认走线 2 条、过孔 0 个。";
  const gap = "磁盘未覆盖 GND L2 (360,240) → (430,240)，宽 16 mil";
  const stopped = await provider.complete({ messages: [
    req.messages[0]!,
    { role: "tool", toolName: "eda_route_design", toolCallId: "r", content: JSON.stringify({
      ok: false, outcome: { code: "convergence-stop" },
      route: { missingTracks: 2, missingVias: 0, message, warnings: [message, gap], unroutedNets: ["GND"] }
    }) }
  ] });
  assert.equal(stopped.content.split(message).length, 2);
  assert.ok(stopped.content.includes(gap));
  assert.doesNotMatch(stopped.content, /磁盘未确认 2 段/);
});

test("收尾与正常模式均拦截泄漏的原始 DSML 标记，合法工具调用自动恢复、未知工具拒绝执行", async () => {
  const dsmlUnknown = `<｜DSML｜ calls>\n<｜DSML｜ invoke name="eda_verify_design">\n<｜DSML｜ parameter name="projectDir" string="true">E:\\LinEDA\\output\\p1</｜DSML｜ parameter>\n<｜DSML｜ parameter name="verifyOnly" string="false">true</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>`;
  const dsmlValid = `准备校验。\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="eda_verify_all">\n<｜DSML｜ parameter name="projectDir" string="true">E:\\LinEDA\\output\\p1</｜DSML｜ parameter>\n<｜DSML｜ parameter name="checkRouted" string="false">true</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>`;
  const tools: ModelRequest["tools"] = [
    { name: "eda_verify_all", description: "verify", parameters: { type: "object", properties: {} } }
  ];

  // 1) 收尾模式下泄漏 DSML：流式与非流式均替换为干净中文收尾报告
  const stopProvider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      const data = { choices: [{ finish_reason: "stop", message: { content: dsmlUnknown }, delta: { content: dsmlUnknown } }] };
      return String(init?.body).includes('"stream":true')
        ? new Response("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n")
        : Response.json(data);
    }
  });
  const stopReq: ModelRequest = {
    messages: [
      { role: "assistant", content: "", toolCalls: [{ id: "r", name: "eda_route_design", rawArguments: "{}" }] },
      {
        role: "tool", toolName: "eda_route_design", toolCallId: "r",
        content: '{"ok":false,"route":{"missingTracks":1,"unroutedNets":["VBUS"]},"outcome":{"code":"convergence-stop"}}'
      }
    ]
  };
  const stopSync = await stopProvider.complete(stopReq);
  assert.equal(stopSync.toolCalls, undefined);
  assert.doesNotMatch(stopSync.content, /DSML/i);
  assert.match(stopSync.content, /VBUS/);
  let stopStreamDone;
  for await (const event of stopProvider.completeStream(stopReq)) stopStreamDone = event;
  assert.ok(stopStreamDone?.type === "done" && stopStreamDone.response.content === stopSync.content);

  // 2) 正常模式下泄漏已注册工具的 DSML：自动恢复为结构化 toolCalls（流式与非流式一致）
  const recoverProvider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      const data = { choices: [{ finish_reason: "stop", message: { content: dsmlValid }, delta: { content: dsmlValid } }] };
      return String(init?.body).includes('"stream":true')
        ? new Response("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n")
        : Response.json(data);
    }
  });
  const normalReq: ModelRequest = { messages: [{ role: "user", content: "检查工程" }], tools };
  const recSync = await recoverProvider.complete(normalReq);
  assert.equal(recSync.finishReason, "tool_calls");
  assert.equal(recSync.content, "准备校验。");
  assert.equal(recSync.toolCalls?.length, 1);
  assert.equal(recSync.toolCalls?.[0]?.name, "eda_verify_all");
  assert.deepEqual(JSON.parse(recSync.toolCalls?.[0]?.rawArguments ?? "{}"), {
    projectDir: "E:\\LinEDA\\output\\p1",
    checkRouted: true
  });
  let recStreamDone;
  for await (const event of recoverProvider.completeStream(normalReq)) recStreamDone = event;
  assert.ok(recStreamDone?.type === "done" && recStreamDone.response.finishReason === "tool_calls");
  assert.equal(recStreamDone.response.toolCalls?.[0]?.name, "eda_verify_all");

  // 3) 正常模式下泄漏未注册工具：剥离 DSML 并拦截，不产生 toolCalls
  const rejectProvider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async () => Response.json({ choices: [{ finish_reason: "stop", message: { content: dsmlUnknown } }] })
  });
  const rejected = await rejectProvider.complete(normalReq);
  assert.equal(rejected.finishReason, "stop");
  assert.equal(rejected.toolCalls, undefined);
  assert.doesNotMatch(rejected.content, /<\s*[｜|]\s*DSML/i);
  assert.match(rejected.content, /已拦截/);
});

test("eda_design_plan 收敛停止时向用户输出完整错误清单与继续修复指引，不泄露内部提示词", async () => {
  let called = 0;
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async () => {
      called += 1;
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "unused" } }] });
    }
  });
  const planStopContent = JSON.stringify({
    ok: false,
    errors: [
      { code: "PRE007", message: "网表声明冲突：引脚 'R8.1' 同时出现在网络 'VBUS' 与 'CHRG_LED' 中", fixHint: "确保 R8.1 仅归属一个网络" },
      { code: "PRE003", message: "网络 'CHRG_LED' 断路", fixHint: "检查连线" }
    ],
    convergence: { attempt: 8, stop: true, reason: "该工程累计预检失败达到 8 次" },
    outcome: {
      code: "convergence-stop",
      summary: "网表声明冲突",
      nextStep: "停止修改 DesignSpec；向用户报告该错误、已尝试的修正与需要用户提供的信息。"
    }
  });
  const req: ModelRequest = {
    messages: [
      { role: "assistant", content: "", toolCalls: [{ id: "p1", name: "eda_design_plan", rawArguments: "{}" }] },
      { role: "tool", toolName: "eda_design_plan", toolCallId: "p1", content: planStopContent }
    ]
  };
  const res = await provider.complete(req);
  assert.equal(called, 0);
  assert.match(res.content, /该工程累计预检失败达到 8 次/);
  assert.match(res.content, /PRE007.*R8\.1/);
  assert.match(res.content, /继续修复/);
  assert.doesNotMatch(res.content, /停止修改 DesignSpec/);
});

test("只读回执后残句最多续接一次，流式和非流式累计用量并保留工具调用", async () => {
  for (const stream of [false, true]) {
    let calls = 0;
    const name = stream ? "eda_pcb_ratlines" : "eda_design_plan";
    const fragment = stream ? "检查结果：数据已返" : "修正 patch：";
    const provider = new BailianModelProvider({
      ...commonOptions, enableThinking: false,
      fetchImpl: async () => {
        calls++;
        const delta = calls === 1 ? { content: fragment } : {
          content: "", tool_calls: [{ id: "next", type: "function", function: { name, arguments: '{"net":"CLK"}' } }]
        };
        const data = { choices: [{ finish_reason: calls === 1 ? "stop" : "tool_calls", message: delta, delta }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } };
        return stream && calls === 1 ? new Response("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n") : Response.json(data);
      }
    });
    const req: ModelRequest = {
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "old", name, rawArguments: "{}" }] },
        { role: "tool", toolName: name, toolCallId: "old", content: stream ? '{"ok":true}' : '{"ok":false,"draftId":"d"}' }
      ], tools: [{ name, description: "test", parameters: { type: "object", properties: {} } }]
    };
    let response;
    if (stream) {
      for await (const event of provider.completeStream(req)) if (event.type === "done") response = event.response;
    } else response = await provider.complete(req);
    assert.equal(calls, 2);
    assert.equal(response?.usage?.totalTokens, 24);
    assert.equal(response?.toolCalls?.[0]?.id, "next");
  }
});

test("检索后明确要核验引脚但未调用工具时仅续接一次只读解析", async () => {
  let calls = 0;
  const provider = new BailianModelProvider({
    ...commonOptions, enableThinking: false,
    fetchImpl: async (_, init) => {
      calls++;
      if (calls === 2) {
        const body = JSON.parse(String(init?.body)) as { tools: { function: { name: string } }[] };
        assert.deepEqual(body.tools.map((tool) => tool.function.name), ["eda_lib_resolve"]);
      }
      if (calls === 1) return Response.json({ choices: [{ finish_reason: "stop", message: { content: "选 C12345，先核验其引脚。" } }] });
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: "",
        tool_calls: ["C98765", "C12345"].map((lcsc) => ({ id: lcsc, type: "function",
          function: { name: "eda_lib_resolve", arguments: JSON.stringify({ lcsc }) } }))
      } }] });
    }
  });
  const response = await provider.complete({
    messages: [
      { role: "assistant", content: "", toolCalls: [{ id: "old", name: "eda_lib_search", rawArguments: "{}" }] },
      { role: "tool", toolName: "eda_lib_search", toolCallId: "old", content: '{"count":1,"items":[{"supplierId":"C12345"}]}' }
    ],
    tools: ["eda_project_build", "eda_lib_resolve"].map((name) => ({ name, description: "test", parameters: { type: "object", properties: {} } }))
  });
  assert.equal(calls, 2);
  assert.deepEqual(response.toolCalls?.map((c) => c.id), ["C12345"]);
});

test("截断回执的续接仅可分块读取，拒绝模型擅自返回写工具", async () => {
  let calls = 0;
  const provider = new BailianModelProvider({ ...commonOptions, enableThinking: false, fetchImpl: async (_, init) => {
    if (++calls === 1) return Response.json({ choices: [{ finish_reason: "stop", message: { content: "查询：网络已更" } }] });
    const body = JSON.parse(String(init?.body)) as { tools: { function: { name: string } }[] };
    assert.deepEqual(body.tools.map((t) => t.function.name), ["read_tool_output"]);
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [
      { id: "unsafe", type: "function", function: { name: "eda_project_build", arguments: "{}" } }
    ] } }] });
  } });
  const result = await provider.complete({ messages: [
    { role: "assistant", content: "", toolCalls: [{ id: "query", name: "eda_pcb_ratlines", rawArguments: "{}" }] },
    { role: "tool", toolName: "eda_pcb_ratlines", toolCallId: "query",
      content: '...[输出已截断；完整引用: tool-output-5，用 read_tool_output 分块回取]' }
  ], tools: ["read_tool_output", "eda_project_build"].map((name) => ({ name, description: name, parameters: { type: "object", properties: {} } })) });
  assert.equal(calls, 2);
  assert.equal(result.toolCalls, undefined);
  assert.match(result.content, /未执行/);
});

test("明确停止、写入回执及正常答复不续接，反复半句也只追加一次", async () => {
  for (const [name, text, expected] of [
    ["eda_design_plan", "已停止，准备提交：", 1], ["eda_project_build", "修正 patch：", 1],
    ["eda_geometry_query", "结果正常。", 1], ["eda_geometry_query", "更新布局：", 2]
  ] as const) {
    let calls = 0;
    const provider = new BailianModelProvider({ ...commonOptions, enableThinking: false, fetchImpl: async () => {
      calls++;
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: text } }] });
    } });
    await provider.complete({ messages: [
      { role: "assistant", content: "", toolCalls: [{ id: "a", name, rawArguments: "{}" }] },
      { role: "tool", toolName: name, toolCallId: "a", content: '{"ok":true}' }
    ], tools: [{ name, description: "test", parameters: { type: "object", properties: {} } }] });
    assert.equal(calls, expected);
  }
});

test("Pro 非思考模式保留工具链，不再回传历史推理或 effort", async () => {
  const provider = new BailianModelProvider({
    ...commonOptions, enableThinking: false, reasoningEffort: "low",
    fetchImpl: async (_input, init) => {
      const body: unknown = JSON.parse(String(init?.body));
      assert.ok(isRecord(body));
      assert.equal(body["enable_thinking"], false);
      assert.equal(body["reasoning_effort"], undefined);
      assert.doesNotMatch(String(init?.body), /reasoning_content|old-thought/);
      assert.match(String(init?.body), /"tool_call_id":"lib1"/);
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "done" } }] });
    }
  });
  await provider.complete({ messages: [
    { role: "assistant", content: "", reasoningContent: "old-thought",
      toolCalls: [{ id: "lib1", name: "eda_lib_search", rawArguments: "{}" }] },
    { role: "tool", toolCallId: "lib1", toolName: "eda_lib_search", content: "{}" }
  ] });
});

test("百炼请求启用思考并序列化图片与内置工具调用", async () => {
  let sentPayload: Record<string, unknown> | undefined;
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      assert.equal(init?.method, "POST");
      assert.equal(init?.headers && new Headers(init.headers).get("authorization"), "Bearer test-key");
      const body = init?.body;
      if (typeof body !== "string") {
        throw new Error("Expected request body string");
      }
      sentPayload = JSON.parse(body) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{
            finish_reason: "tool_calls",
            message: {
              content: "",
              reasoning_content: "reasoning",
              tool_calls: [{
                id: "call_1",
                function: { name: "report_color", arguments: "{\"color\":\"red\"}" }
              }]
            }
          }],
          usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
  });
  const request: ModelRequest = {
    messages: [{
      role: "user",
      content: "识别图片颜色并调用工具",
      parts: [{
        type: "image",
        source: { type: "base64", mediaType: "image/png", data: "aW1hZ2U=" }
      }]
    }],
    tools: [{
      name: "report_color",
      description: "Report the detected color",
      parameters: { type: "object", properties: { color: { type: "string" } } }
    }]
  };

  const response = await provider.complete(request);
  assert.equal(provider.name, "阿里云百炼:deepseek-v4-pro-0813");
  assert.equal(provider.thinkingLevel, "enabled");
  assert.equal(provider.contextWindow, 1_000_000);
  assert.equal(provider.maxOutputTokens, 384_000);
  assert.equal(response.reasoningContent, "reasoning");
  assert.deepEqual(response.toolCalls, [{
    id: "call_1",
    name: "report_color",
    rawArguments: "{\"color\":\"red\"}"
  }]);

  assert.ok(sentPayload);
  assert.equal(sentPayload["enable_thinking"], true);
  assert.equal(sentPayload["model"], "deepseek-v4-pro-0813");
  const messages = sentPayload["messages"];
  assert.ok(Array.isArray(messages));
  const userMessage = messages[0];
  assert.ok(isRecord(userMessage));
  const content = userMessage["content"];
  assert.ok(Array.isArray(content));
  const imageBlock = content.find((block) => isRecord(block) && "image_url" in block);
  assert.ok(isRecord(imageBlock));
  const imageUrl = imageBlock["image_url"];
  assert.ok(isRecord(imageUrl));
  assert.equal(imageUrl["url"], "data:image/png;base64,aW1hZ2U=");
  assert.deepEqual(sentPayload["tools"], [{
    type: "function",
    function: {
      name: "report_color",
      description: "Report the detected color",
      parameters: { type: "object", properties: { color: { type: "string" } } }
    }
  }]);
});

test("百炼非流式续轮只回传带工具调用的 assistant reasoning_content", async () => {
  let sentPayload: Record<string, unknown> | undefined;
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      const body = init?.body;
      if (typeof body !== "string") {
        throw new Error("Expected request body string");
      }
      sentPayload = JSON.parse(body) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{
            finish_reason: "stop",
            message: { content: "done" }
          }]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
  });

  await provider.complete({
    messages: [
      {
        role: "assistant",
        content: "",
        reasoningContent: "R1",
        toolCalls: [{ id: "call_history", name: "report_color", rawArguments: "{}" }]
      },
      { role: "tool", content: "ok", toolCallId: "call_history", toolName: "report_color" },
      { role: "assistant", content: "普通回复", reasoningContent: "不应回传" }
    ]
  });

  assert.ok(sentPayload);
  const messages = sentPayload["messages"];
  assert.ok(Array.isArray(messages));
  const toolAssistant = messages[0];
  assert.ok(isRecord(toolAssistant));
  assert.equal(toolAssistant["reasoning_content"], "R1");
  const plainAssistant = messages[2];
  assert.ok(isRecord(plainAssistant));
  assert.equal("reasoning_content" in plainAssistant, false);
});

test("百炼流式响应保留思考、文本和分片工具调用", async () => {
  const encoder = new TextEncoder();
  const frames = [
    { choices: [{ delta: { reasoning_content: "thinking ", tool_calls: [{
      index: 0,
      function: { name: "report_color", arguments: "{\"color\":" }
    }] } }] },
    { choices: [{ delta: { content: "red", tool_calls: [{
      index: 0,
      function: { arguments: "\"red\"}" }
    }] }, finish_reason: "tool_calls" }] },
    "[DONE]"
  ];
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      const body = init?.body;
      if (typeof body !== "string") {
        throw new Error("Expected request body string");
      }
      const payload = JSON.parse(body) as Record<string, unknown>;
      assert.equal(payload["stream"], true);
      assert.equal(payload["enable_thinking"], true);
      const messages = payload["messages"];
      assert.ok(Array.isArray(messages));
      assert.equal((messages[0] as Record<string, unknown>)["reasoning_content"], "R1");
      assert.equal("reasoning_content" in (messages[2] as Record<string, unknown>), false);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const frame of frames) {
              const data = frame === "[DONE]" ? frame : JSON.stringify(frame);
              controller.enqueue(encoder.encode(`data: ${data}\n\n`));
            }
            controller.close();
          }
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    }
  });

  const events = [];
  for await (const event of provider.completeStream({
    messages: [
      {
        role: "assistant",
        content: "",
        reasoningContent: "R1",
        toolCalls: [{ id: "call_history", name: "report_color", rawArguments: "{}" }]
      },
      { role: "tool", content: "ok", toolCallId: "call_history", toolName: "report_color" },
      { role: "assistant", content: "普通回复", reasoningContent: "不应回传" }
    ]
  })) {
    events.push(event);
  }
  assert.deepEqual(events.slice(0, 2), [
    { type: "reasoning_delta", delta: "thinking " },
    { type: "text_delta", delta: "red" }
  ]);
  const done = events.at(-1);
  assert.ok(done?.type === "done");
  assert.equal(done.response.reasoningContent, "thinking ");
  assert.equal(done.response.toolCalls?.[0]?.name, "report_color");
  assert.equal(done.response.toolCalls?.[0]?.rawArguments, "{\"color\":\"red\"}");
  assert.match(done.response.toolCalls?.[0]?.id ?? "", /^bailian_/);
});

test("百炼为缺失或重复响应 ID 补齐唯一 ID，并安全修复完整旧历史", async () => {
  let sentMessages: unknown;
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async (_input, init) => {
      const body = init?.body;
      if (typeof body !== "string") throw new Error("Expected request body string");
      sentMessages = (JSON.parse(body) as Record<string, unknown>)["messages"];
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            content: "",
            tool_calls: [
              { function: { name: "first", arguments: "{}" } },
              { id: "dup", function: { name: "second", arguments: "{}" } },
              { id: "dup", function: { name: "third", arguments: "{}" } }
            ]
          }
        }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
  });
  const response = await provider.complete({
    messages: [
      { role: "assistant", content: "", toolCalls: [
        { id: "", name: "first", rawArguments: "{}" },
        { id: "", name: "second", rawArguments: "{}" }
      ] },
      { role: "tool", content: "ok", toolCallId: "", toolName: "first" },
      { role: "tool", content: "ok", toolCallId: "", toolName: "second" }
    ]
  });
  const history = sentMessages as Array<Record<string, unknown>>;
  const assistant = history[0]!;
  const priorCalls = assistant["tool_calls"] as Array<Record<string, unknown>>;
  const firstId = priorCalls[0]!["id"];
  const secondId = priorCalls[1]!["id"];
  assert.equal(typeof firstId, "string");
  assert.equal(typeof secondId, "string");
  assert.notEqual(firstId, secondId);
  assert.equal((history[1] as Record<string, unknown>)["tool_call_id"], firstId);
  assert.equal((history[2] as Record<string, unknown>)["tool_call_id"], secondId);

  await provider.complete({
    messages: [
      { role: "assistant", content: "", toolCalls: [
        { id: "", name: "first", rawArguments: "{}" },
        { id: "", name: "second", rawArguments: "{}" }
      ] },
      { role: "tool", content: "ok", toolCallId: "", toolName: "first" },
      { role: "tool", content: "ok", toolCallId: "", toolName: "second" }
    ]
  });
  const retriedHistory = sentMessages as Array<Record<string, unknown>>;
  const retriedCalls = retriedHistory[0]!["tool_calls"] as Array<Record<string, unknown>>;
  assert.deepEqual(retriedCalls.map((call) => call["id"]), [firstId, secondId]);

  const calls = response.toolCalls;
  assert.ok(calls);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.id.length > 0));
  assert.equal(new Set(calls.map((call) => call.id)).size, 3);
  assert.equal(calls[1]!.id, "dup", "保留首个可用 ID");
});

test("百炼拒绝无法按顺序证明对应关系的旧工具调用历史", async () => {
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async () => new Response("{}", { status: 200 })
  });
  await assert.rejects(provider.complete({
    messages: [
      { role: "assistant", content: "", toolCalls: [
        { id: "", name: "expected", rawArguments: "{}" }
      ] },
      { role: "tool", content: "wrong", toolCallId: "", toolName: "other" }
    ]
  }), /工具结果名称与对应 tool_call 不一致/);
});

/** 按 intervalMs 逐帧推送的 SSE 响应；holdOpen 时推完后保持连接不关闭，并像真实 fetch 一样响应 abort 信号 */
function sseResponse(chunks: readonly string[], init: RequestInit | undefined, intervalMs: number, holdOpen: boolean): Response {
  const encoder = new TextEncoder();
  const signal = init?.signal;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const abort = () => controller.error(new DOMException("This operation was aborted", "AbortError"));
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
      let index = 0;
      const timer = setInterval(() => {
        if (index >= chunks.length) {
          clearInterval(timer);
          if (!holdOpen) controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chunks[index++] ?? ""));
      }, intervalMs);
    }
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function reasoningFrame(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: text } }] })}\n\n`;
}

test("百炼流式响应长时间没有新数据时按空闲超时中断，并给出可读错误", async () => {
  const provider = new BailianModelProvider({
    ...commonOptions,
    timeoutMs: 150,
    fetchImpl: async (_input, init) => sseResponse([reasoningFrame("thinking")], init, 0, true)
  });
  await assert.rejects(async () => {
    for await (const _event of provider.completeStream({ messages: [{ role: "user", content: "hi" }] })) {
      // 持续读取直到请求被中断
    }
  }, /空闲超时.*首块 \d+ms.*末块 \d+ms/);
});

test("百炼流式响应被服务端或网络中途断开时，给出可读错误而不是 terminated", async () => {
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(reasoningFrame("thinking")));
            controller.error(new TypeError("terminated"));
          }
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      )
  });
  await assert.rejects(async () => {
    for await (const _event of provider.completeStream({ messages: [{ role: "user", content: "hi" }] })) {
      // 持续读取直到连接中断
    }
  }, /连接在响应中途被断开/);
});

test("百炼流静默断开时拒绝执行残缺工具调用", async () => {
  const delta = { tool_calls: [{ index: 0, id: "partial", function: { name: "eda_project_build", arguments: "{}" } }] };
  const provider = new BailianModelProvider({
    ...commonOptions,
    fetchImpl: async () => new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`)
  });
  await assert.rejects(async () => {
    for await (const event of provider.completeStream({ messages: [{ role: "user", content: "build" }] })) {
      assert.notEqual(event.type, "done");
    }
  }, /流提前结束/);
});

test("百炼流式响应持续输出时，空闲超时随数据到达重置", async () => {
  const frames = [...Array.from({ length: 8 }, (_, index) => reasoningFrame(`t${index} `)), "data: [DONE]\n\n"];
  const provider = new BailianModelProvider({
    // 整个响应约 540ms，超过 300ms 的空闲上限，但每帧间隔只有 60ms
    ...commonOptions,
    timeoutMs: 300,
    fetchImpl: async (_input, init) => sseResponse(frames, init, 60, false)
  });
  const events = [];
  for await (const event of provider.completeStream({ messages: [{ role: "user", content: "hi" }] })) {
    events.push(event);
  }
  const done = events.at(-1);
  assert.ok(done?.type === "done");
  assert.equal(done.response.reasoningContent, "t0 t1 t2 t3 t4 t5 t6 t7 ");
});

test("百炼按配置发送服务端联网工具与 reasoning_effort，默认都不发送", async () => {
  const sent: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  const messages = [{ role: "user" as const, content: "hi" }];
  const tools = [{
    name: "report_color",
    description: "report color",
    parameters: { type: "object" as const, properties: {} }
  }];
  await new BailianModelProvider({ ...commonOptions, fetchImpl }).complete({ messages, tools });
  await new BailianModelProvider({
    ...commonOptions, fetchImpl, webSearch: "deepseek", reasoningEffort: "low"
  }).complete({ messages, tools });
  await new BailianModelProvider({ ...commonOptions, fetchImpl, webSearch: "bailian" }).complete({ messages });

  const roleModel = new BailianModelProvider({ ...commonOptions, fetchImpl, reasoningEffort: "high" });
  await roleModel.complete({ messages, reasoningEffort: "low" });
  await roleModel.complete({ messages });
  assert.deepEqual(sent.slice(-2).map(v => v["reasoning_effort"]), ["low", "high"]);
  const [plain, deepseek, bailian] = sent;
  assert.equal("enable_search" in (plain ?? {}), false);
  assert.equal("reasoning_effort" in (plain ?? {}), false);
  assert.equal((plain?.["tools"] as unknown[] | undefined)?.length, 1);
  const deepseekTools = deepseek?.["tools"] as Record<string, unknown>[] | undefined;
  assert.deepEqual(deepseekTools?.slice(0, 2), [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }]);
  assert.equal(deepseekTools?.length, 3);
  assert.equal(deepseek?.["reasoning_effort"], "low");
  assert.equal(bailian?.["enable_search"], true);
  assert.equal("tools" in (bailian ?? {}), false);
});
