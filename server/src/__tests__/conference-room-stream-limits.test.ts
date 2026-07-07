import { describe, expect, it, beforeEach } from "vitest";
import {
  getLiveAdvisorStreamCount,
  resetConferenceRoomStreamLimitsForTests,
  tryAcquireConferenceRoomStreamSlot,
} from "../services/conference-room-stream-limits.js";

describe("conference-room-stream-limits", () => {
  beforeEach(() => {
    resetConferenceRoomStreamLimitsForTests();
  });

  it("caps advisor streams per room at one", () => {
    const roomId = "room-1";
    const first = tryAcquireConferenceRoomStreamSlot("advisor", roomId);
    const second = tryAcquireConferenceRoomStreamSlot("advisor", roomId);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (second.ok === false) {
      expect(second.code).toBe("ADVISOR_STREAM_BUSY");
    }
    if (first.ok) first.release();
    expect(getLiveAdvisorStreamCount(roomId)).toBe(0);
  });
});
