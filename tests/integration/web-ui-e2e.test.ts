import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import type { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { WebServerServiceKey } from "../../src/contracts/services.ts";

interface SseEvent {
  event: string;
  data: unknown;
}

/** 极简 SSE 客户端：解析 event/data 帧并支持条件等待 */
function createSseCollector() {
  const events: SseEvent[] = [];
  const controller = new AbortController();
  let done = false;

  const start = async (url: string): Promise<void> => {
    const res = await fetch(url, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf("\n\n");
          let eventName = "message";
          let dataText = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event: ")) eventName = line.slice(7);
            else if (line.startsWith("data: ")) dataText += line.slice(6);
          }
          if (dataText !== "") {
            try {
              events.push({ event: eventName, data: JSON.parse(dataText) });
            } catch {
              /* 忽略非法帧 */
            }
          }
        }
      }
    } catch {
      // 停机时服务端强制销毁连接属预期行为
    } finally {
      done = true;
    }
  };

  const waitFor = async (
    predicate: (ev: SseEvent) => boolean,
    timeoutMs = 10_000,
    label = "事件"
  ): Promise<SseEvent> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = events.find(predicate);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(
      `等待 SSE ${label} 超时，已收到: ${events.map((e) => e.event).join(", ")}`
    );
  };

  return { events, start, waitFor, stop: () => controller.abort(), isDone: () => done };
}

describe("P16 端到端集成测试 (真实 HTTP + SSE + Web 审批写入 + 会话分叉)", () => {
  it("完整验证 Web 控制面链路并干净停机释放端口", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-p16-e2e-"));
    const sse = createSseCollector();
    let runtime: PluginRuntime | undefined;
    let baseUrl = "";
    try {
      runtime = await startFromAppConfig(
        {
          plugins: [
            {
              id: "model-mock",
              config: {
                replies: [
                  {
                    content: "",
                    finishReason: "tool_calls",
                    toolCalls: [
                      {
                        id: "call-web-1",
                        name: "write_file",
                        rawArguments: JSON.stringify({
                          path: "hello-web.txt",
                          content: "hello from web ui\n"
                        })
                      }
                    ]
                  },
                  "文件写入完成。"
                ]
              }
            },
            { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "ask" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "approval-tui" },
            { id: "tools" },
            { id: "tool-files-read", config: { rootDir: dir } },
            { id: "tool-files-write", config: { rootDir: dir } },
            { id: "storage-jsonl", config: { dir: join(dir, "sessions"), sessionId: "web-e2e" } },
            { id: "session-manager" },
            { id: "task-plan" },
            { id: "trajectory" },
            { id: "context-basic" },
            { id: "agent-loop", config: { rootDir: dir } },
            { id: "web-ui", config: { port: 0, approvalTimeoutMs: 30000, rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      const web = runtime.getService(WebServerServiceKey);
      const info = web.getInfo();
      const token = web.getAuthToken();
      baseUrl = info.url.replace(/\/$/, "");
      assert.equal(info.running, true);
      assert.ok(info.port > 0);
      assert.ok(token.length >= 32);

      const authHeaders = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      };
      const api = async (path: string, init?: RequestInit): Promise<Response> =>
        fetch(`${baseUrl}${path}`, {
          ...init,
          headers: { ...authHeaders, ...(init?.headers ?? {}) }
        });

      // 1. 鉴权边界：无 Token 401，health 免鉴权 200
      const noAuth = await fetch(`${baseUrl}/api/state`);
      assert.equal(noAuth.status, 401);
      await noAuth.text();
      const health = await fetch(`${baseUrl}/api/health`);
      assert.equal(health.status, 200);
      const healthBody = (await health.json()) as { ok: boolean; version: string };
      assert.equal(healthBody.ok, true);
      assert.ok(!JSON.stringify(healthBody).includes(token));

      // 跨站 Origin 拒绝 403
      const csrf = await fetch(`${baseUrl}/api/state`, {
        headers: { ...authHeaders, Origin: "http://evil.example.com" }
      });
      assert.equal(csrf.status, 403);
      await csrf.text();

      // 2. 签发一次性 SSE 票据并建立事件流
      const ticketRes = await api("/api/auth/sse-ticket", { method: "POST" });
      assert.equal(ticketRes.status, 200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      // 错误票据 401；正确票据可建立连接且一次性消费
      const badTicket = await fetch(`${baseUrl}/api/events?ticket=${ticket}`);
      const wrongTicket = await fetch(`${baseUrl}/api/events?ticket=deadbeef`);
      assert.equal(wrongTicket.status, 401);
      await wrongTicket.text();
      assert.equal(badTicket.status, 200);
      // 关闭这条探测连接，改用收集器连接（票据已消费，二次使用应 401）
      const reused = await fetch(`${baseUrl}/api/events?ticket=${ticket}`);
      assert.equal(reused.status, 401);
      await reused.text();
      await badTicket.body!.cancel();

      const ticketRes2 = await api("/api/auth/sse-ticket", { method: "POST" });
      const { ticket: ticket2 } = (await ticketRes2.json()) as { ticket: string };
      const ssePromise = sse.start(`${baseUrl}/api/events?ticket=${ticket2}`);
      // 等待 SSE 连接真正接入 Hub，避免错过后续广播事件
      const connectDeadline = Date.now() + 5000;
      while (web.getInfo().connectedClients === 0 && Date.now() < connectDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(web.getInfo().connectedClients >= 1, "SSE 客户端应已接入");

      // 3. 触发 write_file 工具调用回合
      const turnRes = await api("/api/chat/turn", {
        method: "POST",
        body: JSON.stringify({ input: "请写入 hello-web.txt" })
      });
      assert.equal(turnRes.status, 202);
      const turnBody = (await turnRes.json()) as { accepted: boolean; sessionId: string };
      assert.equal(turnBody.accepted, true);
      assert.equal(turnBody.sessionId, "web-e2e");

      // 4. 捕获 approval:pending（含 diffLines 与 approvalId）
      const pendingEv = await sse.waitFor(
        (ev) => ev.event === "approval:pending",
        10_000,
        "approval:pending"
      );
      const pending = pendingEv.data as {
        approvalId: string;
        toolName: string;
        diffLines: string[];
      };
      assert.equal(pending.toolName, "write_file");
      assert.ok(pending.approvalId.length > 0);
      assert.ok(pending.diffLines.length > 0);

      // 运行中并发回合应 409
      const conflict = await api("/api/chat/turn", {
        method: "POST",
        body: JSON.stringify({ input: "并发回合" })
      });
      assert.equal(conflict.status, 409);
      await conflict.text();

      // 5. 提交批准决策
      const decision = await api(`/api/approvals/${pending.approvalId}/decision`, {
        method: "POST",
        body: JSON.stringify({ approved: true })
      });
      assert.equal(decision.status, 200);
      // 重复决策 404
      const decisionAgain = await api(`/api/approvals/${pending.approvalId}/decision`, {
        method: "POST",
        body: JSON.stringify({ approved: true })
      });
      assert.equal(decisionAgain.status, 404);
      await decisionAgain.text();

      // 6. 捕获审批结案与回合完成事件链
      const resolvedEv = await sse.waitFor(
        (ev) =>
          ev.event === "approval:resolved" &&
          (ev.data as { approvalId: string }).approvalId === pending.approvalId,
        10_000,
        "approval:resolved"
      );
      assert.equal((resolvedEv.data as { approved: boolean }).approved, true);
      assert.equal((resolvedEv.data as { reason: string }).reason, "user");
      await sse.waitFor(
        (ev) => ev.event === "agent:tool:end" && (ev.data as { ok: boolean }).ok === true,
        10_000,
        "agent:tool:end"
      );
      await sse.waitFor((ev) => ev.event === "agent:text:delta", 10_000, "agent:text:delta");
      await sse.waitFor((ev) => ev.event === "agent:turn:end", 10_000, "agent:turn:end");

      // 7. 磁盘真实写入 + /api/state 聚合快照
      const written = await readFile(join(dir, "hello-web.txt"), "utf-8");
      assert.equal(written, "hello from web ui\n");
      const stateRes = await api("/api/state");
      assert.equal(stateRes.status, 200);
      const snapshot = (await stateRes.json()) as {
        sessionId: string;
        mode: string;
        isRunning: boolean;
        fileDiffs: { path: string }[];
        pendingApprovals: unknown[];
      };
      assert.equal(snapshot.sessionId, "web-e2e");
      assert.equal(snapshot.mode, "build");
      assert.equal(snapshot.isRunning, false);
      assert.equal(snapshot.pendingApprovals.length, 0);
      assert.ok(snapshot.fileDiffs.some((d) => d.path.includes("hello-web.txt")));

      // 8. 会话分叉
      const forkRes = await api(`/api/sessions/${snapshot.sessionId}/fork`, {
        method: "POST",
        body: JSON.stringify({})
      });
      assert.equal(forkRes.status, 200);
      const fork = (await forkRes.json()) as {
        sourceSessionId: string;
        sessionId: string;
        messages: unknown[];
      };
      assert.equal(fork.sourceSessionId, "web-e2e");
      assert.notEqual(fork.sessionId, "web-e2e");
      assert.ok(fork.messages.length > 0);

      // 9. 停机：存在活跃 SSE 连接时仍应快速干净退出并释放端口
      const stopStarted = Date.now();
      await runtime.shutdown();
      assert.ok(Date.now() - stopStarted < 5000, "shutdown 应快速完成，无句柄挂起");
      await ssePromise;
      assert.equal(sse.isDone(), true);
      assert.equal(runtime.hasService(WebServerServiceKey), false);
      await assert.rejects(fetch(`${baseUrl}/api/health`));
      baseUrl = "";
    } finally {
      sse.stop();
      // 断言中途失败时兜底停机，避免测试进程残留句柄
      if (baseUrl !== "" && runtime) {
        await runtime.shutdown().catch(() => {});
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("P18 Web/TUI 对齐：tool-question 问答闭环、会话审批记忆、Key 配置、压缩与导出", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lineda-p18-e2e-"));
    const prevDeepSeekKey = process.env["DEEPSEEK_API_KEY"];
    const sse = createSseCollector();
    let runtime: PluginRuntime | undefined;
    let baseUrl = "";
    try {
      runtime = await startFromAppConfig(
        {
          plugins: [
            {
              id: "model-mock",
              config: {
                replies: [
                  {
                    content: "",
                    finishReason: "tool_calls",
                    toolCalls: [
                      {
                        id: "call-q-1",
                        name: "question",
                        rawArguments: JSON.stringify({
                          questions: [
                            {
                              header: "风格",
                              question: "请选择输出语言",
                              options: [{ label: "中文" }, { label: "English" }]
                            }
                          ]
                        })
                      }
                    ]
                  },
                  {
                    content: "",
                    finishReason: "tool_calls",
                    toolCalls: [
                      {
                        id: "call-w-1",
                        name: "write_file",
                        rawArguments: JSON.stringify({ path: "a.txt", content: "first\n" })
                      }
                    ]
                  },
                  {
                    content: "",
                    finishReason: "tool_calls",
                    toolCalls: [
                      {
                        id: "call-w-2",
                        name: "write_file",
                        rawArguments: JSON.stringify({ path: "b.txt", content: "second\n" })
                      }
                    ]
                  },
                  "已完成问答与两次写入。"
                ]
              }
            },
            { id: "commands" },
            { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "ask" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "approval-tui" },
            { id: "tools" },
            { id: "tool-files-read", config: { rootDir: dir } },
            { id: "tool-files-write", config: { rootDir: dir } },
            { id: "tool-question" },
            { id: "storage-jsonl", config: { dir: join(dir, "sessions"), sessionId: "p18-web" } },
            { id: "session-manager" },
            { id: "task-plan" },
            { id: "context-basic" },
            { id: "compaction-basic", config: { enableLlmSummary: false } },
            { id: "model-switcher" },
            { id: "agent-loop", config: { rootDir: dir } },
            { id: "web-ui", config: { port: 0, approvalTimeoutMs: 30000, rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      const web = runtime.getService(WebServerServiceKey);
      const token = web.getAuthToken();
      baseUrl = web.getInfo().url.replace(/\/$/, "");
      const api = async (path: string, init?: RequestInit): Promise<Response> =>
        fetch(`${baseUrl}${path}`, {
          ...init,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...(init?.headers ?? {})
          }
        });

      const ticketRes = await api("/api/auth/sse-ticket", { method: "POST" });
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const ssePromise = sse.start(`${baseUrl}/api/events?ticket=${ticket}`);
      const connectDeadline = Date.now() + 5000;
      while (web.getInfo().connectedClients === 0 && Date.now() < connectDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // 1. 静态资源白名单与 CSP 校验
      const htmlRes = await fetch(`${baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get("content-security-policy") ?? "", /default-src 'self'/);
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes("prompt-dock"));

      // 2. 启动回合：先触发 tool-question -> 提交答案 -> 第一次 write_file 以 session 记忆批准 -> 第二次自动放行
      const turnRes = await api("/api/chat/turn", {
        method: "POST",
        body: JSON.stringify({ input: "开始 P18 全链路测试" })
      });
      assert.equal(turnRes.status, 202);
      await turnRes.text();

      const qPendingEv = await sse.waitFor(
        (ev) => ev.event === "question:pending",
        10_000,
        "question:pending"
      );
      const qPending = qPendingEv.data as { questionId: string; questions: unknown[] };
      assert.equal(qPending.questions.length, 1);

      const qAnsRes = await api(`/api/questions/${qPending.questionId}/answer`, {
        method: "POST",
        body: JSON.stringify({ answers: [["中文"]] })
      });
      assert.equal(qAnsRes.status, 200);
      await qAnsRes.text();

      await sse.waitFor(
        (ev) => ev.event === "agent:question:answered",
        10_000,
        "agent:question:answered"
      );

      // 第一次 write_file 审批选择 scope: "session"
      const appEv = await sse.waitFor(
        (ev) => ev.event === "approval:pending",
        10_000,
        "approval:pending"
      );
      const approval = appEv.data as { approvalId: string };
      const approveRes = await api(`/api/approvals/${approval.approvalId}/decision`, {
        method: "POST",
        body: JSON.stringify({ approved: true, scope: "session" })
      });
      assert.equal(approveRes.status, 200);
      await approveRes.text();

      // 等待整轮结束（第二次 write_file 应被 session_memory 自动放行）
      await sse.waitFor((ev) => ev.event === "agent:turn:end", 10_000, "agent:turn:end");
      assert.equal(await readFile(join(dir, "a.txt"), "utf-8"), "first\n");
      assert.equal(await readFile(join(dir, "b.txt"), "utf-8"), "second\n");
      assert.equal(
        sse.events.filter((e) => e.event === "approval:pending").length,
        1,
        "第二次 write_file 应复用会话级审批记忆"
      );

      // 3. 验证 /api/models/key（白名单约束 + 脱敏返回）、/api/compact、/api/tools、/api/sessions/:id/export
      const badEnv = await api("/api/models/key", {
        method: "POST",
        body: JSON.stringify({ envName: "LINEDA_WEB_TOKEN", apiKey: "evil" })
      });
      assert.equal(badEnv.status, 400);
      await badEnv.text();

      const okKey = await api("/api/models/key", {
        method: "POST",
        body: JSON.stringify({ envName: "DEEPSEEK_API_KEY", apiKey: "sk-test-1234567890" })
      });
      assert.equal(okKey.status, 200);
      const keyBody = (await okKey.json()) as { updatedEnvName: string; maskedKey: string };
      assert.equal(keyBody.updatedEnvName, "DEEPSEEK_API_KEY");
      assert.ok(!JSON.stringify(keyBody).includes("sk-test-1234567890"));

      const compactRes = await api("/api/compact", {
        method: "POST",
        body: JSON.stringify({ force: true })
      });
      assert.equal(compactRes.status, 200);
      await compactRes.text();

      const toolsRes = await api("/api/tools");
      assert.equal(toolsRes.status, 200);
      const toolsBody = (await toolsRes.json()) as { tools: Array<{ name: string }> };
      assert.ok(toolsBody.tools.some((t) => t.name === "question"));

      const exportRes = await api("/api/sessions/p18-web/export?format=md");
      assert.equal(exportRes.status, 200);
      const exportBody = (await exportRes.json()) as { content: string };
      assert.ok(exportBody.content.includes("开始 P18 全链路测试"));

      const subRes = await api("/api/subagents");
      assert.equal(subRes.status, 200);
      const subBody = (await subRes.json()) as { runs: unknown[]; budget: unknown };
      assert.ok(Array.isArray(subBody.runs));

      const cancelAllRes = await api("/api/subagents/cancel-all", { method: "POST" });
      assert.equal(cancelAllRes.status, 200);
      const cancelAllBody = (await cancelAllRes.json()) as { cancelledCount: number };
      assert.equal(cancelAllBody.cancelledCount, 0);

      // P22/P25/P27: 校验拆分的静态 ESM 模块白名单、/api/hooks 与 /api/files 端点
      for (const assetPath of [
        "/formatters.js",
        "/markdown.js",
        "/modal-engine.js",
        "/modals.js",
        "/prompt-dock.js",
        "/state.js",
        "/transcript.js"
      ]) {
        const assetRes = await fetch(`${baseUrl}${assetPath}`);
        assert.equal(assetRes.status, 200);
        assert.match(assetRes.headers.get("content-type") ?? "", /text\/javascript/);
      }
      const hooksRes = await api("/api/hooks");
      assert.equal(hooksRes.status, 200);
      const hooksBody = (await hooksRes.json()) as { hooks: unknown[] };
      assert.ok(Array.isArray(hooksBody.hooks));

      const filesRes = await api("/api/files?q=a");
      assert.equal(filesRes.status, 200);
      const filesBody = (await filesRes.json()) as { files: string[] };
      assert.ok(filesBody.files.includes("a.txt"));

      await runtime.shutdown();
      await ssePromise;
      baseUrl = "";
    } finally {
      if (prevDeepSeekKey === undefined) {
        delete process.env["DEEPSEEK_API_KEY"];
      } else {
        process.env["DEEPSEEK_API_KEY"] = prevDeepSeekKey;
      }
      sse.stop();
      if (baseUrl !== "" && runtime) {
        await runtime.shutdown().catch(() => {});
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});