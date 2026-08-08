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
