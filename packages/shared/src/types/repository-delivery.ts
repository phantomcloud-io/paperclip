import type { CredentialRef } from "./company-integrations.js";

/**
 * Repository-delivery contract (v1) between Paperclip, the Phantom API, and the
 * remote worker. See docs — this is the cross-repo wire contract that lets a
 * dispatched worker materialize the connected project repositories scoped to a
 * task, at a canonical commit, using the existing credentialRef / Path-B auth.
 *
 * Authorization boundary is the credentialRef / Path-B layer (a worker can only
 * clone what its integration token allows). This descriptor names WHAT to
 * materialize; it never carries secrets.
 */
export const REPOSITORY_DELIVERY_CONTRACT_VERSION = 1 as const;

/** One repository the worker must materialize. */
export interface RepositoryDeliveryItem {
  /** Stable repo name (project_workspaces.name), e.g. "webapp". */
  name: string;
  /** HTTPS clone URL, e.g. https://github.com/PhantomOrganization/webapp */
  url: string;
  /** Branch/tag the task requested (provenance). */
  requestedRef: string;
  /** Canonical commit SHA pinned host-side by Paperclip — authoritative. */
  commit: string;
  /** Which existing git credential authorizes the clone (no secret material). */
  credentialRef: CredentialRef;
  /** Relative directory under the worker workspace root to clone into. */
  workspaceSubdir: string;
}

/**
 * Attached to Phantom run-task metadata (key `repositoryDelivery`) alongside the
 * existing credentialRefs / businessCredentialChannel. Only emitted when a task
 * is repo-bound and its scope resolved to >=1 repo (absence of a required repo
 * is a pre-dispatch block, never an empty spec).
 */
export interface RepositoryDeliverySpec {
  version: typeof REPOSITORY_DELIVERY_CONTRACT_VERSION;
  companyId: string;
  projectId: string;
  issueId: string;
  /** Non-empty; delivered in scope order. */
  repos: RepositoryDeliveryItem[];
}

export type RepositoryMaterializationStatus = "materialized" | "failed";

/** Structured failure classes for a per-repo materialization failure. */
export type RepositoryMaterializationFailureKind =
  | "credentials"
  | "clone"
  | "ref"
  | "disk"
  | "setup";

/** One repository's materialization outcome, produced by the worker. */
export interface RepositoryMaterializationResult {
  name: string;
  url: string;
  requestedRef: string;
  /** Commit the worker actually checked out (verified against spec.commit host-side). */
  resolvedCommit: string | null;
  status: RepositoryMaterializationStatus;
  /** Non-null when status === "failed". */
  failureKind?: RepositoryMaterializationFailureKind | null;
  failureReason?: string | null;
  /** Absolute path in the worker where the repo was materialized. */
  path?: string | null;
}

/**
 * Produced by the worker and returned on the execution result
 * (`resultJson.repositoryMaterialization`). Paperclip gates honest terminal
 * status on this receipt — a token request is NOT proof of delivery.
 */
export interface RepositoryMaterializationReceipt {
  version: typeof REPOSITORY_DELIVERY_CONTRACT_VERSION;
  /** True iff every scoped repo materialized at the expected commit. */
  allMaterialized: boolean;
  repos: RepositoryMaterializationResult[];
}

/**
 * Deliberate, multi-repo task repository scope persisted on `issues.repo_scope`.
 *
 * `issues.projectWorkspaceId` is auto-filled from the project default/primary and
 * therefore cannot prove intent (the "webapp task silently gets api" bug). This
 * structure carries provenance: `source: "explicit"` means an author (human or
 * agent) deliberately scoped the task to `workspaceIds`, so a repoScope resolver
 * can deliver exactly those repos instead of falling back to the primary.
 */
export interface IssueRepoScope {
  source: "explicit";
  /** Project-workspace ids the task is deliberately scoped to (order preserved). */
  workspaceIds: string[];
}
