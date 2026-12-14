import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { resolveSafeWritePath } from "lincode/workspace";

const OUTPUT_DIR = "output";

export function assertProjectOutputName(projectName: string): void {
  if (!projectName || /[. ]$|[\u0000-\u001f\\/:*?"<>|]/u.test(projectName) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(projectName)) {
    throw new Error(`工程名不能用作输出目录：'${projectName}'`);
  }
}

export async function newProjectOutputDir(workspaceRoot: string, projectName: string): Promise<string> {
  assertProjectOutputName(projectName);
  const root = await resolveSafeWritePath(workspaceRoot, OUTPUT_DIR);
  for (let index = 1; ; index += 1) {
    const name = index === 1 ? projectName : `${projectName}_${index}`;
    const target = join(root, name);
    if (!existsSync(target)) return resolveSafeWritePath(workspaceRoot, target);
  }
}

export function projectOutputDir(workspaceRoot: string, projectDir: string): string {
  return resolve(workspaceRoot, OUTPUT_DIR, basename(resolve(workspaceRoot, projectDir)));
}

export function drawingExportDir(kind: "sch" | "pcb"): string {
  return join(kind, "exports");
}
