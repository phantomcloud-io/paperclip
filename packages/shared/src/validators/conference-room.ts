import { z } from "zod";
import {
  PROPOSAL_APPROVAL_VALUES,
  ROOM_MEMBER_ROLES,
} from "../constants.js";
import { V1_CONVERSATION_MODES } from "../conference-room-modes.js";

/** Create an additional private Proxy conversation (not a project room). */
export const createConferenceRoomSchema = z
  .object({
    title: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

/** POST session-open / mic-open leadership brief. */
export const sessionOpenSchema = z
  .object({
    channel: z.enum(["voice", "text"]).optional().default("voice"),
    /** Client: verbose Proxy intro already delivered for this company. */
    firstUseIntroDelivered: z.boolean().optional().default(false),
  })
  .strict();

/** POST prepare-session-open — read-only proposed greeting (no room write). */
export const prepareSessionOpenSchema = sessionOpenSchema;

/** POST commit-session-open — validate prepared brief and write one opening. */
export const commitSessionOpenSchema = z
  .object({
    briefingId: z.string().uuid(),
    snapshotVersion: z.string().trim().min(1).max(128),
    channel: z.enum(["voice", "text"]).optional().default("voice"),
  })
  .strict();

export const createRoomMessageSchema = z
  .object({
    body: z.string().trim().max(20_000).optional().default(""),
    attachmentAssetIds: z.array(z.string().uuid()).max(5).optional(),
  })
  .strict()
  .refine(
    (value) => value.body.length > 0 || (value.attachmentAssetIds?.length ?? 0) > 0,
    { message: "body or attachmentAssetIds is required" },
  );

export const createAgentRoomMessageSchema = z.object({
  body: z.string().trim().min(1).max(20_000),
  /** When set, idempotently ties this reply to the human message that triggered the wake. */
  inReplyToRoomMessageId: z.string().uuid().optional(),
}).strict();

export const inviteRoomMemberSchema = z.object({
  userId: z.string().trim().min(1),
  role: z.enum(ROOM_MEMBER_ROLES).optional().default("member"),
}).strict();

export const inviteRoomAdvisorSchema = z.object({
  agentId: z.string().uuid(),
}).strict();

export const advisorStreamRequestSchema = z.object({
  /** Human message the advisor should respond to (must already exist in the room). */
  inReplyToRoomMessageId: z.string().uuid(),
}).strict();

export const createProposalSchema = z.object({
  title: z.string().trim().min(1).max(500),
  body: z.string().trim().max(50_000).optional().default(""),
  roomId: z.string().uuid().nullable().optional(),
}).strict();

export const updateProposalSchema = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  body: z.string().trim().max(50_000).optional(),
}).strict().refine((value) => value.title !== undefined || value.body !== undefined, {
  message: "title or body is required",
});

export const submitProposalApprovalSchema = z.object({
  value: z.enum(PROPOSAL_APPROVAL_VALUES),
  note: z.string().trim().max(5_000).optional().nullable(),
}).strict();

export const recordDecisionSchema = z.object({
  summary: z.string().trim().min(1).max(5_000).optional(),
}).strict();

export const assignDecisionSchema = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  description: z.string().trim().max(50_000).optional(),
}).strict();

export const updateRoomSchema = z
  .object({
    standingIssueId: z.string().uuid(),
  })
  .strict();

export const updateRoomModeSchema = z
  .object({
    conversationMode: z.enum(V1_CONVERSATION_MODES).optional(),
    modeObjective: z.string().trim().max(500).nullable().optional(),
    extendBrainstormSession: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.conversationMode !== undefined ||
      value.modeObjective !== undefined ||
      value.extendBrainstormSession === true,
    {
      message: "conversationMode, modeObjective, or extendBrainstormSession is required",
    },
  );

export const facilitatorStreamRequestSchema = z
  .object({
    body: z.string().trim().max(20_000).optional(),
    endBrainstorm: z.boolean().optional(),
    retryUserMessageId: z.string().uuid().optional(),
    replyToAgentMessageId: z.string().uuid().optional(),
    summarizeCompletedIssueId: z.string().uuid().optional(),
    completionSummaryMessageId: z.string().uuid().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.endBrainstorm ||
      value.retryUserMessageId ||
      value.replyToAgentMessageId ||
      value.summarizeCompletedIssueId ||
      (value.body?.trim().length ?? 0) > 0,
    {
      message:
        "body is required unless endBrainstorm, retryUserMessageId, replyToAgentMessageId, or summarizeCompletedIssueId is set",
    },
  );

export type CreateConferenceRoom = z.infer<typeof createConferenceRoomSchema>;
export type SessionOpenRequest = z.infer<typeof sessionOpenSchema>;
export type PrepareSessionOpenRequest = z.infer<typeof prepareSessionOpenSchema>;
export type CommitSessionOpenRequest = z.infer<typeof commitSessionOpenSchema>;
export type CreateRoomMessage = z.infer<typeof createRoomMessageSchema>;
export type CreateAgentRoomMessage = z.infer<typeof createAgentRoomMessageSchema>;
export type InviteRoomMember = z.infer<typeof inviteRoomMemberSchema>;
export type InviteRoomAdvisor = z.infer<typeof inviteRoomAdvisorSchema>;
export type AdvisorStreamRequest = z.infer<typeof advisorStreamRequestSchema>;
export type CreateProposal = z.infer<typeof createProposalSchema>;
export type UpdateProposal = z.infer<typeof updateProposalSchema>;
export type SubmitProposalApproval = z.infer<typeof submitProposalApprovalSchema>;
export type RecordDecision = z.infer<typeof recordDecisionSchema>;
export type AssignDecision = z.infer<typeof assignDecisionSchema>;
export type UpdateRoomMode = z.infer<typeof updateRoomModeSchema>;
export type UpdateRoom = z.infer<typeof updateRoomSchema>;
export type FacilitatorStreamRequest = z.infer<typeof facilitatorStreamRequestSchema>;
