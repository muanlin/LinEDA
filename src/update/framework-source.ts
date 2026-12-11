import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { npmCli } from "./installer.ts";
import { compareVersion } from "./releases.ts";

const run = promisify(execFile);

export async function prepareFrameworkArchive(version: string, signal: AbortSignal, onProgress?: (phase: string) => void) {
  compareVersion(version, version);
  const stage = await mkdtemp(join(tmpdir(), "lineda-framework-"));
  const checkout = join(stage, "LinCode");
  const env = { ...process.env };
  for (const key of ["LINEDA_UPDATE_TOKEN", "BAILIAN_API_KEY", "DEEPSEEK_API_KEY"]) delete env[key];
  const options = { cwd: checkout, timeout: 180_000, windowsHide: true, signal, env };
  let step = "准备 LinCode 候选包";
  const progress = (phase: string) => {
    step = phase;
    onProgress?.(phase);
  };
  try {
    const tag = `v${version}`;
    progress("下载 LinCode 正式标签");
    await run("git", ["clone", "--depth", "1", "--branch", tag, "--", "https://github.com/muanlin/LinCode.git", checkout], {
      ...options, cwd: stage, timeout: 120_000
    });
    progress("核对正式标签和版本");
    const head = (await run("git", ["rev-parse", "HEAD"], options)).stdout.trim();
    const tagged = (await run("git", ["rev-parse", "--verify", `refs/tags/${tag}^{commit}`], options)).stdout.trim();
    const pkg: unknown = JSON.parse(await readFile(join(checkout, "package.json"), "utf8"));
    if (head !== tagged || typeof pkg !== "object" || pkg === null || !("name" in pkg) || pkg.name !== "lincode" ||
        !("version" in pkg) || pkg.version !== version) throw new Error("正式标签与 LinCode 包清单不匹配");
    progress("安装 LinCode 构建依赖");
    const npm = await npmCli();
    await run(process.execPath, [npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", join(stage, "npm-cache")], options);
    progress("构建候选框架");
    await run(process.execPath, [npm, "run", "build"], options);
    progress("打包并校验候选框架");
    await run(process.execPath, [npm, "pack", "--ignore-scripts", "--pack-destination", stage], options);
    const archive = join(stage, `lincode-${version}.tgz`);
    return { archive, sha256: createHash("sha256").update(await readFile(archive)).digest("hex") };
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    // execFile 的 message 和 stderr 可能含完整命令及终端控制序列。
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const detail = error instanceof Error && "killed" in error && error.killed === true && !signal.aborted
      ? "（超时）"
      : (typeof code === "number" || (typeof code === "string" && /^[A-Z][A-Z_0-9]*$/u.test(code))) ? `（${code}）` : "";
    throw new Error(`${step}失败${detail}`, { cause: error });
  }
}
