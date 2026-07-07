import { describe, expect, it, beforeEach } from "vitest";
import {
  forceReleaseConferenceRoomFloor,
  getConferenceRoomFloorHolder,
  resetConferenceRoomFloorForTests,
  tryAcquireConferenceRoomFloor,
} from "../services/conference-room-floor.js";

describe("conference-room-floor", () => {
  beforeEach(() => {
    resetConferenceRoomFloorForTests();
  });

  it("allows one active speaker per room", () => {
    const first = tryAcquireConferenceRoomFloor("room-1", "facilitator", "ceo-1");
    const second = tryAcquireConferenceRoomFloor("room-1", "advisor", "cto-1");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (second.ok === false) {
      expect(second.code).toBe("ROOM_FLOOR_BUSY");
    }
    if (first.ok) first.release();
    expect(getConferenceRoomFloorHolder("room-1")).toBeNull();
  });

  it("isolates floors per room", () => {
    const roomA = tryAcquireConferenceRoomFloor("room-a", "facilitator", "ceo-1");
    const roomB = tryAcquireConferenceRoomFloor("room-b", "advisor", "cto-1");
    expect(roomA.ok).toBe(true);
    expect(roomB.ok).toBe(true);
    if (roomA.ok) roomA.release();
    if (roomB.ok) roomB.release();
  });

  it("force release clears the holder", () => {
    const acquired = tryAcquireConferenceRoomFloor("room-1", "advisor", "cto-1");
    expect(acquired.ok).toBe(true);
    expect(forceReleaseConferenceRoomFloor("room-1")).toBe(true);
    expect(getConferenceRoomFloorHolder("room-1")).toBeNull();
  });
});
