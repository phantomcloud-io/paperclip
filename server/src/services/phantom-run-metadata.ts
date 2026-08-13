import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentWakeupRequests,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
} from "@paperclipai/db";
import type {
  CredentialRef,
  HydrationGrant,
  HydrationGrantSpendRecord,
  RepositoryDeliverySpec,
  VerifiedOutcomeCompletionPolicy,
} from "@paperclipai/shared";
import { hydrationGrantSchema, repositoryDeliverySpecSchema } from "@paperclipai/shared";
import { companyIntegrationService } from "./company-integrations.js";
import {
  PAPERCLIP_PHANTOM_CALLER_IDENTITY_CONTEXT_KEY,
  resolvePhantomCallerIdentity,
  resolvePhantomIdentityInitiatingUserId,
  type PhantomCallerIdentityClaims,
} from "./phantom-caller-identity.js";

/** Wake reasons that must not strip an accepted Face ID grant (VAN-58 Gate C). */
const GRANT_RESUME_WAKE_REASONS = new Set([
  "issue_commented",
  "issue_reopened_via_comment",
]);

/** Adapter / Nest signals that the HydrationGrant nonce was already consumed. */
const HYDRATION_GRANT_REPLAYED_CODE = "HYDRATION_GRANT_REPLAYED";
const HYDRATION_GRANT_REPLAYED_ERROR_CODE = "hydration_grant_replayed";
const HYDRATION_GRANT_REPLAYED_MESSAGE_RE =
  /HYDRATION_GRANT_REPLAYED|already spent or nonce reused/i;

/** Failures that mean Nest never admitted (grant still unspent on Redis). */
const PRE_NEST_SUBMIT_ERROR_CODES = new Set([
  "phantom_auth_missing",
  "phantom_auth_failed",
  "phantom_runtime_credential_missing",
]);

/** External Phantom Agent facade adapters (plugin), not legacy built-in phantom_runner. */
export function isPhantomAgentAdapter(adapterType: string): boolean {
  return adapterType.endsWith("_phantom_agent") || adapterType === "phantom_agent_local";
}

/** Adapter context key for observe-mode credentialRefs[] (no secrets). */
export const PAPERCLIP_PHANTOM_CREDENTIAL_REFS_CONTEXT_KEY = "paperclipPhantomCredentialRefs";
/** Adapter context key for Paperclip company tenant id on run-task metadata. */
export const PAPERCLIP_PHANTOM_TENANT_ID_CONTEXT_KEY = "paperclipTenantId";
/**
 * Adapter context key for an issued browser-takeover HydrationGrant on
 * run-task metadata. See docs/design/PAPERCLIP_BROWSER_SESSION_PLANE.md,
 * "Next slice: grant-carrying approvals," P6.
 */
export const PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY = "paperclipPhantomHydrationGrant";
/**
 * Adapter context key for the run-task RepositoryDeliverySpec (no secrets). The
 * Phantom worker reads it to materialize the scoped repositories at the pinned
 * commit. Only attached for Phantom Agent facade adapters, and only after the
 * commit is known (workspace materialized host-side).
 */
export const PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY = "paperclipPhantomRepositoryDelivery";
/**
 * Structured completion policy the task declares for this run.
 *
 * Shape: `{ version: 1, requireAnyOf: string[] }` — Paperclip-owned. Phantom does
 * not interpret it; it only verifies external state and emits evidence. The
 * terminal success gate and Done path evaluate evidence against this policy.
 *
 * Distinct from {@link PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY}:
 * delivery spec = how to materialize repos; this key = what verified outcomes
 * the work requires. Coding today attaches `CODING_COMPLETION_POLICY` here when
 * a delivery spec is present — that is a specialization wiring, not identity.
 */
export const PAPERCLIP_REQUIRED_VERIFIED_OUTCOMES_CONTEXT_KEY =
  "paperclipRequiredVerifiedOutcomes";
/**
 * Adapter context key for the run's agent git identity (`{name, email}`, no
 * secrets). The Phantom worker writes it into the workspace git config as
 * `[user]`, so every vendor runtime commits AS THE AGENT.
 *
 * Deliberately its own key, sibling to — never inside — the credential channel:
 * identity is execution context, authentication is not (founder ruling
 * 2026-08-11). The worker reads it off the dispatch build as `agentGitIdentity`,
 * the same `paperclipPhantom*` → lower-camel mapping the repository-delivery and
 * credentialRefs keys already use.
 */
export const PAPERCLIP_PHANTOM_AGENT_GIT_IDENTITY_CONTEXT_KEY = "paperclipPhantomAgentGitIdentity";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export type ObserveModeRunMetadataAttachment = {
  tenantId: string;
  identity: PhantomCallerIdentityClaims | null;
  credentialRefs: CredentialRef[];
};

/**
 * Resolve observe-mode fields for Phantom run-task metadata:
 * tenantId (company), optional SSO identity claims, and granted credentialRefs.
 * Never includes tokens, PEMs, or other secret material.
 */
export async function resolveObserveModeRunMetadata(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    context: Record<string, unknown>;
    wakeupRequestId?: string | null;
  },
): Promise<ObserveModeRunMetadataAttachment> {
  const wakeCommentId =
    readNonEmptyString(input.context.wakeCommentId) ?? readNonEmptyString(input.context.commentId);

  let wakeCommentAuthorUserId: string | null = null;
  if (wakeCommentId) {
    const comment = await db
      .select({ authorUserId: issueComments.authorUserId })
      .from(issueComments)
      .where(eq(issueComments.id, wakeCommentId))
      .then((rows) => rows[0] ?? null);
    wakeCommentAuthorUserId = readNonEmptyString(comment?.authorUserId);
  }

  let wakeupRequestedByActorType: string | null = null;
  let wakeupRequestedByActorId: string | null = null;
  if (input.wakeupRequestId) {
    const wakeup = await db
      .select({
        requestedByActorType: agentWakeupRequests.requestedByActorType,
        requestedByActorId: agentWakeupRequests.requestedByActorId,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, input.wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    wakeupRequestedByActorType = readNonEmptyString(wakeup?.requestedByActorType);
    wakeupRequestedByActorId = readNonEmptyString(wakeup?.requestedByActorId);
  }

  const initiatingUserId = resolvePhantomIdentityInitiatingUserId({
    wakeCommentAuthorUserId,
    wakeupRequestedByActorType,
    wakeupRequestedByActorId,
  });

  let identity: PhantomCallerIdentityClaims | null = null;
  if (initiatingUserId) {
    identity = await resolvePhantomCallerIdentity(db, initiatingUserId);
  }

  let credentialRefs: CredentialRef[] = [];
  const deploymentMode = process.env.PAPERCLIP_DEPLOYMENT_MODE?.trim();
  // Hosted (authenticated) and local PAT dev both use integration credentialRefs + Path B token issue.
  const attachCredentialRefs =
    deploymentMode === "authenticated" || deploymentMode === "local_trusted";
  if (attachCredentialRefs) {
    try {
      credentialRefs = await companyIntegrationService(db).listCredentialRefsForAgent(
        input.companyId,
        input.agentId,
      );
    } catch {
      credentialRefs = [];
    }
  }

  return {
    tenantId: input.companyId,
    identity,
    credentialRefs,
  };
}

/**
 * Attach observe-mode fields onto adapter execution context (in place).
 * Safe for all adapters; Phantom Agent facade adapters consume these keys.
 */
export async function attachObserveModeRunMetadata(
  db: Db,
  context: Record<string, unknown>,
  input: {
    companyId: string;
    agentId: string;
    wakeupRequestId?: string | null;
  },
): Promise<ObserveModeRunMetadataAttachment> {
  const attachment = await resolveObserveModeRunMetadata(db, {
    companyId: input.companyId,
    agentId: input.agentId,
    context,
    wakeupRequestId: input.wakeupRequestId,
  });

  context[PAPERCLIP_PHANTOM_TENANT_ID_CONTEXT_KEY] = attachment.tenantId;
  context[PAPERCLIP_PHANTOM_CREDENTIAL_REFS_CONTEXT_KEY] = attachment.credentialRefs;

  if (attachment.identity) {
    context[PAPERCLIP_PHANTOM_CALLER_IDENTITY_CONTEXT_KEY] = attachment.identity;
  } else {
    delete context[PAPERCLIP_PHANTOM_CALLER_IDENTITY_CONTEXT_KEY];
  }

  return attachment;
}

/**
 * Attach a HydrationGrant onto outbound run-task context (same bag pattern as
 * observe-mode metadata). Lane E / P6 first slice — wired from heartbeat via
 * `resolveAndAttachHydrationGrantRunMetadata` after Face ID respond-with-grant.
 *
 * Explicit non-claims: ≠ readyForRealSite · ≠ Drive login product complete ·
 * ≠ Nest consume/spend (that stays browser-session-viewer hydrate).
 */
export function attachHydrationGrantRunMetadata(
  context: Record<string, unknown>,
  hydrationGrant: HydrationGrant | null | undefined,
): void {
  if (hydrationGrant) {
    context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY] = hydrationGrant;
  } else {
    delete context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY];
  }
}

/**
 * Attach a host-pinned RepositoryDeliverySpec onto outbound run-task context
 * (same bag pattern as observe-mode / hydration-grant metadata). The commit is
 * pinned host-side during workspace materialization, so this is called AFTER
 * `resolveWorkspaceForRun` — later than the other Phantom metadata attach — with
 * the resolved spec threaded through. Validates the spec and asserts no secret
 * material before attaching; passing null/undefined clears the key.
 *
 * Mirrors `attachHydrationGrantRunMetadata`; only meaningful for
 * `isPhantomAgentAdapter` adapters (caller gates on that).
 */
export function resolveAndAttachRepositoryDeliveryRunMetadata(
  context: Record<string, unknown>,
  spec: RepositoryDeliverySpec | null | undefined,
): RepositoryDeliverySpec | null {
  if (!spec) {
    delete context[PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY];
    return null;
  }
  const parsed = repositoryDeliverySpecSchema.safeParse(spec);
  if (!parsed.success) {
    delete context[PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY];
    return null;
  }
  // A descriptor names WHAT to materialize; it must never carry secret material.
  assertNoSecretMaterialInObserveModePayload(parsed.data);
  context[PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY] = parsed.data;
  return parsed.data;
}

/**
 * Attach the task's structured required-outcome policy onto run context.
 * Passing null clears the key. Never carries secrets.
 */
export function attachRequiredVerifiedOutcomesPolicy(
  context: Record<string, unknown>,
  policy: VerifiedOutcomeCompletionPolicy | null | undefined,
): VerifiedOutcomeCompletionPolicy | null {
  const kinds = (policy?.requireAnyOf ?? [])
    .map((kind) => (typeof kind === "string" ? kind.trim() : ""))
    .filter((kind) => kind.length > 0);
  if (kinds.length === 0) {
    delete context[PAPERCLIP_REQUIRED_VERIFIED_OUTCOMES_CONTEXT_KEY];
    return null;
  }
  const attached: VerifiedOutcomeCompletionPolicy & { version: 1 } = {
    version: 1,
    requireAnyOf: kinds,
  };
  assertNoSecretMaterialInObserveModePayload(attached);
  context[PAPERCLIP_REQUIRED_VERIFIED_OUTCOMES_CONTEXT_KEY] = attached;
  return { requireAnyOf: kinds };
}

/** Read the structured required-outcome policy from a run context bag, if any. */
export function readAttachedRequiredVerifiedOutcomesPolicy(
  context: Record<string, unknown> | null | undefined,
): VerifiedOutcomeCompletionPolicy | null {
  if (!context) return null;
  const raw = context[PAPERCLIP_REQUIRED_VERIFIED_OUTCOMES_CONTEXT_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const requireAnyOf = (raw as { requireAnyOf?: unknown }).requireAnyOf;
  if (!Array.isArray(requireAnyOf)) return null;
  const kinds = requireAnyOf
    .map((kind) => (typeof kind === "string" ? kind.trim() : ""))
    .filter((kind) => kind.length > 0);
  return kinds.length > 0 ? { requireAnyOf: kinds } : null;
}

/**
 * Attach the run's agent git identity onto outbound run-task context (same bag
 * pattern as the hydration-grant and repository-delivery metadata).
 *
 * Attaching is MANDATORY for Phantom Agent facade adapters: the worker fails the
 * run closed when the key is absent, on purpose. That is the fail-loud half of
 * the ruling — a run that cannot say who it is must not run, because the
 * alternative is a runtime reading `git log` and committing as a human.
 *
 * `assertNoSecretMaterialInObserveModePayload` still guards it, even though a
 * name and an address are non-secret by construction: this bag is persisted to
 * `heartbeat_runs.context_snapshot` and the invariant is worth keeping uniform.
 */
export function attachAgentGitIdentityRunMetadata(
  context: Record<string, unknown>,
  identity: { name: string; email: string } | null | undefined,
): void {
  const name = readNonEmptyString(identity?.name);
  const email = readNonEmptyString(identity?.email);
  if (!name || !email) {
    delete context[PAPERCLIP_PHANTOM_AGENT_GIT_IDENTITY_CONTEXT_KEY];
    return;
  }
  const payload = { name, email };
  assertNoSecretMaterialInObserveModePayload(payload);
  context[PAPERCLIP_PHANTOM_AGENT_GIT_IDENTITY_CONTEXT_KEY] = payload;
}

/** Read a previously-attached agent git identity off a run context bag. */
export function readAttachedAgentGitIdentity(
  context: Record<string, unknown> | null | undefined,
): { name: string; email: string } | null {
  if (!context) return null;
  const raw = context[PAPERCLIP_PHANTOM_AGENT_GIT_IDENTITY_CONTEXT_KEY];
  if (!raw || typeof raw !== "object") return null;
  const name = readNonEmptyString((raw as { name?: unknown }).name);
  const email = readNonEmptyString((raw as { email?: unknown }).email);
  return name && email ? { name, email } : null;
}

/** Read a previously-attached RepositoryDeliverySpec off a run context bag. */
export function readAttachedRepositoryDeliverySpec(
  context: Record<string, unknown> | null | undefined,
): RepositoryDeliverySpec | null {
  if (!context) return null;
  const parsed = repositoryDeliverySpecSchema.safeParse(
    context[PAPERCLIP_PHANTOM_REPOSITORY_DELIVERY_CONTEXT_KEY],
  );
  return parsed.success ? parsed.data : null;
}

function parseHydrationGrant(value: unknown): HydrationGrant | null {
  const parsed = hydrationGrantSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function isHydrationGrantTimeValid(grant: HydrationGrant, nowMs = Date.now()): boolean {
  const expiresAtMs = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return false;
  const notBeforeMs = Date.parse(grant.notBefore);
  if (Number.isFinite(notBeforeMs) && notBeforeMs > nowMs) return false;
  return true;
}

/** Nest run-task spend rejects empty caps — never attach pre-#206 / malformed empty grants. */
function isHydrationGrantAttachable(grant: HydrationGrant, nowMs = Date.now()): boolean {
  if (!isHydrationGrantTimeValid(grant, nowMs)) return false;
  return grant.allowedCapabilities.some((cap) => typeof cap === "string" && cap.trim().length > 0);
}

function readHydrationGrantSpend(result: unknown): HydrationGrantSpendRecord | null {
  if (!result || typeof result !== "object") return null;
  const spend = (result as Record<string, unknown>).hydrationGrantSpend;
  if (!spend || typeof spend !== "object") return null;
  const record = spend as Record<string, unknown>;
  const status = record.status;
  const reason = record.reason;
  const at = typeof record.at === "string" ? record.at : "";
  if ((status !== "spent" && status !== "replayed") || (reason !== "nest_admit" && reason !== "nest_replayed")) {
    return null;
  }
  if (!at || !Number.isFinite(Date.parse(at))) return null;
  return {
    status,
    at,
    reason,
    heartbeatRunId: typeof record.heartbeatRunId === "string" ? record.heartbeatRunId : null,
    nestRunId: typeof record.nestRunId === "string" ? record.nestRunId : null,
  };
}

/** True when interaction result already records Nest spend / replay. */
export function isHydrationGrantMarkedSpent(result: unknown): boolean {
  return readHydrationGrantSpend(result) != null;
}

/**
 * WHY: Human comments between Face ID Accept and navigate wake as
 * `issue_commented` without hydrationGrant on the context bag. Nest then
 * admits with null hydrationGrantSpend → navigate → -32004 NO_SPEND.
 * Promote wakeReason so agent prompt + Nest paperclipWakeReason stay on the
 * grant path (`browser_takeover_grant_issued`).
 */
function promoteGrantWakeReason(context: Record<string, unknown>): void {
  const current = readNonEmptyString(context.wakeReason);
  if (!current || GRANT_RESUME_WAKE_REASONS.has(current)) {
    context.wakeReason = "browser_takeover_grant_issued";
  }
}

function commitHydrationGrantOnContext(
  context: Record<string, unknown>,
  grant: HydrationGrant,
): HydrationGrant {
  context.hydrationGrant = grant;
  attachHydrationGrantRunMetadata(context, grant);
  promoteGrantWakeReason(context);
  return grant;
}

function clearHydrationGrantFromContext(context: Record<string, unknown>): null {
  delete context.hydrationGrant;
  attachHydrationGrantRunMetadata(context, null);
  return null;
}

function grantFromAcceptedInteractionResult(result: unknown): HydrationGrant | null {
  if (!result || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  if (record.outcome !== "accepted") return null;
  // Never reattach after Nest spend / REPLAYED.
  if (isHydrationGrantMarkedSpent(record)) return null;
  const grant = parseHydrationGrant(record.hydrationGrant);
  if (!grant || !isHydrationGrantAttachable(grant)) return null;
  return grant;
}

function isBrowserTakeoverPayload(payload: unknown): boolean {
  return (
    Boolean(payload)
    && typeof payload === "object"
    && (payload as Record<string, unknown>).actionType === "browser_takeover"
  );
}

function readGrantIdFromContextValue(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const grantId = (value as Record<string, unknown>).grantId;
  return typeof grantId === "string" && grantId.trim().length > 0 ? grantId.trim() : null;
}

function contextHasGrantId(context: Record<string, unknown> | null | undefined, grantId: string): boolean {
  if (!context) return false;
  if (readGrantIdFromContextValue(context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY]) === grantId) {
    return true;
  }
  return readGrantIdFromContextValue(context.hydrationGrant) === grantId;
}

export function isHydrationGrantReplaySignal(input: {
  errorCode?: string | null;
  errorMessage?: string | null;
  resultJson?: Record<string, unknown> | null;
}): boolean {
  const errorCode = readNonEmptyString(input.errorCode);
  if (errorCode === HYDRATION_GRANT_REPLAYED_ERROR_CODE || errorCode === HYDRATION_GRANT_REPLAYED_CODE) {
    return true;
  }
  const resultJson = input.resultJson ?? {};
  const bodyCode = readNonEmptyString(resultJson.code);
  if (bodyCode === HYDRATION_GRANT_REPLAYED_CODE) return true;
  const message =
    readNonEmptyString(input.errorMessage)
    ?? readNonEmptyString(resultJson.message)
    ?? readNonEmptyString(resultJson.error)
    ?? "";
  return HYDRATION_GRANT_REPLAYED_MESSAGE_RE.test(message);
}

/**
 * Detect Nest spend from a completed adapter invocation.
 * Nest spends on run-task admit (run_id) or reports REPLAYED for already-spent.
 */
export function detectHydrationGrantSpendFromAdapterResult(input: {
  errorCode?: string | null;
  errorMessage?: string | null;
  resultJson?: Record<string, unknown> | null;
}): { reason: "nest_admit" | "nest_replayed"; nestRunId: string | null } | null {
  if (isHydrationGrantReplaySignal(input)) {
    return { reason: "nest_replayed", nestRunId: null };
  }
  if (PRE_NEST_SUBMIT_ERROR_CODES.has(readNonEmptyString(input.errorCode) ?? "")) {
    return null;
  }
  const nestRunId = readNonEmptyString(input.resultJson?.run_id) ?? null;
  if (nestRunId) {
    return { reason: "nest_admit", nestRunId };
  }
  return null;
}

/**
 * Persist local Nest spend mirror onto the accepting browser_takeover result.
 * Idempotent — leaves an existing spend record untouched.
 */
export async function markHydrationGrantSpentOnInteraction(
  db: Db,
  args: {
    interactionId: string;
    reason: "nest_admit" | "nest_replayed";
    heartbeatRunId?: string | null;
    nestRunId?: string | null;
    at?: Date;
  },
): Promise<boolean> {
  const row = await db
    .select({
      id: issueThreadInteractions.id,
      result: issueThreadInteractions.result,
    })
    .from(issueThreadInteractions)
    .where(eq(issueThreadInteractions.id, args.interactionId))
    .then((rows) => rows[0] ?? null);
  if (!row?.result || typeof row.result !== "object") return false;
  const result = row.result as unknown as Record<string, unknown>;
  if (result.outcome !== "accepted") return false;
  if (!parseHydrationGrant(result.hydrationGrant)) return false;
  if (isHydrationGrantMarkedSpent(result)) return false;

  const spend: HydrationGrantSpendRecord = {
    status: args.reason === "nest_replayed" ? "replayed" : "spent",
    at: (args.at ?? new Date()).toISOString(),
    reason: args.reason,
    heartbeatRunId: args.heartbeatRunId ?? null,
    nestRunId: args.nestRunId ?? null,
  };

  const nextResult = {
    ...result,
    hydrationGrantSpend: spend,
  } as unknown as typeof row.result;

  const updated = await db
    .update(issueThreadInteractions)
    .set({
      result: nextResult,
      updatedAt: new Date(),
    })
    .where(eq(issueThreadInteractions.id, args.interactionId))
    .returning({ id: issueThreadInteractions.id });
  return updated.length > 0;
}

/**
 * After Phantom adapter returns: if this wake carried a grant and Nest
 * admitted or REPLAYED, stamp the interaction so remint comments never
 * reattach the spent Face ID grant.
 */
export async function recordHydrationGrantSpendFromAdapterResult(
  db: Db,
  args: {
    context: Record<string, unknown>;
    heartbeatRunId: string;
    errorCode?: string | null;
    errorMessage?: string | null;
    resultJson?: Record<string, unknown> | null;
  },
): Promise<boolean> {
  const grant =
    parseHydrationGrant(args.context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY])
    ?? parseHydrationGrant(args.context.hydrationGrant);
  if (!grant) return false;

  const detected = detectHydrationGrantSpendFromAdapterResult({
    errorCode: args.errorCode,
    errorMessage: args.errorMessage,
    resultJson: args.resultJson,
  });
  if (!detected) return false;

  const interactionId = readNonEmptyString(args.context.interactionId);
  if (interactionId) {
    return markHydrationGrantSpentOnInteraction(db, {
      interactionId,
      reason: detected.reason,
      heartbeatRunId: args.heartbeatRunId,
      nestRunId: detected.nestRunId,
    });
  }

  const issueId =
    readNonEmptyString(args.context.issueId) ?? readNonEmptyString(args.context.taskId);
  if (!issueId) return false;

  const rows = await db
    .select({
      id: issueThreadInteractions.id,
      payload: issueThreadInteractions.payload,
      result: issueThreadInteractions.result,
    })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.issueId, issueId),
        eq(issueThreadInteractions.status, "accepted"),
        eq(issueThreadInteractions.kind, "request_confirmation"),
      ),
    )
    .orderBy(
      desc(issueThreadInteractions.resolvedAt),
      desc(issueThreadInteractions.updatedAt),
    )
    .limit(25);

  for (const row of rows) {
    if (!isBrowserTakeoverPayload(row.payload)) continue;
    const rowGrant = parseHydrationGrant(
      row.result && typeof row.result === "object"
        ? (row.result as unknown as Record<string, unknown>).hydrationGrant
        : null,
    );
    if (!rowGrant || rowGrant.grantId !== grant.grantId) continue;
    return markHydrationGrantSpentOnInteraction(db, {
      interactionId: row.id,
      reason: detected.reason,
      heartbeatRunId: args.heartbeatRunId,
      nestRunId: detected.nestRunId,
    });
  }
  return false;
}

export type HydrationGrantNestSubmitLookupOptions = {
  /**
   * WHY: Accept wakes persist `hydrationGrant` on their own context_snapshot
   * before Nest admit. `#215`'s "running grant wake ⇒ already spent" heuristic
   * then self-matched the current run, cleared the grant, and Nest admitted
   * with null hydrationGrantSpend → navigate -32004 NO_SPEND (VAN-58 / f20337ec).
   * Exclude the run that is still resolving attach.
   */
  excludeRunId?: string | null;
};

/**
 * Legacy / race fallback: Nest already admitted this grantId on a prior run
 * (run_id present or REPLAYED), but Paperclip never wrote hydrationGrantSpend.
 */
export async function wasHydrationGrantSubmittedToNest(
  db: Db,
  issueId: string,
  grantId: string,
  options?: HydrationGrantNestSubmitLookupOptions,
): Promise<boolean> {
  const excludeRunId = readNonEmptyString(options?.excludeRunId);
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      error: heartbeatRuns.error,
      resultJson: heartbeatRuns.resultJson,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(
      and(
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        sql`(
          ${heartbeatRuns.contextSnapshot} -> 'hydrationGrant' ->> 'grantId' = ${grantId}
          OR ${heartbeatRuns.contextSnapshot} -> 'paperclipPhantomHydrationGrant' ->> 'grantId' = ${grantId}
        )`,
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(40);

  for (const row of rows) {
    if (excludeRunId && row.id === excludeRunId) continue;
    if (!contextHasGrantId(row.contextSnapshot ?? undefined, grantId)) continue;
    const resultJson =
      row.resultJson && typeof row.resultJson === "object"
        ? (row.resultJson as Record<string, unknown>)
        : null;
    if (
      detectHydrationGrantSpendFromAdapterResult({
        errorCode: row.errorCode,
        errorMessage: row.error,
        resultJson,
      })
    ) {
      return true;
    }
    // Nest spends at POST before poll; a different still-running grant wake
    // already spent — never treat the current attach run as prior submit.
    if (row.status === "running" && !PRE_NEST_SUBMIT_ERROR_CODES.has(row.errorCode ?? "")) {
      return true;
    }
  }
  return false;
}

/**
 * Remint in progress: a newer pending browser_takeover exists after this
 * grant was accepted — do not reattach the prior Face ID grant.
 */
async function hasNewerPendingBrowserTakeover(
  db: Db,
  issueId: string,
  acceptedResolvedAt: Date | null,
): Promise<boolean> {
  const pending = await db
    .select({
      id: issueThreadInteractions.id,
      payload: issueThreadInteractions.payload,
      createdAt: issueThreadInteractions.createdAt,
    })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.issueId, issueId),
        eq(issueThreadInteractions.status, "pending"),
        eq(issueThreadInteractions.kind, "request_confirmation"),
      ),
    )
    .orderBy(desc(issueThreadInteractions.createdAt))
    .limit(10);

  for (const row of pending) {
    if (!isBrowserTakeoverPayload(row.payload)) continue;
    const createdAtMs =
      row.createdAt instanceof Date
        ? row.createdAt.getTime()
        : Date.parse(String(row.createdAt ?? ""));
    if (!Number.isFinite(createdAtMs)) continue;
    if (!acceptedResolvedAt || createdAtMs >= acceptedResolvedAt.getTime()) {
      return true;
    }
  }
  return false;
}

/**
 * Latest accepted browser_takeover interaction on the issue with a time-valid,
 * locally-unspent HydrationGrant that Nest has not already admitted.
 */
export async function findAcceptedUnspentHydrationGrantForIssue(
  db: Db,
  issueId: string,
  options?: HydrationGrantNestSubmitLookupOptions,
): Promise<{ interactionId: string; grant: HydrationGrant } | null> {
  const rows = await db
    .select({
      id: issueThreadInteractions.id,
      payload: issueThreadInteractions.payload,
      result: issueThreadInteractions.result,
      resolvedAt: issueThreadInteractions.resolvedAt,
    })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.issueId, issueId),
        eq(issueThreadInteractions.status, "accepted"),
        eq(issueThreadInteractions.kind, "request_confirmation"),
      ),
    )
    .orderBy(
      desc(issueThreadInteractions.resolvedAt),
      desc(issueThreadInteractions.updatedAt),
    )
    .limit(25);

  for (const row of rows) {
    if (!isBrowserTakeoverPayload(row.payload)) continue;
    const grant = grantFromAcceptedInteractionResult(row.result);
    if (!grant) continue;
    if (await hasNewerPendingBrowserTakeover(db, issueId, row.resolvedAt ?? null)) {
      continue;
    }
    if (await wasHydrationGrantSubmittedToNest(db, issueId, grant.grantId, options)) {
      // Heal missing local spend marker so later wakes don't re-query Nest.
      await markHydrationGrantSpentOnInteraction(db, {
        interactionId: row.id,
        reason: "nest_admit",
      });
      continue;
    }
    return { interactionId: row.id, grant };
  }
  return null;
}

/**
 * Resolve a grant for this wake (context bag → interaction result → issue
 * accepted grant) and attach under PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY
 * for the Phantom adapter. Never attaches Nest-spent / replayed grants.
 */
export async function resolveAndAttachHydrationGrantRunMetadata(
  db: Db,
  context: Record<string, unknown>,
  options?: HydrationGrantNestSubmitLookupOptions,
): Promise<HydrationGrant | null> {
  const issueId =
    readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId);
  const nestSubmitOptions: HydrationGrantNestSubmitLookupOptions | undefined =
    options?.excludeRunId != null
      ? { excludeRunId: options.excludeRunId }
      : options;

  const fromCanonical = parseHydrationGrant(context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY]);
  if (fromCanonical && isHydrationGrantAttachable(fromCanonical)) {
    if (
      issueId
      && await wasHydrationGrantSubmittedToNest(db, issueId, fromCanonical.grantId, nestSubmitOptions)
    ) {
      return clearHydrationGrantFromContext(context);
    }
    return commitHydrationGrantOnContext(context, fromCanonical);
  }

  const fromWake = parseHydrationGrant(context.hydrationGrant);
  if (fromWake && isHydrationGrantAttachable(fromWake)) {
    if (
      issueId
      && await wasHydrationGrantSubmittedToNest(db, issueId, fromWake.grantId, nestSubmitOptions)
    ) {
      return clearHydrationGrantFromContext(context);
    }
    return commitHydrationGrantOnContext(context, fromWake);
  }

  // Drop unattachable wake/canonical bag (empty caps or expired) so issue
  // fallback can pick a later Face ID grant with navigate.
  if (fromCanonical || fromWake || context.hydrationGrant != null || context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY] != null) {
    clearHydrationGrantFromContext(context);
  }

  const interactionId = readNonEmptyString(context.interactionId);
  if (interactionId) {
    const row = await db
      .select({
        status: issueThreadInteractions.status,
        result: issueThreadInteractions.result,
      })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId))
      .then((rows) => rows[0] ?? null);

    if (row?.status === "accepted") {
      const fromResult = grantFromAcceptedInteractionResult(row.result);
      if (fromResult) {
        if (
          issueId
          && await wasHydrationGrantSubmittedToNest(db, issueId, fromResult.grantId, nestSubmitOptions)
        ) {
          await markHydrationGrantSpentOnInteraction(db, {
            interactionId,
            reason: "nest_admit",
          });
          // Fall through — this interaction's grant is spent; try a newer unspent issue grant.
        } else {
          return commitHydrationGrantOnContext(context, fromResult);
        }
      }
    }
  }

  // Fallback: comment / reopen wakes omit interactionId + hydrationGrant even
  // when Face ID Accept already persisted an unspent grant on the issue.
  // Also used when wake bag / interactionId pointed at an empty-caps legacy grant.
  if (issueId) {
    const fromIssue = await findAcceptedUnspentHydrationGrantForIssue(
      db,
      issueId,
      nestSubmitOptions,
    );
    if (fromIssue) {
      context.interactionId = fromIssue.interactionId;
      return commitHydrationGrantOnContext(context, fromIssue.grant);
    }
  }

  return clearHydrationGrantFromContext(context);
}

/** Defensive check used by tests — observe-mode payloads must never carry secrets. */
export function assertNoSecretMaterialInObserveModePayload(value: unknown): void {
  const serialized = JSON.stringify(value);
  if (
    /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY|client_secret|webhook_secret|privateKey|ghp_[A-Za-z0-9]|ghs_[A-Za-z0-9]/i.test(
      serialized,
    )
  ) {
    throw new Error("Observe-mode payload must not include secret material");
  }
}
