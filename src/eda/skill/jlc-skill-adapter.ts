/**
 * LinEDA - 嘉立创官方 `easyeda-eprj3-skill` 适配层 (jlc-skill-adapter)
 *
 * 设计原则：
 * - 上游官方代码、模板、文档与 Recipe 原样保留于 `vendor/easyeda-eprj3-skill/`，不做破坏性改写，便于一键同步跟随上游更新；
 * - 本模块负责全部 LinCode 安全与生命周期适配：
 *   1) 脚本名严格白名单校验，禁止执行任意路径或注入 Shell（`shell: false` 直起 Node 子进程）；
 *   2) 对 `--dir` / `--design` / `--out` / `--report` / `--file` 等路径参数强制执行 `path-guard` 工作区边界校验；
 *   3) 对只读工具（`readOnlyOnly: true`）严格限制仅放行只读脚本/只读子命令；
 *   4) 自动复用 `JlcCliService` 或 `LCEDA_PRO_CLI` 注入 `--cli` 路径；
 *   5) 追踪全部活跃子进程，在 `PluginScope.onDispose()` 或 `AbortSignal` 触发时零泄漏回收。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type {
  EdaJlcSkillInfo,
  EdaJlcSkillRecipeSummary,
  EdaJlcSkillRunRequest,
  EdaJlcSkillRunResult,
  EdaJlcSkillService,
  JlcCliService
} from "../contracts/eda.ts";
import { resolveLinEdaPackageRoot } from "../shared/package-root.ts";
import { resolveSafeExistingPath, resolveSafeWritePath } from "lincode/workspace";

export interface JlcSkillAdapterOptions {
  /** 允许官方脚本读写的工程根目录（默认 `EDA_PROJECTS_DIR` 或当前工作目录） */
  readonly workspaceRoot: string;
  /** 可选覆盖上游 Skill 目录（默认 `<packageRoot>/vendor/easyeda-eprj3-skill`） */
  readonly skillDir?: string | undefined;
  /** 可选 CLI 服务，用于自动探测 `lceda-pro.exe` 并透传 `--cli` */
  readonly getCli?: (() => JlcCliService | undefined) | undefined;
  /** 默认单次脚本超时（毫秒，默认 180_000） */
  readonly defaultTimeoutMs?: number | undefined;
  /** 默认输出截断上限（字节，默认 65_536） */
  readonly defaultMaxOutputBytes?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_OUTPUT_BYTES = 65_536;

/** 官方 `vendor/easyeda-eprj3-skill/scripts/*.js` 白名单 */
export const ALLOWED_JLC_SKILL_SCRIPTS: ReadonlySet<string> = new Set([
  "add-footprint",
  "add-netlabel",
  "add-pcb-shape",
  "add-pcb-text",
  "add-region",
  "add-shape",
  "add-symbol",
  "add-text",
  "add-wire",
  "autofix",
  "build",
  "cleanup",
  "drc",
  "eda",
  "erc",
  "generate-footprint",
  "generate-symbol",
  "init",
  "intake",
  "intent",
  "lint-layout",
  "load-library",
  "make-board",
  "netcheck",
  "netlist",
  "open",
  "pack",
  "pins",
  "recipe",
  "report",
  "set-refdes",
  "validate"
]);

/** 纯只读脚本白名单（可在 Plan 模式放行；report 会写盘且依赖旧版 design.json，改用 eda_delivery_report） */
const PURE_READONLY_SCRIPTS: ReadonlySet<string> = new Set([
  "drc",
  "erc",
  "intent",
  "lint-layout",
  "netcheck",
  "netlist",
  "pins",
  "validate"
]);

/** `eda.js` 中属于只读检查的子命令 */
const READONLY_EDA_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "doctor",
  "netlist",
  "sch-drc",
  "pins",
  "list-libs",
  "search",
  "screenshot"
]);

/** 需要自动注入 `--cli` 的官方脚本 */
const CLI_AWARE_SCRIPTS: ReadonlySet<string> = new Set([
  "build",
  "eda",
  "intake",
  "load-library",
  "open",
  "pins"
]);

/** 必须按「已存在读取路径」校验的参数开关 */
const EXISTING_PATH_FLAGS: ReadonlySet<string> = new Set(["--design", "--file", "--spec"]);

/** 必须按「可写目标路径」校验的参数开关 */
const WRITE_PATH_FLAGS: ReadonlySet<string> = new Set([
  "--dir",
  "--out",
  "--output",
  "--report",
  "--out-dir"
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeScriptName(raw: string): string {
  const trimmed = raw.trim().replace(/\.js$/i, "");
  if (!/^[a-z0-9-]+$/i.test(trimmed)) {
    throw new Error(`非法官方脚本名称 '${raw}'（仅允许字母、数字与连字符）`);
  }
  if (!ALLOWED_JLC_SKILL_SCRIPTS.has(trimmed)) {
    throw new Error(
      `脚本 '${trimmed}' 不在官方 easyeda-eprj3-skill 白名单内；可用脚本: ${[...ALLOWED_JLC_SKILL_SCRIPTS].sort().join(", ")}`
    );
  }
  return trimmed;
}

function assertReadOnlyCall(script: string, args: readonly string[]): void {
  if (script === "report") {
    throw new Error(
      "脚本 'report' 会写入 project-report.md 且依赖旧版 design.json（缺失时会写出全 0 废报告）；请改用 eda_delivery_report 生成权威交付报告与交互式审阅包。"
    );
  }
  if (PURE_READONLY_SCRIPTS.has(script)) {
    return;
  }
  if (script === "build") {
    const isPlanOrGeom = args.includes("--geometry") || args.includes("--plan");
    if (isPlanOrGeom && !args.includes("--force") && !args.includes("--report")) {
      return;
    }
    throw new Error("只读模式下 build.js 仅允许携带 --geometry 或 --plan 预检；生成工程请使用嘉立创EDA CLI");
  }
  if (script === "eda") {
    const sub = args[0]?.trim() ?? "";
    if (READONLY_EDA_SUBCOMMANDS.has(sub)) {
      return;
    }
    throw new Error(
      `只读模式下 eda.js 仅允许只读子命令 (${[...READONLY_EDA_SUBCOMMANDS].join(", ")})`
    );
  }
  if (script === "recipe") {
    const sub = args[0]?.trim() ?? "";
    if (sub === "list" || sub === "show" || sub === "devices") {
      return;
    }
    throw new Error("只读模式下 recipe.js 仅允许 list / show / devices");
  }
  if (script === "intake") {
    const sub = args[0]?.trim() ?? "";
    if (sub === "check" || sub === "list") {
      return;
    }
  }
  throw new Error(
    `脚本 '${script}' 可能修改磁盘或客户端工程，不允许通过只读入口执行`
  );
}

function sanitizeSafeName(raw: string, label: string): string {
  const trimmed = raw.trim().replace(/\.(md|json)$/i, "");
  if (!/^[a-z0-9._-]+$/i.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`非法 ${label} 名称 '${raw}'`);
  }
  return trimmed;
}

function appendBounded(
  current: string,
  chunk: Buffer,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(current, "utf8") >= maxBytes) {
    return { text: current, truncated: true };
  }
  const combined = current + chunk.toString("utf8");
  if (Buffer.byteLength(combined, "utf8") <= maxBytes) {
    return { text: combined, truncated: false };
  }
  const sliced = Buffer.from(combined, "utf8").subarray(0, maxBytes).toString("utf8");
  return { text: sliced, truncated: true };
}

function tryParseJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function sanitizeChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    // 遵循最小暴露原则：不把大模型 API Key 暴露给外部脚本子进程
    if (/(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD)(?:_|$)/i.test(k)) {
      continue;
    }
    env[k] = v;
  }
  return env;
}

/** 创建嘉立创官方 `easyeda-eprj3-skill` 适配服务 */
export function createEdaJlcSkillService(options: JlcSkillAdapterOptions): EdaJlcSkillService {
  const workspaceRoot = resolve(options.workspaceRoot);
  const pkgRoot = resolveLinEdaPackageRoot(import.meta.url);
  const skillDir = resolve(options.skillDir ?? join(pkgRoot, "vendor", "easyeda-eprj3-skill"));
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const defaultMaxOutputBytes = options.defaultMaxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const activeChildren = new Set<ChildProcess>();

  const killChild = (child: ChildProcess): void => {
    if (child.killed || child.exitCode !== null) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // 忽略已退出进程
    }
  };

  const resolveCliPathIfNeeded = async (
    script: string,
    args: readonly string[]
  ): Promise<string | undefined> => {
    if (!CLI_AWARE_SCRIPTS.has(script)) return undefined;
    if (args.some((a) => a === "--cli" || a.startsWith("--cli="))) return undefined;
    const fromEnv = process.env["LCEDA_PRO_CLI"]?.trim();
    if (fromEnv) return fromEnv;
    const cliSvc = options.getCli?.();
    if (!cliSvc) return undefined;
    try {
      const report = await cliSvc.doctor({ bootIfDisconnected: false });
      return report.cliPath;
    } catch {
      return undefined;
    }
  };

  const sanitizeArgsWithPathGuard = async (
    args: readonly string[]
  ): Promise<string[]> => {
    const out: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i]!;
      const eqIdx = token.indexOf("=");
      if (eqIdx > 0 && token.startsWith("--")) {
        const flag = token.slice(0, eqIdx);
        const rawVal = token.slice(eqIdx + 1);
        if (EXISTING_PATH_FLAGS.has(flag)) {
          const safe = await resolveSafeExistingPath(workspaceRoot, rawVal);
          out.push(`${flag}=${safe}`);
          continue;
        }
        if (WRITE_PATH_FLAGS.has(flag)) {
          const safe = await resolveSafeWritePath(workspaceRoot, rawVal);
          out.push(`${flag}=${safe}`);
          continue;
        }
      }
      if (EXISTING_PATH_FLAGS.has(token) && i + 1 < args.length) {
        const safe = await resolveSafeExistingPath(workspaceRoot, args[i + 1]!);
        out.push(token, safe);
        i += 1;
        continue;
      }
      if (WRITE_PATH_FLAGS.has(token) && i + 1 < args.length) {
        const safe = await resolveSafeWritePath(workspaceRoot, args[i + 1]!);
        out.push(token, safe);
        i += 1;
        continue;
      }
      out.push(token);
    }
    return out;
  };

  return {
    async getInfo(): Promise<EdaJlcSkillInfo> {
      let name = "easyeda-eprj3-skill";
      let version = "unknown";
      let upstreamRepo = "https://github.com/easyeda/easyeda-eprj3-skill.git";
      let upstreamCommit: string | undefined;

      try {
        const pkgRaw = JSON.parse(await readFile(join(skillDir, "package.json"), "utf8")) as unknown;
        if (isPlainRecord(pkgRaw)) {
          if (typeof pkgRaw["name"] === "string") name = pkgRaw["name"];
          if (typeof pkgRaw["version"] === "string") version = pkgRaw["version"];
        }
      } catch {
        // 忽略缺失 package.json
      }

      try {
        const upRaw = JSON.parse(await readFile(join(skillDir, "UPSTREAM.json"), "utf8")) as unknown;
        if (isPlainRecord(upRaw)) {
          if (typeof upRaw["upstreamRepo"] === "string") upstreamRepo = upRaw["upstreamRepo"];
          if (typeof upRaw["commit"] === "string") upstreamCommit = upRaw["commit"];
        }
      } catch {
        // 忽略缺失 UPSTREAM.json
      }

      const listNames = async (subDir: string, ext: string): Promise<string[]> => {
        try {
          const entries = await readdir(join(skillDir, subDir), { withFileTypes: true });
          return entries
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(ext))
            .map((e) => e.name.slice(0, -ext.length))
            .sort();
        } catch {
          return [];
        }
      };

      const [scriptsAll, availableRecipes, availableDocs] = await Promise.all([
        listNames("scripts", ".js"),
        listNames("recipe", ".json"),
        listNames("docs", ".md")
      ]);
      const availableScripts = scriptsAll.filter((s) => ALLOWED_JLC_SKILL_SCRIPTS.has(s));

      return {
        name,
        version,
        upstreamRepo,
        ...(upstreamCommit !== undefined ? { upstreamCommit } : {}),
        skillDir,
        availableScripts,
        availableRecipes,
        availableDocs
      };
    },

    async readGuide(docName?: string): Promise<{ readonly title: string; readonly content: string }> {
      if (!docName || docName.trim() === "") {
        const [docs, recipes] = await Promise.all([
          readdir(join(skillDir, "docs"), { withFileTypes: true }),
          readdir(join(skillDir, "recipe"), { withFileTypes: true })
        ]);
        const docNames = docs
          .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
          .map((entry) => entry.name.slice(0, -3))
          .sort();
        const recipeNames = recipes
          .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".json"))
          .map((entry) => entry.name.slice(0, -5))
          .sort();
        return {
          title: "easyeda-eprj3-skill 索引",
          content: [
            "按需读取官方 Skill 内容；本次未展开完整指南或器件几何。",
            `文档章节: ${docNames.join(", ")}`,
            `参考电路 Recipe: ${recipeNames.join(", ")}`,
            "使用 eda_skill_guide(action='doc', name='<章节名>') 读取章节；name='SKILL' 读取完整 SKILL.md。",
            "使用 eda_skill_guide(action='recipe', name='<recipe名>') 读取单个参考电路。"
          ].join("\n")
        };
      }
      if (docName.trim().toUpperCase() === "SKILL") {
        const content = await readFile(join(skillDir, "SKILL.md"), "utf8");
        return { title: "SKILL.md", content };
      }
      const safeDoc = sanitizeSafeName(docName, "文档");
      const content = await readFile(join(skillDir, "docs", `${safeDoc}.md`), "utf8");
      return { title: `docs/${safeDoc}.md`, content };
    },

    async listRecipes(): Promise<readonly EdaJlcSkillRecipeSummary[]> {
      const recipeDir = join(skillDir, "recipe");
      const entries = await readdir(recipeDir, { withFileTypes: true });
      const items: EdaJlcSkillRecipeSummary[] = [];
      for (const ent of entries) {
        if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".json")) continue;
        const name = ent.name.slice(0, -5);
        const filePath = join(recipeDir, ent.name);
        let description: string | undefined;
        try {
          const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
          if (isPlainRecord(raw)) {
            if (typeof raw["description"] === "string") {
              description = raw["description"];
            } else if (typeof raw["title"] === "string") {
              description = raw["title"];
            } else if (typeof raw["name"] === "string") {
              description = raw["name"];
            }
          }
        } catch {
          // 忽略单项解析失败
        }
        items.push({
          name,
          filePath,
          ...(description !== undefined ? { description } : {})
        });
      }
      items.sort((a, b) => a.name.localeCompare(b.name));
      return items;
    },

    async getRecipe(name: string): Promise<Readonly<Record<string, unknown>>> {
      const safeName = sanitizeSafeName(name, "recipe");
      const filePath = join(skillDir, "recipe", `${safeName}.json`);
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
      if (!isPlainRecord(parsed)) {
        throw new Error(`官方 recipe '${safeName}' 不是有效的 JSON 对象`);
      }
      return parsed;
    },

    async runScript(
      request: EdaJlcSkillRunRequest,
      signal?: AbortSignal
    ): Promise<EdaJlcSkillRunResult> {
      const script = normalizeScriptName(request.script);
      const rawArgs = request.args ?? [];
      if (request.readOnlyOnly) {
        assertReadOnlyCall(script, rawArgs);
      }

      const safeArgs = await sanitizeArgsWithPathGuard(rawArgs);
      if (script === "report") {
        // 防御旧版 report.js 在缺少 design.json 时静默写出全 0 器件/0×0板框的损坏报告
        const hasDesignArg = safeArgs.some((a) => a === "--design" || a.startsWith("--design="));
        if (!hasDesignArg) {
          let dirVal: string | undefined;
          for (let i = 0; i < safeArgs.length; i += 1) {
            const tok = safeArgs[i]!;
            if (tok.startsWith("--dir=")) { dirVal = tok.slice(6); break; }
            if (tok === "--dir" && i + 1 < safeArgs.length) { dirVal = safeArgs[i + 1]; break; }
          }
          let hasLocalDesignJson = false;
          if (dirVal) {
            try {
              await readFile(join(dirVal, "design.json"), "utf8");
              hasLocalDesignJson = true;
            } catch {
              hasLocalDesignJson = false;
            }
          }
          if (!hasLocalDesignJson) {
            throw new Error(
              "脚本 'report' 需要有效的 design.json（--design 或工程目录下存在 design.json），否则会生成全 0 损坏报告；请改用 eda_delivery_report。"
            );
          }
        }
      }
      const cliPath = await resolveCliPathIfNeeded(script, safeArgs);
      if (cliPath) {
        safeArgs.push("--cli", cliPath);
      }

      const scriptAbsPath = join(skillDir, "scripts", `${script}.js`);
      // 确认脚本确实位于 skillDir/scripts 目录内
      if (basename(scriptAbsPath) !== `${script}.js`) {
        throw new Error(`脚本路径校验失败: '${script}'`);
      }

      const timeoutMs =
        typeof request.timeoutMs === "number" && request.timeoutMs > 0
          ? Math.floor(request.timeoutMs)
          : defaultTimeoutMs;
      const maxOutputBytes =
        typeof request.maxOutputBytes === "number" && request.maxOutputBytes > 0
          ? Math.floor(request.maxOutputBytes)
          : defaultMaxOutputBytes;

      const startMs = Date.now();
      if (signal?.aborted) {
        return {
          ok: false,
          script,
          exitCode: null,
          durationMs: 0,
          stdout: "",
          stderr: "执行已中止 (aborted)",
          truncated: false
        };
      }

      return new Promise<EdaJlcSkillRunResult>((resolveRun) => {
        let stdout = "";
        let stderr = "";
        let truncated = false;
        let settled = false;

        const child = spawn(process.execPath, [scriptAbsPath, ...safeArgs], {
          shell: false,
          cwd: skillDir,
          env: sanitizeChildEnv(),
          stdio: ["ignore", "pipe", "pipe"]
        });
        activeChildren.add(child);

        const finish = (exitCode: number | null, extraErr?: string): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          activeChildren.delete(child);
          const finalStderr = extraErr ? `${stderr}${stderr ? "\n" : ""}${extraErr}` : stderr;
          const parsedJson = tryParseJson(stdout);
          resolveRun({
            ok: exitCode === 0 && !extraErr,
            script,
            exitCode,
            durationMs: Date.now() - startMs,
            stdout,
            stderr: finalStderr,
            truncated,
            ...(parsedJson !== undefined ? { parsedJson } : {})
          });
        };

        const onAbort = (): void => {
          killChild(child);
          finish(null, "官方脚本执行已被 AbortSignal 中止");
        };

        const timer = setTimeout(() => {
          killChild(child);
          finish(null, `官方脚本 '${script}.js' 执行超时 (${timeoutMs}ms)`);
        }, timeoutMs);
        timer.unref();

        signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout?.on("data", (chunk: Buffer) => {
          const next = appendBounded(stdout, chunk, maxOutputBytes);
          stdout = next.text;
          if (next.truncated) truncated = true;
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          const next = appendBounded(stderr, chunk, maxOutputBytes);
          stderr = next.text;
          if (next.truncated) truncated = true;
        });
        child.on("error", (err) => {
          finish(null, `启动官方脚本失败: ${err.message}`);
        });
        child.on("close", (code) => {
          finish(code);
        });
      });
    },

    dispose(): void {
      for (const child of activeChildren) {
        killChild(child);
      }
      activeChildren.clear();
    }
  };
}
