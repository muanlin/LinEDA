/**
 * LinEDA - P25/P26 CLI 启动参数解析与运行模式覆盖装配
 *
 * 支持 `--help` / `-h`、`--version` / `-v`、`--config <path>`、`--web`、
 * `--port <1024-65535>`、`--doctor`、`--no-local-config`、
 * `-p` / `--print [prompt]`、`--json` 与 `--session` / `--resume <id>`。
 */

import type {
  AppConfig,
  PluginEntryConfig,
  UpdateConflictStrategyConfig
} from "./app-config.ts";

const VALID_SESSION_ID = /^[a-zA-Z0-9_-]+$/;
const VALID_CONFLICT_STRATEGIES = new Set<UpdateConflictStrategyConfig>([
  "write-upstream-sidecar",
  "skip",
  "keep-local",
  "use-upstream"
]);
export type CliUpdateMethod = "git" | "npm" | "pnpm" | "yarn" | "bun" | "full" | "subset";
const VALID_UPDATE_METHODS = new Set<CliUpdateMethod>([
  "git",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "full",
  "subset"
]);

export interface BootstrapCliArgs {
  help: boolean;
  version: boolean;
  doctor: boolean;
  checkUpdate: boolean;
  update: boolean;
  updateTarget?: string | undefined;
  updateMethod?: CliUpdateMethod | undefined;
  dryRun: boolean;
  allowMajor: boolean;
  conflictStrategy?: UpdateConflictStrategyConfig | undefined;
  initFrameworkLock: boolean;
  rollbackUpdate: boolean;
  noUpdateCheck: boolean;
  web: boolean;
  port?: number | undefined;
  print: boolean;
  prompt?: string | undefined;
  json: boolean;
  sessionId?: string | undefined;
  continueSession: boolean;
  disableLocalConfig: boolean;
  configPath?: string | undefined;
  images: string[];
  files: string[];
}

export interface CliConfigOverrides {
  web?: boolean | undefined;
  port?: number | undefined;
  headless?: boolean | undefined;
  sessionId?: string | undefined;
}

function readFlagValue(argv: readonly string[], idx: number, flag: string, missingMsg: string): {
  value: string;
  nextIdx: number;
} {
  const arg = argv[idx]!;
  if (arg === flag) {
    const next = argv[idx + 1];
    if (!next || next.trim() === "" || next.startsWith("-")) {
      throw new Error(missingMsg);
    }
    return { value: next.trim(), nextIdx: idx + 1 };
  }
  const inline = arg.slice(flag.length + 1).trim();
  if (!inline) {
    throw new Error(missingMsg);
  }
  return { value: inline, nextIdx: idx };
}

export function parseBootstrapCliArgs(argv: readonly string[]): BootstrapCliArgs {
  let help = false;
  let version = false;
  let doctor = false;
  let checkUpdate = false;
  let update = false;
  let updateTarget: string | undefined;
  let updateMethod: CliUpdateMethod | undefined;
  let dryRun = false;
  let allowMajor = false;
  let conflictStrategy: UpdateConflictStrategyConfig | undefined;
  let initFrameworkLock = false;
  let rollbackUpdate = false;
  let noUpdateCheck = false;
  let web = false;
  let port: number | undefined;
  let print = false;
  let prompt: string | undefined;
  let json = false;
  let sessionId: string | undefined;
  let continueSession = false;
  let disableLocalConfig = false;
  let configPath: string | undefined;
  const images: string[] = [];
  const files: string[] = [];
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--version" || arg === "-v") {
      version = true;
    } else if (arg === "--doctor") {
      doctor = true;
    } else if (arg === "--check-update") {
      checkUpdate = true;
    } else if (arg === "--update") {
      update = true;
    } else if (arg === "--target" || arg.startsWith("--target=")) {
      const { value, nextIdx } = readFlagValue(
        argv,
        i,
        "--target",
        "CLI 参数 --target 缺少目标版本号（例如 1.4.3 或 v1.4.3）"
      );
      i = nextIdx;
      updateTarget = value;
    } else if (arg === "--method" || arg.startsWith("--method=")) {
      const { value, nextIdx } = readFlagValue(
        argv,
        i,
        "--method",
        "CLI 参数 --method 缺少更新方式（git | npm | pnpm | yarn | bun | full | subset）"
      );
      i = nextIdx;
      if (!VALID_UPDATE_METHODS.has(value as CliUpdateMethod)) {
        throw new Error(
          `不支持的更新方式 '${value}'，仅支持 git | npm | pnpm | yarn | bun | full | subset`
        );
      }
      updateMethod = value as CliUpdateMethod;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--allow-major") {
      allowMajor = true;
    } else if (arg === "--conflict" || arg.startsWith("--conflict=")) {
      const { value, nextIdx } = readFlagValue(
        argv,
        i,
        "--conflict",
        "CLI 参数 --conflict 缺少冲突策略（write-upstream-sidecar | skip | keep-local | use-upstream）"
      );
      i = nextIdx;
      if (!VALID_CONFLICT_STRATEGIES.has(value as UpdateConflictStrategyConfig)) {
        throw new Error(
          `不支持的冲突策略 '${value}'，仅支持 write-upstream-sidecar | skip | keep-local | use-upstream`
        );
      }
      conflictStrategy = value as UpdateConflictStrategyConfig;
    } else if (arg === "--init-framework-lock") {
      initFrameworkLock = true;
    } else if (arg === "--rollback-update") {
      rollbackUpdate = true;
    } else if (arg === "--no-update-check") {
      noUpdateCheck = true;
    } else if (arg === "--web") {
      web = true;
    } else if (arg === "-c" || arg === "--continue") {
      continueSession = true;
    } else if (arg === "--no-local-config") {
      disableLocalConfig = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--output-format" || arg.startsWith("--output-format=")) {
      const { value, nextIdx } = readFlagValue(
        argv,
        i,
        "--output-format",
        "CLI 参数 --output-format 缺少格式值（支持 text / json）"
      );
      i = nextIdx;
      if (value === "json") {
        json = true;
      } else if (value === "text") {
        json = false;
      } else {
        throw new Error(`不支持的输出格式 '${value}'，仅支持 text 或 json`);
      }
    } else if (arg === "-p" || arg === "--print" || arg.startsWith("--print=")) {
      print = true;
      if (arg.startsWith("--print=")) {
        const inline = arg.slice("--print=".length).trim();
        if (inline) {
          prompt = inline;
        }
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          prompt = next;
          i += 1;
        }
      }
    } else if (
      arg === "--session" ||
      arg.startsWith("--session=") ||
      arg === "--resume" ||
      arg.startsWith("--resume=")
    ) {
      const flag = arg.startsWith("--resume") ? "--resume" : "--session";
      const { value, nextIdx } = readFlagValue(argv, i, flag, `CLI 参数 ${flag} 缺少会话 ID`);
      i = nextIdx;
      if (!VALID_SESSION_ID.test(value)) {
        throw new Error(`非法会话 ID '${value}'，仅允许字母、数字、下划线或连字符`);
      }
      sessionId = value;
    } else if (arg === "--config" || arg.startsWith("--config=")) {
      const { value, nextIdx } = readFlagValue(
        argv,
        i,
        "--config",
        "CLI 参数 --config 缺少配置文件路径"
      );
      i = nextIdx;
      configPath = value;
    } else if (
      arg === "-i" ||
      arg === "--image" ||
      arg.startsWith("--image=")
    ) {
      const flag = arg === "-i" ? "-i" : "--image";
      const { value, nextIdx } = readFlagValue(argv, i, flag, `CLI 参数 ${flag} 缺少图片路径`);
      i = nextIdx;
      images.push(value);
    } else if (
      arg === "-f" ||
      arg === "--file" ||
      arg.startsWith("--file=")
    ) {
      const flag = arg === "-f" ? "-f" : "--file";
      const { value, nextIdx } = readFlagValue(argv, i, flag, `CLI 参数 ${flag} 缺少文件路径`);
      i = nextIdx;
      files.push(value);
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const { value: rawPort, nextIdx } = readFlagValue(argv, i, "--port", "CLI 参数 --port 缺少端口号");
      i = nextIdx;
      const parsed = Number(rawPort);
      if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
        throw new Error(`非法端口号 '${rawPort}'，要求为 1024–65535 的整数`);
      }
      port = parsed;
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    } else {
      throw new Error(`未知 CLI 选项 '${arg}'，请运行 --help 查看支持的选项`);
    }
  }

  if (prompt === undefined && print && positional.length > 0) {
    prompt = positional.join(" ");
  }

  if (web && print) {
    throw new Error("CLI 参数 --web 与 --print 不能同时使用");
  }
  if (continueSession && sessionId !== undefined) {
    throw new Error("CLI 参数 --continue (-c) 与 --session / --resume 不能同时使用");
  }

  return {
    help,
    version,
    doctor,
    checkUpdate,
    update,
    updateTarget,
    updateMethod,
    dryRun,
    allowMajor,
    conflictStrategy,
    initFrameworkLock,
    rollbackUpdate,
    noUpdateCheck,
    web,
    port,
    print,
    prompt,
    json,
    sessionId,
    continueSession,
    disableLocalConfig,
    configPath,
    images,
    files
  };
}

export function formatCliHelpText(version: string): string {
  return [
    `LinEDA v${version} - 插件化本地 AI EDA Agent`,
    "",
    "用法:",
    "  lineda [选项]",
    "",
    "选项:",
    "  --config <path>      指定应用配置文件（支持 .json / .yaml / .yml）",
    "  -p, --print [prompt] 无头单轮执行：运行一次推理并输出结果后退出（支持 stdin 管道）",
    "  -i, --image <path>   附带工作区图片文件（可重复指定，配合 --print 多模态推理）",
    "  -f, --file <path>    附带工作区文档/代码文件（支持 .pdf/.docx/.xlsx/文本，可重复指定）",
    "  --json               配合 --print 输出结构化 JSON 结果",
    "  --output-format <f>  配合 --print 指定输出格式（text | json）",
    "  -c, --continue       自动恢复工作区最近一次持久化会话",
    "  --session <id>       恢复或绑定指定会话 ID（别名 --resume <id>）",
    "  --web                以 Web UI 浏览器工作台模式启动（停用 CLI/TUI 前台界面）",
    "  --port <port>        配合 --web 指定本地监听端口（1024–65535，默认 3847）",
    "  --doctor             执行离线环境、API Key 与工作区安全配置自检并退出",
    "  --check-update       从 GitHub 检查上游 LinCode 最新版本并退出",
    "  --update             立即更新当前衍生项目的 LinCode 框架子集并退出",
    "  --target <version>   配合 --update 指定目标版本号（例如 1.4.3 或 v1.4.3）",
    "  --method <mode>      配合 --update 显式指定更新方式（git|npm|pnpm|yarn|bun|full|subset）",
    "  --dry-run            配合 --update 仅预览变更计划，不写入本地文件",
    "  --conflict <mode>    配合 --update 指定本地修改冲突策略（write-upstream-sidecar|skip|keep-local|use-upstream）",
    "  --allow-major        配合 --update 允许跨主版本升级",
    "  --init-framework-lock 扫描当前衍生项目包含的 LinCode 子集并生成 .lincode/framework-lock.json",
    "  --rollback-update    回滚最近一次框架更新快照并退出",
    "  --no-update-check    本次启动跳过自动检查与自动更新",
    "  --no-local-config    忽略当前目录 `.lineda/config.*` 局部配置覆盖",
    "  -v, --version        打印当前版本号并退出",
    "  -h, --help           显示此帮助信息并退出"
  ].join("\n");
}

function mergeEntryConfig(
  entry: PluginEntryConfig,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const prevCfg =
    typeof entry.config === "object" && entry.config !== null && !Array.isArray(entry.config)
      ? (entry.config as Record<string, unknown>)
      : {};
  return { ...prevCfg, ...patch };
}

/** 统一应用 CLI 启动模式覆盖（Web / 无头单轮 / 指定会话 ID），保留其余装配 */
export function applyCliConfigOverrides(base: AppConfig, overrides: CliConfigOverrides): AppConfig {
  let hasWebUi = false;
  const plugins: PluginEntryConfig[] = base.plugins.map((entry) => {
    if ((overrides.web || overrides.headless) && (entry.id === "cli-tui" || entry.id === "cli")) {
      return { ...entry, enabled: false };
    }
    if (entry.id === "web-ui") {
      hasWebUi = true;
      if (overrides.headless) {
        return { ...entry, enabled: false };
      }
      if (overrides.web) {
        return {
          ...entry,
          enabled: true,
          config:
            overrides.port !== undefined
              ? mergeEntryConfig(entry, { port: overrides.port })
              : mergeEntryConfig(entry, {})
        };
      }
    }
    if (entry.id === "storage-jsonl" && overrides.sessionId !== undefined) {
      return {
        ...entry,
        config: mergeEntryConfig(entry, { sessionId: overrides.sessionId })
      };
    }
    return { ...entry };
  });

  if (overrides.web && !hasWebUi) {
    plugins.push({
      id: "web-ui",
      enabled: true,
      config: overrides.port !== undefined ? { port: overrides.port } : {}
    });
  }

  return {
    ...base,
    plugins
  };
}

/** 将基础配置中的 CLI/TUI 入口切换为 Web UI 模式，保留全部模型、策略与工具装配 */
export function applyWebModeOverride(base: AppConfig, port?: number): AppConfig {
  return applyCliConfigOverrides(base, { web: true, port });
}
