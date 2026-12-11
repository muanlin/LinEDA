/**
 * LinEDA - 自研布线器零走线几何根因离线诊断
 * 运行：node --conditions=lineda-source scripts/diagnose-route-geometry.ts
 */
import { resolve } from "node:path";
import { startFromAppConfig, resolveBootstrapAppConfig } from "lincode/host";
import { Eprj3EngineServiceKey } from "../src/eda/contracts/eda.ts";
import { autoRoutePcbGeometry } from "../src/eda/design/auto-route.ts";
import { resolveLinEdaPackageRoot } from "../src/eda/shared/package-root.ts";

const APP_ROOT = resolveLinEdaPackageRoot(import.meta.url);

async function main(): Promise<void> {
  process.chdir(APP_ROOT);
  const { appConfig } = await resolveBootstrapAppConfig({
    configPath: resolve(APP_ROOT, "configs/eda-mock-tui.yaml"),
    workspaceDir: APP_ROOT, workspaceStateDir: ".lineda"
  });
  const runtime = await startFromAppConfig(appConfig, {
    rootDir: APP_ROOT, applicationRootDir: APP_ROOT, workspaceStateDir: ".lineda",
    includeCli: false, silentLogger: true, persistPluginState: false
  });
  const eprj3 = runtime.getService(Eprj3EngineServiceKey);
  const geom = await eprj3.queryGeometry(resolve(APP_ROOT, "output/RouteFixTest"));
  const pcb = geom.pcbs[0];
  if (!pcb) { console.log("无 PCB"); return; }
  console.log("板框 bbox:", JSON.stringify(pcb.outline?.bbox));
  console.log("slots:", JSON.stringify(pcb.slots ?? []));
  const routed = autoRoutePcbGeometry(pcb);
  console.log("规划 ok=", routed.ok, "走线数=", routed.tracks.length, "过孔数=", routed.vias.length);
  console.log("未布通:", JSON.stringify(routed.unroutedNets));
  console.log("--- 前 6 条规划走线 ---");
  for (const t of routed.tracks.slice(0, 6)) {
    console.log(`  ${t.net} L${t.layerId} w${t.widthMil} (${t.startX},${t.startY})→(${t.endX},${t.endY})`);
  }
  console.log("--- VBUS 全部规划走线 ---");
  for (const t of routed.tracks.filter((t) => t.net === "VBUS")) {
    console.log(`  L${t.layerId} w${t.widthMil} (${t.startX},${t.startY})→(${t.endX},${t.endY})`);
  }
  console.log("--- VBAT 焊盘 ---");
  for (const comp of pcb.components) {
    for (const pad of comp.pads) {
      if ((pad.netName ?? "") === "VBAT") {
        console.log(`  ${comp.designator}.${pad.number} @(${pad.x},${pad.y}) angle=${comp.angle} bbox=${JSON.stringify(pad.bbox ?? null)}`);
      }
    }
  }
  console.log("--- J2 全部焊盘 ---");
  const j2 = pcb.components.find((c) => c.designator === "J2");
  if (j2) {
    console.log(`  J2 @(${j2.x},${j2.y}) angle=${j2.angle}`);
    for (const pad of j2.pads) console.log(`    ${pad.number} net=${pad.netName} @(${pad.x},${pad.y})`);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });