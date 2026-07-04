import { describe, expect, it } from "vitest";
import {
  resolvePhantomIdentityInitiatingUserId,
  type PhantomCallerIdentityClaims,
} from "../services/phantom-caller-identity.js";

describe("resolvePhantomIdentityInitiatingUserId", () => {
  it("prefers wake comment author over wakeup requester", () => {
    expect(
      resolvePhantomIdentityInitiatingUserId({
        wakeCommentAuthorUserId: "user-comment",
        wakeupRequestedByActorType: "user",
        wakeupRequestedByActorId: "user-wakeup",
      }),
    ).toBe("user-comment");
  });

  it("uses wakeup requester when comment author is absent", () => {
    expect(
      resolvePhantomIdentityInitiatingUserId({
        wakeupRequestedByActorType: "user",
        wakeupRequestedByActorId: "user-wakeup",
      }),
    ).toBe("user-wakeup");
  });

  it("ignores non-user wakeup requesters", () => {
    expect(
      resolvePhantomIdentityInitiatingUserId({
        wakeupRequestedByActorType: "agent",
        wakeupRequestedByActorId: "agent-1",
      }),
    ).toBeNull();
  });
});

describe("PhantomCallerIdentityClaims shape", () => {
  it("matches A5 CallerIdentityClaims fields used by Phantom", () => {
    const claims: PhantomCallerIdentityClaims = {
      provider: "entra",
      tenantId: "contoso.onmicrosoft.com",
      externalUserId: "a1b2",
      email: "eng@contoso.com",
      groupIds: ["sg-eng"],
      displayName: "Engineer",
    };
    expect(claims.groupIds).toEqual(["sg-eng"]);
  });
});
