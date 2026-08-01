import { describe, expect, it } from "vitest";
import {
  COLLABORATION_REQUIRED_CODE,
  ENHANCED_MEMORY_REQUIRED_CODE,
  hasCollaborationCapability,
  hasEnhancedMemoryCapability,
} from "../services/proxy-collaboration-gate.js";

describe("hasCollaborationCapability (Phase 4)", () => {
  const now = new Date("2026-07-28T12:00:00.000Z");

  it("allows missing billing state (implicit trial)", () => {
    expect(hasCollaborationCapability(null, now)).toBe(true);
    expect(hasCollaborationCapability(undefined, now)).toBe(true);
  });

  it("allows billingExempt / Creator", () => {
    expect(
      hasCollaborationCapability(
        { subscriptionTier: "trial", trialEndsAt: "2020-01-01T00:00:00.000Z", billingExempt: true },
        now,
      ),
    ).toBe(true);
  });

  it("allows pro and power; denies basic", () => {
    expect(hasCollaborationCapability({ subscriptionTier: "basic" }, now)).toBe(false);
    expect(hasCollaborationCapability({ subscriptionTier: "pro" }, now)).toBe(true);
    expect(hasCollaborationCapability({ subscriptionTier: "power" }, now)).toBe(true);
  });

  it("allows active trial (full access includes Collaboration)", () => {
    expect(
      hasCollaborationCapability(
        {
          subscriptionTier: "trial",
          trialEndsAt: "2026-08-04T00:00:00.000Z",
          stripeStatus: null,
        },
        now,
      ),
    ).toBe(true);
    expect(
      hasCollaborationCapability(
        { subscriptionTier: "basic", stripeStatus: "trialing", trialEndsAt: "2026-08-04T00:00:00.000Z" },
        now,
      ),
    ).toBe(true);
  });

  it("denies expired trial (Personal)", () => {
    expect(
      hasCollaborationCapability(
        {
          subscriptionTier: "trial",
          trialEndsAt: "2026-07-20T00:00:00.000Z",
          stripeStatus: null,
        },
        now,
      ),
    ).toBe(false);
  });

  it("denies canceled / unpaid Stripe statuses", () => {
    expect(
      hasCollaborationCapability(
        { subscriptionTier: "trial", stripeStatus: "canceled", trialEndsAt: "2026-08-04T00:00:00.000Z" },
        now,
      ),
    ).toBe(false);
    expect(
      hasCollaborationCapability({ subscriptionTier: "basic", stripeStatus: "unpaid" }, now),
    ).toBe(false);
  });

  it("exports a stable client code", () => {
    expect(COLLABORATION_REQUIRED_CODE).toBe("collaboration_required");
  });
});

describe("hasEnhancedMemoryCapability", () => {
  const now = new Date("2026-07-28T12:00:00.000Z");

  it("allows missing billing state (implicit trial)", () => {
    expect(hasEnhancedMemoryCapability(null, now)).toBe(true);
    expect(hasEnhancedMemoryCapability(undefined, now)).toBe(true);
  });

  it("allows billingExempt / Creator", () => {
    expect(
      hasEnhancedMemoryCapability(
        { subscriptionTier: "basic", trialEndsAt: "2020-01-01T00:00:00.000Z", billingExempt: true },
        now,
      ),
    ).toBe(true);
  });

  it("allows pro and power", () => {
    expect(hasEnhancedMemoryCapability({ subscriptionTier: "pro" }, now)).toBe(true);
    expect(hasEnhancedMemoryCapability({ subscriptionTier: "power" }, now)).toBe(true);
  });

  it("denies basic (paid Personal)", () => {
    expect(hasEnhancedMemoryCapability({ subscriptionTier: "basic" }, now)).toBe(false);
  });

  it("allows active trial preview", () => {
    expect(
      hasEnhancedMemoryCapability(
        {
          subscriptionTier: "trial",
          trialEndsAt: "2026-08-04T00:00:00.000Z",
          stripeStatus: null,
        },
        now,
      ),
    ).toBe(true);
    expect(
      hasEnhancedMemoryCapability(
        { subscriptionTier: "basic", stripeStatus: "trialing", trialEndsAt: "2026-08-04T00:00:00.000Z" },
        now,
      ),
    ).toBe(true);
  });

  it("denies expired trial", () => {
    expect(
      hasEnhancedMemoryCapability(
        {
          subscriptionTier: "trial",
          trialEndsAt: "2026-07-20T00:00:00.000Z",
          stripeStatus: null,
        },
        now,
      ),
    ).toBe(false);
  });

  it("denies canceled / unpaid Stripe statuses", () => {
    expect(
      hasEnhancedMemoryCapability(
        { subscriptionTier: "pro", stripeStatus: "canceled", trialEndsAt: "2026-08-04T00:00:00.000Z" },
        now,
      ),
    ).toBe(false);
    expect(
      hasEnhancedMemoryCapability({ subscriptionTier: "power", stripeStatus: "unpaid" }, now),
    ).toBe(false);
  });

  it("exports a stable client code", () => {
    expect(ENHANCED_MEMORY_REQUIRED_CODE).toBe("enhanced_memory_required");
  });
});
