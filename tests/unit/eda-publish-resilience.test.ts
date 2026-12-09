/**
 * LinEDA - publish rename 韧性与离线草稿客户端护栏确定性测试
 *
 * 回归背景（2026-12-09 实测）：
 * - client 模式两阶段实例化在暂存目录完成后，publish 的目录 rename 与客户端异步句柄释放
 *   抢跑报 EPERM，真实成果始终无法落地；
 * - agent 回退离线草稿并送客户端复核，触发「器件/封装 属性有误」与保存失败刷屏。
 * 覆盖：renameResilient 退避重试 / 不可重试错误码立即失败 / 目标已存在不重试；
 * offline-draft 标记写读清与护栏 roundtrip；session-pool 三个打开入口拒绝带标记工程；
 * service 离线构建（mode='offline'）写盘成功后落标记。
 * 全部磁盘写入使用 os.tmpdir() 下 mkdtemp 临时目录并在 finally 清理；不联网、不依赖客户端。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DesignSpec } from "../../src/eda/contracts/eda.ts";
import type { CliProcessRunner } from "../../src/eda/cli/locator.ts";
import { createJlcCliService } from "../../src/eda/cli/session-pool.ts";
import {
  assertNotOfflineDraft,
  clearOfflineDraftMark,
  isOfflineDraft,
  markOfflineDraft
} from "../../src/eda/eprj3/offline-draft.ts";
import { renameResilient } from "../../src/eda/eprj3/project-write.ts";
import { createEprj3EngineService } from "../../src/eda/eprj3/service.ts";

function lockedError(code: string): Error {
  return Object.assign(new Error(`rename locked: ${code}`), { code });
}

/** 与 eda-eprj3-engine.test.ts 同构的最小可过连通性门禁 DesignSpec（测试自包含，不跨测试文件导入） */
function createGuardTestDesignSpec(): DesignSpec {
  return {
    projectName: "Guard_Draft_Board",
    schematicTitle: "PowerMain",
    pcbTitle: "PowerBoard",
    sheets: ["P1"],
    board: { widthMm: 30, heightMm: 20, layers: 2, originXMil: 0, originYMil: 0 },
    components: [
      { ref: "J1", value: "USB-C-6P", symbol: "USB_C_6P", footprint: "USB_C_6P", lcsc: "C165948" },
      { ref: "R1", value: "5.1k", symbol: "RES", footprint: "R0603", lcsc: "C23186" },
      { ref: "R2", value: "5.1k", symbol: "RES", footprint: "R0603", lcsc: "C23186" },
      { ref: "C1", value: "10uF", symbol: "CAP", footprint: "C0603", lcsc: "C19702" },
      { ref: "U1", value: "AMS1117-3.3", symbol: "AMS1117", footprint: "SOT223", lcsc: "C6186" },
      { ref: "C2", value: "10uF", symbol: "CAP", footprint: "C0603", lcsc: "C19702" },
      { ref: "R3", value: "1k", symbol: "RES", footprint: "R0603", lcsc: "C21190" },
      { ref: "D1", value: "LED-GREEN", symbol: "LED", footprint: "LED0603", lcsc: "C2286" },
      { ref: "J2", value: "HDR-1x2", symbol: "HDR2", footprint: "HDR2" }
    ],
    nets: {
      VBUS_5V: ["J1.A4B9", "J1.B4A9", "C1.1", "U1.3"],
      CC1: ["J1.A5", "R1.1"],
      CC2: ["J1.B5", "R2.1"],
      V3V3: ["U1.2", "U1.4", "C2.1", "R3.1", "J2.1"],
      LED_A: ["R3.2", "D1.1"],
      GND: ["J1.A1B12", "J1.B1A12", "R1.2", "R2.2", "C1.2", "U1.1", "C2.2", "D1.2", "J2.2"]
    },
    sch: {
      place: [
        { ref: "J1", x: 100, y: 300, rotation: 0 },
        { ref: "R1", x: 200, y: 300, rotation: 0 },
        { ref: "R2", x: 200, y: 290, rotation: 0 },
        { ref: "C1", x: 260, y: 350, rotation: 270 },
        { ref: "U1", x: 340, y: 360, rotation: 0 },
        { ref: "C2", x: 440, y: 350, rotation: 270 },
        { ref: "R3", x: 520, y: 370, rotation: 0 },
        { ref: "D1", x: 580, y: 370, rotation: 180 },
        { ref: "J2", x: 660, y: 360, rotation: 0 }
      ],
      wires: [
        { net: "VBUS_5V", points: [[140, 320], [140, 310]] },
        { net: "VBUS_5V", points: [[140, 320], [140, 370], [260, 370], [300, 370]] },
        { net: "CC1", points: [[140, 300], [180, 300]] },
        { net: "CC2", points: [[140, 290], [180, 290]] },
        { net: "V3V3", points: [[380, 360], [380, 370], [440, 370], [500, 370]] },
        { net: "V3V3", points: [[500, 370], [500, 410], [640, 410], [640, 370]] },
        { net: "LED_A", points: [[540, 370], [560, 370]] },
        { net: "GND", points: [[140, 280], [140, 270], [140, 250]] },
        { net: "GND", points: [[220, 300], [220, 290], [220, 250]] },
        { net: "GND", points: [[260, 330], [260, 310]] },
        { net: "GND", points: [[340, 330], [340, 310]] },
        { net: "GND", points: [[440, 330], [440, 310]] },
        { net: "GND", points: [[600, 370], [600, 310]] },
        { net: "GND", points: [[640, 360], [640, 310]] }
      ],
      flags: [
        { kind: "ground", net: "GND", x: 140, y: 250 },
        { kind: "ground", net: "GND", x: 220, y: 250 },
        { kind: "ground", net: "GND", x: 260, y: 310 },
        { kind: "ground", net: "GND", x: 340, y: 310 },
        { kind: "ground", net: "GND", x: 440, y: 310 },
        { kind: "ground", net: "GND", x: 600, y: 310 },
        { kind: "ground", net: "GND", x: 640, y: 310 }
      ]
    },
    pcb: {
      place: [
        { ref: "J1", xMil: 200, yMil: 400, angle: 270, locked: true },
        { ref: "R1", xMil: 380, yMil: 320, angle: 0 },
        { ref: "R2", xMil: 380, yMil: 420, angle: 0 },
        { ref: "C1", xMil: 480, yMil: 520, angle: 90 },
        { ref: "U1", xMil: 650, yMil: 420, angle: 0 },
        { ref: "C2", xMil: 820, yMil: 520, angle: 90 },
        { ref: "R3", xMil: 820, yMil: 280, angle: 0 },
        { ref: "D1", xMil: 920, yMil: 280, angle: 0 },
        { ref: "J2", xMil: 1020, yMil: 400, angle: 90, locked: true }
      ],
      tracks: [
        { net: "VBUS_5V", layer: "top", widthMil: 20, points: [[280, 463], [480, 490.3], [740.5, 303.1]] }
      ],
      vias: [{ net: "GND", xMil: 560, yMil: 300, holeMil: 12, diameterMil: 24 }]
    },
    intent: [
      { kind: "usb_c_cc", description: "USB-C CC1/CC2 各自独立 5.1k 下拉电阻到 GND", refs: ["J1", "R1", "R2"] },
      { kind: "ldo_decoupling", description: "AMS1117-3.3 输入/输出 10uF 就近去耦", refs: ["U1", "C1", "C2"] }
    ]
  };
}

test("renameResilient: EPERM 指数退避重试直至成功", async () => {
  let calls = 0;
  await renameResilient("from-dir", "to-dir", async () => {
    calls += 1;
    if (calls < 3) throw lockedError("EPERM");
  });
  assert.equal(calls, 3);
});

test("renameResilient: 不可重试错误码立即失败", async () => {
  let calls = 0;
  await assert.rejects(
    renameResilient("from-dir", "to-dir", async () => {
      calls += 1;
      throw lockedError("ENOENT");
    }),
    /rename locked/
  );
  assert.equal(calls, 1);
});

test("renameResilient: 目标路径已存在时不重试立即失败", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "lineda-rename-"));
  try {
    const to = join(workspace, "exists");
    await mkdir(to);
    let calls = 0;
    await assert.rejects(
      renameResilient(join(workspace, "from"), to, async () => {
        calls += 1;
        throw lockedError("EPERM");
      }),
      /rename locked/
    );
    assert.equal(calls, 1);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("offline-draft: 标记写读清与护栏 roundtrip", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "lineda-draft-"));
  try {
    assert.equal(isOfflineDraft(workspace), false);
    assertNotOfflineDraft(workspace);
    await markOfflineDraft(workspace, "unit test");
    assert.equal(isOfflineDraft(workspace), true);
    assert.throws(() => assertNotOfflineDraft(workspace), /离线草稿/);
    await clearOfflineDraftMark(workspace);
    assert.equal(isOfflineDraft(workspace), false);
    assertNotOfflineDraft(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("session-pool: 无头/观战/预览三入口拒绝离线草稿，清标记后放行", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "lineda-guard-"));
  try {
    const projectDir = join(workspace, "proj");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "Demo.eprj3"), "{}\n", "utf-8");
    const envelope = JSON.stringify({
      ok: true,
      value: { connected: true, bridgeVersion: "4.1.126", sessionId: "s-test" }
    });
    const runner: CliProcessRunner = {
      async exec() {
        return { exitCode: 0, stdout: envelope, stderr: "" };
      },
      spawnDetached() {}
    };
    const cli = createJlcCliService({
      workspaceRoot: workspace,
      cliPath: process.execPath,
      runner,
      autoBootBridge: false
    });
    await markOfflineDraft(projectDir, "unit test");
    await assert.rejects(() => cli.openHeadlessSession(projectDir), /离线草稿/);
    await assert.rejects(() => cli.attachOrOpenVisibleSession(projectDir), /离线草稿/);
    await assert.rejects(() => cli.openVisiblePreview(projectDir), /离线草稿/);
    await clearOfflineDraftMark(projectDir);
    const info = await cli.openHeadlessSession(projectDir);
    assert.equal(info.sessionId, "s-test");
    await cli.closeSession(info.sessionId);
    assert.equal(cli.listActiveSessions().length, 0);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("service: mode='offline' 构建写盘成功后落离线草稿标记", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "lineda-svc-draft-"));
  try {
    const engine = createEprj3EngineService(workspace);
    const res = await engine.buildDesign(createGuardTestDesignSpec(), {
      projectDir: "draft-board",
      mode: "offline"
    });
    assert.equal(res.written, true);
    assert.equal(res.instantiationMode, "offline");
    assert.equal(isOfflineDraft(res.projectDir), true);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});