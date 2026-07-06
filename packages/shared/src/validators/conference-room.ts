import { z } from "zod";
import {
  PROPOSAL_APPROVAL_VALUES,
  ROOM_MEMBER_ROLES,
} from "../constants.js";

export const createRoomMessageSchema = z.object({
  body: z.string().trim().min(1).max(20_000),
}).strict();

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
