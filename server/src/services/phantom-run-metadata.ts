import { eq } from "drizzle-orm";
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

/**
 * Resolve a grant for this wake (context bag → interaction result) and attach
 * under PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY for the Phantom adapter.
 */
export async function resolveAndAttachHydrationGrantRunMetadata(
  db: Db,
  context: Record<string, unknown>,
): Promise<HydrationGrant | null> {
  const fromCanonical = parseHydrationGrant(context[PAPERCLIP_PHANTOM_HYDRATION_GRANT_CONTEXT_KEY]);
  if (fromCanonical) {
    attachHydrationGrantRunMetadata(context, fromCanonical);
    return fromCanonical;
  }

  const fromWake = parseHydrationGrant(context.hydrationGrant);
  if (fromWake) {
    attachHydrationGrantRunMetadata(context, fromWake);
    return fromWake;
  }

  const interactionId = readNonEmptyString(context.interactionId);
  if (!interactionId) {
    attachHydrationGrantRunMetadata(context, null);
    return null;
  }

  const row = await db
    .select({
      status: issueThreadInteractions.status,
      result: issueThreadInteractions.result,
    })
    .from(issueThreadInteractions)
    .where(eq(issueThreadInteractions.id, interactionId))
    .then((rows) => rows[0] ?? null);

  if (!row || row.status !== "accepted" || !row.result || typeof row.result !== "object") {
    attachHydrationGrantRunMetadata(context, null);
    return null;
  }

  const result = row.result as unknown as Record<string, unknown>;
  if (result.outcome !== "accepted") {
    attachHydrationGrantRunMetadata(context, null);
    return null;
  }

  const fromResult = parseHydrationGrant(result.hydrationGrant);
  attachHydrationGrantRunMetadata(context, fromResult);
  return fromResult;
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
