import { describe, expect, it } from "vitest";
import {
  defaultCredentialRefKind,
  defaultCredentialRefPurpose,
  toCredentialRef,
} from "./company-integrations.js";

describe("credentialRef helpers", () => {
  it("maps github to github_app_installation kind", () => {
    expect(defaultCredentialRefKind("github")).toBe("github_app_installation");
  });

  it("maps google to oauth_connection kind", () => {
    expect(defaultCredentialRefKind("google")).toBe("oauth_connection");
  });

  it("defaults google purpose to drive_read", () => {
    expect(defaultCredentialRefPurpose("google")).toBe("drive_read");
  });

  it("maps aws to sts_assume_role kind", () => {
    expect(defaultCredentialRefKind("aws")).toBe("sts_assume_role");
  });

  it("maps aws to sts_assume_role kind", () => {
    expect(defaultCredentialRefKind("aws")).toBe("sts_assume_role");
  });

  it("defaults github purpose to git", () => {
    expect(defaultCredentialRefPurpose("github")).toBe("git");
  });

  it("defaults aws purpose to aws_inventory_readonly", () => {
    expect(defaultCredentialRefPurpose("aws")).toBe("aws_inventory_readonly");
  });

  it("builds credentialRef with purpose and without secret material", () => {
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
      purpose: "git",
    });
    expect(ref.requestedAccess).toBeUndefined();
    expect(JSON.stringify(ref)).not.toMatch(/pem|token|secret|private/i);
  });

  it("includes requestedAccess only when explicitly provided", () => {
    const ref = toCredentialRef({
      id: "11111111-1111-1111-1111-111111111111",
      provider: "github",
      externalRef: "123456",
      purpose: "api",
      requestedAccess: "write",
    });

    expect(ref.purpose).toBe("api");
    expect(ref.requestedAccess).toBe("write");
  });
});
