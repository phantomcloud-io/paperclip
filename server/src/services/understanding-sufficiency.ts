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
// "have/get" also read as possession ("do we have the team for this", "I have
// Metro running"), so those verbs only count when they open the clause or
// follow a request word. Everything before the verb in these alternatives is
// deliberately OUTSIDE the actor capture.
const CLAUSE_LEAD = String.raw`(?:^|[.!?]\s+|[,;:]\s*|\b(?:[Yy]ou|[Pp]lease|[Aa]lso|[Tt]hen|[Aa]nd|[Ll]et'?s)\s+)`;

type DelegationPattern = {
  re: RegExp;
  /**
   * Bare-infinitive forms only: reject when the word after the actor is a
   * participle. "Have Michael investigate the outage" delegates; "you have
   * Metro running" reports state. Base-form verbs that end in "eed"
   * ("proceed") stay accepted.
   */
  participleGuard?: boolean;
};

// "someone", optionally scoped to a group: "someone from support". The
// lookaheads keep assignment targets ("someone on this") and infinitive
// continuations ("someone from support to triage") out of the actor capture.
const SOMEONE_ACTOR = String.raw`someone(?:\s+(?:from|on|in)\s+(?!(?:this|that|it)\b)[\w-]+(?:\s+(?!to\b)[\w-]+)?)?`;

const DELEGATION_ACTOR_PATTERNS: readonly DelegationPattern[] = [
  // "Have/get the <up to two words> team ..." (possession-guarded)
  {
    re: new RegExp(
      CLAUSE_LEAD + String.raw`(?:[Hh]ave|[Gg]et)\s+(?<actor>the\s+(?:[\w-]+\s+){0,2}team)\b`,
    ),
  },
  // "ask/tell/let the <up to two words> team ..." (no possession reading)
  { re: /\b(?:ask|tell|let)\s+(?<actor>the\s+(?:[\w-]+\s+){0,2}team)\b/i },
  // "ask/tell/find someone (from|on|in <group>) ..."
  { re: new RegExp(String.raw`\b(?:[Aa]sk|[Tt]ell|[Ff]ind)\s+(?<actor>${SOMEONE_ACTOR})\b`) },
  // "Have/get someone ..." (possession-guarded: "do we have someone for
  // design" is a staffing question, not a delegation)
  {
    re: new RegExp(CLAUSE_LEAD + String.raw`(?:[Hh]ave|[Gg]et)\s+(?<actor>${SOMEONE_ACTOR})\b`),
  },
  // "assign/delegate/hand (this|it|that|the vendor review) (off) to <actor>"
  {
    re: /\b(?:assign|delegate|hand)\s+(?:this|it|that|the\s+[\w-]+(?:\s+[\w-]+){0,2})?\s*(?:off\s+)?to\s+(?<actor>(?:the\s+)?[\w-]+(?:\s+[\w-]+){0,2})/i,
  },
  // "ask/tell the <role phrase> to <verb>" (role form, no fixed noun list).
  // "have"/"get" are excluded on purpose: "I have the deck to review" and
  // "get the tests to pass" are possession/causation about things.
  { re: /\b(?:ask|tell)\s+(?<actor>the\s+[\w-]+(?:\s+[\w-]+){0,2})\s+to\s+\w/i },
  // "have/ask/tell/get <Proper Name> to <verb>"
  { re: /\b(?:[Hh]ave|[Aa]sk|[Tt]ell|[Gg]et)\s+(?<actor>[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+to\s+\w/ },
  // "Have <Proper Name> <bare verb> ..." (possession- and participle-guarded)
  {
    re: new RegExp(
      CLAUSE_LEAD +
        String.raw`(?:[Hh]ave|[Aa]sk|[Tt]ell)\s+(?<actor>[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?!to\b)(?<verb>[a-z][\w-]*)`,
    ),
    participleGuard: true,
  },
  // "can/could/will/would/should the <words> team <do anything>"
  { re: /\b(?:can|could|will|would|should)\s+(?<actor>(?:the\s+)?(?:[\w-]+\s+){0,2}team)\s+\w/i },
  // "can/could/... <actor> <strongly agentive verb>". The verb list is narrow
  // on purpose: "would the fix work" and "will the deploy fix it" are
  // questions about things, and generic verbs pull them in.
  {
    re: /\b(?:can|could|will|would|should)\s+(?<actor>(?:the\s+)?[\w-]+(?:\s+[\w-]+)?)\s+(?:please\s+)?(?:investigate|handle|triage|look\s+into|dig\s+into|own\s+(?:this|it|that)|take\s+(?:a\s+look|this|it|that|over|care))\b/i,
  },
];

/** Actors that are the facilitator or the speaker, never a delegate. */
const NON_DELEGATE_ACTOR_RE =
  /^(?:the\s+)?(?:you|yourself|me|myself|us|we|i|it|this|that|proxy)\b/i;

/** "can't find someone", "don't ask the team" negate the delegation verb. */
const TRAILING_NEGATION_RE = /\b(?:can't|cannot|couldn't|don't|didn't|won't|wouldn't|never|not)\s*$/i;

const PARTICIPLE_RE = /(?:ing|[^e]ed)$/i;

export type DelegationIntent = { actorPhrase: string };

/** Only THAT delegation occurred, plus the founder's own words for the actor. */
export function detectDelegationIntent(utterance: string): DelegationIntent | null {
  const text = utterance.trim();
  if (!text || text.length > 600) return null;
  for (const { re, participleGuard } of DELEGATION_ACTOR_PATTERNS) {
    const match = re.exec(text);
    const actor = match?.groups?.actor?.trim();
    if (!match || !actor) continue;
    if (NON_DELEGATE_ACTOR_RE.test(actor)) continue;
    if (TRAILING_NEGATION_RE.test(text.slice(0, match.index))) continue;
    if (participleGuard && PARTICIPLE_RE.test(match.groups?.verb ?? "")) continue;
    return { actorPhrase: actor };
  }
  return null;
}
