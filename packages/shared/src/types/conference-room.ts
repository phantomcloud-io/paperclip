import type {
  DecisionOutcome,
  DecisionTimelineEventType,
  ProposalApprovalValue,
  ProposalSource,
  ProposalStatus,
  RoomKind,
  RoomLiveEventType,
  RoomMemberRole,
  RoomMessageAuthorType,
  RoomStatus,
} from "../constants.js";
import type { ConversationMode } from "../conference-room-modes.js";

export interface Room {
  id: string;
  companyId: string;
  title: string;
  kind: RoomKind | string;
  status: RoomStatus | string;
  standingIssueId: string | null;
  conversationMode: ConversationMode | string;
  modeObjective: string | null;
  modeStartedAt: Date | string | null;
  modeExpiresAt: Date | string | null;
  createdByUserId: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface RoomMember {
  id: string;
  roomId: string;
  companyId: string;
  userId: string;
  role: RoomMemberRole | string;
  joinedAt: Date | string;
  expiresAt: Date | string | null;
  leftAt: Date | string | null;
}

export interface RoomParticipant {
  id: string;
  roomId: string;
  companyId: string;
  participantType: string;
  userId: string | null;
  agentId: string | null;
  role: string;
  joinedAt: Date | string;
  leftAt: Date | string | null;
}

export interface RoomMessage {
  id: string;
  roomId: string;
  companyId: string;
  authorType: RoomMessageAuthorType | string;
  authorUserId: string | null;
  authorAgentId: string | null;
  body: string;
  metadata: Record<string, unknown> | null;
  createdAt: Date | string;
}

export interface Proposal {
  id: string;
  companyId: string;
  roomId: string | null;
  source: ProposalSource | string;
  title: string;
  body: string;
  status: ProposalStatus | string;
  createdByUserId: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface ProposalApproval {
  id: string;
  proposalId: string;
  companyId: string;
  principalType: string;
  principalId: string;
  value: ProposalApprovalValue | string;
  note: string | null;
  createdAt: Date | string;
}

export interface Decision {
  id: string;
  companyId: string;
  proposalId: string;
  roomId: string | null;
  summary: string;
  outcome: DecisionOutcome | string;
  createdAt: Date | string;
}

export interface DecisionTimelineEvent {
  id: string;
  companyId: string;
  decisionId: string | null;
  proposalId: string;
  eventType: DecisionTimelineEventType | string;
  actorType: string;
  actorId: string | null;
  payload: Record<string, unknown> | null;
  createdAt: Date | string;
}

export interface DecisionAssignment {
  id: string;
  decisionId: string;
  companyId: string;
  issueId: string;
  assigneeAgentId: string | null;
  assignedByUserId: string | null;
  createdAt: Date | string;
}

export interface RoomDetail extends Room {
  members: RoomMember[];
  participants: RoomParticipant[];
}

export interface DecisionDetail extends Decision {
  timeline: DecisionTimelineEvent[];
  assignments: DecisionAssignment[];
  proposal: Proposal;
}

export interface RoomLiveEvent {
  id: number;
  roomId: string;
  companyId: string;
  type: RoomLiveEventType;
  createdAt: string;
  payload: Record<string, unknown>;
}

/** Ephemeral human currently connected to a room live channel (not the invite roster). */
export interface RoomPresenceParticipant {
  userId: string;
  name: string | null;
  image: string | null;
  joinedAt: string;
}
