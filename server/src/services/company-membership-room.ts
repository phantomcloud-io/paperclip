import type { Db } from "@paperclipai/db";
import type { HumanCompanyMembershipRole } from "@paperclipai/shared";
import {
  resolveConsultantRoomExpiresAt,
  shouldAutoJoinDefaultConferenceRoom,
} from "@paperclipai/shared";
import { conferenceRoomService } from "./conference-rooms.js";

export async function applyCompanyMembershipRoomSideEffects(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    invitedByUserId: string | null;
    membershipRole: HumanCompanyMembershipRole | string;
    defaultsPayload?: Record<string, unknown> | null | undefined;
  },
) {
  if (
    !shouldAutoJoinDefaultConferenceRoom(input.defaultsPayload, input.membershipRole)
  ) {
    return null;
  }

  const rooms = conferenceRoomService(db);
  return rooms.ensureDefaultRoomMembershipForUser(
    input.companyId,
    input.userId,
    input.invitedByUserId,
    {
      expiresAt: resolveConsultantRoomExpiresAt(input.membershipRole),
      membershipRole: input.membershipRole,
    },
  );
}

/** @deprecated Use applyCompanyMembershipRoomSideEffects */
export async function applyConsultantInviteSideEffects(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    invitedByUserId: string | null;
    defaultsPayload: Record<string, unknown> | null | undefined;
  },
) {
  return applyCompanyMembershipRoomSideEffects(db, {
    ...input,
    membershipRole: "consultant",
  });
}
