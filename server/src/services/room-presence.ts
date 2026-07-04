import type { RoomPresenceParticipant } from "@paperclipai/shared";
import { publishRoomLiveEvent } from "./room-live-events.js";

type PresenceEntry = {
  participant: RoomPresenceParticipant;
  connectionIds: Set<string>;
};

/** roomId → userId → presence entry (ephemeral; in-memory only). */
const presenceByRoom = new Map<string, Map<string, PresenceEntry>>();

/** connectionId → room/user binding for disconnect cleanup. */
const connectionBindings = new Map<
  string,
  { roomId: string; companyId: string; userId: string }
>();

function listParticipants(roomId: string): RoomPresenceParticipant[] {
  const room = presenceByRoom.get(roomId);
  if (!room) return [];
  return [...room.values()]
    .map((entry) => entry.participant)
    .sort((a, b) => a.joinedAt.localeCompare(b.joinedAt));
}

/**
 * Mark a human user present on a room live channel.
 * Multiple tabs share one presence row via connection counting.
 * Publishes `presence.joined` only when the user becomes newly present.
 */
export function joinRoomPresence(input: {
  roomId: string;
  companyId: string;
  userId: string;
  connectionId: string;
  name?: string | null;
  image?: string | null;
}): { participant: RoomPresenceParticipant; isNew: boolean; participants: RoomPresenceParticipant[] } {
  const { roomId, companyId, userId, connectionId } = input;
  let room = presenceByRoom.get(roomId);
  if (!room) {
    room = new Map();
    presenceByRoom.set(roomId, room);
  }

  const existing = room.get(userId);
  if (existing) {
    existing.connectionIds.add(connectionId);
    if (input.name != null) existing.participant.name = input.name;
    if (input.image !== undefined) existing.participant.image = input.image ?? null;
    connectionBindings.set(connectionId, { roomId, companyId, userId });
    return {
      participant: existing.participant,
      isNew: false,
      participants: listParticipants(roomId),
    };
  }

  const participant: RoomPresenceParticipant = {
    userId,
    name: input.name ?? null,
    image: input.image ?? null,
    joinedAt: new Date().toISOString(),
  };
  room.set(userId, { participant, connectionIds: new Set([connectionId]) });
  connectionBindings.set(connectionId, { roomId, companyId, userId });

  publishRoomLiveEvent({
    roomId,
    companyId,
    type: "presence.joined",
    payload: { participant },
  });

  return { participant, isNew: true, participants: listParticipants(roomId) };
}

/**
 * Drop one live connection. Publishes `presence.left` when the user's last
 * connection for the room closes.
 */
export function leaveRoomPresence(connectionId: string): {
  userId: string;
  roomId: string;
  companyId: string;
  left: boolean;
  participants: RoomPresenceParticipant[];
} | null {
  const binding = connectionBindings.get(connectionId);
  if (!binding) return null;
  connectionBindings.delete(connectionId);

  const { roomId, companyId, userId } = binding;
  const room = presenceByRoom.get(roomId);
  const entry = room?.get(userId);
  if (!room || !entry) {
    return { userId, roomId, companyId, left: false, participants: listParticipants(roomId) };
  }

  entry.connectionIds.delete(connectionId);
  if (entry.connectionIds.size > 0) {
    return { userId, roomId, companyId, left: false, participants: listParticipants(roomId) };
  }

  room.delete(userId);
  if (room.size === 0) presenceByRoom.delete(roomId);

  publishRoomLiveEvent({
    roomId,
    companyId,
    type: "presence.left",
    payload: { userId },
  });

  return { userId, roomId, companyId, left: true, participants: listParticipants(roomId) };
}

export function listRoomPresence(roomId: string): RoomPresenceParticipant[] {
  return listParticipants(roomId);
}

/** Test helper — clear all ephemeral presence state. */
export function resetRoomPresenceForTests() {
  presenceByRoom.clear();
  connectionBindings.clear();
}
