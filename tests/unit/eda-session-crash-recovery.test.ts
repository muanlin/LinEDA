/**
 * LinEDA - 客户端渲染进程崩溃/OOM 自愈与工作流防误杀专项回归测试
 *
 * 复现并防护 2026-12-24 实机日志（runId 31f5c2f6）中的连锁崩溃：
 * 1. Live Watch 跳过 `status !== "alive"` 的死会话，并在 `session render died / command-space-missing`
 *    连续失败后清理孤儿会话平滑降级至无头会话；
 * 2. 只读客户端查询（`queryClientRatlines`）在 Live Watch 可见窗口遭遇 `render-process-gone: oom` 时，
 *    自动切独立无头会话补跑一次并释放句柄；
 * 3. `eda_design_workflow(action="verify_and_review")` 中只读客户端调用瞬时失败时，交互模式交回
 *    `needs_decision` 保留控制权与精确错误，允许主模型恢复后重试，绝不强杀 30 分钟长任务。
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { JlcCliService } from "../../src/eda/contracts/eda.ts";
import type { CliProcessRunner } from "../../src/eda/cli/locator.ts";
import { createJlcCliService } from "../../src/eda/cli/session-pool.ts";
import { createEdaManufactureService } from "../../src/eda/manufacture/service.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";
import { DesignDispatch } from "../../src/eda/workflow/design-dispatch.ts";
import { designStages } from "../../src/eda/workflow/role-design.ts";
import type { ModelProvider, ToolExecutor } from "lincode/sdk";

describe("客户端渲染崩溃自愈与 verify_and_review 防误杀回归", () => {
  it("1. Live Watch 跳过 status=dead 死会话，可见窗口 command-space-missing 时重试并平滑降级至无头会话", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-crash-pool-"));
    try {
      const projDir = join(workDir, "demo");
      await mkdir(projDir, { recursive: true });
      const eprj3Path = join(projDir, "demo.eprj3");
      await writeFile(eprj3Path, JSON.stringify({ name: "demo" }), "utf8");

      let visibleOpenAttempts = 0;
      let headlessOpenAttempts = 0;
      let destroyedOrphans = 0;
      const closedIds: string[] = [];

      const runner: CliProcessRunner = {
        async exec(_bin, args) {
          if (args[0] === "doctor") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                value: { connected: true, bridgeVersion: "4.1.126", editorVersion: "4.1.126" }
              }),
              stderr: ""
            };
          }
          if (args[0] === "session" && args[1] === "list") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                value: [
                  // 已经死亡的同名可见窗口：绝不能误附着！
                  { sessionId: "dead-vis-1", origin: "user", headless: false, status: "dead", projectPath: eprj3Path },
                  // 残留孤儿无头会话：应在重试前被清理
                  { sessionId: "orphan-hl-1", origin: "cli", headless: true, status: "alive" }
                ]
              }),
              stderr: ""
            };
          }
          if (args[0] === "session" && args[1] === "close") {
            const sid = args[args.indexOf("--session") + 1] ?? "";
            if (sid === "orphan-hl-1") destroyedOrphans += 1;
            else closedIds.push(sid);
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: { closed: true } }), stderr: "" };
          }
          if (args[0] === "open") {
            const isHeadless = args.includes("--headless");
            if (!isHeadless) {
              visibleOpenAttempts += 1;
              return {
                exitCode: 1,
                stdout: JSON.stringify({
                  ok: false,
                  error: { code: "RENDER_DIED", message: "session render died while waiting for readiness (command-space-missing)" }
                }),
                stderr: ""
              };
            }
            headlessOpenAttempts += 1;
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, value: { sessionId: "fallback-hl-1" } }),
              stderr: ""
            };
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, value: {} }), stderr: "" };
        },
        spawnDetached() {}
      };

      const cli = createJlcCliService({
        workspaceRoot: workDir,
        cliPath: "mock-lceda-pro",
        liveWatch: true,
        runner
      });

      const sess = await cli.withHeadlessSession("demo", async (s) => {
        assert.equal(s.sessionId, "fallback-hl-1", "可见窗口连续崩溃后应降级至临时无头会话");
        assert.equal(s.headless, true);
        return s.sessionId;
      });
      assert.equal(sess, "fallback-hl-1");
      assert.equal(visibleOpenAttempts, 2, "应跳过死会话并对可见窗口重试 1 次（共 2 次）");
      assert.equal(headlessOpenAttempts, 1, "随后降级为 1 次无头会话");
      assert.ok(destroyedOrphans >= 1, "降级前应清理残留孤儿无头会话");
      assert.ok(closedIds.includes("fallback-hl-1"), "降级打开的临时无头会话退出后必须正常关闭释放");
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("2. 只读飞线查询在 Live Watch 可见窗口 OOM 崩溃时自动切独立无头会话补跑并成功返回", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-oom-ratlines-"));
    try {
      const eprj3 = createEprj3EngineService(workDir);
      let visibleCalls = 0;
      let headlessCalls = 0;
      let closedHeadless = false;

      const cli: JlcCliService = {
        doctor: async () => ({ ok: true, connected: true, versionSatisfied: true, minRequiredVersion: "4.1.94", message: "ok" }),
        openHeadlessSession: async () => {
          headlessCalls += 1;
          return { sessionId: "fresh-hl-1", headless: true, openedAt: Date.now() };
        },
        attachOrOpenVisibleSession: async () => ({ sessionId: "vis-oom-1", headless: false, attachedVisible: true, openedAt: Date.now() }),
        invokeSession: async (sid) => {
          if (sid === "vis-oom-1") {
            return { ok: false, error: { code: "RENDER_GONE", message: "session render is gone: render-process-gone: oom" } };
          }
          return { ok: true, value: { total: 0, hasMore: false, unroutedNets: [], items: [] } };
        },
        closeSession: async (sid) => {
          if (sid === "fresh-hl-1") closedHeadless = true;
        },
        closeAllSessions: async () => 0,
        withHeadlessSession: async (_dir, fn) => {
          visibleCalls += 1;
          return fn({ sessionId: "vis-oom-1", headless: false, attachedVisible: true, openedAt: Date.now() });
        },
        listActiveSessions: () => [],
        listRemoteSessions: async () => [],
        cleanupOrphanHeadlessSessions: async () => 0,
        isLiveWatchEnabled: () => true,
        setLiveWatch: () => {},
        openVisiblePreview: async () => ({ ok: true, sessionId: "vis-oom-1", message: "ok" }),
        queryApiDoc: async () => ({ ok: true, className: "mock", content: "" })
      };

      const mfg = createEdaManufactureService(workDir, cli, eprj3);
      assert.ok(mfg.queryClientRatlines);
      const res = await mfg.queryClientRatlines("demo");
      assert.equal(res.ok, true);
      assert.equal(res.total, 0);
      assert.equal(visibleCalls, 1);
      assert.equal(headlessCalls, 1, "可见窗口 OOM 后应自动切独立无头会话补跑一次");
      assert.equal(closedHeadless, true, "独立无头会话补跑后必须释放");
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("3. 交互模式下 verify_and_review 遇只读客户端崩溃时返回 needs_decision 保留工作流，恢复后可继续验收通过", async () => {
    const design = {
      projectName: "CrashResumeBoard",
      board: { widthMm: 30, heightMm: 20, layers: 2 },
      components: [{ ref: "R1", value: "10k", symbol: "RES", footprint: "R0603" }],
      nets: { VBUS: ["R1.1"], GND: ["R1.2"] },
      sch: { place: [], wires: [] }
    };
    const pcbSpec = {
      autoPlace: { clearanceMil: 12, marginMil: 20, trialRoute: true, routeClearanceMil: 6, trackRules: [{ name: "PWR", nets: ["VBUS", "GND"], minMil: 10, defaultMil: 12 }] },
      place: []
    };

    const replies: string[] = [
      JSON.stringify({ pcb: pcbSpec, decisions: ["初始布局"] }),
      JSON.stringify({ approved: true, issues: [], summary: "审核通过" })
    ];
    let replyIdx = 0;
    const model: ModelProvider = {
      name: "mock",
      complete: async () => ({
        content: replies[replyIdx++] ?? JSON.stringify({ approved: true, issues: [] }),
        toolCalls: [],
        finishReason: "stop",
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
      })
    };

    let ratlineCrashOnce = false;
    let ratlinesCallCount = 0;

    const executor: ToolExecutor = {
      async execute(call) {
        const okRes = (data: unknown) => ({
          callId: call.id,
          toolName: call.name,
          ok: true,
          executed: true,
          output: JSON.stringify(data)
        });
        if (call.name === "eda_design_plan") return okRes({ ok: true, planId: "p-1", placementTrials: [] });
        if (call.name === "eda_project_build") return okRes({ ok: true, written: true, projectDir: "output/crash_resume" });
        if (call.name === "eda_route_design") {
          return okRes({ ok: true, saved: true, stage: "review", routingVerified: true, route: { ok: true, saved: true, persistence: "verified" } });
        }
        if (call.name === "eda_verify_netlist" || call.name === "eda_verify_all") {
          return okRes({ ok: true, errorCount: 0, warningCount: 0, findings: [] });
        }
        if (call.name === "eda_client_drc") {
          return okRes({ ok: true, status: "passed", errorCount: 0, warningCount: 0, violations: [] });
        }
        if (call.name === "eda_pcb_ratlines") {
          ratlinesCallCount += 1;
          if (ratlineCrashOnce) {
            ratlineCrashOnce = false;
            return {
              callId: call.id,
              toolName: call.name,
              ok: false,
              executed: true,
              output: "错误: 打开可见观战窗口失败: session render died while waiting for readiness (command-space-missing)"
            };
          }
          return okRes({ ok: true, total: 0, hasMore: false, unroutedNets: [] });
        }
        return okRes({ ok: true });
      }
    };

    const signal = new AbortController().signal;
    const dispatch = new DesignDispatch(
      "crash-resume",
      designStages({
        model,
        executor,
        registry: { list: () => [] },
        signal,
        brief: "恢复测试",
        resume: { design, decisions: ["已审核原理图"] },
        readBoard: async () => ({ tracks: [{ id: "t1" }], pours: [{ netName: "GND", filled: true }] }),
        fingerprint: async () => "fp-1"
      }),
      async () => {}
    );
    const send = async (revision: number, action: string, direction: string) =>
      JSON.parse(
        (await dispatch.dispatch({ runId: "crash-resume", revision, action, direction }, signal)).output
      ) as {
        readonly ok?: boolean;
        readonly status?: string;
        readonly stage?: string;
        readonly nextRole?: string;
        readonly revision: number;
        readonly actions?: readonly string[];
      };

    await dispatch.start();
    const waitReview = await send(1, "layout-designer", "执行布局布线");
    assert.equal(waitReview.nextRole, "layout-reviewer");
    assert.ok(waitReview.actions?.includes("verify_and_review"));

    // 触发 verify_and_review 时模拟客户端瞬时崩溃：绝不杀死工作流！
    ratlineCrashOnce = true;
    const crashed = await send(waitReview.revision, "verify_and_review", "修补后复验");
    assert.equal(crashed.status, "needs_decision", "只读客户端崩溃时应交回 needs_decision，而非直接关闭工作流");
    assert.ok(crashed.actions?.includes("verify_and_review"), "仍保留 verify_and_review 允许客户端恢复后重试");
    assert.match(JSON.stringify(crashed), /command-space-missing/, "必须透出真实客户端错误");

    // 客户端恢复后直接重试 verify_and_review -> layout-reviewer 顺利验收通过
    const recovered = await send(crashed.revision, "verify_and_review", "客户端已恢复，重新全量复验");
    assert.equal(recovered.nextRole, "layout-reviewer");
    const finalRes = await send(recovered.revision, "layout-reviewer", "执行独立审核");
    assert.equal(finalRes.ok, true);
    assert.equal(finalRes.stage, "completed");
    assert.ok(ratlinesCallCount >= 3);
  });
});
