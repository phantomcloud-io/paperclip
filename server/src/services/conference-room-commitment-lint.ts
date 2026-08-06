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

/** First-person future-tense promise openers. */
const PROMISE_PREFIX =
  "(?:i(?:'|’)?ll|i\\s+will|i(?:'|’)?m|let\\s+me|allow\\s+me\\s+to)\\s+(?:go\\s+ahead\\s+and\\s+|going\\s+to\\s+|about\\s+to\\s+|now\\s+|just\\s+)?";

/**
 * Verbs that are structural on their own: Proxy cannot do any of these from
 * chat without an Accept, whatever the object is.
 */
const STRUCTURAL_VERB =
  "(?:create|creating|hire|hiring|staff|staffing|rename|renaming|archive|archiving|deploy|deploying|ship|shipping|implement|implementing|launch|launching|file|filing|spin\\s?up|provision|provisioning)";

/**
 * Verbs that are structural ONLY with a structural object. "Let me make sure I
 * understand" and "I'll add that to my notes" are ordinary conversation, and
 * flagging them turns the counter into a measure of filler.
 */
const AMBIGUOUS_VERB =
  "(?:make|making|build|building|open|opening|add|adding|start|starting|set\\s?up|setting\\s?up|put\\s+together)";

/** What those ambiguous verbs must be acting ON to count as execution. */
const STRUCTURAL_OBJECT =
  "(?:project|projects|task|tasks|issue|issues|ticket|tickets|team|pod|agent|agents|seat|seats|epic|milestone|repo|repository|workspace|branch|pull\\s+request|pr)";

/** Determiners that mark a real direct object, so "make sure ..." cannot match. */
const DETERMINER = "(?:a|an|the|this|that|these|those|our|your|my|new|another|its)";

const PROMISE_RES: RegExp[] = [
  new RegExp(`\\b${PROMISE_PREFIX}${STRUCTURAL_VERB}\\b`, "i"),
  // Ambiguous verb with a direct structural object: "I'll set up the project".
  new RegExp(
    `\\b${PROMISE_PREFIX}${AMBIGUOUS_VERB}\\s+(?:${DETERMINER}\\s+)(?:\\w+\\s+){0,2}?${STRUCTURAL_OBJECT}\\b`,
    "i",
  ),
  new RegExp(`\\b${PROMISE_PREFIX}${AMBIGUOUS_VERB}\\s+${STRUCTURAL_OBJECT}\\b`, "i"),
  new RegExp(`\\bproceed(?:ing)?\\s+(?:to|with)\\s+${STRUCTURAL_VERB}\\b`, "i"),
  new RegExp(`\\bgoing\\s+ahead\\s+(?:and\\s+)?${STRUCTURAL_VERB}\\b`, "i"),
  new RegExp(
    `\\bi(?:'|’)?ll\\s+(?:get|have)\\s+(?:that|this|it)\\s+(?:set\\s?up|created|built|filed|opened)\\b`,
    "i",
  ),
];

/**
 * Owned-retrieval and honest-refusal shapes that must never be flagged even when
 * an execution verb appears nearby (e.g. "I can't create that without your Accept").
 */
const EXEMPT_RES: RegExp[] = [
  new RegExp(
    `\\bi\\s+(?:can(?:'|’)?t|cannot|can\\s+not)\\s+(?:\\w+\\s+){0,3}?(?:${STRUCTURAL_VERB}|${AMBIGUOUS_VERB})\\b`,
    "i",
  ),
  new RegExp(`\\bi\\s+(?:don(?:'|’)?t|do\\s+not)\\s+${STRUCTURAL_VERB}\\b`, "i"),
  /\bwithout\s+(?:your|an|explicit)\s+accept\b/i,
  /\bneeds?\s+your\s+accept\b/i,
  /\baccept\s+(?:the\s+card|above|it)\b/i,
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
