import { describe, expect, it } from "vitest";
import {
  buildConsultantInviteDefaultsPayload,
  consultantConferenceRoomPath,
  extractHumanInviteRole,
  extractInviteKind,
  resolveConsultantRoomExpiresAt,
  shouldAutoJoinDefaultConferenceRoom,
  shouldAutoJoinDefaultConferenceRoomForMembershipRole,
} from "./invite-presets.js";

describe("invite-presets", () => {
  it("builds consultant defaults with auto-join preset", () => {
    const payload = buildConsultantInviteDefaultsPayload();
    expect(payload).toEqual({
      inviteKind: "consultant",
      permissionPreset: "consultant",
      conferenceRoom: { autoJoinDefaultRoom: true },
      human: { role: "consultant", grants: [] },
    });
    expect(extractInviteKind(payload)).toBe("consultant");
    expect(shouldAutoJoinDefaultConferenceRoom(payload, "consultant")).toBe(true);
  });

  it("auto-joins core company roles", () => {
    for (const role of ["owner", "admin", "operator", "viewer", "consultant"] as const) {
      expect(shouldAutoJoinDefaultConferenceRoomForMembershipRole(role)).toBe(true);
    }
  });

  it("extracts human invite roles from defaults payload", () => {
    expect(extractHumanInviteRole({ human: { role: "viewer", grants: [] } })).toBe("viewer");
    expect(extractHumanInviteRole(buildConsultantInviteDefaultsPayload())).toBe("consultant");
  });

  it("sets consultant room expiry to 24 hours", () => {
    const now = Date.parse("2026-07-07T12:00:00.000Z");
    expect(resolveConsultantRoomExpiresAt("consultant", now)?.toISOString()).toBe(
      "2026-07-08T12:00:00.000Z",
    );
    expect(resolveConsultantRoomExpiresAt("operator", now)).toBeNull();
  });

  it("builds conference room paths from issue prefix", () => {
    expect(consultantConferenceRoomPath("PHANTOM")).toBe("/PHANTOM/board-chat");
    expect(consultantConferenceRoomPath("")).toBe("/board-chat");
  });
});
