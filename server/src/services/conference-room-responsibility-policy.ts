import {
  isKnowledgeRetrievalComplete,
  isKnowledgeRetrievalResponsibility,
  knowledgeRetrievalNeedsInvestigation,
  type RoomResponsibility,
  type RoomResponsibilityParseResult,
} from "@paperclipai/shared";
import {
  isInvestigationIntent,
  isWeakInvestigationReply,
} from "./conference-room-investigation-gate.js";
import { assistantNeedsOwnedInvestigation } from "./owned-work-investigation.js";



export type InvestigationResolutionSource =

  | "responsibility"

  | "synthesized_default"

  | "legacy_heuristic"

  | "theater_rescue"

  | "none";



const RECALL_QUESTION_RES: RegExp[] = [

  /\bdo you remember\b/i,

  /\bwhere we (?:left|led) off\b/i,

  /\bled off\b/i,

  /\bleft off\b/i,

];



const ASSISTANT_RETRIEVAL_TASK_THEATER_RES: RegExp[] = [
  /\bcreate (?:a|the) task\b/i,
  /\bi'?ll create (?:a|the) task\b/i,
  /\bwould you like me to create (?:a|the) task\b/i,
  /\bwould you like me to create a task to follow up\b/i,
  /\bwould you like me to create a task to follow up and gather\b/i,
  /\bcreate (?:a|the) task to follow up\b/i,
  /\bcreate a task to follow up and gather\b/i,
  /\bcreate (?:a|the) task.*(?:follow up|clarify with the team)\b/i,
  /\b(?:follow up|would you like|clarify with the team).*(?:create (?:a|the) task)\b/i,
  /\bwould you like me to proceed\b/i,
  /\bwant me to proceed\b/i,
  /\bit might require checking\b/i,
  /\bthis may require checking\b/i,
  /\bchecking previous discussions\b/i,
  /\bmay require checking past discussions\b/i,
  /\bthis may need to be referenced\b/i,
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  /\b(?:don'?t|do not) have the specifics\b/i,
  // LEGACY EXIT: remove when %%RESPONSIBILITY%% is mandatory authority
  /\bmay need to be referenced from earlier discussions or documents\b/i,
];



/** Human turn looks like recall / status discovery, not produce work. */

export function looksLikeRecallQuestion(humanText: string): boolean {

  const text = humanText.trim();

  if (!text) return false;

  if (/\?/.test(text)) return true;

  return RECALL_QUESTION_RES.some((re) => re.test(text));

}



/** Assistant offered task creation instead of owning retrieval. */

export function assistantOffersTaskForRetrieval(assistantText: string): boolean {

  const text = assistantText.trim();

  if (!text) return false;

  return ASSISTANT_RETRIEVAL_TASK_THEATER_RES.some((re) => re.test(text));

}



export function detectRetrievalTaskTheaterProse(assistantText: string): boolean {
  return assistantOffersTaskForRetrieval(assistantText);
}

function proseContradictsKnowledgeRetrievalComplete(input: {
  assistantText: string;
  rawAssistantText?: string;
  hasTaskRecommendation?: boolean;
}): boolean {
  if (input.hasTaskRecommendation) return true;

  const texts = [input.assistantText, input.rawAssistantText].filter(
    (text): text is string => Boolean(text?.trim()),
  );

  return texts.some(
    (text) =>
      assistantNeedsOwnedInvestigation(text) ||
      isWeakInvestigationReply(text) ||
      assistantOffersTaskForRetrieval(text) ||
      detectRetrievalTaskTheaterProse(text),
  );
}

/** Force answered:false grounded:false when model prose contradicts a complete retrieval block. */
export function reconcileKnowledgeRetrievalResponsibility(input: {
  responsibility: RoomResponsibility;
  assistantText: string;
  rawAssistantText?: string;
  hasTaskRecommendation?: boolean;
}): RoomResponsibility {
  if (!isKnowledgeRetrievalResponsibility(input.responsibility)) {
    return input.responsibility;
  }
  if (!isKnowledgeRetrievalComplete(input.responsibility)) {
    return input.responsibility;
  }
  if (
    !proseContradictsKnowledgeRetrievalComplete({
      assistantText: input.assistantText,
      rawAssistantText: input.rawAssistantText,
      hasTaskRecommendation: input.hasTaskRecommendation,
    })
  ) {
    return input.responsibility;
  }

  // Compatibility seal: model-claimed answered/grounded cannot contradict ungrounded/deferred prose or task theater. Long-term authority remains structured block + host policy.
  return { ...input.responsibility, answered: false, grounded: false };
}



export type FinalizedRoomResponsibility = {

  responsibility: RoomResponsibility | null;

  /** True when host synthesized knowledge_retrieval/answered:false for a missing block. */

  synthesized: boolean;

};



/**

 * Missing-block repair (founder-locked): when the facilitator omits or breaks

 * %%RESPONSIBILITY%% on a recall / investigation human turn, synthesize

 * knowledge_retrieval with answered=false so policy never passthroughs soft

 * helpdesk deferral. Non-investigation turns keep LEGACY EXIT (null block).

 */

export function finalizeRoomResponsibility(input: {
  parsed: RoomResponsibilityParseResult;
  humanText: string;
  assistantText?: string;
  rawAssistantText?: string;
  hasTaskRecommendation?: boolean;
  legacyInvestigationIntent?: (text: string) => boolean;
}): FinalizedRoomResponsibility {
  if (input.parsed.blockValid && input.parsed.responsibility) {
    let responsibility = input.parsed.responsibility;
    if (input.assistantText && isKnowledgeRetrievalResponsibility(responsibility)) {
      responsibility = reconcileKnowledgeRetrievalResponsibility({
        responsibility,
        assistantText: input.assistantText,
        rawAssistantText: input.rawAssistantText,
        hasTaskRecommendation: input.hasTaskRecommendation,
      });
    }
    return { responsibility, synthesized: false };
  }



  const legacyIntent = input.legacyInvestigationIntent ?? isInvestigationIntent;

  if (legacyIntent(input.humanText)) {

    return {

      responsibility: {

        kind: "knowledge_retrieval",

        owner: "proxy",

        answered: false,

        grounded: false,

      },

      synthesized: true,

    };

  }



  return { responsibility: null, synthesized: false };

}



/**

 * LEGACY EXIT: When responsibility block is absent on non-investigation turns,

 * callers may fall back to isInvestigationIntent(). That heuristic is temporary

 * dogfood bridge and must be removed once emission of %%RESPONSIBILITY%% is

 * reliable in production.

 */

export function resolveTreatAsInvestigation(input: {

  responsibility: RoomResponsibility | null;

  humanText: string;

  assistantText?: string;

  /** injected for testability — default isInvestigationIntent */

  legacyInvestigationIntent?: (text: string) => boolean;

}): {

  treatAsInvestigation: boolean;

  source: InvestigationResolutionSource;

} {

  if (input.responsibility) {

    if (isKnowledgeRetrievalResponsibility(input.responsibility)) {

      if (isKnowledgeRetrievalComplete(input.responsibility)) {

        return { treatAsInvestigation: false, source: "responsibility" };

      }

      return { treatAsInvestigation: true, source: "responsibility" };

    }

    return { treatAsInvestigation: false, source: "responsibility" };

  }



  const legacyIntent = input.legacyInvestigationIntent ?? isInvestigationIntent;

  if (legacyIntent(input.humanText)) {

    return { treatAsInvestigation: true, source: "legacy_heuristic" };

  }



  const assistantText = input.assistantText?.trim() ?? "";

  if (

    assistantText &&

    looksLikeRecallQuestion(input.humanText) &&

    assistantOffersTaskForRetrieval(assistantText)

  ) {

    return { treatAsInvestigation: true, source: "theater_rescue" };

  }



  return { treatAsInvestigation: false, source: "none" };

}



/** Structured block overrides English deferral signals when blockValid. */

export function resolveAssistantNeedsOwnedInvestigation(input: {
  responsibility: RoomResponsibility | null;
  blockValid: boolean;
  assistantText: string;
  rawAssistantText?: string;
  hasTaskRecommendation?: boolean;
}): boolean {
  if (input.blockValid && input.responsibility) {
    const responsibility =
      input.assistantText && isKnowledgeRetrievalResponsibility(input.responsibility)
        ? reconcileKnowledgeRetrievalResponsibility({
            responsibility: input.responsibility,
            assistantText: input.assistantText,
            rawAssistantText: input.rawAssistantText,
            hasTaskRecommendation: input.hasTaskRecommendation,
          })
        : input.responsibility;

    if (isKnowledgeRetrievalComplete(responsibility)) {
      return false;
    }
    if (knowledgeRetrievalNeedsInvestigation(responsibility)) {
      return true;
    }
    return false;
  }
  return assistantNeedsOwnedInvestigation(input.assistantText);
}



export function resolveTreatAsInvestigationWithFinalize(input: {
  parsed: RoomResponsibilityParseResult;
  humanText: string;
  assistantText?: string;
  rawAssistantText?: string;
  hasTaskRecommendation?: boolean;
  legacyInvestigationIntent?: (text: string) => boolean;
}): {

  responsibility: RoomResponsibility | null;

  synthesized: boolean;

  blockValid: boolean;

  treatAsInvestigation: boolean;

  source: InvestigationResolutionSource;

} {

  const finalized = finalizeRoomResponsibility({
    parsed: input.parsed,
    humanText: input.humanText,
    assistantText: input.assistantText,
    rawAssistantText: input.rawAssistantText,
    hasTaskRecommendation: input.hasTaskRecommendation,
    legacyInvestigationIntent: input.legacyInvestigationIntent,
  });



  const resolution = resolveTreatAsInvestigation({

    responsibility: finalized.responsibility,

    humanText: input.humanText,

    assistantText: input.assistantText,

    legacyInvestigationIntent: input.legacyInvestigationIntent,

  });



  const source: InvestigationResolutionSource = finalized.synthesized

    ? "synthesized_default"

    : resolution.source;



  return {

    responsibility: finalized.responsibility,

    synthesized: finalized.synthesized,

    blockValid: input.parsed.blockValid,

    treatAsInvestigation: resolution.treatAsInvestigation,

    source,

  };

}

/**
 * Gate input for `applyInvestigationQuietCompetenceGate`, derived from a
 * resolution. One helper because the expression was duplicated verbatim at the
 * stream route and the advisor-handoff surface, and the handoff copy has no
 * test file of its own.
 *
 * `true` / `false` mean the structured %%RESPONSIBILITY%% block decided the turn
 * and is authority. `undefined` means no valid block, so the gate falls back to
 * its own legacy heuristic.
 */
export function resolveGateTreatAsInvestigation(resolution: {
  treatAsInvestigation: boolean;
  blockValid: boolean;
}): boolean | undefined {
  if (resolution.treatAsInvestigation) return true;
  return resolution.blockValid ? false : undefined;
}
