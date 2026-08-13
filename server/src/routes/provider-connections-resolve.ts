import { Router } from "express";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyModelProviders, providerConnections } from "@paperclipai/db";
import {
  internalServiceAuth,
  type InternalServiceAuthOptions,
} from "../middleware/internal-service-auth.js";
import { providerExecutionAuthorizationService } from "../services/provider-execution-authorizations.js";
import {
  verifyProviderResolveAssertion,
  type AssertionVerifierOptions,
  type ProviderResolveAssertionClaims,
} from "../services/provider-assertion-verifier.js";
import { providerResolutionJtiStore } from "../services/provider-resolution-jtis.js";
import {
  providerResolveRateLimiter,
  rateLimitConfigFromEnv,
  type ProviderResolveRateLimitConfig,
} from "../services/provider-resolve-rate-limiter.js";
import { secretService } from "../services/secrets.js";
import { logActivity } from "../services/activity-log.js";
import { logger } from "../middleware/logger.js";

/**
 * POST /internal/provider-connections/resolve — the internal, execution-bound
 * provider-credential RESOLUTION endpoint (seam-1 build 2).
 *
 * Two-LAYER authorization (NOT independent 2FA — both layers live in the Phantom
 * control plane; see the design's §1 residual-risk note). The order below is
 * LOAD-BEARING and every step FAILS CLOSED. The custodied credential is NEVER
 * cached and appears in NO log / error / receipt / audit — only in the dedicated
 * 200 response body the trusted broker reads.
 *
 * Ordered verification (authoritative binding — a valid signature is necessary,
 * NOT sufficient):
 *   1. Layer 1 — trusted Phantom service caller (`internalServiceAuth`).
 *   2. Layer 2 — execution-bound assertion (asymmetric-key JWT verify).
 *   3. Replay — single-use jti bound to the execution.
 *   4. Liveness + EXACT binding vs the FROZEN authorization tuple.
 *   5. Connected projection + shared-secret integrity (revocation-sensitive).
 *   6. Rate limits (per-execution + per-company).
 *   7. JIT resolve + return the custodied credential DIRECTLY (no fabricated TTL).
 *   8. Secret-free receipt/audit (never the token).
 */

const ASSERTION_HEADER = "x-phantom-execution-assertion";

// Fixed, FIELD-FREE error taxonomy. Bodies carry only { code, message } — no
// claim/record data, and never anything secret.
const ERRORS = {
  ASSERTION_INVALID: { status: 401, code: "ASSERTION_INVALID", message: "Invalid execution assertion." },
  ASSERTION_REPLAY: { status: 409, code: "ASSERTION_REPLAY", message: "Assertion has already been used." },
  EXECUTION_NOT_LIVE: { status: 403, code: "EXECUTION_NOT_LIVE", message: "Execution is not in the authorized-resolution window." },
  EXECUTION_BINDING_MISMATCH: { status: 403, code: "EXECUTION_BINDING_MISMATCH", message: "Assertion does not match the authorized execution binding." },
  CONNECTION_NOT_CONNECTED: { status: 409, code: "CONNECTION_NOT_CONNECTED", message: "Provider connection is not connected." },
  PROJECTION_INTEGRITY: { status: 409, code: "PROJECTION_INTEGRITY", message: "Provider connection custody integrity check failed." },
  RATE_LIMITED: { status: 429, code: "RATE_LIMITED", message: "Rate limit exceeded." },
  RESOLVE_UNAVAILABLE: { status: 503, code: "RESOLVE_UNAVAILABLE", message: "Credential resolution is temporarily unavailable." },
} as const;

// provider_connections statuses that are NOT live (custody is dead). Any other
// status counts as live for the revocation-sensitive recheck.
const DEAD_CONNECTION_STATUSES = new Set(["revoked", "failed"]);

export type ProviderConnectionsResolveRoutesOptions = {
  /** Test seam for the Layer-1 service-caller allowlist; prod reads the env allowlist. */
  serviceAuth?: InternalServiceAuthOptions;
  /** Test seam for the Layer-2 asymmetric verifier keys; prod reads the env PEM. */
  assertion?: AssertionVerifierOptions;
  /** Test seam for rate-limit caps; prod reads the env caps. */
  rateLimit?: ProviderResolveRateLimitConfig;
};

export function providerConnectionsResolveRoutes(
  db: Db,
  options: ProviderConnectionsResolveRoutesOptions = {},
): Router {
  const router = Router();
  const executionAuth = providerExecutionAuthorizationService(db);
  const jtiStore = providerResolutionJtiStore(db);
  const secrets = secretService(db);
  const rateLimiter = providerResolveRateLimiter(options.rateLimit ?? rateLimitConfigFromEnv());

  // Layer 1: every request must present a trusted Phantom service credential.
  router.use(internalServiceAuth(options.serviceAuth));

  router.post("/resolve", async (req, res) => {
    // Response-body suppression: this route returns a secret. Mark it no-store so
    // no cache/proxy retains it. Request logging (pino-http) only ever captures
    // the REQUEST body on errors — never the response body — so the token is not
    // captured by construction; the audit + error bodies below carry no token.
    res.setHeader("Cache-Control", "no-store");

    const fail = (e: (typeof ERRORS)[keyof typeof ERRORS]) =>
      res.status(e.status).json({ code: e.code, message: e.message });

    // A secret-free audit helper. Best-effort: a bad companyId (adversarial
    // assertion) must never turn a clean denial into a 500. NEVER carries the token.
    // `companyId` is the AUTHORITATIVE company to key the row on — the stored
    // authorization's companyId once known, falling back to the claimed one before
    // the binding is verified (a forged, unknown companyId then simply fails the FK
    // and writes no row, which is the right outcome for an untrusted denial).
    const audit = async (
      companyId: string,
      claims: ProviderResolveAssertionClaims,
      outcome: string,
      extra?: Record<string, unknown>,
    ) => {
      try {
        await logActivity(db, {
          companyId,
          actorType: "system",
          actorId: "phantom-provider-broker",
          action: "provider_connection.resolution",
          entityType: "provider_connection_resolution",
          entityId: claims.executionId,
          details: {
            executionId: claims.executionId,
            attemptId: claims.attemptId,
            integrationId: claims.credentialRefIntegrationId,
            jti: claims.jti,
            outcome,
            ...extra,
            // NEVER a token / secret material.
          },
        });
      } catch (err) {
        logger.warn({ err, executionId: claims.executionId, outcome }, "provider resolution audit write failed");
      }
    };

    // Step 2 — Layer 2: verify the execution-bound assertion (asymmetric key).
    const verified = verifyProviderResolveAssertion(
      req.header(ASSERTION_HEADER),
      options.assertion,
    );
    if (!verified.ok) return fail(ERRORS.ASSERTION_INVALID);
    const claims = verified.claims;

    // Step 3 — Replay: single-use jti, bound to the execution. Any reuse (same
    // execution OR a jti substituted onto another execution) conflicts → replay.
    void jtiStore.purgeExpired().catch(() => undefined);
    const replay = await jtiStore.record({
      jti: claims.jti,
      executionId: claims.executionId,
      expiresAt: new Date(claims.exp * 1000),
    });
    if (!replay.accepted) {
      await audit(claims.companyId, claims, "denied_replay");
      return fail(ERRORS.ASSERTION_REPLAY);
    }

    // Step 4 — Liveness: the execution is in the authorized-resolution window.
    const authorization = await executionAuth.checkAuthorized({
      executionId: claims.executionId,
      attemptId: claims.attemptId,
    });
    if (!authorization) {
      await audit(claims.companyId, claims, "denied_not_live");
      return fail(ERRORS.EXECUTION_NOT_LIVE);
    }

    // Step 4 — EXACT binding: compare the assertion's identity claims against the
    // FROZEN tuple established at first authorize. Do NOT re-derive; compare to
    // the stored authorization. ANY mismatch → binding mismatch. The
    // execution/attempt identity is already pinned by checkAuthorized above
    // (executionId + attemptId); the remaining SERVER-AUTHORITATIVE fields are
    // companyId + credentialRefIntegrationId. No agentId/runId in the binding.
    const bindingMatches =
      authorization.companyId === claims.companyId &&
      authorization.credentialRefIntegrationId === claims.credentialRefIntegrationId;
    if (!bindingMatches) {
      await audit(authorization.companyId ?? claims.companyId, claims, "denied_binding_mismatch");
      return fail(ERRORS.EXECUTION_BINDING_MISMATCH);
    }

    // Step 5 — Connected projection + integrity (re-checked EVERY call; revocation
    // takes effect on the very next resolve, never cached).
    const projection = await db
      .select()
      .from(companyModelProviders)
      .where(
        and(
          eq(companyModelProviders.id, claims.credentialRefIntegrationId),
          eq(companyModelProviders.companyId, claims.companyId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!projection || projection.status !== "connected" || !projection.secretId) {
      await audit(authorization.companyId ?? claims.companyId, claims, "denied_not_connected");
      return fail(ERRORS.CONNECTION_NOT_CONNECTED);
    }
    if (!projection.providerConnectionId) {
      await audit(authorization.companyId ?? claims.companyId, claims, "denied_not_connected");
      return fail(ERRORS.CONNECTION_NOT_CONNECTED);
    }
    const connection = await db
      .select()
      .from(providerConnections)
      .where(
        and(
          eq(providerConnections.id, projection.providerConnectionId),
          eq(providerConnections.companyId, claims.companyId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!connection || DEAD_CONNECTION_STATUSES.has(connection.status)) {
      await audit(authorization.companyId ?? claims.companyId, claims, "denied_not_connected");
      return fail(ERRORS.CONNECTION_NOT_CONNECTED);
    }
    // Shared-secret integrity: the projection, the authority connection, and the
    // frozen authorization must all point at the SAME secret — no divergent custody.
    if (
      projection.secretId !== connection.secretId ||
      authorization.secretId !== projection.secretId
    ) {
      await audit(authorization.companyId ?? claims.companyId, claims, "denied_projection_integrity");
      return fail(ERRORS.PROJECTION_INTEGRITY);
    }

    // Step 6 — Rate limits (per-execution + per-company).
    const rate = rateLimiter.check({
      executionId: claims.executionId,
      companyId: claims.companyId,
    });
    if (!rate.allowed) {
      await audit(authorization.companyId ?? claims.companyId, claims, "denied_rate_limited", { rateScope: rate.scope });
      return fail(ERRORS.RATE_LIMITED);
    }

    // Step 7 — JIT resolve. The custodied artifact is the provider's OWN
    // credential; Paperclip returns it DIRECTLY and does NOT fabricate a shortened
    // TTL (it cannot shorten an already-issued provider credential). No caching.
    let token: string;
    try {
      token = await secrets.resolveSecretValue(claims.companyId, projection.secretId, "latest");
    } catch (err) {
      logger.warn(
        { err, executionId: claims.executionId, integrationId: claims.credentialRefIntegrationId },
        "provider credential JIT resolve failed",
      );
      await audit(authorization.companyId ?? claims.companyId, claims, "denied_resolve_unavailable");
      return fail(ERRORS.RESOLVE_UNAVAILABLE);
    }

    const tokenType = connection.authenticationMethod === "oauth" ? "provider_oauth_token" : "llm_api_key";

    // Step 8 — secret-free receipt.
    await audit(authorization.companyId ?? claims.companyId, claims, "resolved", {
      provider: projection.provider,
      tokenType,
      // expiresAt recorded as the connection's REAL value (or null) — no fabrication.
      expiresAt: connection.expiresAt ? connection.expiresAt.toISOString() : null,
    });

    // Dedicated response DTO — the ONLY place the token appears.
    return res.status(200).json({
      token,
      tokenType,
      expiresAt: connection.expiresAt ? connection.expiresAt.toISOString() : null,
      provider: projection.provider,
      integrationId: projection.id,
    });
  });

  return router;
}
