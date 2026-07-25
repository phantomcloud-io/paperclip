import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildHydrationGrant,
  canonicalizeHydrationGrantRequest,
  verifyAndBuildHydrationGrant,
  verifyDeviceSignature,
  type HydrationGrantRequest,
} from "../src/hydration-grant.js";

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
      ...overrides,
    });
  }

  it("issues a grant scoped to exactly what was presented and signed", () => {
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
    });
    expect(result.grant.grantId).toBeTruthy();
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
    });

    expect(result.ok).toBe(true);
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
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("scope_exceeded");
  });
});
