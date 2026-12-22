import type { ToolRichOutput } from "lincode/sdk";

export type EdaOutcomeStatus = "succeeded" | "failed" | "partial" | "not_found";

export interface EdaOutcome {
  readonly status: EdaOutcomeStatus;
  readonly summary: string;
  readonly nextStep: string;
  readonly code?: string;
}

export function withEdaOutcome<T extends Record<string, unknown>>(
  value: T,
  outcome: EdaOutcome
): T & { readonly outcome: EdaOutcome } {
  return { ...value, outcome };
}

/** 保留模型所见的完整 JSON，同时让宿主在截断正文前识别业务失败和未确认写入。 */
export function edaToolOutput(value: { readonly outcome: EdaOutcome }): ToolRichOutput {
  const { status, summary } = value.outcome;
  return {
    output: JSON.stringify(value),
    outcome: {
      version: 1,
      ...(value.outcome.code === "convergence-stop" || value.outcome.code === "role-blocked" ? { stopToolCalls: true } : {}),
      status: status === "partial" ? "unknown" : status === "succeeded" ? "succeeded" : "failed",
      retryAdvice: status === "partial" ? "verify-first" : status === "succeeded" ? "do-not-replay" : "correct-input",
      message: summary
    }
  };
}
