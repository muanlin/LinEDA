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
