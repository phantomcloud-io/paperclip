import { describe, expect, it } from "vitest";
import { CONFERENCE_ROOM_FORCE_STOP_ABORT_REASON } from "@paperclipai/shared";
import {
  abortConferenceRoomStreams,
  conferenceRoomStreamAbortCount,
  registerConferenceRoomStreamAbort,
} from "../services/conference-room-stream-abort.js";

describe("conference-room-stream-abort", () => {
  it("aborts registered room streams with the force-stop reason", () => {
    const roomId = "room-1";
    const controller = new AbortController();
    const unregister = registerConferenceRoomStreamAbort(roomId, controller);

    expect(conferenceRoomStreamAbortCount(roomId)).toBe(1);

    const abortedCount = abortConferenceRoomStreams(roomId);
    expect(abortedCount).toBe(1);
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe(CONFERENCE_ROOM_FORCE_STOP_ABORT_REASON);
    expect(conferenceRoomStreamAbortCount(roomId)).toBe(0);

    unregister();
  });
});
