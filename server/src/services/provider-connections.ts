import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { providerAuthenticationSessions, providerConnections } from "@paperclipai/db";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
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
 * Adapter selection: the provider fixes the ceremony completion mode. Anthropic
 * (`claude setup-token`) pastes a code back (code_entry); OpenAI
 * (`codex login --device-auth`) enters a code at the provider (device_poll).
 */
const COMPLETION_BY_PROVIDER: Record<ProviderConnectionProvider, "code_entry" | "device_poll"> = {
  anthropic: "code_entry",
  openai: "device_poll",
};

type ProviderAuthenticationSessionRow = typeof providerAuthenticationSessions.$inferSelect;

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

export function providerConnectionsService(db: Db) {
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
  };
}
