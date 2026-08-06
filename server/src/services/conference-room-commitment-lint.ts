/**
 * Observability lint for the honest-commitment contract (log only, never blocks).
 *
 * Proxy is tool-less in room chat: its only structural path is a recommendation
 * card the human accepts. A reply that promises future execution without a card
 * and without an action record on the same turn is a promise nothing will keep.
 * This detector flags that shape so it can be counted before anything enforces it.
 *
 * Deliberately narrow: it matches STRUCTURAL execution verbs only. Owned
 * retrieval language ("let me track it down", "I'll notify you when I have it")
 * is doctrine-approved and must never be flagged.
 */

/** Structural verbs Proxy cannot perform from chat without an Accept. */
const EXECUTION_VERB =
  "(?:create|creating|build|building|make|making|set\\s?up|setting\\s?up|open|opening|file|filing|hire|hiring|staff|staffing|rename|renaming|archive|archiving|delete|deleting|deploy|deploying|ship|shipping|implement|implementing|launch|launching|add|adding|start|starting|spin\\s?up|put\\s?together)";

const PROMISE_RES: RegExp[] = [
  new RegExp(`\\bi(?:'|’)?ll\\s+(?:go\\s+ahead\\s+and\\s+|now\\s+|just\\s+)?${EXECUTION_VERB}\\b`, "i"),
  new RegExp(`\\bi\\s+will\\s+(?:go\\s+ahead\\s+and\\s+|now\\s+|just\\s+)?${EXECUTION_VERB}\\b`, "i"),
  new RegExp(`\\bi(?:'|’)?m\\s+(?:going\\s+to\\s+|about\\s+to\\s+|now\\s+)?${EXECUTION_VERB}\\b`, "i"),
  new RegExp(`\\bi(?:'|’)?ll\\s+proceed\\s+to\\s+${EXECUTION_VERB}\\b`, "i"),
  new RegExp(`\\b(?:let\\s+me|allow\\s+me\\s+to)\\s+${EXECUTION_VERB}\\b`, "i"),
  new RegExp(`\\bproceed(?:ing)?\\s+(?:to|with)\\s+${EXECUTION_VERB}\\b`, "i"),
  new RegExp(`\\bgoing\\s+ahead\\s+(?:and\\s+)?${EXECUTION_VERB}\\b`, "i"),
  new RegExp(`\\bi(?:'|’)?ll\\s+(?:get|have)\\s+(?:that|this|it)\\s+(?:set\\s?up|created|built|done)\\b`, "i"),
];

/**
 * Owned-retrieval and honest-refusal shapes that must never be flagged even when
 * an execution verb appears nearby (e.g. "I can't create that without your Accept").
 */
const EXEMPT_RES: RegExp[] = [
  new RegExp(`\\bi\\s+(?:can(?:'|’)?t|cannot|can\\s+not)\\s+(?:\\w+\\s+){0,3}?${EXECUTION_VERB}\\b`, "i"),
  new RegExp(`\\bi\\s+(?:don(?:'|’)?t|do\\s+not)\\s+${EXECUTION_VERB}\\b`, "i"),
  new RegExp(`\\bwithout\\s+(?:your|an|explicit)\\s+accept\\b`, "i"),
  new RegExp(`\\bneeds?\\s+your\\s+accept\\b`, "i"),
  new RegExp(`\\baccept\\s+(?:the\\s+card|above|it)\\b`, "i"),
];

export type CommitmentLintResult = {
  /** True when the turn promised structural execution with nothing backing it. */
  flagged: boolean;
  /**
   * The matched promise marker, normalized and bounded. Safe to log: it is the
   * lexical trigger, not the surrounding conversation.
   */
  marker?: string;
};

export function detectUnbackedExecutionPromise(input: {
  assistantText: string;
  /** A recommendation card survived to the human on this turn. */
  hasRecommendation: boolean;
  /** A durable record exists for this turn (job enqueued, accept executed). */
  hasActionRecord: boolean;
}): CommitmentLintResult {
  const text = input.assistantText.trim();
  if (!text) return { flagged: false };
  // A card or a real record is exactly what makes the promise honest.
  if (input.hasRecommendation || input.hasActionRecord) return { flagged: false };
  if (EXEMPT_RES.some((re) => re.test(text))) return { flagged: false };

  for (const re of PROMISE_RES) {
    const match = re.exec(text);
    if (match?.[0]) {
      return { flagged: true, marker: match[0].toLowerCase().replace(/\s+/g, " ").slice(0, 60) };
    }
  }
  return { flagged: false };
}
