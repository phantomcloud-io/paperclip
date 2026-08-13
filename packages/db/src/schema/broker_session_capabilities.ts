import { sql } from "drizzle-orm";
import { check, pgTable, uuid, text, timestamp, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { providerExecutionAuthorizations } from "./provider_execution_authorizations.js";

/**
 * BrokerSessionCapability — the reusable-but-revocable opaque capability the
 * supervised vendor CLI (Claude Code / Codex) holds and presents to the Phantom
 * broker ingress on every upstream call. It is the SECOND stage of the two-stage
 * credential flow and is deliberately NOT the single-use assertion:
 *
 *   authorize  -> a `provider_execution_authorizations` row (the liveness gate)
 *   redeem     -> consume the single-use assertion `jti` AND mint exactly ONE of
 *                 these capability rows, bound 1:1 to that authorization
 *   authorize-request (per upstream call) -> look up by `tokenId`, constant-time
 *                 compare `digest`, then make the single fail-closed authoritative
 *                 decision (live `checkAuthorized` on the linked authorization +
 *                 server-time expiry of THIS row's `expiresAt` + state=active).
 *
 * The credential itself NEVER lives here. The capability is `<tokenId>.<secret>`;
 * only `digest = sha256(secret)` is stored (constant-time compare), exactly the
 * opaque-token-hash convention already used by `board_api_keys.key_hash` /
 * `invites.token_hash`. `tokenId` is the public selector (looked up), `secret` is
 * the verifier (never stored reversibly).
 *
 * SINGLE SOURCE OF TRUTH: the frozen binding tuple
 * `{executionId, attemptId, companyId, providerConnectionId,
 *   credentialRefIntegrationId, secretId}` is authoritative on the
 * `provider_execution_authorizations` row and is reached via `authorizationId`
 * (the FK) — it is intentionally NOT duplicated here. This row stores only what
 * the capability ADDS: the verifier, the capability's own lifetime/scope, the
 * protocol/runtime selectors, and `companyId` (kept for tenant-scoped
 * indexing/cascade + a defense-in-depth cross-check against the authorization's
 * companyId at authorize-request time — the authorization remains authoritative).
 *
 * INVARIANT (DB-enforced): exactly ONE capability per authorization, via an
 * UNCONDITIONAL unique index on `authorizationId`. Retries mint a NEW attempt +
 * authorization, hence a new capability — there is no within-authorization
 * rotation, so no partial index is needed.
 *
 * Revocation: `terminate` contends on the SAME authorization row (its
 * `SELECT … FOR UPDATE`) and then marks this row `state='revoked'`. After that
 * commit, the next authorize-request fails closed. `expiresAt` is the independent
 * outer bound, checked every request against authoritative server time.
 */
export const brokerSessionCapabilities = pgTable(
  "broker_session_capabilities",
  {
    // Public selector of the opaque `<tokenId>.<secret>` capability. Server-minted
    // random string (not a defaultRandom uuid): it is presented by the child and
    // looked up here, then the digest is constant-time compared.
    tokenId: text("token_id").primaryKey(),
    // sha256(secret) as lowercase hex (repo convention: text hash, cf.
    // board_api_keys.key_hash / company_secret_versions.value_sha256). Never the
    // secret itself; compared in constant time.
    digest: text("digest").notNull(),
    // The 1:1 authorization this capability was redeemed from. UNCONDITIONALLY
    // UNIQUE => one capability per authorization. `no action` on delete so an
    // authorization can never be deleted out from under its capability (preserves
    // the security/audit record); tenant offboarding still cleans up via the
    // companyId cascade below, which removes both rows in one statement.
    authorizationId: uuid("authorization_id")
      .notNull()
      .references(() => providerExecutionAuthorizations.id, { onDelete: "no action" }),
    // Tenant scope. Frozen snapshot of the authorization's companyId (authorization
    // is authoritative); used for tenant-scoped indexing + cascade cleanup + a
    // cross-check at authorize-request.
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    // The internalServiceAuth service identity (the Phantom broker) that redeemed
    // this capability. Opaque string, for audit. Null-tolerant for legacy/backfill.
    serviceId: text("service_id"),
    // Protocol + runtime selectors, frozen at mint: which ProviderProtocolAdapter
    // (anthropic | openai) and RuntimeBrokerConfiguration (claude | codex) the
    // authorize-request path uses. Free text (no enum/check) so a new adapter
    // registers without a migration.
    provider: text("provider").notNull(),
    runtime: text("runtime").notNull(),
    // Capability scope: the models / operations this capability may request. The
    // authorize-request path authorizes the model taken from the request body
    // against this list (never a pinned per-version default).
    permittedModels: jsonb("permitted_models").$type<string[]>().notNull().default([]),
    permittedOps: jsonb("permitted_ops").$type<string[]>().notNull().default([]),
    // active | revoked. `revoked` is terminal.
    state: text("state").notNull().default("active"),
    // The capability's own outer expiry bound (independent of the authorization's
    // authorizedUntil). Checked every request against authoritative server time.
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // THE invariant: one capability per authorization (unconditional unique).
    authorizationUq: uniqueIndex("broker_session_capabilities_authorization_uq").on(
      table.authorizationId,
    ),
    companyIdx: index("broker_session_capabilities_company_idx").on(table.companyId),
    expiresIdx: index("broker_session_capabilities_expires_idx").on(table.expiresAt),
    stateCheck: check(
      "broker_session_capabilities_state_check",
      sql`${table.state} in ('active', 'revoked')`,
    ),
  }),
);
