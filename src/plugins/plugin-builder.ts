/**
 * LinEDA - 插件构建辅助插件 (plugin-builder)
 *
 * 为 Build 模式（以及大模型/工具）提供符合 LinEDA 契约的插件脚手架与协议查询工具：
 * 1. inspect_plugin_contracts：查询当前插件 API 版本、ServiceKey 清单、DSH 兼容映射与构建规范（只读）。
 * 2. scaffold_plugin：在工作区安全路径内生成符合 src/sdk.ts 或 DSH 风格的插件模板（需 Build 模式）。
 */

import { access, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertValidNpmPackageName } from "../config/app-config.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  ModeServiceKey,
  PLUGIN_PERMISSION_TIER_RANK,
  PluginManagerKey,
  TaskPlanServiceKey,
  ToolRegistryKey,
  type PluginPermissionTier
} from "../contracts/services.ts";
import { resolveLinEdaSdkPath } from "../core/shared/package-root.ts";
import { validatePluginFile } from "../runtime/plugin-validator.ts";
import { buildFileDiffPreview } from "../tools/diff.ts";
import { resolveSafeWritePath } from "../tools/path-guard.ts";
import {
  CONTRACT_SUMMARY,
  renderDshTemplate,
  renderNativeTemplate,
  renderNpmEntryMjs,
  renderNpmPackageJson,
  toPosixImport
} from "./plugin-builder-templates.ts";

const LINEDA_SDK_ABS = resolveLinEdaSdkPath(import.meta.url);

export interface PluginBuilderConfig {
  rootDir: string;
}

async function resolveSdkImportSpecifier(realRoot: string, targetFile: string): Promise<string> {
  const localSdk = resolve(realRoot, "src/sdk.ts");
  try {
    await access(localSdk);
    return toPosixImport(dirname(targetFile), localSdk);
  } catch {
    return pathToFileURL(LINEDA_SDK_ABS).href;
  }
}

function summarizeDiffCounts(diffLines: readonly string[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diffLines) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removed += 1;
    }
  }
  return { added, removed };
}

export function createPluginBuilderPlugin(): PluginDefinition<PluginBuilderConfig> {
  return {
    id: "plugin-builder",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [ModeServiceKey, PluginManagerKey, TaskPlanServiceKey],

    validateConfig(raw: unknown): PluginBuilderConfig {
      if (typeof raw === "object" && raw !== null && "rootDir" in raw) {
        const rootDir = (raw as { rootDir: unknown }).rootDir;
        if (typeof rootDir === "string" && rootDir.trim() !== "") {
          return { rootDir };
        }
      }
      return { rootDir: process.cwd() };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const modeService = ctx.getOptional(ModeServiceKey);
      const pluginManager = ctx.getOptional(PluginManagerKey);
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);

      ctx.onDispose(
        registry.register({
          name: "inspect_plugin_contracts",
          description:
            "查询 LinEDA 插件契约、PLUGIN_API_VERSION、可用 ServiceKey、DSH 兼容映射与构建规范（只读）。",
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false
          },
          async execute(): Promise<string> {
            return JSON.stringify(CONTRACT_SUMMARY, null, 2);
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "validate_plugin",
          description:
            "对工作区内的插件文件执行路径安全、隔离边界与 TypeScript 类型校验；Plan 模式下仅执行纯静态检查（不加载运行模块代码），Build 模式下追加运行时契约校验。",
          parameters: {
            type: "object",
            properties: {
              targetPath: {
                type: "string",
                description: "相对于工作区的插件文件路径，例如 .lineda/plugins/my-tool.ts"
              },
              pluginId: {
                type: "string",
                description: "可选插件 ID（默认取文件名）"
              },
              config: {
                type: "object",
                description: "可选插件配置对象，用于校验 validateConfig"
              },
              skipTypecheck: {
                type: "boolean",
                description: "是否跳过 tsc 类型检查（默认 false）"
              },
              staticOnly: {
                type: "boolean",
                description: "是否仅执行纯静态检查（Plan 模式下强制为 true）"
              }
            },
            required: ["targetPath"],
            additionalProperties: false
          },
          async execute(args): Promise<string> {
            const rawPath = args["targetPath"];
            if (typeof rawPath !== "string" || rawPath.trim() === "") {
              throw new Error("参数校验失败: targetPath 必须是非空字符串");
            }
            const pluginId =
              typeof args["pluginId"] === "string" && args["pluginId"].trim() !== ""
                ? args["pluginId"].trim()
                : undefined;

            // Plan 模式下强制纯静态检查，防止“只读”校验工具通过动态 import() 执行未受信任代码
            const staticOnly =
              args["staticOnly"] === true || modeService?.getMode() === "plan";

            const result = await validatePluginFile({
              rootDir: config.rootDir,
              targetPath: rawPath.trim(),
              pluginId,
              config: args["config"],
              skipTypecheck: args["skipTypecheck"] === true,
              staticOnly,
              existingPlugins: pluginManager?.listPlugins()
            });
            return JSON.stringify(result, null, 2);
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "mount_plugin",
          description:
            "校验并热挂载（或事务性热重载）工作区插件文件到当前运行中的 LinEDA，无需重启即可生效（需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              targetPath: {
                type: "string",
                description: "相对于工作区的插件文件路径，例如 .lineda/plugins/my-tool.ts"
              },
              pluginId: {
                type: "string",
                description: "可选插件 ID（默认取文件名）"
              },
              config: {
                type: "object",
                description: "可选传给插件 validateConfig / activate 的配置对象"
              },
              skipTypecheck: {
                type: "boolean",
                description: "是否跳过 tsc 类型检查（默认 false）"
              }
            },
            required: ["targetPath"],
            additionalProperties: false
          },
          async execute(args): Promise<string> {
            if (!pluginManager) {
              throw new Error("未装配 plugin-manager 服务，无法在运行时热挂载插件");
            }
            const rawPath = args["targetPath"];
            if (typeof rawPath !== "string" || rawPath.trim() === "") {
              throw new Error("参数校验失败: targetPath 必须是非空字符串");
            }
            const pluginId =
              typeof args["pluginId"] === "string" && args["pluginId"].trim() !== ""
                ? args["pluginId"].trim()
                : undefined;

            const validation = await validatePluginFile({
              rootDir: config.rootDir,
              targetPath: rawPath.trim(),
              pluginId,
              config: args["config"],
              skipTypecheck: args["skipTypecheck"] === true,
              existingPlugins: pluginManager.listPlugins()
            });

            if (!validation.valid) {
              throw new Error(
                `插件校验未通过，已阻止热挂载:\n${validation.errors.join("\n")}`
              );
            }

            const record = await pluginManager.mountExternalPlugin({
              id: validation.pluginId,
              modulePath: validation.relPath,
              config: args["config"],
              reloadIfExists: true
            });

            return JSON.stringify(
              {
                mounted: true,
                id: record.id,
                version: record.version,
                state: record.state,
                provides: record.provides,
                requires: record.requires,
                missingRequires: record.missingRequires,
                tools: record.tools ?? [],
                typecheck: validation.typecheck,
                warnings: validation.warnings,
                message: `插件 '${record.id}' 已校验并热挂载生效（当前状态: ${record.state}）。`
              },
              null,
              2
            );
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "scaffold_plugin",
          description:
            "在工作区安全路径内生成符合 LinEDA 契约的插件脚手架（支持单文件与独立 npm 包 packageFormat='npm'，支持 native 与 dsh 风格，单文件支持 autoMount 热挂载，需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              targetPath: {
                type: "string",
                description:
                  "相对于工作区的输出路径：packageFormat='file' 为文件路径（如 .lineda/plugins/my-tool.ts）；packageFormat='npm' 为包目录路径（如 plugins/my-npm-plugin）"
              },
              pluginId: {
                type: "string",
                description: "插件唯一 ID，例如 my-tool"
              },
              style: {
                type: "string",
                description: "插件格式：native（默认）或 dsh"
              },
              kind: {
                type: "string",
                description: "插件类型：tool（默认）、command 或 service"
              },
              packageFormat: {
                type: "string",
                enum: ["file", "npm"],
                description: "脚手架输出形态：file（单文件，默认）或 npm（含 package.json + index.mjs + README.md 的标准独立插件包）"
              },
              packageName: {
                type: "string",
                description: "packageFormat='npm' 时的包名，默认 lineda-plugin-<pluginId>"
              },
              permissionTier: {
                type: "string",
                enum: ["readonly", "workspace-write", "exec", "network", "full"],
                description: "packageFormat='npm' 时在 lineda.permissionTier 声明的权限等级（默认 readonly）"
              },
              description: {
                type: "string",
                description: "插件或工具的功能描述"
              },
              overwrite: {
                type: "boolean",
                description: "目标文件已存在时是否允许覆盖（默认 false）"
              },
              autoMount: {
                type: "boolean",
                description: "单文件模式下生成并校验通过后是否立即热挂载生效（默认 false）"
              },
              skipTypecheck: {
                type: "boolean",
                description: "autoMount 时是否跳过 tsc 类型检查（默认 false）"
              }
            },
            required: ["targetPath", "pluginId"],
            additionalProperties: false
          },
          async execute(args): Promise<string> {
            const rawPath = args["targetPath"];
            const rawId = args["pluginId"];
            if (typeof rawPath !== "string" || rawPath.trim() === "") {
              throw new Error("参数校验失败: targetPath 必须是非空字符串");
            }
            if (typeof rawId !== "string" || !/^[a-z0-9][a-z0-9-_]*$/i.test(rawId.trim())) {
              throw new Error("参数校验失败: pluginId 必须由字母、数字、连字符或下划线组成");
            }

            const pluginId = rawId.trim();
            const style = args["style"] === "dsh" ? "dsh" : "native";
            const kind =
              args["kind"] === "command" || args["kind"] === "service" ? args["kind"] : "tool";
            const packageFormat = args["packageFormat"] === "npm" ? "npm" : "file";
            const description =
              typeof args["description"] === "string" && args["description"].trim() !== ""
                ? args["description"].trim()
                : `自定义插件 ${pluginId}`;
            const overwrite = args["overwrite"] === true;
            const autoMount = args["autoMount"] === true;
            const skipTypecheck = args["skipTypecheck"] === true;

            const realRoot = await realpath(config.rootDir);

            if (packageFormat === "npm") {
              if (autoMount) {
                throw new Error(
                  "独立 npm 包脚手架 (packageFormat='npm') 依赖包发布或 node_modules 解析，请先运行 npm run plugin:check 校验，暂不支持 autoMount"
                );
              }
              const rawPkgName = args["packageName"];
              const defaultPkgName = `lineda-plugin-${pluginId.toLowerCase().replace(/[^a-z0-9._-]/g, "-")}`;
              const packageName =
                typeof rawPkgName === "string" && rawPkgName.trim() !== ""
                  ? rawPkgName.trim()
                  : defaultPkgName;
              assertValidNpmPackageName(packageName);

              const rawTier = args["permissionTier"];
              let permissionTier: PluginPermissionTier = "readonly";
              if (rawTier !== undefined) {
                if (typeof rawTier !== "string" || !Object.hasOwn(PLUGIN_PERMISSION_TIER_RANK, rawTier)) {
                  throw new Error(
                    `参数校验失败: permissionTier 非法 ('${String(rawTier)}')`
                  );
                }
                permissionTier = rawTier as PluginPermissionTier;
              }

              const targetDir = await resolveSafeWritePath(config.rootDir, rawPath);
              const relDir = relative(realRoot, targetDir).replace(/\\/g, "/");
              const pkgFiles: Array<{ absPath: string; relPath: string; content: string }> = [
                {
                  absPath: join(targetDir, "package.json"),
                  relPath: `${relDir}/package.json`,
                  content: renderNpmPackageJson({
                    packageName,
                    pluginId,
                    permissionTier,
                    description,
                    style,
                    kind
                  })
                },
                {
                  absPath: join(targetDir, "index.mjs"),
                  relPath: `${relDir}/index.mjs`,
                  content: renderNpmEntryMjs(pluginId, style, kind, description)
                },
                {
                  absPath: join(targetDir, "README.md"),
                  relPath: `${relDir}/README.md`,
                  content: `# ${packageName}\n\n${description}\n\n## 本地校验\n\n\`\`\`bash\nnpm run plugin:check -- ${relDir}\n\`\`\`\n`
                }
              ];

              const existingFlags: boolean[] = [];
              for (const f of pkgFiles) {
                let exists = false;
                try {
                  await access(f.absPath);
                  exists = true;
                } catch (err: unknown) {
                  if (err instanceof Error && !("code" in err && err.code === "ENOENT")) {
                    throw err;
                  }
                }
                if (exists && !overwrite) {
                  throw new Error(
                    `目标文件 '${f.relPath}' 已存在；如需覆盖请传入 overwrite: true`
                  );
                }
                existingFlags.push(exists);
              }

              await mkdir(targetDir, { recursive: true });
              for (let i = 0; i < pkgFiles.length; i += 1) {
                const f = pkgFiles[i]!;
                const existed = existingFlags[i]!;
                const diffLines = taskPlan
                  ? await buildFileDiffPreview(config.rootDir, f.relPath, f.content)
                  : [];
                await writeFile(f.absPath, f.content, "utf-8");
                if (taskPlan) {
                  if (!existed) {
                    taskPlan.recordCreatedPath?.(f.relPath);
                  }
                  const counts = summarizeDiffCounts(diffLines);
                  taskPlan.recordFileChange({
                    path: f.relPath,
                    kind: existed ? "write" : "create",
                    addedLines: counts.added,
                    removedLines: counts.removed,
                    diffLines
                  });
                }
              }

              return JSON.stringify(
                {
                  created: relDir,
                  packageFormat: "npm",
                  packageName,
                  pluginId,
                  permissionTier,
                  style,
                  kind,
                  mounted: false,
                  files: pkgFiles.map((f) => f.relPath),
                  verifyCommand: `npm run plugin:check -- ${relDir}`,
                  configSnippet: { id: pluginId, packageName, permissionTier }
                },
                null,
                2
              );
            }

            const targetFile = await resolveSafeWritePath(config.rootDir, rawPath);
            const relPath = relative(realRoot, targetFile).replace(/\\/g, "/");

            let existed = false;
            try {
              await access(targetFile);
              existed = true;
            } catch (err: unknown) {
              if (err instanceof Error && !("code" in err && err.code === "ENOENT")) {
                throw err;
              }
            }

            if (existed && !overwrite) {
              throw new Error(`目标文件 '${rawPath}' 已存在；如需覆盖请传入 overwrite: true`);
            }

            const sdkImportPath = await resolveSdkImportSpecifier(realRoot, targetFile);
            const source =
              style === "dsh"
                ? renderDshTemplate(pluginId, kind, sdkImportPath, description)
                : renderNativeTemplate(pluginId, kind, sdkImportPath, description);

            const diffLines = taskPlan
              ? await buildFileDiffPreview(config.rootDir, rawPath, source)
              : [];

            await mkdir(dirname(targetFile), { recursive: true });
            await writeFile(targetFile, source, "utf-8");

            if (taskPlan) {
              if (!existed) {
                taskPlan.recordCreatedPath?.(relPath);
              }
              const counts = summarizeDiffCounts(diffLines);
              taskPlan.recordFileChange({
                path: relPath,
                kind: existed ? "write" : "create",
                addedLines: counts.added,
                removedLines: counts.removed,
                diffLines
              });
            }

            if (autoMount) {
              if (!pluginManager) {
                throw new Error(
                  `已生成 '${rawPath}'，但当前未装配 plugin-manager 服务，无法 autoMount`
                );
              }
              const validation = await validatePluginFile({
                rootDir: config.rootDir,
                targetPath: relPath,
                pluginId,
                skipTypecheck,
                existingPlugins: pluginManager.listPlugins()
              });
              if (!validation.valid) {
                throw new Error(
                  `已生成 '${rawPath}'，但契约校验未通过:\n${validation.errors.join("\n")}`
                );
              }
              const record = await pluginManager.mountExternalPlugin({
                id: validation.pluginId,
                modulePath: validation.relPath,
                reloadIfExists: true
              });

              return JSON.stringify(
                {
                  created: relPath,
                  pluginId: record.id,
                  style,
                  kind,
                  mounted: true,
                  state: record.state,
                  tools: record.tools ?? [],
                  typecheck: validation.typecheck,
                  warnings: validation.warnings,
                  message: `已生成并热挂载插件 '${record.id}'（状态: ${record.state}），无需重启即可使用。`
                },
                null,
                2
              );
            }

            return JSON.stringify(
              {
                created: relPath,
                pluginId,
                style,
                kind,
                mounted: false,
                configSnippet: { id: pluginId, modulePath: relPath },
                nextSteps: [
                  `如需定制逻辑，可用 edit_file / write_file 编辑 '${relPath}'`,
                  `调用 validate_plugin 校验类型与契约，再调用 mount_plugin 热挂载立即生效`
                ]
              },
              null,
              2
            );
          }
        })
      );
    }
  };
}
