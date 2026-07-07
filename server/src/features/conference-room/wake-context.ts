import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { roomMessages, rooms } from "@paperclipai/db";
import { CONFERENCE_ROOM_MESSAGE_WAKE_REASON } from "@paperclipai/shared";
import type { WakeContextEnricher } from "../../services/lifecycle-hooks/wake-context-enrichers.js";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export type ConferenceRoomWakeContext = {
  roomId: string;
  roomTitle: string;
  standingIssueId: string | null;
  triggerMessage: {
    id: string;
    body: string;
    bodyTruncated: boolean;
    authorType: string;
    authorUserId: string | null;
    authorAgentId: string | null;
    createdAt: string;
  };
  recentMessages: Array<{
    id: string;
    body: string;
    bodyTruncated: boolean;
    authorType: string;
    authorUserId: string | null;
    authorAgentId: string | null;
    createdAt: string;
  }>;
};

export async function buildConferenceRoomWakeContext(input: {
  db: Db;
  companyId: string;
  contextSnapshot: Record<string, unknown>;
}): Promise<ConferenceRoomWakeContext | null> {
  const wakeReason = readNonEmptyString(input.contextSnapshot.wakeReason);
  if (wakeReason !== CONFERENCE_ROOM_MESSAGE_WAKE_REASON) return null;

  const roomId = readNonEmptyString(input.contextSnapshot.roomId);
  const roomMessageId = readNonEmptyString(input.contextSnapshot.roomMessageId);
  if (!roomId || !roomMessageId) return null;

  const room = await input.db
    .select({ id: rooms.id, title: rooms.title, standingIssueId: rooms.standingIssueId })
    .from(rooms)
    .where(and(eq(rooms.id, roomId), eq(rooms.companyId, input.companyId)))
    .then((rows) => rows[0] ?? null);
  if (!room) return null;

  const triggerMessage = await input.db
    .select({
      id: roomMessages.id,
      body: roomMessages.body,
      authorType: roomMessages.authorType,
      authorUserId: roomMessages.authorUserId,
      authorAgentId: roomMessages.authorAgentId,
      createdAt: roomMessages.createdAt,
    })
    .from(roomMessages)
    .where(
      and(
        eq(roomMessages.id, roomMessageId),
        eq(roomMessages.roomId, roomId),
        eq(roomMessages.companyId, input.companyId),
      ),
    )
    .then((rows) => rows[0] ?? null);
  if (!triggerMessage) return null;

  const recentMessages = await input.db
    .select({
      id: roomMessages.id,
      body: roomMessages.body,
      authorType: roomMessages.authorType,
      authorUserId: roomMessages.authorUserId,
      authorAgentId: roomMessages.authorAgentId,
      createdAt: roomMessages.createdAt,
    })
    .from(roomMessages)
    .where(and(eq(roomMessages.roomId, roomId), eq(roomMessages.companyId, input.companyId)))
    .orderBy(desc(roomMessages.createdAt))
    .limit(10);

  return {
    roomId: room.id,
    roomTitle: room.title,
    standingIssueId: room.standingIssueId,
    triggerMessage: {
      id: triggerMessage.id,
      body:
        triggerMessage.body.length > 4_000
          ? triggerMessage.body.slice(0, 4_000)
          : triggerMessage.body,
      bodyTruncated: triggerMessage.body.length > 4_000,
      authorType: triggerMessage.authorType,
      authorUserId: triggerMessage.authorUserId,
      authorAgentId: triggerMessage.authorAgentId,
      createdAt: triggerMessage.createdAt.toISOString(),
    },
    recentMessages: recentMessages
      .reverse()
      .map((message) => ({
        id: message.id,
        body: message.body.length > 1_000 ? message.body.slice(0, 1_000) : message.body,
        bodyTruncated: message.body.length > 1_000,
        authorType: message.authorType,
        authorUserId: message.authorUserId,
        authorAgentId: message.authorAgentId,
        createdAt: message.createdAt.toISOString(),
      })),
  };
}

export const conferenceRoomWakeContextEnricher: WakeContextEnricher = async (input) => {
  const conferenceRoom = await buildConferenceRoomWakeContext(input);
  if (!conferenceRoom) return null;
  return { conferenceRoom };
};
