import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import * as nodeSea from "node:sea";
import { stripVTControlCharacters } from "node:util";
import { CommandRegistryKey, definePlugin, DialogServiceKey, PLUGIN_API_VERSION, type DialogService, type SlashCommandDefinition, type SlashCommandIo } from "lincode/sdk";
import { resolveLinEdaPackageRoot } from "../eda/shared/package-root.ts";
import { installedPrefix, scheduleInstall } from "./installer.ts";
import { prepareFrameworkArchive } from "./framework-source.ts";
import { checkForUpdate, compareVersion, downloadRelease, hasProductUpdateAccess, latestFrameworkVersion } from "./releases.ts";
import { APP_VERSION } from "../version.ts";

interface SeaRuntimeLike {
  isSea?: () => boolean;
  getAsset?: (key: string, encoding?: string) => string | ArrayBuffer;
}

function isSeaRuntime(): boolean {
  try {
    const api = nodeSea as unknown as SeaRuntimeLike;
    return typeof api.isSea === "function" && api.isSea() === true;
  } catch {
    return false;
  }
}

function readLinCodeRuntimeVersion(): string {
  if (isSeaRuntime()) {
    try {
      const api = nodeSea as unknown as SeaRuntimeLike;
      const raw = api.getAsset?.("lincode-package.json", "utf8");
      if (raw !== undefined) {
        const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf-8");
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed === "object" && parsed !== null && "version" in parsed && typeof parsed.version === "string") {
          return parsed.version;
        }
      }
    } catch {
      // 回退常规 require
    }
  }
  const runtime: unknown = createRequire(import.meta.url)("lincode/package.json");
  if (typeof runtime !== "object" || runtime === null || !("version" in runtime) || typeof runtime.version !== "string") {
    throw new Error("无法读取当前 LinCode 版本");
  }
  return runtime.version;
}

const UPDATE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function interactiveTui(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function startProgress(dialog: DialogService | undefined, io: SlashCommandIo, title: string, signal: AbortSignal) {
  let timer: NodeJS.Timeout | undefined;
  let visible = false;
  let phase = "";
  let frame = 0;
  let dismissed = false;
  const ownsModal = () => visible && dialog?.isModalOpen() &&
    (!dialog.getRenderState || dialog.getRenderState()?.title === title);
  const stopAnimation = () => {
    clearInterval(timer);
    timer = undefined;
  };
  const close = () => {
    signal.removeEventListener("abort", close);
    stopAnimation();
    if (ownsModal()) dialog?.closeModal();
    visible = false;
  };
  signal.addEventListener("abort", close, { once: true });
  const lines = () => [`${UPDATE_FRAMES[frame]} ${phase}`];
  return {
    report(message: string) {
      if (signal.aborted) return;
      phase = message;
      if (!dialog || !interactiveTui() || dismissed || (dialog.isModalOpen() && !ownsModal())) {
        io.info(message);
        return;
      }
      if (ownsModal()) {
        dialog.updateModal({ lines: lines() });
        return;
      }
      visible = true;
      dialog.openModal({ title, size: "compact", lines: lines(), footerHint: "Esc 隐藏进度，更新继续",
        onClose() { visible = false; dismissed = true; stopAnimation(); }
      });
      timer = setInterval(() => {
        if (!ownsModal()) { stopAnimation(); return; }
        frame = (frame + 1) % UPDATE_FRAMES.length;
        dialog.updateModal({ lines: lines() });
      }, 100).unref();
    },
    close
  };
}

function errorSummary(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const summary = stripVTControlCharacters(message).split(/[\r\n\u2028\u2029]/u, 1)[0]
    ?.replace(/[\x00-\x1f\x7f-\x9f]/gu, "").trim().slice(0, 180);
  return !summary || /\b(?:command failed|spawn(?:sync)? |execfile )/iu.test(summary) ? "更新操作执行失败" : summary;
}

function showHandoff(io: SlashCommandIo, log: string): void {
  const message = `已交给后台进行离线验收和安装。结果记录在 ${log}`;
  if (interactiveTui()) {
    // 等 TUI 恢复终端后再输出，日志路径留在原来的终端里。
    process.once("beforeExit", () => process.stdout.write(`${message}\n`));
  } else {
    io.info(message);
  }
}

export default definePlugin({
  id: "lineda-updater",
  version: "0.1.0",
  apiVersion: PLUGIN_API_VERSION,
  requires: [CommandRegistryKey],
  optionalRequires: [DialogServiceKey],

  activate(ctx) {
    const commands = ctx.get(CommandRegistryKey);
    const dialog = ctx.getOptional(DialogServiceKey);
    const appRoot = resolveLinEdaPackageRoot(import.meta.url);
    const seaMode = isSeaRuntime();
    const canInstall = !seaMode && Boolean(installedPrefix(appRoot));
    const runtimeVersion = readLinCodeRuntimeVersion();
    let applying = false;
    const frameworkUpdate: SlashCommandDefinition["execute"] = async ({ io }) => {
      if (seaMode) {
        io.info(`当前为单文件桌面版（LinEDA v${APP_VERSION} / LinCode v${runtimeVersion}），框架已随整包一体构建，请执行 /update 检查并获取新版 LinEDA。`);
        return;
      }
      if (applying) {
        io.warn("正在处理更新。");
        return;
      }
      applying = true;
      const progress = startProgress(dialog, io, "更新 LinCode 框架", ctx.signal);
      let archive: string | undefined;
      try {
        progress.report("检查 LinCode 上游正式发布");
        const version = await latestFrameworkVersion();
        if (!version) {
          io.warn("GitHub 未返回可访问的 LinCode 正式发布（HTTP 404）。");
          return;
        }
        if (compareVersion(version, runtimeVersion) <= 0) {
          io.info(`当前 LinCode v${runtimeVersion}，上游正式版 v${version}，无需升级。`);
          return;
        }
        if (ctx.signal.aborted) return;
        const candidate = await prepareFrameworkArchive(version, ctx.signal, (phase) => progress.report(`${phase} v${version}`));
        archive = candidate.archive;
        if (ctx.signal.aborted) return;
        progress.report("准备离线验收和后台安装");
        const log = await scheduleInstall({ kind: "framework", appRoot, installedVersion: APP_VERSION,
          installedFrameworkVersion: runtimeVersion, frameworkVersion: version, ...candidate });
        archive = undefined;
        showHandoff(io, log);
        return "exit";
      } catch (error) {
        if (!ctx.signal.aborted) io.error(`LinCode 框架更新失败：${errorSummary(error)}`);
      } finally {
        progress.close();
        if (archive) await rm(dirname(archive), { recursive: true, force: true }).catch(() => {});
        applying = false;
      }
    };
    ctx.onDispose(commands.register({
      name: "/update rely",
      description: "只更新 LinCode 框架",
      usage: "/update rely",
      execute: frameworkUpdate
    }));
    ctx.onDispose(commands.register({
      name: "/update",
      aliases: ["/updata"],
      description: "只更新 LinEDA 正式整包",
      usage: "/update",
      async execute(command) {
        const { args, io } = command;
        // LinCode 1.4.7 dispatches the first word even when the menu has a multi-word entry.
        if (args.length === 1 && args[0] === "rely") return frameworkUpdate(command);
        if (args.length !== 0) {
          io.warn("用法 /update（更新 LinEDA 整包）或 /update rely（更新 LinCode 框架）");
          return;
        }
        if (!canInstall) {
          if (seaMode) {
            const release = await checkForUpdate(APP_VERSION, { force: true });
            if (!release) {
              io.info(`LinEDA v${APP_VERSION}，当前已是最新正式版。`);
            } else {
              io.info(`发现 LinEDA v${release.version}（内置 LinCode v${release.lincodeVersion}），请前往 GitHub Releases 下载新版安装包：https://github.com/muanlin/LinEDA/releases/tag/v${release.version}`);
            }
            return;
          }
          io.warn("当前运行源码，整包更新仅适用于已安装的稳定版。更新项目内的框架请用 /update rely。");
          return;
        }
        if (applying) {
          io.warn("正在检查或安装 LinEDA 更新。");
          return;
        }
        applying = true;
        const progress = startProgress(dialog, io, "更新 LinEDA 整包", ctx.signal);
        let archive: string | undefined;
        try {
          progress.report("检查 LinEDA 正式发布");
          const release = await checkForUpdate(APP_VERSION, { force: true });
          if (!release) {
            io.info(`LinEDA v${APP_VERSION}，当前没有可安装的新版。`);
            return;
          }
          io.info(`LinEDA v${APP_VERSION} → v${release.version}，内置 LinCode v${release.lincodeVersion}。`);
          if (compareVersion(release.lincodeVersion, runtimeVersion) < 0) {
            io.warn(`整包将把当前 LinCode v${runtimeVersion} 切换为发布包内置的 v${release.lincodeVersion}。`);
          }
          if (ctx.signal.aborted) return;
          progress.report(`下载并校验 LinEDA v${release.version}`);
          archive = await downloadRelease(release);
          if (ctx.signal.aborted) return;
          progress.report("准备离线验收和后台安装");
          const log = await scheduleInstall({ appRoot, installedVersion: APP_VERSION, archive, release });
          archive = undefined;
          showHandoff(io, log);
          return "exit";
        } catch (error) {
          if (!ctx.signal.aborted) io.error(`LinEDA 更新失败：${errorSummary(error)}`);
        } finally {
          progress.close();
          if (archive) await rm(dirname(archive), { recursive: true, force: true }).catch(() => {});
          applying = false;
        }
      }
    }));

    if (!canInstall || !hasProductUpdateAccess() || !dialog || !process.stdin.isTTY || !process.stdout.isTTY || process.env["CI"] ||
        process.argv.some((arg) => ["--no-update-check", "--print", "--web", "--doctor"].includes(arg))) return;
    void checkForUpdate(APP_VERSION).then((release) => {
      if (!release || ctx.signal.aborted || dialog.isModalOpen()) return;
      dialog.openModal({
        title: `LinEDA v${release.version} 可更新`,
        lines: [
          `当前 v${APP_VERSION}。新版内置 LinCode v${release.lincodeVersion}。`,
          "输入 /update 安装整包。"
        ],
        items: [{ id: "later", label: "关闭提示" }],
        onSelect: () => dialog.closeModal()
      });
    }).catch(() => {}); // 网络出错时由手动 /update 显示详情。
  }
});
