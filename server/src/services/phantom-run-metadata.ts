import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, issueComments, issueThreadInteractions } from "@paperclipai/db";
import type { CredentialRef, HydrationGrant } from "@paperclipai/shared";
import { hydrationGrantSchema } from "@paperclipai/shared";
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

function grantFromAcceptedInteractionResult(result: unknown): HydrationGrant | null {
  if (!result || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  if (record.outcome !== "accepted") return null;
  const grant = parseHydrationGrant(record.hydrationGrant);
  if (!grant || !isHydrationGrantTimeValid(grant)) return null;
  return grant;
}

function isBrowserTakeoverPayload(payload: unknown): boolean {
  return (
    Boolean(payload)
    && typeof payload === "object"
    && (payload as Record<string, unknown>).actionType === "browser_takeover"
  );
}

/**
 * Latest accepted browser_takeover interaction on the issue with a time-valid
 * HydrationGrant. Paperclip does not mirror Nest spend ledger — Nest rejects
 * already-spent grants on admit; attaching unspent ones is the Gate C resume.
 */
export async function findAcceptedUnspentHydrationGrantForIssue(
  db: Db,
  issueId: string,
): Promise<{ interactionId: string; grant: HydrationGrant } | null> {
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
    const grant = grantFromAcceptedInteractionResult(row.result);
    if (!grant) continue;
    return { interactionId: row.id, grant };
  }
  return null;
}

/**
 * Resolve a grant for this wake (context bag → interaction result → issue
 * accepted grant) and attach under PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY
 * for the Phantom adapter.
 */
export async function resolveAndAttachHydrationGrantRunMetadata(
  db: Db,
  context: Record<string, unknown>,
): Promise<HydrationGrant | null> {
  const fromCanonical = parseHydrationGrant(context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY]);
  if (fromCanonical && isHydrationGrantTimeValid(fromCanonical)) {
    return commitHydrationGrantOnContext(context, fromCanonical);
  }

  const fromWake = parseHydrationGrant(context.hydrationGrant);
  if (fromWake && isHydrationGrantTimeValid(fromWake)) {
    return commitHydrationGrantOnContext(context, fromWake);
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
        return commitHydrationGrantOnContext(context, fromResult);
      }
    }
  }

  // Fallback: comment / reopen wakes omit interactionId + hydrationGrant even
  // when Face ID Accept already persisted an unspent grant on the issue.
  const issueId =
    readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId);
  if (issueId) {
    const fromIssue = await findAcceptedUnspentHydrationGrantForIssue(db, issueId);
    if (fromIssue) {
      if (!readNonEmptyString(context.interactionId)) {
        context.interactionId = fromIssue.interactionId;
      }
      return commitHydrationGrantOnContext(context, fromIssue.grant);
    }
  }

  attachHydrationGrantRunMetadata(context, null);
  return null;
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
