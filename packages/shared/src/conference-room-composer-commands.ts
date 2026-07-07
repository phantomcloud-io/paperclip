import { buildSkillMentionHref } from "./project-mentions.js";

export const CONFERENCE_ROOM_SLASH_COMMANDS = [
  "brainstorm",
  "discussion",
  "end",
  "objective",
] as const;

export type ConferenceRoomSlashCommand = (typeof CONFERENCE_ROOM_SLASH_COMMANDS)[number];

export function isConferenceRoomSlashCommand(value: string): value is ConferenceRoomSlashCommand {
  return (CONFERENCE_ROOM_SLASH_COMMANDS as readonly string[]).includes(value);
}

export type ParsedConferenceRoomSubmit =
  | { kind: "room_command"; command: ConferenceRoomSlashCommand; args: string }
  | { kind: "message"; body: string };

const SUBMIT_COMMAND_RE = /^\/([\w-]+)(?:\s+([\s\S]*))?$/;

export function parseConferenceRoomSubmitInput(raw: string): ParsedConferenceRoomSubmit {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) {
    return { kind: "message", body: trimmed };
  }

  const match = trimmed.match(SUBMIT_COMMAND_RE);
  if (!match) {
    return { kind: "message", body: trimmed };
  }

  const command = match[1]!.toLowerCase();
  const args = (match[2] ?? "").trim();
  if (isConferenceRoomSlashCommand(command)) {
    return { kind: "room_command", command, args };
  }

  return { kind: "message", body: trimmed };
}

export function expandComposerSkillSlashPrefix(
  body: string,
  skills: ReadonlyArray<{ id: string; slug: string }>,
): string {
  const trimmed = body.trim();
  const match = trimmed.match(SUBMIT_COMMAND_RE);
  if (!match) return body;

  const token = match[1]!.toLowerCase();
  if (isConferenceRoomSlashCommand(token)) return body;

  const skill = skills.find((entry) => entry.slug.toLowerCase() === token);
  if (!skill) return body;

  const rest = (match[2] ?? "").trim();
  const mention = `[/${skill.slug}](${buildSkillMentionHref(skill.id, skill.slug)})`;
  return rest ? `${mention} ${rest}` : mention;
}

export function conferenceRoomSlashCommandLabel(command: ConferenceRoomSlashCommand): string {
  switch (command) {
    case "brainstorm":
      return "Start brainstorm";
    case "discussion":
      return "Switch to discussion";
    case "end":
      return "End brainstorm";
    case "objective":
      return "Set objective";
    default:
      return command;
  }
}

export function conferenceRoomSlashCommandDescription(command: ConferenceRoomSlashCommand): string {
  switch (command) {
    case "brainstorm":
      return "Explore ideas — suppresses task recommendations";
    case "discussion":
      return "Normal collaboration mode";
    case "end":
      return "Produce a structured brainstorm summary";
    case "objective":
      return "Set the brainstorm session objective";
    default:
      return "";
  }
}
