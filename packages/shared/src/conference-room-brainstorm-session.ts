import { END_BRAINSTORM_USER_MESSAGE } from "./conference-room-modes.js";
import { CONFERENCE_ROOM_FORCE_STOP_ABORT_REASON } from "./constants.js";

export function isConferenceRoomForceStopAbort(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason === CONFERENCE_ROOM_FORCE_STOP_ABORT_REASON;
}

export const ROOM_BRAINSTORM_EVENTS = [
  "brainstorm_started",
  "brainstorm_ended",
  "brainstorm_force_stopped",
] as const;

export type RoomBrainstormEvent = (typeof ROOM_BRAINSTORM_EVENTS)[number];

export type RoomBrainstormEventMetadata = {
  roomEvent: RoomBrainstormEvent;
  sessionId: string;
  objective?: string | null;
};

export type RoomMessageWithBrainstormMeta = {
  id?: string;
  body: string;
  metadata?: Record<string, unknown> | null;
  createdAt?: Date | string;
  authorType?: string;
  authorUserId?: string | null;
  authorAgentId?: string | null;
};

export function readRoomBrainstormEvent(
  metadata: Record<string, unknown> | null | undefined,
): RoomBrainstormEventMetadata | null {
  if (!metadata || typeof metadata !== "object") return null;
  const roomEvent = metadata.roomEvent;
  const sessionId = metadata.sessionId;
  if (
    roomEvent !== "brainstorm_started" &&
    roomEvent !== "brainstorm_ended" &&
    roomEvent !== "brainstorm_force_stopped"
  ) {
    return null;
  }
  if (typeof sessionId !== "string" || !sessionId.trim()) return null;
  const objective = metadata.objective;
  return {
    roomEvent,
    sessionId: sessionId.trim(),
    objective: typeof objective === "string" ? objective : null,
  };
}

export function isRoomBrainstormEventMessage(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  return readRoomBrainstormEvent(metadata) != null;
}

export function brainstormSessionStartedBody(objective?: string | null): string {
  const base = "started a brainstorming session for the room.";
  const trimmedObjective = objective?.trim();
  if (!trimmedObjective) return base;
  return `${base}\n\nObjective: ${trimmedObjective}`;
}

export function brainstormSessionEndedBody(): string {
  return "ended the brainstorming session.";
}

export function brainstormSessionForceStoppedBody(): string {
  return "force-stopped the brainstorming session.";
}

export function conversationModeChangedBody(conversationMode: string): string {
  const label =
    conversationMode === "brainstorm"
      ? "Brainstorm"
      : conversationMode === "discussion"
        ? "Discussion"
        : conversationMode;
  return `switched the room to ${label}.`;
}

export function readRoomConversationModeEvent(
  metadata: Record<string, unknown> | null | undefined,
): { conversationMode: string } | null {
  if (!metadata || typeof metadata !== "object") return null;
  if (metadata.roomEvent !== "conversation_mode_changed") return null;
  const conversationMode = metadata.conversationMode;
  if (typeof conversationMode !== "string" || !conversationMode.trim()) return null;
  return { conversationMode: conversationMode.trim() };
}

export function isRoomTranscriptEventMessage(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  return isRoomBrainstormEventMessage(metadata) || readRoomConversationModeEvent(metadata) != null;
}

export function resolveActiveBrainstormSessionId(
  messages: ReadonlyArray<RoomMessageWithBrainstormMeta>,
): string | null {
  let activeSessionId: string | null = null;
  for (const message of messages) {
    const event = readRoomBrainstormEvent(message.metadata);
    if (!event) continue;
    if (event.roomEvent === "brainstorm_started") {
      activeSessionId = event.sessionId;
      continue;
    }
    if (
      (event.roomEvent === "brainstorm_ended" ||
        event.roomEvent === "brainstorm_force_stopped") &&
      event.sessionId === activeSessionId
    ) {
      activeSessionId = null;
    }
  }
  return activeSessionId;
}

export function filterBrainstormSessionTranscript<T extends RoomMessageWithBrainstormMeta>(
  messages: ReadonlyArray<T>,
  sessionId: string,
): T[] {
  let startIndex = -1;
  let endIndex = messages.length;

  for (let index = 0; index < messages.length; index += 1) {
    const event = readRoomBrainstormEvent(messages[index]?.metadata);
    if (!event || event.sessionId !== sessionId) continue;
    if (event.roomEvent === "brainstorm_started") startIndex = index;
    if (event.roomEvent === "brainstorm_ended" || event.roomEvent === "brainstorm_force_stopped") {
      endIndex = index;
    }
  }

  if (startIndex < 0) return [...messages];

  return messages.slice(startIndex + 1, endIndex).filter((message) => {
    if (isRoomBrainstormEventMessage(message.metadata)) return false;
    if (message.body.trim() === END_BRAINSTORM_USER_MESSAGE) return false;
    return true;
  });
}

export function resolveBrainstormSessionForEnd(
  messages: ReadonlyArray<RoomMessageWithBrainstormMeta>,
): { sessionId: string; transcript: RoomMessageWithBrainstormMeta[] } | null {
  const sessionId = resolveActiveBrainstormSessionId(messages);
  if (!sessionId) return null;
  const transcript = filterBrainstormSessionTranscript(messages, sessionId);
  return { sessionId, transcript };
}

export function brainstormSessionHasExploration(
  messages: ReadonlyArray<RoomMessageWithBrainstormMeta>,
  sessionId: string,
): boolean {
  return filterBrainstormSessionTranscript(messages, sessionId).length > 0;
}
