import { and, eq } from "drizzle-orm";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "@paperclipai/db";
import {
  brokerSessionCapabilities,
  companyModelProviders,
  providerConnections,
  providerExecutionAuthorizations,
  providerResolutionJtis,
} from "@paperclipai/db";
import type { ProviderResolveAssertionClaims } from "./provider-assertion-verifier.js";
import { secretService } from "./secrets.js";

/**
 * broker-session-capabilities — the SECOND stage of the two-stage credential flow.
 *
 * A single-use execution-bound assertion is REDEEMED (once, atomically) into a
 * reusable-but-revocable opaque capability `<tokenId>.<secret>`; the supervised
 * vendor CLI then presents that capability to the Phantom broker on every upstream
 * call, and the broker calls `authorizeRequest` here to make ONE fail-closed
 * authoritative decision (live liveness + server-time expiry + revocation-sensitive
 * connection/integrity re-check + model/op scope) before the credential is resolved
 * request-local. The raw provider credential NEVER leaves this boundary in `redeem`
 * (redeem returns only the capability) and appears only in `authorizeRequest`'s
 * dedicated success return (which the trusted broker reads, never persists).
 *
 * DB-enforced invariants this service leans on:
 *   - `provider_resolution_jtis.jti` PK  => an assertion is redeemable exactly once.
 *   - `broker_session_capabilities.authorization_id` UNIQUE => one capability per
 *     authorization (a re-redeem of the same authorization loses the insert race).
 *   - redeem and terminate both take `SELECT … FOR UPDATE` on the SAME
 *     `(executionId, attemptId)` authorization row => they serialize: terminate-first
 *     ⇒ redeem sees non-live ⇒ fails closed; redeem-first ⇒ capability minted, then
 *     terminate revokes it ⇒ the next authorizeRequest fails closed.
 */

/** Capability outer-bound lifetime. Independent of (and typically longer than) the
 * authorization's `authorizedUntil` heartbeat window, which is the tighter live
 * bound re-checked every request. */
export const DEFAULT_CAPABILITY_TTL_MS = 60 * 60 * 1000;

/**
 * The ONLY provider_connections status under which a credential may resolve. A
 * POSITIVE allowlist (not a denylist): `pending`/`revoking`/`reauth_required`/
 * `failed`/`revoked` — and any future status — all FAIL CLOSED. This closes the
 * revocation-latency window (a `revoking` connection) and is safe against new
 * statuses added later.
 */
const LIVE_CONNECTION_STATUS = "active";

/** Either the top-level Db or an in-flight transaction handle (same query builder). */
export type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export type RedeemInput = {
  /** The already-verified execution-bound assertion claims (signature + shape checked). */
  claims: ProviderResolveAssertionClaims;
  /** The internalServiceAuth caller that redeemed (the Phantom broker); audit only. */
  serviceId?: string | null;
  /** Runtime selector (claude | codex …); Phantom-supplied from frozen execution state. */
  runtime: string;
  /**
   * Capability scope: models / operations the broker may request under it.
   * REQUIRED nonempty (after trim). Empty/missing/whitespace-only ⇒ scope_invalid.
   */
  permittedModels: string[];
  permittedOps: string[];
  /** Capability outer-bound lifetime; defaults to DEFAULT_CAPABILITY_TTL_MS. */
  capabilityTtlMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: Date;
};

export type RedeemReason =
  | "not_live"
  | "binding_mismatch"
  | "not_connected"
  | "projection_integrity"
  | "replay"
  | "already_redeemed"
  | "scope_invalid";

/** Normalize + require nonempty model/op scopes (trim; drop blanks). */
export function normalizeRequiredScopes(
  permittedModels: string[] | undefined | null,
  permittedOps: string[] | undefined | null,
):
  | { ok: true; permittedModels: string[]; permittedOps: string[] }
  | { ok: false; reason: "scope_invalid" } {
  const models = (Array.isArray(permittedModels) ? permittedModels : [])
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter((s) => s.length > 0);
  const ops = (Array.isArray(permittedOps) ? permittedOps : [])
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter((s) => s.length > 0);
  if (models.length === 0 || ops.length === 0) {
    return { ok: false, reason: "scope_invalid" };
  }
  return { ok: true, permittedModels: models, permittedOps: ops };
}

export type RedeemResult =
  | {
      ok: true;
      tokenId: string;
      /** `<tokenId>.<secret>` — returned ONCE; only the digest is persisted. */
      capability: string;
      provider: string;
      runtime: string;
      expiresAt: Date;
    }
  | { ok: false; reason: RedeemReason };

export type AuthorizeRequestInput = {
  /** The opaque capability `<tokenId>.<secret>` the child presented to the broker. */
  capability: string | undefined | null;
  /** The model taken from THIS request's body (never a pinned per-version default). */
  model?: string | null;
  /** The operation/method for THIS request (per-protocol), if scoped. */
  op?: string | null;
  /** Injectable clock for deterministic tests. */
  now?: Date;
};

export type AuthorizeRequestReason =
  | "capability_invalid"
  | "not_live"
  | "capability_expired"
  | "revoked"
  | "not_connected"
  | "projection_integrity"
  | "model_not_permitted"
  | "op_not_permitted"
  | "resolve_unavailable";

export type AuthorizeRequestResult =
  | {
      ok: true;
      /** The provider's OWN credential — request-local; the broker builds one upstream
       * auth header from it and never persists it. */
      token: string;
      tokenType: "provider_oauth_token" | "llm_api_key";
      provider: string;
      runtime: string;
      /** The connection's REAL expiry (or null) — never fabricated. */
      expiresAt: string | null;
      integrationId: string;
      executionId: string;
      attemptId: string;
    }
  | { ok: false; reason: AuthorizeRequestReason };

function mintSecret(): { tokenId: string; secret: string; digest: string } {
  const tokenId = `bsc_${randomBytes(9).toString("base64url")}`;
  const secret = randomBytes(32).toString("base64url");
  const digest = createHash("sha256").update(secret).digest("hex");
  return { tokenId, secret, digest };
}

/** Constant-time compare of a presented secret against a stored sha256 hex digest. */
function digestMatches(presentedSecret: string, storedHexDigest: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(storedHexDigest)) return false;
  const presented = createHash("sha256").update(presentedSecret).digest();
  const stored = Buffer.from(storedHexDigest, "hex");
  if (presented.length !== stored.length) return false;
  return timingSafeEqual(presented, stored);
}

/**
 * Revoke the (single) active capability bound to an authorization. MUST be called
 * inside the terminate transaction that already holds the `SELECT … FOR UPDATE`
 * lock on the authorization row, so revocation serializes with redeem on the same
 * row. Idempotent: a missing/already-revoked capability is a no-op.
 */
export async function revokeCapabilitiesForAuthorization(
  tx: DbOrTx,
  authorizationId: string,
  now: Date = new Date(),
): Promise<number> {
  const revoked = await tx
    .update(brokerSessionCapabilities)
    .set({ state: "revoked", revokedAt: now, updatedAt: now })
    .where(
      and(
        eq(brokerSessionCapabilities.authorizationId, authorizationId),
        eq(brokerSessionCapabilities.state, "active"),
      ),
    )
    .returning({ tokenId: brokerSessionCapabilities.tokenId });
  return revoked.length;
}

export function brokerSessionCapabilityService(db: Db) {
  const secrets = secretService(db);

  return {
    /**
     * Atomically redeem a verified assertion into exactly one capability. One
     * transaction: lock the authorization row (FOR UPDATE) → re-check liveness on
     * the locked row against server time → exact binding vs the frozen tuple →
     * connected projection + shared-secret integrity → consume the jti (single-use)
     * → insert the uniquely-bound capability. Every branch fails closed; the raw
     * credential is never touched here.
     */
    async redeem(input: RedeemInput): Promise<RedeemResult> {
      const now = input.now ?? new Date();
      const ttlMs = input.capabilityTtlMs ?? DEFAULT_CAPABILITY_TTL_MS;
      const c = input.claims;
      const scopes = normalizeRequiredScopes(input.permittedModels, input.permittedOps);
      if (!scopes.ok) return { ok: false, reason: "scope_invalid" };

      return db.transaction(async (tx) => {
        // 1. Lock the authorization row — serializes with terminate on the same row.
        const auth = await tx
          .select()
          .from(providerExecutionAuthorizations)
          .where(
            and(
              eq(providerExecutionAuthorizations.executionId, c.executionId),
              eq(providerExecutionAuthorizations.attemptId, c.attemptId),
            ),
          )
          .for("update")
          .then((rows) => rows[0] ?? null);

        // 2. Liveness on the LOCKED row (checkAuthorized semantics, server time).
        if (
          !auth ||
          auth.state !== "authorized" ||
          !auth.authorizedUntil ||
          now.getTime() > auth.authorizedUntil.getTime()
        ) {
          return { ok: false, reason: "not_live" } as const;
        }

        // 3. EXACT binding vs the frozen tuple (server-authoritative fields only).
        if (
          auth.companyId !== c.companyId ||
          auth.credentialRefIntegrationId !== c.credentialRefIntegrationId
        ) {
          return { ok: false, reason: "binding_mismatch" } as const;
        }

        // 4. Connected projection + shared-secret integrity + authoritative provider.
        const projection = await tx
          .select()
          .from(companyModelProviders)
          .where(
            and(
              eq(companyModelProviders.id, c.credentialRefIntegrationId),
              eq(companyModelProviders.companyId, c.companyId),
            ),
          )
          .then((rows) => rows[0] ?? null);
        if (
          !projection ||
          projection.status !== "connected" ||
          !projection.secretId ||
          !projection.providerConnectionId
        ) {
          return { ok: false, reason: "not_connected" } as const;
        }
        if (auth.secretId !== projection.secretId) {
          return { ok: false, reason: "projection_integrity" } as const;
        }

        // 5. Consume the jti IN THIS TXN (single-use). Conflict ⇒ replay.
        const jtiInserted = await tx
          .insert(providerResolutionJtis)
          .values({
            jti: c.jti,
            executionId: c.executionId,
            expiresAt: new Date(c.exp * 1000),
          })
          .onConflictDoNothing({ target: providerResolutionJtis.jti })
          .returning({ jti: providerResolutionJtis.jti });
        if (jtiInserted.length === 0) {
          return { ok: false, reason: "replay" } as const;
        }

        // 6. Mint + insert the uniquely-bound capability. Conflict on authorization_id
        //    ⇒ this authorization was already redeemed (lost the race) — fail closed.
        const { tokenId, secret, digest } = mintSecret();
        const expiresAt = new Date(now.getTime() + ttlMs);
        const inserted = await tx
          .insert(brokerSessionCapabilities)
          .values({
            tokenId,
            digest,
            authorizationId: auth.id,
            companyId: auth.companyId,
            serviceId: input.serviceId ?? null,
            provider: projection.provider,
            runtime: input.runtime,
            permittedModels: scopes.permittedModels,
            permittedOps: scopes.permittedOps,
            state: "active",
            expiresAt,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing({ target: brokerSessionCapabilities.authorizationId })
          .returning({ tokenId: brokerSessionCapabilities.tokenId });
        if (inserted.length === 0) {
          return { ok: false, reason: "already_redeemed" } as const;
        }

        return {
          ok: true,
          tokenId,
          capability: `${tokenId}.${secret}`,
          provider: projection.provider,
          runtime: input.runtime,
          expiresAt,
        } as const;
      });
    },

    /**
     * The per-upstream-call authoritative decision. NO positive cache — every check
     * runs live against authoritative server time and fails closed. Returns the
     * request-local credential ONLY when every check passes.
     */
    async authorizeRequest(input: AuthorizeRequestInput): Promise<AuthorizeRequestResult> {
      const now = input.now ?? new Date();

      // Parse `<tokenId>.<secret>` (both segments are dot-free base64url).
      const raw = typeof input.capability === "string" ? input.capability : "";
      const dot = raw.indexOf(".");
      const tokenId = dot > 0 ? raw.slice(0, dot) : "";
      const secret = dot > 0 ? raw.slice(dot + 1) : "";
      if (!tokenId || !secret) return { ok: false, reason: "capability_invalid" };

      const cap = await db
        .select()
        .from(brokerSessionCapabilities)
        .where(eq(brokerSessionCapabilities.tokenId, tokenId))
        .then((rows) => rows[0] ?? null);
      if (!cap || !digestMatches(secret, cap.digest)) {
        return { ok: false, reason: "capability_invalid" };
      }

      // Capability lifetime + state (server time; no cache).
      if (cap.state !== "active" || cap.revokedAt) return { ok: false, reason: "revoked" };
      if (now.getTime() > cap.expiresAt.getTime()) return { ok: false, reason: "capability_expired" };

      // Live liveness on the linked authorization (state=authorized AND now<=authorizedUntil).
      const auth = await db
        .select()
        .from(providerExecutionAuthorizations)
        .where(eq(providerExecutionAuthorizations.id, cap.authorizationId))
        .then((rows) => rows[0] ?? null);
      if (
        !auth ||
        auth.state !== "authorized" ||
        !auth.authorizedUntil ||
        now.getTime() > auth.authorizedUntil.getTime()
      ) {
        return { ok: false, reason: "not_live" };
      }
      if (!auth.companyId || !auth.credentialRefIntegrationId) {
        return { ok: false, reason: "not_live" };
      }
      // Defense-in-depth (matches the schema's documented contract): the
      // capability's frozen companyId snapshot must equal the authorization's
      // authoritative companyId — they are written together at redeem, so a
      // mismatch signals tampering/corruption. Fail closed.
      if (cap.companyId !== auth.companyId) {
        return { ok: false, reason: "capability_invalid" };
      }

      // Model / op scope — mandatory nonempty frozen scope (empty ⇒ deny). Request
      // model/op must be present and listed; unrestricted-by-empty is not allowed.
      if (
        cap.permittedModels.length === 0 ||
        !input.model ||
        !cap.permittedModels.includes(input.model)
      ) {
        return { ok: false, reason: "model_not_permitted" };
      }
      if (
        cap.permittedOps.length === 0 ||
        !input.op ||
        !cap.permittedOps.includes(input.op)
      ) {
        return { ok: false, reason: "op_not_permitted" };
      }

      // Connected projection + integrity — RE-CHECKED every call (revocation-sensitive).
      const projection = await db
        .select()
        .from(companyModelProviders)
        .where(
          and(
            eq(companyModelProviders.id, auth.credentialRefIntegrationId),
            eq(companyModelProviders.companyId, auth.companyId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (
        !projection ||
        projection.status !== "connected" ||
        !projection.secretId ||
        !projection.providerConnectionId
      ) {
        return { ok: false, reason: "not_connected" };
      }
      const connection = await db
        .select()
        .from(providerConnections)
        .where(
          and(
            eq(providerConnections.id, projection.providerConnectionId),
            eq(providerConnections.companyId, auth.companyId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (!connection || connection.status !== LIVE_CONNECTION_STATUS) {
        return { ok: false, reason: "not_connected" };
      }
      if (projection.secretId !== connection.secretId || auth.secretId !== projection.secretId) {
        return { ok: false, reason: "projection_integrity" };
      }

      // JIT resolve — request-local; never cached, logged, or persisted here.
      let token: string;
      try {
        token = await secrets.resolveSecretValue(auth.companyId, projection.secretId, "latest");
      } catch {
        return { ok: false, reason: "resolve_unavailable" };
      }
      // An empty resolved secret is treated as unavailable (fail closed) rather
      // than returned as a valid credential.
      if (!token) {
        return { ok: false, reason: "resolve_unavailable" };
      }
      const tokenType =
        connection.authenticationMethod === "oauth" ? "provider_oauth_token" : "llm_api_key";

      return {
        ok: true,
        token,
        tokenType,
        provider: projection.provider,
        runtime: cap.runtime,
        expiresAt: connection.expiresAt ? connection.expiresAt.toISOString() : null,
        integrationId: projection.id,
        executionId: auth.executionId,
        attemptId: auth.attemptId,
      };
    },
  };
}

export type BrokerSessionCapabilityService = ReturnType<typeof brokerSessionCapabilityService>;
