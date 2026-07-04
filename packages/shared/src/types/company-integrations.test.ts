import { describe, expect, it } from "vitest";
import { defaultCredentialRefKind, toCredentialRef } from "./company-integrations.js";

describe("credentialRef helpers", () => {
  it("maps github to github_app_installation kind", () => {
    expect(defaultCredentialRefKind("github")).toBe("github_app_installation");
  });

  it("maps google_drive to oauth_connection kind", () => {
    expect(defaultCredentialRefKind("google_drive")).toBe("oauth_connection");
  });

  it("builds observe-mode credentialRef without secret material", () => {
    const ref = toCredentialRef({
      id: "11111111-1111-1111-1111-111111111111",
      provider: "github",
      externalRef: "123456",
    });

    expect(ref).toEqual({
      provider: "github",
      integrationId: "11111111-1111-1111-1111-111111111111",
      kind: "github_app_installation",
      externalRef: "123456",
    });
    expect(JSON.stringify(ref)).not.toMatch(/pem|token|secret|private/i);
  });
});
