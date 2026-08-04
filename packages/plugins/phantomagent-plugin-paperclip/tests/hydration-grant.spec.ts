import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildHydrationGrant,
  canonicalizeHydrationGrantForIssuerMac,
  canonicalizeHydrationGrantRequest,
  computeIssuerMac,
  HYDRATION_GRANT_ALLOWED_OPERATION_HYDRATE_PROFILE,
  verifyAndBuildHydrationGrant,
  verifyDeviceSignature,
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
