/**
 * LinEDA - P7 受控本地权限策略插件 (policy-local)
 *
 * 1. 只读/计算工具直接放行；
 * 2. 写入工具 (write_file) 必须经过 ApprovalPort 单次审批，并绑定目标路径与参数 SHA-256 摘要；
 * 3. 未在白名单内的未知工具默认拒绝。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  ApprovalPortKey,
  PolicyServiceKey,
  type PolicyDecision
} from "../contracts/services.ts";
import { computeArgsHash } from "../tools/approval-hash.ts";
import { buildFileDiffPreview } from "../tools/diff.ts";
import { buildEditDiffPreview } from "../tools/files-edit.ts";

export { computeArgsHash };

const READ_ONLY_TOOLS = new Set(["calculator", "list_files", "read_file", "glob", "grep", "update_plan"]);

export function createLocalPolicyPlugin(): PluginDefinition {
  return {
    id: "policy-local",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ApprovalPortKey],
    provides: [PolicyServiceKey],

    activate(ctx) {
      const approval = ctx.get(ApprovalPortKey);

      ctx.provide(PolicyServiceKey, {
        async evaluate(
          toolName: string,
          args: Record<string, unknown>,
          signal?: AbortSignal
        ): Promise<PolicyDecision> {
          if (READ_ONLY_TOOLS.has(toolName)) {
            return { decision: "allow" };
          }

          if (toolName === "write_file") {
            const targetPath = typeof args["path"] === "string" ? args["path"] : "(未知路径)";
            const content = typeof args["content"] === "string" ? args["content"] : "";
            const preview = content.length > 80 ? `${content.slice(0, 80)}...` : content;
            const argsHash = computeArgsHash(toolName, args);

            const diffLines =
              typeof args["path"] === "string"
                ? await buildFileDiffPreview(process.cwd(), targetPath, content)
                : undefined;

            const approved = await approval.requestApproval(
              {
                toolName,
                targetScope: targetPath,
                summary: `写入文件 '${targetPath}' (${Buffer.byteLength(content, "utf-8")} 字节)，预览: ${JSON.stringify(preview)}`,
                argsHash,
                diffLines
              },
              signal
            );

            if (!approved || signal?.aborted) {
              return {
                decision: "deny",
                reason: `审批拒绝: 未批准向 '${targetPath}' 写入文件`
              };
            }
            return { decision: "allow" };
          }

          if (toolName === "edit_file") {
            const targetPath = typeof args["path"] === "string" ? args["path"] : "(未知路径)";
            const target = typeof args["target"] === "string" ? args["target"] : "";
            const replacement = typeof args["replacement"] === "string" ? args["replacement"] : "";
            const replaceAll = args["replaceAll"] === true;
            const argsHash = computeArgsHash(toolName, args);
            const diffLines =
              typeof args["path"] === "string"
                ? await buildEditDiffPreview(process.cwd(), targetPath, target, replacement, replaceAll)
                : undefined;

            const approved = await approval.requestApproval(
              {
                toolName,
                targetScope: targetPath,
                summary: `局部编辑文件 '${targetPath}'`,
                argsHash,
                diffLines
              },
              signal
            );

            if (!approved || signal?.aborted) {
              return {
                decision: "deny",
                reason: `审批拒绝: 未批准编辑 '${targetPath}'`
              };
            }
            return { decision: "allow" };
          }

          return {
            decision: "deny",
            reason: `策略拒绝: 默认禁止执行未授权工具 '${toolName}'`
          };
        }
      });
    }
  };
}
