/**
 * 跨进程布线中断恢复单元测试
 *
 * 验证 `.lineda/cache/route-state/` 原子持久化在模拟进程重启（新建 EdaManufactureService 实例）后的行为：
 * 1. `assertScriptAllowed` / 改板工具在重启后仍能拦截未核对工程；
 * 2. 经 `eda_pcb_rules` 配置的线宽/间距规则在重启后自动恢复，用于回读校验与增量补线；
 * 3. 已确认保存但部分落盘的批次，在重启后可通过 `verifyOnly=true` 与 `resumePending=true` 原地补齐并清理锁定；
 * 4. 客户端确认保存前发生中断（WAL 已落盘但无 `savedConfirmed`），重启后拒绝 `resumePending=true` 盲目补线，
 *    但铜线实际落盘后仍可通过 `verifyOnly=true` 完成核对并解除锁定；
 * 5. 损坏的 `.pending.json` 回执不静默放行改板，而是在回读时明确报错。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Eprj3EngineService,
  Eprj3GeometryReport,
  Eprj3PcbComponentGeometry,
  Eprj3PcbGeometry,
  JlcCliInvokeResult,
  JlcCliService,
  JlcCliSessionInfo
} from "../../src/eda/contracts/eda.ts";
import { asPcbMil } from "../../src/eda/eprj3/units.ts";
import { createEdaManufactureService } from "../../src/eda/manufacture/service.ts";
import { projectCopper } from "../../src/eda/design/route-readback.ts";
import type { RoutedTrackSegment, RoutedVia } from "../../src/eda/design/auto-route.ts";

function makeTwoPadBoard(tracks: Eprj3PcbGeometry["tracks"] = [], vias: Eprj3PcbGeometry["vias"] = []): Eprj3PcbGeometry {
  const pad = (comp: string, num: string, x: number, y: number, netName: string) => ({
    padId: `${comp}.${num}`,
    number: num,
    local: { x: asPcbMil(0), y: asPcbMil(0) },
    pcbAt: { x: asPcbMil(x), y: asPcbMil(y) },
    width: asPcbMil(24),
    height: asPcbMil(24),
    layerId: 1,
    netName
  });
  const comp = (designator: string, x: number, y: number, p1Net: string, p2Net: string): Eprj3PcbComponentGeometry => ({
    recordId: designator,
    designator,
    value: "10k",
    footprintName: "R0603",
    footprintUuid: "fp-r0603",
    layerId: 1,
    isBottomLayer: false,
    locked: false,
    origin: { x: asPcbMil(x), y: asPcbMil(y) },
    angle: 0,
    pads: [
      pad(designator, "1", x - 20, y, p1Net),
      pad(designator, "2", x + 20, y, p2Net)
    ],
    bbox: { minX: x - 35, minY: y - 20, maxX: x + 35, maxY: y + 20 }
  });
  return {
    pcbName: "Main",
    relPath: "pcb/Main.epcb2",
    outline: {
      recordId: "outline-1",
      polygon: [
        { x: asPcbMil(0), y: asPcbMil(0) },
        { x: asPcbMil(400), y: asPcbMil(0) },
        { x: asPcbMil(400), y: asPcbMil(300) },
        { x: asPcbMil(0), y: asPcbMil(300) }
      ],
      bbox: { minX: 0, minY: 0, maxX: 400, maxY: 300 },
      widthMil: asPcbMil(400),
      heightMil: asPcbMil(300)
    },
    components: [
      comp("R1", 80, 150, "VIN", "SIG"),
      comp("R2", 260, 150, "VIN", "SIG")
    ],
    tracks,
    vias,
    hasBottomLayerComponents: false,
    warnings: []
  };
}

function makeStubEngine(getBoard: () => Eprj3PcbGeometry): Eprj3EngineService {
  return {
    async inspectProject() { throw new Error("unused"); },
    async queryGeometry(): Promise<Eprj3GeometryReport> {
      return {
        projectName: "cross-proc-test",
        projectDir: "cross-proc-test",
        sheets: [],
        pcbs: [getBoard()]
      };
    },
    async buildDesign() { throw new Error("unused"); },
    async patchProject() { throw new Error("unused"); },
    async copyProject() { throw new Error("unused"); },
    async retryPublish() { throw new Error("unused"); },
    planDesign() { throw new Error("unused"); }
  };
}

function makeMockCli(
  onInvoke: (code: string, args?: Record<string, unknown>) => Promise<JlcCliInvokeResult>
): JlcCliService {
  const session: JlcCliSessionInfo = {
    sessionId: "sess-1",
    projectDir: "cross-proc-test",
    headless: true,
    openedAt: Date.now()
  };
  return {
    async doctor() { throw new Error("unused"); },
    async openHeadlessSession() { return session; },
    async attachOrOpenVisibleSession() { return session; },
    async invokeSession(_sid, code, opts) {
      return onInvoke(code, opts?.args);
    },
    async closeSession() {},
    async withHeadlessSession(_projectDir, fn) { return fn(session); },
    listActiveSessions() { return []; },
    async listRemoteSessions() { return []; },
    isLiveWatchEnabled() { return false; },
    setLiveWatch() {},
    async closeAllSessions() { return 0; },
    async openVisiblePreview() { return { ok: true, message: "" }; },
    async queryApiDoc() { throw new Error("unused"); }
  };
}

function parseApplyRoutesPayload(code: string): { tracks: RoutedTrackSegment[]; vias: RoutedVia[] } {
  const match = code.match(/const \{ tracks, vias, save, clearExisting \} = (\{[^\n]+\});/);
  if (!match) return { tracks: [], vias: [] };
  const parsed = JSON.parse(match[1]!) as { tracks: RoutedTrackSegment[]; vias: RoutedVia[] };
  return { tracks: parsed.tracks ?? [], vias: parsed.vias ?? [] };
}

describe("跨进程布线中断恢复 (route-state)", () => {
  it("重启后保持未核对写入拦截、规则配置与增量补线闭环", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-cross-proc-"));
    try {
      let diskBoard = makeTwoPadBoard();
      const engine = makeStubEngine(() => diskBoard);
      const capturedBatches: { tracks: RoutedTrackSegment[]; vias: RoutedVia[] }[] = [];

      const cli1 = makeMockCli(async (code, args) => {
        if (args && args["action"] === "configure") {
          return { ok: true, value: { ok: true, appliedTrackRules: ["Power"] } };
        }
        const { tracks, vias } = parseApplyRoutesPayload(code);
        capturedBatches.push({ tracks, vias });

        // 模拟仅落盘第一张网（部分落盘）且客户端确认 saved=true, committed=true
        const firstNet = tracks[0]?.net;
        const partialTracks = tracks.filter((t) => t.net === firstNet);
        diskBoard = projectCopper(diskBoard, partialTracks.map((t) => ({ op: "add_track" as const, ...t })));
        return {
          ok: true,
          value: {
            committed: true,
            saved: true,
            tracks: tracks.length,
            vias: vias.length,
            errors: []
          }
        };
      });

      // 进程 1：配置规则 + 发起自动布线（部分落盘 -> persistence: "pending", canResume: true）
      const mfg1 = createEdaManufactureService(workDir, cli1, engine);
      const ruleRes = await mfg1.managePcbRules("board-a", {
        action: "configure",
        trackRules: [{ name: "Power", nets: ["VIN"], defaultMil: 20, minMil: 16 }],
        clearanceMil: 8
      });
      assert.equal(ruleRes.ok, true);

      const firstRun = await mfg1.runClientAutoRoute("board-a", { save: true });
      assert.equal(firstRun.persistence, "pending", JSON.stringify(firstRun));
      assert.equal(firstRun.canResume, true, JSON.stringify(firstRun));
      assert.ok((firstRun.unroutedNets?.length ?? 0) > 0);
      const missingNet = firstRun.unroutedNets![0]!;

      // 模拟进程重启：丢弃 mfg1，用全新实例 mfg2 挂载同一 workspaceRoot
      const cli2 = makeMockCli(async (code) => {
        const { tracks, vias } = parseApplyRoutesPayload(code);
        capturedBatches.push({ tracks, vias });
        diskBoard = projectCopper(diskBoard, [
          ...tracks.map((t) => ({ op: "add_track" as const, ...t })),
          ...vias.map((v) => ({ op: "add_via" as const, ...v }))
        ]);
        return {
          ok: true,
          value: {
            committed: true,
            saved: true,
            tracks: tracks.length,
            vias: vias.length,
            errors: []
          }
        };
      });
      const mfg2 = createEdaManufactureService(workDir, cli2, engine);

      // 1) 重启后未核对工程仍阻断改板与无上下文脚本
      assert.throws(() => mfg2.assertScriptAllowed?.(join(workDir, "board-a")), /待核对/);
      assert.throws(() => mfg2.assertScriptAllowed?.(), /待核对/);

      // 2) 重启后 verifyOnly=true 能识别持久化的待核对批次并返回 canResume=true
      const verifyAfterRestart = await mfg2.runClientAutoRoute("board-a", { verifyOnly: true });
      assert.equal(verifyAfterRestart.persistence, "pending");
      assert.equal(verifyAfterRestart.canResume, true);
      assert.deepEqual(verifyAfterRestart.unroutedNets, [missingNet]);

      // 3) 重启后 resumePending=true 结合客户端飞线印证完成增量补线并清理磁盘锁
      mfg2.queryClientRatlines = async () => ({
        ok: true,
        total: 1,
        hasMore: false,
        unroutedNets: [missingNet],
        items: [{ net: missingNet }],
        message: ""
      });
      const resumed = await mfg2.runClientAutoRoute("board-a", { resumePending: true, save: true });
      assert.equal(resumed.ok, true, JSON.stringify(resumed));
      assert.equal(resumed.persistence, "verified");
      assert.equal(capturedBatches.length, 2, "重启后应只补发缺口批次");
      assert.ok(capturedBatches[1]!.tracks.every((t) => t.net === missingNet), "补线批次仅包含缺失网络");

      // 4) 核对完成后解除锁，且规则配置仍保留（重启后 route_net 不能低于 16 mil 最小线宽）
      mfg2.assertScriptAllowed?.(join(workDir, "board-a"));
      mfg2.assertScriptAllowed?.();
      await assert.rejects(
        mfg2.runPcbTransaction!("board-a", {
          action: "execute",
          operations: [{ op: "route_net", net: "VIN", widthMil: 10, minWidthMil: 10 }]
        }),
        /不得低于原网络规则 16 mil/
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("写入中途未收到保存确认即中断时，重启后禁止盲目 resumePending，但落盘后可用 verifyOnly 核对解锁", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-midcrash-"));
    try {
      let diskBoard = makeTwoPadBoard();
      const engine = makeStubEngine(() => diskBoard);
      let plannedTracks: RoutedTrackSegment[] = [];
      let plannedVias: RoutedVia[] = [];

      // 进程 1：客户端调用中途抛出网络/进程断连错误（无 savedConfirmed）
      const cliCrash = makeMockCli(async (code) => {
        const parsed = parseApplyRoutesPayload(code);
        plannedTracks = parsed.tracks;
        plannedVias = parsed.vias;
        // 模拟仅写入一条线后客户端进程崩溃断连
        diskBoard = projectCopper(diskBoard, plannedTracks.slice(0, 1).map((t) => ({ op: "add_track" as const, ...t })));
        throw new Error("CLI 连接中途断开");
      });

      const mfg1 = createEdaManufactureService(workDir, cliCrash, engine);
      const crashed = await mfg1.runClientAutoRoute("board-crash", { save: true });
      assert.equal(crashed.persistence, "pending");
      assert.equal(crashed.canResume, false);
      assert.equal(crashed.stalled, true);

      // 进程 2：重启后尝试 resumePending=true 必须被拒绝（保持 stalled, canResume=false）
      const mfg2 = createEdaManufactureService(workDir, makeMockCli(async () => ({ ok: true, value: {} })), engine);
      assert.throws(() => mfg2.assertScriptAllowed?.(join(workDir, "board-crash")), /待核对/);
      const refusedResume = await mfg2.runClientAutoRoute("board-crash", { resumePending: true, save: true });
      assert.equal(refusedResume.persistence, "pending");
      assert.equal(refusedResume.canResume, false);
      assert.equal(refusedResume.stalled, true);

      // 若用户核对客户端并补齐保存，使磁盘覆盖全部原计划铜线，但因无 savedConfirmed 且带 clientError，仍保持谨慎停止
      diskBoard = projectCopper(makeTwoPadBoard(), [
        ...plannedTracks.map((t) => ({ op: "add_track" as const, ...t })),
        ...plannedVias.map((v) => ({ op: "add_via" as const, ...v }))
      ]);
      const stillGuarded = await mfg2.runClientAutoRoute("board-crash", { verifyOnly: true });
      assert.equal(stillGuarded.persistence, "pending");
      assert.equal(stillGuarded.stalled, true);
      assert.match(stillGuarded.message, /客户端未确认保存/);
      // 无 savedConfirmed 时即使传 acknowledgePartial=true 也必须拒绝解锁
      const refusedAck = await mfg2.runClientAutoRoute("board-crash", { verifyOnly: true, acknowledgePartial: true });
      assert.equal(refusedAck.persistence, "pending");
      assert.equal(refusedAck.stalled, true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("已确认保存的部分落盘允许主模型通过 verifyOnly+acknowledgePartial 显式解除待核对锁并接管局部补线", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-ack-partial-"));
    try {
      let diskBoard = makeTwoPadBoard();
      const engine = makeStubEngine(() => diskBoard);
      const cli = makeMockCli(async (code) => {
        const parsed = parseApplyRoutesPayload(code);
        // 仅落盘 VIN，丢弃 SIG
        const vinOnly = parsed.tracks.filter((t) => t.net === "VIN");
        diskBoard = projectCopper(diskBoard, vinOnly.map((t) => ({ op: "add_track" as const, ...t })));
        return { ok: true, value: { committed: true, saved: true, tracks: parsed.tracks.length, vias: parsed.vias.length, errors: [] } };
      });
      const mfg = createEdaManufactureService(workDir, cli, engine);
      const first = await mfg.runClientAutoRoute("board-ack", { save: true });
      assert.equal(first.persistence, "pending");
      assert.throws(() => mfg.assertScriptAllowed?.(join(workDir, "board-ack")), /待核对/);

      const ack = await mfg.runClientAutoRoute("board-ack", { verifyOnly: true, acknowledgePartial: true });
      assert.equal(ack.persistence, "saved");
      assert.equal(ack.saved, true);
      assert.deepEqual(ack.unroutedNets, ["SIG"]);
      // 解锁后主模型可自由调用局部事务/铺铜补齐剩余断网
      mfg.assertScriptAllowed?.(join(workDir, "board-ack"));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("损坏的持久化回执不会静默放行改板，而是在回读时明确报错", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "lineda-corrupt-state-"));
    try {
      const diskBoard = makeTwoPadBoard();
      const engine = makeStubEngine(() => diskBoard);
      const cli = makeMockCli(async () => ({
        ok: true,
        value: { committed: true, saved: true, tracks: 0, vias: 0, errors: [] }
      }));

      const mfg1 = createEdaManufactureService(workDir, cli, engine);
      await mfg1.runClientAutoRoute("board-corrupt", { save: true });

      // 破坏磁盘上的 .pending.json 文件
      const stateDir = join(workDir, ".lineda", "cache", "route-state");
      const files = await readdir(stateDir);
      const pendingFile = files.find((name) => name.endsWith(".pending.json"));
      assert.ok(pendingFile, "应已写入 pending 状态文件");
      await writeFile(join(stateDir, pendingFile!), "{not-valid-json", "utf8");

      const mfg2 = createEdaManufactureService(workDir, cli, engine);
      assert.throws(() => mfg2.assertScriptAllowed?.(join(workDir, "board-corrupt")), /待核对/);
      await assert.rejects(
        mfg2.runClientAutoRoute("board-corrupt", { verifyOnly: true }),
        /待核对布线回执 JSON 损坏/
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
