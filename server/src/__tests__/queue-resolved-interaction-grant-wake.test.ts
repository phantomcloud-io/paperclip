import { describe, expect, it, vi } from "vitest";
import { queueResolvedInteractionContinuationWakeup } from "../routes/issues.js";

/**
 * WHY: browser-access historically defaulted continuationPolicy=none. Face ID
 * Accept still persisted hydrationGrant + reassigned to Proxy, but this
 * queue skipped wake → stranded Grant C path (Accept 200, no Nest spend).
 */
describe("queueResolvedInteractionContinuationWakeup grant force-wake", () => {
  const grant = {
    grantId: "11111111-1111-4111-8111-111111111111",
    issuer: "paperclip" as const,
    deviceId: "device-1",
    profileId: "default-v1",
    siteBindingIds: ["site-drive-google-com"],
    host: "drive.google.com",
    companyId: "22222222-2222-4222-8222-222222222222",
    projectId: null,
    allowedRuntimeRegion: null,
    allowedCapabilities: ["navigate"],
    issuedAt: "2026-08-04T00:00:00.000Z",
    notBefore: "2026-08-04T00:00:00.000Z",
    expiresAt: "2026-08-11T00:00:00.000Z",
    maxActivations: null,
    policyVersion: 1,
    nonce: "nonce-1",
    signature: "c2lnbmF0dXJl",
    applicationClientId: "app-client",
    browserRuntimeId: "runtime-1",
    executionId: null,
    allowedOperation: "hydrate_profile",
    issuerMac: "test-issuer-mac",
  };

  it("skips wake when continuationPolicy is none and no grant", () => {
    const wakeup = vi.fn(async () => undefined);
    queueResolvedInteractionContinuationWakeup({
      heartbeat: { wakeup } as never,
      issue: { id: "issue-1", assigneeAgentId: "agent-1", status: "todo" },
      interaction: {
        id: "interaction-1",
        kind: "request_confirmation",
        status: "accepted",
        continuationPolicy: "none",
        result: { version: 1, outcome: "accepted" },
      },
      actor: { actorType: "user", actorId: "board-1" },
      source: "test",
    });
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("wakes with browser_takeover_grant_issued when grant present even if policy is none", () => {
    const wakeup = vi.fn(async () => undefined);
    queueResolvedInteractionContinuationWakeup({
      heartbeat: { wakeup } as never,
      issue: { id: "issue-1", assigneeAgentId: "agent-1", status: "todo" },
      interaction: {
        id: "interaction-1",
        kind: "request_confirmation",
        status: "accepted",
        continuationPolicy: "none",
        result: {
          version: 1,
          outcome: "accepted",
          hydrationGrant: grant,
        },
      },
      actor: { actorType: "user", actorId: "board-1" },
      source: "plugin.issue.interaction.accept",
    });

    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledWith(
      "agent-1",
      expect.objectContaining({
        contextSnapshot: expect.objectContaining({
          wakeReason: "browser_takeover_grant_issued",
          hydrationGrant: expect.objectContaining({
            grantId: "11111111-1111-4111-8111-111111111111",
          }),
        }),
      }),
    );
  });

  it("carries the SEC-DEC-712 type/v pair through the wake parse (schema must not strip MAC-bound fields)", () => {
    // readHydrationGrantForWake re-parses the persisted grant with
    // hydrationGrantSchema (zod strip mode). If type/v were stripped here,
    // the forwarded grant would lack fields the issuerMac covers — every
    // flag-ON grant would fail Nest MAC verification.
    const wakeup = vi.fn(async () => undefined);
    queueResolvedInteractionContinuationWakeup({
      heartbeat: { wakeup } as never,
      issue: { id: "issue-1", assigneeAgentId: "agent-1", status: "todo" },
      interaction: {
        id: "interaction-1",
        kind: "request_confirmation",
        status: "accepted",
        continuationPolicy: "none",
        result: {
          version: 1,
          outcome: "accepted",
          hydrationGrant: { ...grant, type: "hydration", v: 1 },
        },
      },
      actor: { actorType: "user", actorId: "board-1" },
      source: "plugin.issue.interaction.accept",
    });

    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledWith(
      "agent-1",
      expect.objectContaining({
        contextSnapshot: expect.objectContaining({
          wakeReason: "browser_takeover_grant_issued",
          hydrationGrant: expect.objectContaining({
            grantId: "11111111-1111-4111-8111-111111111111",
            type: "hydration",
            v: 1,
          }),
        }),
      }),
    );
  });
});
