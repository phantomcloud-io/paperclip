/**
 * Verified External Outcome contract (v0).
 *
 * WHY
 * ---
 * VAN-241 coding delivery (`repository_pushed`) is the first *implementation* of a
 * general rule: Paperclip owns task completion policy; Phantom (or another observer)
 * emits independently verified external outcomes; founder accept must not manufacture
 * Done from worker prose.
 *
 * THE CONTRACT IS THE EVIDENCE STRUCTURE + POLICY EVALUATION — not a closed enum.
 * Initial kind names below are a seed catalog. New providers must not require a
 * 70-item central enum; they mint a refType string with provider / resourceId /
 * resultingState / verifiedBy, and Paperclip attaches a completion policy.
 *
 * Repository delivery is ONE specialization. It is not the universal completion
 * abstraction.
 *
 * See: docs/engineering/VERIFIED_EXTERNAL_OUTCOME_CONTRACT.md (phantom docs repo).
 */

/**
 * Seed catalog of known outcome kind strings (commitment evidence `refType`).
 * Open for extension: `VerifiedOutcomeKind` is `string`. Do not treat this array
 * as a product ceiling — add lanes by emitting structured evidence + policy.
 */
export const INITIAL_VERIFIED_OUTCOME_KINDS = [
  // --- Coding / git specialization (VAN-241; implemented) ---
  "repository_pushed",
  "commit_created",
  "pull_request",
  // Produced but not remotely confirmed — recorded, never trusted for Done.
  "commit_observed_unpushed",

  // --- Non-code examples (vocabulary starters; evaluators not shipped) ---
  "resource_created",
  "resource_updated",
  "message_sent",
  "external_action_accepted",
  "remote_state_verified",
  "artifact_created",

  // Legacy / generic alias already allow-listed on the accept path.
  "delivery_verified",
] as const;

/** @deprecated Use INITIAL_VERIFIED_OUTCOME_KINDS — name clarified to avoid "closed enum" reading. */
export const VERIFIED_OUTCOME_KINDS = INITIAL_VERIFIED_OUTCOME_KINDS;

/** Outcome kind = evidence refType. Open string; seed names are not exhaustive. */
export type VerifiedOutcomeKind = string;

/**
 * Seed catalog of verification provenance strings.
 * Open for extension the same way as kinds — new observers name their mechanism.
 */
export const INITIAL_VERIFICATION_PROVENANCE = [
  "ls-remote",
  "provider_api_get",
  "provider_webhook",
  "signed_receipt",
  "platform_observe",
] as const;

/** @deprecated Use INITIAL_VERIFICATION_PROVENANCE */
export const VERIFICATION_PROVENANCE = INITIAL_VERIFICATION_PROVENANCE;

export type VerificationProvenance = string;

/**
 * Kinds that must NEVER authorize Done even at verified_result tier
 * (produced / observed but not externally delivered).
 */
export const NEVER_TRUSTED_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  "commit_observed_unpushed",
]);

/**
 * Seed allow-list of kinds that may authorize Done without full provider/resource
 * structure (legacy coding rows often omit provider). New lanes should prefer
 * structural trust (provider + resourceId + verifiedBy) over growing this set.
 */
export const INITIAL_TRUSTED_COMPLETION_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  "repository_pushed",
  "commit_created",
  "pull_request",
  "resource_created",
  "resource_updated",
  "message_sent",
  "external_action_accepted",
  "remote_state_verified",
  "artifact_created",
  "delivery_verified",
]);

/** @deprecated Use INITIAL_TRUSTED_COMPLETION_OUTCOME_KINDS */
export const TRUSTED_COMPLETION_OUTCOME_KINDS = INITIAL_TRUSTED_COMPLETION_OUTCOME_KINDS;

/** Facts that indicate the coding / repository-observation lane was in play. */
export const CODING_LANE_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  "repository_pushed",
  "commit_created",
  "commit_observed_unpushed",
  "pull_request",
]);

/**
 * Coding completion policy (VAN-241 class): remote-confirmed repository delivery.
 * `commit_created` alone is not enough — the remote must confirm the tip.
 */
export const CODING_REQUIRED_OUTCOME_KINDS: readonly VerifiedOutcomeKind[] = ["repository_pushed"];

export interface VerifiedOutcomeCompletionPolicy {
  /**
   * At least one of these kinds must appear as a trusted verified row.
   * Empty means "any structurally trusted verified_result row".
   */
  requireAnyOf: readonly VerifiedOutcomeKind[];
}

export const CODING_COMPLETION_POLICY: VerifiedOutcomeCompletionPolicy = {
  requireAnyOf: CODING_REQUIRED_OUTCOME_KINDS,
};

/**
 * Dynamic evidence row — the load-bearing contract.
 * New capabilities extend fields / refType strings; they do not require a central enum PR.
 */
export interface VerifiedOutcomeEvidenceRow {
  refType?: string | null;
  tier?: string | null;
  refId?: string | null;
  label?: string | null;
  /** Provider namespace (github, google_drive, gmail, salesforce, …) — open string. */
  provider?: string | null;
  /** External resource id (repo URL, Drive file id, message id, ticket id, …). */
  resourceId?: string | null;
  /** How the platform verified the fact — never model prose. Open string. */
  verifiedBy?: string | null;
  /** Optional machine-readable resulting state after the action (etag, status, hash, …). */
  resultingState?: Record<string, unknown> | string | null;
}

/**
 * A verified_result row is trusted for completion when it is not in NEVER_TRUSTED and either:
 * 1) its kind is in the seed allow-list (legacy / coding), or
 * 2) it carries structural identity: verifiedBy + (provider or resourceId).
 *
 * (2) is how new lanes avoid a growing central enum.
 */
export function isTrustedVerifiedOutcomeRow(row: VerifiedOutcomeEvidenceRow): boolean {
  if (row.tier !== "verified_result") return false;
  if (typeof row.refType !== "string" || row.refType.length === 0) return false;
  if (NEVER_TRUSTED_OUTCOME_KINDS.has(row.refType)) return false;
  if (INITIAL_TRUSTED_COMPLETION_OUTCOME_KINDS.has(row.refType)) return true;
  const hasProvenance = typeof row.verifiedBy === "string" && row.verifiedBy.trim().length > 0;
  const hasExternalId =
    (typeof row.provider === "string" && row.provider.trim().length > 0) ||
    (typeof row.resourceId === "string" && row.resourceId.trim().length > 0);
  return hasProvenance && hasExternalId;
}

/**
 * Resolve which completion policy applies from evidence already on the record.
 *
 * Coding-lane facts → coding policy (require `repository_pushed`).
 * Otherwise → null (any structurally trusted verified row).
 *
 * Paperclip owns this decision — Phantom only emits facts.
 */
export function resolveCompletionPolicyForEvidence(
  evidence: readonly VerifiedOutcomeEvidenceRow[],
): VerifiedOutcomeCompletionPolicy | null {
  const hasCodingLane = evidence.some(
    (row) => typeof row.refType === "string" && CODING_LANE_OUTCOME_KINDS.has(row.refType),
  );
  return hasCodingLane ? CODING_COMPLETION_POLICY : null;
}

/**
 * Whether evidence satisfies a VerifiedOutcome completion policy.
 * Fail closed: no trusted rows → false; policy unmet → false.
 */
export function evidenceSatisfiesVerifiedOutcomePolicy(
  evidence: readonly VerifiedOutcomeEvidenceRow[],
  policy: VerifiedOutcomeCompletionPolicy | null = resolveCompletionPolicyForEvidence(evidence),
): boolean {
  const trusted = evidence.filter((row) => isTrustedVerifiedOutcomeRow(row));
  if (trusted.length === 0) return false;
  if (!policy || policy.requireAnyOf.length === 0) return true;
  return policy.requireAnyOf.some((kind) => trusted.some((row) => row.refType === kind));
}

export function isTrustedCompletionOutcomeKind(refType: string): boolean {
  if (NEVER_TRUSTED_OUTCOME_KINDS.has(refType)) return false;
  return INITIAL_TRUSTED_COMPLETION_OUTCOME_KINDS.has(refType);
}
