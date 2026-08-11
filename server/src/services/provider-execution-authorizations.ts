import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { providerExecutionAuthorizations } from "@paperclipai/db";
import { revokeCapabilitiesForAuthorization } from "./broker-session-capabilities.js";

/**
 * providerExecutionAuthorizationService — the ordered state machine that is the
 * liveness boundary for execution-bound provider-credential resolution. It
 * REPLACES the 15-minute run-recency window with a durable, per-attempt record
 * keyed by `(executionId, attemptId)`.
 *
 * The whole point is ordering + idempotency safety: reordering, duplicates, and
 * delayed events must never reopen or extend a terminal/superseded attempt.
 *   - `authorized` -> `terminated` is the only transition; `terminated` is TERMINAL
 *     and IRREVERSIBLE.
 *   - Every event carries a monotonic `sequence` and an `idempotencyKey`. A
 *     duplicate key or a `sequence <= stored.sequence` event is a NO-OP.
 *   - A `terminated` record is never reopened: a delayed `authorize`/`heartbeat`
 *     arriving after `terminate` is a NO-OP.
 *   - `terminate` is fail-safe-toward-denial: a terminal event ALWAYS wins, even
 *     out of order (its `sequence` is not gated), and is idempotent.
 *   - The identity binding tuple is FROZEN at the first `authorize`; later events
 *     never mutate it.
 *
 * Every mutation runs inside a transaction that takes a row lock
 * (`SELECT ... FOR UPDATE`) on the `(executionId, attemptId)` row so concurrent
 * events serialize deterministically. The first `authorize` uses
 * `onConflictDoNothing` + re-read to stay correct under an insert race.
 */

/** Heartbeat expiry window. 90s tolerates ~2 missed 30s heartbeats before default-deny. */
export const HEARTBEAT_TTL_MS = 90_000;

type ProviderExecutionAuthorizationRow = typeof providerExecutionAuthorizations.$inferSelect;

export type AuthorizeInput = {
  executionId: string;
  attemptId: string;
  sequence: number;
  idempotencyKey: string;
  companyId: string;
  providerConnectionId?: string | null;
  credentialRefIntegrationId?: string | null;
  secretId?: string | null;
  ttlMs?: number;
};

export type HeartbeatInput = {
  executionId: string;
  attemptId: string;
  sequence: number;
  idempotencyKey: string;
  ttlMs?: number;
};

export type TerminateInput = {
  executionId: string;
  attemptId: string;
  sequence?: number;
  idempotencyKey?: string;
};

export type CheckAuthorizedInput = {
  executionId: string;
  attemptId: string;
};

export function providerExecutionAuthorizationService(db: Db) {
  const table = providerExecutionAuthorizations;

  function matchAttempt(executionId: string, attemptId: string) {
    return and(eq(table.executionId, executionId), eq(table.attemptId, attemptId));
  }

  return {
    /**
     * Upsert the authorization for an attempt.
     *   - No record -> INSERT `state='authorized'`, the FROZEN binding tuple, and
     *     `authorizedUntil = now + ttl`.
     *   - `terminated` record -> NO-OP (never reopen a terminal attempt).
     *   - Duplicate `idempotencyKey` OR `sequence <= stored.sequence` -> NO-OP.
     *   - Otherwise -> advance `sequence` + refresh `authorizedUntil` (the frozen
     *     binding tuple is NEVER changed after the first authorize).
     */
    async authorize(input: AuthorizeInput): Promise<ProviderExecutionAuthorizationRow> {
      const ttlMs = input.ttlMs ?? HEARTBEAT_TTL_MS;
      return db.transaction(async (tx) => {
        let existing = await tx
          .select()
          .from(table)
          .where(matchAttempt(input.executionId, input.attemptId))
          .for("update")
          .then((rows) => rows[0] ?? null);

        if (!existing) {
          const now = new Date();
          const inserted = await tx
            .insert(table)
            .values({
              executionId: input.executionId,
              attemptId: input.attemptId,
              state: "authorized",
              sequence: input.sequence,
              companyId: input.companyId,
              providerConnectionId: input.providerConnectionId ?? null,
              credentialRefIntegrationId: input.credentialRefIntegrationId ?? null,
              secretId: input.secretId ?? null,
              authorizedUntil: new Date(now.getTime() + ttlMs),
              lastIdempotencyKey: input.idempotencyKey,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing({ target: [table.executionId, table.attemptId] })
            .returning();
          if (inserted[0]) return inserted[0];
          // Lost the insert race to a concurrent authorize; re-read under the lock
          // and fall through to the update path (binding already frozen by them).
          existing = await tx
            .select()
            .from(table)
            .where(matchAttempt(input.executionId, input.attemptId))
            .for("update")
            .then((rows) => rows[0]);
        }

        // Never reopen a terminal attempt.
        if (existing.state === "terminated") return existing;
        // Idempotent replay or out-of-order (superseded) event: no-op.
        if (existing.lastIdempotencyKey === input.idempotencyKey) return existing;
        if (input.sequence <= existing.sequence) return existing;

        // In-order re-authorize: advance the version + renew the window. The
        // frozen binding tuple is intentionally NOT touched.
        const now = new Date();
        const [updated] = await tx
          .update(table)
          .set({
            sequence: input.sequence,
            authorizedUntil: new Date(now.getTime() + ttlMs),
            lastIdempotencyKey: input.idempotencyKey,
            updatedAt: now,
          })
          .where(matchAttempt(input.executionId, input.attemptId))
          .returning();
        return updated;
      });
    },

    /**
     * Renew the heartbeat window for an already-authorized attempt.
     *   - Not found -> NO-OP (a heartbeat that raced ahead of its authorize).
     *   - `terminated` -> NO-OP (never reopen/extend a terminal attempt).
     *   - Duplicate `idempotencyKey` OR `sequence <= stored.sequence` -> NO-OP.
     *   - Otherwise -> advance `sequence` + set `authorizedUntil = now + ttl`.
     */
    async heartbeat(input: HeartbeatInput): Promise<ProviderExecutionAuthorizationRow | null> {
      const ttlMs = input.ttlMs ?? HEARTBEAT_TTL_MS;
      return db.transaction(async (tx) => {
        const existing = await tx
          .select()
          .from(table)
          .where(matchAttempt(input.executionId, input.attemptId))
          .for("update")
          .then((rows) => rows[0] ?? null);

        if (!existing) return null;
        if (existing.state === "terminated") return existing;
        if (existing.lastIdempotencyKey === input.idempotencyKey) return existing;
        if (input.sequence <= existing.sequence) return existing;

        const now = new Date();
        const [updated] = await tx
          .update(table)
          .set({
            sequence: input.sequence,
            authorizedUntil: new Date(now.getTime() + ttlMs),
            lastIdempotencyKey: input.idempotencyKey,
            updatedAt: now,
          })
          .where(matchAttempt(input.executionId, input.attemptId))
          .returning();
        return updated;
      });
    },

    /**
     * Move an attempt to the terminal `terminated` state. IRREVERSIBLE and
     * idempotent. A terminal event ALWAYS wins: its `sequence` is NOT gated, so a
     * terminate that arrives out of order still terminates. Re-terminating is a
     * no-op (the original `terminatedAt` is preserved).
     *
     * Terminate-before-authorize (no row yet) is NOT a no-op: it durably persists a
     * terminal TOMBSTONE keyed by `(executionId, attemptId)` carrying only those
     * identifiers + termination metadata (companyId/tuple/secret stay null — no
     * credential material). This makes termination MONOTONIC under delayed /
     * duplicated / out-of-order delivery: a later `authorize`/`heartbeat` for the
     * tuple finds `terminated` and no-ops, so it can never create a live
     * authorization after termination. Concurrent authorize-vs-terminate is
     * resolved by the unique `(executionId, attemptId)` index — exactly one insert
     * wins; if `authorize` won, this re-reads under the row lock and terminates it.
     * No race can leave the attempt `authorized` after `terminate` commits.
     */
    async terminate(input: TerminateInput): Promise<ProviderExecutionAuthorizationRow | null> {
      return db.transaction(async (tx) => {
        let existing = await tx
          .select()
          .from(table)
          .where(matchAttempt(input.executionId, input.attemptId))
          .for("update")
          .then((rows) => rows[0] ?? null);

        if (!existing) {
          // Terminate-before-authorize: persist a durable terminal TOMBSTONE.
          const now = new Date();
          const inserted = await tx
            .insert(table)
            .values({
              executionId: input.executionId,
              attemptId: input.attemptId,
              state: "terminated",
              sequence: typeof input.sequence === "number" ? input.sequence : 0,
              companyId: null,
              providerConnectionId: null,
              credentialRefIntegrationId: null,
              secretId: null,
              authorizedUntil: null,
              terminatedAt: now,
              lastIdempotencyKey: input.idempotencyKey ?? null,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing({ target: [table.executionId, table.attemptId] })
            .returning();
          if (inserted[0]) return inserted[0];
          // Lost the insert race to a concurrent authorize; re-read under the lock
          // (blocks until that txn commits) and fall through to terminate the row —
          // the terminal event still wins.
          existing = await tx
            .select()
            .from(table)
            .where(matchAttempt(input.executionId, input.attemptId))
            .for("update")
            .then((rows) => rows[0]);
        }

        // Idempotent: already terminal -> preserve the original terminatedAt.
        if (existing.state === "terminated") return existing;

        const now = new Date();
        const [updated] = await tx
          .update(table)
          .set({
            state: "terminated",
            terminatedAt: now,
            // A terminal event advances the version if it carries a higher one,
            // but never regresses it — terminal wins regardless of ordering.
            sequence:
              typeof input.sequence === "number" && input.sequence > existing.sequence
                ? input.sequence
                : existing.sequence,
            lastIdempotencyKey: input.idempotencyKey ?? existing.lastIdempotencyKey,
            updatedAt: now,
          })
          .where(matchAttempt(input.executionId, input.attemptId))
          .returning();
        // Revoke the (single) capability bound to this authorization in the SAME
        // transaction that holds the FOR UPDATE lock on this row — so a concurrent
        // redeem cannot interleave: terminate-first ⇒ redeem sees `terminated` and
        // fails closed; redeem-first ⇒ this revokes the just-minted capability, so
        // the next authorize-request fails closed. Idempotent (no-op if none/already).
        await revokeCapabilitiesForAuthorization(tx, existing.id, now);
        return updated;
      });
    },

    /**
     * The gate the (build-2) resolve endpoint calls. Read-only. Returns the
     * record ONLY if `state === 'authorized'` AND `now <= authorizedUntil`;
     * otherwise null (FAIL CLOSED). Keys on `(executionId, attemptId)`, so an
     * old-attempt check never matches a newer attempt's record.
     */
    async checkAuthorized(
      input: CheckAuthorizedInput,
    ): Promise<ProviderExecutionAuthorizationRow | null> {
      const row = await db
        .select()
        .from(table)
        .where(matchAttempt(input.executionId, input.attemptId))
        .then((rows) => rows[0] ?? null);
      if (!row) return null;
      if (row.state !== "authorized") return null;
      if (!row.authorizedUntil) return null;
      if (Date.now() > row.authorizedUntil.getTime()) return null;
      return row;
    },
  };
}

export type ProviderExecutionAuthorizationService = ReturnType<
  typeof providerExecutionAuthorizationService
>;
