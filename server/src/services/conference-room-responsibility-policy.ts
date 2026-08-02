import {
  isKnowledgeRetrievalResponsibility,
  type RoomResponsibility,
} from "@paperclipai/shared";
import { isInvestigationIntent } from "./conference-room-investigation-gate.js";

export type InvestigationResolutionSource = "responsibility" | "legacy_heuristic" | "none";

/**
 * LEGACY EXIT: When responsibility block is absent, callers may fall back to
 * isInvestigationIntent(). That heuristic is temporary dogfood bridge and must
 * be removed once emission of %%RESPONSIBILITY%% is reliable in production.
 */
export function resolveTreatAsInvestigation(input: {
  responsibility: RoomResponsibility | null;
  humanText: string;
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

  return { treatAsInvestigation: false, source: "none" };
}
