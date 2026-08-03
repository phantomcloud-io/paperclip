import {
  isKnowledgeRetrievalResponsibility,
  type RoomResponsibility,
} from "@paperclipai/shared";
import { isInvestigationIntent } from "./conference-room-investigation-gate.js";

export type InvestigationResolutionSource =
  | "responsibility"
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
  /\bcreate (?:a|the) task to follow up\b/i,
  /\bcreate (?:a|the) task.*(?:follow up|clarify with the team)\b/i,
  /\b(?:follow up|would you like|clarify with the team).*(?:create (?:a|the) task)\b/i,
  /\bwould you like me to proceed\b/i,
  /\bwant me to proceed\b/i,
  /\bit might require checking\b/i,
  /\bthis may require checking\b/i,
  /\bchecking previous discussions\b/i,
  /\bmay require checking past discussions\b/i,
  /\bthis may need to be referenced\b/i,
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

/**
 * LEGACY EXIT: When responsibility block is absent, callers may fall back to
 * isInvestigationIntent(). That heuristic is temporary dogfood bridge and must
 * be removed once emission of %%RESPONSIBILITY%% is reliable in production.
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
