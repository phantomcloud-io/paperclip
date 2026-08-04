import { describe, expect, it } from "vitest";
import {
  buildBrowserTakeoverInteractionCreate,
  createBrowserTakeoverRequestSchema,
} from "./browser-takeover-request.js";
import { deriveBrowserHydrationNotificationCategory } from "./constants.js";

describe("createBrowserTakeoverRequestSchema / buildBrowserTakeoverInteractionCreate", () => {
  const base = {
    siteLabel: "Company Drive",
    profileId: "profile-drive-demo",
    siteBindingIds: ["binding-drive"],
    hydrationReason: "SENSITIVE_ACTION_APPROVAL" as const,
    riskTier: "high" as const,
  };

  it("accepts a minimal need-access request and builds browser_takeover interaction", () => {
    const parsed = createBrowserTakeoverRequestSchema.parse(base);
    const interaction = buildBrowserTakeoverInteractionCreate(parsed);

    expect(interaction).toMatchObject({
      kind: "request_confirmation",
      continuationPolicy: "wake_assignee_on_accept",
      title: "Company Drive sign-in approval",
      payload: {
        version: 1,
        actionType: "browser_takeover",
        hydrationReason: "SENSITIVE_ACTION_APPROVAL",
        riskTier: "high",
        profileId: "profile-drive-demo",
        siteBindingIds: ["binding-drive"],
        siteLabel: "Company Drive",
        acceptLabel: "Approve",
        rejectLabel: "Deny",
      },
    });
    expect(interaction.payload.host).toBeUndefined();
    expect(interaction.payload.prompt).toContain("Company Drive");
    expect(
      deriveBrowserHydrationNotificationCategory(
        interaction.payload.hydrationReason!,
        interaction.payload.riskTier!,
      ),
    ).toBe("security_sensitive");
  });

  it("persists host on the interaction payload for Proxy Access Browser handoff", () => {
    const interaction = buildBrowserTakeoverInteractionCreate(
      createBrowserTakeoverRequestSchema.parse({
        ...base,
        siteLabel: "GoogleWeb",
        host: "www.google.com",
        siteBindingIds: ["google-web"],
        profileId: "default-v1",
      }),
    );

    expect(interaction.payload).toMatchObject({
      actionType: "browser_takeover",
      siteLabel: "GoogleWeb",
      host: "www.google.com",
      profileId: "default-v1",
      siteBindingIds: ["google-web"],
    });
  });

  it("honors explicit title, prompt, idempotencyKey, and capabilities", () => {
    const interaction = buildBrowserTakeoverInteractionCreate(
      createBrowserTakeoverRequestSchema.parse({
        ...base,
        title: "Drive access for VAN-1",
        prompt: "Please sign into Drive in Access Browser.",
        idempotencyKey: "run-1:browser-access:drive",
        allowedCapabilities: ["navigate", "fill_form"],
        allowedRuntimeRegion: "us-east-1",
      }),
    );

    expect(interaction.title).toBe("Drive access for VAN-1");
    expect(interaction.payload.prompt).toBe("Please sign into Drive in Access Browser.");
    expect(interaction.idempotencyKey).toBe("run-1:browser-access:drive");
    expect(interaction.payload.allowedCapabilities).toEqual(["navigate", "fill_form"]);
    expect(interaction.payload.allowedRuntimeRegion).toBe("us-east-1");
    expect(interaction.payload.siteLabel).toBe("Company Drive");
  });

  it("rejects missing profileId / siteBindingIds / hydration fields", () => {
    expect(() =>
      createBrowserTakeoverRequestSchema.parse({
        siteLabel: "Drive",
      }),
    ).toThrow();
  });

  it("maps legacy task_needs_site_session → FIRST_SESSION_ACTIVATION and defaults riskTier high when omitted", () => {
    const parsed = createBrowserTakeoverRequestSchema.parse({
      siteLabel: "Google Drive",
      host: "drive.google.com",
      profileId: "default-v1",
      siteBindingIds: ["google-web"],
      hydrationReason: "task_needs_site_session",
    });
    expect(parsed.hydrationReason).toBe("FIRST_SESSION_ACTIVATION");
    expect(parsed.riskTier).toBe("high");
    expect(parsed.allowedCapabilities).toBeUndefined();

    const interaction = buildBrowserTakeoverInteractionCreate(parsed);
    expect(interaction.payload).toMatchObject({
      hydrationReason: "FIRST_SESSION_ACTIVATION",
      riskTier: "high",
      allowedCapabilities: ["navigate"],
      host: "drive.google.com",
    });
    expect(
      deriveBrowserHydrationNotificationCategory(
        interaction.payload.hydrationReason!,
        interaction.payload.riskTier!,
      ),
    ).toBe("security_sensitive");
  });

  it("preserves explicit empty allowedCapabilities (does not widen to navigate)", () => {
    const interaction = buildBrowserTakeoverInteractionCreate(
      createBrowserTakeoverRequestSchema.parse({
        ...base,
        allowedCapabilities: [],
      }),
    );
    expect(interaction.payload.allowedCapabilities).toEqual([]);
  });

  it("preserves explicit continuationPolicy none when callers mute wake", () => {
    const interaction = buildBrowserTakeoverInteractionCreate(
      createBrowserTakeoverRequestSchema.parse({
        ...base,
        continuationPolicy: "none",
      }),
    );
    expect(interaction.continuationPolicy).toBe("none");
  });
});
