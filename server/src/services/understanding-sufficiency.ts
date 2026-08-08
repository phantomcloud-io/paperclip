/**
 * Working Understanding — the sufficiency verdict.
 * Doctrine: proxy-mobile docs/PROXY_WORKING_UNDERSTANDING.md
 * Plan:     proxy-mobile docs/plans/2026-08-07-working-understanding-plan.md
 *
 * Pure and deterministic: store-backed signals in, one verdict out, no model
 * call, no I/O. This computes what the operating-principles prompt text
 * currently asserts statically ("at most one clarifying or forward ask…
 * fail closed when signals are thin") so it can carry receipts and route the
 * owned-work enqueue instead of being prompt pleading.
 *
 * Verdict doctrine, in precedence order (each branch is pinned by a boundary
 * test — change a constant and a test must die):
 *
 * 1. Post-accept and brainstorm-summary turns never steer (askBudget 0).
 * 2. Brainstorm turns explore; they never open scoping or targeted asks.
 * 3. scoping_conversation — cold-start company shape (no goals, no active
 *    work, no staffed agents beyond the facilitator seat) AND produce intent.
 *    Composes with Company Discovery (PROXY_COLD_START.md); interview energy,
 *    one useful question at a time.
 * 4. ask_targeted — produce intent whose home we cannot place: knowledge
 *    inadequate AND no real project focus. Budget is exactly one question,
 *    about the named gap.
 * 5. proceed — everything else, and always the overwhelming default.
 *
 * Two rules are load-bearing enough to restate:
 * - Discovery is OWNED, never bounced back. A pure investigation/status turn
 *   ("Where are we with X?") proceeds even on a knowledge miss — Architecture
 *   D routes the miss to an owned background investigation. ask_targeted
 *   fires on produce intent only; interrogating the founder on a recall
 *   question would contradict question-ownership doctrine.
 * - An empty (or withheld) person model NEVER triggers asking. Absence of
 *   insights is never filled by assumption and never becomes an interview
 *   about the founder themselves. The person signal is carried for receipts
 *   and observability; no verdict rule reads it.
 */
import { isInvestigationIntent } from "./conference-room-investigation-gate.js";
import {
  derivePersonContextSignal,
  type UnderstandingSufficiency,
  type UnderstandingVerdict,
  type WorkingUnderstandingBundle,
} from "./working-understanding-bundle.js";

/**
 * The facilitator seat itself always exists, so a company with one agent is
 * still cold. A second staffed agent is evidence of real structure.
 */
export const COLD_START_MAX_AGENTS = 1;

/**
 * Produce intent: the founder is asking Proxy to make something exist
 * (work, a team, structure) rather than to recall or discover. Deliberately
 * anchored on produce verbs so interrogative judgment turns ("Do we actually
 * need another engineer?") stay conversational (proceed), not targeted asks.
 */
const PRODUCE_INTENT_RES: readonly RegExp[] = [
  /\b(?:help (?:me|us)|i need help|we need help)\b[^.?!]{0,48}\b(?:build|building|create|creating|launch|launching|ship|shipping|set(?:ting)? up|stand(?:ing)? up|write|writing|hire|hiring|staff(?:ing)?)\b/i,
  /\bi (?:need|want) (?:to )?(?:build|create|launch|ship|set up|stand up|write|hire|staff)\b/i,
  /\bwe need (?:a|an|to build|to create|to hire|to staff|to launch)\b/i,
  /\bi think i need (?:a|an)\b/i,
  /\b(?:build|create|spin up|set up|stand up|launch) (?:me |us )?(?:a|an|the|new)\b/i,
  /\bhire (?:a|an|the|some|someone)\b/i,
  /\bstaff (?:a|an|the|up)\b/i,
];

/**
 * Deliberative and hedged phrasings want judgment, not production:
 * "Should we hire a designer?" opens a conversation; drawing a targeted
 * interrogation from it would be the recorder-app failure. Request-questions
 * ("Can you build me…") are not deliberative and stay produce.
 */
const DELIBERATIVE_RES: readonly RegExp[] = [
  /^\s*(?:should|shall|do|does|did|are|is|was|were|why|whether)\b/i,
  /\bshould\s+(?:we|i|you|they)\b/i,
  /\bshould probably\b/i,
  /\b(?:eventually|at some point|someday)\b/i,
];

/**
 * Mask negated clauses before matching, so an explicit decline ("let's not
 * create a new project for this") never reads as a produce request. The mask
 * eats to the end of the sentence — conservatively over-masking ("don't hire
 * yet — build the prototype" loses the build) fails toward proceed, which is
 * the safe direction.
 */
const NEGATION_CLAUSE_RE =
  /\b(?:let's not|let us not|don't|do not|not going to|won't|never|no need to|stop)\b[^.?!]*/gi;

export function isProduceIntent(utterance: string): boolean {
  const text = utterance.trim();
  if (!text || text.length > 600) return false;
  // Discovery wins ties: "figure out what we need and hire someone" is an
  // investigation the facilitator owns, not a produce request.
  if (isInvestigationIntent(text)) return false;
  if (DELIBERATIVE_RES.some((re) => re.test(text))) return false;
  const masked = text.replace(NEGATION_CLAUSE_RE, "");
  return PRODUCE_INTENT_RES.some((re) => re.test(masked));
}

export type UnderstandingSufficiencyInput = {
  utterance: string;
  conversationMode?: string;
  endingBrainstorm?: boolean;
  recommendationJustAccepted?: boolean;
};

export function assessUnderstandingSufficiency(
  bundle: WorkingUnderstandingBundle,
  input: UnderstandingSufficiencyInput,
): UnderstandingSufficiency {
  const investigation = isInvestigationIntent(input.utterance.trim());
  const produce = isProduceIntent(input.utterance);
  const snapshot = bundle.company.snapshot;
  const companyDepth = snapshot
    ? {
        goals: snapshot.initiatives.length,
        activeIssues:
          snapshot.taskCounts.open +
          snapshot.taskCounts.inProgress +
          snapshot.taskCounts.blocked +
          snapshot.taskCounts.inReview,
        agents: snapshot.agents.length,
        integrations: snapshot.integrations.length,
      }
    : null;
  const projectFocus = bundle.project.turnHome?.source ?? "none";

  const signals: UnderstandingSufficiency["signals"] = {
    knowledge: bundle.knowledge.adequacy,
    companyDepth,
    projectFocus,
    personContext: derivePersonContextSignal(bundle.person),
    intent: { investigation, produce },
    capability: { status: "not_evaluated" },
  };

  const verdictOf = (
    verdict: UnderstandingVerdict,
    askBudget: 0 | 1,
    reasons: string[],
  ): UnderstandingSufficiency => ({ verdict, askBudget, signals, reasons });

  // 1. Turns that must not steer at all.
  if (input.recommendationJustAccepted) {
    return verdictOf("proceed", 0, ["recommendation_just_accepted"]);
  }
  if (input.endingBrainstorm) {
    return verdictOf("proceed", 0, ["ending_brainstorm"]);
  }

  // 2. Brainstorm explores; scoping/targeted machinery stays out of it.
  if (input.conversationMode === "brainstorm") {
    return verdictOf("proceed", 1, ["brainstorm_mode"]);
  }

  // 3. Cold-start produce ask → real scoping conversation. Depth unknown
  //    (no structured snapshot) is never treated as cold: scoping requires
  //    positive evidence of an empty company, not absence of evidence.
  const coldCompany =
    companyDepth !== null &&
    companyDepth.goals === 0 &&
    companyDepth.activeIssues === 0 &&
    companyDepth.agents <= COLD_START_MAX_AGENTS;
  if (coldCompany && produce) {
    return verdictOf("scoping_conversation", 1, ["cold_start_produce_intent"]);
  }

  // 4. Produce ask we cannot place: no recorded knowledge for it and no real
  //    project focus. One targeted question about the named gap.
  if (
    produce &&
    !bundle.knowledge.adequacy.adequate &&
    (projectFocus === "personal_default" || projectFocus === "none")
  ) {
    const reasons = ["produce_intent", "knowledge_inadequate"];
    reasons.push(projectFocus === "none" ? "no_project_focus" : "personal_default_focus");
    return verdictOf("ask_targeted", 1, reasons);
  }

  // 5. Default: proceed. Discovery misses stay owned downstream
  //    (Architecture D), never bounced back to the founder.
  const reasons: string[] = [];
  if (investigation) reasons.push("discovery_owned_downstream");
  if (bundle.knowledge.adequacy.adequate) reasons.push("knowledge_adequate");
  if (projectFocus === "working_context" || projectFocus === "room_project") {
    reasons.push("known_project_focus");
  }
  if (reasons.length === 0) reasons.push("default_proceed");
  return verdictOf("proceed", 1, reasons);
}

/**
 * Render the verdict as the prompt's "Understanding posture" block — the
 * computed replacement for what the static operating-principles text asserts
 * generically ("at most one clarifying ask… fail closed when signals are
 * thin"). Inserted only on surfaces that computed a verdict; absent option
 * means absent section, so pre-verdict prompt bytes are untouched.
 */
export function renderUnderstandingPostureMarkdown(
  sufficiency: UnderstandingSufficiency,
): string {
  const lines = [
    "Understanding posture (computed for this turn — authoritative over the generic ask rules above):",
  ];
  if (sufficiency.verdict === "proceed") {
    if (sufficiency.askBudget === 0) {
      lines.push(
        "- Sufficient context. Do not ask any steering or clarifying question this turn.",
      );
    } else {
      lines.push(
        "- Sufficient context: answer or recommend directly from what you already have.",
        "- Do not ask a clarifying question. At most one short forward question, only if it moves the beat.",
      );
    }
  } else if (sufficiency.verdict === "ask_targeted") {
    // ask_targeted only ever fires with a focus gap (the verdict appends
    // no_project_focus or personal_default_focus unconditionally), so the
    // gap phrasing is fixed rather than branching on an unreachable case.
    lines.push(
      "- One important gap remains: where this work should live and what already exists for it. Nothing recorded answers it.",
      "- Ask exactly ONE targeted question about that gap, then stop — no checklists, no second question.",
    );
  } else {
    lines.push(
      "- The company context is essentially empty for this request.",
      "- Open a short scoping conversation — one useful question at a time, interview energy, never a questionnaire.",
      "- Do not create work, recommend a team, or promise a background investigation this turn.",
    );
  }
  return lines.join("\n");
}

/**
 * Deterministic delegation detection (Judgment/Execution lane, founder GO
 * 2026-08-08). Detects that the founder directed work at ANOTHER ACTOR —
 * a team, a functional role, or a named teammate — and nothing more: it
 * never resolves which staffed agent, project, or resource scope applies
 * (that stays Working Understanding / Judgment territory). Semantic and
 * project-agnostic by contract: no dependence on discovery verbs, software
 * vocabulary, or any specific team's name.
 *
 * Self-reference is never delegation: "can you look into it" addresses the
 * facilitator itself and stays owned-investigation territory.
 */
// Precision doctrine (2026-08-08 adversarial review, two passes): a false
// positive COMMANDS a task card, so every pattern requires REQUEST POSITION.
// The delegation verb must open a clause (start, sentence punctuation, a new
// line or bullet), follow a connective, or sit in a direct second-person
// request ("can you ask ...", "I want you to ask ..."). Bare occurrences
// elsewhere in a sentence ("Sarah suggested we ask the design team ...",
// "Did you ask the team ...", "Every time we ask the team ...") never fire.
// Everything before the verb stays OUTSIDE the actor capture.
const CLAUSE_START = String.raw`(?:^|[\r\n])\s*(?:[-*•]\s+)?`;
const IMPERATIVE_LEAD = String.raw`(?:${CLAUSE_START}|[.!?]\s+|\b(?:[Aa]lso|[Tt]hen|[Aa]nd|[Nn]ext|[Pp]lease)\s*,?\s+|\b(?:[Cc]an|[Cc]ould|[Ww]ill|[Ww]ould|[Ss]hould)\s+you\s+(?:please\s+)?|\b[Ii]\s+(?:want|need)\s+you\s+to\s+(?:please\s+)?)`;

// assign/delegate/hand are unambiguous delegation verbs, so first-person
// framings ("let's assign ...", "could we delegate ...") also count.
const ASSIGN_LEAD = String.raw`(?:${CLAUSE_START}|[.!?]\s+|\b(?:[Aa]lso|[Tt]hen|[Aa]nd|[Nn]ext|[Pp]lease)\s*,?\s+|\b(?:[Cc]an|[Cc]ould|[Ww]ill|[Ww]ould|[Ss]hould)\s+(?:you|we)\s+(?:please\s+)?|\b[Ii]\s+(?:want|need)\s+you\s+to\s+(?:please\s+)?|\b[Ll]et'?s\s+)`;

// Modal-question forms fire from clause-initial position ONLY: embedded and
// reported speech ("A client asked: can the team handle SSO?") never fires.
// "will" is deliberately absent: "Will the team fix this before launch?" is
// a prediction question, not a request.
const MODAL_LEAD = String.raw`(?:${CLAUSE_START}|[.!?]\s+)`;
const MODAL = String.raw`(?:[Cc]an|[Cc]ould|[Ww]ould|[Ss]hould)`;

// Words that end an actor noun phrase; keeps "operations by Friday" and
// "procurement before the audit" from being quoted as the founder's actor.
const ACTOR_STOP = String.raw`(?:by|before|after|since|today|tomorrow|tonight|now|first|then|next|please|asap|when|once|so|and|or|but|to|for|on|at|in|with|about|into|over|from|this|that|the)`;

// "someone", optionally scoped to a group: "someone from support". The
// lookaheads keep assignment targets ("someone on this") and infinitive
// continuations ("someone from support to triage") out of the actor capture.
const SOMEONE_ACTOR = String.raw`someone(?:\s+(?:from|on|in)\s+(?!(?:this|that|it)\b)[\w-]+(?:\s+(?!to\b)[\w-]+)?)?`;

// The trailing (?!['’]) keeps possessives out: "get the team's take on
// pricing" talks ABOUT the team, it does not task the team.
const TEAM_ACTOR = String.raw`the\s+(?:[\w-]+\s+){0,2}team`;
const NAME_ACTOR = String.raw`[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?`;
// "to <base verb>", never "to the board" ("tell the truth to the board").
const TO_VERB = String.raw`to\s+(?!(?:the|a|an|me|us|them|him|her|it)\b)[a-z]`;

// Base verbs that merely END like participles.
const ING_BASE_ALLOWLIST = /^(?:bring|ping|ring|sing|swing|spring|string|cling|fling|sting|wing)$/i;
const ED_BASE_ALLOWLIST = /^(?:embed|shed|wed|shred|sled|speed|exceed|proceed|succeed|feed|need)$/i;

export function isParticipleLike(word: string | undefined): boolean {
  if (!word) return false;
  if (ING_BASE_ALLOWLIST.test(word) || ED_BASE_ALLOWLIST.test(word)) return false;
  return /(?:ing|[^e]ed)$/i.test(word);
}

/**
 * Ditransitive/state readings of "have/get the team <X>": the team is the
 * BENEFICIARY, not the delegate ("Get the team some help", "Please get the
 * team new laptops", "Have the team ready for the demo", "have the team in
 * mind"). "on" stays allowed: "get the team on this" engages the team.
 * Known residual: a bare-noun gift ("Get the team pizza") still fires; it is
 * at least a real actionable request, and judgment shapes the card.
 */
const BENEFICIARY_VERB_RE =
  /^(?:some|any|more|new|extra|another|a|an|their|our|his|her|its|my|your|fresh|free|ready|in|at|together|back|all|well)$/i;

/** "Can you tell the team morale is low" perceives; it does not delegate. */
const COPULA_RE = /^(?:is|are|was|were|has|had|seems|looks|feels|sounds)$/i;

type DelegationGroups = { verb?: string; verb2?: string };

type DelegationPattern = {
  re: RegExp;
  /** Return true to REJECT the match based on the captured continuation. */
  reject?: (groups: DelegationGroups) => boolean;
};

const rejectParticipleContinuation = (g: DelegationGroups): boolean =>
  isParticipleLike(g.verb) || isParticipleLike(g.verb2);

const DELEGATION_ACTOR_PATTERNS: readonly DelegationPattern[] = [
  // "Have/get the <words> team <do something> ..."
  {
    re: new RegExp(
      IMPERATIVE_LEAD +
        String.raw`(?:[Hh]ave|[Gg]et)\s+(?<actor>${TEAM_ACTOR})\b(?!['’])(?:\s+(?<verb>[\w-]+))?(?:\s+(?<verb2>[\w-]+))?`,
    ),
    reject: (g) =>
      rejectParticipleContinuation(g) ||
      BENEFICIARY_VERB_RE.test(g.verb ?? "") ||
      COPULA_RE.test(g.verb ?? ""),
  },
  // "ask/tell/let the <words> team ...". The lexicon after the actor rejects
  // relays and back-off statements ("let the team KNOW ...", "let the team
  // breathe/rest"); the copula guard rejects perception ("can you tell the
  // team morale IS low").
  {
    re: new RegExp(
      IMPERATIVE_LEAD +
        String.raw`(?:[Aa]sk|[Tt]ell|[Ll]et)\s+(?<actor>${TEAM_ACTOR})\b(?!['’])(?!\s+(?:know|breathe|rest|relax|recover|celebrate|unwind|catch)\b)(?:\s+(?<verb>[\w-]+))?(?:\s+(?<verb2>[\w-]+))?`,
    ),
    reject: (g) => COPULA_RE.test(g.verb ?? "") || COPULA_RE.test(g.verb2 ?? ""),
  },
  // "ask/tell/find someone (from|on|in <group>) ..."
  {
    re: new RegExp(IMPERATIVE_LEAD + String.raw`(?:[Aa]sk|[Tt]ell|[Ff]ind)\s+(?<actor>${SOMEONE_ACTOR})\b`),
  },
  // "Have/get someone <on this / from support> ..."
  {
    re: new RegExp(
      IMPERATIVE_LEAD +
        String.raw`(?:[Hh]ave|[Gg]et)\s+(?<actor>${SOMEONE_ACTOR})\b(?:\s+(?<verb>[\w-]+))?(?:\s+(?<verb2>[\w-]+))?`,
    ),
    reject: rejectParticipleContinuation,
  },
  // "assign/delegate/hand (this|it|that|the vendor review) (off) to <actor>"
  {
    re: new RegExp(
      ASSIGN_LEAD +
        String.raw`(?:[Aa]ssign|[Dd]elegate|[Hh]and)\s+(?:this|it|that|the\s+[\w-]+(?:\s+[\w-]+){0,2})?\s*(?:off\s+)?to\s+(?<actor>(?:the\s+)?[\w-]+(?:\s+(?!${ACTOR_STOP}\b)[\w-]+){0,2})`,
    ),
  },
  // "ask/tell the <role phrase> to <verb>" (role form, no fixed noun list).
  // "have"/"get" are excluded on purpose: "I have the deck to review" and
  // "get the tests to pass" are possession/causation about things.
  {
    re: new RegExp(
      IMPERATIVE_LEAD +
        String.raw`(?:[Aa]sk|[Tt]ell)\s+(?<actor>the\s+[\w-]+(?:\s+(?!to\b)[\w-]+){0,2})\s+${TO_VERB}`,
    ),
  },
  // "have/ask/tell/get <Proper Name> to <verb>"
  {
    re: new RegExp(
      IMPERATIVE_LEAD + String.raw`(?:[Hh]ave|[Aa]sk|[Tt]ell|[Gg]et)\s+(?<actor>${NAME_ACTOR})\s+${TO_VERB}`,
    ),
  },
  // "Have <Proper Name> <bare verb> ..." (verb-only participle guard: "Have
  // Sarah bring the numbers" delegates, "you have Sarah helping out" reports)
  {
    re: new RegExp(
      IMPERATIVE_LEAD +
        String.raw`(?:[Hh]ave|[Aa]sk|[Tt]ell)\s+(?<actor>${NAME_ACTOR})\s+(?!to\b)(?<verb>[a-z][\w-]*)`,
    ),
    reject: (g) => isParticipleLike(g.verb),
  },
  // "Can/could/... the <words> team <curated agentive verb> ...". Clause
  // initial only; the verb list keeps "Will the team be at the offsite?" and
  // "Will the team dinner be expensed?" out.
  {
    re: new RegExp(
      MODAL_LEAD +
        MODAL +
        String.raw`\s+(?<actor>(?:the\s+)?(?:[\w-]+\s+){0,2}team)\s+(?:please\s+)?(?:investigate|handle|fix|build|review|own|triage|check|debug|update|draft|plan|prepare|look\s+into|dig\s+into|take\s+a\s+look)\b`,
    ),
  },
  // "Can/could/... <actor> <strongly agentive verb>". Narrow on purpose:
  // "would the fix work", "will the deploy fix it", and "could the migration
  // take over a week" are questions about things, and generic verbs (or bare
  // "take over"/"take care") pull them in.
  {
    re: new RegExp(
      MODAL_LEAD +
        MODAL +
        String.raw`\s+(?<actor>(?:the\s+)?[\w-]+(?:\s+(?!${ACTOR_STOP}\b)[\w-]+)?)\s+(?:please\s+)?(?:investigate|handle|triage|look\s+into|dig\s+into|own\s+(?:this|it|that)|take\s+a\s+look)\b`,
    ),
  },
];

/** Actors that are the facilitator or the speaker, never a delegate. */
const NON_DELEGATE_ACTOR_RE =
  /^(?:the\s+)?(?:you|yourself|me|myself|us|we|i|it|this|that|proxy)\b/i;

/** "can't find someone", "don't ask the team" negate the delegation verb. */
const TRAILING_NEGATION_RE =
  /\b(?:can't|cannot|couldn't|don't|didn't|won't|wouldn't|shouldn't|mustn't|never|not)\s*$/i;

export type DelegationIntent = { actorPhrase: string };

/** Only THAT delegation occurred, plus the founder's own words for the actor. */
export function detectDelegationIntent(utterance: string): DelegationIntent | null {
  const text = utterance.trim();
  if (!text || text.length > 600) return null;
  for (const { re, reject } of DELEGATION_ACTOR_PATTERNS) {
    const match = re.exec(text);
    const actor = match?.groups?.actor?.trim();
    if (!match || !actor) continue;
    if (NON_DELEGATE_ACTOR_RE.test(actor)) continue;
    if (TRAILING_NEGATION_RE.test(text.slice(0, match.index))) continue;
    if (reject?.({ verb: match.groups?.verb, verb2: match.groups?.verb2 })) continue;
    return { actorPhrase: actor };
  }
  return null;
}
