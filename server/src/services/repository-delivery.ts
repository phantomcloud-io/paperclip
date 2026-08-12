/**
 * Host-side repository-delivery helpers (pure): descriptor assembly, honest-status
 * receipt evaluation, and the fail-closed repoScope decision that drives dispatch.
 *
 * These are extracted from the heartbeat dispatch closure so the load-bearing logic
 * (commit pinning, receipt gating, scope blocking) is unit-testable without the
 * full run-execution machinery. The heartbeat wires DB/git/adapter concerns around
 * them. Nothing here carries secret material — the spec names WHAT to materialize;
 * authorization stays on the credentialRef / Path-B layer.
 */
import {
  REPOSITORY_DELIVERY_CONTRACT_VERSION,
  parseIssueRepoScope,
  parseRepositoryDeliveryReceipt,
  parseRepositoryMaterializationReceipt,
} from "@paperclipai/shared";
import type {
  CredentialRef,
  RepositoryDeliveryItem,
  RepositoryDeliverySpec,
  RepositoryMaterializationReceipt,
} from "@paperclipai/shared";
import {
  resolveRepoScope,
  type RepoScopeBlockedReason,
  type RepoScopeWorkspace,
} from "./repo-scope.js";

/**
 * errorCode stamped on a run whose worker receipt proves the scoped repositories
 * were not delivered at the pinned commit (missing/failed/mismatched receipt).
 * Also the recovery cause reused when promoting the issue to BLOCKED.
 */
export const REPOSITORY_MATERIALIZATION_FAILED_CODE = "repository_materialization_failed";

/**
 * Read the deliberately-scoped workspace ids from an `issues.repo_scope` value.
 * Only `{ source: "explicit", workspaceIds }` counts as intent; anything else
 * (including a back-filled projectWorkspaceId, which is never stored here)
 * resolves to null so the count policy applies.
 */
export function readExplicitRepoScopeWorkspaceIds(value: unknown): string[] | null {
  const parsed = parseIssueRepoScope(value);
  if (!parsed) return null;
  const ids = parsed.workspaceIds
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  return ids.length > 0 ? ids : null;
}

/**
 * Which existing git credential authorizes the clone. GitHub install/PAT rows
 * emit a `git`-purpose credentialRef; that is the only ref the worker needs to
 * resolve a short-lived token via Path B. Never a secret.
 */
export function pickGitCredentialRef(refs: readonly CredentialRef[]): CredentialRef | null {
  return refs.find((ref) => ref.provider === "github" && ref.purpose === "git") ?? null;
}

export interface ScopedRepoForDelivery {
  /** Stable repo name (project_workspaces.name). Must be a safe relative subdir. */
  name: string;
  /** HTTPS clone URL. */
  repoUrl: string;
  /** Branch/tag the workspace pins, if any. */
  repoRef: string | null;
  /** Workspace default branch, used when repoRef is unset. */
  defaultRef: string | null;
  /** Canonical commit pinned host-side (git rev-parse HEAD of the materialized checkout). */
  commit: string;
}

/**
 * A safe relative directory name the worker can clone into: no path separators,
 * no `..`, no leading dot/dash. Derived from the repo name so a workspace name
 * with odd characters yields a valid `workspaceSubdir` (which the strict schema
 * requires) rather than tripping the fail-closed attach guard on a normal repo.
 */
export function sanitizeWorkspaceSubdir(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/\.\.+/g, ".")
    .replace(/^[.-]+|[.-]+$/g, "");
  return cleaned || "repo";
}

/**
 * Assemble the run-task RepositoryDeliverySpec (v1). `commit` is authoritative
 * (already pinned host-side); `requestedRef` is provenance (repoRef → defaultRef →
 * "HEAD"). Repos are emitted in scope order; `repos` must be non-empty.
 */
export function buildRepositoryDeliverySpec(input: {
  companyId: string;
  projectId: string;
  issueId: string;
  credentialRef: CredentialRef;
  repos: readonly ScopedRepoForDelivery[];
}): RepositoryDeliverySpec {
  const repos: RepositoryDeliveryItem[] = input.repos.map((repo) => ({
    name: repo.name,
    url: repo.repoUrl,
    requestedRef: repo.repoRef ?? repo.defaultRef ?? "HEAD",
    commit: repo.commit,
    credentialRef: input.credentialRef,
    workspaceSubdir: sanitizeWorkspaceSubdir(repo.name),
  }));
  return {
    version: REPOSITORY_DELIVERY_CONTRACT_VERSION,
    companyId: input.companyId,
    projectId: input.projectId,
    issueId: input.issueId,
    repos,
  };
}

/**
 * Fail-closed repoScope decision for a dispatched run. `skip` means the task is
 * repo-less (no connected repos and no explicit scope) and must proceed
 * unchanged; `resolved` names exactly the repos to deliver (order preserved);
 * `blocked` carries the resultJson + message for the pre-dispatch BLOCK.
 */
export type RepositoryScopeRunDecision =
  | { kind: "skip" }
  | { kind: "resolved"; source: "explicit" | "auto_single"; repos: RepoScopeWorkspace[] }
  | {
      kind: "blocked";
      reason: RepoScopeBlockedReason;
      resultJson: Record<string, unknown>;
      message: string;
    };

function isConnectedRepo(ws: RepoScopeWorkspace): boolean {
  return typeof ws.repoUrl === "string" && ws.repoUrl.trim().length > 0;
}

function repositoryScopeBlockMessage(reason: RepoScopeBlockedReason, connectedCount: number): string {
  if (reason === "repository_required") {
    return (
      "This task requires a connected repository but its project has none. " +
      "Connect a repository to the project (or scope the task to one) before dispatching."
    );
  }
  return (
    `This task's project has ${connectedCount} connected repositories but the task does not ` +
    "name which one(s) to deliver. Set an explicit repoScope so the worker receives exactly the " +
    "intended repos instead of silently defaulting to the primary."
  );
}

export function buildRepositoryScopeBlockResultJson(blocked: {
  reason: RepoScopeBlockedReason;
  connectedRepoCount: number;
  connectedRepoNames: string[];
  requestedWorkspaceIds: string[];
}): Record<string, unknown> {
  return {
    repositoryScope: {
      reason: blocked.reason,
      connectedRepoCount: blocked.connectedRepoCount,
      connectedRepoNames: blocked.connectedRepoNames,
      requestedWorkspaceIds: blocked.requestedWorkspaceIds,
    },
  };
}

/**
 * Decide the repoScope for a run. Invokes the fail-closed resolver only when the
 * project has ≥1 connected repo OR an explicit scope is set; otherwise returns
 * `skip` so repo-less tasks are untouched.
 */
export function evaluateRepositoryScopeForRun(input: {
  workspaces: RepoScopeWorkspace[];
  explicitWorkspaceIds: string[] | null;
}): RepositoryScopeRunDecision {
  const connectedCount = input.workspaces.filter(isConnectedRepo).length;
  const hasExplicitScope = (input.explicitWorkspaceIds?.length ?? 0) > 0;
  if (connectedCount === 0 && !hasExplicitScope) {
    return { kind: "skip" };
  }

  const resolution = resolveRepoScope({
    workspaces: input.workspaces,
    explicitWorkspaceIds: input.explicitWorkspaceIds,
  });
  if (resolution.kind === "blocked") {
    return {
      kind: "blocked",
      reason: resolution.reason,
      resultJson: buildRepositoryScopeBlockResultJson(resolution),
      message: repositoryScopeBlockMessage(resolution.reason, resolution.connectedRepoCount),
    };
  }
  return { kind: "resolved", source: resolution.source, repos: resolution.repos };
}

/** Normalize a commit for comparison (case-insensitive hex). */
function normalizeCommit(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * True when a worker-resolved commit matches the pinned spec commit. Accepts an
 * abbreviated SHA on either side (git rev-parse yields full SHAs, but a worker may
 * echo an abbreviation) via unambiguous-prefix match, ≥7 hex chars.
 */
function commitsMatch(resolved: string | null | undefined, expected: string): boolean {
  const a = normalizeCommit(resolved);
  const b = normalizeCommit(expected);
  if (!a || !b) return false;
  if (a === b) return true;
  const min = Math.min(a.length, b.length);
  if (min < 7) return false;
  return a.startsWith(b) || b.startsWith(a);
}

export type RepositoryDeliveryReceiptFailureReason =
  | "receipt_missing"
  | "not_all_materialized"
  | "repo_missing"
  | "repo_failed"
  | "commit_mismatch";

export type RepositoryDeliveryReceiptEvaluation =
  | { status: "ok"; receipt: RepositoryMaterializationReceipt }
  | {
      status: "failed";
      reason: RepositoryDeliveryReceiptFailureReason;
      receipt: RepositoryMaterializationReceipt | null;
      /** Per-repo detail for the honest-status comment / resultJson. */
      repos: Array<{
        name: string;
        expectedCommit: string;
        resolvedCommit: string | null;
        status: string | null;
        problem: RepositoryDeliveryReceiptFailureReason;
      }>;
    };

/**
 * Honest-status gate (post-run). Given the descriptor that was sent and the
 * worker's `resultJson.repositoryMaterialization` receipt, decide whether every
 * scoped repo was actually delivered at the pinned commit. Gates on the RECEIPT —
 * never on "a credential was requested".
 *
 *   - receipt absent while a spec was sent      → failed (receipt_missing)
 *   - a scoped repo absent from the receipt      → failed (repo_missing)
 *   - a scoped repo status != "materialized"     → failed (repo_failed)
 *   - resolvedCommit != spec.commit              → failed (commit_mismatch)
 *   - allMaterialized false (no per-repo cause)  → failed (not_all_materialized)
 */
export function evaluateRepositoryMaterializationReceipt(input: {
  spec: RepositoryDeliverySpec;
  resultJson: Record<string, unknown> | null | undefined;
}): RepositoryDeliveryReceiptEvaluation {
  const receipt = parseRepositoryMaterializationReceipt(input.resultJson?.repositoryMaterialization);
  if (!receipt) {
    return {
      status: "failed",
      reason: "receipt_missing",
      receipt: null,
      repos: input.spec.repos.map((repo) => ({
        name: repo.name,
        expectedCommit: repo.commit,
        resolvedCommit: null,
        status: null,
        problem: "receipt_missing" as const,
      })),
    };
  }

  const byName = new Map(receipt.repos.map((entry) => [entry.name, entry]));
  const repos: Array<{
    name: string;
    expectedCommit: string;
    resolvedCommit: string | null;
    status: string | null;
    problem: RepositoryDeliveryReceiptFailureReason;
  }> = [];
  let firstReason: RepositoryDeliveryReceiptFailureReason | null = null;

  for (const specRepo of input.spec.repos) {
    const got = byName.get(specRepo.name);
    if (!got) {
      firstReason ??= "repo_missing";
      repos.push({
        name: specRepo.name,
        expectedCommit: specRepo.commit,
        resolvedCommit: null,
        status: null,
        problem: "repo_missing",
      });
      continue;
    }
    if (got.status !== "materialized") {
      firstReason ??= "repo_failed";
      repos.push({
        name: specRepo.name,
        expectedCommit: specRepo.commit,
        resolvedCommit: got.resolvedCommit ?? null,
        status: got.status,
        problem: "repo_failed",
      });
      continue;
    }
    if (!commitsMatch(got.resolvedCommit, specRepo.commit)) {
      firstReason ??= "commit_mismatch";
      repos.push({
        name: specRepo.name,
        expectedCommit: specRepo.commit,
        resolvedCommit: got.resolvedCommit ?? null,
        status: got.status,
        problem: "commit_mismatch",
      });
    }
  }

  if (!firstReason && !receipt.allMaterialized) {
    firstReason = "not_all_materialized";
  }

  if (firstReason) {
    return { status: "failed", reason: firstReason, receipt, repos };
  }
  return { status: "ok", receipt };
}

// ---------------------------------------------------------------------------
// Delivery evaluation (repo-delivery contract v1, wire type 3)
//
// THIS IS WHERE PAPERCLIP'S PER-KIND SUCCESS RULES LIVE, AND THE ONLY PLACE THEY MAY.
// Phantom observes and holds no opinion; every judgement about what counts as delivered
// is made here, from facts, and is unit-testable without any execution machinery.
//
// The founder's contract, implemented literally below:
//   - `commit_created` means work was PRODUCED. Necessary, NOT sufficient: the workspace
//     holding that commit is os.RemoveAll'd seconds after the model exits.
//   - `repository_pushed` — the remote independently confirming the commit — means DELIVERED.
//   - Minimum coding delivery = materialized repo + an observed file change + a commit
//     created + the REMOTE confirming that commit.
//   - A pull request is an additional/alternative artifact per task, never a universal
//     requirement: an agent may legitimately push a branch for a lead to review.
// ---------------------------------------------------------------------------

/**
 * Evidence refTypes this evaluator may emit.
 *
 * `repository_pushed` and `commit_created` are in DELIVERY_EVIDENCE_REF_TYPES, the set the
 * accept-path gate treats as PROOF OF DELIVERY (issue-thread-interactions.ts). They are
 * therefore emitted ONLY when the remote confirms the work.
 *
 * `commit_observed_unpushed` is deliberately OUTSIDE that set. A commit that never left
 * the workspace is a real, verified fact worth recording -- but the workspace is
 * os.RemoveAll'd seconds after the model exits, so the work is unrecoverable and must not
 * be able to close a task. Writing it as `commit_created` would do exactly that: the gate
 * matches on refType alone, so a produced-but-unshipped commit would let the founder's
 * "Reviewed" click mark the task done and have Proxy announce "delivery is verified" for
 * code that no longer exists anywhere. That is the acceptance theater founder ruling B
 * exists to prevent.
 */
export type DeliveryEvidenceRefType =
  | "repository_pushed"
  | "commit_created"
  | "commit_observed_unpushed";

export interface DeliveryEvidenceRef {
  refType: DeliveryEvidenceRefType;
  refId: string;
  label: string;
}

export type RepositoryDeliveryFailureReason =
  /** No receipt on the result at all: an old worker, or a run that was not repo-bound. */
  | "receipt_missing"
  /** Every repo failed closed (git broken, remote unreachable, workspace gone). */
  | "unobservable"
  /** The model edited files and never committed them. The edits died with the workspace. */
  | "uncommitted_only"
  /** Nothing was produced: no commit, no edit. */
  | "no_work_observed"
  /** Commits exist but every one of them is empty — a commit is not automatically work. */
  | "no_file_changes"
  /**
   * A commit was authored by an identity not authorized for this execution. Only
   * reachable once the sibling identity lane arms `enforceAuthorIdentity`.
   */
  | "unauthorized_author";

/**
 * Result of judging a delivery receipt.
 *
 *  - `delivered` — the remote confirms a new, non-empty commit. The gate opens.
 *  - `committed_not_pushed` — the commit demonstrably exists, so `commit_created` is emitted
 *    at verified tier, but NO `repository_pushed`. The gate stays closed, because a commit
 *    in a workspace that is about to be deleted is unrecoverable work.
 *  - `not_delivered` — fail closed. Identical discipline to the materialization gate.
 */
export type RepositoryDeliveryEvaluation =
  | {
      status: "delivered";
      refs: DeliveryEvidenceRef[];
      authorIdentity: DeliveryAuthorIdentityAssessment;
    }
  | {
      status: "committed_not_pushed";
      refs: DeliveryEvidenceRef[];
      authorIdentity: DeliveryAuthorIdentityAssessment;
    }
  | {
      status: "not_delivered";
      reason: RepositoryDeliveryFailureReason;
      refs: [];
      authorIdentity: DeliveryAuthorIdentityAssessment;
    };

/**
 * Author-identity invariant hook — INERT BY DESIGN, and deliberately so.
 *
 * The general rule the founder set: *execution may only claim delivery whose author identity
 * is AUTHORIZED for that agent/execution.* This is not "humans bad" — it is an authorization
 * check with no heuristic in it. An identity is unauthorized precisely when it is not in the
 * set of identities authorized for this execution, whoever it belongs to.
 *
 * It ships WARN-ONLY: `enforce` defaults false and `evaluate` never downgrades a delivery on
 * identity grounds today. A sibling lane is provisioning per-agent git identity; until that
 * lands, every worker commit is authored by whatever the model scraped out of `git log`
 * (VAN-241's commit is attributed to a real employee who did not write it), so enforcing now
 * would fail-closed on every single delivery. When identity lands, that lane flips `enforce`.
 */
export type DeliveryAuthorIdentityStatus =
  /** No authorized set supplied — the invariant is not yet armed. */
  | "unenforced"
  /** Every observed author is authorized. */
  | "authorized"
  /** At least one commit was authored by an identity not authorized for this execution. */
  | "unauthorized";

export interface DeliveryAuthorIdentityAssessment {
  status: DeliveryAuthorIdentityStatus;
  /** Distinct author identities observed on the new commits, lowercased, for the audit trail. */
  observedAuthors: string[];
  /** The subset that is not in the authorized set. Empty when unenforced. */
  unauthorizedAuthors: string[];
  /** True when this assessment actually gated the outcome. False today, always. */
  enforced: boolean;
}

export interface RepositoryDeliveryEvaluationInput {
  /**
   * The dispatched spec, when in scope. Optional: the receipt is self-describing (it names
   * its own repos) and Phantom emits it only for repo-bound runs, so the evaluator works
   * without it. Supplying it enables the stricter cross-check that every SCOPED repo appears
   * in the receipt — the same shape the materialization gate uses.
   */
  spec?: RepositoryDeliverySpec | null;
  resultJson: Record<string, unknown> | null | undefined;
  /**
   * Identities authorized to author commits for this execution. Undefined/empty leaves the
   * author-identity invariant unenforced (see DeliveryAuthorIdentityAssessment).
   */
  authorizedAuthors?: readonly string[] | null;
  /** Arm the author-identity invariant. Left false until per-agent git identity ships. */
  enforceAuthorIdentity?: boolean;
}

function shortSha(sha: string): string {
  return sha.trim().slice(0, 8);
}

/**
 * `owner/repo` from an https clone URL, for a stable, human-legible refId. Falls back to the
 * receipt's repo name — a refId must always exist, but it must never be invented from nothing.
 */
function repoRefIdBase(repo: { name: string; url?: string | null }): string {
  const url = repo.url?.trim();
  if (url) {
    try {
      const segments = new URL(url).pathname.split("/").filter(Boolean);
      if (segments.length >= 2) {
        return `${segments[0]}/${segments[1].replace(/\.git$/, "")}`;
      }
    } catch {
      // Not a parseable URL — fall through to the name.
    }
  }
  return repo.name;
}

function buildAuthorIdentityAssessment(
  authors: string[],
  authorizedAuthors: readonly string[] | null | undefined,
  enforce: boolean,
): DeliveryAuthorIdentityAssessment {
  const observedAuthors = [...new Set(authors.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  const authorized = new Set(
    (authorizedAuthors ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean),
  );
  if (authorized.size === 0) {
    return { status: "unenforced", observedAuthors, unauthorizedAuthors: [], enforced: false };
  }
  const unauthorizedAuthors = observedAuthors.filter((a) => !authorized.has(a));
  return {
    status: unauthorizedAuthors.length > 0 ? "unauthorized" : "authorized",
    observedAuthors,
    unauthorizedAuthors,
    // Warn-only today: computed, reported, and deliberately not acted on.
    enforced: enforce && unauthorizedAuthors.length > 0,
  };
}

/**
 * Bound the evidence written for one run. The host appends these in a serial loop, each
 * append rewriting the whole jsonb array, and the founder's briefing renders only the
 * first few labels — so an unbounded list is both a slow self-inflicted write storm and a
 * way to crowd the genuinely distinct facts out of the brief. Phantom caps its side too;
 * this is the host refusing to depend on that.
 */
const MAX_DELIVERY_EVIDENCE_REFS = 50;

function capRefs(refs: DeliveryEvidenceRef[]): DeliveryEvidenceRef[] {
  return refs.length > MAX_DELIVERY_EVIDENCE_REFS
    ? refs.slice(0, MAX_DELIVERY_EVIDENCE_REFS)
    : refs;
}

function notDelivered(
  reason: RepositoryDeliveryFailureReason,
  authorIdentity: DeliveryAuthorIdentityAssessment,
): RepositoryDeliveryEvaluation {
  return { status: "not_delivered", reason, refs: [], authorIdentity };
}

/**
 * Decide whether a run's delivery receipt proves shipped work, and produce the evidence refs
 * to append. Pure, total, and never throws: an unreadable receipt is `not_delivered`, never
 * an exception that could disturb run finalization.
 *
 * Fail-closed at every step. Absence of facts is never read as absence of a problem:
 *   - no receipt                                  -> not_delivered (receipt_missing)
 *   - every repo unobservable                     -> not_delivered (unobservable)
 *   - a scoped repo absent from the receipt       -> not_delivered (unobservable)
 *   - edits but no commit                         -> not_delivered (uncommitted_only)
 *   - commits that changed no files               -> not_delivered (no_file_changes)
 *   - commits, but the remote has none of them    -> committed_not_pushed (gate stays shut)
 *   - the remote confirms a non-empty new commit  -> delivered
 */
export function evaluateRepositoryDeliveryReceipt(
  input: RepositoryDeliveryEvaluationInput,
): RepositoryDeliveryEvaluation {
  const receipt = parseRepositoryDeliveryReceipt(
    input.resultJson?.repositoryDeliveryReceipt ?? input.resultJson?.repository_delivery_receipt,
  );

  const enforce = input.enforceAuthorIdentity === true;
  const emptyIdentity = buildAuthorIdentityAssessment([], input.authorizedAuthors, enforce);
  if (!receipt) {
    return notDelivered("receipt_missing", emptyIdentity);
  }

  // Only entries the worker could actually stand behind may contribute a fact. An
  // "unobservable" entry means we could not look — never that nothing happened.
  const observedRepos = receipt.repos.filter((repo) => repo.observationStatus === "observed");

  // Stricter cross-check when the spec is in scope: a scoped repo missing from the receipt
  // is a hole in the observation, not a repo that shipped nothing.
  if (input.spec) {
    const observedNames = new Set(observedRepos.map((repo) => repo.name));
    const missing = input.spec.repos.filter((repo) => !observedNames.has(repo.name));
    if (missing.length > 0) {
      return notDelivered("unobservable", emptyIdentity);
    }
  }

  if (observedRepos.length === 0) {
    return notDelivered("unobservable", emptyIdentity);
  }

  // ANY unobservable repo poisons the whole receipt, even when a sibling repo shows a
  // clean push. On a multi-repo run "we could not look at repo A" plus "repo B was
  // pushed" is not a delivery -- it is a delivery with a hole in it, and the hole is
  // exactly where a failure would hide. This holds without the spec being in scope, which
  // matters because the production caller does not have it.
  if (receipt.repos.some((repo) => repo.observationStatus !== "observed")) {
    return notDelivered("unobservable", emptyIdentity);
  }

  const authors: string[] = [];
  const commitRefs: DeliveryEvidenceRef[] = [];
  const unconfirmedCommitRefs: DeliveryEvidenceRef[] = [];
  const pushRefs: DeliveryEvidenceRef[] = [];
  let anyCommit = false;
  let anyFileChange = false;
  let anyUncommittedWork = false;

  for (const repo of observedRepos) {
    const refIdBase = repoRefIdBase(repo);
    const newCommits = repo.newCommits ?? [];
    if (repo.workingTreeDirty === true || (repo.uncommittedFiles ?? 0) > 0) {
      anyUncommittedWork = true;
    }

    // Commits that actually changed something. An empty commit is not work, and treating it
    // as work would let a push of `git commit --allow-empty` manufacture a delivery.
    const substantiveShas = new Set<string>();
    for (const commit of newCommits) {
      anyCommit = true;
      if (commit.authorEmail) authors.push(commit.authorEmail);
      else if (commit.authorName) authors.push(commit.authorName);
      // `filesChanged` absent is treated as unproven, not as zero: the receipt is required
      // to state it, so silence must not buy a delivery.
      if ((commit.filesChanged ?? 0) > 0) {
        anyFileChange = true;
        substantiveShas.add(commit.sha.trim().toLowerCase());
      }
    }

    // A pushed ref only counts when the REMOTE's tip is one of THIS run's substantive new
    // commits. A remote branch that merely exists, or one already sitting at the pinned base,
    // proves nothing about this run.
    const remoteConfirmedShas = new Set<string>();
    for (const pushed of repo.pushedRefs ?? []) {
      if (!substantiveShas.has(pushed.commit.trim().toLowerCase())) continue;
      remoteConfirmedShas.add(pushed.commit.trim().toLowerCase());
      pushRefs.push({
        refType: "repository_pushed",
        refId: `${refIdBase}@${pushed.ref}`,
        label: `${shortSha(pushed.commit)} on ${pushed.ref} (confirmed by ${pushed.verifiedBy})`,
        // The sha and verifiedBy are remote-reported constants. The ref NAME is
        // remote-reported but model-CHOSEN (`git push origin HEAD:refs/heads/<anything>`),
        // so it is attacker-influenced text -- narrower than free-form commit prose, and
        // charset-constrained by git, but not nothing. Do not describe it as inert.
      });
    }

    // Per-commit evidence, decided AFTER the push facts are known. Only a commit the
    // remote itself reports at a ref tip earns `commit_created` (a trusted refType). The
    // rest are unverified: the receipt proves they exist locally, and `ls-remote` cannot
    // prove whether they are ancestors of a pushed tip or a sibling branch that never
    // shipped. Emitting them all as `commit_created` meant a run that pushed 1 of 4
    // commits wrote 4 trusted rows and told the founder "Platform fact: commit cccc3333"
    // about work that died with the workspace -- the same defect as the unpushed case, in
    // the branch nobody re-checked.
    for (const commit of newCommits) {
      const sha = commit.sha.trim().toLowerCase();
      // The sha is a platform fact; the SUBJECT is model-authored free text. Evidence
      // labels are rendered into the founder's briefing prompt as "Platform fact"
      // (commitment-briefing.ts), so putting worker prose there would both lend it a
      // trust label it has not earned and open a prompt-injection and exfiltration
      // channel that key-name-based redaction cannot see. Keep the label verifiable.
      if (remoteConfirmedShas.has(sha)) {
        commitRefs.push({
          refType: "commit_created",
          refId: commit.sha,
          label: `commit ${shortSha(commit.sha)}`,
        });
      } else {
        // Deliberately NOT "never reached the remote": it may well be an ancestor of a
        // pushed tip. The honest claim is that we did not confirm it.
        unconfirmedCommitRefs.push({
          refType: "commit_observed_unpushed",
          refId: commit.sha,
          label: `commit ${shortSha(commit.sha)} (not confirmed on the remote)`,
        });
      }
    }
  }

  const authorIdentity = buildAuthorIdentityAssessment(authors, input.authorizedAuthors, enforce);

  if (!anyCommit) {
    // The failure mode that was invisible before this receipt existed: the model edited files
    // and the workspace was deleted with the edits still in it.
    return notDelivered(anyUncommittedWork ? "uncommitted_only" : "no_work_observed", authorIdentity);
  }
  if (!anyFileChange) {
    return notDelivered("no_file_changes", authorIdentity);
  }
  // Armed only by the sibling identity lane. Today enforceAuthorIdentity is false
  // everywhere, so this branch is unreachable in production -- but it is REAL, so flipping
  // the flag actually enforces instead of silently doing nothing.
  if (authorIdentity.enforced) {
    return notDelivered("unauthorized_author", authorIdentity);
  }
  if (pushRefs.length === 0) {
    // Produced, not delivered. The commit is honest and verified — the platform ran git
    // and saw it — but it is recorded under a refType the accept-path gate does NOT
    // trust, so the founder's "Reviewed" click cannot close the task on it. Writing it as
    // `commit_created` would open that gate, because the gate matches on refType alone.
    // See DeliveryEvidenceRefType.
    // The label matters as much as the refType. commitment-briefing.ts buckets evidence by
    // TIER ALONE and renders every verified_result label to the founder as
    // "- Platform fact: <label>". An unchanged label would therefore describe a commit
    // that died with the workspace in exactly the same words as a delivered one -- the
    // same acceptance theater the refType change just closed, in a different window.
    // Nothing moved on the remote at all, so the stronger claim is warranted here.
    return {
      status: "committed_not_pushed",
      refs: capRefs(
        unconfirmedCommitRefs.map((ref) => ({
          ...ref,
          label: `commit ${shortSha(ref.refId)} (local only — never reached the remote)`,
        })),
      ),
      authorIdentity,
    };
  }
  return {
    status: "delivered",
    // ORDER IS LOAD-BEARING: pushRefs first, so a cap can only ever truncate the weaker
    // evidence. Truncating a `repository_pushed` ref would shut the accept gate on a real,
    // remote-confirmed delivery -- the cap must cost detail, never the verdict.
    refs: capRefs([...pushRefs, ...commitRefs, ...unconfirmedCommitRefs]),
    authorIdentity,
  };
}
