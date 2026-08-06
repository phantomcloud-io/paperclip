/**
 * Delegated-run terminal finalizer (founder decision packet item 5 = 5A).
 *
 * S2.5 found the blocking link in the delegation loop: a phantom-routed run can
 * reach a terminal state without the agent ever self-reporting, because those
 * executors did not receive the runtime env/skills needed to set a disposition.
 * The existing corrective-handoff path asks the AGENT to fix it, which is
 * exactly the actor that cannot respond, so the issue sits in `in_progress`
 * forever: silently untouched.
 *
 * 5A makes Paperclip finalize instead of the agent:
 * - terminal SUCCESS with no self-report -> post the run summary and hand the
 *   issue to a human via `in_review` (never silently done, never silently
 *   untouched).
 * - FAILURE or CANCEL -> post the run summary comment (previously only success
 *   produced one, so failures were invisible on the issue).
 * - transient phantom failures are classified so the existing bounded-retry
 *   path picks them up instead of burning the run.
 *
 * Pure decision module: it reads state and returns an intent. All writes stay in
 * the heartbeat caller, which owns transactions and idempotency.
 */

export const DELEGATED_RUN_FINALIZER_REASON = "delegated_run_terminal_finalizer";

/** Issue status used to hand an unreported successful run to a human. */
export const DELEGATED_RUN_REVIEW_STATUS = "in_review" as const;

export type PhantomFailureClass = "transient" | "terminal";

/**
 * Phantom/Nest failures that are worth retrying: infrastructure and upstream
 * capacity, never authorization or configuration. Anything unrecognized is
 * treated as terminal (fail closed: a wrong retry burns budget and can
 * duplicate side effects).
 */
const TRANSIENT_PHANTOM_ERROR_CODES = new Set([
  "phantom_submit_timeout",
  "phantom_poll_timeout",
  "phantom_gateway_timeout",
  "phantom_unavailable",
  "phantom_capacity_exhausted",
  "phantom_rate_limited",
  "phantom_network_error",
  "phantom_stream_interrupted",
  "process_lost",
]);

/** Terminal regardless of message shape: retrying cannot change the outcome. */
const TERMINAL_PHANTOM_ERROR_CODES = new Set([
  "phantom_auth_missing",
  "phantom_auth_failed",
  "phantom_runtime_credential_missing",
  "hydration_grant_replayed",
  "workspace_validation_failed",
  "configuration_incomplete",
  "issue_cancelled",
  "issue_terminal_status",
]);

const TRANSIENT_MESSAGE_RE =
  /\b(?:etimedout|econnreset|econnrefused|enotfound|eai_again|socket hang up|timed? out|timeout|temporarily unavailable|service unavailable|bad gateway|gateway timeout|rate limit|too many requests|429|50[0234])\b/i;

const TERMINAL_MESSAGE_RE =
  /\b(?:unauthorized|forbidden|invalid credentials|authentication failed|permission denied|not entitled|quota exceeded permanently|40[13])\b/i;

/**
 * Classify a phantom-routed failure so transient ones can retry.
 * Terminal is the default: unknown failures must not loop.
 */
export function classifyPhantomFailure(input: {
  errorCode?: string | null;
  errorMessage?: string | null;
}): PhantomFailureClass {
  const code = input.errorCode?.trim().toLowerCase() ?? "";
  if (code && TERMINAL_PHANTOM_ERROR_CODES.has(code)) return "terminal";
  if (code && TRANSIENT_PHANTOM_ERROR_CODES.has(code)) return "transient";

  const message = input.errorMessage?.trim() ?? "";
  if (!message) return "terminal";
  // Authorization wins over a transient-looking substring in the same message.
  if (TERMINAL_MESSAGE_RE.test(message)) return "terminal";
  if (TRANSIENT_MESSAGE_RE.test(message)) return "transient";
  return "terminal";
}

export type DelegatedRunOutcome = "succeeded" | "failed" | "cancelled";

export type DelegatedRunFinalizationDecision =
  | {
      /** Post the run summary AND move the issue to human review. */
      kind: "finalize_for_review";
      issueStatus: typeof DELEGATED_RUN_REVIEW_STATUS;
      postRunSummaryComment: true;
      reason: string;
    }
  | {
      /** Post the run summary only; the issue disposition is already owned. */
      kind: "comment_only";
      postRunSummaryComment: true;
      reason: string;
    }
  | { kind: "skip"; reason: string };

type FinalizerIssue = {
  id: string;
  companyId: string;
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  executionState: unknown;
};

type FinalizerRun = {
  id: string;
  companyId: string;
  agentId: string;
};

export function decideDelegatedRunFinalization(input: {
  run: FinalizerRun;
  issue: FinalizerIssue | null;
  outcome: DelegatedRunOutcome;
  /** True when the run executed through a Phantom-routed adapter. */
  isPhantomRouted: boolean;
  /** True when this failure was classified transient and a retry is queued. */
  transientRetryQueued: boolean;
  /** True when a run-summary comment already exists for this run. */
  runSummaryCommentExists: boolean;
}): DelegatedRunFinalizationDecision {
  const { run, issue, outcome } = input;

  if (!input.isPhantomRouted) {
    return { kind: "skip", reason: "run is not phantom routed" };
  }
  if (!issue) return { kind: "skip", reason: "run has no issue" };
  if (issue.companyId !== run.companyId) {
    return { kind: "skip", reason: "company scope mismatch" };
  }
  // A queued retry owns the next action; finalizing now would race it.
  if (input.transientRetryQueued) {
    return { kind: "skip", reason: "transient retry owns the next action" };
  }

  if (outcome === "failed" || outcome === "cancelled") {
    if (input.runSummaryCommentExists) {
      return { kind: "skip", reason: "run summary comment already posted" };
    }
    // The issue disposition on failure/cancel stays with the existing recovery
    // paths; 5A only guarantees the run is not silent on the issue.
    return {
      kind: "comment_only",
      postRunSummaryComment: true,
      reason: `terminal ${outcome} run reported on the issue`,
    };
  }

  // Terminal success from here.
  if (issue.assigneeUserId) {
    return { kind: "skip", reason: "issue is human-owned" };
  }
  if (issue.assigneeAgentId !== run.agentId) {
    return { kind: "skip", reason: "issue is no longer assigned to the source run agent" };
  }
  // Any status other than in_progress IS the agent's self-report.
  if (issue.status !== "in_progress") {
    return { kind: "skip", reason: `issue status ${issue.status} is a valid disposition` };
  }
  // An execution path (review participant, approval) is also a self-report.
  if (issue.executionState) {
    return { kind: "skip", reason: "issue has execution policy state" };
  }

  return {
    kind: "finalize_for_review",
    issueStatus: DELEGATED_RUN_REVIEW_STATUS,
    postRunSummaryComment: true,
    reason: "terminal success with no agent self-report",
  };
}
