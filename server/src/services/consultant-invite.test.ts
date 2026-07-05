import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const ensureDefaultRoomMembershipForUserMock = vi.hoisted(() => vi.fn());

vi.mock("./conference-rooms.js", () => ({
  conferenceRoomService: () => ({
    ensureDefaultRoomMembershipForUser: ensureDefaultRoomMembershipForUserMock,
  }),
}));

import { applyConsultantInviteSideEffects } from "./consultant-invite.js";
import { buildConsultantInviteDefaultsPayload } from "@paperclipai/shared";

describe("applyConsultantInviteSideEffects", () => {
  beforeEach(() => {
    ensureDefaultRoomMembershipForUserMock.mockReset();
    ensureDefaultRoomMembershipForUserMock.mockResolvedValue({ id: "room-1" });
  });

  it("auto-joins the default room for consultant invites", async () => {
    const db = {} as Db;
    await applyConsultantInviteSideEffects(db, {
      companyId: "company-1",
      userId: "user-2",
      invitedByUserId: "user-1",
      defaultsPayload: buildConsultantInviteDefaultsPayload(),
    });

    expect(ensureDefaultRoomMembershipForUserMock).toHaveBeenCalledWith(
      "company-1",
      "user-2",
      "user-1",
    );
  });

  it("skips room auto-join for non-consultant invites", async () => {
    const db = {} as Db;
    await applyConsultantInviteSideEffects(db, {
      companyId: "company-1",
      userId: "user-2",
      invitedByUserId: "user-1",
      defaultsPayload: { human: { role: "viewer", grants: [] } },
    });

    expect(ensureDefaultRoomMembershipForUserMock).not.toHaveBeenCalled();
  });
});
