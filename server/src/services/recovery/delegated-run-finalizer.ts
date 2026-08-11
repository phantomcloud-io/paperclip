/**
 * Delegated-run terminal finalizer (founder decision packet item 5 = 5A).
 *
 * S2.5 found the blocking link: a phantom-routed run can reach a terminal state
 * without the agent ever self-reporting, because those executors did not receive
 * the runtime env/skills needed to set a disposition. The existing corrective
 * path (`successful-run-handoff.ts`) enqueues a wake asking THE AGENT to fix it,
 * which is exactly the actor that cannot answer, so the issue sits in
 * `in_progress` forever: silently untouched.
 *
 * 5A substitutes a human handoff for that futile agent wake. Critically it does
 * so AT the enqueue branch of `decideSuccessfulRunHandoff`, after every one of
 * that decision's guards has already passed (active execution path, queued wake,
 * pending interaction/approval, explicit blocker, open recovery issue, pause
 * hold, routine continuation, budget block, agent invokability, productive
 * progress). This module must never be used to bypass those guards: it decides
 * only WHO finalizes, never WHETHER the issue may be touched.
 *
 * Pure decision module: it reads state and returns an intent. All writes stay in
 * the heartbeat caller, which owns transactions and idempotency.
 */

export const DELEGATED_RUN_FINALIZER_REASON = "delegated_run_terminal_finalizer";

/** Issue status used to hand an unreported successful run to a human. */
export const DELEGATED_RUN_REVIEW_STATUS = "in_review" as const;

export type PhantomFailureClass = "transient" | "terminal";

/**
 * Phantom/Nest failures worth retrying: infrastructure and upstream capacity,
 * never authorization or configuration.
 *
 * Note on reach: at the heartbeat terminal seam `errorCode` is
 * `adapterResult.errorCode ?? <denial code> ?? "adapter_failed"`, so these codes
 * are a forward-looking contract for adapters that do set them, and today most
 * decisions fall through to the message matcher below. That is why the message
 * matcher is anchored rather than substring-happy, and why the default is
 * terminal.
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
  // RESPONSIBLE_USER_DENIAL_CODES, lowercased by the classifier. A denial is a
  // policy decision: retrying cannot change it, and must not be rescued by a
  // transient-looking message.
  "responsible_user_unauthorized",
  "responsible_user_unavailable",
]);

/** Node/socket level faults, and HTTP status only when it reads as a status. */
const TRANSIENT_MESSAGE_RES: RegExp[] = [
  /\b(?:etimedout|econnreset|econnrefused|enotfound|eai_again|epipe)\b/i,
  /\bsocket hang up\b/i,
  /\b(?:request |connection )?time[d]? ?out\b/i,
  /\b(?:service|server) (?:temporarily )?unavailable\b/i,
  /\bbad gateway\b/i,
  /\bgateway time ?out\b/i,
  /\b(?:rate[- ]limit(?:ed|ing)?|too many requests)\b/i,
  // Only count a status code when it is presented as one.
  /\b(?:http|status|status code|code)\s*[:=]?\s*(?:429|500|502|503|504)\b/i,
];

/**
 * Authorization, entitlement, and policy denials. Checked BEFORE the transient
 * matcher so a denial that merely mentions a timeout cannot buy a retry.
 */
const TERMINAL_MESSAGE_RES: RegExp[] = [
  /\b(?:unauthorized|forbidden|invalid credentials|authentication failed|permission denied|not entitled|denied by)\b/i,
  /\b(?:http|status|status code|code)\s*[:=]?\s*(?:400|401|403|404|422)\b/i,
  /\bresponsible user\b/i,
];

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
  if (TERMINAL_MESSAGE_RES.some((re) => re.test(message))) return "terminal";
  if (TRANSIENT_MESSAGE_RES.some((re) => re.test(message))) return "transient";
  return "terminal";
}

/** Terminal status when knowledge upkeep finishes without founder review. */
export const DELEGATED_RUN_AUTO_COMPLETE_STATUS = "done" as const;

/**
 * True for plugin-operation / wiki-maintainer upkeep the founder should not
 * be asked to review (index refresh, lint, knowledge capture by Wiki Maintainer).
 * Shared with push/work.ready skip sites that only have title/agent name.
 */
export function isKnowledgeUpkeepDelegatedWork(input: {
  originKind?: string | null;
  billingCode?: string | null;
  agentName?: string | null;
  issueTitle?: string | null;
}): boolean {
  const origin = input.originKind?.trim() ?? "";
  if (/^plugin:[^:]+:operation(?::|$)/.test(origin)) return true;
  const billing = input.billingCode?.trim() ?? "";
  if (/plugin-llm-wiki|llm[- ]?wiki/i.test(billing)) return true;
  const agent = input.agentName?.trim() ?? "";
  if (/wiki\s*maintainer/i.test(agent)) return true;
  const title = input.issueTitle?.trim() ?? "";
  return /index-refresh|nightly-wiki-lint|cursor-window-processing|refresh\s+llm\s+wiki|llm\s+wiki\s+index|wiki\s+index\s+refresh/i.test(
    title,
  );
}

/**
 * Who finalizes a successful delegated run.
 *
 * PRECONDITION, enforced by the call site: every `decideSuccessfulRunHandoff`
 * guard has already passed and the system was about to enqueue a corrective
 * AGENT wake. This decision only redirects that action to a human — or, for
 * knowledge upkeep, auto-completes without a phone interrupt.
 */
export type DelegatedSuccessFinalizationDecision =
  | {
      kind: "handoff_to_human";
      issueStatus: typeof DELEGATED_RUN_REVIEW_STATUS;
      /**
       * Real reviewer path. `in_review` with an agent assignee and no user owner
       * is `in_review_without_action_path` in issue-graph-liveness, so the caller
       * moves ownership to this human and clears the agent assignee (the
       * single-assignee invariant forbids holding both).
       */
      ownerUserId: string;
      reason: string;
    }
  | {
      kind: "auto_complete";
      issueStatus: typeof DELEGATED_RUN_AUTO_COMPLETE_STATUS;
      reason: string;
    }
  | { kind: "skip"; reason: string };

export function decideDelegatedSuccessFinalization(input: {
  /** True when the run executed through a Phantom-routed adapter. */
  isPhantomRouted: boolean;
  /**
   * Human who owns the review. `in_review` with an agent assignee and no user
   * owner is exactly `in_review_without_action_path` in issue-graph-liveness,
   * so without a human this must not transition at all.
   */
  humanReviewOwnerUserId: string | null;
  /**
   * Knowledge / plugin-operation upkeep — mark done with a comment, never mint
   * the "Worker run finished — review outcome" card or a phone push.
   */
  isKnowledgeUpkeep?: boolean;
}): DelegatedSuccessFinalizationDecision {
  if (!input.isPhantomRouted) {
    // A local agent can self-report; the corrective agent wake still applies.
    return { kind: "skip", reason: "run is not phantom routed" };
  }
  if (input.isKnowledgeUpkeep) {
    return {
      kind: "auto_complete",
      issueStatus: DELEGATED_RUN_AUTO_COMPLETE_STATUS,
      reason: "knowledge upkeep does not require founder review",
    };
  }
  const ownerUserId = input.humanReviewOwnerUserId?.trim() ?? "";
  if (!ownerUserId) {
    // Fail closed: never manufacture a review state with no reviewer.
    return { kind: "skip", reason: "no human review owner available" };
  }
  return {
    kind: "handoff_to_human",
    issueStatus: DELEGATED_RUN_REVIEW_STATUS,
    ownerUserId,
    reason: "terminal success with no agent self-report and no way for the agent to report",
  };
}

export type DelegatedFailureReportDecision =
  | { kind: "comment"; reason: string }
  | { kind: "skip"; reason: string };

/**
 * Terminal failure/cancel reporting. Before 5A only successful runs produced a
 * run-summary comment, so a terminal phantom failure left no trace on the issue.
 * This never changes issue status: existing recovery paths own that.
 */
export function decideDelegatedFailureReport(input: {
  isPhantomRouted: boolean;
  outcome: "failed" | "cancelled" | "timed_out";
  /** True when a bounded retry was actually queued for this run. */
  transientRetryQueued: boolean;
  /** True when a run-summary comment already exists for this run. */
  runSummaryCommentExists: boolean;
  /** True when run policy suppressed issue comments for this run. */
  issueCommentsSuppressed: boolean;
}): DelegatedFailureReportDecision {
  if (!input.isPhantomRouted) return { kind: "skip", reason: "run is not phantom routed" };
  if (input.issueCommentsSuppressed) {
    return { kind: "skip", reason: "run policy suppressed issue comments" };
  }
  if (input.transientRetryQueued) {
    return { kind: "skip", reason: "queued retry owns the next action" };
  }
  if (input.runSummaryCommentExists) {
    return { kind: "skip", reason: "run summary comment already posted" };
  }
  return { kind: "comment", reason: `terminal ${input.outcome} run reported on the issue` };
}
