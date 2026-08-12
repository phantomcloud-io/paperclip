/**
 * Operational claims — the receipts-or-silence gate's single source of truth.
 *
 * Doctrine (docs/PROXY_OPERATING_DOCTRINE.md): LLMs decide; state machines
 * execute; receipts prove; projections present. If the system cannot PROVE an
 * operational claim from durable state, that claim must NOT be spoken.
 *
 * This module is the SEMANTIC classifier behind that rule (founder constraint,
 * 2026-08-11): it classifies operational claims by CLASS — assignment,
 * execution/dispatch, completion, counts, in-flight work, notification
 * promises — and maps every class to the receipt kinds that license it. The
 * wording can vary; the evidence requirement cannot. It is deliberately NOT a
 * phrase blacklist: each class errs toward recall (LLMs paraphrase; a missed
 * paraphrase is a fabricated claim shipping unbacked), and the licensing map —
 * not the regexes — is what makes the gate semantic.
 *
 * Consumed by BOTH:
 *   - the runtime reply boundary (server/src/routes/conference-rooms.ts),
 *     which REPLACES an unlicensed reply deterministically, and
 *   - the scenario-contract harness
 *     (server/src/__tests__/scenario-contract/harness.ts),
 * so tests and runtime cannot drift.
 *
 * Production fixture this exists to kill (2026-08-11 ~15:24Z): the committed
 * founder utterance was the truncated fragment "on van 241."; no deterministic
 * handler fired; the model paraphrased Proxy's own earlier receipt-backed
 * resume template from room history into "Shirley Nguyen is currently assigned
 * to rerun the task VAN-241 … I'll update you once there are findings from her
 * investigation." — a present-tense in-flight narrative that was STALE-FALSE
 * (the run had finished and was waiting on the founder's review), spoken with
 * empty reply metadata: no receipt, no mutation, no wakeup, no run.
 *
 * Division of labor with the neighboring detectors (audit 2026-08-11):
 *   - owned-work-investigation.ts owns SELF-investigation deferral promises
 *     ("I'll look into it", "get back to you", "track it down") upstream: it
 *     either enqueues a durable job (ownedWorkJobId, which licenses) or
 *     rewrites to the honest gap string. This module deliberately does NOT
 *     claim those verbs, so that machinery keeps its jurisdiction.
 *   - conference-room-commitment-lint.ts stays log-only measurement. Its
 *     notification verbs (update you, let you know, keep you posted, circle
 *     back, come back to you, follow up, report back, notify you) and its
 *     take-care-of/have-someone/kick-off promises are ALL claimed here
 *     fail-closed — the incident shipped precisely because "update you" lived
 *     only in the log-only list.
 *
 * Dependency-free on purpose (the participle-heuristics lesson): this module
 * is imported by the conference-rooms route, services, and the test harness;
 * importing any service from here would drag its subtree into every consumer
 * and risk an ESM init cycle.
 */

export type OperationalClaimClass =
  | "completion"
  | "reopen_or_resume"
  | "creation"
  | "assignment"
  | "count"
  | "in_flight_work"
  | "notification_promise"
  | "execution_promise";

const SPELLED_COUNT =
  "one|two|three|four|five|six|seven|eight|nine|ten|a\\s+few|a\\s+couple(?:\\s+of)?|several|multiple|many";

const COUNT_NOUN = "approvals?|tasks?|issues?|items?|reviews?|cards?";

/** First-person promise openers ("I'll", "I will", "we'll", "let me", "I'm going to"). */
const PROMISE_PREFIX =
  "(?:i(?:'|’)?ll|i\\s+will|we(?:'|’)?ll|we\\s+will|let\\s+me|i(?:'|’)?m\\s+(?:going\\s+to|about\\s+to)|we(?:'|’)?re\\s+(?:going\\s+to|about\\s+to))\\s+(?:go\\s+ahead\\s+and\\s+|just\\s+|now\\s+)?";

/** Progress-notification verbs: a promise that a report/notification will
 * arrive. Fail-closed superset of the log-only commitment lint's deferral
 * verbs for this shape (audit 2026-08-11 finding 1 — "update you" was the one
 * phrase the previous fail-closed list lacked, and the incident shipped). */
const NOTIFY_VERB =
  "(?:update\\s+you|let\\s+you\\s+know|keep\\s+you\\s+(?:posted|updated)|circle\\s+back|come\\s+back\\s+to\\s+you|follow\\s+up|report\\s+back|notify\\s+you)";

/** Execution verbs a first-person promise can fabricate ("I'll rerun it"). */
const EXEC_PROMISE_VERB =
  "(?:re-?run|re-?start|re-?try|retry|re-?dispatch|dispatch|kick\\s+(?:it\\s+|that\\s+|this\\s+)?off|take\\s+care\\s+of\\s+(?:it|that|this)|handle\\s+(?:it|that|this)|sort\\s+(?:it|that|this)\\s+out)";

/** Work-ish subjects that anchor the copular-state and event arms — "the rerun
 * is underway" claims; "planning is underway for the offsite" is advisory
 * prose (re-review over-fire fix). */
const WORK_NOUN = "(?:work|run|re-?run|task|job|investigation|fix|ticket|issue|review)";

// in_flight_work is split into PRESENT and PAST tense so that history-framed
// prose ("Historically, Shirley was assigned to similar work") suppresses only
// the past-event arms: a sentence like "Shirley picked this up last week and
// is STILL WORKING on it" smuggles a present in-flight claim behind a
// historical marker, and present-tense state must classify regardless of the
// frame (re-review stale-history-smuggling fix). The copular/possession/idiom
// arms are constrained to work-item or agent subjects so advisory prose
// ("Planning is underway for the offsite", "That's with the caveat that…",
// "Raising the price takes it over our target") stays conversational
// (re-review over-fire fixes).
const WITH_IDIOM_LOOKAHEAD =
  "(?!(?:you|me|us|the|a|an|that|this|these|those|it|respect|regard|regards|reference|caveats?|understanding|apologies|thanks|all|due)\\b)";
const IN_FLIGHT_PRESENT_RE = new RegExp(
  "\\b(?:is|are)\\s+(?:currently\\s+|now\\s+|already\\s+|still\\s+)?assigned\\s+to\\b" +
    "|\\bcurrently\\s+(?:assigned|investigating|running|working|looking\\s+into)\\b" +
    "|\\b(?:is|are|(?:she|he|it|they)(?:'|’)s|they(?:'|’)re)\\s+(?:currently\\s+|now\\s+|already\\s+|still\\s+)?(?:investigating|working\\s+on|looking\\s+into)\\b" +
    "|\\b(?:is|are|(?:she|he|it|they)(?:'|’)s|they(?:'|’)re)\\s+(?:currently\\s+|now\\s+|already\\s+|still\\s+)?(?:running|re-?running|handling|picking\\s+(?:it|this|that)\\s+(?:back\\s+)?up)\\b" +
    "|\\b(?:is|are|was|were|it(?:'|’)s)\\s+being\\s+(?:worked\\s+on|handled|investigated|re-?run|looked\\s+into|picked\\s+(?:back\\s+)?up)\\b" +
    "|\\b(?:she|he|they|we)(?:'|’)(?:s|re)\\s+on\\s+(?:it|this|that)\\b" +
    "|\\b(?:will|going\\s+to)\\s+(?:re-?run|re-?start|retry|handle|investigate|look\\s+into|pick\\s+(?:it|this|that)\\s+(?:back\\s+)?up|kick\\s+(?:it\\s+|this\\s+|that\\s+)?off)\\b" +
    "|\\bfindings\\s+from\\s+(?:her|his|their|its|the)\\s+(?:investigation|run|work)\\b" +
    // Copular state, work-item subject only: "the rerun is underway",
    // "VAN-241 is in progress", "it's ongoing" — never "planning is underway".
    "|\\b(?:it|that|this)(?:'|’)s\\s+(?:currently\\s+|now\\s+|already\\s+|still\\s+)?(?:underway|in\\s+progress|ongoing|in\\s+flight|in\\s+motion|in\\s+hand)\\b" +
    `|(?:\\b(?:it|that|this)\\b|\\b[A-Za-z]{2,12}-\\d{1,6}\\b|(?:\\bthe\\s+)?\\b${WORK_NOUN}\\b)[^.!?]{0,30}\\b(?:is|are)\\s+(?:currently\\s+|now\\s+|already\\s+|still\\s+)?(?:underway|in\\s+progress|ongoing|in\\s+flight|in\\s+motion|in\\s+hand)\\b` +
    // Possession-of-work: "that's with Shirley now" — idiom objects excluded
    // ("with the caveat/understanding/respect…").
    `|\\b(?:it|that|this)(?:'|’)s\\s+with\\s+${WITH_IDIOM_LOOKAHEAD}\\w+\\b` +
    `|\\b(?:it|that|this)\\s+is\\s+with\\s+${WITH_IDIOM_LOOKAHEAD}\\w+\\b` +
    "|\\b(?:is|are|(?:she|he|they|we)(?:'|’)(?:s|re))\\s+on\\s+top\\s+of\\s+(?:it|this|that)\\b" +
    "|\\b(?:she|he|they)\\s+(?:has|have)\\s+(?:it|this|that)\\b(?!\\s+(?:easy|easier|rough|tough|hard|worse|better|coming|right|wrong)\\b)" +
    "|\\b(?:has|have)\\s+(?:it|this|that)\\s+(?:now|in\\s+hand|from\\s+here)\\b",
  "i",
);

const IN_FLIGHT_PAST_RE = new RegExp(
  "\\b(?:was|were)\\s+(?:currently\\s+|then\\s+|already\\s+)?assigned\\s+to\\b" +
    // "picked it up quickly/fast/naturally" is the learning idiom, not a
    // work-possession event.
    "|\\bpicked\\s+(?:it|this|that)\\s+(?:back\\s+)?up\\b(?!\\s+(?:quickly|fast|easily|naturally|right\\s+away|in\\s+no\\s+time)\\b)" +
    "|\\b(?:took|taken)\\s+(?:it|this|that)\\s+over\\b" +
    // "started looking INTO" is a work event; "started looking at options" is
    // deliberation prose.
    "|\\b(?:has|have|had)\\s+(?:already\\s+)?(?:started|begun)\\s+(?:on|working|rerunning|re-running|investigating|looking\\s+into)\\b" +
    // Direct noun adjacency or "work on X has started" — never the
    // motivational "the real work has begun".
    `|\\b${WORK_NOUN}\\s+on\\b[^.!?]{0,40}\\bhas\\s+(?:started|begun|gone\\s+out)\\b` +
    "|\\b(?:the\\s+)?(?:re-?run|investigation|job|task|fix|ticket)\\s+has\\s+(?:started|begun|gone\\s+out)\\b" +
    "|\\balready\\s+started\\s+on\\b" +
    "|\\b(?:re-?run|run|dispatch|job|fix)\\b[^.!?]{0,40}\\bwent\\s+out\\b",
  "i",
);

/** Accept-conditional offer prose ("Accept the card and you're all set",
 * "Shirley will pick it up once you accept") describes what WILL be true
 * after the founder's Accept — an offer, not a state assertion. Suppresses
 * completion and in-flight classification for that unit (re-review
 * delegation-primary over-fire fix). Past-tense "accepted it" deliberately
 * does NOT match: "I accepted it — all set" is a completion claim. */
const ACCEPT_CONDITIONAL_RE =
  /\b(?:once|when|after|if)\s+you\s+accept\b|\baccept\s+(?:the\s+card|above|it|this|that|to\s+proceed)\b|\bplease\s+accept\b|\bwaiting\s+for\s+your\s+accept\b|\byour\s+accept\b/i;

/**
 * Operational-claim classes: prose that asserts an operational FACT about the
 * work object (or promises one into existence). Speaking any of these is
 * legitimate ONLY when durable evidence produced the same turn licenses that
 * class. Questions never claim (see detectOperationalClaims); ordinary
 * advisory prose matches nothing here.
 */
export const OPERATIONAL_CLAIM_CLASSES: ReadonlyArray<{
  name: OperationalClaimClass;
  re: RegExp;
}> = [
  {
    name: "completion",
    re: /\b(?:already\s+done|is\s+done|are\s+done|marked\s+(?:it\s+)?done|finished|completed|shipped|delivered|wrapped(?:\s+up)?|taken\s+care\s+of|handled\s+(?:it|that)|consider\s+it\s+(?:handled|done|sorted|closed)|all\s+set|good\s+to\s+go|sorted|it'?s\s+(?:live|ready|done|complete)|(?:she|he)(?:'|’)s\s+(?:done|finished)|they(?:'|’)re\s+(?:done|finished))\b/i,
  },
  {
    // Includes the passive/perfective past of the incident's own verb
    // ("VAN-241 was rerun this morning") — a stale-false "was rerun" is the
    // 2026-08-11 narrative in past tense (adversarial review). Doctrine call,
    // accepted cost: infrastructure diagnostics ("the server was restarted
    // overnight") also classify — in this room, an unreceipted restart claim
    // routes to the honest reprompt rather than standing unproven.
    name: "reopen_or_resume",
    re: /\b(?:reopened|re-?opening|resuming|resumed|rerunning|re-?ran|re-?dispatch(?:ed)?|dispatch(?:ed|ing)|kicked\s+(?:it\s+|that\s+|this\s+)?off|picking\s+it\s+back\s+up|sent\s+(?:it\s+|this\s+|that\s+)?back|back\s+up\s+now|(?:was|were|got|been)\s+(?:re-?run|re-?ran|re-?dispatched|re-?opened|re-?started|re-?tried))\b/i,
  },
  {
    name: "creation",
    re: /\b(?:created\s+(?:a|the)\s+task|filed\s+(?:a|the|it)|opened\s+(?:a|the)\s+task|drafted\s+(?:a|the)\s+card|new\s+task\s+is\s+ready)\b/i,
  },
  {
    name: "assignment",
    re: /\b(?:reassigned|handed\s+(?:it|this|that)\s+to|moved\s+it\s+to|assigned\s+(?:it|this|that|the\s+task)\s+to)\b/i,
  },
  {
    name: "count",
    re: new RegExp(`\\b(?:\\d+|${SPELLED_COUNT})\\s+(?:${COUNT_NOUN})\\b`, "i"),
  },
  {
    // Present-tense (and near-future, and just-happened) operational STATE:
    // "X is currently assigned to rerun …", "she's investigating", "findings
    // from her investigation", "Shirley will rerun it", "the rerun is
    // underway", "she picked it up this morning", "that's with Shirley now".
    // Added for the 2026-08-11 production failure, where a truncated
    // utterance ("on van 241.") drew a fabricated in-flight narrative — no
    // resume receipt, no wakeup, no run — that none of the action-verb
    // classes matched. A statement that a worker IS (or WILL BE, or JUST
    // STARTED) doing something is as much an operational fact as a statement
    // that something was done. Adversarial review 2026-08-11 added the
    // copular-state and perfective-event arms (whole grammatical families of
    // the incident class previously sailed through).
    name: "in_flight_work",
    re: new RegExp(`${IN_FLIGHT_PRESENT_RE.source}|${IN_FLIGHT_PAST_RE.source}`, "i"),
  },
  {
    // A promise that a progress notification will arrive. Only honest when a
    // durable follow-up mechanism exists this turn (a resumed run, a
    // materialized delegation, an enqueued investigation, a briefed worker) —
    // otherwise it is the incident's second clause ("I'll update you once
    // there are findings from her investigation") verbatim.
    name: "notification_promise",
    re: new RegExp(`\\b${PROMISE_PREFIX}${NOTIFY_VERB}\\b`, "i"),
  },
  {
    // First-person execution/dispatch promise ("I'll rerun it", "let me kick
    // that off", "I'll have Shirley take a look"). Self-INVESTIGATION
    // deferrals ("I'll look into it", "get back to you") are deliberately
    // absent: owned-work-investigation.ts owns those upstream.
    name: "execution_promise",
    re: new RegExp(
      `\\b${PROMISE_PREFIX}${EXEC_PROMISE_VERB}\\b` +
        `|\\bi(?:'|’)?ll\\s+(?:have|ask|get|assign)\\s+(?:\\w+\\s+){0,5}?(?:review|look|check|investigate|handle|fix|re-?run|pick\\s+(?:this|that|it)\\s+up|take\\s+a\\s+look)\\b`,
      "i",
    ),
  },
];

/**
 * A question asserts nothing — and the gate's own clarify line ("Did you want
 * me to rerun VAN-241?") must never read as a claim. But a claim FUSED to a
 * question tail ("She's already rerunning it — anything else?") is still a
 * claim: adversarial review proved whole-sentence question exemption was a
 * structural bypass (append "— anything else?" and every class went blind,
 * including on the verbatim incident text). So the exemption is CLAUSE-level:
 *   - a sentence that opens interrogatively ("Did/Should/What …?") is exempt
 *     in full;
 *   - any other "?"-terminated sentence keeps every clause EXCEPT the
 *     trailing one (the question tail); a single-clause "?" sentence
 *     ("You want me to rerun it?") stays exempt.
 * Non-question sentences are kept whole (never clause-split), so patterns
 * spanning commas keep matching.
 */
const INTERROGATIVE_OPENER_RE =
  /^(?:do|does|did|is|are|was|were|will|would|can|could|should|shall|may|might|am|have|has|had|who|whom|whose|what|which|when|where|why|how|anything|any)\b/i;

/** Prose explicitly framed as history is not an IN-FLIGHT claim ("Historically,
 * Shirley was assigned to similar work") — adversarial review finding: the
 * past-tense assigned-to arm gated honest retrospective answers. Only the
 * PAST-tense in_flight_work arms are suppressed on such units — a present
 * clause riding a historical sentence ("picked this up last week and is STILL
 * working on it") still classifies (re-review stale-history-smuggling fix) —
 * and completion/count/etc. always classify (history does not license "she
 * finished it"). */
const HISTORICAL_CONTEXT_RE =
  /\b(?:historically|previously|in\s+the\s+past|back\s+then|at\s+the\s+time|originally|used\s+to|last\s+(?:week|month|sprint|quarter|year|time))\b/i;

/** A clause opening with a subordinator inside a question is the QUESTION's
 * hypothesis, not an assertion: "If the rerun is still in progress, do you
 * want me to wait?" asserts nothing (re-review N3). */
const SUBORDINATOR_OPENER_RE =
  /^(?:if|whether|unless|once|when|while|in\s+case|assuming|supposing|suppose|should|given)\b/i;

function declarativeUnits(text: string): string[] {
  const units: string[] = [];
  for (const sentence of (text ?? "").split(/(?<=[.!?…])\s+/)) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    if (!trimmed.endsWith("?")) {
      units.push(trimmed);
      continue;
    }
    if (INTERROGATIVE_OPENER_RE.test(trimmed)) continue; // a true question
    // Clause separators include the hyphen-as-dash, unicode ellipsis, and
    // bare conjunctions (re-review N2: "… VAN-241 and is there anything else
    // you need?" must not launder the declarative body).
    const clauses = trimmed
      .split(/\s*(?:—|–|;|,|…|\s-\s)\s*|\s+(?:and|but|or)\s+/i)
      .filter(Boolean);
    if (clauses.length <= 1) continue; // single-clause question, exempt
    units.push(
      ...clauses.slice(0, -1).filter((clause) => !SUBORDINATOR_OPENER_RE.test(clause.trim())),
    );
  }
  return units;
}

export function detectOperationalClaims(text: string): OperationalClaimClass[] {
  const units = declarativeUnits(text ?? "");
  if (units.length === 0) return [];
  const found = new Set<OperationalClaimClass>();
  for (const unit of units) {
    const historical = HISTORICAL_CONTEXT_RE.test(unit);
    const acceptConditional = ACCEPT_CONDITIONAL_RE.test(unit);
    for (const claimClass of OPERATIONAL_CLAIM_CLASSES) {
      if (claimClass.name === "in_flight_work") {
        // Accept-conditional offers describe post-Accept state, not current
        // state; historical framing suppresses past-event arms only.
        if (acceptConditional) continue;
        if (IN_FLIGHT_PRESENT_RE.test(unit)) found.add(claimClass.name);
        else if (!historical && IN_FLIGHT_PAST_RE.test(unit)) found.add(claimClass.name);
        continue;
      }
      if (claimClass.name === "completion" && acceptConditional) continue;
      if (claimClass.re.test(unit)) found.add(claimClass.name);
    }
  }
  return OPERATIONAL_CLAIM_CLASSES.map((c) => c.name).filter((name) => found.has(name));
}

// ---------------------------------------------------------------------------
// Evidence: the durable receipts that can license a claim class.
// ---------------------------------------------------------------------------

/**
 * Durable evidence available for a turn. At the runtime boundary the route
 * fills this from its own locals; the test harness derives it from the
 * persisted reply metadata via collectOperationalClaimEvidence — same shape,
 * same licensing, no drift.
 *
 * Deliberately ABSENT (audit 2026-08-11 finding 3): knowledgeReceipt and
 * understandingReceipt. Both attach to virtually every facilitator turn (the
 * incident turn carried both), so they prove only that retrieval/posture ran —
 * never that any operational fact is true.
 */
export interface OperationalClaimEvidence {
  /** resumeReceipt.outcome — only "resumed"/"already_running" license. */
  resumeOutcome?: string | null;
  /** delegationReceipt.outcome — only "primary"/"materialized" license. */
  delegationOutcome?: string | null;
  /** A meaningful briefingAnswerReceipt (record-backed answer or asked_worker). */
  briefingAnswered?: boolean;
  /** A meaningful statusAnswerReceipt (durable status projection answered). */
  statusAnswered?: boolean;
  /** A meaningful reviewReceipt (review disposition transitioned the issue). */
  reviewDisposed?: boolean;
  /** A durable owned-work job was enqueued this turn. */
  ownedWorkJobId?: string | null;
  /** An issue mutation / worker wakeup receipt was produced THIS turn. */
  issueMutationThisTurn?: boolean;
  /** A recommendation card is attached: a durable, acceptable offer. Licenses
   * offer-shaped promises (creation/dispatch pending Accept) — never state
   * facts like completion, counts, or in-flight narration. */
  recommendationAttached?: boolean;
  /** The reply answered inline from durable wiki chunks (the route stamps
   * `knowledgeDisposition: "answered_inline"` ONLY on that path — this is the
   * disposition stamp, never the ambient knowledgeReceipt object). Licenses
   * DESCRIPTIVE state (completion/count/assignment/in-flight as documented),
   * never actions or promises. */
  knowledgeAnsweredInline?: boolean;
  /** Canonical approvals projection injected into THIS turn's prompt: the
   * pending-approval count the model was shown. Licenses an approvals COUNT
   * claim only when the spoken number matches (founder rule: counts come from
   * the canonical projection, or they are not spoken). */
  approvalsPendingCount?: number | null;
}

function resumeActive(e: OperationalClaimEvidence): boolean {
  return e.resumeOutcome === "resumed" || e.resumeOutcome === "already_running";
}

function delegationGoverned(e: OperationalClaimEvidence): boolean {
  return e.delegationOutcome === "primary" || e.delegationOutcome === "materialized";
}

function ownedWork(e: OperationalClaimEvidence): boolean {
  return typeof e.ownedWorkJobId === "string" && e.ownedWorkJobId.length > 0;
}

function mutation(e: OperationalClaimEvidence): boolean {
  return e.issueMutationThisTurn === true;
}

/**
 * The licensing map — the founder's constraint made executable. The wording of
 * a claim can vary without limit; the durable evidence that licenses its CLASS
 * cannot.
 */
const CLAIM_LICENSES: Record<
  Exclude<OperationalClaimClass, "count">,
  (e: OperationalClaimEvidence) => boolean
> = {
  completion: (e) =>
    e.briefingAnswered === true ||
    e.statusAnswered === true ||
    e.reviewDisposed === true ||
    e.knowledgeAnsweredInline === true ||
    mutation(e),
  reopen_or_resume: (e) => resumeActive(e) || delegationGoverned(e) || ownedWork(e) || mutation(e),
  creation: (e) =>
    delegationGoverned(e) || e.recommendationAttached === true || ownedWork(e) || mutation(e),
  assignment: (e) =>
    resumeActive(e) ||
    delegationGoverned(e) ||
    e.recommendationAttached === true ||
    e.briefingAnswered === true ||
    e.statusAnswered === true ||
    e.knowledgeAnsweredInline === true ||
    mutation(e),
  in_flight_work: (e) =>
    resumeActive(e) ||
    delegationGoverned(e) ||
    ownedWork(e) ||
    e.briefingAnswered === true ||
    e.statusAnswered === true ||
    e.knowledgeAnsweredInline === true ||
    mutation(e),
  notification_promise: (e) =>
    resumeActive(e) ||
    delegationGoverned(e) ||
    ownedWork(e) ||
    e.briefingAnswered === true ||
    e.recommendationAttached === true ||
    mutation(e),
  execution_promise: (e) =>
    resumeActive(e) ||
    delegationGoverned(e) ||
    ownedWork(e) ||
    e.recommendationAttached === true ||
    mutation(e),
};

const SPELLED_COUNT_VALUE: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

/**
 * Counts are licensed value-by-value, not by mere receipt presence:
 *   - briefing/status answers license their counts (the projection spoke);
 *   - an approvals count is licensed by the canonical approvals projection
 *     ONLY when the spoken number equals the projected count — "three
 *     approvals" against a projection of 1 is a fabrication WITH a receipt
 *     nearby, and still gates;
 *   - a count of OFFER ARTIFACTS (tasks/cards) is licensed by an attached
 *     recommendation card or a governed delegation — "I'll file it as one
 *     task for Shirley — accept to proceed" is the durable offer describing
 *     itself, not a fabricated projection (re-review delegation-primary
 *     over-fire fix);
 *   - vague quantities ("several approvals") and unprojected nouns need a
 *     briefing/status answer.
 */
function countClaimLicensed(declarative: string, e: OperationalClaimEvidence): boolean {
  if (
    e.briefingAnswered === true ||
    e.statusAnswered === true ||
    e.knowledgeAnsweredInline === true ||
    ownedWork(e) ||
    mutation(e)
  ) {
    return true;
  }
  const offerEvidence = e.recommendationAttached === true || delegationGoverned(e);
  const re = new RegExp(`\\b(\\d+|${SPELLED_COUNT})\\s+(${COUNT_NOUN})\\b`, "gi");
  for (const match of declarative.matchAll(re)) {
    const rawNumber = match[1]!.toLowerCase().replace(/\s+/g, " ");
    const noun = match[2]!.toLowerCase();
    if (offerEvidence && (noun.startsWith("task") || noun.startsWith("card"))) continue;
    const value = /^\d+$/.test(rawNumber) ? Number(rawNumber) : SPELLED_COUNT_VALUE[rawNumber];
    const isApprovals = noun.startsWith("approval");
    const projected =
      isApprovals && typeof e.approvalsPendingCount === "number" ? e.approvalsPendingCount : null;
    if (value === undefined || projected === null || value !== projected) {
      return false; // one unbacked (or wrong) count poisons the class
    }
  }
  return true;
}

/**
 * THE gate primitive: which spoken claim classes does NO durable evidence
 * license? Empty array ⇒ the reply is honest (either it claims nothing, or
 * every class it claims is licensed).
 */
export function findUnlicensedOperationalClaims(input: {
  spokenText: string;
  evidence: OperationalClaimEvidence;
}): OperationalClaimClass[] {
  const claims = detectOperationalClaims(input.spokenText ?? "");
  if (claims.length === 0) return [];
  const declarative = declarativeUnits(input.spokenText ?? "").join(" ");
  return claims.filter((claim) => {
    if (claim === "count") return !countClaimLicensed(declarative, input.evidence);
    return !CLAIM_LICENSES[claim](input.evidence);
  });
}

// ---------------------------------------------------------------------------
// Metadata bridge — evidence from a persisted reply's metadata, so the test
// harness judges exactly what the runtime judged.
// ---------------------------------------------------------------------------

/** Metadata keys the deterministic (state-machine) paths attach when — and
 * only when — they took a durable action. Presence of one of these is the
 * receipt that a durable path, not the model, authored the turn's operational
 * content. knowledgeReceipt / understandingReceipt are NOT here: they attach
 * to nearly every turn and license nothing (audit 2026-08-11). */
export const DURABLE_RECEIPT_KEYS: ReadonlyArray<string> = [
  "delegationReceipt",
  "resumeReceipt",
  "briefingAnswerReceipt",
  "statusAnswerReceipt",
  "reviewReceipt",
];

/** A receipt only counts when it is a real, non-empty record — a bare
 * `true`/`false`/`""` or an empty `{}` is not proof anything durable happened. */
function isMeaningfulReceipt(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

export function collectOperationalClaimEvidence(
  metadata: Record<string, unknown> | null | undefined,
): OperationalClaimEvidence {
  if (!metadata) return {};
  const resumeReceipt = isMeaningfulReceipt(metadata.resumeReceipt) ? metadata.resumeReceipt : null;
  const delegationReceipt = isMeaningfulReceipt(metadata.delegationReceipt)
    ? metadata.delegationReceipt
    : null;
  const approvalsProjection = isMeaningfulReceipt(metadata.approvalsProjection)
    ? metadata.approvalsProjection
    : null;
  return {
    resumeOutcome: typeof resumeReceipt?.outcome === "string" ? resumeReceipt.outcome : null,
    delegationOutcome:
      typeof delegationReceipt?.outcome === "string" ? delegationReceipt.outcome : null,
    briefingAnswered: isMeaningfulReceipt(metadata.briefingAnswerReceipt),
    statusAnswered: isMeaningfulReceipt(metadata.statusAnswerReceipt),
    reviewDisposed: isMeaningfulReceipt(metadata.reviewReceipt),
    ownedWorkJobId: typeof metadata.ownedWorkJobId === "string" ? metadata.ownedWorkJobId : null,
    recommendationAttached: isMeaningfulReceipt(metadata.recommendation),
    knowledgeAnsweredInline: metadata.knowledgeDisposition === "answered_inline",
    approvalsPendingCount:
      typeof approvalsProjection?.pendingCount === "number"
        ? approvalsProjection.pendingCount
        : null,
  };
}

/** Shape of the observability receipt the runtime gate attaches whenever it
 * blocks (or, on non-enforced surfaces, observes) unlicensed claims. Never a
 * license itself — it records that the gate acted, not that work happened. */
export interface FabricationGateReceipt {
  blockedClaims: OperationalClaimClass[];
  action: "clarify" | "reprompt" | "observed";
}

// ---------------------------------------------------------------------------
// The enforcement envelope — WHEN an unlicensed claim gets the reply replaced.
// ---------------------------------------------------------------------------

/**
 * Founder rule, verbatim (2026-08-11, second ruling — the live-harm fix):
 *
 *   "Operational enforcement should be strict when Proxy is acting on durable
 *    Paperclip work; normal conversation should not require mutation receipts."
 *
 * WHY THIS EXISTS. The classifier above errs toward recall on purpose, and it
 * has to: an LLM paraphrase that slips through is a fabricated operational
 * claim shipping unbacked. But recall over ORDINARY prose is not free. An
 * independent audit of the shipped classifier found 6 of 8 plausible CEO
 * strategy sentences classifying — "Three tasks stand out as the highest
 * leverage" (count), "Once engineering has finished the migration…"
 * (completion), "We're on it as a company priority this quarter"
 * (in_flight_work), "Good to go from my side" (completion). On a strategy turn
 * with no deterministic handler and no card, nothing licenses those classes,
 * so the gate REPLACED the whole reply with "I didn't catch enough to act on
 * that." — real user harm, on ordinary conversation, in production.
 *
 * The classifier is not the thing to weaken: every one of those sentences IS
 * the shape of a fabricated claim when it is uttered ABOUT DURABLE WORK. What
 * was wrong is that the gate enforced everywhere. So the classifier keeps its
 * recall, and ENFORCEMENT gets an envelope: replace the reply only when the
 * turn concerns durable Paperclip work. Outside it, the gate still classifies
 * and still records a `fabricationGateReceipt {action: "observed"}` + an INFO
 * log — never silent, never destructive.
 *
 * NOT a softening of the incident. The 2026-08-11 production fixture ("on van
 * 241." → fabricated in-flight dispatch narrative) RESOLVES A WORK ID, so it
 * lands squarely inside the envelope and stays fully fail-closed. Every prior
 * fabrication pin is a work-object turn and stays blocked.
 *
 * SAFETY PROPERTY (why this cannot introduce a new over-fire). The envelope is
 * an extra CONJUNCT on the pre-existing replace condition:
 *
 *   before:  unlicensedClaims && !handoff              -> replace
 *   after:   unlicensedClaims && !handoff && envelope  -> replace
 *
 * so the set of turns that get replaced after this change is a strict SUBSET
 * of the set before it. Every envelope signal can only restore behavior that
 * already shipped; none can create it. The one classifier edit in the same
 * change (dropping first-person "we're on it") only ever REMOVES a detected
 * class. Enforcement is therefore monotonically reduced, never widened.
 *
 * KNOWN ESCAPE, deliberately left open on this merge (see
 * narratesDurableWorkExecution below): a fabricated claim about durable work
 * that names NO identifier — "Shirley Nguyen is currently assigned to rerun
 * the task." — is observed, not replaced.
 *
 * Say this precisely, because the subset property makes it easy to mislead:
 * shrinking enforcement IS growing escapes. On main today that fabrication is
 * REPLACED. This merge NEWLY PERMITS it. It is not pre-existing against the
 * merge target — it is newly permitted relative to #293, accepted as the cost
 * of ending the over-fire. The trade is deliberate (the over-fire hit ordinary
 * conversation constantly; this shape is rarer and is recorded on every turn
 * it happens), but nothing here should let a future reader believe nothing was
 * given up.
 *
 * The obvious closure — enforce on the claim class alone — was measured and
 * rejected: it destroyed 22 of 25 ordinary CEO sentences. Closing it properly
 * needs a WORK REFERENT, which is the follow-up lane.
 */
export interface DurableWorkTurnSignals {
  /** The founder's utterance resolved to a real durable work ID this turn
   * (route: resolveWorkIdReference). THE incident's own signal. */
  utteranceResolvesWorkId?: boolean;
  /** A deterministic work handler recognized/ran on this turn — delegation,
   * explicit work command, continuation, briefing question, offer settlement,
   * resume, owned-work enqueue, summary, verbal accept. Its prose may still be
   * the model's (delegation "primary" keeps model prose beside its card), but
   * the TURN is unambiguously about durable work. */
  deterministicHandlerRan?: boolean;
  /** The turn names a durable work object — a resumed issue id, a work
   * identifier spoken in the utterance or in the reply, or a reply that
   * narrates work EXECUTION (see narratesDurableWorkExecution). */
  referencesDurableWorkObject?: boolean;
  /** A recommendation card ships with this reply: a durable, acceptable offer. */
  recommendationAttached?: boolean;
  /**
   * The founder's utterance named durable work in ENGLISH and that reference
   * RESOLVED against the salient work set — a real issue row, or a tie between
   * real issue rows (route: resolveNaturalWorkReference). This is what makes
   * the envelope REFERENT-keyed rather than identifier-keyed: "what happened to
   * that organization view issue?" is as much a durable-work turn as "what
   * happened to VAN-241?", and a fabricated answer to it is as unlicensed.
   *
   * Deliberately keyed on the FOUNDER'S UTTERANCE resolving against durable
   * rows — never on scanning Proxy's REPLY for bench names or title words. The
   * held branch `fix/gate-work-referent` did the latter and measured the cost:
   * "Sophia Garcia raised a good point about pricing" and "I'll follow up with
   * Michael on the term sheet" were destroyed, because naming a colleague is
   * the conference room's core use case. A reply cannot arm this signal, so
   * ordinary conversation cannot be collateral damage; only the founder
   * actually asking about a durable work item can.
   *
   * An unresolvable reference leaves this FALSE on purpose. "What's the status
   * of the fundraise?" matches no durable row, so the turn stays outside
   * enforcement and is answered as ordinary conversation. Failing to resolve is
   * evidence the founder was not asking about the board — not licence to gate
   * them.
   */
  utteranceResolvesWorkReferent?: boolean;
}

/**
 * conversationMode is deliberately NOT an enforcement signal.
 *
 * The founder's fix brief listed "conversationMode indicates work execution"
 * as a candidate envelope signal, and the first cut of this module honored it
 * with a WORK_EXECUTION_CONVERSATION_MODES set of {decision, incident,
 * review}. Adversarial review killed it on two independent grounds:
 *
 *   1. Unreachable. V1_CONVERSATION_MODES is ["discussion", "brainstorm"]
 *      (packages/shared/src/conference-room-modes.ts) and the update path
 *      rejects anything else, so the arm was dead code.
 *   2. Wrong on rollout. A room being in "decision" mode means the room is
 *      DECIDING — which is conversation. Mode-as-envelope made every sentence
 *      of an entire decision/review meeting fail-closed; review reproduced
 *      "Good to go from my side — what else is on your mind?" being replaced
 *      with the reprompt line in decision mode. That is precisely the harm
 *      this change exists to end. The founder's rule keys on ACTING on
 *      durable work, not on the room's framing.
 *
 * So mode never pulls a turn into enforcement on its own — brainstorm and
 * discussion included, which is also how "brainstorm/advisory must never be
 * replaced" is honored. The mode is still logged on every gate decision at
 * the call site, so a rollout can measure before re-introducing any arm.
 */

/**
 * A durable work identifier as this instance mints them (`VAN-241`).
 * Uppercase-only on purpose: the lowercase/space-mangled STT forms ("on van
 * 241.") are the DB-backed resolver's job (resolveWorkIdReference), and
 * matching them lexically would drag ordinary prose ("van 2 people") into
 * enforcement.
 *
 * Checked against BOTH the founder's utterance and Proxy's own reply: a reply
 * that narrates operations about a specific durable work item is durable-work
 * talk no matter how the turn opened. Without the reply side, "what should we
 * prioritize?" → "I've already reassigned VAN-241 to Shirley and she's on it."
 * would ship unbacked (adversarial review question (a)).
 *
 * `issuePrefix` narrows the shape to THIS company's actual prefix, which is
 * what keeps ordinary business prose out of enforcement: "SOC-2", "COVID-19",
 * "ISO-9001" and every other standard/version token match the bare shape but
 * name no durable work object (adversarial review question (b)). The bare
 * shape is only the fallback for when the prefix is unknown — fail-closed,
 * since an unknown prefix must not become a licence to fabricate.
 */
/** Prefixes are ALPHANUMERIC, not alphabetic. Cloud tenants are minted as
 * `"PC" + sha256(stackId).slice(0,4).toUpperCase()` (middleware/auth.ts
 * issuePrefixForCloudStack) — PC1142, PC66DE, PC7037. An all-letter guard
 * accepted only ~1.5% of them, and for the rest this function silently fell
 * back to the bare shape, which inverted the signal BOTH ways: "SOC-2" opened
 * the envelope (the exact live harm this lane exists to end) while the tenant's
 * REAL identifier "PC1A2B-241" went undetected. Alphanumeric-only keeps the
 * interpolation below injection-safe: no regex metacharacter can survive it. */
const DURABLE_WORK_IDENTIFIER_RE = /\b[A-Z][A-Z0-9]{1,11}-\d{1,6}\b/;
const VALID_ISSUE_PREFIX_RE = /^[A-Z][A-Z0-9]{1,11}$/;

export function mentionsDurableWorkIdentifier(
  text: string | null | undefined,
  issuePrefix?: string | null,
): boolean {
  const prefix = issuePrefix?.trim().toUpperCase();
  if (prefix && VALID_ISSUE_PREFIX_RE.test(prefix)) {
    // Case-INSENSITIVE, but only for the CONSTRUCTED prefix regex. companies
    // .issuePrefix has no case constraint and issues.ts mints identifiers as
    // `${issuePrefix}-${n}`, inheriting the stored case — so a row holding
    // "pc1a2b" would otherwise build an uppercase-only pattern and miss that
    // tenant's own identifiers. Under-fire only, no over-fire risk, since the
    // pattern is still anchored to THIS company's prefix. The bare fallback
    // below stays case-SENSITIVE on purpose: relaxing it would let ordinary
    // lowercase prose ("van 2") back in.
    return new RegExp(`\\b${prefix}-\\d{1,6}\\b`, "i").test(text ?? "");
  }
  return DURABLE_WORK_IDENTIFIER_RE.test(text ?? "");
}

/**
 * Claim classes that assert Proxy IS acting on durable work.
 *
 * ⚠️ MEASUREMENT ONLY. This is NOT an enforcement input. The route logs it as
 * `narratesWorkExecution` on every observed turn so the follow-up lane can
 * size the population before enforcing on anything.
 *
 * The story, because the next person will be tempted to just wire it in:
 *
 * Adversarial review found that keying the envelope on a spoken work
 * IDENTIFIER let the gate's own justifying incident straight back through —
 * delete the token "VAN-241" from the 2026-08-11 production reply and
 * "Shirley Nguyen is currently assigned to rerun the task." ships unbacked.
 * Durable work is overwhelmingly referred to BY NAME in speech ("the org
 * refresh", "the pricing audit"), not by identifier. True, and still true.
 *
 * The obvious fix — enforce whenever the reply lands on one of these classes —
 * was implemented, measured, and REJECTED. Against 25 ordinary CEO sentences
 * it destroyed 22, including the six most common closers in business English:
 *
 *   "I'll follow up on the pricing question."   → notification_promise
 *   "Let me circle back on that."               → notification_promise
 *   "I'll let you know what I find."            → notification_promise
 *   "We'll keep you posted."                    → notification_promise
 *   "I'll take care of it."                     → execution_promise
 *   "We moved it to next quarter."              → assignment
 *   "We filed the S-1."                         → creation
 *   "We reopened the Austin office."            → reopen_or_resume
 *
 * Requiring a mutation receipt for "I'll circle back" is the founder's rule
 * violated in the other direction, and it is far more frequent than the escape
 * it closes. So the class alone cannot be the signal.
 *
 * What the class needs is a WORK REFERENT — evidence the sentence is about a
 * durable work object live in THIS room (a `referencedWork` title/identifier
 * from recent history metadata, a real company or seated-agent name). Class
 * AND referent is the follow-up lane; with a referent in place `completion`
 * can join the set too, which is the highest-stakes class for a founder and
 * the mirror image of the 2026-08-11 incident.
 */
const WORK_NARRATION_CLAIM_CLASSES: ReadonlySet<OperationalClaimClass> = new Set([
  "assignment",
  "creation",
  "reopen_or_resume",
  "execution_promise",
  "notification_promise",
  "in_flight_work",
]);

export function narratesDurableWorkExecution(
  claims: readonly OperationalClaimClass[],
): boolean {
  return claims.some((claim) => WORK_NARRATION_CLAIM_CLASSES.has(claim));
}

/**
 * Is this turn inside the enforcement envelope — i.e. is Proxy acting on, or
 * speaking about, durable Paperclip work? True ⇒ an unlicensed claim gets the
 * reply REPLACED (fail-closed). False ⇒ observe-only.
 */
export function isDurableWorkTurn(signals: DurableWorkTurnSignals): boolean {
  return (
    signals.utteranceResolvesWorkId === true ||
    signals.utteranceResolvesWorkReferent === true ||
    signals.deterministicHandlerRan === true ||
    signals.referencesDurableWorkObject === true ||
    signals.recommendationAttached === true
  );
}
