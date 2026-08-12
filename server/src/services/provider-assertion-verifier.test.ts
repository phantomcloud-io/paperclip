import { afterEach, describe, expect, it } from "vitest";
import { verifyProviderResolveAssertion } from "./provider-assertion-verifier.js";
import {
  buildAssertionClaims,
  generateAssertionKeyPair,
  signAssertion,
} from "../__tests__/acceptance/seam1/fixtures/keys.js";

/**
 * Production-configuration proof for issuer pinning: on the broker path issuer
 * pinning is MANDATORY (`requireIssuer`), so a missing issuer configuration must
 * FAIL CLOSED rather than silently accept an unpinned issuer.
 */
describe("provider-assertion-verifier — mandatory issuer pinning (requireIssuer)", () => {
  const keys = generateAssertionKeyPair("ES256");
  const ISSUER = "phantom-broker-prod";

  const binding = {
    executionId: "exec-1",
    attemptId: "attempt-1",
    companyId: "co-1",
    credentialRefIntegrationId: "int-1",
    issuer: ISSUER,
  };
  const token = () => signAssertion(keys, buildAssertionClaims(binding)).token;

  const savedIssuerEnv = process.env.PHANTOM_PROVIDER_ASSERTION_ISSUER;
  afterEach(() => {
    if (savedIssuerEnv === undefined) delete process.env.PHANTOM_PROVIDER_ASSERTION_ISSUER;
    else process.env.PHANTOM_PROVIDER_ASSERTION_ISSUER = savedIssuerEnv;
  });

  const verifierKeys = [{ pem: keys.publicKeyPem, kid: keys.kid, alg: keys.alg }];

  it("FAILS CLOSED when requireIssuer and no issuer is configured (env unset, no option)", () => {
    delete process.env.PHANTOM_PROVIDER_ASSERTION_ISSUER;
    const result = verifyProviderResolveAssertion(token(), {
      keys: verifierKeys,
      requireIssuer: true,
    });
    expect(result).toEqual({ ok: false, reason: "issuer-not-configured" });
  });

  it("passes when requireIssuer AND a matching issuer is configured", () => {
    const result = verifyProviderResolveAssertion(token(), {
      keys: verifierKeys,
      requireIssuer: true,
      expectedIss: ISSUER,
    });
    expect(result.ok).toBe(true);
  });

  it("FAILS CLOSED on an issuer mismatch even with requireIssuer configured", () => {
    const result = verifyProviderResolveAssertion(token(), {
      keys: verifierKeys,
      requireIssuer: true,
      expectedIss: "some-other-issuer",
    });
    expect(result).toEqual({ ok: false, reason: "bad-iss" });
  });

  it("honors the issuer from the PHANTOM_PROVIDER_ASSERTION_ISSUER env when required", () => {
    process.env.PHANTOM_PROVIDER_ASSERTION_ISSUER = ISSUER;
    const result = verifyProviderResolveAssertion(token(), {
      keys: verifierKeys,
      requireIssuer: true,
    });
    expect(result.ok).toBe(true);
  });

  it("legacy (requireIssuer unset) still skips the issuer check when unconfigured", () => {
    delete process.env.PHANTOM_PROVIDER_ASSERTION_ISSUER;
    const result = verifyProviderResolveAssertion(token(), { keys: verifierKeys });
    expect(result.ok).toBe(true); // preserved legacy behavior for the resolve endpoint
  });
});
