/**
 * LinEDA - Phase 6 Web UI EDA 控制面板与基准样板端到端集成测试
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  Eprj3EngineServiceKey,
  WebServerServiceKey
} from "../../src/sdk.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createWebUiPlugin } from "../../src/plugins/web-ui.ts";
import { createEdaEprj3Plugin } from "../../src/plugins/eda-eprj3.ts";
import { createEdaVerifyPlugin } from "../../src/plugins/eda-verify.ts";
import { createEdaWebPanelPlugin } from "../../src/plugins/eda-web-panel.ts";

test("Phase 6: eda-web-panel 面板注册、Bearer Token 鉴权、路径安全守卫与 Type-C LDO 基准样板端到端", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "lineda-phase6-web-"));
  const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));

  try {
    await runtime.startAll([
      { plugin: createMockModelPlugin(), config: { replies: ["ok"] } },
      { plugin: createMemorySessionPlugin(), config: {} },
      { plugin: createBasicContextPlugin(), config: {} },
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build" } },
      { plugin: createModePolicyPlugin(), config: { rootDir: workDir, requireApprovalInBuild: false } },
      { plugin: createToolsPlugin(), config: {} },
      { plugin: createAgentLoopPlugin(), config: {} },
      { plugin: createWebUiPlugin(), config: { host: "127.0.0.1", port: 0, rootDir: workDir } },
      { plugin: createEdaEprj3Plugin(), config: { rootDir: workDir } },
      { plugin: createEdaVerifyPlugin(), config: { rootDir: workDir } },
      { plugin: createEdaWebPanelPlugin(), config: {} }
    ]);

    const web = runtime.getService(WebServerServiceKey);
    const eprj3 = runtime.getService(Eprj3EngineServiceKey);
    const info = web.getInfo();
    const baseUrl = info.url.replace(/\/+$/, "");
    const token = web.getAuthToken();
    const headers = { Authorization: `Bearer ${token}` };

    // 1. 验证 3 个 EDA 面板已注册到 Web 工作台
    const panels = web.listPanels?.() ?? [];
    for (const panelId of ["eda-overview", "eda-verify", "eda-preview"]) {
      assert.ok(panels.some((p) => p.id === panelId), `应注册 Web 面板 ${panelId}`);
    }

    // 2. 从仓库基准样板文件构建真实 Type-C 5V->3.3V LDO .eprj3 工程
    const benchmarkPath = resolve("examples/08-typec-ldo-benchmark/design.spec.json");
    const benchmarkSpec: unknown = JSON.parse(await readFile(benchmarkPath, "utf-8"));
    const buildRes = await eprj3.buildDesign(benchmarkSpec, { projectDir: "bench-ldo" });
    assert.equal(buildRes.ok, true, JSON.stringify(buildRes.plan.errors));
    assert.equal(buildRes.written, true);

    // 3. 未携带 Bearer Token 访问 EDA 面板接口必须返回 401
    const unauth = await fetch(`${baseUrl}/api/plugins/eda-web-panel/status`);
    assert.equal(unauth.status, 401);

    // 4. 鉴权访问 /status、/summary、/geometry、/verify
    const statusRes = await fetch(`${baseUrl}/api/plugins/eda-web-panel/status`, { headers });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { ok: boolean; activeCliSessions: number };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.activeCliSessions, 0);

    const summaryRes = await fetch(
      `${baseUrl}/api/plugins/eda-web-panel/summary?projectDir=bench-ldo`,
      { headers }
    );
    assert.equal(summaryRes.status, 200);
    const summaryJson = (await summaryRes.json()) as {
      ok: boolean;
      summary: { projectName: string };
      bom: { designator: string }[];
    };
    assert.equal(summaryJson.ok, true);
    assert.equal(summaryJson.summary.projectName, "TypeC_5V_to_3V3_LDO_Benchmark");
    assert.equal(summaryJson.bom.length, 9);

    const verifyRes = await fetch(
      `${baseUrl}/api/plugins/eda-web-panel/verify?projectDir=bench-ldo`,
      { headers }
    );
    assert.equal(verifyRes.status, 200);
    const verifyJson = (await verifyRes.json()) as {
      ok: boolean;
      report: { ok: boolean; errorCount: number; mustVerifyInClient: string[] };
    };
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.report.ok, true);
    assert.equal(verifyJson.report.errorCount, 0);
    assert.ok(verifyJson.report.mustVerifyInClient.length >= 4);

    // 5. 路径越界必须被 path-guard 拦截并返回 403
    const escapeRes = await fetch(
      `${baseUrl}/api/plugins/eda-web-panel/summary?projectDir=../outside`,
      { headers }
    );
    assert.equal(escapeRes.status, 403);
  } finally {
    await runtime.shutdown();
    await rm(workDir, { recursive: true, force: true });
  }
});
