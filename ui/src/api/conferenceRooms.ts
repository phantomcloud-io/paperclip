import type {
  AssignDecision,
  CreateProposal,
  CreateRoomMessage,
  DecisionAssignment,
  DecisionDetail,
  InviteRoomAdvisor,
  InviteRoomMember,
  Proposal,
  Room,
  RoomDetail,
  RoomMember,
  RoomMessage,
  RoomMessageAttachmentRecord,
  RoomParticipant,
  SubmitProposalApproval,
  UpdateRoomMode,
  V1ConversationMode,
} from "@paperclipai/shared";
import { api } from "./client";

export type AssignToCeoResult = {
  assignment: DecisionAssignment;
  issue: { id: string; identifier: string | null; title: string };
  decision: { id: string; summary: string; outcome: string };
};

export type ApprovalResult = {
  approval: { id: string; value: string };
  proposal: Proposal;
  decision?: { id: string; summary: string; outcome: string };
};

export const conferenceRoomsApi = {
  list: (companyId: string) =>
    api.get<Room[]>(`/companies/${companyId}/conference-rooms`),

  get: (roomId: string) =>
    api.get<RoomDetail>(`/conference-rooms/${roomId}`),

  updateMode: (roomId: string, body: UpdateRoomMode) =>
    api.patch<Room>(`/conference-rooms/${roomId}/mode`, body),

  update: (roomId: string, body: { standingIssueId: string }) =>
    api.patch<Room>(`/conference-rooms/${roomId}`, body),

  inviteMember: (roomId: string, body: InviteRoomMember) =>
    api.post<RoomMember>(`/conference-rooms/${roomId}/members`, body),

  inviteAdvisor: (roomId: string, body: InviteRoomAdvisor) =>
    api.post<RoomParticipant>(`/conference-rooms/${roomId}/advisors`, body),

  removeAdvisor: (roomId: string, agentId: string) =>
    api.delete<RoomParticipant>(`/conference-rooms/${roomId}/advisors/${agentId}`),

  listAdvisors: (roomId: string) =>
    api.get<
      Array<{
        participant: RoomParticipant;
        agentId: string;
        name: string;
        role: string;
        title: string | null;
      }>
    >(`/conference-rooms/${roomId}/advisors`),

  removeMember: (roomId: string, userId: string) =>
    api.delete<RoomMember>(`/conference-rooms/${roomId}/members/${userId}`),

  listMessages: (roomId: string) =>
    api.get<RoomMessage[]>(`/conference-rooms/${roomId}/messages`),

  postMessage: (roomId: string, body: CreateRoomMessage) =>
    api.post<RoomMessage>(`/conference-rooms/${roomId}/messages`, body),

  uploadAttachment: (roomId: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return api.postForm<RoomMessageAttachmentRecord>(`/conference-rooms/${roomId}/attachments`, form);
  },

  listProposals: (roomId: string) =>
    api.get<Proposal[]>(`/conference-rooms/${roomId}/proposals`),

  createProposal: (roomId: string, body: CreateProposal) =>
    api.post<Proposal>(`/conference-rooms/${roomId}/proposals`, body),

  submitApproval: (proposalId: string, body: SubmitProposalApproval) =>
    api.post<ApprovalResult>(`/proposals/${proposalId}/approvals`, body),

  rejectProposal: (proposalId: string, note?: string) =>
    api.post<{ proposal: Proposal }>(`/proposals/${proposalId}/reject`, { note }),

  deleteProposal: (proposalId: string) =>
    api.delete<{ id: string }>(`/proposals/${proposalId}`),

  getDecision: (decisionId: string) =>
    api.get<DecisionDetail>(`/decisions/${decisionId}`),

  assignToCeo: (decisionId: string, body: AssignDecision = {}) =>
    api.post<AssignToCeoResult>(`/decisions/${decisionId}/assign`, body),

  acceptRecommendation: (
    roomId: string,
    messageId: string,
    body: { title?: string; description?: string; assigneeAgentId?: string } = {},
  ) =>
    api.post<{
      message: RoomMessage;
      issue: { id: string; identifier: string | null; title: string };
    }>(`/conference-rooms/${roomId}/messages/${messageId}/recommendation/accept`, body),

  dismissRecommendation: (roomId: string, messageId: string) =>
    api.post<{ message: RoomMessage }>(
      `/conference-rooms/${roomId}/messages/${messageId}/recommendation/dismiss`,
      {},
    ),

  dismissCompletionSummary: (roomId: string, messageId: string) =>
    api.post<{ message: RoomMessage }>(
      `/conference-rooms/${roomId}/messages/${messageId}/completion-summary/dismiss`,
      {},
    ),

  forceStopBrainstorm: (roomId: string) =>
    api.post<Room>(`/conference-rooms/${roomId}/brainstorm/force-stop`, {}),

  liveUrl: (roomId: string) => `/api/conference-rooms/${roomId}/live`,
};
