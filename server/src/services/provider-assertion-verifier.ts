import { createPublicKey, createVerify, type KeyObject } from "node:crypto";

/**
 * provider-assertion-verifier — Layer 2 of the two-LAYER authorization for the
 * execution-bound provider-credential resolve endpoint. It verifies a
 * Phantom-minted, execution-bound assertion (a JWT) using an **ASYMMETRIC public
 * key** that Paperclip holds for VERIFICATION ONLY. Paperclip never holds signing
 * power — the private key lives exclusively in the Phantom control plane.
 *
 * A signature is NECESSARY, NOT SUFFICIENT: the route additionally binds every
 * claim to Paperclip's own authoritative records (frozen authorization tuple,
 * live execution, connected projection). This module only proves the assertion
 * was minted by the holder of the Phantom private key AND carries the right
 * type/audience/issuer/action AND is not expired / not minted absurdly far in
 * the future.
 *
 * The JWT shape (both sides are Phantom-controlled, so this is exact):
 *   header:  { alg: "RS256" | "ES256", typ: "phantom.paperclip.provider-resolve.v1", kid?: string }
 *   payload: { aud, iss, action, executionId, attemptId, companyId,
 *              credentialRefIntegrationId, jti, iat, exp }
 *
 * The binding is SERVER-AUTHORITATIVE only: executionId (Phantom's Execution.id)
 * is the canonical execution/run identity and attemptId the attempt identity.
 * There is deliberately no agentId/runId — caller-derived identity never enters
 * the binding.
 */

export const ASSERTION_TYP = "phantom.paperclip.provider-resolve.v1";
export const ASSERTION_AUD = "paperclip://provider-credential-resolve";
export const ASSERTION_ACTION = "provider-credential:resolve";

/** Reject an assertion whose exp is more than this far in the future (clock-skew guard). */
export const MAX_EXP_FUTURE_SECONDS = 120;

type AssertionAlg = "RS256" | "ES256";

export type AssertionVerifierKey = {
  /** Optional key id; when set, only assertions whose header `kid` matches use this key. */
  kid?: string;
  /** PEM-encoded SPKI/PKCS#1 public key (RSA or EC). Verification only. */
  pem: string;
  /** Defaults to RS256. */
  alg?: AssertionAlg;
};

export type AssertionVerifierOptions = {
  /**
   * Test/override seam: the set of public keys to verify against. When omitted,
   * the verifier reads `PHANTOM_PROVIDER_ASSERTION_PUBLIC_KEY` (PEM) and the
   * optional `PHANTOM_PROVIDER_ASSERTION_PUBLIC_KEY_KID` / `_ALG` from the env on
   * every call (so key rotation takes effect without a restart).
   */
  keys?: AssertionVerifierKey[];
  expectedTyp?: string;
  expectedAud?: string;
  expectedIss?: string;
  expectedAction?: string;
  maxExpFutureSeconds?: number;
  /**
   * When true, an issuer MUST be configured (via `expectedIss` or the
   * `PHANTOM_PROVIDER_ASSERTION_ISSUER` env) AND match — a missing issuer config
   * FAILS CLOSED (`issuer-not-configured`) rather than silently skipping the
   * check. The broker routes set this so production cannot accept an assertion
   * from an unpinned issuer. Defaults to false to preserve the legacy resolve
   * endpoint's behavior (it may be enabled there separately).
   */
  requireIssuer?: boolean;
  /** Injectable clock (seconds since epoch) for deterministic tests. */
  nowSeconds?: () => number;
};

export type ProviderResolveAssertionClaims = {
  executionId: string;
  attemptId: string;
  companyId: string;
  credentialRefIntegrationId: string;
  jti: string;
  iat: number;
  exp: number;
  aud: string;
  iss: string;
  action: string;
};

export type AssertionVerifyResult =
  | { ok: true; claims: ProviderResolveAssertionClaims }
  | { ok: false; reason: string };

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const json = Buffer.from(segment, "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function loadKeysFromEnv(): AssertionVerifierKey[] {
  const pem = process.env.PHANTOM_PROVIDER_ASSERTION_PUBLIC_KEY?.trim();
  if (!pem) return [];
  const kid = process.env.PHANTOM_PROVIDER_ASSERTION_PUBLIC_KEY_KID?.trim() || undefined;
  const algEnv = process.env.PHANTOM_PROVIDER_ASSERTION_PUBLIC_KEY_ALG?.trim();
  const alg: AssertionAlg = algEnv === "ES256" ? "ES256" : "RS256";
  return [{ pem, kid, alg }];
}

/**
 * Choose the verification key for an assertion.
 *   - If any configured key declares a `kid`, the header MUST present a `kid`
 *     that matches one of them (kid-scoped rotation). A header kid that matches
 *     none is rejected.
 *   - If no configured key declares a `kid`, the (single) key is used and any
 *     header kid is ignored.
 */
function selectKey(
  keys: AssertionVerifierKey[],
  headerKid: string | undefined,
): AssertionVerifierKey | null {
  const kidScoped = keys.filter((k) => typeof k.kid === "string" && k.kid.length > 0);
  if (kidScoped.length > 0) {
    if (!headerKid) return null;
    return kidScoped.find((k) => k.kid === headerKid) ?? null;
  }
  return keys[0] ?? null;
}

function verifySignature(
  alg: AssertionAlg,
  publicKey: KeyObject,
  signingInput: string,
  signatureB64Url: string,
): boolean {
  try {
    const signature = Buffer.from(signatureB64Url, "base64url");
    if (signature.length === 0) return false;
    if (alg === "RS256") {
      const verifier = createVerify("RSA-SHA256");
      verifier.update(signingInput);
      verifier.end();
      return verifier.verify(publicKey, signature);
    }
    // ES256: raw JOSE (r||s) signature encoding.
    const verifier = createVerify("SHA256");
    verifier.update(signingInput);
    verifier.end();
    return verifier.verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    return false;
  }
}

/**
 * Verify a provider-resolve assertion. Returns the typed claims on success, or a
 * fail-closed `{ ok: false, reason }` for the caller to map to `ASSERTION_INVALID`.
 * The `reason` is for internal diagnostics only — it is NEVER returned to the
 * caller (the route emits a fixed, field-free error body).
 */
export function verifyProviderResolveAssertion(
  token: string | undefined | null,
  options: AssertionVerifierOptions = {},
): AssertionVerifyResult {
  if (!token || typeof token !== "string") return { ok: false, reason: "missing" };

  const keys = options.keys ?? loadKeysFromEnv();
  if (keys.length === 0) return { ok: false, reason: "no-verification-key" };

  const expectedTyp = options.expectedTyp ?? ASSERTION_TYP;
  const expectedAud = options.expectedAud ?? ASSERTION_AUD;
  const expectedAction = options.expectedAction ?? ASSERTION_ACTION;
  const expectedIss = options.expectedIss ?? process.env.PHANTOM_PROVIDER_ASSERTION_ISSUER?.trim();
  const maxFuture = options.maxExpFutureSeconds ?? MAX_EXP_FUTURE_SECONDS;
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [headerB64, payloadB64, signatureB64] = parts;

  const header = decodeSegment(headerB64);
  if (!header) return { ok: false, reason: "bad-header" };
  const alg = header.alg;
  if (alg !== "RS256" && alg !== "ES256") return { ok: false, reason: "bad-alg" };
  if (header.typ !== expectedTyp) return { ok: false, reason: "bad-typ" };
  const headerKid = typeof header.kid === "string" ? header.kid : undefined;

  const selected = selectKey(keys, headerKid);
  if (!selected) return { ok: false, reason: "no-matching-kid" };
  const selectedAlg: AssertionAlg = selected.alg ?? "RS256";
  // The header alg must match the key's declared alg — no alg confusion.
  if (alg !== selectedAlg) return { ok: false, reason: "alg-mismatch" };

  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey(selected.pem);
  } catch {
    return { ok: false, reason: "bad-public-key" };
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  if (!verifySignature(selectedAlg, publicKey, signingInput, signatureB64)) {
    return { ok: false, reason: "bad-signature" };
  }

  const payload = decodeSegment(payloadB64);
  if (!payload) return { ok: false, reason: "bad-payload" };

  if (payload.aud !== expectedAud) return { ok: false, reason: "bad-aud" };
  if (payload.action !== expectedAction) return { ok: false, reason: "bad-action" };
  // Issuer pinning. When required (broker routes / production) a MISSING issuer
  // config fails closed — never silently accepts an unpinned issuer.
  if (options.requireIssuer && !expectedIss) {
    return { ok: false, reason: "issuer-not-configured" };
  }
  if (expectedIss && payload.iss !== expectedIss) return { ok: false, reason: "bad-iss" };

  const exp = typeof payload.exp === "number" ? payload.exp : null;
  const iat = typeof payload.iat === "number" ? payload.iat : null;
  if (exp === null || iat === null) return { ok: false, reason: "missing-exp-iat" };
  const now = nowSeconds();
  if (exp <= now) return { ok: false, reason: "expired" };
  if (exp > now + maxFuture) return { ok: false, reason: "exp-too-far-future" };

  const str = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;

  const executionId = str(payload.executionId);
  const attemptId = str(payload.attemptId);
  const companyId = str(payload.companyId);
  const credentialRefIntegrationId = str(payload.credentialRefIntegrationId);
  const jti = str(payload.jti);
  const iss = str(payload.iss);
  if (
    !executionId ||
    !attemptId ||
    !companyId ||
    !credentialRefIntegrationId ||
    !jti ||
    !iss
  ) {
    return { ok: false, reason: "missing-claim" };
  }

  return {
    ok: true,
    claims: {
      executionId,
      attemptId,
      companyId,
      credentialRefIntegrationId,
      jti,
      iat,
      exp,
      aud: expectedAud,
      iss,
      action: expectedAction,
    },
  };
}
