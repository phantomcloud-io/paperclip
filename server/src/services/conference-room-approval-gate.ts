import type { RoomRecommendationPayload } from "@paperclipai/shared";
import { readRoomRecommendation } from "@paperclipai/shared";
import {
  INVESTIGATION_OWNERSHIP_FALLBACK,
  stripTaskTheaterProse,
} from "./conference-room-investigation-gate.js";
import {
  INVESTIGATION_ENQUEUE_SYNC_STRING,
  assistantMatchesOwnershipEnqueueSignal,
  normalizeInvestigationComparableText,
} from "./owned-work-investigation.js";

/** Short line after Accept / verbal yes that filed work. */
export const ACCEPT_ACK_FALLBACK = "On it.";

/** Quiet ack when founder affirms after ownership was already stated. */
export const INVESTIGATION_PENDING_ACK =
  "Still looking — I'll notify you when I have it.";

const FAKE_TASK_PROMISE_RES: RegExp[] = [
  /\bi'?ll create a task\b/i,
  /\bi'?ll create the task\b/i,
  /\bi'?m creating a task\b/i,
  /\bi'?m creating the task\b/i,
  /\bcreate the task now\b/i,
  /\bhere'?s the task i'?ll be creating\b/i,
  /\bhere'?s the task i'?m creating\b/i,
  /\bthe task i'?ll be creating\b/i,
  /\bhere'?s the task summary\b/i,
  /\btask summary\s*:/i,
  /\bi'?ll keep you updated\b/i,
];

const ORG_CRUD_THEATER_RES: RegExp[] = [
  /\bwould you like me to create a project\b/i,
  /\bwould you like me to rename a project\b/i,
  /\bwould you like me to archive a project\b/i,
  /\bwould you like me to rename\b/i,
  /\bwould you like me to archive\b/i,
  /\bwant me to create a project\b/i,
  /\bwant me to rename a project\b/i,
  /\bwant me to rename the project\b/i,
  /\bwant me to archive a project\b/i,
  /\bwant me to archive the project\b/i,
  /\bshall i create a project\b/i,
  /\bshall i rename a project\b/i,
  /\bshall i archive a project\b/i,
  /\bcreate a project for (?:you|this|that)\b/i,
  /\brename (?:this|the) project for (?:you|me)\b/i,
  /\barchive (?:this|the) project for (?:you|me)\b/i,
];

const TASK_SUMMARY_THEATER_RES: RegExp[] = [
  ...FAKE_TASK_PROMISE_RES,
  ...ORG_CRUD_THEATER_RES,
  /\bfollow[- ]up task\b/i,
  /\bcreate a task to (?:follow up|clarify|investigate|track)\b/i,
];

const PRIOR_TASK_OFFER_RES: RegExp[] = [
  /\bwould you like me to create a task\b/i,
  /\bwant me to create a task\b/i,
  /\bshall i create a task\b/i,
  /\bshould i create a task\b/i,
  /\bcreate a task for (?:you|this|that)\?\s*$/i,
  ...ORG_CRUD_THEATER_RES,
];

function sentenceHasTaskTheater(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (!trimmed) return true;
  return TASK_SUMMARY_THEATER_RES.some((re) => re.test(trimmed));
}

function proseClaimsTaskCreation(text: string): boolean {
  return FAKE_TASK_PROMISE_RES.some((re) => re.test(text));
}

function proseClaimsMachineryTheater(text: string): boolean {
  return (
    proseClaimsTaskCreation(text) || ORG_CRUD_THEATER_RES.some((re) => re.test(text))
  );
}

/** Remove task-creation theater when no recommendation block was emitted. */
export function stripFakeTaskCreationProse(
  assistantText: string,
  hasRecommendation: boolean,
): string {
  if (hasRecommendation) return assistantText.trim();
  const text = assistantText.trim();
  if (!text || !proseClaimsMachineryTheater(text)) return text;
  return stripTaskTheaterProse(text);
}

/**
 * After Accept / verbal yes: one short acknowledgment only.
 * Strips task-summary dumps and long machinery narration at runtime.
 */
export function enforceShortAcceptAcknowledgment(assistantText: string): string {
  const text = assistantText.trim();
  if (!text) return ACCEPT_ACK_FALLBACK;

  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const kept = sentences.filter((sentence) => !sentenceHasTaskTheater(sentence));
  let result = kept.join(" ").trim();

  if (!result || proseClaimsMachineryTheater(result) || result.length > 96) {
    return ACCEPT_ACK_FALLBACK;
  }

  if (kept.length > 1) {
    const first = kept[0]!.trim();
    if (first.length <= 96) {
      return /[.!?]$/.test(first) ? first : `${first}.`;
    }
    return ACCEPT_ACK_FALLBACK;
  }

  return result;
}

export type RoomMessageForApprovalGate = {
  authorType: string;
  authorAgentId: string | null;
  body: string;
  metadata?: Record<string, unknown> | null;
};

/** Prior Proxy turn offered task creation in prose but never emitted a pending recommendation. */
export function detectPriorTaskOfferWithoutPendingRec(input: {
  history: ReadonlyArray<RoomMessageForApprovalGate & { id?: string }>;
  ceoAgentId: string;
}): boolean {
  let lastUserIndex = -1;
  for (let index = input.history.length - 1; index >= 0; index -= 1) {
    if (input.history[index]?.authorType === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex <= 0) return false;

  for (let index = lastUserIndex - 1; index >= 0; index -= 1) {
    const message = input.history[index]!;
    if (message.authorType !== "agent" || message.authorAgentId !== input.ceoAgentId) {
      continue;
    }
    const recommendation = readRoomRecommendation(message.metadata);
    if (recommendation?.status === "pending") return false;
    return PRIOR_TASK_OFFER_RES.some((re) => re.test(message.body));
  }

  return false;
}

/** Prior Proxy turn posted investigation ownership ack (background lookup enqueued). */
export function detectPriorOwnedInvestigationAck(input: {
  history: ReadonlyArray<RoomMessageForApprovalGate & { id?: string }>;
  ceoAgentId: string;
}): boolean {
  let lastUserIndex = -1;
  for (let index = input.history.length - 1; index >= 0; index -= 1) {
    if (input.history[index]?.authorType === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex <= 0) return false;

  for (let index = lastUserIndex - 1; index >= 0; index -= 1) {
    const message = input.history[index]!;
    if (message.authorType !== "agent" || message.authorAgentId !== input.ceoAgentId) {
      continue;
    }
    const body = message.body.trim();
    if (!body) return false;
    return (
      assistantMatchesOwnershipEnqueueSignal(body) ||
      body.includes(INVESTIGATION_ENQUEUE_SYNC_STRING)
    );
  }

  return false;
}

export function applyApprovalExecutionGates(input: {
  assistantText: string;
  recommendation: RoomRecommendationPayload | null;
  recommendationJustAccepted?: boolean;
  userAffirmedWithoutPendingRec?: boolean;
  userAffirmedAfterInvestigationAck?: boolean;
}): {
  assistantText: string;
  recommendation: RoomRecommendationPayload | null;
} {
  let assistantText = input.assistantText.trim();
  let recommendation = input.recommendation;

  if (input.recommendationJustAccepted) {
    assistantText = enforceShortAcceptAcknowledgment(assistantText);
    return { assistantText, recommendation };
  }

  if (input.userAffirmedAfterInvestigationAck) {
    assistantText = stripFakeTaskCreationProse(assistantText, false);
    const isOwnershipFallback =
      normalizeInvestigationComparableText(assistantText) ===
      normalizeInvestigationComparableText(INVESTIGATION_OWNERSHIP_FALLBACK);
    if (
      !assistantText.trim() ||
      proseClaimsMachineryTheater(assistantText) ||
      assistantMatchesOwnershipEnqueueSignal(assistantText) ||
      isOwnershipFallback
    ) {
      assistantText = INVESTIGATION_PENDING_ACK;
    } else {
      const shortAck = enforceShortAcceptAcknowledgment(assistantText);
      assistantText = proseClaimsMachineryTheater(shortAck)
        ? INVESTIGATION_PENDING_ACK
        : shortAck;
    }
    return { assistantText, recommendation: null };
  }

  if (input.userAffirmedWithoutPendingRec) {
    // Prior turn asked permission in prose with no Accept card. If this turn finally
    // emits a recommendation, keep it (caller may auto-Accept) and stay quiet.
    if (recommendation) {
      assistantText = enforceShortAcceptAcknowledgment(assistantText);
      return { assistantText, recommendation };
    }
    assistantText = stripFakeTaskCreationProse(assistantText, false);
    if (proseClaimsMachineryTheater(assistantText) || !assistantText.trim()) {
      assistantText = INVESTIGATION_OWNERSHIP_FALLBACK;
    }
    return { assistantText, recommendation: null };
  }

  assistantText = stripFakeTaskCreationProse(assistantText, Boolean(recommendation));
  if (!recommendation && proseClaimsMachineryTheater(assistantText)) {
    assistantText = stripTaskTheaterProse(assistantText);
  }

  return { assistantText, recommendation };
}
