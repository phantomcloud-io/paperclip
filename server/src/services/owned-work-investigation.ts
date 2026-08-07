/**
 * Durable owned-work investigation jobs — enqueue on knowledge miss,
 * claim-before-process, post follow-up room message when ready.
 */

import { and, eq, ilike, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, ownedWorkJobs, roomMessages } from "@paperclipai/db";
import type { CompanyKnowledgeChunk, CompanyKnowledgeRetrieveResult, PaperclipPluginManifestV1, RoomRecommendationPayload, RoomResponsibility } from "@paperclipai/shared";
import {
  isKnowledgeRetrievalComplete,
  knowledgeRetrievalNeedsInvestigation,
} from "@paperclipai/shared";
import {
  isInvestigationIntent,
  isWeakInvestigationReply,
  normalizeInvestigationEnglishContractions,
  resolvePriorSubstantiveUserQuestion,
} from "./conference-room-investigation-gate.js";
import { reconcileKnowledgeRetrievalResponsibility } from "./conference-room-responsibility-policy.js";
import { isAffirmativeUserReply } from "./conference-room-facilitator-stream.js";
import type { UnderstandingVerdict } from "./working-understanding-bundle.js";
import {
  assessKnowledgeAdequacy,
  buildInlineGroundedKnowledgeAnswer,
  hashKnowledgeQuery,
  truncateKnowledgeExcerpt,
  type KnowledgeAdequacy,
} from "./conference-room-knowledge-context.js";
import {
  retrieveInvestigationEvidence,
  truncateRoomMessageExcerpt,
  type InvestigationEvidence,
} from "./investigation-retrieval.js";
import { formatProjectMemoryForFounder } from "./project-memory.js";
import { evaluateAgentInvokabilityFromDb } from "./agent-invokability.js";
import { logActivity } from "./activity-log.js";
import {
  LLM_WIKI_PLUGIN_KEY,
  WIKI_MAINTAINER_AGENT_KEY,
} from "./capability-staffing.js";
import { pluginManagedAgentService } from "./plugin-managed-agents.js";
import { pluginRegistryService } from "./plugin-registry.js";
import { logger } from "../middleware/logger.js";

export const INVESTIGATION_ENQUEUE_SYNC_STRING =
  "I don't have a definitive answer yet. I'll look into it and get back to you once I do.";

/** Honest gap when enqueue fails — never claim background lookup without a durable job id. */
export const INVESTIGATION_ENQUEUE_GAP_STRING =
  "I don't have that available right now, and I couldn't start a background look-up. Please try asking again in a moment.";

export const INVESTIGATION_ANSWER_MISS_BODY =
  "I looked through our documentation, related work, and prior conversation and couldn't find a recorded answer for that yet.";

/** Founder-facing copy when a durable specialist wakeup succeeded (receipt-before-promise). */
export const INVESTIGATION_SPECIALIST_ESCALATION_BODY =
  "I couldn't find a recorded answer in our documentation, related work, or prior conversation yet. I'm checking with our knowledge specialist and I'll notify you when I have it.";

const DEFAULT_OWNED_WORK_RETRIEVAL_LIMIT = 15;
const DEFAULT_CLAIM_LIMIT = 20;
const DEFAULT_ANSWER_SNIPPET_CHARS = 120;
const DEFAULT_WIKI_EXCERPT_CHARS = 220;
/** Reclaim jobs stuck in running after process crash / hung retrieval. */
export const OWNED_WORK_STALE_RUNNING_MS = 5 * 60 * 1000;
const DEFAULT_HEAL_LIMIT = 20;

export function normalizeInvestigationComparableText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function assistantMatchesOwnershipEnqueueSignal(assistantText: string): boolean {
  const normalized = normalizeInvestigationComparableText(assistantText);
  const signal = normalizeInvestigationComparableText(INVESTIGATION_ENQUEUE_SYNC_STRING);
  return normalized === signal;
}

/**
 * True when postRoomMessage returned the sync ack (or any body other than the
 * investigation answer) — historically caused by reply-dedup against the enqueue ack.
 */
export function isOwnedWorkCompletionPostSwallowed(
  postedBody: string,
  expectedAnswerBody: string,
): boolean {
  const posted = normalizeInvestigationComparableText(postedBody);
  const expected = normalizeInvestigationComparableText(expectedAnswerBody);
  if (posted === expected) return false;
  return true;
}

/** Metadata on completion room messages — omit voiceDisposition so reply-TTS can speak. */
export function buildOwnedWorkCompletionMessageMetadata(input: {
  ownedWorkJobId: string;
}): Record<string, unknown> {
  return {
    ownedWorkJobId: input.ownedWorkJobId,
    ownedWorkResult: true,
  };
}

const ASSISTANT_NEEDS_OWNED_INVESTIGATION_RES: RegExp[] = [
  /\bcreate (?:a|the) task\b/i,
  /\bwould you like me to create (?:a|the) task\b/i,
  /\bwould you like me to proceed\b/i,
  /\bwant me to proceed\b/i,
  /\bit might require checking\b/i,
  /\bthis may require checking\b/i,
  /\bchecking previous discussions\b/i,
  /\bmight require checking\b/i,
  /\bmay need to be referenced\b/i,
  /\bthis may need to be referenced\b/i,
  /\bmay need to be checked\b/i,
  /\bthis may need to be checked\b/i,
  /\bearlier discussions\b/i,
  /\bclarify with the team\b/i,
  /\b(?:may be|might be) documented\b/i,
  /\bpast discussions\b/i,
  /\blet me do that now\b/i,
  /\blet me (?:look|check|track|find|investigate)\b/i,
  /\bi'?ll (?:look into|follow up|get back|keep you updated|check|investigate|report back)\b/i,
  /\bi will (?:look into|follow up|get back|keep you updated|check|investigate|report back)\b/i,
  /\bi(?:'?ll| will) investigate\b/i,
  /\breport back\b/i,
  /\bi(?:'?ll| will) keep you updated\b/i,
  /\bi currently don'?t have\b/i,
  /\bi don'?t have the specifics\b/i,
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  /\b(?:don'?t|do not) have the specifics\b/i,
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  /\bmay need to be referenced from earlier discussions or documents\b/i,
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  /\bwould you like me to create a task to follow up and gather\b/i,
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  /\bcreate a task to follow up and gather\b/i,
];

/** Soft ownership / follow-up promises that are illegal without ownedWorkJobId. */
const OWNERSHIP_FOLLOW_UP_PROMISE_RES: RegExp[] = [
  /\bi(?:'?ll| will) (?:look into|investigate|check|track|find out|follow up|report back|get back|keep you updated)\b/i,
  /\blet me (?:look into|investigate|check|track|find out)\b/i,
  /\bi(?:'?ll| will) notify you\b/i,
  /\breport back\b/i,
  /\bget back to you\b/i,
  /\bkeep you updated\b/i,
  /\btrack it down\b/i,
];

const WOULD_YOU_LIKE_ME_TO_PRODUCE_RE =
  /\bwould you like me to (?:create|build|hire|write|draft|implement|fix|ship|deploy|develop|produce|prepare|launch)\b/i;

function reconcileOwnedWorkResponsibility(input: {
  responsibility?: RoomResponsibility | null;
  blockValid?: boolean;
  assistantText: string;
  rawAssistantText?: string;
  hasTaskRecommendation?: boolean;
}): RoomResponsibility | null | undefined {
  if (!input.blockValid || !input.responsibility) return input.responsibility;
  return reconcileKnowledgeRetrievalResponsibility({
    responsibility: input.responsibility,
    assistantText: input.assistantText,
    rawAssistantText: input.rawAssistantText,
    hasTaskRecommendation: input.hasTaskRecommendation,
  });
}

/** Assistant prose that defers lookup instead of owning it — enqueue even when wiki chunks matched. */
export function assistantNeedsOwnedInvestigation(assistantText: string): boolean {
  const text = normalizeInvestigationEnglishContractions(assistantText.trim());
  if (!text) return false;
  if (ASSISTANT_NEEDS_OWNED_INVESTIGATION_RES.some((re) => re.test(text))) return true;
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (/\bi (?:currently )?don't have\b/i.test(text)) return true;
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (/\bi (?:currently )?don't know\b/i.test(text)) return true;
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (
    /\bi (?:can't|couldn't) find\b/i.test(text) &&
    !/\brecorded (?:answer|decision)\b/i.test(text)
  ) {
    return true;
  }
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (/\b(?:not available|unable to (?:locate|find))\b/i.test(text)) return true;
  if (/\bi don't have the specific details\b/i.test(text) && /\?/.test(text)) return true;
  if (/\bwould you like me to\b/i.test(text) && !WOULD_YOU_LIKE_ME_TO_PRODUCE_RE.test(text)) {
    return true;
  }
  return false;
}

/**
 * True when assistant text promises a follow-up / background look-up.
 * Illegal without ownedWorkJobId (Slice 0 fail-closed invariant).
 */
export function assistantPromisesOwnedFollowUp(assistantText: string): boolean {
  const text = normalizeInvestigationEnglishContractions(assistantText.trim());
  if (!text) return false;
  if (assistantMatchesOwnershipEnqueueSignal(text)) return true;
  // Gap copy is honest non-ownership — never treat as a follow-up promise.
  if (
    normalizeInvestigationComparableText(text) ===
    normalizeInvestigationComparableText(INVESTIGATION_ENQUEUE_GAP_STRING)
  ) {
    return false;
  }
  return OWNERSHIP_FOLLOW_UP_PROMISE_RES.some((re) => re.test(text));
}

export function resolveInvestigationEnqueueQuery(input: {
  humanText: string;
  investigationQuery?: string;
  messages?: ReadonlyArray<{ authorType: string; body: string }>;
}): string {
  if (input.investigationQuery?.trim()) return input.investigationQuery.trim();
  const humanText = input.humanText.trim();
  if (isAffirmativeUserReply(humanText) && input.messages?.length) {
    const prior = resolvePriorSubstantiveUserQuestion(input.messages);
    if (prior) return prior;
  }
  return humanText;
}

/**
 * Imperative discovery + explicit deferral — founder is assigning investigation ownership.
 * Narrower than isInvestigationIntent so pure recall ("What did we decide about X?")
 * can still inline when wiki knowledge is adequate.
 */
const INVESTIGATION_OWNERSHIP_INTENT_RES: RegExp[] = [
  // Imperative discovery
  /\blook into\b/i,
  /\binvestigate\b/i,
  /\bfind out\b/i,
  /\bfigure out\b/i,
  /\bdig into\b/i,
  /\bget back to me when\b/i,
  // Explicit deferral
  /\bget back to me\b/i,
  /\bwhen you know\b/i,
  /\breport back\b/i,
  /\bown the investigation\b/i,
];

/**
 * True when the founder is assigning investigation ownership (not pure recall).
 * Product rule: routing determines ownership; knowledge determines execution.
 * Ownership intent → Path B enqueue even when wiki adequacy is adequate.
 */
export function investigationOwnershipIntentWins(humanText: string): boolean {
  const text = humanText.trim();
  if (!text) return false;
  return INVESTIGATION_OWNERSHIP_INTENT_RES.some((re) => re.test(text));
}

export function shouldEnqueueOwnedWorkInvestigation(input: {
  humanText: string;
  knowledgeAdequacy?: KnowledgeAdequacy;
  assistantText: string;
  /** Pre-gate assistant text — deferral signals stripped by investigation gate still enqueue. */
  rawAssistantText?: string;
  hasRecommendation: boolean;
  /** When true, skip legacy isInvestigationIntent — responsibility block already classified the turn. */
  treatAsInvestigation?: boolean;
  responsibility?: RoomResponsibility | null;
  blockValid?: boolean;
}): boolean {
  const isInvestigation =
    input.treatAsInvestigation === true ||
    (input.treatAsInvestigation !== false && isInvestigationIntent(input.humanText));
  if (!isInvestigation) return false;
  if (input.hasRecommendation) return false;

  const responsibility = reconcileOwnedWorkResponsibility({
    responsibility: input.responsibility,
    blockValid: input.blockValid,
    assistantText: input.assistantText,
    rawAssistantText: input.rawAssistantText,
    hasTaskRecommendation: input.hasRecommendation,
  });

  if (responsibility && input.blockValid && isKnowledgeRetrievalComplete(responsibility)) {
    return false;
  }

  // Architecture D: inadequate → enqueue. Adequate → enqueue only when ownership intent wins
  // (imperative discovery / explicit deferral). Pure recall stays Path A inline.
  const adequacy = input.knowledgeAdequacy ?? { adequate: false, reason: "no_chunks" as const, topScore: null, chunkCount: 0 };
  if (!adequacy.adequate) return true;
  return investigationOwnershipIntentWins(input.humanText);
}

function assistantNeedsInlineGroundedRewrite(input: {
  assistantText: string;
  rawAssistantText?: string;
  responsibility?: RoomResponsibility | null;
  blockValid?: boolean;
  hasTaskRecommendation?: boolean;
}): boolean {
  const responsibility = reconcileOwnedWorkResponsibility({
    responsibility: input.responsibility,
    blockValid: input.blockValid,
    assistantText: input.assistantText,
    rawAssistantText: input.rawAssistantText,
    hasTaskRecommendation: input.hasTaskRecommendation,
  });

  if (input.blockValid && responsibility) {
    if (isKnowledgeRetrievalComplete(responsibility)) return false;
    if (knowledgeRetrievalNeedsInvestigation(responsibility)) return true;
    return false;
  }

  if (assistantNeedsOwnedInvestigation(input.assistantText)) return true;
  if (isWeakInvestigationReply(input.assistantText)) return true;
  if (assistantMatchesOwnershipEnqueueSignal(input.assistantText)) return true;
  const rawText = input.rawAssistantText?.trim();
  if (rawText && rawText !== input.assistantText.trim()) {
    if (assistantNeedsOwnedInvestigation(rawText)) return true;
    if (isWeakInvestigationReply(rawText)) return true;
  }
  return false;
}

export function buildInvestigationAnswerSnippet(
  answerBody: string,
  maxChars = DEFAULT_ANSWER_SNIPPET_CHARS,
): string {
  const normalized = answerBody.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1)}…`;
}

function formatDocumentationSection(
  chunks: ReadonlyArray<CompanyKnowledgeChunk>,
  opts: { maxChunks?: number; maxExcerptChars?: number } = {},
): string {
  const maxChunks = opts.maxChunks ?? 5;
  const maxExcerptChars = opts.maxExcerptChars ?? DEFAULT_WIKI_EXCERPT_CHARS;
  const top = chunks.slice(0, maxChunks);
  const lines = ["Here's what I found in our documentation:"];

  for (const chunk of top) {
    const heading = chunk.title?.trim() || chunk.path.split("/").pop() || chunk.path;
    const excerpt = truncateKnowledgeExcerpt(chunk.text, maxExcerptChars);
    lines.push(`- **${heading}** (\`${chunk.path}\`): ${excerpt}`);
  }

  return lines.join("\n");
}

export function buildInvestigationAnswerFromChunks(
  chunks: ReadonlyArray<CompanyKnowledgeChunk>,
  opts: { maxChunks?: number; maxExcerptChars?: number } = {},
): { answerBody: string; answerSnippet: string } {
  const answerBody = formatDocumentationSection(chunks, opts);
  return {
    answerBody,
    answerSnippet: buildInvestigationAnswerSnippet(answerBody),
  };
}

function buildRelatedWorkSection(relatedWork: InvestigationEvidence["relatedWork"]): string | null {
  if (relatedWork.length === 0) return null;
  const lines = ["Related work:"];
  for (const item of relatedWork) {
    lines.push(`- **${item.identifier}** ${item.title}: ${item.snippet}`);
  }
  return lines.join("\n");
}

function buildPriorConversationSection(
  roomMessages: InvestigationEvidence["roomMessages"],
): string | null {
  if (roomMessages.length === 0) return null;
  const lines = ["From our earlier conversation:"];
  for (const message of roomMessages) {
    lines.push(`- ${truncateRoomMessageExcerpt(message.body)}`);
  }
  return lines.join("\n");
}

function buildProjectMemorySection(evidence: InvestigationEvidence): string | null {
  if (!evidence.projectMemory) return null;
  return formatProjectMemoryForFounder(evidence.projectMemory, evidence.projectName ?? undefined);
}

function pickInvestigationSnippetSource(sections: string[]): string {
  for (const section of sections) {
    const lines = section.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length <= 1) continue;
    const firstItem = lines.slice(1).find((line) => line.replace(/^[-*]\s*/, "").trim().length > 0);
    if (firstItem) {
      return firstItem.replace(/^[-*]\s*/, "").replace(/\*\*/g, "").trim();
    }
  }
  return sections[0]?.replace(/\*\*/g, "").trim() ?? INVESTIGATION_ANSWER_MISS_BODY;
}

export function isInvestigationEvidenceMiss(evidence: InvestigationEvidence): boolean {
  return (
    evidence.wikiChunks.length === 0 &&
    evidence.relatedWork.length === 0 &&
    evidence.roomMessages.length === 0 &&
    !evidence.projectMemory
  );
}

export function isInvestigationAnswerMissBody(answerBody: string): boolean {
  return answerBody.trim() === INVESTIGATION_ANSWER_MISS_BODY;
}

export function buildOwnedWorkSpecialistWakeupInstruction(input: {
  query: string;
  roomId: string;
  triggerMessageId: string;
  ownedWorkJobId: string;
}): string {
  return [
    "Internal owned-work investigation miss — multi-source retrieval found nothing.",
    `Investigate and return an answer for the founder question: ${input.query.trim()}`,
    `Room: ${input.roomId}`,
    `Trigger message: ${input.triggerMessageId}`,
    `Owned-work job: ${input.ownedWorkJobId}`,
  ].join("\n");
}

export function buildOwnedWorkSpecialistEscalationAnswer(): {
  answerBody: string;
  answerSnippet: string;
} {
  return {
    answerBody: INVESTIGATION_SPECIALIST_ESCALATION_BODY,
    answerSnippet: buildInvestigationAnswerSnippet(INVESTIGATION_SPECIALIST_ESCALATION_BODY),
  };
}

export async function resolveKnowledgeSpecialistAgent(
  db: Db,
  companyId: string,
): Promise<{ id: string; name: string } | null> {
  const plugin = await pluginRegistryService(db).getByKey(LLM_WIKI_PLUGIN_KEY);
  if (plugin?.manifestJson) {
    const manifest = plugin.manifestJson as PaperclipPluginManifestV1;
    const managed = pluginManagedAgentService(db, {
      pluginId: plugin.id,
      pluginKey: plugin.pluginKey,
      manifest,
    });
    const resolution = await managed.get(WIKI_MAINTAINER_AGENT_KEY, companyId);
    const managedAgent = resolution.agent;
    if (managedAgent) {
      const invokability = await evaluateAgentInvokabilityFromDb(db, managedAgent);
      if (invokability.invokable) {
        return { id: managedAgent.id, name: managedAgent.name };
      }
    }
  }

  const byName = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      reportsTo: agents.reportsTo,
      status: agents.status,
    })
    .from(agents)
    .where(
      and(
        eq(agents.companyId, companyId),
        ilike(agents.name, "%Wiki Maintainer%"),
        ne(agents.status, "terminated"),
      ),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);

  if (!byName) return null;

  const invokability = await evaluateAgentInvokabilityFromDb(db, byName);
  return invokability.invokable ? { id: byName.id, name: byName.name } : null;
}

export type OwnedWorkSpecialistEscalationInput = {
  companyId: string;
  roomId: string;
  triggerMessageId: string;
  ownedWorkJobId: string;
  query: string;
  resolveKnowledgeSpecialistAgent?: (
    companyId: string,
  ) => Promise<{ id: string; name: string } | null>;
  wakeupKnowledgeSpecialist?: (input: {
    companyId: string;
    agentId: string;
    query: string;
    roomId: string;
    triggerMessageId: string;
    ownedWorkJobId: string;
  }) => Promise<{ runId: string } | null>;
};

export type OwnedWorkSpecialistEscalationResult = {
  answerBody: string;
  answerSnippet: string;
  escalated: boolean;
  specialistAgentId?: string;
  wakeupRunId?: string;
};

export async function tryEscalateOwnedWorkInvestigationMiss(
  db: Db,
  input: OwnedWorkSpecialistEscalationInput,
): Promise<OwnedWorkSpecialistEscalationResult> {
  const missAnswer = {
    answerBody: INVESTIGATION_ANSWER_MISS_BODY,
    answerSnippet: buildInvestigationAnswerSnippet(INVESTIGATION_ANSWER_MISS_BODY),
    escalated: false as const,
  };

  const resolveAgent =
    input.resolveKnowledgeSpecialistAgent ??
    ((companyId: string) => resolveKnowledgeSpecialistAgent(db, companyId));
  const specialist = await resolveAgent(input.companyId);
  if (!specialist || !input.wakeupKnowledgeSpecialist) {
    return missAnswer;
  }

  let wakeupReceipt: { runId: string } | null = null;
  try {
    wakeupReceipt = await input.wakeupKnowledgeSpecialist({
      companyId: input.companyId,
      agentId: specialist.id,
      query: input.query,
      roomId: input.roomId,
      triggerMessageId: input.triggerMessageId,
      ownedWorkJobId: input.ownedWorkJobId,
    });
  } catch (err) {
    logger.warn(
      { err, ownedWorkJobId: input.ownedWorkJobId, agentId: specialist.id },
      "owned-work investigation specialist wakeup failed",
    );
    return missAnswer;
  }

  if (!wakeupReceipt?.runId) {
    return missAnswer;
  }

  const escalationAnswer = buildOwnedWorkSpecialistEscalationAnswer();
  await logActivity(db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: "proxy-owned-work-investigation",
    action: "conference_room.work.specialist_escalated",
    entityType: "agent",
    entityId: specialist.id,
    details: {
      ownedWorkJobId: input.ownedWorkJobId,
      roomId: input.roomId,
      triggerMessageId: input.triggerMessageId,
      specialistAgentId: specialist.id,
      wakeupRunId: wakeupReceipt.runId,
      query: input.query,
    },
  });

  return {
    ...escalationAnswer,
    escalated: true,
    specialistAgentId: specialist.id,
    wakeupRunId: wakeupReceipt.runId,
  };
}

export function buildInvestigationAnswerFromEvidence(
  evidence: InvestigationEvidence,
): { answerBody: string; answerSnippet: string } {
  const sections: string[] = [];

  // Preference order when WC/home set: Project Memory, project tasks, company wiki, room.
  const projectMemorySection = buildProjectMemorySection(evidence);
  if (projectMemorySection) sections.push(projectMemorySection);

  const relatedWorkSection = buildRelatedWorkSection(evidence.relatedWork);
  if (relatedWorkSection) sections.push(relatedWorkSection);

  if (evidence.wikiChunks.length > 0) {
    sections.push(formatDocumentationSection(evidence.wikiChunks));
  }

  const priorConversationSection = buildPriorConversationSection(evidence.roomMessages);
  if (priorConversationSection) sections.push(priorConversationSection);

  if (sections.length === 0) {
    return {
      answerBody: INVESTIGATION_ANSWER_MISS_BODY,
      answerSnippet: buildInvestigationAnswerSnippet(INVESTIGATION_ANSWER_MISS_BODY),
    };
  }

  const answerBody = sections.join("\n\n");
  const snippetSource = pickInvestigationSnippetSource(sections);
  return {
    answerBody,
    answerSnippet: buildInvestigationAnswerSnippet(snippetSource),
  };
}

export function synthesizeOwnedWorkInvestigationAnswer(
  chunks: ReadonlyArray<CompanyKnowledgeChunk>,
): { answerBody: string; answerSnippet: string } {
  return buildInvestigationAnswerFromEvidence({
    wikiChunks: chunks,
    relatedWork: [],
    roomMessages: [],
  });
}

export type OwnedWorkJobProcessResult = {
  jobId: string;
  companyId: string;
  roomId: string;
  userId: string | null;
  triggerMessageId: string;
  query: string;
  answerBody: string;
  answerSnippet: string;
};

export async function applyOwnedWorkInvestigationEnqueue(
  db: Db,
  input: {
    companyId: string;
    roomId: string;
    triggerMessageId: string;
    userId?: string | null;
    humanText: string;
    /** When omitted, uses humanText; for affirmatives, pass prior question or messages. */
    investigationQuery?: string;
    messages?: ReadonlyArray<{ authorType: string; body: string }>;
    knowledgeResult?: CompanyKnowledgeRetrieveResult | null;
    knowledgeAdequacy?: KnowledgeAdequacy;
    knowledgeQuery?: string;
    assistantText: string;
    /** Pre-gate assistant text — deferral signals stripped by investigation gate still enqueue. */
    rawAssistantText?: string;
    recommendation: RoomRecommendationPayload | null;
    projectId?: string | null;
    treatAsInvestigation?: boolean;
    responsibility?: RoomResponsibility | null;
    blockValid?: boolean;
    /**
     * Working Understanding verdict for this turn, when computed. A
     * scoping_conversation turn asks the founder a scoping question — it must
     * not simultaneously enqueue a background investigation of the same
     * utterance (the double-gate incoherence the verdict exists to remove).
     */
    understandingVerdict?: UnderstandingVerdict;
  },
): Promise<{
  assistantText: string;
  recommendation: RoomRecommendationPayload | null;
  ownedWorkJobId: string | null;
  voiceDisposition?: "idle";
  knowledgeDisposition?: "answered_inline";
  inlineChunkIds?: string[];
  topScore?: number | null;
  knowledgeQueryHash?: string;
  knowledgeOutcome: "inline" | "enqueued" | "passthrough" | "miss";
}> {
  const knowledgeAdequacy =
    input.knowledgeAdequacy ?? assessKnowledgeAdequacy(input.knowledgeResult);
  const isInvestigation =
    input.treatAsInvestigation === true ||
    (input.treatAsInvestigation !== false && isInvestigationIntent(input.humanText));
  const reconciledResponsibility = reconcileOwnedWorkResponsibility({
    responsibility: input.responsibility,
    blockValid: input.blockValid,
    assistantText: input.assistantText,
    rawAssistantText: input.rawAssistantText,
    hasTaskRecommendation: input.recommendation != null,
  });

  // Ownership intent wins over adequate wiki: skip Architecture D inline rewrite and
  // fall through to enqueue. Pure recall questions keep today's adequate→inline path.
  if (
    isInvestigation &&
    knowledgeAdequacy.adequate &&
    input.knowledgeResult?.chunks.length &&
    !investigationOwnershipIntentWins(input.humanText) &&
    assistantNeedsInlineGroundedRewrite({
      assistantText: input.assistantText,
      rawAssistantText: input.rawAssistantText,
      responsibility: reconciledResponsibility,
      blockValid: input.blockValid,
      hasTaskRecommendation: input.recommendation != null,
    })
  ) {
    const grounded = buildInlineGroundedKnowledgeAnswer(input.knowledgeResult);
    const query =
      input.knowledgeQuery?.trim() ||
      resolveInvestigationEnqueueQuery({
        humanText: input.humanText,
        investigationQuery: input.investigationQuery,
        messages: input.messages,
      });
    return {
      assistantText: grounded.answerBody,
      recommendation: null,
      ownedWorkJobId: null,
      knowledgeDisposition: "answered_inline",
      inlineChunkIds: grounded.chunkIds,
      topScore: knowledgeAdequacy.topScore,
      knowledgeQueryHash: query ? hashKnowledgeQuery(query) : undefined,
      knowledgeOutcome: "inline",
    };
  }

  const shouldEnqueue =
    input.understandingVerdict === "scoping_conversation"
      ? false
      : shouldEnqueueOwnedWorkInvestigation({
          humanText: input.humanText,
          knowledgeAdequacy,
          assistantText: input.assistantText,
          rawAssistantText: input.rawAssistantText,
          hasRecommendation: input.recommendation != null,
          treatAsInvestigation: input.treatAsInvestigation,
          responsibility: reconciledResponsibility,
          blockValid: input.blockValid,
        });

  const runEnqueue = async (): Promise<{
    assistantText: string;
    recommendation: RoomRecommendationPayload | null;
    ownedWorkJobId: string | null;
    voiceDisposition?: "idle";
    knowledgeOutcome: "enqueued" | "miss";
  }> => {
    const query = resolveInvestigationEnqueueQuery({
      humanText: input.humanText,
      investigationQuery: input.investigationQuery,
      messages: input.messages,
    });

    let jobId: string | null = null;
    try {
      jobId = await enqueueOwnedWorkInvestigation(db, {
        companyId: input.companyId,
        roomId: input.roomId,
        triggerMessageId: input.triggerMessageId,
        query,
        userId: input.userId,
        projectId: input.projectId,
      });
    } catch (err) {
      logger.warn(
        { err, roomId: input.roomId, triggerMessageId: input.triggerMessageId },
        "owned-work investigation enqueue failed",
      );
    }

    if (jobId) {
      return {
        assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
        recommendation: null,
        ownedWorkJobId: jobId,
        voiceDisposition: "idle",
        knowledgeOutcome: "enqueued",
      };
    }

    return {
      assistantText: INVESTIGATION_ENQUEUE_GAP_STRING,
      recommendation: null,
      ownedWorkJobId: null,
      knowledgeOutcome: "miss",
    };
  };

  let result: {
    assistantText: string;
    recommendation: RoomRecommendationPayload | null;
    ownedWorkJobId: string | null;
    voiceDisposition?: "idle";
    knowledgeDisposition?: "answered_inline";
    inlineChunkIds?: string[];
    topScore?: number | null;
    knowledgeQueryHash?: string;
    knowledgeOutcome: "inline" | "enqueued" | "passthrough" | "miss";
  };

  if (!shouldEnqueue) {
    result = {
      assistantText: input.assistantText,
      recommendation: input.recommendation,
      ownedWorkJobId: null,
      knowledgeOutcome: isInvestigation && !knowledgeAdequacy.adequate ? "miss" : "passthrough",
    };
  } else {
    result = await runEnqueue();
  }

  // Slice 0 fail-closed: no follow-up promise without ownedWorkJobId.
  const needsFailClosed =
    result.ownedWorkJobId == null &&
    (assistantPromisesOwnedFollowUp(result.assistantText) ||
      (result.knowledgeOutcome !== "inline" &&
        !!input.rawAssistantText &&
        assistantPromisesOwnedFollowUp(input.rawAssistantText)));

  if (needsFailClosed) {
    // Eligible → enqueue + sync (+idle). Not eligible → gap. Never soft theater.
    if (shouldEnqueue) {
      return runEnqueue();
    }
    return {
      assistantText: INVESTIGATION_ENQUEUE_GAP_STRING,
      recommendation: null,
      ownedWorkJobId: null,
      knowledgeOutcome: "miss",
    };
  }

  return result;
}

export async function enqueueOwnedWorkInvestigation(
  db: Db,
  input: {
    companyId: string;
    roomId: string;
    triggerMessageId: string;
    query: string;
    userId?: string | null;
    projectId?: string | null;
    subtype?: string;
  },
): Promise<string | null> {
  const query = input.query.trim();
  if (!query) return null;

  const inserted = await db
    .insert(ownedWorkJobs)
    .values({
      companyId: input.companyId,
      roomId: input.roomId,
      triggerMessageId: input.triggerMessageId,
      query,
      queryHash: hashKnowledgeQuery(query),
      userId: input.userId?.trim() || null,
      projectId: input.projectId?.trim() || null,
      subtype: input.subtype?.trim() || "investigation",
      status: "pending",
    })
    .onConflictDoNothing({ target: ownedWorkJobs.triggerMessageId })
    .returning({ id: ownedWorkJobs.id });

  if (inserted[0]?.id) return inserted[0].id;

  const existing = await db
    .select({ id: ownedWorkJobs.id })
    .from(ownedWorkJobs)
    .where(eq(ownedWorkJobs.triggerMessageId, input.triggerMessageId))
    .limit(1);

  return existing[0]?.id ?? null;
}

export async function reclaimStaleRunningOwnedWorkJobs(
  db: Db,
  input: { now?: Date; staleAfterMs?: number } = {},
): Promise<number> {
  const now = input.now ?? new Date();
  const staleAfterMs = input.staleAfterMs ?? OWNED_WORK_STALE_RUNNING_MS;
  const staleBefore = new Date(now.getTime() - staleAfterMs);

  const reclaimed = await db
    .update(ownedWorkJobs)
    .set({
      status: "pending",
      claimedAt: null,
      updatedAt: now,
      error: "reclaimed_stale_running",
    })
    .where(
      and(
        eq(ownedWorkJobs.status, "running"),
        isNotNull(ownedWorkJobs.claimedAt),
        lt(ownedWorkJobs.claimedAt, staleBefore),
      ),
    )
    .returning({ id: ownedWorkJobs.id });

  if (reclaimed.length > 0) {
    logger.warn(
      { count: reclaimed.length, jobIds: reclaimed.map((row) => row.id) },
      "owned-work investigation reclaimed stale running jobs",
    );
  }

  return reclaimed.length;
}

/**
 * Jobs marked succeeded whose reply is still the sync "I'll look into it" ack
 * (reply-dedup swallowed the real answer), plus failed jobs that hit the same
 * swallow guard. Reset so the next tick can post.
 */
export async function reclaimFalseSucceededOwnedWorkJobs(
  db: Db,
  input: { limit?: number; now?: Date } = {},
): Promise<number> {
  const now = input.now ?? new Date();
  const limit = input.limit ?? DEFAULT_HEAL_LIMIT;

  const candidates = await db
    .select({
      id: ownedWorkJobs.id,
      status: ownedWorkJobs.status,
      replyMessageId: ownedWorkJobs.replyMessageId,
      answerBody: ownedWorkJobs.answerBody,
      error: ownedWorkJobs.error,
    })
    .from(ownedWorkJobs)
    .where(
      and(
        isNotNull(ownedWorkJobs.answerBody),
        or(eq(ownedWorkJobs.status, "succeeded"), eq(ownedWorkJobs.status, "failed")),
      ),
    )
    .limit(Math.max(limit * 4, 40));

  let reclaimed = 0;
  for (const candidate of candidates) {
    if (reclaimed >= limit) break;
    if (!candidate.answerBody?.trim()) continue;
    if (assistantMatchesOwnershipEnqueueSignal(candidate.answerBody)) continue;

    const failedSwallowed =
      candidate.status === "failed" &&
      typeof candidate.error === "string" &&
      (candidate.error.includes("non-answer body") ||
        candidate.error.includes("reply dedup"));

    let succeededWithSyncReply = false;
    if (candidate.status === "succeeded" && candidate.replyMessageId) {
      const [reply] = await db
        .select({ body: roomMessages.body })
        .from(roomMessages)
        .where(eq(roomMessages.id, candidate.replyMessageId))
        .limit(1);
      succeededWithSyncReply = Boolean(
        reply && assistantMatchesOwnershipEnqueueSignal(reply.body),
      );
    }

    if (!failedSwallowed && !succeededWithSyncReply) continue;

    await db
      .update(ownedWorkJobs)
      .set({
        status: "pending",
        claimedAt: null,
        completedAt: null,
        replyMessageId: null,
        failedAt: null,
        error: succeededWithSyncReply
          ? "reclaimed_false_succeeded_sync_reply"
          : "reclaimed_failed_swallowed_post",
        updatedAt: now,
      })
      .where(eq(ownedWorkJobs.id, candidate.id));
    reclaimed += 1;
  }

  if (reclaimed > 0) {
    logger.warn(
      { count: reclaimed },
      "owned-work investigation reclaimed jobs needing completion re-post",
    );
  }

  return reclaimed;
}

export async function claimAndProcessPendingOwnedWork(
  db: Db,
  input: {
    limit?: number;
    retrievalLimit?: number;
    now?: Date;
    onProcessed?: (result: OwnedWorkJobProcessResult) => void | Promise<void>;
  } = {},
): Promise<OwnedWorkJobProcessResult[]> {
  const now = input.now ?? new Date();
  const limit = input.limit ?? DEFAULT_CLAIM_LIMIT;
  const retrievalLimit = input.retrievalLimit ?? DEFAULT_OWNED_WORK_RETRIEVAL_LIMIT;

  const due = await db
    .select()
    .from(ownedWorkJobs)
    .where(and(eq(ownedWorkJobs.status, "pending"), isNull(ownedWorkJobs.claimedAt)))
    .limit(limit);

  const results: OwnedWorkJobProcessResult[] = [];

  for (const row of due) {
    const claimedRows = await db
      .update(ownedWorkJobs)
      .set({
        status: "running",
        claimedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(ownedWorkJobs.id, row.id),
          eq(ownedWorkJobs.status, "pending"),
          isNull(ownedWorkJobs.claimedAt),
        ),
      )
      .returning();

    if (claimedRows.length === 0) continue;
    const job = claimedRows[0]!;

    try {
      const evidence = await retrieveInvestigationEvidence(db, {
        companyId: job.companyId,
        query: job.query,
        roomId: job.roomId,
        projectId: job.projectId,
        retrievalLimit,
      });
      const { answerBody, answerSnippet } = buildInvestigationAnswerFromEvidence(evidence);

      await db
        .update(ownedWorkJobs)
        .set({
          answerBody,
          answerSnippet,
          queryHash: hashKnowledgeQuery(job.query),
          updatedAt: new Date(),
        })
        .where(eq(ownedWorkJobs.id, job.id));

      const result: OwnedWorkJobProcessResult = {
        jobId: job.id,
        companyId: job.companyId,
        roomId: job.roomId,
        userId: job.userId,
        triggerMessageId: job.triggerMessageId,
        query: job.query,
        answerBody,
        answerSnippet,
      };
      results.push(result);
      await input.onProcessed?.(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn({ err, jobId: job.id }, "owned-work investigation retrieval failed");
      await db
        .update(ownedWorkJobs)
        .set({
          status: "failed",
          failedAt: new Date(),
          error: message,
          updatedAt: new Date(),
        })
        .where(eq(ownedWorkJobs.id, job.id));
    }
  }

  return results;
}

export type ProcessOwnedWorkTickDeps = {
  postRoomMessage: (input: {
    roomId: string;
    companyId: string;
    body: string;
    replyToMessageId?: string;
    /** Correlates completion messages; do not set voiceDisposition idle (blocks TTS). */
    metadata?: Record<string, unknown>;
    skipExistingReplyLookup?: boolean;
  }) => Promise<{ id: string; body?: string }>;
  resolveKnowledgeSpecialistAgent?: (
    companyId: string,
  ) => Promise<{ id: string; name: string } | null>;
  wakeupKnowledgeSpecialist?: OwnedWorkSpecialistEscalationInput["wakeupKnowledgeSpecialist"];
  limit?: number;
  retrievalLimit?: number;
  issueId?: string | null;
};

export async function finalizeOwnedWorkInvestigationResults(
  db: Db,
  processed: OwnedWorkJobProcessResult[],
  deps: ProcessOwnedWorkTickDeps,
): Promise<{ posted: number; failed: number }> {
  let posted = 0;
  let failed = 0;

  for (const result of processed) {
    try {
      let answerBody = result.answerBody;
      let answerSnippet = result.answerSnippet;

      if (isInvestigationAnswerMissBody(answerBody)) {
        const escalation = await tryEscalateOwnedWorkInvestigationMiss(db, {
          companyId: result.companyId,
          roomId: result.roomId,
          triggerMessageId: result.triggerMessageId,
          ownedWorkJobId: result.jobId,
          query: result.query,
          resolveKnowledgeSpecialistAgent: deps.resolveKnowledgeSpecialistAgent,
          wakeupKnowledgeSpecialist: deps.wakeupKnowledgeSpecialist,
        });
        answerBody = escalation.answerBody;
        answerSnippet = escalation.answerSnippet;
        if (escalation.escalated) {
          await db
            .update(ownedWorkJobs)
            .set({
              answerBody,
              answerSnippet,
              updatedAt: new Date(),
            })
            .where(eq(ownedWorkJobs.id, result.jobId));
        }
      }

      const message = await deps.postRoomMessage({
        roomId: result.roomId,
        companyId: result.companyId,
        body: answerBody,
        replyToMessageId: result.triggerMessageId,
        skipExistingReplyLookup: true,
        metadata: buildOwnedWorkCompletionMessageMetadata({
          ownedWorkJobId: result.jobId,
        }),
      });

      if (
        typeof message.body === "string" &&
        isOwnedWorkCompletionPostSwallowed(message.body, answerBody)
      ) {
        throw new Error(
          "owned-work completion post returned a non-answer body (likely reply dedup against sync ack)",
        );
      }

      const now = new Date();
      await db
        .update(ownedWorkJobs)
        .set({
          status: "succeeded",
          completedAt: now,
          replyMessageId: message.id,
          error: null,
          updatedAt: now,
        })
        .where(eq(ownedWorkJobs.id, result.jobId));

      if (result.userId) {
        await logActivity(db, {
          companyId: result.companyId,
          actorType: "system",
          actorId: "proxy-owned-work-investigation",
          action: "conference_room.work.ready",
          entityType: "room_message",
          entityId: message.id,
          details: {
            ownedWorkJobId: result.jobId,
            roomId: result.roomId,
            messageId: message.id,
            userId: result.userId,
            answerSnippet,
            ...(deps.issueId ? { issueId: deps.issueId } : {}),
          },
        });
      }

      posted += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn({ err, jobId: result.jobId }, "owned-work investigation post failed");
      await db
        .update(ownedWorkJobs)
        .set({
          status: "failed",
          failedAt: new Date(),
          error: message,
          updatedAt: new Date(),
        })
        .where(eq(ownedWorkJobs.id, result.jobId));
      failed += 1;
    }
  }

  return { posted, failed };
}

export async function processOwnedWorkTick(
  db: Db,
  deps: ProcessOwnedWorkTickDeps,
): Promise<{ claimed: number; posted: number; failed: number; reclaimed: number }> {
  const staleReclaimed = await reclaimStaleRunningOwnedWorkJobs(db);
  const falseSucceededReclaimed = await reclaimFalseSucceededOwnedWorkJobs(db, {
    limit: deps.limit,
  });

  const processed = await claimAndProcessPendingOwnedWork(db, {
    limit: deps.limit,
    retrievalLimit: deps.retrievalLimit,
  });

  const { posted, failed } = await finalizeOwnedWorkInvestigationResults(db, processed, deps);

  return {
    claimed: processed.length,
    posted,
    failed,
    reclaimed: staleReclaimed + falseSucceededReclaimed,
  };
}
