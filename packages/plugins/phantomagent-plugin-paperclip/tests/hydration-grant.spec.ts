import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildHydrationGrant,
  canonicalizeHydrationGrantForIssuerMac,
  canonicalizeHydrationGrantRequest,
  computeIssuerMac,
  HYDRATION_GRANT_ALLOWED_OPERATION_HYDRATE_PROFILE,
  isGrantTypeEmitEnabled,
  PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV,
  verifyAndBuildHydrationGrant,
  verifyDeviceSignature,
  type HydrationGrant,
  type HydrationGrantRequest,
} from "../src/hydration-grant.js";

const HMAC_KEY = "test-paperclip-hydration-grant-hmac-key";

function generateDeviceKeypair() {
  return generateKeyPairSync("ec", {
    namedCurve: "P-256",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function signRequest(request: HydrationGrantRequest, privateKeyPem: string): string {
  const canonical = canonicalizeHydrationGrantRequest(request);
  const signature = cryptoSign("sha256", Buffer.from(canonical, "utf8"), privateKeyPem);
  return signature.toString("base64");
}

function baseRequest(overrides: Partial<HydrationGrantRequest> = {}): HydrationGrantRequest {
  return {
    interactionId: "interaction-1",
    profileId: "profile-1",
    siteBindingIds: ["binding-a", "binding-b"],
    allowedRuntimeRegion: "us-east-1",
    allowedCapabilities: ["navigate", "fill_form"],
    nonce: "nonce-1",
    signedAt: "2026-07-23T00:00:00.000Z",
    ...overrides,
  };
}

const freezeDefaults = {
  applicationClientId: "app-client",
  browserRuntimeId: "runtime-1",
  executionId: null as string | null,
  allowedOperation: HYDRATION_GRANT_ALLOWED_OPERATION_HYDRATE_PROFILE,
  hmacKey: HMAC_KEY,
};

describe("verifyDeviceSignature", () => {
  it("round-trips a real P-256 sign/verify", () => {
    const { publicKey, privateKey } = generateDeviceKeypair();
    const request = baseRequest();
    const signature = signRequest(request, privateKey);

    expect(verifyDeviceSignature(request, signature, publicKey)).toBe(true);
  });

  it("is order-independent for siteBindingIds/allowedCapabilities (they're sets, not ordered lists)", () => {
    const { publicKey, privateKey } = generateDeviceKeypair();
    const request = baseRequest({ siteBindingIds: ["binding-a", "binding-b"], allowedCapabilities: ["navigate", "fill_form"] });
    const signature = signRequest(request, privateKey);

    const reordered = baseRequest({ siteBindingIds: ["binding-b", "binding-a"], allowedCapabilities: ["fill_form", "navigate"] });
    expect(verifyDeviceSignature(reordered, signature, publicKey)).toBe(true);
  });

  it("rejects a signature after any field is tampered with", () => {
    const { publicKey, privateKey } = generateDeviceKeypair();
    const request = baseRequest();
    const signature = signRequest(request, privateKey);

    const tampered = baseRequest({ profileId: "a-different-profile" });
    expect(verifyDeviceSignature(tampered, signature, publicKey)).toBe(false);
  });

  it("rejects a signature verified against the wrong device's public key", () => {
    const deviceA = generateDeviceKeypair();
    const deviceB = generateDeviceKeypair();
    const request = baseRequest();
    const signature = signRequest(request, deviceA.privateKey);

    expect(verifyDeviceSignature(request, signature, deviceB.publicKey)).toBe(false);
  });

  it("fails closed on malformed key/signature input instead of throwing", () => {
    const request = baseRequest();
    expect(verifyDeviceSignature(request, "not-real-base64!!", "not a real PEM key")).toBe(false);
  });
});

describe("buildHydrationGrant", () => {
  const presented = {
    profileId: "profile-1",
    siteBindingIds: ["binding-a", "binding-b"],
    allowedRuntimeRegion: "us-east-1",
    allowedCapabilities: ["navigate", "fill_form"],
  };

  function build(overrides: Partial<Parameters<typeof buildHydrationGrant>[0]> = {}) {
    return buildHydrationGrant({
      request: baseRequest(),
      signature: "sig",
      deviceId: "device-1",
      companyId: "company-1",
      projectId: "project-1",
      presented,
      riskTier: "medium",
      policyVersion: 1,
      now: new Date("2026-07-23T00:00:00.000Z"),
      ...freezeDefaults,
      ...overrides,
    });
  }

  it("issues a grant scoped to exactly what was presented and signed, with freeze claims + issuerMac", () => {
    const result = build();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.grant).toMatchObject({
      issuer: "paperclip",
      deviceId: "device-1",
      profileId: "profile-1",
      siteBindingIds: ["binding-a", "binding-b"],
      companyId: "company-1",
      projectId: "project-1",
      allowedRuntimeRegion: "us-east-1",
      allowedCapabilities: ["navigate", "fill_form"],
      policyVersion: 1,
      nonce: "nonce-1",
      signature: "sig",
      applicationClientId: "app-client",
      browserRuntimeId: "runtime-1",
      executionId: null,
      allowedOperation: "hydrate_profile",
    });
    expect(result.grant.host).toBeUndefined();
    expect(result.grant.grantId).toBeTruthy();
    expect(result.grant.issuerMac).toBeTruthy();
    const { issuerMac: _m, signature: _s, ...unsigned } = result.grant;
    void _m;
    void _s;
    expect(result.grant.issuerMac).toBe(computeIssuerMac(unsigned, HMAC_KEY));
  });

  it("stamps claims.host into grant + issuerMac when presented host is drive.google.com", () => {
    const result = build({
      presented: {
        ...presented,
        siteBindingIds: ["site-drive-google-com"],
        host: "https://Drive.Google.com/u/0",
      },
      request: baseRequest({ siteBindingIds: ["site-drive-google-com"] }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.grant.host).toBe("drive.google.com");
    expect(result.grant.siteBindingIds).toEqual(["site-drive-google-com"]);
    expect(result.grant.siteBindingIds).not.toContain("google-web");
    const { issuerMac, signature: _s, ...unsigned } = result.grant;
    void _s;
    expect(issuerMac).toBe(computeIssuerMac(unsigned, HMAC_KEY));
    const canonical = canonicalizeHydrationGrantForIssuerMac(unsigned);
    expect(canonical).toContain('"host":"drive.google.com"');
    expect(canonical.indexOf('"grantId"')).toBeLessThan(canonical.indexOf('"host"'));
    expect(canonical.indexOf('"host"')).toBeLessThan(canonical.indexOf('"issuedAt"'));
    // Tampering host must invalidate MAC (Gate C allowlist seed).
    expect(computeIssuerMac({ ...unsigned, host: "evil.example" }, HMAC_KEY)).not.toBe(issuerMac);
  });

  it("omits host from issuerMac bytes when presented has no host (backward compat)", () => {
    const result = build();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { issuerMac: _m, signature: _s, ...unsigned } = result.grant;
    void _m;
    void _s;
    const canonical = canonicalizeHydrationGrantForIssuerMac(unsigned);
    expect(canonical).not.toContain('"host"');
    expect(result.grant.issuerMac).toBe(computeIssuerMac(unsigned, HMAC_KEY));
  });

  it("rejects invalid presented host", () => {
    const result = build({ presented: { ...presented, host: "not a host" } });
    expect(result.ok).toBe(false);
  });

  it("does not require google-web as a binding dependency", () => {
    const result = build({
      presented: {
        profileId: "profile-1",
        siteBindingIds: ["site-drive-google-com"],
        allowedRuntimeRegion: null,
        allowedCapabilities: ["navigate"],
        host: "drive.google.com",
      },
      request: baseRequest({
        siteBindingIds: ["site-drive-google-com"],
        allowedCapabilities: ["navigate"],
        allowedRuntimeRegion: null,
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.grant.host).toBe("drive.google.com");
    expect(JSON.stringify(result.grant)).not.toContain("google-web");
  });

  it("rejects missing applicationClientId (ownership / freeze fail-closed)", () => {
    const result = build({ applicationClientId: "   " });
    expect(result.ok).toBe(false);
  });

  it("rejects missing hmac key", () => {
    const result = build({ hmacKey: "" });
    expect(result.ok).toBe(false);
  });

  it("rejects when neither browserRuntimeId nor executionId is provided", () => {
    const result = build({ browserRuntimeId: null, executionId: null });
    expect(result.ok).toBe(false);
  });

  it("allows executionId alone as the runtime subject", () => {
    const result = build({ browserRuntimeId: null, executionId: "exec-1" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.grant.executionId).toBe("exec-1");
    expect(result.grant.browserRuntimeId).toBeNull();
  });

  it("invalidates issuerMac when applicationClientId is tampered after issue (ownership negative)", () => {
    const result = build();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { issuerMac, signature: _s, ...unsigned } = result.grant;
    void _s;
    const tampered = { ...unsigned, applicationClientId: "other-app" };
    expect(computeIssuerMac(tampered, HMAC_KEY)).not.toBe(issuerMac);
    expect(computeIssuerMac(unsigned, HMAC_KEY)).toBe(issuerMac);
  });

  it("canonicalize key order matches Nest Phase 2 contract (stable JSON keys)", () => {
    const result = build();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { issuerMac: _m, signature: _s, ...unsigned } = result.grant;
    void _m;
    void _s;
    const canonical = canonicalizeHydrationGrantForIssuerMac(unsigned);
    expect(canonical).toContain('"allowedOperation":"hydrate_profile"');
    expect(canonical).toContain('"applicationClientId":"app-client"');
    // Key order: allowedCapabilities before allowedOperation (Nest contract).
    expect(canonical.indexOf('"allowedCapabilities"')).toBeLessThan(canonical.indexOf('"allowedOperation"'));
    expect(canonical.indexOf('"applicationClientId"')).toBeLessThan(canonical.indexOf('"browserRuntimeId"'));
  });

  it("canonicalize inserts host alphabetically after grantId when present (Nest omit-when-absent)", () => {
    const result = build({
      presented: {
        ...presented,
        siteBindingIds: ["site-drive-google-com"],
        host: "drive.google.com",
      },
      request: baseRequest({ siteBindingIds: ["site-drive-google-com"] }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { issuerMac: _m, signature: _s, ...unsigned } = result.grant;
    void _m;
    void _s;
    const canonical = canonicalizeHydrationGrantForIssuerMac(unsigned);
    const grantIdIdx = canonical.indexOf('"grantId"');
    const hostIdx = canonical.indexOf('"host"');
    const issuedAtIdx = canonical.indexOf('"issuedAt"');
    expect(grantIdIdx).toBeGreaterThan(-1);
    expect(hostIdx).toBeGreaterThan(grantIdIdx);
    expect(issuedAtIdx).toBeGreaterThan(hostIdx);
  });

  it("rejects a profileId that doesn't match what was presented", () => {
    const result = build({ request: baseRequest({ profileId: "a-different-profile" }) });
    expect(result.ok).toBe(false);
  });

  it("rejects siteBindingIds that exceed what was presented", () => {
    const result = build({ request: baseRequest({ siteBindingIds: ["binding-a", "binding-b", "binding-c-not-presented"] }) });
    expect(result.ok).toBe(false);
  });

  it("rejects an empty siteBindingIds", () => {
    const result = build({ request: baseRequest({ siteBindingIds: [] }) });
    expect(result.ok).toBe(false);
  });

  it("rejects allowedCapabilities that exceed what was presented", () => {
    const result = build({ request: baseRequest({ allowedCapabilities: ["navigate", "delete_account"] }) });
    expect(result.ok).toBe(false);
  });

  it("rejects empty allowedCapabilities (Nest run-task spend requires non-empty)", () => {
    const result = build({ request: baseRequest({ allowedCapabilities: [] }) });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/non-empty/i);
    }
  });

  it("rejects an allowedRuntimeRegion that doesn't match what was presented", () => {
    const result = build({ request: baseRequest({ allowedRuntimeRegion: "eu-west-1" }) });
    expect(result.ok).toBe(false);
  });

  it("rejects a null allowedRuntimeRegion when a specific region was presented (null means unbounded, which is broader, not narrower)", () => {
    const result = build({ request: baseRequest({ allowedRuntimeRegion: null }) });
    expect(result.ok).toBe(false);
  });

  it("allows a specific allowedRuntimeRegion when the presented scope had no region restriction at all", () => {
    const result = build({
      request: baseRequest({ allowedRuntimeRegion: "us-east-1" }),
      presented: { ...presented, allowedRuntimeRegion: null },
    });
    expect(result.ok).toBe(true);
  });

  it("allows a narrower request than what was presented (subset is fine)", () => {
    const result = build({ request: baseRequest({ siteBindingIds: ["binding-a"], allowedCapabilities: ["navigate"] }) });
    expect(result.ok).toBe(true);
  });

  it.each([
    ["low", 14 * 24 * 60 * 60 * 1000, null],
    ["medium", 7 * 24 * 60 * 60 * 1000, null],
    ["high", 4 * 60 * 60 * 1000, 1],
  ] as const)("applies the %s risk-tier validity policy", (riskTier, expectedDurationMs, expectedMaxActivations) => {
    const now = new Date("2026-07-23T00:00:00.000Z");
    const result = build({ riskTier, now });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(new Date(result.grant.expiresAt).getTime() - now.getTime()).toBe(expectedDurationMs);
    expect(result.grant.maxActivations).toBe(expectedMaxActivations);
  });
});

describe("verifyAndBuildHydrationGrant", () => {
  const presented = {
    profileId: "profile-1",
    siteBindingIds: ["binding-a", "binding-b"],
    allowedRuntimeRegion: "us-east-1",
    allowedCapabilities: ["navigate", "fill_form"],
  };

  it("issues a grant when the signature is valid and the request is in scope", () => {
    const { publicKey, privateKey } = generateDeviceKeypair();
    const request = baseRequest();
    const signature = signRequest(request, privateKey);

    const result = verifyAndBuildHydrationGrant({
      request,
      signature,
      publicKeyPem: publicKey,
      deviceId: "device-1",
      companyId: "company-1",
      projectId: null,
      presented,
      riskTier: "medium",
      policyVersion: 1,
      ...freezeDefaults,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.grant.issuerMac).toBeTruthy();
    expect(result.grant.applicationClientId).toBe("app-client");
  });

  it("reports invalid_signature (not scope_exceeded) for a bad signature, even when the request itself is in scope", () => {
    const { publicKey } = generateDeviceKeypair();
    const wrongSigner = generateDeviceKeypair();
    const request = baseRequest();
    const signature = signRequest(request, wrongSigner.privateKey);

    const result = verifyAndBuildHydrationGrant({
      request,
      signature,
      publicKeyPem: publicKey,
      deviceId: "device-1",
      companyId: "company-1",
      projectId: null,
      presented,
      riskTier: "medium",
      policyVersion: 1,
      ...freezeDefaults,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_signature");
  });

  it("never reaches scope checking (never returns a grant) when the signature is invalid, even for an over-scoped request", () => {
    const { publicKey } = generateDeviceKeypair();
    const wrongSigner = generateDeviceKeypair();
    // Both bad signature AND over-scoped -- must report invalid_signature,
    // proving verification runs (and short-circuits) before scope checking.
    const request = baseRequest({ siteBindingIds: ["binding-a", "binding-b", "binding-not-presented"] });
    const signature = signRequest(request, wrongSigner.privateKey);

    const result = verifyAndBuildHydrationGrant({
      request,
      signature,
      publicKeyPem: publicKey,
      deviceId: "device-1",
      companyId: "company-1",
      projectId: null,
      presented,
      riskTier: "medium",
      policyVersion: 1,
      ...freezeDefaults,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_signature");
  });

  it("reports scope_exceeded for a validly signed but over-scoped request", () => {
    const { publicKey, privateKey } = generateDeviceKeypair();
    const request = baseRequest({ siteBindingIds: ["binding-a", "binding-b", "binding-not-presented"] });
    const signature = signRequest(request, privateKey);

    const result = verifyAndBuildHydrationGrant({
      request,
      signature,
      publicKeyPem: publicKey,
      deviceId: "device-1",
      companyId: "company-1",
      projectId: null,
      presented,
      riskTier: "medium",
      policyVersion: 1,
      ...freezeDefaults,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("scope_exceeded");
  });

  it("reports issuer_misconfigured when freeze HMAC key is empty", () => {
    const { publicKey, privateKey } = generateDeviceKeypair();
    const request = baseRequest();
    const signature = signRequest(request, privateKey);

    const result = verifyAndBuildHydrationGrant({
      request,
      signature,
      publicKeyPem: publicKey,
      deviceId: "device-1",
      companyId: "company-1",
      projectId: null,
      presented,
      riskTier: "medium",
      policyVersion: 1,
      ...freezeDefaults,
      hmacKey: "",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("issuer_misconfigured");
  });
});

describe("SEC-DEC-712 grant type/version discriminator", () => {
  /**
   * Byte-compat fixtures recorded from the UNMODIFIED pre-discriminator
   * implementation (origin/main @ 022637032, before type/v support) by
   * executing the original canonicalizers + computeIssuerMac against exactly
   * the inputs below. The absent-pair path must reproduce these bytes
   * forever: signatures from today's phones and Phase 1-2 issuerMac bytes
   * verify against them (SEC-DEC-712 omit-when-absent compat).
   */
  const LEGACY_REQUEST_CANONICAL =
    '{"interactionId":"interaction-1","profileId":"profile-1","siteBindingIds":["binding-a","binding-b"],"allowedRuntimeRegion":"us-east-1","allowedCapabilities":["fill_form","navigate"],"nonce":"nonce-1","signedAt":"2026-07-23T00:00:00.000Z"}';
  const LEGACY_CLAIMS_CANONICAL =
    '{"allowedCapabilities":["fill_form","navigate"],"allowedOperation":"hydrate_profile","allowedRuntimeRegion":"us-east-1","applicationClientId":"app-client","browserRuntimeId":"runtime-1","companyId":"company-1","deviceId":"device-1","executionId":null,"expiresAt":"2026-07-30T00:00:00.000Z","grantId":"3f1d2c4b-0000-4000-8000-000000000001","issuedAt":"2026-07-23T00:00:00.000Z","issuer":"paperclip","maxActivations":null,"nonce":"nonce-1","notBefore":"2026-07-23T00:00:00.000Z","policyVersion":1,"profileId":"profile-1","projectId":"project-1","siteBindingIds":["binding-a","binding-b"]}';
  const LEGACY_CLAIMS_MAC = "e_ieGelgU8cNWGidAATwxu4XpCc99wu1Gy2vmgLlQEQ";
  const LEGACY_CLAIMS_HOST_CANONICAL =
    '{"allowedCapabilities":["fill_form","navigate"],"allowedOperation":"hydrate_profile","allowedRuntimeRegion":"us-east-1","applicationClientId":"app-client","browserRuntimeId":"runtime-1","companyId":"company-1","deviceId":"device-1","executionId":null,"expiresAt":"2026-07-30T00:00:00.000Z","grantId":"3f1d2c4b-0000-4000-8000-000000000001","host":"drive.google.com","issuedAt":"2026-07-23T00:00:00.000Z","issuer":"paperclip","maxActivations":null,"nonce":"nonce-1","notBefore":"2026-07-23T00:00:00.000Z","policyVersion":1,"profileId":"profile-1","projectId":"project-1","siteBindingIds":["binding-a","binding-b"]}';
  const LEGACY_CLAIMS_HOST_MAC = "KWGAnDlf6ocYb_J-kz5yZF-gD5YWJ7nLGe5U0e-Gmu0";

  // Arrays deliberately unsorted so these fixtures also prove sorting is
  // still applied on the byte-compat path.
  const fixtureRequest: HydrationGrantRequest = {
    interactionId: "interaction-1",
    profileId: "profile-1",
    siteBindingIds: ["binding-b", "binding-a"],
    allowedRuntimeRegion: "us-east-1",
    allowedCapabilities: ["navigate", "fill_form"],
    nonce: "nonce-1",
    signedAt: "2026-07-23T00:00:00.000Z",
  };

  const fixtureClaims: Omit<HydrationGrant, "issuerMac" | "signature"> = {
    grantId: "3f1d2c4b-0000-4000-8000-000000000001",
    issuer: "paperclip",
    deviceId: "device-1",
    profileId: "profile-1",
    siteBindingIds: ["binding-b", "binding-a"],
    companyId: "company-1",
    projectId: "project-1",
    allowedRuntimeRegion: "us-east-1",
    allowedCapabilities: ["navigate", "fill_form"],
    issuedAt: "2026-07-23T00:00:00.000Z",
    notBefore: "2026-07-23T00:00:00.000Z",
    expiresAt: "2026-07-30T00:00:00.000Z",
    maxActivations: null,
    policyVersion: 1,
    nonce: "nonce-1",
    applicationClientId: "app-client",
    browserRuntimeId: "runtime-1",
    executionId: null,
    allowedOperation: HYDRATION_GRANT_ALLOWED_OPERATION_HYDRATE_PROFILE,
  };

  describe("byte-compat when the pair is absent (today's phones / emit flag OFF)", () => {
    it("request canonicalizer reproduces the recorded pre-discriminator bytes exactly", () => {
      expect(canonicalizeHydrationGrantRequest(fixtureRequest)).toBe(LEGACY_REQUEST_CANONICAL);
    });

    it("claims canonicalizer + issuerMac reproduce the recorded pre-discriminator bytes exactly", () => {
      expect(canonicalizeHydrationGrantForIssuerMac(fixtureClaims)).toBe(LEGACY_CLAIMS_CANONICAL);
      expect(computeIssuerMac(fixtureClaims, HMAC_KEY)).toBe(LEGACY_CLAIMS_MAC);
    });

    it("claims canonicalizer with host reproduces the recorded pre-discriminator bytes exactly", () => {
      const claims = { ...fixtureClaims, host: "drive.google.com" };
      expect(canonicalizeHydrationGrantForIssuerMac(claims)).toBe(LEGACY_CLAIMS_HOST_CANONICAL);
      expect(computeIssuerMac(claims, HMAC_KEY)).toBe(LEGACY_CLAIMS_HOST_MAC);
    });
  });

  describe("canonicalizer placement when the pair is present", () => {
    it("request canonicalizer appends type then v after signedAt (declaration-order convention proxy-mobile PR-C must mirror)", () => {
      const canonical = canonicalizeHydrationGrantRequest({ ...fixtureRequest, type: "hydration", v: 1 });
      expect(canonical).toBe(`${LEGACY_REQUEST_CANONICAL.slice(0, -1)},"type":"hydration","v":1}`);
    });

    it("claims canonicalizer inserts type after siteBindingIds and v last (Nest issuerMac byte contract)", () => {
      const claims = { ...fixtureClaims, type: "hydration" as const, v: 1 };
      expect(canonicalizeHydrationGrantForIssuerMac(claims)).toBe(
        `${LEGACY_CLAIMS_CANONICAL.slice(0, -1)},"type":"hydration","v":1}`,
      );
      // The pair is genuinely MAC-bound — same claims, different MAC.
      expect(computeIssuerMac(claims, HMAC_KEY)).not.toBe(LEGACY_CLAIMS_MAC);
    });

    it("claims canonicalizer keeps host after grantId with type/v last when all are present", () => {
      const claims = { ...fixtureClaims, host: "drive.google.com", type: "hydration" as const, v: 1 };
      expect(canonicalizeHydrationGrantForIssuerMac(claims)).toBe(
        `${LEGACY_CLAIMS_HOST_CANONICAL.slice(0, -1)},"type":"hydration","v":1}`,
      );
    });
  });

  describe("device signature binds the pair (server-side mirror of PR-C's signed bytes)", () => {
    it("verifies a typed request and rejects a swapped or stripped pair", () => {
      const { publicKey, privateKey } = generateDeviceKeypair();
      const typed: HydrationGrantRequest = { ...fixtureRequest, type: "hydration", v: 1 };
      const signature = signRequest(typed, privateKey);

      expect(verifyDeviceSignature(typed, signature, publicKey)).toBe(true);
      // Swapping the class after signing must invalidate the signature.
      expect(verifyDeviceSignature({ ...typed, type: "federated_cred" }, signature, publicKey)).toBe(false);
      // Stripping the pair must invalidate the signature (it is inside the signed bytes).
      expect(verifyDeviceSignature(fixtureRequest, signature, publicKey)).toBe(false);
      // And a signature over untyped bytes never verifies a typed request.
      expect(verifyDeviceSignature(typed, signRequest(fixtureRequest, privateKey), publicKey)).toBe(false);
    });
  });

  describe("PAPERCLIP_GRANT_TYPE_EMIT_ENABLED parsing", () => {
    it("enables only on trimmed lowercase 'true' (whitespace tolerated deliberately; case variants stay OFF)", () => {
      expect(isGrantTypeEmitEnabled({})).toBe(false);
      expect(isGrantTypeEmitEnabled({ [PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV]: "true" })).toBe(true);
      expect(isGrantTypeEmitEnabled({ [PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV]: " true\n" })).toBe(true);
      for (const off of ["TRUE", "1", "yes", "false", ""]) {
        expect(isGrantTypeEmitEnabled({ [PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV]: off })).toBe(false);
      }
    });
  });

  describe("issuance emit flag + issuance-side class assertion", () => {
    const presented = {
      profileId: "profile-1",
      siteBindingIds: ["binding-a", "binding-b"],
      allowedRuntimeRegion: "us-east-1",
      allowedCapabilities: ["navigate", "fill_form"],
    };
    const EMIT_ON = { [PAPERCLIP_GRANT_TYPE_EMIT_ENABLED_ENV]: "true" };

    function build(overrides: Partial<Parameters<typeof buildHydrationGrant>[0]> = {}) {
      return buildHydrationGrant({
        request: baseRequest(),
        signature: "sig",
        deviceId: "device-1",
        companyId: "company-1",
        projectId: "project-1",
        presented,
        riskTier: "medium",
        policyVersion: 1,
        now: new Date("2026-07-23T00:00:00.000Z"),
        ...freezeDefaults,
        // Deterministic flag OFF regardless of ambient process.env.
        env: {},
        ...overrides,
      });
    }

    it("flag OFF (default): issued grant has no type/v key anywhere — bytes identical to pre-discriminator issuance", () => {
      const result = build();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect("type" in result.grant).toBe(false);
      expect("v" in result.grant).toBe(false);
      const { issuerMac, signature: _s, ...unsigned } = result.grant;
      void _s;
      const canonical = canonicalizeHydrationGrantForIssuerMac(unsigned);
      expect(canonical).not.toContain('"type"');
      expect(canonical).not.toContain('"v"');
      expect(issuerMac).toBe(computeIssuerMac(unsigned, HMAC_KEY));
    });

    it("flag ON: claims carry type=hydration v=1 and the pair is inside the issuerMac bytes", () => {
      const result = build({ env: EMIT_ON, request: baseRequest({ type: "hydration", v: 1 }) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.grant.type).toBe("hydration");
      expect(result.grant.v).toBe(1);
      const { issuerMac, signature: _s, ...unsigned } = result.grant;
      void _s;
      expect(issuerMac).toBe(computeIssuerMac(unsigned, HMAC_KEY));
      expect(canonicalizeHydrationGrantForIssuerMac(unsigned).endsWith(',"type":"hydration","v":1}')).toBe(true);
      // Stripping the pair must change the MAC — it is genuinely MAC-bound.
      const { type: _t, v: _v, ...stripped } = unsigned;
      void _t;
      void _v;
      expect(computeIssuerMac(stripped, HMAC_KEY)).not.toBe(issuerMac);
    });

    it("flag ON emits the claims pair even for an untyped (pre-PR-C) request — the grant class is the issuer's decision", () => {
      const result = build({ env: EMIT_ON });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.grant.type).toBe("hydration");
      expect(result.grant.v).toBe(1);
    });

    it("flag OFF with a typed hydration/v1 request issues successfully without copying the pair into claims", () => {
      const result = build({ request: baseRequest({ type: "hydration", v: 1 }) });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect("type" in result.grant).toBe(false);
      expect("v" in result.grant).toBe(false);
    });

    it.each(["federated_cred", "cli_cred"] as const)(
      "fails closed on a request signed for class %s — never issued as a hydration grant, regardless of flag state",
      (wrongClass) => {
        const flagOff = build({ request: baseRequest({ type: wrongClass, v: 1 }) });
        expect(flagOff.ok).toBe(false);
        if (!flagOff.ok) expect(flagOff.reason).toBe("grant_class_mismatch");
        const flagOn = build({ request: baseRequest({ type: wrongClass, v: 1 }), env: EMIT_ON });
        expect(flagOn.ok).toBe(false);
        if (!flagOn.ok) expect(flagOn.reason).toBe("grant_class_mismatch");
      },
    );

    it("fails closed on a broken pair (type without v, and v without type)", () => {
      const typeOnly = build({ request: baseRequest({ type: "hydration" }) });
      expect(typeOnly.ok).toBe(false);
      if (!typeOnly.ok) expect(typeOnly.reason).toBe("grant_class_mismatch");
      const vOnly = build({ request: baseRequest({ v: 1 }) });
      expect(vOnly.ok).toBe(false);
      if (!vOnly.ok) expect(vOnly.reason).toBe("grant_class_mismatch");
    });

    it("fails closed on an unsupported version (v=2)", () => {
      const result = build({ request: baseRequest({ type: "hydration", v: 2 }) });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("grant_class_mismatch");
    });

    it("verifyAndBuildHydrationGrant surfaces grant_class_mismatch for a genuinely signed wrong-class request", () => {
      const { publicKey, privateKey } = generateDeviceKeypair();
      const request = baseRequest({ type: "federated_cred", v: 1 });
      const signature = signRequest(request, privateKey);

      const result = verifyAndBuildHydrationGrant({
        request,
        signature,
        publicKeyPem: publicKey,
        deviceId: "device-1",
        companyId: "company-1",
        projectId: null,
        presented,
        riskTier: "medium",
        policyVersion: 1,
        ...freezeDefaults,
        env: {},
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("grant_class_mismatch");
    });
  });
});
