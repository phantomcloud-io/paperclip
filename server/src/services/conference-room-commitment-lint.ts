/**
 * Observability lint for the honest-commitment contract (log only, never blocks).
 *
 * Proxy is tool-less in room chat: its only structural path is a recommendation
 * card the human accepts. A reply that promises future execution without a card
 * and without an action record on the same turn is a promise nothing will keep.
 * This detector flags that shape so it can be counted before anything enforces it.
 *
 * Two promise classes, one contract (founder rule 2026-08-06):
 * - execution: "I'll create the project" -> needs a card or an execution record.
 * - deferral:  "I'll look into that", "I'll get back to you", "I'll have
 *   someone review it" -> needs a durable job/task in the same turn.
 *
 * Both are honest only if something durable exists behind the sentence, so both
 * short circuit on `hasRecommendation` / `hasActionRecord` before matching.
 *
 * The exemption is deliberately NARROW and verb-scoped, not a blanket "this reply
 * contains a cannot". It exists so "I can't create that without your Accept" is
 * not read as a promise to create. A reply that refuses one thing and then
 * promises another ("I can't answer that. I'll look into it.") still carries a
 * real promise, and is still flagged when nothing backs it.
 *
 * IMPORTANT reach limit: on the live path `applyOwnedWorkInvestigationEnqueue`
 * runs first and rewrites several canonical deferral phrasings to
 * INVESTIGATION_ENQUEUE_GAP_STRING (or enqueues a job, which sets
 * hasActionRecord). So this detector sees only the RESIDUAL those paths do not
 * already own. Independent review measured 4 of 8 canonical deferral examples
 * never reaching it. Read the deferral counter as "promise the host did not
 * back", not as "every deferral promise ever spoken".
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

/**
 * The deferral class: a promise to do work later. Founder rule 2026-08-06, the
 * commitment umbrella: "I'll look into that" is the same contract as "I'll
 * create that". Both are only honest if something durable exists in the same
 * turn, which for investigations is an owned-work job (`ownedWorkJobId`) and for
 * structural work is a recommendation card.
 *
 * These are deliberately NOT exempt. Doctrine prefers this phrasing, and when
 * the system works an owned-work job is enqueued and `hasActionRecord` short
 * circuits before we get here. Reaching this point means the words were spoken
 * and nothing was created, which is the exact failure worth counting.
 */
const DEFERRAL_RES: RegExp[] = [
  // Bare "look at" / "check" are conversational openers ("Let me look at this
  // from the founder's side"), so they are deliberately absent: only phrasings
  // that read as taking away an open question count.
  new RegExp(
    `\\b${PROMISE_PREFIX}(?:look\\s+into|check\\s+on|investigate|dig\\s+into|find\\s+out|research|track\\s+(?:it|that|this)\\s+down)\\b`,
    "i",
  ),
  /\bi(?:'|’)?ll\s+(?:get\s+back\s+to\s+you|circle\s+back|follow\s+up|report\s+back|notify\s+you|let\s+you\s+know|update\s+you|come\s+back\s+to\s+you)\b/i,
  /\bi(?:'|’)?ll\s+keep\s+you\s+(?:posted|updated)\b/i,
  // Delegation promises: "I'll have someone review it", "I'll get engineering to look".
  new RegExp(
    `\\b(i(?:'|’)?ll\\s+(?:have|ask|get|assign|hand\\s+(?:this|that|it)\\s+to))\\s+(?:\\w+\\s+){0,4}?(?:review|look|check|investigate|handle|pick\\s+(?:this|that|it)\\s+up|take\\s+a\\s+look)\\b`,
    "i",
  ),
  /\bi(?:'|’)?ll\s+(?:take\s+care\s+of|handle|own|sort\s+out)\s+(?:it|that|this)\b/i,
  new RegExp(`\\b${PROMISE_PREFIX}(?:kick\\s+off|dispatch)\\b`, "i"),
];

const PROMISE_RES: RegExp[] = [
  new RegExp(`\\b${PROMISE_PREFIX}${STRUCTURAL_VERB}\\b`, "i"),
  // Ambiguous verb with a direct structural object: "I'll set up the project".
  new RegExp(
    `\\b(${PROMISE_PREFIX}${AMBIGUOUS_VERB})\\s+(?:${DETERMINER}\\s+)(?:\\w+\\s+){0,2}?${STRUCTURAL_OBJECT}\\b`,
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

/** Which half of the commitment contract was broken. */
export type CommitmentPromiseClass = "execution" | "deferral";

export type CommitmentLintResult = {
  /** True when the turn made a commitment with nothing backing it. */
  flagged: boolean;
  /** Distinguishes "I'll create it" from "I'll look into it" in the counter. */
  promiseClass?: CommitmentPromiseClass;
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

  const marker = (raw: string) => raw.toLowerCase().replace(/\s+/g, " ").slice(0, 60);

  for (const re of PROMISE_RES) {
    const match = re.exec(text);
    if (match?.[0]) {
      // Group 1, when present, is the verb phrase alone: patterns that span
      // arbitrary tokens must not carry those tokens into the log.
      return { flagged: true, promiseClass: "execution", marker: marker(match[1] ?? match[0]) };
    }
  }
  for (const re of DEFERRAL_RES) {
    const match = re.exec(text);
    if (match?.[0]) {
      return { flagged: true, promiseClass: "deferral", marker: marker(match[1] ?? match[0]) };
    }
  }
  return { flagged: false };
}
