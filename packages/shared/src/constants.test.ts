import { describe, expect, it } from "vitest";
import {
  BROWSER_HYDRATION_REASONS,
  deriveBrowserHydrationNotificationCategory,
} from "./constants.js";

describe("deriveBrowserHydrationNotificationCategory", () => {
  const alwaysSensitive = [
    "MFA_REQUIRED",
    "NEW_RUNTIME_REGION",
    "SENSITIVE_ACTION_APPROVAL",
    "PROFILE_UNLOCK_REQUIRED",
    "SESSION_ANOMALY",
  ] as const;

  const tierDependent = [
    "NEW_SITE_BINDING",
    "FIRST_SESSION_ACTIVATION",
    "REAUTHENTICATION_REQUIRED",
  ] as const;

  it("covers every declared hydration reason exactly once between the two groups", () => {
    expect([...alwaysSensitive, ...tierDependent].sort()).toEqual([...BROWSER_HYDRATION_REASONS].sort());
  });

  it.each(alwaysSensitive)("%s is always security_sensitive regardless of tier", (reason) => {
    expect(deriveBrowserHydrationNotificationCategory(reason, "low")).toBe("security_sensitive");
    expect(deriveBrowserHydrationNotificationCategory(reason, "medium")).toBe("security_sensitive");
    expect(deriveBrowserHydrationNotificationCategory(reason, "high")).toBe("security_sensitive");
  });

  it.each(tierDependent)("%s is action_confirmation at low/medium tier, security_sensitive at high tier", (reason) => {
    expect(deriveBrowserHydrationNotificationCategory(reason, "low")).toBe("action_confirmation");
    expect(deriveBrowserHydrationNotificationCategory(reason, "medium")).toBe("action_confirmation");
    expect(deriveBrowserHydrationNotificationCategory(reason, "high")).toBe("security_sensitive");
  });
});
