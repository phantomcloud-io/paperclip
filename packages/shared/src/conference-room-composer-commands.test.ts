import { describe, expect, it } from "vitest";
import {
  expandComposerSkillSlashPrefix,
  parseConferenceRoomSubmitInput,
} from "./conference-room-composer-commands.js";

describe("parseConferenceRoomSubmitInput", () => {
  it("passes through normal messages", () => {
    expect(parseConferenceRoomSubmitInput("hello")).toEqual({
      kind: "message",
      body: "hello",
    });
  });

  it("parses room slash commands", () => {
    expect(parseConferenceRoomSubmitInput("/brainstorm Design the knowledge layer")).toEqual({
      kind: "room_command",
      command: "brainstorm",
      args: "Design the knowledge layer",
    });
    expect(parseConferenceRoomSubmitInput("/end")).toEqual({
      kind: "room_command",
      command: "end",
      args: "",
    });
    expect(parseConferenceRoomSubmitInput("/objective Ship v1")).toEqual({
      kind: "room_command",
      command: "objective",
      args: "Ship v1",
    });
  });

  it("treats unknown slash prefixes as messages", () => {
    expect(parseConferenceRoomSubmitInput("/paperclip status")).toEqual({
      kind: "message",
      body: "/paperclip status",
    });
  });
});

describe("expandComposerSkillSlashPrefix", () => {
  it("expands a skill slug prefix into a mention link", () => {
    const expanded = expandComposerSkillSlashPrefix("/paperclip what is blocked?", [
      { id: "skill-1", slug: "paperclip" },
    ]);
    expect(expanded).toContain("[/paperclip](skill://skill-1?s=paperclip)");
    expect(expanded).toContain("what is blocked?");
  });

  it("leaves room commands unchanged", () => {
    expect(
      expandComposerSkillSlashPrefix("/brainstorm ideas", [{ id: "skill-1", slug: "brainstorm" }]),
    ).toBe("/brainstorm ideas");
  });
});
