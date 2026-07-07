import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const ensureDefaultRoomMembershipForUserMock = vi.hoisted(() => vi.fn());

vi.mock("./conference-rooms.js", () => ({
  conferenceRoomService: () => ({
    ensureDefaultRoomMembershipForUser: ensureDefaultRoomMembershipForUserMock,
  }),
}));

import { applyCompanyMembershipRoomSideEffects } from "./company-membership-room.js";
import { buildConsultantInviteDefaultsPayload } from "@paperclipai/shared";

describe("applyCompanyMembershipRoomSideEffects", () => {
  beforeEach(() => {
    ensureDefaultRoomMembershipForUserMock.mockReset();
    ensureDefaultRoomMembershipForUserMock.mockResolvedValue({ id: "room-1" });
  });

  it("auto-joins the default room for consultant invites with 24h expiry", async () => {
    const db = {} as Db;
    await applyCompanyMembershipRoomSideEffects(db, {
      companyId: "company-1",
      userId: "user-2",
      invitedByUserId: "user-1",
      membershipRole: "consultant",
      defaultsPayload: buildConsultantInviteDefaultsPayload(),
    });

    expect(ensureDefaultRoomMembershipForUserMock).toHaveBeenCalledWith(
      "company-1",
      "user-2",
      "user-1",
      expect.objectContaining({
        expiresAt: expect.any(Date),
        membershipRole: "consultant",
      }),
    );
    const expiresAt = ensureDefaultRoomMembershipForUserMock.mock.calls[0]?.[3]?.expiresAt as Date;
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
  });

  it("auto-joins the default room for operator invites", async () => {
    const db = {} as Db;
    await applyCompanyMembershipRoomSideEffects(db, {
      companyId: "company-1",
      userId: "user-2",
      invitedByUserId: "user-1",
      membershipRole: "operator",
      defaultsPayload: { human: { role: "operator", grants: [] } },
    });

    expect(ensureDefaultRoomMembershipForUserMock).toHaveBeenCalledWith(
      "company-1",
      "user-2",
      "user-1",
      { expiresAt: null, membershipRole: "operator" },
    );
  });

  it("skips room auto-join when conferenceRoom.autoJoinDefaultRoom is false", async () => {
    const db = {} as Db;
    await applyCompanyMembershipRoomSideEffects(db, {
      companyId: "company-1",
      userId: "user-2",
      invitedByUserId: "user-1",
      membershipRole: "operator",
      defaultsPayload: {
        human: { role: "operator", grants: [] },
        conferenceRoom: { autoJoinDefaultRoom: false },
      },
    });

    expect(ensureDefaultRoomMembershipForUserMock).not.toHaveBeenCalled();
  });
});
