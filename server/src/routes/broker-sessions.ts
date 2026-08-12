import { Router } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import {
  internalServiceAuth,
  type InternalServiceAuthOptions,
} from "../middleware/internal-service-auth.js";
import {
  verifyProviderResolveAssertion,
  type AssertionVerifierOptions,
} from "../services/provider-assertion-verifier.js";
import {
  brokerSessionCapabilityService,
  type AuthorizeRequestReason,
  type RedeemReason,
} from "../services/broker-session-capabilities.js";

/**
 * Internal broker-session endpoints (seam-1, two-stage capability). Mounted OUTSIDE
 * `/api` at `/internal/broker-sessions`, behind the trusted Phantom service caller
 * (`internalServiceAuth`). NOT the agent/board auth.
 *
 *   POST /redeem            — verify a single-use execution-bound assertion and mint
 *                             exactly ONE reusable capability (atomic). Returns the
 *                             capability, NOT the provider credential.
 *   POST /authorize-request — the per-upstream-call authoritative decision. Given the
 *                             capability (in a redacted header) + the request's model/op,
 *                             make one fail-closed decision and return the request-local
 *                             provider credential to the trusted broker.
 *
 * Both carry secrets only in the `no-store` RESPONSE body (never captured by the
 * request logger) and read their bearer secret from a REDACTED header — the
 * assertion (`x-phantom-execution-assertion`) and the capability
 * (`x-broker-session-capability`) are both in the logger redact list.
 */

const ASSERTION_HEADER = "x-phantom-execution-assertion";
const CAPABILITY_HEADER = "x-broker-session-capability";

// Fixed, field-free error taxonomy. Bodies carry only { code, message } — never
// claim/record data and never anything secret.
const ERRORS = {
  ASSERTION_INVALID: { status: 401, code: "ASSERTION_INVALID", message: "Invalid execution assertion." },
  ASSERTION_REPLAY: { status: 409, code: "ASSERTION_REPLAY", message: "Assertion has already been used." },
  EXECUTION_NOT_LIVE: { status: 403, code: "EXECUTION_NOT_LIVE", message: "Execution is not in the authorized window." },
  EXECUTION_BINDING_MISMATCH: { status: 403, code: "EXECUTION_BINDING_MISMATCH", message: "Assertion does not match the authorized execution binding." },
  CONNECTION_NOT_CONNECTED: { status: 409, code: "CONNECTION_NOT_CONNECTED", message: "Provider connection is not connected." },
  PROJECTION_INTEGRITY: { status: 409, code: "PROJECTION_INTEGRITY", message: "Provider connection custody integrity check failed." },
  ALREADY_REDEEMED: { status: 409, code: "ALREADY_REDEEMED", message: "This authorization has already been redeemed." },
  CAPABILITY_INVALID: { status: 401, code: "CAPABILITY_INVALID", message: "Invalid broker session capability." },
  CAPABILITY_EXPIRED: { status: 403, code: "CAPABILITY_EXPIRED", message: "Broker session capability has expired." },
  CAPABILITY_REVOKED: { status: 403, code: "CAPABILITY_REVOKED", message: "Broker session capability has been revoked." },
  MODEL_NOT_PERMITTED: { status: 403, code: "MODEL_NOT_PERMITTED", message: "Requested model is not permitted for this capability." },
  OP_NOT_PERMITTED: { status: 403, code: "OP_NOT_PERMITTED", message: "Requested operation is not permitted for this capability." },
  SCOPE_INVALID: {
    status: 400,
    code: "SCOPE_INVALID",
    message: "Redeem requires nonempty permittedModels and permittedOps.",
  },
  RESOLVE_UNAVAILABLE: { status: 503, code: "RESOLVE_UNAVAILABLE", message: "Credential resolution is temporarily unavailable." },
} as const;

const REDEEM_ERROR: Record<RedeemReason, (typeof ERRORS)[keyof typeof ERRORS]> = {
  not_live: ERRORS.EXECUTION_NOT_LIVE,
  binding_mismatch: ERRORS.EXECUTION_BINDING_MISMATCH,
  not_connected: ERRORS.CONNECTION_NOT_CONNECTED,
  projection_integrity: ERRORS.PROJECTION_INTEGRITY,
  replay: ERRORS.ASSERTION_REPLAY,
  already_redeemed: ERRORS.ALREADY_REDEEMED,
  scope_invalid: ERRORS.SCOPE_INVALID,
};

const AUTHORIZE_ERROR: Record<AuthorizeRequestReason, (typeof ERRORS)[keyof typeof ERRORS]> = {
  capability_invalid: ERRORS.CAPABILITY_INVALID,
  not_live: ERRORS.EXECUTION_NOT_LIVE,
  capability_expired: ERRORS.CAPABILITY_EXPIRED,
  revoked: ERRORS.CAPABILITY_REVOKED,
  not_connected: ERRORS.CONNECTION_NOT_CONNECTED,
  projection_integrity: ERRORS.PROJECTION_INTEGRITY,
  model_not_permitted: ERRORS.MODEL_NOT_PERMITTED,
  op_not_permitted: ERRORS.OP_NOT_PERMITTED,
  resolve_unavailable: ERRORS.RESOLVE_UNAVAILABLE,
};

/** Nonempty, non-whitespace scope tokens — architecture requires mandatory scopes. */
const scopeToken = z
  .string()
  .trim()
  .min(1)
  .max(128);

const redeemSchema = z
  .object({
    runtime: z.string().min(1).max(64),
    // WHY: empty/missing scopes previously meant "unrestricted" at authorize-request —
    // an authorization-boundary footgun for any caller that omitted them.
    permittedModels: z.array(scopeToken).min(1).max(200),
    permittedOps: z.array(scopeToken).min(1).max(64),
    capabilityTtlMs: z.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
  })
  .strict();

const authorizeRequestSchema = z
  .object({
    model: z.string().min(1).max(128).optional(),
    op: z.string().min(1).max(128).optional(),
  })
  .strict();

export type BrokerSessionRoutesOptions = {
  /** Test seam for the Layer-1 service-caller allowlist; prod reads the env allowlist. */
  serviceAuth?: InternalServiceAuthOptions;
  /** Test seam for the Layer-2 asymmetric verifier keys; prod reads the env PEM. */
  assertion?: AssertionVerifierOptions;
};

export function brokerSessionRoutes(db: Db, options: BrokerSessionRoutesOptions = {}): Router {
  const router = Router();
  const service = brokerSessionCapabilityService(db);

  // Layer 1: every route requires the trusted Phantom service caller.
  router.use(internalServiceAuth(options.serviceAuth));

  router.post("/redeem", validate(redeemSchema), async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const fail = (e: (typeof ERRORS)[keyof typeof ERRORS]) =>
      res.status(e.status).json({ code: e.code, message: e.message });

    // Layer 2: verify the single-use execution-bound assertion (asymmetric key).
    // Issuer pinning is MANDATORY on the broker path (requireIssuer): a missing
    // issuer configuration fails closed rather than silently accepting an unpinned
    // issuer. The test seam may still override via options.assertion.
    const verified = verifyProviderResolveAssertion(req.header(ASSERTION_HEADER), {
      requireIssuer: true,
      ...options.assertion,
    });
    if (!verified.ok) return fail(ERRORS.ASSERTION_INVALID);

    const body = req.body as z.infer<typeof redeemSchema>;
    const result = await service.redeem({
      claims: verified.claims,
      serviceId: "phantom-provider-broker",
      runtime: body.runtime,
      permittedModels: body.permittedModels,
      permittedOps: body.permittedOps,
      capabilityTtlMs: body.capabilityTtlMs,
    });
    if (!result.ok) return fail(REDEEM_ERROR[result.reason]);

    // The capability is the ONLY place the secret appears — no-store response body.
    return res.status(200).json({
      capability: result.capability,
      provider: result.provider,
      runtime: result.runtime,
      expiresAt: result.expiresAt.toISOString(),
    });
  });

  router.post("/authorize-request", validate(authorizeRequestSchema), async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const fail = (e: (typeof ERRORS)[keyof typeof ERRORS]) =>
      res.status(e.status).json({ code: e.code, message: e.message });

    const body = req.body as z.infer<typeof authorizeRequestSchema>;
    const result = await service.authorizeRequest({
      capability: req.header(CAPABILITY_HEADER),
      model: body.model ?? null,
      op: body.op ?? null,
    });
    if (!result.ok) return fail(AUTHORIZE_ERROR[result.reason]);

    // The provider credential appears ONLY here — no-store response body, never logged.
    return res.status(200).json({
      token: result.token,
      tokenType: result.tokenType,
      provider: result.provider,
      runtime: result.runtime,
      expiresAt: result.expiresAt,
      integrationId: result.integrationId,
      executionId: result.executionId,
      attemptId: result.attemptId,
    });
  });

  return router;
}
