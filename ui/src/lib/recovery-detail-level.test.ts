// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { CurrentBoardAccess } from "../api/access";
import { resolveRecoveryDetailLevel } from "./recovery-detail-level";

const baseAccess = (overrides: Partial<CurrentBoardAccess>): CurrentBoardAccess => ({
  user: null,
  userId: "user-1",
  isInstanceAdmin: false,
  companyIds: ["company-1"],
  memberships: [],
  source: "session",
  keyId: null,
  ...overrides,
});

describe("resolveRecoveryDetailLevel", () => {
  it("defaults to founder when access is unknown", () => {
    expect(resolveRecoveryDetailLevel("company-1", null)).toBe("founder");
  });

  it("uses operator mode for instance admins", () => {
    expect(resolveRecoveryDetailLevel("company-1", baseAccess({ isInstanceAdmin: true }))).toBe("operator");
  });

  it("uses operator mode for local implicit admin", () => {
    expect(resolveRecoveryDetailLevel("company-1", baseAccess({ source: "local_implicit" }))).toBe("operator");
  });

  it("uses operator mode for company operator membership", () => {
    expect(
      resolveRecoveryDetailLevel(
        "company-1",
        baseAccess({
          memberships: [{ companyId: "company-1", membershipRole: "operator", status: "active" }],
        }),
      ),
    ).toBe("operator");
  });

  it("uses founder mode for owner membership", () => {
    expect(
      resolveRecoveryDetailLevel(
        "company-1",
        baseAccess({
          memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }],
        }),
      ),
    ).toBe("founder");
  });
});
