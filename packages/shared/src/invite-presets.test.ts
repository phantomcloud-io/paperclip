import { describe, expect, it } from "vitest";
import {
  buildConsultantInviteDefaultsPayload,
  consultantConferenceRoomPath,
  extractInviteKind,
  shouldAutoJoinDefaultConferenceRoom,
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
    expect(shouldAutoJoinDefaultConferenceRoom(payload)).toBe(true);
  });

  it("builds conference room paths from issue prefix", () => {
    expect(consultantConferenceRoomPath("PHANTOM")).toBe("/PHANTOM/board-chat");
    expect(consultantConferenceRoomPath("")).toBe("/board-chat");
  });
});
