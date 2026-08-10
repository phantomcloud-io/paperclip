import { pgTable, uuid, text, timestamp, bigint, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * ProviderExecutionAuthorization — the durable, per-attempt execution-authorization
 * record that the (later) provider-credential resolve endpoint checks against. It
 * REPLACES the old 15-minute run-recency window: liveness is an ordered state
 * machine, not a boolean.
 *
 * Keyed by `(executionId, attemptId)`. States are `authorized -> terminated`
 * (terminal, IRREVERSIBLE). Every lifecycle event carries a monotonic `sequence`
 * and an `idempotencyKey`; a stale (`sequence <= stored`), duplicate, or
 * post-terminal event is a no-op. This makes reordering, duplicates, and delayed
 * events safe — a delayed `started`/`heartbeat` after `terminated`, or with a
 * superseded sequence, can NEVER reopen or extend a terminal/superseded attempt.
 * A `terminate` that arrives BEFORE any `authorize` durably persists a terminal
 * TOMBSTONE (state `terminated`, null tuple), so even that ordering cannot later
 * be resurrected by a delayed `authorize`.
 *
 * The identity binding tuple `{companyId, providerConnectionId,
 * credentialRefIntegrationId, secretId}` is FROZEN at the FIRST `authorize`; later
 * events never mutate it. It is SERVER-AUTHORITATIVE only — executionId +
 * attemptId scope the row, and there is deliberately no agentId/runId (caller-
 * derived identity never enters the binding). The resolve endpoint compares an
 * assertion's claims against this frozen tuple (not re-derived, not caller-trusted).
 *
 * `authorizedUntil` is the heartbeat expiry: resolution is allowed only while
 * `state === 'authorized'` AND `now <= authorizedUntil`. A lost terminal event
 * therefore expires (fails closed) within the heartbeat TTL rather than lingering.
 *
 * No credential bytes ever live on this row: `secretId` /
 * `credentialRefIntegrationId` / `providerConnectionId` are non-secret pointers.
 */
export const providerExecutionAuthorizations = pgTable(
  "provider_execution_authorizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The Phantom execution + attempt this authorization is scoped to. Opaque
    // control-plane strings, not FKs.
    executionId: text("execution_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    // authorized | terminated. `terminated` is terminal + irreversible.
    state: text("state").notNull().default("authorized"),
    // Monotonic lifecycle version. An event applies only if it advances this
    // (or terminates); a stale/duplicate event is ignored.
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    // Tenancy — frozen at first authorize. Nullable: a terminate-before-authorize
    // TOMBSTONE row (see the service) carries only (executionId, attemptId) +
    // termination metadata and has no frozen tuple yet; a normal authorize always
    // sets it. The FK is still enforced whenever the value is non-null.
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "cascade" }),
    // The rest of the frozen identity binding tuple. Opaque references; nullable
    // because a terminate-only path may not carry them and legacy callers may omit.
    providerConnectionId: uuid("provider_connection_id"),
    // The companyModelProviders projection row id (the credential reference).
    credentialRefIntegrationId: uuid("credential_ref_integration_id"),
    secretId: uuid("secret_id"),
    // Heartbeat expiry: resolution fails closed once now > authorizedUntil.
    authorizedUntil: timestamp("authorized_until", { withTimezone: true }),
    // The idempotency key of the last applied event (dedupes retried events).
    lastIdempotencyKey: text("last_idempotency_key"),
    terminatedAt: timestamp("terminated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // One authorization record per attempt: the state machine's identity key.
    executionAttemptUq: uniqueIndex("provider_execution_authorizations_execution_attempt_uq").on(
      table.executionId,
      table.attemptId,
    ),
    companyIdx: index("provider_execution_authorizations_company_idx").on(table.companyId),
  }),
);
