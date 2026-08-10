/**
 * Test key material for the two authorization layers seam 1 defends.
 *
 * ── LAYER 2 (assertion) — REAL asymmetric crypto, NOT a stub ──────────────────
 * The design (§7) requires the execution-bound assertion to be ASYMMETRICALLY
 * signed: Phantom holds the private key, Paperclip verifies with the public key
 * (via `kid`/JWKS) and never holds signing power. This module generates a REAL
 * P-256 (ES256) or RSA (RS256) key pair with node:crypto and GENUINELY signs the
 * assertion JWT — the exact bytes Paperclip's `provider-assertion-verifier`
 * checks. Only the *identity of the signer* is substituted (this harness stands
 * in for the Phantom control-plane minter); the signature itself is real. This
 * mirrors the auth-plane acceptance harness's device-key substitution.
 *
 * ES256 is emitted with `dsaEncoding: "ieee-p1363"` (raw JOSE r||s, 64 bytes) —
 * matching the verifier's `createVerify("SHA256", { dsaEncoding: "ieee-p1363" })`.
 *
 * ── LAYER 1 (service credential) — an independent random secret ───────────────
 * Generated separately from the assertion key so that leaking one layer never
 * exposes the other (design §7). This goes into `PROXY_INTERNAL_SERVICE_KEYS`.
 */

import { createSign, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  ASSERTION_ACTION,
  ASSERTION_AUD,
  ASSERTION_MAX_EXP_FUTURE_SECONDS,
  ASSERTION_RECOMMENDED_TTL_SECONDS,
  ASSERTION_TYP,
  type AssertionAlg,
  type ProviderResolveAssertionClaims,
  type ProviderResolveAssertionHeader,
} from "../contract.js";

export interface AssertionKeyPair {
  alg: AssertionAlg;
  kid: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

/** Generate a REAL asymmetric key pair for the execution-bound assertion. */
export function generateAssertionKeyPair(alg: AssertionAlg = "ES256"): AssertionKeyPair {
  const kid = `seam1-assert-${randomBytes(4).toString("hex")}`;
  if (alg === "ES256") {
    const { publicKey, privateKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    return { alg, kid, publicKeyPem: publicKey, privateKeyPem: privateKey };
  }
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { alg, kid, publicKeyPem: publicKey, privateKeyPem: privateKey };
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

export interface AssertionClaimOverrides extends Partial<ProviderResolveAssertionClaims> {
  /** Seconds from now for exp (default = recommended 60s; capped at 120s by the verifier). */
  ttlSeconds?: number;
  /** Skew iat/exp into the past to exercise the expiry gate. */
  nowSeconds?: number;
}

export interface RequiredAssertionBinding {
  executionId: string;
  attemptId: string;
  companyId: string;
  agentId: string;
  runId: string;
  credentialRefIntegrationId: string;
  issuer: string;
}

/**
 * Build the assertion claim set from the frozen binding. Overrides let the
 * adversarial matrix produce tampered/foreign/expired/replayed assertions from
 * the same signing helper (the SIGNATURE stays real; only the CLAIMS change).
 */
export function buildAssertionClaims(
  binding: RequiredAssertionBinding,
  overrides: AssertionClaimOverrides = {},
): ProviderResolveAssertionClaims {
  const now = overrides.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = Math.min(overrides.ttlSeconds ?? ASSERTION_RECOMMENDED_TTL_SECONDS, ASSERTION_MAX_EXP_FUTURE_SECONDS);
  return {
    aud: ASSERTION_AUD,
    iss: binding.issuer,
    action: ASSERTION_ACTION,
    executionId: binding.executionId,
    attemptId: binding.attemptId,
    companyId: binding.companyId,
    agentId: binding.agentId,
    runId: binding.runId,
    credentialRefIntegrationId: binding.credentialRefIntegrationId,
    jti: `jti-${randomUUID()}`,
    iat: now,
    exp: now + ttl,
    ...overrides,
  };
}

export interface SignAssertionOptions {
  /** Force a mismatched header.alg to exercise alg-confusion rejection. */
  headerAlgOverride?: AssertionAlg;
  /** Omit the kid to exercise kid-scoped key selection. */
  omitKid?: boolean;
  /** Force a header.kid that Paperclip does not advertise (kid-rotation rejection). */
  headerKidOverride?: string;
  /** Force a wrong header.typ to exercise the dedicated-type gate. */
  headerTypOverride?: string;
  /** Corrupt the signature (bit-flip) to exercise tamper rejection. */
  tamperSignature?: boolean;
}

/**
 * GENUINELY sign a compact JWS assertion with the harness's private key. The
 * output is the exact `x-phantom-execution-assertion` header value Paperclip's
 * verifier parses. Returns the compact token AND the claims (so the caller can
 * assert what it minted).
 */
export function signAssertion(
  keys: AssertionKeyPair,
  claims: ProviderResolveAssertionClaims,
  options: SignAssertionOptions = {},
): { token: string; claims: ProviderResolveAssertionClaims } {
  const header: ProviderResolveAssertionHeader = {
    alg: options.headerAlgOverride ?? keys.alg,
    typ: (options.headerTypOverride ?? ASSERTION_TYP) as typeof ASSERTION_TYP,
    ...(options.omitKid ? {} : { kid: options.headerKidOverride ?? keys.kid }),
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;

  let signature: Buffer;
  if (keys.alg === "ES256") {
    const signer = createSign("SHA256");
    signer.update(signingInput);
    signer.end();
    // Raw JOSE r||s (matches the verifier's dsaEncoding: "ieee-p1363").
    signature = signer.sign({ key: keys.privateKeyPem, dsaEncoding: "ieee-p1363" });
  } else {
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    signature = signer.sign(keys.privateKeyPem);
  }
  if (options.tamperSignature && signature.length > 0) {
    signature = Buffer.from(signature);
    signature[0] = signature[0] ^ 0xff;
  }
  return { token: `${signingInput}.${base64url(signature)}`, claims };
}

/** A random, independently-managed service credential for Layer 1. */
export function generateServiceKey(): string {
  return `svc-${randomBytes(24).toString("hex")}`;
}
