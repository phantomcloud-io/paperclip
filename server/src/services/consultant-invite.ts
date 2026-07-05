import type { Db } from "@paperclipai/db";
import { shouldAutoJoinDefaultConferenceRoom } from "@paperclipai/shared";
import { conferenceRoomService } from "./conference-rooms.js";

export async function applyConsultantInviteSideEffects(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    invitedByUserId: string | null;
    defaultsPayload: Record<string, unknown> | null | undefined;
  },
) {
  if (!shouldAutoJoinDefaultConferenceRoom(input.defaultsPayload)) return null;
  const rooms = conferenceRoomService(db);
  return rooms.ensureDefaultRoomMembershipForUser(
    input.companyId,
    input.userId,
    input.invitedByUserId,
  );
}
