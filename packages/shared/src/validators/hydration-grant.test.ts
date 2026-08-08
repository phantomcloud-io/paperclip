import { describe, expect, it } from "vitest";
import { hydrationGrantSchema } from "./hydration-grant.js";

/**
 * SEC-DEC-712: this schema sits on the persist (issue-thread-interactions
 * accept) and wake-forward (phantom-run-metadata) path of an issued
 * HydrationGrant, and z.object() strips undeclared keys — so `type`/`v`
 * passthrough here is load-bearing: stripping an emitted pair would remove it
 * from the forwarded payload while it remains inside the issuerMac bytes,
 * failing Nest MAC verification for every flag-ON grant.
 */
const baseGrant = {
  grantId: "3f1d2c4b-0000-4000-8000-000000000001",
  issuer: "paperclip",
  deviceId: "device-1",
  profileId: "profile-1",
  siteBindingIds: ["binding-a"],
  companyId: "6e08c8a2-1b8f-4a44-9d3e-2f4b7a0c9d11",
  projectId: null,
  allowedRuntimeRegion: null,
  allowedCapabilities: ["navigate"],
  issuedAt: "2026-07-23T00:00:00.000Z",
  notBefore: "2026-07-23T00:00:00.000Z",
  expiresAt: "2026-07-30T00:00:00.000Z",
  maxActivations: null,
  policyVersion: 1,
  nonce: "nonce-1",
  signature: "device-signature",
  applicationClientId: "app-client",
  browserRuntimeId: "runtime-1",
  executionId: null,
  allowedOperation: "hydrate_profile",
  issuerMac: "issuer-mac",
};

describe("hydrationGrantSchema type/v discriminator (SEC-DEC-712)", () => {
  it("preserves an emitted type/v pair through parse (persist/forward path must not strip MAC-bound fields)", () => {
    const parsed = hydrationGrantSchema.safeParse({ ...baseGrant, type: "hydration", v: 1 });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.type).toBe("hydration");
    expect(parsed.data.v).toBe(1);
  });

  it("still accepts pre-discriminator grants without the pair, and does not invent it", () => {
    const parsed = hydrationGrantSchema.safeParse(baseGrant);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.type).toBeUndefined();
    expect(parsed.data.v).toBeUndefined();
    // The forwarded JSON must stay byte-free of the pair for legacy grants.
    expect(JSON.stringify(parsed.data)).not.toContain('"type"');
  });

  it("rejects type values outside the enum (fail closed, mirrors Nest parse)", () => {
    expect(hydrationGrantSchema.safeParse({ ...baseGrant, type: "browser", v: 1 }).success).toBe(false);
  });

  it("rejects non-integer v", () => {
    expect(hydrationGrantSchema.safeParse({ ...baseGrant, type: "hydration", v: 1.5 }).success).toBe(false);
  });
});
