import type { RoomRecommendationPayload } from "@paperclipai/shared";
import { isExecutionRecommendation } from "@paperclipai/shared";
import { isAffirmativeUserReply } from "./conference-room-facilitator-stream.js";
import { INVESTIGATION_ENQUEUE_GAP_STRING } from "./owned-work-investigation.js";

/**
 * Quiet-competence replacement when theater stripping leaves nothing useful.
 * Must NOT be the owned-work sync string — that line is only legal with a job id.
 */
export const INVESTIGATION_OWNERSHIP_FALLBACK = INVESTIGATION_ENQUEUE_GAP_STRING;

/** Normalize spaced English negations/contractions so legacy detectors match both forms. */
export function normalizeInvestigationEnglishContractions(text: string): string {
  return text
    .replace(/\bdo not\b/gi, "don't")
    .replace(/\bdoes not\b/gi, "doesn't")
    .replace(/\bdid not\b/gi, "didn't")
    .replace(/\bcannot\b/gi, "can't")
    .replace(/\bcan not\b/gi, "can't")
    .replace(/\bcould not\b/gi, "couldn't")
    .replace(/\bwill not\b/gi, "won't")
    .replace(/\bis not\b/gi, "isn't")
    .replace(/\bare not\b/gi, "aren't")
    .replace(/\bwas not\b/gi, "wasn't")
    .replace(/\bwere not\b/gi, "weren't")
    .replace(/\bhave not\b/gi, "haven't")
    .replace(/\bhas not\b/gi, "hasn't")
    .replace(/\bhad not\b/gi, "hadn't");
}

const PRODUCE_VERB_RE =
  /\b(?:create|build|hire|write|draft|implement|fix|ship|deploy|develop|produce|prepare|launch|code|scaffold|design|refactor)\b/i;

const PRODUCE_REQUEST_RE =
  /\b(?:please|can you|could you|i need you to|go ahead and|want you to)\s+(?:create|build|hire|write|draft|implement|fix|ship|deploy|develop|produce|prepare|launch)\b/i;

/** "Don't create a task" must not trip produce-block — mask before produce tests. */
const NEGATED_PRODUCE_RE =
  /\b(?:don'?t|do not|never)\s+(?:create|build|hire|write|draft|implement|fix|ship|deploy|develop|produce|prepare|launch)\b/gi;

const STRONG_INVESTIGATION_RES: RegExp[] = [
  /\bwhat did we decide\b/i,
  /\bwhich vendor\b/i,
  /\bwhat(?:'s| is) the status\b/i,
  /\bstatus of\b/i,
  /\bdid .{0,48} approve\b/i,
  /\bwhere is\b/i,
  /\bdo we have\b/i,
  /\bhave we decided\b/i,
  /\bwhat(?:'s| was) our\b/i,
  /\bwhen did we\b/i,
  /\bwho (?:owns|approved|decided|is handling)\b/i,
  /\bany update on\b/i,
  /\bwhat happened with\b/i,
  /\bwhat was the (?:decision|outcome|verdict)\b/i,
  /\bare we (?:still )?using\b/i,
  /\bdid we (?:pick|choose|select|go with)\b/i,
  /\bi'?m curious (?:about|if|whether)\b/i,
  /\b(?:what )?option we chose\b/i,
];

/** Imperative discovery — founder Pass B / Stage 1 typed ask. */
const IMPERATIVE_DISCOVERY_RES: RegExp[] = [
  /\blook into\b/i,
  /\binvestigate\b/i,
  /\bfind out\b/i,
  /\bget back to me when\b/i,
  /\bfigure out\b/i,
  /\bdig into\b/i,
];

const QUESTION_START_RE =
  /^(?:what|which|who|when|where|why|how|did|do|does|is|are|was|were|have|has|can|could|should)\b/i;

function maskNegatedProduceVerbs(text: string): string {
  return text.replace(NEGATED_PRODUCE_RE, " ");
}

function hasProduceVerb(text: string): boolean {
  return PRODUCE_VERB_RE.test(maskNegatedProduceVerbs(text));
}

function hasProduceRequest(text: string): boolean {
  return PRODUCE_REQUEST_RE.test(maskNegatedProduceVerbs(text));
}

/** True when any sentence is a question (handles mid-string "? …" asks). */
function hasQuestionSentence(text: string): boolean {
  if (!/\?/.test(text)) return false;
  if (QUESTION_START_RE.test(text)) return true;
  // Split on sentence enders and colon lead-ins ("For review: What was…?")
  const parts = text.split(/(?<=[.!?:])\s+/);
  if (parts.some((sentence) => QUESTION_START_RE.test(sentence.trim()))) return true;
  // Fallback: question word somewhere before a "?"
  return /\b(?:what|which|who|when|where|why|how|did|do|does|is|are|was|were|have|has|can|could|should)\b[^?]*\?/i.test(
    text,
  );
}

const THEATER_SENTENCE_RES: RegExp[] = [
  /\bcreate a task\b/i,
  /\bcreate the task\b/i,
  /\bhere'?s the task i'?ll be creating\b/i,
  /\bhere'?s the task i'?m creating\b/i,
  /\bthe task i'?ll be creating\b/i,
  /\bhere'?s the task summary\b/i,
  /\btask summary\s*:/i,
  /\bwould you like me to create a task\b/i,
  /\bwould you like me to create a task to follow up\b/i,
  /\bwould you like me to create a task to follow up and gather\b/i,
  /\bcreate a task to follow up and gather\b/i,
  /\bwant me to create a task\b/i,
  /\bshall i create a task\b/i,
  /\bshould i create a task\b/i,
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
  /\bclarify with the team\b/i,
  /\bthis information may need to be referenced\b/i,
  /\bthis may need to be referenced\b/i,
  /\bmay require checking past discussions\b/i,
  /\bjust let me know how you'?d like to proceed\b/i,
  /\blet me know how (?:you'?d like to )?proceed\b/i,
  /\bfollow[- ]up task\b/i,
  /\bcreate a task to (?:follow up|clarify|investigate|track)\b/i,
  /\bi'?ll create a task\b/i,
  /\bi'?ll create the task\b/i,
  /\bif you want i can\b/i,
  /\bwould you like me to proceed\b/i,
  /\bwant me to proceed\b/i,
  /\bit might require checking\b/i,
  /\bthis may require checking\b/i,
  /\bchecking previous discussions\b/i,
  /\b(?:may be|might be) documented\b/i,
  /\bpast discussions\b/i,
  /\blet me do that now\b/i,
  /\bi currently don'?t have\b/i,
  /\bi don'?t have the specifics\b/i,
  /\b(?:don'?t|do not) have the specifics\b/i,
  /\bmay need to be referenced from earlier discussions or documents\b/i,
  /\bi (?:currently )?don'?t have\b/i,
  /\bmay need to be checked\b/i,
  /\bearlier discussions\b/i,
];

const VAGUE_UPDATE_WITH_TASK_THEATER_RE =
  /\bi'?ll keep you updated\b[\s\S]{0,80}\btask\b/i;

// LEGACY EXIT: remove when %%RESPONSIBILITY%% emission is enforced; see conference-room-responsibility-policy.ts
const LEGACY_LEAD_IN_RE = /^(?:hey|hi|hello|um+|uh+|so|okay|ok|well)[,.\s]+/i;

// LEGACY EXIT: remove when %%RESPONSIBILITY%% emission is enforced; see conference-room-responsibility-policy.ts
const LEGACY_PROXY_ADDRESSING_RE = /^(?:hey[,.\s]+)?proxy[,.\s]+/i;

// LEGACY EXIT: remove when %%RESPONSIBILITY%% emission is enforced; see conference-room-responsibility-policy.ts
const LEGACY_INVESTIGATION_MID_STRING_RES: RegExp[] = [
  /\bdo you know\b/i,
  /\bdo you remember\b/i,
  /\bcan you remember\b/i,
  /\brefresh my memory\b/i,
  /\bwhere did we land\b/i,
  /\bwhere we (?:left|led) off\b/i,
  /\bled off with\b/i,
  /\bleft off with\b/i,
  /\bwhat(?:'s| is) the (?:decision|option)\b/i,
  /\bdidn't we (?:talk|decide|pick)\b/i,
  /\bi (?:forget|can't remember)\b/i,
];

function stripLegacyLeadIn(text: string): string {
  let result = text.trim();
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% emission is enforced; see conference-room-responsibility-policy.ts
  while (LEGACY_PROXY_ADDRESSING_RE.test(result)) {
    result = result.replace(LEGACY_PROXY_ADDRESSING_RE, "").trim();
  }
  while (LEGACY_LEAD_IN_RE.test(result)) {
    result = result.replace(LEGACY_LEAD_IN_RE, "").trim();
  }
  return result;
}

function matchesLegacyInvestigationMidString(text: string): boolean {
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% emission is enforced; see conference-room-responsibility-policy.ts
  return LEGACY_INVESTIGATION_MID_STRING_RES.some((re) => re.test(text));
}

function isTheaterSentence(sentence: string): boolean {
  const trimmed = normalizeInvestigationEnglishContractions(sentence.trim());
  if (!trimmed) return true;
  if (THEATER_SENTENCE_RES.some((re) => re.test(trimmed))) return true;
  if (VAGUE_UPDATE_WITH_TASK_THEATER_RE.test(trimmed)) return true;
  // Keep honest ownership / miss lines — not theater.
  if (
    /\b(?:track it down|definitive answer|could(?:n't| not) find|recorded (?:answer|decision)|get back to you|notify you when)\b/i.test(
      trimmed,
    )
  ) {
    return false;
  }
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (/\bi (?:currently )?don't have\b/i.test(trimmed)) return true;
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (/\bi (?:currently )?don't know\b/i.test(trimmed)) return true;
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (
    /\bi (?:currently )?(?:can't|cannot|couldn't|could not) find\b/i.test(trimmed) &&
    !/\brecorded (?:answer|decision)\b/i.test(trimmed)
  ) {
    return true;
  }
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (/\b(?:not available|unable to (?:locate|find))\b/i.test(trimmed)) return true;
  return false;
}

export function isWeakInvestigationReply(text: string): boolean {
  const trimmed = normalizeInvestigationEnglishContractions(text.trim());
  if (!trimmed) return true;
  if (trimmed.length < 12) return true;
  // Keep honest ownership / miss lines even when short.
  if (
    /\b(?:track it down|definitive answer|could(?:n't| not) find|recorded (?:answer|decision)|get back to you|notify you when)\b/i.test(
      trimmed,
    )
  ) {
    return false;
  }
  if (
    /^(?:i(?:'ll| will)|let me)\s+(?:investigate|look|check|search|track)\b/i.test(trimmed) &&
    trimmed.length < 40
  ) {
    return true;
  }
  if (
    /\bthis (?:information )?may need to be referenced\b/i.test(trimmed) ||
    /\bmay need to be referenced from earlier discussions or documents\b/i.test(trimmed) ||
    /\bmay require checking past discussions\b/i.test(trimmed) ||
    /\bit might require checking\b/i.test(trimmed) ||
    /\bthis may require checking\b/i.test(trimmed) ||
    /\bchecking previous discussions\b/i.test(trimmed) ||
    /\bmay need to be checked\b/i.test(trimmed) ||
    /\bearlier discussions\b/i.test(trimmed)
  ) {
    return true;
  }
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (/\bi (?:currently )?don't have\b/i.test(trimmed)) return true;
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (/\bi (?:currently )?don't know\b/i.test(trimmed)) return true;
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (
    /\bi (?:can't|couldn't) find\b/i.test(trimmed) &&
    !/\brecorded (?:answer|decision)\b/i.test(trimmed)
  ) {
    return true;
  }
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  if (/\b(?:not available|unable to (?:locate|find))\b/i.test(trimmed)) return true;
  if (
    /\bi (?:currently )?don't have (?:the )?(?:specific )?details\b/i.test(trimmed) &&
    !/\b(?:look|track|get back|notify|investigate|find)\b/i.test(trimmed)
  ) {
    return true;
  }
  if (/\bwould you like me to proceed\b/i.test(trimmed)) return true;
  return false;
}

/**
 * Heuristic: founder is asking to DISCOVER (recall/status), not PRODUCE work.
 * Conservative — produce verbs and explicit work requests win.
 * Negated produce ("don't create") does not count as produce.
 */
export function isInvestigationIntent(humanText: string): boolean {
  const original = humanText.trim();
  let text = stripLegacyLeadIn(original);
  if (!text || text.length > 600) return false;
  if (isAffirmativeUserReply(text)) return false;

  if (hasProduceRequest(text)) return false;
  if (hasProduceVerb(text) && !/\?/.test(text) && !IMPERATIVE_DISCOVERY_RES.some((re) => re.test(text))) {
    return false;
  }

  if (STRONG_INVESTIGATION_RES.some((re) => re.test(text))) return true;

  if (IMPERATIVE_DISCOVERY_RES.some((re) => re.test(text))) return true;

  // LEGACY EXIT: remove when %%RESPONSIBILITY%% emission is enforced; see conference-room-responsibility-policy.ts
  if (matchesLegacyInvestigationMidString(original) || matchesLegacyInvestigationMidString(text)) {
    return true;
  }

  if (hasQuestionSentence(text)) {
    if (hasProduceVerb(text)) {
      return /\b(?:decide|decision|status|approve|vendor|timeline|deadline|policy|budget|chosen|selected|blocker|blocked|pattern)\b/i.test(
        text,
      );
    }
    return true;
  }

  if (QUESTION_START_RE.test(text) && !hasProduceVerb(text)) return true;

  return false;
}

/**
 * Remove task-theater sentences from facilitator prose on investigation turns.
 *
 * `allowOwnershipFallback` is false when a recommendation card survives the same
 * turn: the fallback copy asserts the system could not start a look-up, which
 * would contradict the card sitting under it.
 */
export function stripTaskTheaterProse(
  assistantText: string,
  options?: { allowOwnershipFallback?: boolean },
): string {
  const allowFallback = options?.allowOwnershipFallback ?? true;
  const text = assistantText.trim();
  if (!text) return allowFallback ? INVESTIGATION_OWNERSHIP_FALLBACK : "";

  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const kept = sentences.filter((sentence) => !isTheaterSentence(sentence));
  const result = kept.join(" ").trim();

  if (isWeakInvestigationReply(result)) {
    return allowFallback ? INVESTIGATION_OWNERSHIP_FALLBACK : result;
  }

  return result;
}

function shouldDropRecommendationForInvestigation(
  recommendation: RoomRecommendationPayload | null,
): boolean {
  if (!recommendation) return false;
  const kind = recommendation.kind;
  if (isExecutionRecommendation(recommendation)) return true;
  if (kind === "organization_change") return true;
  if (kind === "knowledge_update" || kind === "brainstorm_summary") return true;
  return false;
}

export function applyInvestigationQuietCompetenceGate(input: {
  humanText: string;
  assistantText: string;
  recommendation: RoomRecommendationPayload | null;
  /**
   * Structured %%RESPONSIBILITY%% classification, when the block was valid:
   * - `true`      the block says this turn is an investigation, gate applies.
   * - `false`     the block says it is not, and the block is authority: the
   *               legacy heuristic is NOT consulted.
   * - `undefined` no valid block, fall back to the legacy heuristic bridge.
   *
   * Same tri-state the owned-work enqueue already uses
   * (owned-work-investigation.ts: `treatAsInvestigation !== false && isInvestigationIntent(...)`).
   * Without it, a structural ask phrased as a question ("Where should the
   * Phantom Agent project live?") is classified as discovery by
   * `hasQuestionSentence` and loses its recommendation card, which forces the
   * founder to discover an imperative phrasing to make Proxy capable of acting.
   *
   * This governs the RECOMMENDATION drop only. Task-theater prose stripping
   * keeps its original trigger so no protection is traded away.
   */
  treatAsInvestigation?: boolean;
}): {
  assistantText: string;
  recommendation: RoomRecommendationPayload | null;
} {
  // The gate does two separable things, and only one of them was wrong.
  //
  // Prose stripping keeps its ORIGINAL trigger: either signal is enough. It is
  // pure protection against retrieval-to-task theater, and independent review
  // measured that keying it on the structured block alone re-admits soft
  // helpdesk deferrals ("I don't have the specifics. Would you like me to
  // proceed?") on `general` and `capability_gap` turns, because
  // reconcileKnowledgeRetrievalResponsibility only ever reconciles
  // `knowledge_retrieval`, and `general` is the kind a model defaults to.
  //
  // Dropping the recommendation is the part that must respect the structured
  // block: destroying a legitimate card is the failure that made the only
  // structural path unreachable.
  const stripProse =
    input.treatAsInvestigation === true || isInvestigationIntent(input.humanText);
  const dropRecommendation =
    input.treatAsInvestigation ?? isInvestigationIntent(input.humanText);

  if (!stripProse && !dropRecommendation) {
    return {
      assistantText: input.assistantText,
      recommendation: input.recommendation,
    };
  }

  const recommendation =
    dropRecommendation && shouldDropRecommendationForInvestigation(input.recommendation)
      ? null
      : input.recommendation;

  // The ownership fallback says the system could not start a background look-up
  // and asks the founder to retry. That is false when a card survives, and the
  // pair reads as the system contradicting itself directly above the answer.
  // Only reachable since the split, because previously either both effects ran
  // or neither did. Strip the theater, but let the card speak rather than
  // substitute a denial over it.
  const assistantText = stripProse
    ? stripTaskTheaterProse(input.assistantText, { allowOwnershipFallback: recommendation == null })
    : input.assistantText;

  return { assistantText, recommendation };
}

/** Latest human room message body — used when the stream trigger is an advisor handoff. */
export function resolveLatestHumanMessageBody(
  messages: ReadonlyArray<{ authorType: string; body: string }>,
): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.authorType === "user") {
      const body = message.body.trim();
      if (body) return body;
    }
  }
  return "";
}

/** Latest human room message with id — for owned-work enqueue on advisor handoff. */
export function resolveLatestHumanMessage(
  messages: ReadonlyArray<{ id?: string; authorType: string; body: string }>,
): { id: string; body: string } | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.authorType === "user" && message.id) {
      const body = message.body.trim();
      if (body) return { id: message.id, body };
    }
  }
  return null;
}

/** Prior substantive user question — skips the latest user turn and short affirmatives. */
export function resolvePriorSubstantiveUserQuestion(
  messages: ReadonlyArray<{ authorType: string; body: string }>,
): string {
  let skippedLatestUser = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.authorType !== "user") continue;
    const body = message.body.trim();
    if (!body) continue;
    if (!skippedLatestUser) {
      skippedLatestUser = true;
      continue;
    }
    if (isAffirmativeUserReply(body)) continue;
    return body;
  }
  return "";
}
