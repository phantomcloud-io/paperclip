import { describe, expect, it } from "vitest";
import {
  END_BRAINSTORM_USER_MESSAGE,
} from "./conference-room-modes.js";
import {
  brainstormSessionHasExploration,
  conversationModeChangedBody,
  filterBrainstormSessionTranscript,
  isRoomTranscriptEventMessage,
  readRoomBrainstormEvent,
  readRoomConversationModeEvent,
  resolveActiveBrainstormSessionId,
  resolveBrainstormSessionForEnd,
} from "./conference-room-brainstorm-session.js";

describe("conference-room-brainstorm-session", () => {
  it("reads brainstorm session metadata", () => {
    expect(
      readRoomBrainstormEvent({
        roomEvent: "brainstorm_started",
        sessionId: "sess-1",
        objective: "Design layer",
      }),
    ).toEqual({
      roomEvent: "brainstorm_started",
      sessionId: "sess-1",
      objective: "Design layer",
    });
  });

  it("tracks active session until ended", () => {
    const messages = [
      { body: "before", metadata: null },
      {
        body: "started",
        metadata: { roomEvent: "brainstorm_started", sessionId: "sess-1" },
      },
      { body: "idea one", metadata: null },
      {
        body: "ended",
        metadata: { roomEvent: "brainstorm_ended", sessionId: "sess-1" },
      },
      { body: "after", metadata: null },
    ];
    expect(resolveActiveBrainstormSessionId(messages.slice(0, 3))).toBe("sess-1");
    expect(resolveActiveBrainstormSessionId(messages)).toBeNull();
  });

  it("tracks active session until force stopped", () => {
    const messages = [
      {
        body: "started",
        metadata: { roomEvent: "brainstorm_started", sessionId: "sess-2" },
      },
      { body: "idea one", metadata: null },
      {
        body: "force stopped",
        metadata: { roomEvent: "brainstorm_force_stopped", sessionId: "sess-2" },
      },
    ];
    expect(resolveActiveBrainstormSessionId(messages.slice(0, 2))).toBe("sess-2");
    expect(resolveActiveBrainstormSessionId(messages)).toBeNull();
    expect(
      filterBrainstormSessionTranscript(messages, "sess-2").map((row) => row.body),
    ).toEqual(["idea one"]);
  });

  it("filters transcript to messages between start and end markers", () => {
    const messages = [
      { body: "before", metadata: null },
      {
        body: "started",
        metadata: { roomEvent: "brainstorm_started", sessionId: "sess-1" },
      },
      { body: "idea one", metadata: null },
      { body: END_BRAINSTORM_USER_MESSAGE, metadata: null },
      { body: "idea two", metadata: null },
      {
        body: "ended",
        metadata: { roomEvent: "brainstorm_ended", sessionId: "sess-1" },
      },
      { body: "after", metadata: null },
    ];
    expect(filterBrainstormSessionTranscript(messages, "sess-1").map((row) => row.body)).toEqual([
      "idea one",
      "idea two",
    ]);
  });

  it("resolves session scope for end summary", () => {
    const messages = [
      {
        body: "started",
        metadata: { roomEvent: "brainstorm_started", sessionId: "sess-9" },
      },
      { body: "promising idea", metadata: null },
    ];
    expect(resolveBrainstormSessionForEnd(messages)).toEqual({
      sessionId: "sess-9",
      transcript: [{ body: "promising idea", metadata: null }],
    });
  });

  it("detects empty brainstorm exploration", () => {
    const messages = [
      {
        body: "started",
        metadata: { roomEvent: "brainstorm_started", sessionId: "sess-1" },
      },
      {
        body: "ended",
        metadata: { roomEvent: "brainstorm_ended", sessionId: "sess-1" },
      },
    ];
    expect(brainstormSessionHasExploration(messages, "sess-1")).toBe(false);
    expect(
      brainstormSessionHasExploration(
        [
          ...messages.slice(0, 1),
          { body: "maybe we ship async first", metadata: null },
          messages[1]!,
        ],
        "sess-1",
      ),
    ).toBe(true);
  });

  it("formats conversation mode transition copy", () => {
    expect(conversationModeChangedBody("discussion")).toBe("switched the room to Discussion.");
    expect(conversationModeChangedBody("brainstorm")).toBe("switched the room to Brainstorm.");
  });

  it("reads conversation mode transcript events", () => {
    expect(
      readRoomConversationModeEvent({
        roomEvent: "conversation_mode_changed",
        conversationMode: "discussion",
      }),
    ).toEqual({ conversationMode: "discussion" });
    expect(isRoomTranscriptEventMessage({ roomEvent: "conversation_mode_changed", conversationMode: "discussion" })).toBe(true);
    expect(isRoomTranscriptEventMessage({ roomEvent: "brainstorm_started", sessionId: "sess-1" })).toBe(true);
    expect(isRoomTranscriptEventMessage(null)).toBe(false);
  });
});
