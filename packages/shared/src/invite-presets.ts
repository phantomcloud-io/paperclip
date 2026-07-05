import type { HumanCompanyMembershipRole } from "./constants.js";

export const INVITE_KINDS = ["consultant"] as const;
export type InviteKind = (typeof INVITE_KINDS)[number];

export const PERMISSION_PRESETS = ["consultant"] as const;
export type PermissionPreset = (typeof PERMISSION_PRESETS)[number];

export const CONSULTANT_MEMBERSHIP_ROLE = "consultant" satisfies HumanCompanyMembershipRole;

export type ConsultantInviteDefaultsPayload = {
  inviteKind: "consultant";
  permissionPreset: "consultant";
  conferenceRoom: {
    autoJoinDefaultRoom: true;
  };
  human: {
    role: typeof CONSULTANT_MEMBERSHIP_ROLE;
    grants: [];
  };
};

export function buildConsultantInviteDefaultsPayload(): ConsultantInviteDefaultsPayload {
  return {
    inviteKind: "consultant",
    permissionPreset: "consultant",
    conferenceRoom: { autoJoinDefaultRoom: true },
    human: { role: CONSULTANT_MEMBERSHIP_ROLE, grants: [] },
  };
}

export function parseInviteDefaultsPayload(
  defaultsPayload: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!defaultsPayload || typeof defaultsPayload !== "object") return null;
  return defaultsPayload;
}

export function extractInviteKind(
  defaultsPayload: Record<string, unknown> | null | undefined,
): InviteKind | null {
  const parsed = parseInviteDefaultsPayload(defaultsPayload);
  const inviteKind = parsed?.inviteKind;
  return inviteKind === "consultant" ? inviteKind : null;
}

export function extractPermissionPreset(
  defaultsPayload: Record<string, unknown> | null | undefined,
): PermissionPreset | null {
  const parsed = parseInviteDefaultsPayload(defaultsPayload);
  const preset = parsed?.permissionPreset;
  return preset === "consultant" ? preset : null;
}

export function shouldAutoJoinDefaultConferenceRoom(
  defaultsPayload: Record<string, unknown> | null | undefined,
): boolean {
  const parsed = parseInviteDefaultsPayload(defaultsPayload);
  if (extractInviteKind(parsed) === "consultant") return true;
  const conferenceRoom = parsed?.conferenceRoom;
  if (!conferenceRoom || typeof conferenceRoom !== "object" || Array.isArray(conferenceRoom)) {
    return false;
  }
  return (conferenceRoom as Record<string, unknown>).autoJoinDefaultRoom === true;
}

export function isConsultantMembershipRole(role: string | null | undefined): boolean {
  return role === CONSULTANT_MEMBERSHIP_ROLE;
}

export function consultantConferenceRoomPath(issuePrefix: string): string {
  const normalized = issuePrefix.trim();
  if (!normalized) return "/board-chat";
  return `/${normalized}/board-chat`;
}
