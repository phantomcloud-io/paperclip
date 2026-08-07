import { describe, expect, it } from "vitest";
import {
  buildNotificationCopy,
  deriveAccessLabel,
  grantClassAuthorizationLine,
} from "../src/push-copy.js";

/** Must stay byte-identical to proxy-mobile's grantClassAuthorizationLine output. */
const GRANT_LINE = "Authorizing: Browser session access";

describe("deriveAccessLabel", () => {
  it("extracts the site name from a sign-in approval title", () => {
    expect(deriveAccessLabel("LegalZoom sign-in approval")).toBe("LegalZoom");
  });

  it("returns null for empty titles", () => {
    expect(deriveAccessLabel(null)).toBeNull();
    expect(deriveAccessLabel("   ")).toBeNull();
  });
});

describe("grantClassAuthorizationLine", () => {
  it("matches proxy-mobile's copy map byte for byte", () => {
    expect(grantClassAuthorizationLine("hydration")).toBe(GRANT_LINE);
    // Untyped default (SEC-DEC-712 Phase 1–2): no class argument → hydration.
    expect(grantClassAuthorizationLine()).toBe(GRANT_LINE);
  });
});

describe("buildNotificationCopy", () => {
  it("uses Access Requested + site body + grant-class line on security_sensitive", () => {
    expect(
      buildNotificationCopy("security_sensitive", {
        interactionTitle: "LegalZoom sign-in approval",
      }),
    ).toEqual({
      title: "Access Requested",
      body: `We need LegalZoom access to complete this task.\n${GRANT_LINE}`,
    });
  });

  it("falls back to issue identifier when title is missing, keeping the grant-class line", () => {
    expect(
      buildNotificationCopy("security_sensitive", {
        issueIdentifier: "VAN-1",
      }),
    ).toEqual({
      title: "Access Requested",
      body: `We need access for VAN-1 to complete this task.\n${GRANT_LINE}`,
    });
  });

  it("keeps the grant-class line on the generic security_sensitive fallback (untyped default)", () => {
    // No title, no identifier, no class field anywhere — the line must still
    // show (the issuer's only class today is hydration by definition).
    expect(buildNotificationCopy("security_sensitive", {})).toEqual({
      title: "Access Requested",
      body: `We need access to complete this task.\n${GRANT_LINE}`,
    });
  });

  it("maps an explicit grant class through the copy map on security_sensitive", () => {
    expect(
      buildNotificationCopy("security_sensitive", {
        interactionTitle: "LegalZoom sign-in approval",
        grantClass: "hydration",
      }).body,
    ).toBe(`We need LegalZoom access to complete this task.\n${GRANT_LINE}`);
  });

  it("adds the grant-class line to action_confirmation browser takeovers (low/medium risk tier)", () => {
    expect(
      buildNotificationCopy("action_confirmation", {
        interactionTitle: "Drive sign-in approval",
        actionType: "browser_takeover",
      }),
    ).toEqual({
      title: "Drive sign-in approval",
      body: `Open Proxy to review.\n${GRANT_LINE}`,
    });
  });

  it("does not add the grant-class line to non-signing notifications", () => {
    // Plain confirmation: no browser_takeover actionType → not a signing approval.
    expect(
      buildNotificationCopy("action_confirmation", {
        interactionTitle: "Ship release v2?",
      }).body,
    ).not.toContain("Authorizing:");
    for (const category of ["info_needed", "proposed_work", "work_ready"] as const) {
      expect(buildNotificationCopy(category, {}).body).not.toContain("Authorizing:");
    }
  });
});
