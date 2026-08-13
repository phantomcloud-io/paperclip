/**
 * Required verified-outcome terminal success gate (generic).
 *
 * Invariant:
 *   declared required outcome(s) unsatisfied → execution is not successfully delivered
 *
 * Paperclip attaches a {@link VerifiedOutcomeCompletionPolicy} for the work.
 * Specialized evaluators (repository delivery today; email/doc/CRM/deploy later)
 * emit {@link VerifiedOutcomeEvidenceRow} facts. This module never names Git,
 * providers, or action types — it only evaluates policy against evidence.
 *
 * Coding/repository delivery is one specialization that feeds this gate.
 * Do not grow action-specific terminal machinery; add evaluators that
 * produce evidence + attach a policy instead.
 */

import {
  evidenceSatisfiesVerifiedOutcomePolicy,
  type VerifiedOutcomeCompletionPolicy,
  type VerifiedOutcomeEvidenceRow,
} from "@paperclipai/shared";

/** Generic errorCode when required outcomes are unsatisfied and no lane override is supplied. */
export const REQUIRED_VERIFIED_OUTCOME_UNSATISFIED_CODE =
  "required_verified_outcome_unsatisfied";

export type TerminalRunOutcome = "succeeded" | "failed" | "timed_out" | "cancelled";

export type RequiredVerifiedOutcomeBan =
  | { ban: false }
  | {
      ban: true;
      code: string;
      reason: string;
      message: string;
    };

export type DescribeUnsatisfiedRequiredOutcome = (input: {
  policy: VerifiedOutcomeCompletionPolicy;
  evidence: readonly VerifiedOutcomeEvidenceRow[];
}) => {
  code: string;
  reason: string;
  message: string;
};

/**
 * Whether provisional success must be demoted because a required verified-outcome
 * policy is attached and unmet.
 */
export function evaluateRequiredVerifiedOutcomeBan(input: {
  policy?: VerifiedOutcomeCompletionPolicy | null;
  evidence: readonly VerifiedOutcomeEvidenceRow[];
  describeUnsatisfied?: DescribeUnsatisfiedRequiredOutcome;
}): RequiredVerifiedOutcomeBan {
  const policy = input.policy ?? null;
  if (!policy) {
    return { ban: false };
  }
  if (evidenceSatisfiesVerifiedOutcomePolicy(input.evidence, policy)) {
    return { ban: false };
  }
  const specialized = input.describeUnsatisfied?.({
    policy,
    evidence: input.evidence,
  });
  return {
    ban: true,
    code: specialized?.code ?? REQUIRED_VERIFIED_OUTCOME_UNSATISFIED_CODE,
    reason: specialized?.reason ?? "required_outcome_unsatisfied",
    message:
      specialized?.message ??
      "Required verified outcome(s) were not independently verified. " +
        "A vendor exit code of 0 is not successful delivery.",
  };
}

/**
 * Heartbeat terminal seam: when a completion policy is attached, provisional
 * `succeeded` becomes `failed` until evidence satisfies that policy.
 *
 * WHY a named applicator: fixture tests on the pure ban helper can stay green
 * while the call site is deleted. Heartbeat must invoke this function.
 */
export function applyRequiredVerifiedOutcomeSuccessGate(input: {
  outcome: TerminalRunOutcome;
  policy?: VerifiedOutcomeCompletionPolicy | null;
  evidence: readonly VerifiedOutcomeEvidenceRow[];
  describeUnsatisfied?: DescribeUnsatisfiedRequiredOutcome;
}): {
  outcome: TerminalRunOutcome;
  ban: RequiredVerifiedOutcomeBan;
} {
  if (input.outcome !== "succeeded" || !input.policy) {
    return { outcome: input.outcome, ban: { ban: false } };
  }
  const ban = evaluateRequiredVerifiedOutcomeBan({
    policy: input.policy,
    evidence: input.evidence,
    describeUnsatisfied: input.describeUnsatisfied,
  });
  if (ban.ban) {
    return { outcome: "failed", ban };
  }
  return { outcome: input.outcome, ban };
}
