import { describe, expect, it } from "vitest";
import {
  buildProxyActOnBehalfMessageMetadata,
  formatAccessibleRoomsForPrompt,
  parseFacilitatorActions,
  readProxyActOnBehalfMessageMetadata,
  resolveRoomMessageSpeakerTriggerKind,
} from "./conference-room-facilitator-actions.js";

describe("conference-room-facilitator-actions", () => {
  it("parses facilitator action blocks", () => {
    const parsed = parseFacilitatorActions(
      'Checking Launch.\n%%ACTIONS%%\n[{"action":"read_room_messages","roomTitle":"Launch"}]\n%%/ACTIONS%%',
    );
    expect(parsed.cleanedBody).toBe("Checking Launch.");
    expect(parsed.actions).toEqual([
      { action: "read_room_messages", roomTitle: "Launch" },
    ]);
  });

  it("formats accessible rooms for the prompt", () => {
    const text = formatAccessibleRoomsForPrompt([
      { id: "room-1", title: "Proxy", projectId: null },
      { id: "room-2", title: "Launch", projectId: "proj-1" },
    ]);
    expect(text).toContain("room-1");
    expect(text).toContain("Launch");
    expect(text).toContain("projectId: proj-1");
  });

  it("marks proxy on-behalf posts as human-authorized for speaker gate", () => {
    const metadata = buildProxyActOnBehalfMessageMetadata({
      onBehalfOfUserId: "user-1",
      sourceRoomId: "private-room",
    });
    expect(readProxyActOnBehalfMessageMetadata(metadata)?.onBehalfOfUserId).toBe("user-1");
    expect(resolveRoomMessageSpeakerTriggerKind(metadata)).toBe("human_message");
  });
});
