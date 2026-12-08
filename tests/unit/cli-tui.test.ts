import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { AgentRunnerKey } from "../../src/contracts/services.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createCalculatorToolPlugin } from "../../src/plugins/tool-calculator.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createCliTuiPlugin } from "../../src/plugins/cli-tui/index.ts";
import { createDialogSelectorPlugin } from "../../src/plugins/dialog-selector.ts";
import { displayWidth, stripAnsi } from "../../src/plugins/cli-tui/ansi.ts";
import { TuiRenderer, type TuiOutput } from "../../src/plugins/cli-tui/renderer.ts";
import {
  handleSlashCommand,
  handleSlashCommandAsync,
  listAllSlashCommands
} from "../../src/plugins/cli-tui/commands.ts";
import { parseSgrMouseEvent, RawTuiInput, type SgrMouseEvent } from "../../src/plugins/cli-tui/input.ts";
import type { DialogService, ModalSpec } from "../../src/contracts/services.ts";
import { EventEmitter } from "node:events";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import {
  ApprovalPortKey,
  DialogServiceKey,
  ModeServiceKey,
  PolicyServiceKey,
  SessionServiceKey,
  ToolRegistryKey,
  type SessionService,
  type ToolRegistry
} from "../../src/contracts/services.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import { formatUnifiedDiff, buildFileDiffPreview } from "../../src/tools/diff.ts";
import { createTuiApprovalPlugin } from "../../src/plugins/approval-tui.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function createBufferOutput(isTTY = false): { out: TuiOutput; text: () => string } {
  let buf = "";
  return {
    out: {
      isTTY,
      columns: 80,
      write(chunk: string) {
        buf += chunk;
      }
    },
    text: () => buf
  };
}

describe("cli-tui 插件与渲染器", () => {
  it("TuiRenderer 正确渲染欢迎框、流式增量文本、工具卡片与单轮摘要", () => {
    const { out, text } = createBufferOutput(false);
    const renderer = new TuiRenderer(out, false);

    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator", "read_file"],
      sessionCount: 0
    });
    renderer.beginTurn();
    renderer.startThinking(1);
    renderer.onTextDelta("计算");
    renderer.onTextDelta("中");
    renderer.onToolStart("c1", "calculator", '{"expression":"2+3"}');
    renderer.onToolEnd("c1", "calculator", true, "5");
    renderer.onTextDelta("结果是 5");
    renderer.onTurnEnd({
      status: "completed",
      steps: 2,
      toolCallsExecuted: 1,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
    });
    renderer.dispose();

    const output = text();
    assert.ok(output.includes("LinEDA"));
    assert.ok(output.includes("calculator, read_file"));
    assert.ok(output.includes("◆ 计算中"));
    assert.ok(output.includes("⚙ calculator"));
    assert.ok(output.includes("✓ 5"));
    assert.ok(output.includes("◆ 结果是 5"));
    assert.ok(output.includes("Build"));
    assert.ok(output.includes("15 tokens"));
  });

  it("handleSlashCommand 支持 /help, /tools, /clear, /exit 与未知命令", () => {
    const { out, text } = createBufferOutput(false);
    const renderer = new TuiRenderer(out, false);
    const model = new MockModelProvider(["ok"]);
    let cleared = false;

    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [
        {
          name: "calculator",
          description: "计算数学表达式",
          parameters: { type: "object", properties: {} },
          execute: async () => "0"
        }
      ],
      listSpecs: () => [],
      get: () => undefined
    };

    const fakeSession: SessionService = {
      getHistory: () => [{ role: "user", content: "hello" }],
      append: () => {},
      clear: () => {
        cleared = true;
      }
    };

    const ctx = { model, tools: fakeTools, session: fakeSession, renderer, cwd: "E:\\LinEDA" };

    assert.equal(handleSlashCommand("/help", ctx), "handled");
    assert.equal(handleSlashCommand("/tools", ctx), "handled");
    assert.equal(handleSlashCommand("/clear", ctx), "handled");
    assert.equal(cleared, true);
    assert.equal(handleSlashCommand("/unknown", ctx), "handled");
    assert.equal(handleSlashCommand("/exit", ctx), "exit");

    const output = text();
    assert.ok(output.includes("LinEDA 诊断与帮助"));
    assert.ok(output.includes("软件版本"));
    assert.ok(output.includes("本机信息"));
    assert.ok(output.includes("当前模型"));
    assert.ok(output.includes("会话目录"));
    assert.ok(output.includes("工具目录"));
    assert.ok(output.includes("命令列表"));
    assert.ok(output.includes("calculator"));
    assert.ok(output.includes("会话历史已清空"));
    assert.ok(output.includes("未知命令 '/unknown'"));
  });

  it("cli-tui 插件通过 PluginRuntime 接收 agent-loop 的流式文本与工具事件", async () => {
    const { out, text } = createBufferOutput(false);
    const runtime = new PluginRuntime(() => ({
      info: () => {},
      warn: () => {},
      error: () => {}
    }));

    await runtime.startAll([
      {
        plugin: createMockModelPlugin(),
        config: {
          replies: [
            {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [
                { id: "call_1", name: "calculator", rawArguments: '{"expression":"6*7"}' }
              ]
            },
            "6 乘以 7 等于 42。"
          ]
        }
      },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createCalculatorToolPlugin() },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() },
      { plugin: createCliTuiPlugin({ output: out, useColor: false }) }
    ]);

    const runner = runtime.getService(AgentRunnerKey);
    const result = await runner.runTurn("请计算 6*7");
    assert.equal(result.status, "completed");
    assert.equal(result.reply, "6 乘以 7 等于 42。");

    await runtime.shutdown();

    const rendered = text();
    assert.ok(rendered.includes("⚙ calculator"));
    assert.ok(rendered.includes("42"));
    assert.ok(rendered.includes("◆ 6 乘以 7 等于 42。"));
    assert.ok(rendered.includes("Build"));
  });

  it("TTY 模式下进入/退出 Alternate Screen Buffer 并设置终端标题", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(ttyOut, false);
    renderer.enterAltScreen();
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator"],
      sessionCount: 0
    });
    renderer.setInputState("你好", 2);
    renderer.appendUserMessage("你好");
    renderer.dispose();

    assert.ok(buf.includes("\x1b[?1049h"));
    assert.ok(buf.includes("\x1b]0;LinEDA\x07"));
    assert.ok(buf.includes("█"));
    assert.ok(buf.includes("tab mode"));
    assert.ok(buf.includes("ctrl+c exit"));
    assert.ok(buf.includes("\x1b[?1049l"));
  });

  it("启用颜色时卡片内嵌套样式不会导致背景色断层", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(ttyOut, true);
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator"],
      sessionCount: 0
    });

    // 卡片内部的 \x1b[0m 后应紧跟深灰背景恢复码 \x1b[48;5;235m，且左端使用 50% 宽度蓝色竖条 ▌
    assert.ok(buf.includes("\x1b[0m\x1b[48;5;235m"));
    assert.ok(buf.includes("▌"));
    renderer.dispose();
  });

  it("TTY 模式下发出用户消息后显示 OpenCode 风格思考动画与秒级计时，回复后保留精确耗时", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(ttyOut, false);
    renderer.appendUserMessage("你好");
    renderer.beginTurn();
    renderer.startThinking(1);

    assert.ok(buf.includes("⠋ Thinking... 0s"));

    buf = "";
    renderer.onTextDelta("你好！");
    renderer.onTurnEnd({ status: "completed", steps: 1, toolCallsExecuted: 0 });

    assert.ok(!buf.includes("Thinking... 0s"));
    assert.ok(buf.includes("◆ 你好！"));
    assert.match(buf, /Build · 1 step · 0 tools · \d+\.\d{2}s/);
    renderer.dispose();
  });

  it("对话模式终端标题同步显示问题摘要，宽屏下在右侧边栏头部展示且不在主区顶部重复", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 120,
      rows: 26,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(ttyOut, false);
    renderer.enterAltScreen();
    renderer.renderBanner({
      modelName: "XfyunSpark:spark-x2.6-4b",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator"],
      sessionCount: 0
    });

    buf = "";
    renderer.appendUserMessage("计算1+2");
    assert.ok(buf.includes("LinEDA · 计算1+2"));
    // 宽屏下会话标题渲染在右侧边栏头部，主区第 1 行 (1;3H) 不再重复输出
    assert.ok(!buf.includes("\x1b[1;3H 计算1+2 "));
    assert.ok(buf.includes("\x1b[2;85H  计算1+2"));

    renderer.clearScreen();
    assert.ok(buf.includes("\x1b]0;LinEDA\x07"));
    renderer.dispose();
  });

  it("parseSgrMouseEvent 正确解析 SGR 左键点击与滚轮事件", () => {
    assert.deepEqual(parseSgrMouseEvent("\x1b[<0;15;22M"), {
      kind: "press",
      button: "left",
      x: 15,
      y: 22
    });
    assert.deepEqual(parseSgrMouseEvent("\x1b[<0;15;22m"), {
      kind: "release",
      button: "left",
      x: 15,
      y: 22
    });
    assert.deepEqual(parseSgrMouseEvent("\x1b[<64;8;10M"), {
      kind: "wheel",
      button: "wheelUp",
      x: 8,
      y: 10
    });
    assert.deepEqual(parseSgrMouseEvent("\x1b[<65;8;10M"), {
      kind: "wheel",
      button: "wheelDown",
      x: 8,
      y: 10
    });
    assert.equal(parseSgrMouseEvent("invalid"), undefined);
  });

  it("TTY 模式下启用/退出 SGR 鼠标追踪，并支持斜杠命令弹窗渲染与命中测试 (hitTest)", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 26,
      write: (text) => {
        buf += text;
      }
    };
    const renderer = new TuiRenderer(ttyOut, false);
    renderer.enterAltScreen();
    assert.ok(buf.includes("\x1b[?1000h\x1b[?1006h"));

    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator"],
      sessionCount: 0
    });

    const cmds = listAllSlashCommands();
    buf = "";
    renderer.setInputState("/he", 3);
    renderer.setPopupState(cmds, 1);

    assert.ok(buf.includes("Commands"));
    assert.ok(buf.includes("/help"));
    assert.ok(buf.includes(`▌ ${cmds[1]!.name}`));
    assert.ok(cmds.findIndex((c) => c.name === "/help") < cmds.findIndex((c) => c.name === "/tools"));
    assert.ok(!buf.includes("╭─"));

    // 欢迎模式下 totalH=15, startRow=4, cardTop=12, boxH=6+4=10 -> 弹窗 top=2
    // row 2=上边界留白, 3=标题(Commands), 4=标题下空行, 5=第 0 项, 6=第 1 项
    const hitItem = renderer.hitTest(8, 6);
    assert.equal(hitItem.target, "popup_item");
    if (hitItem.target === "popup_item") {
      assert.equal(hitItem.index, 1);
      assert.equal(hitItem.item.name, cmds[1]!.name);
    }

    // 欢迎模式下 cardW = 72, cardLeft = 5, cardTop = 12，输入文本起始列 cardLeft(5) + 3 = 8，点击第 10 列应定位光标到索引 2
    const hitInput = renderer.hitTest(10, 13);
    assert.equal(hitInput.target, "input");
    if (hitInput.target === "input") {
      assert.equal(hitInput.cursorIndex, 2);
    }

    assert.equal(renderer.hitTest(1, 1).target, "outside");

    // 彩色模式下输入与弹窗叠加：背景被暗化，同时输入卡片、弹窗和光标均保持高亮，标题为加粗蓝色，候选项为蓝色 (38;5;75)
    let colorBuf = "";
    const colorRenderer = new TuiRenderer(
      {
        isTTY: true,
        columns: 80,
        rows: 26,
        write: (text) => {
          colorBuf += text;
        }
      },
      true
    );
    colorRenderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator"],
      sessionCount: 0
    });
    colorBuf = "";
    colorRenderer.setInputState("/he", 3);
    colorRenderer.setPopupState(cmds, 0);
    assert.ok(colorBuf.includes("\x1b[2m"));
    assert.ok(colorBuf.includes("\x1b[?25h"));
    const afterBgReset = colorBuf.split("\x1b[0m\x1b[2m").at(-1) ?? "";
    assert.ok(afterBgReset.includes("/he"));
    assert.ok(afterBgReset.includes("\x1b[1m\x1b[38;5;75mCommands"));
    assert.ok(afterBgReset.includes("38;5;75m/help"));
    assert.ok(afterBgReset.includes("38;5;245m"));

    buf = "";
    renderer.exitAltScreen();
    assert.ok(buf.includes("\x1b[?1006l\x1b[?1000l"));
    renderer.dispose();
    colorRenderer.dispose();
  });

  it("RawTuiInput 在弹窗打开时支持上下键导航、Tab 补全、Esc 关闭与鼠标事件分发", () => {
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;

    const events: string[] = [];
    const mouseEvents: SgrMouseEvent[] = [];
    let popupOpen = true;

    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: (text, cursor) => events.push(`change:${text}@${cursor}`),
      onSubmit: (text) => events.push(`submit:${text}`),
      onInterrupt: () => events.push("interrupt"),
      onScroll: (d) => events.push(`scroll:${d}`),
      onClear: () => events.push("clear"),
      isPopupOpen: () => popupOpen,
      onPopupNavigate: (d) => events.push(`nav:${d}`),
      onPopupConfirm: (mode) => {
        events.push(`confirm:${mode}`);
        return true;
      },
      onPopupDismiss: () => {
        popupOpen = false;
        events.push("dismiss");
      },
      onMouse: (ev) => mouseEvents.push(ev)
    });

    input.start();
    fakeStdin.emit("keypress", undefined, { name: "down" });
    fakeStdin.emit("keypress", undefined, { name: "up" });
    fakeStdin.emit("keypress", undefined, { name: "tab" });
    fakeStdin.emit("keypress", undefined, { name: "escape" });
    fakeStdin.emit("keypress", undefined, { sequence: "\x1b[<0;10;12M" });
    input.stop();

    assert.deepEqual(events, ["nav:1", "nav:-1", "confirm:tab", "dismiss"]);
    assert.deepEqual(mouseEvents, [{ kind: "press", button: "left", x: 10, y: 12 }]);
  });

  it("居中顶层模态弹窗 (Modal) 支持居中渲染、关闭按钮与按钮/条目点击命中，且不污染对话区", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write: (text) => {
        buf += text;
      }
    };
    const renderer = new TuiRenderer(ttyOut, false);
    renderer.enterAltScreen();
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator"],
      sessionCount: 0
    });
    renderer.appendUserMessage("你好");

    buf = "";
    renderer.setModalState({
      title: "Search sessions",
      subtitle: "Sessions (2) · active: default",
      searchable: true,
      query: "",
      items: [
        { id: "default", label: "default", badge: "*", description: "3 msgs · 你好" },
        { id: "demo", label: "demo", description: "7 msgs · 测试" }
      ],
      selectedIndex: 0,
      scrollOffset: 0,
      actions: [
        { key: "switch", label: "enter switch" },
        { key: "export", label: "ctrl+e export" }
      ]
    });

    assert.ok(buf.includes("Search sessions"));
    assert.ok(buf.includes("esc"));
    assert.ok(buf.includes("▌  • default"));
    assert.ok(buf.includes("*"));
    assert.ok(buf.includes("enter switch"));

    // 验证点击弹窗外部返回 outside
    assert.equal(renderer.hitTest(1, 1).target, "outside");

    // 居中计算：cols=80 -> modalW=52 -> left=15; rows=24, bodyCount=2, overhead=9 -> modalH=11 -> top=7
    // top(7)=上边界留白, 8=标题/esc行, 9=标题下空行, 10=搜索行, 11=搜索下空行, 12=subtitle, 13=第0项(default), 14=第1项(demo), 15=留白, 16=actions, 17=下边界留白
    // esc 位于 left(15) + modalW(52) - 2 - 3 = 62..64
    const hitClose = renderer.hitTest(63, 8);
    assert.equal(hitClose.target, "modal_close");

    const hitItem1 = renderer.hitTest(25, 14);
    assert.equal(hitItem1.target, "modal_item");
    if (hitItem1.target === "modal_item") {
      assert.equal(hitItem1.index, 1);
      assert.equal(hitItem1.item.id, "demo");
    }

    const hitAction = renderer.hitTest(18, 16);
    assert.equal(hitAction.target, "modal_action");
    if (hitAction.target === "modal_action") {
      assert.equal(hitAction.key, "switch");
    }

    renderer.dispose();
  });

  it("RawTuiInput 从原始 data 流完整剥离 SGR 鼠标序列（含分片与移动事件），绝不泄漏 0;24;10M 到输入框或弹窗", async () => {
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;

    const modalKeys: string[] = [];
    const textChanges: string[] = [];
    const mouseEvents: SgrMouseEvent[] = [];
    let modalOpen = true;

    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: (text) => textChanges.push(text),
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      isModalOpen: () => modalOpen,
      onModalKey: (str, key) => {
        modalKeys.push(str ?? key.name ?? "");
      },
      onMouse: (ev) => mouseEvents.push(ev)
    });

    input.start();
    // 模拟真实终端发来的连续点击、移动与跨 chunk 分片的滚轮事件，夹杂正常按键 "ab"
    fakeStdin.emit("data", Buffer.from("\x1b[<0;24;10M\x1b[<0;24;10m\x1b[<35;12;12Ma\x1b[<64;59"));
    fakeStdin.emit("data", Buffer.from(";10Mb"));
    await new Promise((r) => setTimeout(r, 20));

    // 关闭弹窗后再发送鼠标点击与正常输入 "c"
    modalOpen = false;
    fakeStdin.emit("data", Buffer.from("\x1b[<0;15;20Mc"));
    await new Promise((r) => setTimeout(r, 20));
    input.stop();

    // 弹窗仅收到真实按键 "a" 与 "b"，绝不包含 "0;24;10M"
    assert.deepEqual(modalKeys, ["a", "b"]);
    // 聊天输入框仅收到 "c"
    assert.deepEqual(textChanges, ["c"]);
    // 4 个有效鼠标事件全部正确解析（35 移动事件被过滤且未泄漏）
    assert.deepEqual(mouseEvents, [
      { kind: "press", button: "left", x: 24, y: 10 },
      { kind: "release", button: "left", x: 24, y: 10 },
      { kind: "wheel", button: "wheelUp", x: 59, y: 10 },
      { kind: "press", button: "left", x: 15, y: 20 }
    ]);
  });

  it("文本弹窗支持长内容滚动与二级菜单导航 (canGoBack / ← back / lines scroll)", () => {
    let buf = "";
    const renderer = new TuiRenderer(
      {
        isTTY: true,
        columns: 80,
        rows: 18,
        write: (text) => {
          buf += text;
        }
      },
      false
    );
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator"],
      sessionCount: 0
    });

    const lines = Array.from({ length: 15 }, (_, i) => `Detail line ${i + 1}`);
    renderer.setModalState({
      title: "二级详情",
      canGoBack: true,
      query: "",
      items: [],
      selectedIndex: 0,
      scrollOffset: 0,
      lines,
      footerHint: "↑/↓ 滚动"
    });

    assert.ok(buf.includes("← back"));
    assert.ok(buf.includes("Detail line 1"));
    assert.ok(!buf.includes("Detail line 12"));
    assert.ok(renderer.getModalMaxScroll() > 0);

    // 向下滚动 4 行后应显示后面的行，且范围提示更新
    buf = "";
    renderer.setModalState({
      title: "二级详情",
      canGoBack: true,
      query: "",
      items: [],
      selectedIndex: 0,
      scrollOffset: 4,
      lines,
      footerHint: "↑/↓ 滚动"
    });
    assert.ok(buf.includes("Detail line 5"));
    assert.ok(buf.includes("5-"));

    // 验证 ← back 点击命中
    // cols=80 -> modalW=52 -> left=15; rows=18 -> bodyCount=6, overhead=6 -> modalH=12 -> top=4
    // row 4=顶部留白, row 5=标题 + "← back  esc"
    // rightControls="← back  esc"(11 cols), controlsStart = 15 + 2 + 48 - 11 = 54
    const hitBack = renderer.hitTest(55, 5);
    assert.equal(hitBack.target, "modal_back");

    // 验证 /help 在提供 DialogService 时构建 7 个分类并支持钻取二级/三级菜单
    const stack: ModalSpec[] = [];
    const fakeDialog: DialogService = {
      openModal: (spec) => {
        stack.length = 0;
        stack.push(spec);
      },
      pushModal: (spec) => {
        stack.push(spec);
      },
      popModal: () => {
        stack.pop();
      },
      updateModal: () => {},
      closeModal: () => {
        stack.length = 0;
      },
      isModalOpen: () => stack.length > 0
    };

    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [
        {
          name: "calculator",
          description: "四则运算",
          parameters: { type: "object", properties: { expr: { type: "string" } } },
          execute: async () => "0"
        }
      ],
      listSpecs: () => [],
      get: () => undefined
    };
    const fakeSession: SessionService = {
      getHistory: () => [{ role: "user", content: "hi" }],
      append: () => {},
      clear: () => {}
    };

    handleSlashCommand("/help", {
      renderer,
      model: new MockModelProvider(["ok"]),
      tools: fakeTools,
      session: fakeSession,
      dialog: fakeDialog,
      cwd: "E:\\LinEDA"
    });

    assert.equal(stack.length, 1);
    const level1 = stack[0]!;
    assert.equal(level1.title, "诊断与帮助 (/help)");
    assert.equal(level1.items?.length, 8);

    // 选中「工具目录」进入二级菜单，再选中 calculator 进入三级 Schema 详情
    const toolsCat = level1.items!.find((i) => i.id === "tools")!;
    level1.onSelect?.(toolsCat);
    assert.equal(stack.length, 2);
    assert.match(stack[1]!.title, /工具目录/);

    assert.equal(stack[1]!.items![0]!.isHeader, true);
    assert.match(stack[1]!.items![0]!.label, /^系统工具 \(\d+\)$/);
    assert.equal(stack[1]!.items![1]!.isHeader, true);
    assert.equal(stack[1]!.items![1]!.label, "");
    const calcItem = stack[1]!.items![2]!;
    assert.equal(calcItem.label, "calculator");
    assert.equal(calcItem.description, "基础四则运算");
    stack[1]!.onSelect?.(calcItem);
    assert.equal(stack.length, 3);
    assert.equal(stack[2]!.title, "工具详情: calculator");
    assert.ok(stack[2]!.lines!.some((l) => l.includes('"expr"')));

    renderer.dispose();
  });

  it("RawTuiInput 在弹窗打开时按下 Esc 应快速触发无 500ms 延迟", async () => {
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;

    let escAt: number | undefined;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      isModalOpen: () => true,
      onModalKey: (_str, key) => {
        if (key.name === "escape") {
          escAt = Date.now();
        }
      }
    });

    input.start();
    const t0 = Date.now();
    fakeStdin.emit("data", Buffer.from("\x1b"));
    await new Promise((r) => setTimeout(r, 80));
    input.stop();

    assert.notEqual(escAt, undefined);
    assert.ok(escAt! - t0 < 100, `Esc 响应耗时过长: ${escAt! - t0}ms`);
  });

  it("formatUnifiedDiff 与 buildFileDiffPreview 正确生成新建与修改文件的 Diff 预览", async () => {
    const newDiff = formatUnifiedDiff(null, "line1\nline2");
    assert.ok(newDiff[0]!.includes("新建文件"));
    assert.deepEqual(newDiff.slice(1), ["+ line1", "+ line2"]);

    const sameDiff = formatUnifiedDiff("a\nb", "a\nb");
    assert.deepEqual(sameDiff, ["(文件内容无变更)"]);

    const editDiff = formatUnifiedDiff("alpha\nbeta\ngamma", "alpha\nBETA\ngamma");
    assert.ok(editDiff.includes("- beta"));
    assert.ok(editDiff.includes("+ BETA"));

    const dir = await mkdtemp(join(tmpdir(), "lineda-diff-"));
    try {
      await writeFile(join(dir, "demo.txt"), "hello\nworld", "utf-8");
      const fileDiff = await buildFileDiffPreview(dir, "demo.txt", "hello\nlineda");
      assert.ok(fileDiff.includes("- world"));
      assert.ok(fileDiff.includes("+ lineda"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("TuiRenderer 支持工具输出折叠/展开 (Ctrl+O) 与混合预览审批弹窗渲染", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.beginTurn();
    renderer.onToolStart("call-1", "read_file", '{"path":"a.ts"}');
    renderer.onToolEnd("call-1", "read_file", true, "line1...", "line1\nline2\nline3\nline4");

    assert.ok(buf.includes("[Ctrl+O 展开]"));
    assert.ok(!buf.includes("line3"));

    buf = "";
    assert.equal(renderer.toggleToolOutputs(), true);
    assert.ok(buf.includes("[Ctrl+O 收起]"));
    assert.ok(buf.includes("line3"));

    buf = "";
    assert.equal(renderer.toggleToolOutputs(), true);
    assert.ok(buf.includes("[Ctrl+O 展开]"));

    // 同时包含 lines (Diff) 与 items (审批选项) 的居中弹窗均应渲染出来
    buf = "";
    renderer.setModalState({
      title: "权限审批 (Approval)",
      query: "",
      lines: ["工具: write_file", "+ added line", "- removed line"],
      items: [
        { id: "allow", label: "允许执行", description: "仅本次放行" },
        { id: "allow_session", label: "本次会话始终允许", description: "自动放行" }
      ],
      selectedIndex: 0,
      scrollOffset: 0
    });
    assert.ok(buf.includes("+ added line"));
    assert.ok(buf.includes("本次会话始终允许"));
    renderer.dispose();
  });

  it("/keys 命令与 RawTuiInput Ctrl+O / Ctrl+K 快捷键触发正常工作", () => {
    const { out, text } = createBufferOutput(false);
    const renderer = new TuiRenderer(out, false);
    const model = new MockModelProvider(["ok"]);
    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [],
      listSpecs: () => [],
      get: () => undefined
    };
    const fakeSession: SessionService = {
      getHistory: () => [],
      append: () => {},
      clear: () => {}
    };

    assert.equal(
      handleSlashCommand("/keys", { model, tools: fakeTools, session: fakeSession, renderer, cwd: "E:\\LinEDA" }),
      "handled"
    );
    const output = text();
    assert.ok(output.includes("LinEDA 快捷键面板"));
    assert.ok(output.includes("Ctrl+O"));
    assert.ok(output.includes("Ctrl+K / F1"));

    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;

    let toggledTools = 0;
    let openedShortcuts = 0;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      onToggleToolOutputs: () => {
        toggledTools += 1;
      },
      onOpenShortcuts: () => {
        openedShortcuts += 1;
      }
    });

    input.start();
    fakeStdin.emit("data", Buffer.from("\x0f")); // Ctrl+O
    fakeStdin.emit("data", Buffer.from("\x0b")); // Ctrl+K
    input.stop();

    assert.equal(toggledTools, 1);
    assert.equal(openedShortcuts, 1);
  });

  it("cli-tui 权限审批在底部输入框区域渲染（不遮挡正文），支持 Diff 预览、「本次会话始终允许」与切换会话清空记忆", async () => {
    let buf = "";
    let emitEvent: (<T>(event: string, payload: T) => Promise<void>) | undefined;
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };

    const busProbePlugin: PluginDefinition = {
      id: "test-bus-probe",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        emitEvent = (event, payload) => ctx.emit(event, payload);
      }
    };

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      { plugin: createMockModelPlugin(), config: { replies: ["ok"] } },
      { plugin: createTuiApprovalPlugin() },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() },
      { plugin: createModeManagerPlugin() },
      { plugin: createDialogSelectorPlugin() },
      { plugin: busProbePlugin },
      { plugin: createCliTuiPlugin({ output: ttyOut, useColor: false }) }
    ]);

    const approval = runtime.getService(ApprovalPortKey);
    const dialog = runtime.getService(DialogServiceKey);

    const ac = new AbortController();
    const req1 = approval.requestApproval(
      {
        toolName: "write_file",
        targetScope: "demo.ts",
        summary: "写入 demo.ts",
        argsHash: "abcdef0123456789",
        diffLines: ["- old", "+ new"]
      },
      ac.signal
    );
    await new Promise((r) => setTimeout(r, 15));

    // 不应打开居中遮挡 Modal，应在底部输入框区域渲染审批选项与 Diff
    assert.equal(dialog.isModalOpen(), false);
    assert.ok(buf.includes("Permission · write_file"));
    assert.ok(buf.includes("+ new"));
    assert.ok(buf.includes("2. 本次会话始终允许"));

    await emitEvent!("cli:test-noop", {});
    ac.abort();
    assert.equal(await req1, false);
    await runtime.shutdown();
  });

  it("TuiRenderer PromptDock 支持底部审批与 question 提问（单选/多选/自定义输入）", async () => {
    const { createQuestionToolPlugin } = await import("../../src/plugins/tool-question.ts");
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 26,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.appendUserMessage("调用 question 向我提问：1+1=?");
    renderer.setPromptDockState({
      kind: "question",
      header: "Questions",
      prompt: "1+1=?",
      options: [
        { id: "opt-0", label: "2", description: "标准答案" },
        { id: "opt-1", label: "11", description: "字符串拼接的结果" },
        { id: "__custom__", label: "Type your own answer", isCustom: true }
      ],
      selectedIndex: 2,
      isEditingCustom: true,
      customText: "等于二",
      footerHint: "type answer · enter submit · esc back"
    });

    assert.ok(buf.includes("Questions"));
    assert.ok(buf.includes("1+1=?"));
    assert.ok(buf.includes("1. 2"));
    assert.ok(buf.includes("标准答案"));
    assert.ok(buf.includes("3. Type your own answer"));
    assert.ok(buf.includes("> 等于二"));

    // 验证 hitTest 命中第一个选项
    const hitLineIdx = buf.split("\x1b[").find((seg) => seg.includes("1. 2"));
    assert.ok(hitLineIdx);
    const optRowMatch = buf.match(/\x1b\[(\d+);\d+H[^\x1b]*1\. 2/);
    assert.ok(optRowMatch);
    const hit = renderer.hitTest(6, Number(optRowMatch[1]));
    assert.deepEqual(hit, { target: "prompt_dock_item", index: 0 });
    renderer.dispose();

    // 验证 tool-question 插件在无 UI 响应时安全返回提示，有 UI 响应时返回结构化答案
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    let capturedEvent: import("../../src/contracts/services.ts").QuestionUiEvent | undefined;
    const uiListener: PluginDefinition = {
      id: "test-question-ui",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        ctx.on<import("../../src/contracts/services.ts").QuestionUiEvent>(
          "ui:question:request",
          (ev) => {
            capturedEvent = ev;
            ev.respond([["2"]]);
          }
        );
      }
    };
    await runtime.startAll([
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createQuestionToolPlugin() },
      { plugin: uiListener }
    ]);
    const toolReg = runtime.getService(ToolRegistryKey);
    const qTool = toolReg.get("question");
    assert.ok(qTool);
    const answerText = await qTool.execute({
      questions: [
        {
          question: "1+1=?",
          options: [{ label: "2", description: "标准答案" }, { label: "3" }]
        }
      ]
    });
    assert.equal(capturedEvent?.request.questions[0]?.question, "1+1=?");
    assert.ok(answerText.includes("# Questions"));
    assert.ok(answerText.includes("1+1=?\n2"));

    // 省略 options 或传空数组时，自动降级为自由文本输入（不报参数校验失败）
    const freeTextAns = await qTool.execute({
      questions: [{ question: "请输入你的名字", options: [] }]
    });
    assert.ok(freeTextAns.includes("请输入你的名字\n2"));

    // 模型重复提供相同选项或“自定义”占位项时应自动去重，只保留唯一选项与唯一 Type your own answer
    await qTool.execute({
      questions: [
        {
          question: "1+2=?",
          header: "简单计算",
          options: [
            { label: "3", description: "1+2=3" },
            { label: "3", description: "重复项" },
            { label: "自定义", description: "其他答案或补充" }
          ]
        }
      ]
    });
    assert.equal(capturedEvent?.request.questions[0]?.options.length, 1);
    assert.equal(capturedEvent?.request.questions[0]?.options[0]?.label, "3");
    await runtime.shutdown();
  });

  it("question 工具不受 10s 工具超时限制，且用户作答后若模型超时会自动带上下文无感重发", async () => {
    const { createQuestionToolPlugin } = await import("../../src/plugins/tool-question.ts");
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));

    let modelCalls = 0;
    const { ModelProviderKey } = await import("../../src/contracts/services.ts");
    const customModelPlugin: PluginDefinition = {
      id: "test-custom-model",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ModelProviderKey],
      activate(ctx) {
        ctx.provide(ModelProviderKey, {
          name: "MockTimeoutOnce",
          async complete(req) {
            modelCalls += 1;
            if (modelCalls === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "q_call_1",
                    name: "question",
                    rawArguments: JSON.stringify({
                      questions: [{ question: "1+1=?", options: [{ label: "2" }, { label: "3" }] }]
                    })
                  }
                ]
              };
            }
            if (modelCalls === 2) {
              throw new Error("Mock 请求超时 (30000ms)");
            }
            const hasAnswer = req.messages.some(
              (m) => m.role === "user" && m.content.includes("# Questions") && m.content.includes("1+1=?\n2")
            );
            assert.equal(hasAnswer, true, "重试请求必须将 Questions 回答作为用户消息携带");
            return { content: "收到，答案是 2。", finishReason: "stop" };
          }
        });
      }
    };

    const delayedQuestionUi: PluginDefinition = {
      id: "test-delayed-question-ui",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        ctx.on<import("../../src/contracts/services.ts").QuestionUiEvent>(
          "ui:question:request",
          (ev) =>
            new Promise<void>((resolve) => {
              // 故意延迟 60ms（超过工具配置的 20ms 超时），验证 interactive 工具不会提前超时
              setTimeout(() => {
                ev.respond([["2"]]);
                resolve();
              }, 60);
            })
        );
      }
    };

    await runtime.startAll([
      { plugin: customModelPlugin },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin(), config: { toolTimeoutMs: 20 } },
      { plugin: createQuestionToolPlugin() },
      { plugin: delayedQuestionUi },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() }
    ]);

    const runner = runtime.getService(AgentRunnerKey);
    const result = await runner.runTurn("用 question 问我 1+1=?");
    assert.equal(result.status, "completed");
    assert.equal(modelCalls, 3);
    assert.equal(result.reply, "收到，答案是 2。");
    await runtime.shutdown();
  });

  it("TuiRenderer 输入框右下角渲染权限档位且支持 hitTest 命中与 Ctrl+P / Shift+Tab 触发", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 90,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator"],
      sessionCount: 0,
      mode: "build",
      permissionMode: "ask"
    });
    assert.ok(buf.includes("⚑ 每次询问 ▾"));

    // 欢迎模式下 cols=90, rows=24 -> cardW=76, cardLeft=8, cardTop=11, permRow=14
    const hitPerm = renderer.hitTest(76, 14);
    assert.equal(hitPerm.target, "input_permission");
    assert.equal(renderer.hitTest(76, 12).target, "input");

    buf = "";
    renderer.setPermissionMode("auto-safe");
    assert.ok(buf.includes("◈ 自动审批 ▾"));

    buf = "";
    renderer.setPermissionMode("allow-all");
    assert.ok(buf.includes("▲ 全部允许 ▾"));

    buf = "";
    renderer.setPermissionMode("deny-all");
    assert.ok(buf.includes("⊘ 严格拦截 ▾"));

    // 展开右下角锚定权限浮层（非全屏居中弹窗）并验证 hitTest 命中 perm_item 且不遮挡输入卡
    buf = "";
    renderer.setPermissionMode("ask");
    renderer.setPermissionPopupState(true, 1);
    assert.ok(buf.includes("权限策略"));
    assert.ok(buf.includes("⚑ 每次询问 ▴"));
    assert.ok(!buf.includes("权限档位选择"));
    // rows=24 欢迎页 spaceAbove=9 < 12，走紧凑单行模式: top=3, itemStartRow=6, 选项1在 row 7
    const hitPermItem = renderer.hitTest(60, 7);
    assert.equal(hitPermItem.target, "perm_item");
    if (hitPermItem.target === "perm_item") {
      assert.equal(hitPermItem.mode, "auto-safe");
    }
    renderer.setPermissionPopupState(false);

    // 高度充足（如 rows=32）时展示两行完整副标题且不截断
    let tallBuf = "";
    const tallRenderer = new TuiRenderer(
      {
        isTTY: true,
        columns: 96,
        rows: 32,
        write(chunk: string) {
          tallBuf += chunk;
        }
      },
      false
    );
    tallRenderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator"],
      sessionCount: 0,
      mode: "build",
      permissionMode: "ask"
    });
    tallBuf = "";
    tallRenderer.setPermissionPopupState(true, 0);
    assert.ok(tallBuf.includes("写入与命令均弹窗确认"));
    assert.ok(tallBuf.includes("安全写入与只读命令自动放行"));
    tallRenderer.dispose();

    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;

    let pickerOpened = 0;
    let permCycled = 0;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      onOpenPermissionPicker: () => {
        pickerOpened += 1;
      },
      onCyclePermission: () => {
        permCycled += 1;
      }
    });

    input.start();
    fakeStdin.emit("keypress", undefined, { name: "p", ctrl: true });
    fakeStdin.emit("keypress", undefined, { name: "tab", shift: true });
    input.stop();

    assert.equal(pickerOpened, 1);
    assert.equal(permCycled, 1);
    renderer.dispose();
  });

  it("宽屏会话模式常驻渲染右侧边栏（含任务规划与文件变更）且支持 Ctrl+B 折叠切换", () => {
    let buf = "";
    const wideOut: TuiOutput = {
      isTTY: true,
      columns: 120,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(wideOut, false);
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["calculator"],
      sessionCount: 0,
      mode: "build",
      permissionMode: "ask"
    });
    // 欢迎页不展示侧边栏
    assert.equal(renderer.isSidebarVisible(), false);

    buf = "";
    renderer.appendUserMessage("开发侧边栏");
    assert.equal(renderer.isSidebarVisible(), true);
    assert.equal(renderer.getSidebarWidth(), 36);
    assert.ok(buf.includes("▼ 任务规划"));
    assert.ok(buf.includes("▼ 文件变更"));

    buf = "";
    renderer.setTaskPlanData(
      {
        goal: "实现分栏工作台",
        steps: [
          { id: "s1", title: "调整布局", status: "done" },
          { id: "s2", title: "渲染进度", status: "in_progress", preview: "正在绘制进度条与当前步骤" },
          { id: "s3", title: "补充测试", status: "pending" }
        ],
        updatedAt: new Date().toISOString()
      },
      [
        {
          path: "src/renderer.ts",
          kind: "edit",
          addedLines: 18,
          removedLines: 4,
          diffLines: ["+ new line"],
          updatedAt: new Date().toISOString()
        }
      ]
    );
    assert.ok(buf.includes("开发侧边栏"));
    assert.ok(buf.includes("实现分栏工作台"));
    assert.ok(buf.includes("1/3 · 33%"));
    assert.ok(buf.includes("━"));
    assert.ok(buf.includes("✓ 调整布局"));
    assert.ok(buf.includes("▸ 渲染进度"));
    assert.ok(buf.includes("正在绘制进度条与当前步骤"));
    assert.ok(buf.includes("src/renderer.ts"));
    assert.ok(buf.includes("+18 -4"));

    // Ctrl+B 折叠与展开
    assert.equal(renderer.toggleSidebar(), false);
    assert.equal(renderer.isSidebarVisible(), false);
    assert.equal(renderer.toggleSidebar(), true);
    assert.equal(renderer.isSidebarVisible(), true);

    // 窄屏 (80 列) 自动折叠
    const narrowRenderer = new TuiRenderer(
      { isTTY: true, columns: 80, rows: 24, write: () => {} },
      false
    );
    narrowRenderer.appendUserMessage("hi");
    assert.equal(narrowRenderer.isSidebarVisible(), false);

    // RawTuiInput Ctrl+B 在空闲与生成中均触发 onToggleSidebar
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;
    let busy = false;
    let toggled = 0;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => busy,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      onToggleSidebar: () => {
        toggled += 1;
      }
    });
    input.start();
    fakeStdin.emit("keypress", undefined, { name: "b", ctrl: true });
    busy = true;
    fakeStdin.emit("keypress", undefined, { name: "b", ctrl: true });
    input.stop();
    assert.equal(toggled, 2);

    narrowRenderer.dispose();
    renderer.dispose();
  });

  it("P12-3 侧边栏支持文件切换、内联行级 Diff 预览、hitTest 与 /diff / Ctrl+G", () => {
    let buf = "";
    const wideOut: TuiOutput = {
      isTTY: true,
      columns: 120,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(wideOut, false);
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinEDA",
      toolNames: ["edit_file"],
      sessionCount: 0
    });
    renderer.appendUserMessage("查看 Diff");

    buf = "";
    renderer.setTaskPlanData(
      { steps: [], updatedAt: new Date().toISOString() },
      [
        {
          path: "src/a.ts",
          kind: "edit",
          addedLines: 2,
          removedLines: 1,
          diffLines: ["- const a = 1;", "+ const a = 2;", "+ const b = 3;"],
          updatedAt: new Date().toISOString()
        },
        {
          path: "src/b.ts",
          kind: "create",
          addedLines: 1,
          removedLines: 0,
          diffLines: ["@@ 新建文件 (1 行) @@", "+ export const b = true;"],
          updatedAt: new Date().toISOString()
        }
      ]
    );

    // 倒序默认聚焦最新文件 src/b.ts，内联展示其 Diff
    assert.ok(buf.includes("Diff · src/b.ts"));
    assert.ok(buf.includes("+ export const b = true;"));

    // 切换到第 1 项 (src/a.ts) 后内联 Diff 随之切换
    buf = "";
    renderer.selectSidebarFile(1);
    assert.ok(buf.includes("Diff · src/a.ts"));
    assert.ok(buf.includes("- const a = 1;"));
    assert.ok(buf.includes("+ const b = 3;"));

    // 验证 hitTest 可命中侧边栏文件行与 Diff 预览区
    // sidebarLeft = 120 - 36 + 1 = 85; row 2=title, 3=context, 4="", 5=task header, 6=暂无, 7="", 8=files header, 9=src/b.ts, 10=src/a.ts, 11="", 12=Diff · src/a.ts, 13=- const a = 1;
    const hitFile0 = renderer.hitTest(95, 9);
    assert.equal(hitFile0.target, "sidebar_file");
    if (hitFile0.target === "sidebar_file") {
      assert.equal(hitFile0.path, "src/b.ts");
    }
    assert.equal(renderer.hitTest(95, 13).target, "sidebar_diff");

    // /diff 非 TTY 输出与 Ctrl+G 触发
    const { out: plainOut, text: plainText } = createBufferOutput(false);
    const plainRenderer = new TuiRenderer(plainOut, false);
    const fakeTaskPlan = {
      getPlan: () => ({ steps: [], updatedAt: "" }),
      setPlan: () => ({ steps: [], updatedAt: "" }),
      clearPlan: () => {},
      onPlanChange: () => () => {},
      getFileChanges: () => renderer.getOrderedFileChanges().slice().reverse(),
      recordFileChange: () => {
        throw new Error("unused");
      },
      clearFileChanges: () => {},
      onFileChanges: () => () => {}
    };
    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [],
      listSpecs: () => [],
      get: () => undefined
    };
    const fakeSession: SessionService = {
      getHistory: () => [],
      append: () => {},
      clear: () => {}
    };
    assert.equal(
      handleSlashCommand("/diff", {
        model: new MockModelProvider(["ok"]),
        tools: fakeTools,
        session: fakeSession,
        renderer: plainRenderer,
        taskPlan: fakeTaskPlan,
        cwd: "E:\\LinEDA"
      }),
      "handled"
    );
    assert.ok(plainText().includes("文件变更 Diff (2 个文件)"));
    assert.ok(plainText().includes("+ export const b = true;"));

    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;
    let openedDiff = 0;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      onOpenDiffViewer: () => {
        openedDiff += 1;
      }
    });
    input.start();
    fakeStdin.emit("keypress", undefined, { name: "g", ctrl: true });
    input.stop();
    assert.equal(openedDiff, 1);

    renderer.dispose();
  });

  it("handleSlashCommandAsync 支持 /diff 与 /keys，且 loadSessionMessages 正确重置 tokens 并还原工具调用历史", async () => {
    const { out, text } = createBufferOutput(false);
    const renderer = new TuiRenderer(out, false);
    const model = new MockModelProvider(["ok"]);
    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [],
      listSpecs: () => [],
      get: () => undefined
    };
    const fakeSession: SessionService = {
      getHistory: () => [],
      append: () => {},
      clear: () => {}
    };

    await handleSlashCommandAsync("/diff", {
      model,
      tools: fakeTools,
      session: fakeSession,
      renderer,
      cwd: "E:\\LinEDA"
    });
    await handleSlashCommandAsync("/keys", {
      model,
      tools: fakeTools,
      session: fakeSession,
      renderer,
      cwd: "E:\\LinEDA"
    });

    const outText = text();
    assert.ok(!outText.includes("未知命令"));
    assert.ok(outText.includes("当前会话尚未修改或创建任何工作区文件"));
    assert.ok(outText.includes("LinEDA 快捷键面板"));

    // 验证会话切换时 lastTokens 重置与工具历史还原
    let ttyBuf = "";
    const ttyRenderer = new TuiRenderer(
      {
        isTTY: true,
        columns: 120,
        rows: 26,
        write: (c) => {
          ttyBuf += c;
        }
      },
      false
    );
    ttyRenderer.beginTurn();
    ttyRenderer.onTurnEnd({
      status: "completed",
      steps: 1,
      toolCallsExecuted: 0,
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 }
    });
    assert.equal(ttyRenderer.getLastTokens(), 150);

    ttyBuf = "";
    ttyRenderer.loadSessionMessages(
      [
        { role: "user", content: "读取 README" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tc1", name: "read_file", rawArguments: '{"path":"README.md"}' }]
        },
        { role: "tool", toolCallId: "tc1", content: "# LinEDA" },
        { role: "assistant", content: "已读取完成。" }
      ],
      "alpha",
      0
    );
    assert.equal(ttyRenderer.getLastTokens(), 0);
    assert.ok(ttyBuf.includes("⚙ read_file"));
    assert.ok(ttyBuf.includes("✓ # LinEDA"));
    assert.ok(ttyBuf.includes("已读取完成。"));

    // P29: 当持久化消息包含 usage 元数据时，loadSessionMessages 自动累计历史 Token 用量
    ttyRenderer.loadSessionMessages(
      [
        { role: "user", content: "继续" },
        {
          role: "assistant",
          content: "已续接",
          usage: { promptTokens: 40, completionTokens: 15, totalTokens: 55 }
        }
      ],
      "beta"
    );
    assert.equal(ttyRenderer.getLastTokens(), 55);

    ttyRenderer.dispose();
    renderer.dispose();
  });

  it("弹窗启用 ANSI 颜色且含长 badge 时选项列对齐、badge 右对齐且不截断转义序列", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 120,
      rows: 28,
      write: (c) => {
        buf += c;
      }
    };
    const renderer = new TuiRenderer(ttyOut, true);
    renderer.renderBanner({
      modelName: "XfyunSpark:spark-x2.6-4b",
      cwd: "E:\\LinEDA",
      toolNames: ["read_file"],
      sessionCount: 0,
      mode: "build"
    });

    buf = "";
    renderer.setModalState({
      title: "切换模型与提供商 (Models)",
      searchable: true,
      query: "",
      selectedIndex: 1,
      scrollOffset: 0,
      items: [
        { id: "__h1", label: "DeepSeek", isHeader: true },
        {
          id: "deepseek/deepseek-chat",
          label: "deepseek-chat",
          description: "DeepSeek 通用对话与工具调用",
          badge: "需 DEEPSEEK_API_KEY"
        },
        {
          id: "glm/glm-4.5-air",
          label: "glm-4.5-air",
          description: "GLM-4.5-Air 轻量高性价比",
          badge: "需 ZHIPU_API_KEY"
        },
        {
          id: "xfyun/spark-x2.6-4b",
          label: "spark-x2.6-4b",
          description: "星火 X2.6-4B（端侧轻量）",
          badge: "✓ 当前"
        }
      ]
    });

    // 确认没有被截断的未闭合 CSI 序列（如 \x1b[0...）
    assert.equal(buf.includes("\x1b[0..."), false);

    const plain = stripAnsi(buf).replace(/\x1b\[\?25[lh]/g, "");
    const lines = plain.split(/\x1b\[[0-9;]*H/).filter((l) => l.trim().length > 0);
    const dsLine = lines.find((l) => l.includes("deepseek-chat"));
    const glmLine = lines.find((l) => l.includes("glm-4.5-air"));
    const xfLine = lines.find((l) => l.includes("spark-x2.6-4b"));

    assert.ok(dsLine, "应完整渲染 deepseek-chat 名称而不被 badge 挤掉");
    assert.ok(glmLine, "应完整渲染 glm-4.5-air 名称");
    assert.ok(xfLine, "应完整渲染 spark-x2.6-4b 名称");

    // 3 行整行显示宽度必须完全相等（实心背景填充无缺口）
    assert.equal(displayWidth(dsLine!), displayWidth(glmLine!));
    assert.equal(displayWidth(glmLine!), displayWidth(xfLine!));

    // 描述起始列也严格对齐
    assert.equal(
      dsLine!.indexOf("DeepSeek 通用对话"),
      glmLine!.indexOf("GLM-4.5-Air 轻量")
    );
    assert.equal(
      glmLine!.indexOf("GLM-4.5-Air 轻量"),
      xfLine!.indexOf("星火 X2.6-4B")
    );

    renderer.dispose();
  });

  it("模型输出自动渲染 Markdown 为终端样式（剥离反引号、星号、井号并保留流式安全）", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, true);
    renderer.beginTurn();
    renderer.onTextDelta("## 可用的工具\n- **文件操作**: `list_files`、`read_file`\n```ts\nconst ok = true;\n```");

    const plain = stripAnsi(buf);
    assert.ok(!plain.includes("## "), "标题井号应被剥离");
    assert.ok(!plain.includes("**文件操作**"), "加粗星号应被剥离");
    assert.ok(!plain.includes("`list_files`"), "行内代码反引号应被剥离");
    assert.ok(!plain.includes("```ts"), "代码块围栏应被替换为框线");
    assert.ok(plain.includes("可用的工具"));
    assert.ok(plain.includes("• 文件操作: list_files、read_file"));
    assert.ok(plain.includes("┌─ ts"));
    assert.ok(plain.includes("│ const ok = true;"));
    assert.ok(plain.includes("└─"));

    // 流式半截未闭合标记不应崩溃或丢失内容
    buf = "";
    renderer.onTextDelta("\n正在检查 `partial_code");
    const streamPlain = stripAnsi(buf);
    assert.ok(streamPlain.includes("partial_code"));
    renderer.dispose();
  });

  it("write_file 与 edit_file 支持折叠摘要、展开内容/彩色 Diff 与单独点击切换", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, true);
    renderer.beginTurn();

    renderer.onToolStart(
      "call-write",
      "write_file",
      JSON.stringify({ path: "src/demo.ts", content: "const a = 1;\nconst b = 2;" })
    );
    renderer.onToolEnd("call-write", "write_file", true, "成功写入 src/demo.ts (24 字节)");

    renderer.onToolStart(
      "call-edit",
      "edit_file",
      JSON.stringify({ path: "src/app.ts", target: "oldVal", replacement: "newVal" })
    );
    renderer.onToolEnd(
      "call-edit",
      "edit_file",
      true,
      "成功编辑 src/app.ts（替换 1 处）",
      "成功编辑 src/app.ts（替换 1 处）\n@@ -1,1 +1,1 @@\n-oldVal\n+newVal"
    );

    const collapsedPlain = stripAnsi(buf);
    assert.ok(collapsedPlain.includes("write_file(src/demo.ts)"));
    assert.ok(collapsedPlain.includes("· 2 行"));
    assert.ok(collapsedPlain.includes("edit_file(src/app.ts)"));
    assert.ok(!collapsedPlain.includes("const a = 1;"));
    assert.ok(!collapsedPlain.includes("+newVal"));

    // 通过 hitTest 命中第一张工具卡片并单独展开，不影响第二张
    const hit = renderer.hitTest(6, 3);
    assert.equal(hit.target, "transcript_tool");
    if (hit.target === "transcript_tool") {
      assert.equal(hit.callId, "call-write");
      buf = "";
      assert.equal(renderer.toggleToolOutputById(hit.callId), true);
      const afterWriteExpand = stripAnsi(buf);
      assert.ok(afterWriteExpand.includes("1 │ const a = 1;"));
      assert.ok(afterWriteExpand.includes("2 │ const b = 2;"));
      assert.ok(!afterWriteExpand.includes("+newVal"), "单独展开 write_file 不应展开 edit_file");
    }

    // 再展开 edit_file，检查 ANSI Diff 着色
    buf = "";
    assert.equal(renderer.toggleToolOutputById("call-edit"), true);
    assert.ok(buf.includes("\x1b[31m-oldVal\x1b[0m"));
    assert.ok(buf.includes("\x1b[32m+newVal\x1b[0m"));
    renderer.dispose();
  });

  it("连续 3+ 个工具调用自动折叠为执行流程组，支持点击组头与 Ctrl+E 展开/收起", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.beginTurn();

    renderer.onToolStart("g1", "list_files", '{"path":"."}');
    renderer.onToolEnd("g1", "list_files", true, "src/ docs/");
    renderer.onToolStart("g2", "glob", '{"pattern":"**/*.ts"}');
    renderer.onToolEnd("g2", "glob", true, "a.ts b.ts");
    renderer.onToolStart("g3", "read_file", '{"path":"a.ts"}');
    buf = "";
    renderer.onToolEnd("g3", "read_file", true, "ok");

    // 3 个已完成连续工具应自动折叠为单行执行流程摘要
    assert.ok(buf.includes("▸"));
    assert.ok(buf.includes("已执行 3 个工具"));
    assert.ok(buf.includes("list_files, glob, read_file"));
    assert.ok(!buf.includes("╭─ ⚙ list_files"));

    // 新增第 4 个工具开始执行时，保持折叠不闪开，仅在单行组头更新运行态
    buf = "";
    renderer.onToolStart("g4", "grep", '{"pattern":"x"}');
    assert.ok(buf.includes("正在执行第 4 个工具"));
    assert.ok(!buf.includes("╭─ ⚙ list_files"));
    renderer.onToolEnd("g4", "grep", true, "match");

    // 点击折叠组头展开整个工具调用流程
    const hit = renderer.hitTest(6, 2);
    assert.equal(hit.target, "transcript_tool_group");
    if (hit.target === "transcript_tool_group") {
      buf = "";
      assert.equal(renderer.toggleToolGroupById(hit.groupId), true);
      assert.ok(buf.includes("▾"));
      assert.ok(buf.includes("执行流程 · 4 个工具"));
      assert.ok(buf.includes("⚙ list_files"));
      assert.ok(buf.includes("⚙ glob"));
      assert.ok(buf.includes("⚙ read_file"));
    }

    // toggleToolGroups (Ctrl+E) 收起
    buf = "";
    assert.equal(renderer.toggleToolGroups(), true);
    assert.ok(buf.includes("▸"));
    assert.ok(!buf.includes("⚙ list_files"));

    // RawTuiInput Ctrl+E 触发验证
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;
    let toggledGroups = 0;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      onToggleToolGroups: () => {
        toggledGroups += 1;
      }
    });
    input.start();
    fakeStdin.emit("data", Buffer.from("\x05")); // Ctrl+E
    input.stop();
    assert.equal(toggledGroups, 1);

    renderer.dispose();
  });

  it("onTurnEnd 展示模型输出结束原因（正常完成与异常截断/空回复提示）", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);

    renderer.beginTurn();
    renderer.onTurnEnd({
      status: "completed",
      steps: 1,
      toolCallsExecuted: 0,
      endReason: "已完成"
    });
    assert.ok(buf.includes("已完成"));
    assert.ok(!buf.includes("⚠ 输出结束:"));

    buf = "";
    renderer.beginTurn();
    renderer.onTurnEnd({
      status: "completed",
      steps: 6,
      toolCallsExecuted: 12,
      endReason: "模型完成工具调用后返回空文本（可能耗尽思考/输出预算）"
    });
    assert.ok(buf.includes("⚠ 输出结束: 模型完成工具调用后返回空文本"));
    assert.ok(buf.includes("耗尽思考/输出预算"));
    renderer.dispose();
  });

  it("工具返回空内容时自动补全语义占位，且模型在工具后返回空文本时自动重试恢复", async () => {
    const { out, text } = createBufferOutput(false);
    const runtime = new PluginRuntime(() => ({
      info: () => {},
      warn: () => {},
      error: () => {}
    }));

    const emptyToolPlugin: import("../../src/contracts/plugin.ts").PluginDefinition = {
      id: "test-empty-tool",
      version: "1.0.0",
      apiVersion: "1.0",
      requires: [ToolRegistryKey],
      activate(ctx) {
        const reg = ctx.get(ToolRegistryKey);
        reg.register({
          name: "empty_probe",
          description: "返回空字符串的只读测试工具",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          async execute() {
            return "";
          }
        });
      }
    };

    await runtime.startAll([
      {
        plugin: createMockModelPlugin(),
        config: {
          replies: [
            {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [{ id: "call_empty", name: "empty_probe", rawArguments: "{}" }]
            },
            // 第一次模型在工具后返回空文本，agent-loop 应自动重试一次
            { content: "", finishReason: "stop" },
            "工具已执行完毕，当前无额外输出。"
          ]
        }
      },
      {
        plugin: {
          id: "test-allow-all-policy",
          version: "1.0.0",
          apiVersion: "1.0",
          provides: [PolicyServiceKey],
          activate(ctx) {
            ctx.provide(PolicyServiceKey, {
              async evaluate() {
                return { decision: "allow" };
              }
            });
          }
        }
      },
      { plugin: createToolsPlugin() },
      { plugin: emptyToolPlugin },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() },
      { plugin: createCliTuiPlugin({ output: out, useColor: false }) }
    ]);

    const runner = runtime.getService(AgentRunnerKey);
    const result = await runner.runTurn("测试空工具输出恢复");
    assert.equal(result.status, "completed");
    assert.equal(result.steps, 3);
    assert.equal(result.reply, "工具已执行完毕，当前无额外输出。");

    await runtime.shutdown();
    const rendered = text();
    assert.ok(rendered.includes("(工具执行成功，无输出内容)"));
    assert.ok(rendered.includes("◆ 工具已执行完毕，当前无额外输出。"));
  });

  it("Markdown 表格渲染为对齐的列与细线分隔符（无原始 |---|）", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.beginTurn();
    renderer.onTextDelta("| 工具 | 作用 |\n|---|---|\n| `calculator` | 四则运算 |\n| `glob` | 文件匹配 |");

    assert.ok(!buf.includes("|---|"));
    assert.ok(buf.includes("工具"));
    assert.ok(buf.includes("─┼─"));
    assert.ok(buf.includes("calculator │ 四则运算"));
    assert.ok(buf.includes("glob"));
    renderer.dispose();
  });

  it("模型因 length 截断时自动续写拼接完整输出", async () => {
    const { out, text } = createBufferOutput(false);
    const runtime = new PluginRuntime(() => ({
      info: () => {},
      warn: () => {},
      error: () => {}
    }));

    await runtime.startAll([
      {
        plugin: createMockModelPlugin(),
        config: {
          replies: [
            { content: "前半部分输出，", finishReason: "length" },
            { content: "后半部分续写完成。", finishReason: "stop" }
          ]
        }
      },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() },
      { plugin: createCliTuiPlugin({ output: out, useColor: false }) }
    ]);

    const runner = runtime.getService(AgentRunnerKey);
    const result = await runner.runTurn("输出长列表");
    assert.equal(result.status, "completed");
    assert.equal(result.steps, 2);
    assert.equal(result.reply, "前半部分输出，后半部分续写完成。");

    await runtime.shutdown();
    const rendered = text();
    assert.ok(rendered.includes("前半部分输出，"));
    assert.ok(rendered.includes("后半部分续写完成。"));
    assert.ok(rendered.includes("已完成"));
  });

  it("思考动画重绘使用同步输出且不再发送 \\x1b[2J 全屏清屏，长表格单元格支持折行不截断", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 72,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.renderViewport(); // 首帧允许清屏
    assert.ok(buf.includes("\x1b[?2026h"));
    assert.ok(buf.includes("\x1b[?2026l"));

    buf = "";
    renderer.startThinking(1); // 后续帧不应发送 \x1b[2J
    assert.ok(buf.includes("\x1b[?2026h"));
    assert.ok(!buf.includes("\x1b[2J"));
    assert.ok(buf.includes("\x1b[?2026l"));

    buf = "";
    renderer.onTextDelta(
      "第一段\n\n\n| 分类 | 文件列表 |\n|---|---|\n| CLI | `ansi.ts`, `commands.ts`, `index.ts`, `input.ts`, `render-markdown.ts` |"
    );
    // 表格单元格过长时应折行完整保留文件名，而非截断成 ...
    const joined = stripAnsi(buf).replace(/\x1b\[\?2026[hl]|\x1b\[[0-9;]*[HK]|[│\s]+/g, "");
    assert.ok(joined.includes("render-markdown.ts"));
    assert.ok(!buf.includes("render-markd..."));
    // 完整 Box-Drawing 表格边框与行间分隔线
    assert.ok(buf.includes("┌"));
    assert.ok(buf.includes("└"));

    // 词边界折行：长标识符在边界处整体换行，不在单词中间腰斩
    buf = "";
    renderer.onTextDelta("\nsession_list / session_search / session_create / session_switch");
    assert.ok(buf.includes("session_create"), "session_create 不应被腰斩");

    // 思考差量刷新 (diffOnly = true) 仅更新变化行，不重绘输入框内容
    renderer.beginTurn();
    buf = "";
    renderer.startThinking(2);
    assert.ok(buf.includes("■■"), "思考期间底部状态栏应显示脉冲进度条");
    buf = "";
    renderer.renderViewport(true);
    assert.ok(!buf.includes("Ask anything..."), "diffOnly 刷新不应重绘未变化的输入框");
    renderer.dispose();
  });

  it("向上滚动时显示 Jump to latest ↓ 悬浮提示，工具组异常数与侧边栏上下文占比正确展示", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 110,
      rows: 22,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.renderBanner({
      modelName: "Spark X2.6 4b",
      cwd: "E:\\LinEDA",
      toolNames: ["read_file"],
      sessionCount: 0
    });
    renderer.appendUserMessage("测试滚动与占比");
    // 写入多行内容使对话区可向上滚动
    renderer.onTextDelta(Array.from({ length: 24 }, (_, idx) => `第 ${idx + 1} 行内容`).join("\n"));
    renderer.onTurnEnd({
      status: "completed",
      steps: 1,
      toolCallsExecuted: 0,
      usage: { promptTokens: 12000, completionTokens: 800, totalTokens: 12800 }
    });

    // 侧边栏应显示 12800 tokens (10%)
    assert.ok(buf.includes("12800 tokens (10%)"));

    buf = "";
    renderer.scrollBy(3);
    assert.ok(buf.includes("Jump to latest ↓"));
    renderer.scrollToLatest();
    buf = "";
    renderer.renderViewport();
    assert.ok(!buf.includes("Jump to latest ↓"));

    // 工具组含 1 个异常时应明确展示异常数
    renderer.onToolStart("e1", "list_files", "{}");
    renderer.onToolEnd("e1", "list_files", true, "ok");
    renderer.onToolStart("e2", "read_file", "{}");
    renderer.onToolEnd("e2", "read_file", false, "err");
    renderer.onToolStart("e3", "glob", "{}");
    buf = "";
    renderer.onToolEnd("e3", "glob", true, "ok");
    assert.ok(buf.includes("1 项异常"));
    renderer.dispose();
  });

  it("欢迎页打开与收窄斜杠命令弹窗时逐行清除旧行，避免 LOGO 透出或旧弹窗残留", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 100,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, true);
    renderer.renderBanner({
      modelName: "Spark X2.6 4b",
      cwd: "E:\\LinEDA",
      toolNames: ["read_file"],
      sessionCount: 0
    });
    renderer.setPopupState(
      Array.from({ length: 6 }, (_, idx) => ({
        name: `/cmd${idx}`,
        description: `desc ${idx}`
      })),
      0
    );
    buf = "";
    renderer.setPopupState([{ name: "/session", description: "会话管理" }], 0);
    // 每行必须先发 \x1b[2K 清除上一帧的 6 项弹窗与 LOGO 残留
    assert.ok(buf.includes("\x1b[2K"));
    assert.ok(!buf.includes("/cmd5"));
    renderer.dispose();
  });

  it("长对话滚动到最底部时在输入框上方保留留白行，不紧贴输入框边缘", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 20,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.appendUserMessage("长输出");
    renderer.onTextDelta(Array.from({ length: 30 }, (_, idx) => `LINE_${idx + 1}`).join("\n"));
    buf = "";
    renderer.renderViewport();
    // rows=20 时 cardTop = 14，最后一行内容 LINE_30 应位于更靠上的行（<= 10），不紧贴第 13/14 行
    const match = buf.match(/\x1b\[(\d+);3H\s*LINE_30/);
    assert.ok(match, "应渲染最后一行 LINE_30");
    assert.ok(Number(match[1]) <= 10, `LINE_30 所在行 (${match[1]}) 应与输入框 (14) 保持留白`);
    renderer.dispose();
  });

  it("列表后的引用说明、表格与代码块前后均自动保留空行间隔", async () => {
    const { renderMarkdownLines } = await import("../../src/plugins/cli-tui/render-markdown.ts");
    const { createAnsiStyle } = await import("../../src/plugins/cli-tui/ansi.ts");
    const lines = renderMarkdownLines(
      "- 构建流程：一步步执行\n> 说明：当前没有第三方插件。\n后续段落",
      createAnsiStyle(false),
      80
    );
    const bulletIdx = lines.findIndex((l) => l.includes("构建流程"));
    const quoteIdx = lines.findIndex((l) => l.includes("说明：当前没有第三方插件"));
    const paraIdx = lines.findIndex((l) => l.includes("后续段落"));
    assert.equal(lines[bulletIdx + 1], "");
    assert.equal(quoteIdx, bulletIdx + 2);
    assert.equal(lines[quoteIdx + 1], "");
    assert.equal(paraIdx, quoteIdx + 2);
  });

  it("PromptDock 支持超长选项局部滚动与自定义光标滚动展示", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 16,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.setPromptDockState({
      kind: "question",
      header: "Questions  [1. 多选] · 2. 确认",
      prompt: "请选择多项（超长列表）：",
      options: [
        { id: "1", label: "选项一", checked: true },
        { id: "2", label: "选项二" },
        { id: "3", label: "选项三" },
        { id: "4", label: "选项四" },
        { id: "5", label: "选项五" },
        { id: "c", label: "Type your own answer", isCustom: true }
      ],
      selectedIndex: 5,
      multiple: true,
      isEditingCustom: true,
      customText: "中文输入与粘贴内容测试_ABCDEFGHIJKLMNOPQRSTUVWXYZ_1234567890",
      customCursor: 8,
      footerHint: "enter submit  esc back"
    });

    assert.ok(buf.includes("Questions  [1. 多选] · 2. 确认"));
    assert.ok(buf.includes("↑ 还有"));
    assert.ok(buf.includes("6. Type your own answer"));
    assert.ok(buf.includes("中文输入与粘贴内容测试"));
    renderer.dispose();
  });

  it("cli-tui Questions 支持中文 IME/多字粘贴、光标移动、多选合并自定义及多题返回修改", async () => {
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 100,
      rows: 26,
      write(chunk: string) {
        buf += chunk;
      }
    };

    let emitEvent: (<T>(event: string, payload: T) => Promise<void>) | undefined;
    const busProbe: PluginDefinition = {
      id: "test-question-flow-probe",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        emitEvent = (event, payload) => ctx.emit(event, payload);
      }
    };

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      { plugin: createMockModelPlugin(), config: { replies: ["ok"] } },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() },
      { plugin: createDialogSelectorPlugin() },
      { plugin: busProbe },
      {
        plugin: createCliTuiPlugin({
          input: fakeStdin,
          output: ttyOut,
          useColor: false
        })
      }
    ]);

    const cliTui = runtime.listPlugins().find((p) => p.id === "cli-tui");
    void cliTui;
    // 启动 start() 挂载 RawTuiInput
    await runtime.startDeferred();

    let resolvedAnswers: string[][] | null | undefined;
    const reqPromise = emitEvent!<import("../../src/contracts/services.ts").QuestionUiEvent>(
      "ui:question:request",
      {
        request: {
          questions: [
            {
              header: "偏好",
              question: "选择语言（多选）",
              multiple: true,
              options: [{ label: "TypeScript" }, { label: "Rust" }]
            },
            {
              header: "确认",
              question: "确认方案？",
              options: [{ label: "确认" }, { label: "取消" }]
            }
          ]
        },
        respond: (ans) => {
          resolvedAnswers = ans;
        }
      }
    );
    await new Promise((r) => setTimeout(r, 10));

    // 第 1 题（多选）：按 "1" 勾选 TypeScript，不提交；再按 ↓×2 选中 Type your own answer，按 Enter 进入输入
    fakeStdin.emit("keypress", "1", { name: "1" });
    fakeStdin.emit("keypress", undefined, { name: "down" });
    fakeStdin.emit("keypress", undefined, { name: "down" });
    fakeStdin.emit("keypress", undefined, { name: "return" });
    // 模拟中文输入法一次上屏多字 + 左移光标插入
    fakeStdin.emit("keypress", "和Go", {});
    fakeStdin.emit("keypress", undefined, { name: "left" });
    fakeStdin.emit("keypress", undefined, { name: "left" });
    fakeStdin.emit("keypress", " ", {});
    // Enter 提交第 1 题（合并已选 TypeScript + "和 Go"），自动跳至第 2 题
    fakeStdin.emit("keypress", undefined, { name: "return" });
    assert.ok(buf.includes("确认方案？"));

    // 在第 2 题按 ← 返回第 1 题检查草稿仍在，再按 → 回到第 2 题提交
    fakeStdin.emit("keypress", undefined, { name: "left" });
    assert.ok(buf.includes("选择语言（多选）"));
    fakeStdin.emit("keypress", undefined, { name: "right" });
    fakeStdin.emit("keypress", undefined, { name: "return" });

    await reqPromise;
    assert.deepEqual(resolvedAnswers, [["TypeScript", "和 Go"], ["确认"]]);
    await runtime.shutdown();
  });

  it("P28 TuiAutocompleteController 支持 / 命令、@file 行内补全与防抖竞态丢弃", async () => {
    const { TuiAutocompleteController } = await import(
      "../../src/plugins/cli-tui/autocomplete.ts"
    );
    const rendered: Array<{ items: string[]; idx: number }> = [];
    let resolveSlow: ((files: string[]) => void) | undefined;
    let callCount = 0;

    const ac = new TuiAutocompleteController({
      mentionDebounceMs: 0,
      listWorkspaceFiles: (query) => {
        callCount += 1;
        if (callCount === 1 && query === "s") {
          return new Promise<string[]>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return Promise.resolve(["src/bootstrap.ts", "src/sdk.ts"].filter((f) => f.includes(query)));
      },
      onRender: (items, idx) => {
        rendered.push({ items: items.map((i) => i.name), idx });
      }
    });

    // 1. "/" 命令过滤与回车提交
    ac.sync("/he", 3);
    assert.equal(ac.isOpen(), true);
    assert.ok(ac.getState().items.some((i) => i.name === "/help"));
    assert.deepEqual(ac.confirm("tab"), { type: "replace", text: "/help ", cursor: 6 });

    // 2. "@" 竞态：先触发慢查询 "s"，后触发快查询 "sdk"，慢结果返回不得覆盖新弹窗
    ac.sync("请看 @s 后面的代码", 5);
    ac.sync("请看 @sdk 后面的代码", 7);
    await new Promise((r) => setTimeout(r, 10));
    resolveSlow?.(["stale/file.ts"]);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(ac.getState().kind, "mention");
    assert.deepEqual(
      ac.getState().items.map((i) => i.name),
      ["@src/sdk.ts"]
    );
    const replaced = ac.confirm("enter");
    assert.deepEqual(replaced, {
      type: "replace",
      text: "请看 @src/sdk.ts  后面的代码",
      cursor: "请看 @src/sdk.ts ".length
    });
    assert.equal(ac.isOpen(), false);
    ac.dispose();
  });
});
