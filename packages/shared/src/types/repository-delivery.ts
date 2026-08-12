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

/**
 * Wire type 3 of the repository-delivery contract: the worker's OBSERVATION of what the
 * run produced, emitted on `resultJson.repositoryDeliveryReceipt` after the model exits and
 * before the ephemeral workspace is deleted.
 *
 * The split of responsibility is load-bearing. Phantom OBSERVES (it runs git itself and asks
 * the authenticated remote; it never asks the model what it did, and it holds no opinion about
 * whether the work is good). Paperclip DECIDES — every per-kind success rule lives in
 * `evaluateRepositoryDeliveryReceipt`, and nowhere else.
 */
export type RepositoryDeliveryObservationStatus = "observed" | "unobservable";

/** Structured observation-failure tokens. Never free-form text (so never a leaked secret). */
export type RepositoryDeliveryObservationFailure = "git" | "remote" | "workspace";

/** One commit the worker observed in baseCommit..HEAD. */
export interface RepositoryDeliveryCommitFact {
  sha: string;
  subject?: string;
  /**
   * The identity git recorded on the commit. Carried so delivery can be checked against the
   * author-identity invariant: execution may only claim delivery whose author identity is
   * AUTHORIZED for that agent. Phantom reports it; this side judges it.
   */
  authorName?: string;
  authorEmail?: string;
  committedAt?: string;
  /**
   * Files the commit touched. Always stated (0 is a real answer, not "unreported"), because
   * "a commit exists" and "a commit changed something" are different claims and an empty
   * commit must not be able to pass for delivered work.
   */
  filesChanged?: number;
}

/**
 * A ref the REMOTE ITSELF reported at that commit, via authenticated `ls-remote`. This is the
 * only fact in the receipt that proves the work outlived the workspace — everything else
 * describes a directory that is deleted seconds later.
 */
export interface RepositoryDeliveryPushedRef {
  /** The host-pinned clone URL that was interrogated — not a local remote NAME. */
  remote: string;
  ref: string;
  commit: string;
  /**
   * What the same remote reported at this ref BEFORE the model ran; absent when the ref
   * did not exist. This is what separates a push from a pull: without it, `git pull` on a
   * repo whose branch advanced since dispatch is indistinguishable from shipped work.
   */
  previousCommit?: string;
  /** How the push was confirmed. "ls-remote" today. */
  verifiedBy: string;
}

export interface RepositoryDeliveryRepoObservation {
  name: string;
  url?: string;
  /** The pinned commit that was materialized (wire type 2's resolvedCommit). */
  baseCommit?: string;
  /** rev-parse HEAD after the model finished. */
  headCommit?: string | null;
  newCommits?: RepositoryDeliveryCommitFact[];
  /** Work that was edited but never committed — otherwise invisible once the tree is gone. */
  workingTreeDirty?: boolean;
  uncommittedFiles?: number;
  /** Local refs at HEAD. Provenance only: a local branch is NOT delivery. */
  localBranches?: string[];
  pushedRefs?: RepositoryDeliveryPushedRef[];
  observationStatus: RepositoryDeliveryObservationStatus;
  observationFailureReason?: string | null;
}

export interface RepositoryDeliveryReceipt {
  version?: number;
  repos: RepositoryDeliveryRepoObservation[];
}
