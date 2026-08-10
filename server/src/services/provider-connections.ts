import { and, desc, eq, inArray, like, ne, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  companyModelProviders,
  companySecrets,
  providerAuthenticationSessions,
  providerConnections,
} from "@paperclipai/db";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { secretService } from "./secrets.js";
import { sensitiveInteractionInputService } from "./sensitive-interaction-inputs.js";

/**
 * Control-plane service behind the "Sign in with <provider>" ceremony. Owns the
 * ProviderConnection + ApplicationAuthenticationSession lifecycle: creating the
 * pending connection shell (with the DB-enforced 409), starting/reading/resuming
 * a session, and the race-safe terminal cancel. It does NOT run any provider CLI
 * or touch credential bytes — that is the gated adapter work; here everything is
 * ordinary encrypted-nothing control state.
 *
 * Tenancy (companyId / ownerUserId) is always passed in from the authenticated,
 * server-derived context — never a client body.
 */

export const PROVIDER_CONNECTION_PROVIDERS = ["anthropic", "openai"] as const;
export type ProviderConnectionProvider = (typeof PROVIDER_CONNECTION_PROVIDERS)[number];

/** Connection statuses that hold a live claim on a (company, provider, scope). */
const LIVE_CONNECTION_STATUSES = ["pending", "active", "revoking", "reauth_required"] as const;

/** Session statuses from which no further progress is possible. */
const TERMINAL_SESSION_STATUSES = ["succeeded", "cancelled", "expired", "failed"] as const;

/**
 * Connection statuses from which a late credential attach must be rejected
 * outright (a disconnect/failure already won). `active` is intentionally NOT
 * here: it passes the load check but fails the atomic claim below, so a late
 * attach can never re-activate an already-active connection.
 */
const ATTACH_BLOCKED_CONNECTION_STATUSES = ["revoked", "revoking", "failed"] as const;

/** The only connection statuses a credential attach may transition to `active`. */
const ATTACH_ELIGIBLE_CONNECTION_STATUSES = ["pending", "reauth_required"] as const;

/**
 * Adapter selection: the provider fixes the ceremony completion mode. Anthropic
 * (`claude setup-token`) pastes a code back (code_entry); OpenAI
 * (`codex login --device-auth`) enters a code at the provider (device_poll).
 */
const COMPLETION_BY_PROVIDER: Record<ProviderConnectionProvider, "code_entry" | "device_poll"> = {
  anthropic: "code_entry",
  openai: "device_poll",
};

type ProviderAuthenticationSessionRow = typeof providerAuthenticationSessions.$inferSelect;
type ProviderConnectionRow = typeof providerConnections.$inferSelect;

/**
 * Internal rollback signal for {@link providerConnectionsService.attachCredential}:
 * a conditional UPDATE matched 0 rows mid-transaction (a concurrent
 * cancel/expire/revoke won the TOCTOU window). Thrown to roll the tx back; the
 * caller catches it, destroys the independently-committed secret, and returns
 * the mapped `reason` instead of letting the error escape.
 */
class AttachIneligible extends Error {
  constructor(readonly reason: "connection_not_eligible" | "session_not_eligible") {
    super(reason);
    this.name = "AttachIneligible";
  }
}

/**
 * Map the connection's durable authentication method to the credentialRef `kind`
 * recorded on custody. Both results are members of shared CREDENTIAL_REF_KINDS
 * ("oauth_connection" | "llm_api_key"); anything else is a programming error.
 */
export function toCredentialRefKind(authenticationMethod: string): string {
  switch (authenticationMethod) {
    case "oauth":
      return "oauth_connection";
    case "api_key":
      return "llm_api_key";
    default:
      throw badRequest(`Unsupported authentication method: ${authenticationMethod}`);
  }
}

/** The exact wire shape the mobile `ProviderSignInSession` DTO parses. */
export type ProviderSignInSessionDto = {
  sessionId: string;
  connectionId: string | null;
  interactionId: string | null;
  issueId: string | null;
  provider: string;
  status: string;
  completion: string;
  authorizationUrl: string | null;
  authorizationUrlExpiresAt: string | null;
  userCode: string | null;
  providerRowId: string | null;
  failureCode: string | null;
  failureMessage: string | null;
};

function toSessionDto(row: ProviderAuthenticationSessionRow): ProviderSignInSessionDto {
  return {
    sessionId: row.id,
    connectionId: row.connectionId,
    interactionId: row.interactionId,
    issueId: row.issueId,
    provider: row.provider,
    status: row.status,
    completion: row.completion,
    authorizationUrl: row.authorizationUrl,
    authorizationUrlExpiresAt: row.authorizationUrlExpiresAt
      ? row.authorizationUrlExpiresAt.toISOString()
      : null,
    userCode: row.userCode,
    providerRowId: row.providerRowId,
    failureCode: row.failureCode,
    failureMessage: row.failureMessage,
  };
}

function isProviderAlreadyConnectedViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /provider_connections_active_scope_uq/.test(message);
}

/**
 * The fixed custody key a connection's credential artifact is stored under. It
 * is derived from the (immutable) connectionId so the encrypted secret is
 * addressable across reauth/rotation, and so a leftover orphan is recognizable
 * as belonging to exactly one connection. The `provider-connection-` prefix is
 * unique to this service (runtime-provider secrets use `paperclip_runtime_*`),
 * which is what makes {@link providerConnectionsService.purgeOrphanedProviderConnectionSecrets}
 * able to sweep only these secrets.
 */
function providerConnectionSecretKey(connectionId: string): string {
  return `provider-connection-${connectionId}`;
}

export function providerConnectionsService(
  db: Db,
  // Test seam: the custody plane can be injected to exercise the fail-safe
  // compensating-destroy path (a `secrets.remove` that keeps throwing). Prod
  // constructs the real service.
  deps?: { secrets?: ReturnType<typeof secretService> },
) {
  const secrets = deps?.secrets ?? secretService(db);

  /**
   * Compensating destroy for a secret that committed independently of a
   * rolled-back attach tx. Fail-safe, never fail-masking: a transient
   * `secrets.remove` failure is retried a bounded number of times and, if it
   * still fails, is swallowed with a secret-free warning (only the non-secret
   * secretId + connectionId are logged, NEVER the credential artifact) rather
   * than thrown over the already-decided not-attached outcome. The leftover is
   * provably unusable at runtime — no active connection references it (the
   * conditional connection UPDATE rolled back) — and is reclaimed later by
   * {@link purgeOrphanedProviderConnectionSecrets}.
   */
  async function destroyStoredSecretBestEffort(
    secretId: string,
    connectionId: string,
  ): Promise<void> {
    const maxAttempts = 3; // initial attempt + 2 retries
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await secrets.remove(secretId);
        return;
      } catch (error) {
        if (attempt < maxAttempts) continue;
        logger.warn(
          { err: error, secretId, connectionId },
          "failed to destroy orphaned provider-connection secret after a rolled-back attach; leaving it for the GC sweep",
        );
        return;
      }
    }
  }

  return {
    /**
     * Create the pending ProviderConnection shell for a company-default scope.
     * 409 PROVIDER_ALREADY_CONNECTED if a live connection already holds the
     * (company, provider, scope) — enforced both by a pre-check and, against a
     * race, by the DB partial unique index.
     */
    createConnection: async (input: {
      companyId: string;
      ownerUserId: string;
      provider: string;
      ouId?: string | null;
    }) => {
      const provider = input.provider;
      if (provider !== "anthropic" && provider !== "openai") {
        throw badRequest("Unsupported provider", { code: "PROVIDER_UNSUPPORTED" });
      }
      const ouId = input.ouId ?? null;

      const existing = await db
        .select({ id: providerConnections.id })
        .from(providerConnections)
        .where(
          and(
            eq(providerConnections.companyId, input.companyId),
            eq(providerConnections.provider, provider),
            sql`coalesce(${providerConnections.ouId}, '') = coalesce(${ouId}::text, '')`,
            inArray(providerConnections.status, [...LIVE_CONNECTION_STATUSES]),
          ),
        )
        .limit(1);
      if (existing.length > 0) {
        throw conflict("This provider is already connected.", { code: "PROVIDER_ALREADY_CONNECTED" });
      }

      try {
        const [row] = await db
          .insert(providerConnections)
          .values({
            companyId: input.companyId,
            ouId,
            ownerUserId: input.ownerUserId,
            provider,
            // OAuth is the only method this ceremony produces; an api_key
            // connection is a different (paste-a-key) path.
            authenticationMethod: "oauth",
            status: "pending",
          })
          .returning();
        return row;
      } catch (error) {
        if (isProviderAlreadyConnectedViolation(error)) {
          throw conflict("This provider is already connected.", { code: "PROVIDER_ALREADY_CONNECTED" });
        }
        throw error;
      }
    },

    /**
     * Start (or resume) an authentication session for a pending connection. A
     * still-in-flight session for the same connection is returned as the resume
     * target (CEREMONY_IN_PROGRESS) rather than starting a second ceremony.
     * Persists the session in `starting`; the provider adapter (gated) is what
     * advances it to waiting_for_url/waiting_for_user with the authorize URL.
     */
    startAuthenticationSession: async (input: {
      companyId: string;
      ownerUserId: string;
      connectionId: string;
    }): Promise<{ session: ProviderSignInSessionDto; resumed: boolean }> => {
      const [connection] = await db
        .select()
        .from(providerConnections)
        .where(
          and(
            eq(providerConnections.id, input.connectionId),
            eq(providerConnections.companyId, input.companyId),
          ),
        )
        .limit(1);
      if (!connection) throw notFound("Connection not found");
      // Isolation invariant: a session may only be started by the user who owns
      // the connection (server-derived owner, never client-supplied).
      if (connection.ownerUserId !== input.ownerUserId) {
        throw forbidden("Connection belongs to another user");
      }
      if (connection.status === "revoked" || connection.status === "failed") {
        throw conflict("This connection can no longer be used.", { code: "CONNECTION_NOT_ACTIVE" });
      }

      const [inflight] = await db
        .select()
        .from(providerAuthenticationSessions)
        .where(
          and(
            eq(providerAuthenticationSessions.connectionId, connection.id),
            notInArray(providerAuthenticationSessions.status, [...TERMINAL_SESSION_STATUSES]),
          ),
        )
        .orderBy(desc(providerAuthenticationSessions.createdAt))
        .limit(1);
      if (inflight) {
        return { session: toSessionDto(inflight), resumed: true };
      }

      const completion = COMPLETION_BY_PROVIDER[connection.provider as ProviderConnectionProvider]
        ?? "code_entry";
      const [row] = await db
        .insert(providerAuthenticationSessions)
        .values({
          connectionId: connection.id,
          companyId: connection.companyId,
          ownerUserId: connection.ownerUserId,
          provider: connection.provider,
          status: "starting",
          completion,
        })
        .returning();
      return { session: toSessionDto(row), resumed: false };
    },

    /** Full session state for the poll endpoint. Scoped by company + connection. */
    getSession: async (input: {
      companyId: string;
      connectionId: string;
      sessionId: string;
    }): Promise<ProviderSignInSessionDto | null> => {
      const [row] = await db
        .select()
        .from(providerAuthenticationSessions)
        .where(
          and(
            eq(providerAuthenticationSessions.id, input.sessionId),
            eq(providerAuthenticationSessions.connectionId, input.connectionId),
            eq(providerAuthenticationSessions.companyId, input.companyId),
          ),
        )
        .limit(1);
      return row ? toSessionDto(row) : null;
    },

    /** Newest non-terminal session for the caller (resume-on-mount), or null. */
    getActiveSession: async (input: {
      companyId: string;
      ownerUserId: string;
    }): Promise<ProviderSignInSessionDto | null> => {
      const [row] = await db
        .select()
        .from(providerAuthenticationSessions)
        .where(
          and(
            eq(providerAuthenticationSessions.companyId, input.companyId),
            eq(providerAuthenticationSessions.ownerUserId, input.ownerUserId),
            notInArray(providerAuthenticationSessions.status, [...TERMINAL_SESSION_STATUSES]),
          ),
        )
        .orderBy(desc(providerAuthenticationSessions.createdAt))
        .limit(1);
      return row ? toSessionDto(row) : null;
    },

    /**
     * Cancel a session. Race-safe and idempotent: an atomic conditional
     * transition flips only a still-non-terminal session to `cancelled`, so a
     * concurrent completion that lands first wins and a late cancel is a no-op
     * (checkpoint #8/#14 — once terminal, the state cannot be resurrected).
     */
    cancelSession: async (input: {
      companyId: string;
      connectionId: string;
      sessionId: string;
    }): Promise<ProviderSignInSessionDto | null> => {
      const [transitioned] = await db
        .update(providerAuthenticationSessions)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(
          and(
            eq(providerAuthenticationSessions.id, input.sessionId),
            eq(providerAuthenticationSessions.connectionId, input.connectionId),
            eq(providerAuthenticationSessions.companyId, input.companyId),
            notInArray(providerAuthenticationSessions.status, [...TERMINAL_SESSION_STATUSES]),
          ),
        )
        .returning();
      if (transitioned) {
        // A cancel that actually transitioned the session destroys any pending
        // one-time authorization secret bound to it (race-safe: only the winner
        // of the atomic transition reaches here). Destroy by session and, if the
        // session carries a ceremony interaction, by that interaction too — the
        // code answered through the bound respond channel keys on interactionId.
        const sink = sensitiveInteractionInputService(db);
        await sink.destroyForSession({
          companyId: input.companyId,
          sessionId: transitioned.id,
        });
        if (transitioned.interactionId) {
          await sink.destroyForInteraction({
            companyId: input.companyId,
            interactionId: transitioned.interactionId,
          });
        }
        return toSessionDto(transitioned);
      }

      // Already terminal (or not found): idempotent — return current state.
      const [current] = await db
        .select()
        .from(providerAuthenticationSessions)
        .where(
          and(
            eq(providerAuthenticationSessions.id, input.sessionId),
            eq(providerAuthenticationSessions.connectionId, input.connectionId),
            eq(providerAuthenticationSessions.companyId, input.companyId),
          ),
        )
        .limit(1);
      return current ? toSessionDto(current) : null;
    },

    /**
     * Durable credential CUSTODY (Step 4): store an already-obtained credential
     * `artifact` in the encrypted custody plane (companySecrets, local_encrypted)
     * and attach an opaque `credentialRef` pointer to the connection — race-safely.
     *
     * The raw `artifact` is written ONLY to secretService (encrypted at rest). It
     * is never logged, never persisted on the connection/session rows (which keep
     * only the non-secret secretId/credentialRef pointer), and never returned in
     * the result.
     *
     * Race-safety (checkpoint #14): a cancel/expire/revoke that landed first must
     * win, and a late attach must neither resurrect nor activate anything, nor
     * leave a stored secret dangling. Two guards enforce this:
     *   - an optimistic eligibility read of the session + connection BEFORE any
     *     secret is stored — the common race returns here having stored nothing; and
     *   - atomic conditional UPDATEs (WHERE status IN eligible / NOT IN terminal)
     *     that fail closed on the TOCTOU window: if either matches 0 rows the tx
     *     rolls back and the just-stored secret is destroyed (fail-safe: see
     *     {@link destroyStoredSecretBestEffort} — a destroy that keeps failing is
     *     swallowed and the unreferenced orphan is left for the GC sweep, never
     *     thrown over the not-attached outcome).
     *
     * NOTE: secretService.create()/rotate() run on their own connection/transaction
     * (they do not accept our `tx`), so the secret commits independently of this
     * tx. That is precisely why the mid-tx ineligible paths must destroy it
     * explicitly. A pre-existing orphan under the connection's fixed custody key
     * is reused via rotate rather than a colliding create, so a legitimate attach
     * always succeeds (see step 3).
     */
    attachCredential: async (input: {
      companyId: string;
      connectionId: string;
      sessionId: string;
      artifact: string;
      actor: { userId?: string | null };
      providerAccountId?: string | null;
      expiresAt?: Date | null;
      providerMetadata?: Record<string, unknown> | null;
    }): Promise<{
      attached: boolean;
      reason?: string;
      connection?: ProviderConnectionRow;
      secretId?: string;
      /**
       * The runtime-facing PROJECTION row id (company_model_providers.id). This
       * is the canonical runtime credential reference the resolve endpoint keys
       * on (`integrationId`) — NOT the connectionId. Mirrored onto the session's
       * providerRowId.
       */
      providerRowId?: string;
    }> => {
      const now = new Date();
      const actorRef = { userId: input.actor.userId ?? null, agentId: null as string | null };
      // Carried out of the tx callback so a mid-tx rollback can destroy the
      // independently-committed secret (see NOTE above).
      let storedSecretId: string | null = null;

      try {
        return await db.transaction(async (tx) => {
          // 1. Session must exist (company + connection scoped) and still be
          //    non-terminal. A ceremony that already finished
          //    (succeeded/cancelled/expired/failed) wins; we store nothing.
          const [session] = await tx
            .select()
            .from(providerAuthenticationSessions)
            .where(
              and(
                eq(providerAuthenticationSessions.id, input.sessionId),
                eq(providerAuthenticationSessions.companyId, input.companyId),
                eq(providerAuthenticationSessions.connectionId, input.connectionId),
              ),
            )
            .limit(1);
          if (
            !session ||
            (TERMINAL_SESSION_STATUSES as readonly string[]).includes(session.status)
          ) {
            return { attached: false, reason: "session_not_eligible" };
          }

          // 2. Connection must exist (company scoped) and not be a
          //    revoked/revoking/failed row. Store nothing if ineligible.
          const [connection] = await tx
            .select()
            .from(providerConnections)
            .where(
              and(
                eq(providerConnections.id, input.connectionId),
                eq(providerConnections.companyId, input.companyId),
              ),
            )
            .limit(1);
          if (
            !connection ||
            (ATTACH_BLOCKED_CONNECTION_STATUSES as readonly string[]).includes(connection.status)
          ) {
            return { attached: false, reason: "connection_not_eligible" };
          }

          // 3. Store the artifact in the encrypted custody plane, scoped to this
          //    connection. Commits independently of this tx (see NOTE).
          const kind = toCredentialRefKind(connection.authenticationMethod);
          const secretKey = providerConnectionSecretKey(connection.id);

          // A leftover orphan — a live secret already under this connection's
          // fixed custody key, e.g. from a prior attach whose compensating
          // remove failed — would make a fresh secrets.create collide on the
          // unique (company, key) index and block this legitimate attach. Reuse
          // it via rotate (mirroring runtime-providers' storeProviderSecret
          // "rotate if the key already exists" pattern): its bytes are replaced
          // in place and the orphan is simultaneously reclaimed.
          const [existingSecret] = await tx
            .select({ id: companySecrets.id })
            .from(companySecrets)
            .where(
              and(
                eq(companySecrets.companyId, input.companyId),
                eq(companySecrets.scope, "company"),
                eq(companySecrets.key, secretKey),
                ne(companySecrets.status, "deleted"),
              ),
            )
            .limit(1);

          let secretId: string;
          if (existingSecret) {
            await secrets.rotate(existingSecret.id, { value: input.artifact }, actorRef);
            secretId = existingSecret.id;
            // Schedule the compensating destroy only when the reused secret is
            // NOT already this connection's live credential. A rolled-back
            // attach must destroy a true orphan (nothing else points at it) but
            // must never destroy the secret an active/reauth connection still
            // references.
            if (existingSecret.id !== connection.secretId) {
              storedSecretId = secretId;
            }
          } else {
            const created = await secrets.create(
              input.companyId,
              {
                name: `provider-connection-${connection.provider}`,
                key: secretKey,
                provider: "local_encrypted",
                value: input.artifact,
                description: "Provider sign-in credential (Phantom BYOK)",
                managedMode: "paperclip_managed",
              },
              actorRef,
            );
            secretId = created.id;
            storedSecretId = created.id;
          }

          // 4. Atomically claim the connection: only a still-eligible
          //    (pending|reauth_required) row flips to active. 0 rows ⇒ a
          //    concurrent cancel/revoke/activate won the TOCTOU window ⇒ roll
          //    back and destroy the stored secret.
          const [activated] = await tx
            .update(providerConnections)
            .set({
              status: "active",
              secretId,
              credentialRef: { kind, secretId },
              providerAccountId: input.providerAccountId ?? null,
              expiresAt: input.expiresAt ?? null,
              providerMetadata: input.providerMetadata ?? null,
              lastValidatedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(providerConnections.id, input.connectionId),
                inArray(providerConnections.status, [...ATTACH_ELIGIBLE_CONNECTION_STATUSES]),
              ),
            )
            .returning();
          if (!activated) {
            throw new AttachIneligible("connection_not_eligible");
          }

          // 4b. Project the now-active connection into its runtime-facing
          //     company_model_providers row IN THE SAME TX. Upsert by
          //     provider_connection_id so a retry/reauth UPDATEs the SAME
          //     projection instead of creating a duplicate, and reuse the SAME
          //     custodied secret (never a second credential). If this write
          //     fails, the whole tx (custody claim included) rolls back and the
          //     stored secret is destroyed by the catch below — no orphan.
          const [existingProjection] = await tx
            .select({ id: companyModelProviders.id })
            .from(companyModelProviders)
            .where(eq(companyModelProviders.providerConnectionId, input.connectionId))
            .limit(1);

          let projectionId: string;
          if (existingProjection) {
            await tx
              .update(companyModelProviders)
              .set({
                provider: connection.provider,
                status: "connected",
                secretId,
                config: {},
                updatedAt: now,
              })
              .where(eq(companyModelProviders.id, existingProjection.id));
            projectionId = existingProjection.id;
          } else {
            const [insertedProjection] = await tx
              .insert(companyModelProviders)
              .values({
                companyId: input.companyId,
                provider: connection.provider,
                status: "connected",
                secretId,
                providerConnectionId: input.connectionId,
                config: {},
              })
              .returning({ id: companyModelProviders.id });
            projectionId = insertedProjection.id;
          }

          // 5. Atomically finish the session: only a still-non-terminal session
          //    flips to succeeded (providerRowId = the runtime PROJECTION row id,
          //    the canonical runtime credential reference — NOT the connectionId).
          //    0 rows ⇒ a concurrent cancel/expire won ⇒ roll back + destroy secret.
          const [succeeded] = await tx
            .update(providerAuthenticationSessions)
            .set({ status: "succeeded", providerRowId: projectionId, updatedAt: now })
            .where(
              and(
                eq(providerAuthenticationSessions.id, input.sessionId),
                notInArray(providerAuthenticationSessions.status, [...TERMINAL_SESSION_STATUSES]),
              ),
            )
            .returning();
          if (!succeeded) {
            throw new AttachIneligible("session_not_eligible");
          }

          return { attached: true, connection: activated, secretId, providerRowId: projectionId };
        });
      } catch (error) {
        // The tx rolled back, but the secret committed independently (see NOTE),
        // so destroy it now to avoid a dangling credential (checkpoint #14) — for
        // ANY failure, whether the race-lost atomic claim (AttachIneligible) or a
        // projection-upsert error mid-tx. The destroy is fail-safe: a transient
        // remove failure is retried and, if still failing, swallowed with a
        // secret-free warning so it can never mask the outcome — the unreferenced
        // orphan it leaves is reclaimed by purgeOrphanedProviderConnectionSecrets.
        if (storedSecretId) {
          await destroyStoredSecretBestEffort(storedSecretId, input.connectionId);
        }
        if (error instanceof AttachIneligible) {
          return { attached: false, reason: error.reason };
        }
        throw error;
      }
    },

    /**
     * Minimal revoke that immediately disables runtime resolution. Atomically
     * (in one tx): flip the connection to `revoked` AND flip its runtime-facing
     * projection to `disconnected` with the shared secret pointer cleared, so the
     * resolve endpoint denies at once ("Model provider is not connected"). This
     * is NOT the full Step-8 truthful-tombstone (revocationClass / provider-side
     * revocation are out of scope here) — only the projection cut-off that makes
     * a revoked connection un-resolvable. Idempotent: a connection that is not
     * found (wrong company / already gone) returns `{ disabled: false }`.
     */
    disableConnection: async (input: {
      companyId: string;
      connectionId: string;
      // Carried for authz/lineage parity with the rest of the service; the DB
      // ops below are fully server-derived and do not read it today.
      actor: { userId?: string | null };
    }): Promise<{ disabled: boolean }> => {
      void input.actor;
      const now = new Date();
      return await db.transaction(async (tx) => {
        const [revoked] = await tx
          .update(providerConnections)
          .set({ status: "revoked", revokedAt: now, updatedAt: now })
          .where(
            and(
              eq(providerConnections.id, input.connectionId),
              eq(providerConnections.companyId, input.companyId),
            ),
          )
          .returning({ id: providerConnections.id });
        if (!revoked) {
          return { disabled: false };
        }

        // Cut the runtime-facing projection off: status disconnected + secret
        // pointer cleared. The resolve endpoint gates on
        // `status === "connected" && secretId`, so this denies immediately.
        await tx
          .update(companyModelProviders)
          .set({ status: "disconnected", secretId: null, updatedAt: now })
          .where(eq(companyModelProviders.providerConnectionId, input.connectionId));

        return { disabled: true };
      });
    },

    /**
     * GC sweep (best-effort, idempotent): destroy provider-connection custody
     * secrets that no live connection references. A secret becomes orphaned when
     * a mid-tx attach rolls back and its compensating remove failed (fail-safe
     * path above). Scoped to `companyId` when given, otherwise all companies.
     * Returns the number of secrets purged. Safe to call repeatedly — a secret
     * that fails to remove is simply retried on the next sweep.
     */
    purgeOrphanedProviderConnectionSecrets: async (
      companyId?: string,
    ): Promise<{ purged: number }> => {
      // secretIds still claimed by a live connection must be preserved.
      const liveRefs = await db
        .select({ secretId: providerConnections.secretId })
        .from(providerConnections)
        .where(
          and(
            inArray(providerConnections.status, [...LIVE_CONNECTION_STATUSES]),
            companyId ? eq(providerConnections.companyId, companyId) : undefined,
          ),
        );
      const referenced = new Set(
        liveRefs.map((row) => row.secretId).filter((id): id is string => id != null),
      );

      const candidates = await db
        .select({ id: companySecrets.id })
        .from(companySecrets)
        .where(
          and(
            eq(companySecrets.scope, "company"),
            like(companySecrets.key, "provider-connection-%"),
            ne(companySecrets.status, "deleted"),
            companyId ? eq(companySecrets.companyId, companyId) : undefined,
          ),
        );

      let purged = 0;
      for (const candidate of candidates) {
        if (referenced.has(candidate.id)) continue;
        try {
          await secrets.remove(candidate.id);
          purged += 1;
        } catch (error) {
          // Secret-free: only the non-secret secretId is logged, never any
          // artifact. Left in place for the next sweep.
          logger.warn(
            { err: error, secretId: candidate.id },
            "failed to purge orphaned provider-connection secret; will retry on the next sweep",
          );
        }
      }
      return { purged };
    },
  };
}
