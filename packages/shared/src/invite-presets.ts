import type { HumanCompanyMembershipRole } from "./constants.js";

export const INVITE_KINDS = ["consultant"] as const;
export type InviteKind = (typeof INVITE_KINDS)[number];

export const PERMISSION_PRESETS = ["consultant"] as const;
export type PermissionPreset = (typeof PERMISSION_PRESETS)[number];

export const CONSULTANT_MEMBERSHIP_ROLE = "consultant" satisfies HumanCompanyMembershipRole;

/** Company roles that auto-join the default Conference Room on membership accept. */
export const CONFERENCE_ROOM_AUTO_JOIN_MEMBERSHIP_ROLES = [
  "owner",
  "admin",
  "operator",
  "viewer",
  "consultant",
] as const satisfies readonly HumanCompanyMembershipRole[];

/** Default consultant room access window (24 hours). */
export const DEFAULT_CONSULTANT_ROOM_ACCESS_MS = 24 * 60 * 60 * 1000;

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

export function extractHumanInviteRole(
  defaultsPayload: Record<string, unknown> | null | undefined,
): HumanCompanyMembershipRole | null {
  const parsed = parseInviteDefaultsPayload(defaultsPayload);
  if (extractInviteKind(parsed) === "consultant") return CONSULTANT_MEMBERSHIP_ROLE;
  const human = parsed?.human;
  if (!human || typeof human !== "object" || Array.isArray(human)) return null;
  const role = (human as Record<string, unknown>).role;
  if (typeof role !== "string") return null;
  if (role === "member") return "operator";
  return CONFERENCE_ROOM_AUTO_JOIN_MEMBERSHIP_ROLES.includes(role as HumanCompanyMembershipRole)
    ? (role as HumanCompanyMembershipRole)
    : null;
}

export function shouldAutoJoinDefaultConferenceRoomForMembershipRole(
  role: string | null | undefined,
): boolean {
  if (!role) return false;
  if (role === "member") return true;
  return CONFERENCE_ROOM_AUTO_JOIN_MEMBERSHIP_ROLES.includes(role as HumanCompanyMembershipRole);
}

export function resolveConsultantRoomExpiresAt(
  membershipRole: string | null | undefined,
  nowMs: number = Date.now(),
): Date | null {
  if (membershipRole !== CONSULTANT_MEMBERSHIP_ROLE) return null;
  return new Date(nowMs + DEFAULT_CONSULTANT_ROOM_ACCESS_MS);
}

export function resolveConferenceRoomMemberRole(
  membershipRole: string | null | undefined,
): "host" | "member" | "guest" {
  if (membershipRole === "owner" || membershipRole === "admin") return "host";
  if (membershipRole === CONSULTANT_MEMBERSHIP_ROLE) return "guest";
  return "member";
}

export function formatConsultantRoomAccessRemaining(
  expiresAt: Date | string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!expiresAt) return null;
  const remainingMs = new Date(expiresAt).getTime() - nowMs;
  if (remainingMs <= 0) return null;
  const hours = Math.ceil(remainingMs / (60 * 60 * 1000));
  if (hours >= 2) return `Consultant access · expires in ${hours}h`;
  const minutes = Math.max(1, Math.ceil(remainingMs / (60 * 1000)));
  return `Consultant access · expires in ${minutes}m`;
}

export function shouldAutoJoinDefaultConferenceRoom(
  defaultsPayload: Record<string, unknown> | null | undefined,
  membershipRole?: string | null,
): boolean {
  const parsed = parseInviteDefaultsPayload(defaultsPayload);
  const conferenceRoom = parsed?.conferenceRoom;
  if (conferenceRoom && typeof conferenceRoom === "object" && !Array.isArray(conferenceRoom)) {
    const autoJoin = (conferenceRoom as Record<string, unknown>).autoJoinDefaultRoom;
    if (autoJoin === false) return false;
  }

  const role = membershipRole ?? extractHumanInviteRole(defaultsPayload);
  return shouldAutoJoinDefaultConferenceRoomForMembershipRole(role);
}

export function isConsultantMembershipRole(role: string | null | undefined): boolean {
  return role === CONSULTANT_MEMBERSHIP_ROLE;
}

export function consultantConferenceRoomPath(issuePrefix: string): string {
  const normalized = issuePrefix.trim();
  if (!normalized) return "/board-chat";
  return `/${normalized}/board-chat`;
}
