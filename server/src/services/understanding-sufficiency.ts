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
    const missingHome =
      sufficiency.reasons.includes("no_project_focus") ||
      sufficiency.reasons.includes("personal_default_focus");
    const gap = missingHome
      ? "where this work should live and what already exists for it"
      : "the one thing blocking a concrete recommendation";
    lines.push(
      `- One important gap remains: ${gap}. Nothing recorded answers it.`,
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
