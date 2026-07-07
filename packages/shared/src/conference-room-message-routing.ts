import { resolveSeatedAdvisorMentions, type SeatedRoomAdvisor } from "./conference-room-advisor-mentions.js";
import { extractAgentMentionIds } from "./project-mentions.js";
import type { V1ConversationMode } from "./conference-room-modes.js";

export type ConferenceRoomFacilitator = {
  agentId: string;
  name: string;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether the human @mentioned the room facilitator (CEO alias, name, or agent link). */
export function messageMentionsFacilitator(
  body: string,
  facilitator: ConferenceRoomFacilitator | null | undefined,
): boolean {
  if (!body.trim() || !facilitator?.agentId) return false;

  if (/@CEO(?![\w-])/i.test(body)) return true;

  if (extractAgentMentionIds(body).includes(facilitator.agentId)) return true;

  const name = facilitator.name.trim();
  if (name) {
    const pattern = new RegExp(`@${escapeRegExp(name)}(?![\\w-])`, "i");
    if (pattern.test(body)) return true;
  }

  return false;
}

const FACILITATE_VERB_PATTERN =
  /\b(guide|facilitat(?:e|ing|or)|moderat(?:e|ing|or)|lead(?:\s+this)?|steer|run this(?:\s+as)?|work with|collaborat(?:e|ing)|coordinat(?:e|ing)|partner with)\b/i;
const BRAINSTORM_INTENT_PATTERN = /\b(brainstorm(?:ing)?|brain\s*storm)\b/i;

export type ConferenceRoomRoutingInput = {
  body: string;
  conversationMode: V1ConversationMode | string;
  facilitator: ConferenceRoomFacilitator | null | undefined;
  advisors: SeatedRoomAdvisor[];
};

/** Whether the human wants the facilitator to lead (vs a direct advisor-only question). */
export function messageHasFacilitatorIntent(
  body: string,
  conversationMode: V1ConversationMode | string,
): boolean {
  if (conversationMode === "brainstorm") return true;
  if (FACILITATE_VERB_PATTERN.test(body)) return true;
  if (BRAINSTORM_INTENT_PATTERN.test(body)) return true;
  return false;
}

/**
 * Facilitator streams first when:
 * - @CEO (or facilitator) is asked to guide/brainstorm, or
 * - @CEO and a seated advisor appear in the same message (CEO coordinates; advisor follows).
 */
export function shouldRouteFacilitatorFirst(input: ConferenceRoomRoutingInput): boolean {
  if (!messageMentionsFacilitator(input.body, input.facilitator)) return false;
  if (messageHasFacilitatorIntent(input.body, input.conversationMode)) return true;
  return resolveSeatedAdvisorMentions(input.body, input.advisors).length > 0;
}

/** Advisor-only lane: seated advisors were @mentioned and facilitator is not leading this message. */
export function shouldDeferToAdvisorsOnly(input: ConferenceRoomRoutingInput): boolean {
  const advisorMentionIds = resolveSeatedAdvisorMentions(input.body, input.advisors);
  if (advisorMentionIds.length === 0) return false;
  return !shouldRouteFacilitatorFirst(input);
}

/** After facilitator leads, seated advisors mentioned in the same message may still participate. */
export function advisorMentionsAfterFacilitatorFirst(input: ConferenceRoomRoutingInput): string[] {
  if (!shouldRouteFacilitatorFirst(input)) return [];
  return resolveSeatedAdvisorMentions(input.body, input.advisors);
}

export type AgentReplyFollowUpInput = {
  body: string;
  authorAgentId: string;
  facilitator: ConferenceRoomFacilitator | null | undefined;
  advisors: SeatedRoomAdvisor[];
};

/** After a seated advisor (or CEO) reply, route CEO when they @mentioned the facilitator. */
export function shouldRouteFacilitatorAfterAgentReply(input: AgentReplyFollowUpInput): boolean {
  if (!input.body.trim()) return false;
  if (input.authorAgentId === input.facilitator?.agentId) return false;
  return messageMentionsFacilitator(input.body, input.facilitator);
}

/** Seated advisors @mentioned in an agent reply (excluding the author). */
export function advisorMentionsAfterAgentReply(input: AgentReplyFollowUpInput): string[] {
  return resolveSeatedAdvisorMentions(input.body, input.advisors).filter(
    (agentId) => agentId !== input.authorAgentId,
  );
}

export type ConferenceRoomStreamFollowUp =
  | { kind: "facilitator"; replyToAgentMessageId: string }
  | { kind: "advisors"; replyToRoomMessageId: string; agentIds: string[] };

/** Server/client: next stream lane after an agent message is persisted. */
export function resolveAgentReplyFollowUp(
  input: AgentReplyFollowUpInput & { assistantMessageId: string },
  maxAdvisorStreams = 2,
): ConferenceRoomStreamFollowUp | null {
  if (!input.body.trim() || !input.assistantMessageId.trim()) return null;

  if (shouldRouteFacilitatorAfterAgentReply(input)) {
    return { kind: "facilitator", replyToAgentMessageId: input.assistantMessageId };
  }

  const agentIds = advisorMentionsAfterAgentReply(input).slice(0, maxAdvisorStreams);
  if (agentIds.length === 0) return null;

  return {
    kind: "advisors",
    replyToRoomMessageId: input.assistantMessageId,
    agentIds,
  };
}
