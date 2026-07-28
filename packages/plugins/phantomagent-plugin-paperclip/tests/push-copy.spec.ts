import { describe, expect, it } from "vitest";
import { buildNotificationCopy, deriveAccessLabel } from "../src/push-copy.js";

describe("deriveAccessLabel", () => {
  it("extracts the site name from a sign-in approval title", () => {
    expect(deriveAccessLabel("LegalZoom sign-in approval")).toBe("LegalZoom");
  });

  it("returns null for empty titles", () => {
    expect(deriveAccessLabel(null)).toBeNull();
    expect(deriveAccessLabel("   ")).toBeNull();
  });
});

describe("buildNotificationCopy", () => {
  it("uses Access Requested + site body on security_sensitive", () => {
    expect(
      buildNotificationCopy("security_sensitive", {
        interactionTitle: "LegalZoom sign-in approval",
      }),
    ).toEqual({
      title: "Access Requested",
      body: "We need LegalZoom access to complete this task.",
    });
  });

  it("falls back to issue identifier when title is missing", () => {
    expect(
      buildNotificationCopy("security_sensitive", {
        issueIdentifier: "VAN-1",
      }),
    ).toEqual({
      title: "Access Requested",
      body: "We need access for VAN-1 to complete this task.",
    });
  });
});
