import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPublishRoomLiveEvent = vi.hoisted(() => vi.fn());

vi.mock("../services/room-live-events.js", () => ({
  publishRoomLiveEvent: mockPublishRoomLiveEvent,
}));

import {
  joinRoomPresence,
  leaveRoomPresence,
  listRoomPresence,
  resetRoomPresenceForTests,
} from "../services/room-presence.js";

describe("room presence (ephemeral)", () => {
  beforeEach(() => {
    resetRoomPresenceForTests();
    vi.clearAllMocks();
    mockPublishRoomLiveEvent.mockImplementation((input) => ({
      id: 1,
      createdAt: new Date().toISOString(),
      ...input,
      payload: input.payload ?? {},
    }));
  });

  it("publishes presence.joined on first connection and presence.left on last disconnect", () => {
    const join = joinRoomPresence({
      roomId: "room-1",
      companyId: "company-1",
      userId: "user-1",
      connectionId: "conn-1",
      name: "Ada",
      image: null,
    });

    expect(join.isNew).toBe(true);
    expect(join.participants).toEqual([
      expect.objectContaining({ userId: "user-1", name: "Ada" }),
    ]);
    expect(mockPublishRoomLiveEvent).toHaveBeenCalledWith({
      roomId: "room-1",
      companyId: "company-1",
      type: "presence.joined",
      payload: {
        participant: expect.objectContaining({ userId: "user-1", name: "Ada" }),
      },
    });

    const leave = leaveRoomPresence("conn-1");
    expect(leave).toEqual(
      expect.objectContaining({
        userId: "user-1",
        roomId: "room-1",
        left: true,
        participants: [],
      }),
    );
    expect(mockPublishRoomLiveEvent).toHaveBeenCalledWith({
      roomId: "room-1",
      companyId: "company-1",
      type: "presence.left",
      payload: { userId: "user-1" },
    });
    expect(listRoomPresence("room-1")).toEqual([]);
  });

  it("counts multiple tabs and only leaves when the last connection closes", () => {
    joinRoomPresence({
      roomId: "room-1",
      companyId: "company-1",
      userId: "user-1",
      connectionId: "conn-a",
      name: "Ada",
    });
    const second = joinRoomPresence({
      roomId: "room-1",
      companyId: "company-1",
      userId: "user-1",
      connectionId: "conn-b",
      name: "Ada",
    });

    expect(second.isNew).toBe(false);
    expect(mockPublishRoomLiveEvent).toHaveBeenCalledTimes(1);
    expect(listRoomPresence("room-1")).toHaveLength(1);

    const firstLeave = leaveRoomPresence("conn-a");
    expect(firstLeave?.left).toBe(false);
    expect(mockPublishRoomLiveEvent).toHaveBeenCalledTimes(1);
    expect(listRoomPresence("room-1")).toHaveLength(1);

    const lastLeave = leaveRoomPresence("conn-b");
    expect(lastLeave?.left).toBe(true);
    expect(mockPublishRoomLiveEvent).toHaveBeenCalledTimes(2);
    expect(listRoomPresence("room-1")).toEqual([]);
  });

  it("scopes presence per room", () => {
    joinRoomPresence({
      roomId: "room-1",
      companyId: "company-1",
      userId: "user-1",
      connectionId: "conn-1",
      name: "Ada",
    });
    joinRoomPresence({
      roomId: "room-2",
      companyId: "company-1",
      userId: "user-1",
      connectionId: "conn-2",
      name: "Ada",
    });
    joinRoomPresence({
      roomId: "room-1",
      companyId: "company-1",
      userId: "user-2",
      connectionId: "conn-3",
      name: "Ben",
    });

    expect(listRoomPresence("room-1").map((p) => p.userId).sort()).toEqual(["user-1", "user-2"]);
    expect(listRoomPresence("room-2").map((p) => p.userId)).toEqual(["user-1"]);

    leaveRoomPresence("conn-1");
    expect(listRoomPresence("room-1").map((p) => p.userId)).toEqual(["user-2"]);
    expect(listRoomPresence("room-2").map((p) => p.userId)).toEqual(["user-1"]);
  });

  it("ignores unknown connection ids on leave", () => {
    expect(leaveRoomPresence("missing")).toBeNull();
    expect(mockPublishRoomLiveEvent).not.toHaveBeenCalled();
  });
});
