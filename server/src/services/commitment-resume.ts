/**
 * Commitment resumption — P2a (founder GO 2026-08-09, continue-loop trace).
 *
 * "Continue that work" must RESUME the existing commitment, never create or
 * recommend a duplicate, and never promise in prose. The greeting that
 * solicited continuation carries `referencedWork` metadata (the durable
 * issue it named); a founder affirmative resolves against THAT,
 * deterministically, and this service advances the real work with receipts
 * for every action.
 *
 * Reconciliation doctrine (founder): determine what is genuinely blocking
 * the work, then either proceed under existing authority (resuming work the
 * founder already accepted is reversible and crosses no new boundary) or
 * surface ONE concrete question about the actual blocker. Never re-ask the
 * founder to continue a loop the durable state cannot honor.
 */
import { and, desc, eq, inArray, like } from "drizzle-orm";
import {
  agents,
  companies,
  issueComments,
  issues,
  issueThreadInteractions,
  type Db,
} from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { commitmentRecordService, observeCommitment } from "./commitment-records.js";
import { deriveWorkSubject } from "./work-subject.js";
import {
  isAffirmativeUserReply,
  type RoomMessageForSummaryDetection,
} from "./conference-room-facilitator-stream.js";

export type ContinuationTarget = {
  issueId: string;
  identifier: string | null;
  title: string;
  greetingMessageId: string | null;
  /** The reference was persisted by a clarify/reopen prompt that the founder
   * then affirmed ("Did you mean VAN-241?" -> "Yes"). The original intent was a
   * rerun command, so resuming MAY reopen terminal work under that confirmation
   * (founder regression 2026-08-10). Absent/false for ordinary continuations. */
  reopenConfirmed?: boolean;
};

/**
 * "Yes, please continue with that work" and kin. Broader than the strict
 * affirmative matcher because continuation names the intent explicitly; the
 * deterministic part is the TARGET, which must come from the greeting's
 * referencedWork metadata, never from parsing the founder's words.
 */
const CONTINUATION_REPLY_RE =
  /^(?:yes|yeah|yep|sure|ok(?:ay)?)?[,.!\s]*(?:please\s+)?(?:continue|keep going|keep at it|resume|carry on|proceed)\b/i;

/**
 * Everything AFTER the verb must stay target-neutral: questions, deferrals,
 * refusals, and alternate targets are not continuations. "continue? I'm not
 * sure" and "keep going with the OTHER thing" must never re-dispatch the
 * greeting's work (review B1, run-proven false resumptions).
 */
const CONTINUATION_REMAINDER_REJECT_RE =
  /\?|\b(?:not|instead|other|another|else|different|tomorrow|later|tonight|but|though|although|hold|pause|stop|wait|caution|don'?t|cannot|can'?t)\b/i;

export function isContinuationReply(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (isAffirmativeUserReply(trimmed)) return true;
  const match = CONTINUATION_REPLY_RE.exec(trimmed);
  if (!match) return false;
  const remainder = trimmed.slice(match.index + match[0].length);
  return !CONTINUATION_REMAINDER_REJECT_RE.test(remainder);
}

/**
 * Affirmation after a clarify/reopen prompt (`clarifyResumeReopen`).
 *
 * Production 2026-08-12: after "Did you want me to rerun VAN-241?", the founder
 * said "Yes, that's correct" and "Yes, the thing about the organization
 * refresh". Bare `isAffirmativeUserReply` rejected both → continuation never
 * settled → model theater → `INVESTIGATION_ENQUEUE_GAP_STRING`. Those shapes
 * MUST bind the clarify when (and only when) the prior turn carried the
 * reopen marker.
 */
const CLARIFY_CONFIRM_IDIOM_RE =
  /^(yes|yeah|yep|yup|sure|ok|okay)\b[\s,.\u2014-]*(?:that'?s\s+(?:correct|right|it|the\s+one)|correct|right)\b/i;
const CLARIFY_NATURAL_CONFIRM_RE =
  /^(yes|yeah|yep|yup)\b[\s,.\u2014-]+(?:the\s+)?(?:thing|one|issue|task|work)\b.{0,80}$/i;
/** "Yeah, rerun that." / "Yes — resume it" after a clarify/reopen prompt. */
const CLARIFY_RERUN_CONFIRM_RE =
  /^(yes|yeah|yep|yup|sure|ok|okay)\b[\s,.\u2014-]*(?:please\s+)?(?:re-?run|resume|retry|continue)\b(?:\s+(?:that|it|this|the\s+(?:one|task|issue|work)))?\b/i;

export function isClarifyAffirmationReply(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (isContinuationReply(trimmed)) return true;
  if (CONTINUATION_REMAINDER_REJECT_RE.test(trimmed)) return false;
  if (CLARIFY_CONFIRM_IDIOM_RE.test(trimmed)) return true;
  if (CLARIFY_RERUN_CONFIRM_RE.test(trimmed) && !/\?/.test(trimmed)) return true;
  if (CLARIFY_NATURAL_CONFIRM_RE.test(trimmed) && !/\?/.test(trimmed)) return true;
  return false;
}

export function readReferencedWork(
  metadata: Record<string, unknown> | null | undefined,
): { issueId: string; identifier: string | null; title: string } | null {
  const raw = metadata?.referencedWork;
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.issueId !== "string" || typeof row.title !== "string") return null;
  return {
    issueId: row.issueId,
    identifier: typeof row.identifier === "string" ? row.identifier : null,
    title: row.title,
  };
}

/**
 * Same immediacy contract as the sibling affirmation detectors: the
 * affirmative resolves against the MOST RECENT Proxy turn, and only when
 * that turn carried a durable work reference.
 */
export function detectContinuationSettlement(input: {
  history: ReadonlyArray<RoomMessageForSummaryDetection>;
  userMessageBody: string;
  ceoAgentId: string;
}): ContinuationTarget | null {
  const strictContinuation = isContinuationReply(input.userMessageBody);
  // Broader yes+confirm is only eligible once we see clarifyResumeReopen on a
  // candidate Proxy turn (checked in the walk below).
  const maybeClarifyAffirmation =
    !strictContinuation && isClarifyAffirmationReply(input.userMessageBody);
  if (!strictContinuation && !maybeClarifyAffirmation) return null;

  let lastUserIndex = -1;
  for (let index = input.history.length - 1; index >= 0; index -= 1) {
    if (input.history[index]?.authorType === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex <= 0) return null;

  // At most one hop past a metadata-less question (model re-ask after clarify).
  let skippedQuestionWithoutReference = false;
  for (let index = lastUserIndex - 1; index >= 0; index -= 1) {
    const message = input.history[index]!;
    if (message.authorType !== "agent" || message.authorAgentId !== input.ceoAgentId) {
      continue;
    }
    const referenced = readReferencedWork(message.metadata);
    if (!referenced) {
      // Production 2026-08-12: after clarify, Proxy re-asked in model prose
      // without referencedWork ("Would you like me to initiate the rerun…?").
      // A bare "Yes" / "Yeah, rerun that" must still bind the prior clarify.
      // Ordinary intervening questions ("Anything else on your mind?") must
      // still break immediacy — only rerun/initiate-shaped re-asks skip.
      const body = message.body ?? "";
      const looksLikeRerunReask =
        /\?/.test(body) &&
        /\b(?:re-?run|resume|retry|initiate|pick\s+it\s+back\s+up)\b/i.test(body);
      if (
        looksLikeRerunReask &&
        !skippedQuestionWithoutReference &&
        (strictContinuation || maybeClarifyAffirmation)
      ) {
        skippedQuestionWithoutReference = true;
        continue;
      }
      return null;
    }
    // A clarify/reopen prompt marks its reference so the affirmative may reopen
    // terminal work it named (founder regression 2026-08-10). Only set the flag
    // when present, so ordinary continuations keep their exact prior shape.
    const reopenConfirmed = message.metadata?.clarifyResumeReopen === true;
    if (maybeClarifyAffirmation && !reopenConfirmed && !strictContinuation) {
      // Natural "Yes, the thing about…" must not resume ordinary greetings —
      // only turns that asked for reopen confirmation.
      return null;
    }
    return {
      ...referenced,
      greetingMessageId: message.id ?? null,
      ...(reopenConfirmed ? { reopenConfirmed: true as const } : {}),
    };
  }
  return null;
}

/**
 * Explicit existing-work command (founder acceptance failure 2026-08-10):
 * "Can you rerun the TAS van 241?" must resolve VAN-241 BY ID and resume the
 * existing commitment — never a card, never a duplicate, never the generic
 * conversational machinery. The founder supplied the durable identifier
 * themselves, which is stronger than contextual continuation: the words
 * select intent AND the target, because the target is a durable ID resolved
 * against the store, not model improvisation.
 *
 * STT reality, pinned from the live transcript: identifiers arrive as
 * "van 241" (lowercase, space for hyphen), so candidates normalize
 * `[A-Za-z]{2,12}[ -]\d+` to `PREFIX-N` before lookup.
 */
const EXPLICIT_WORK_VERB_RE =
  /\b(?:re-?run|re-?start|resume|retry|run|continue|kick\s+(?:it\s+|that\s+)?off)\b/i;
const EXPLICIT_NEGATION_RE =
  /\b(?:don'?t|do\s+not|never|stop|cancel|hold(?:\s+off)?|pause)\b/i;
const WORK_ID_CANDIDATE_RE = /\b([A-Za-z]{2,12})[ -](\d{1,6})\b/g;
// A digit-run concatenates into an identifier ONLY when it ends the clause:
// end-of-string, clause punctuation, or trailing politeness. A unit/word after
// the run marks the trailing digits as a quantity, not part of the ID.
const DIGIT_RUN_CLAUSE_FINAL_RE =
  /^\s*(?:[.!?;,)"']|$)|^\s+(?:please|thanks|thank you|for me)\b/i;

export type ExplicitWorkResolution =
  | { kind: "target"; target: ContinuationTarget }
  | { kind: "not_found"; identifier: string }
  // A single STT-mangled ID resolved to MORE THAN ONE real task (e.g. "van 2
  // for 1" -> VAN-2 AND VAN-241, both real): fail closed, ask ONE clarification,
  // mutate nothing. `suggested` is the homophone-expanded reading to confirm.
  | { kind: "clarify"; suggested: ContinuationTarget; alternatives: string[] };

/** Spoken-digit homophones STT emits for dictated IDs ("VAN two-four-one" ->
 * "van 2 for 1"). Expanded ONLY inside a configured task-ID run right after the
 * prefix, and every candidate is existence-gated, so common words ("for"/"to"/
 * "one") can only ever resolve to a REAL task. */
const SPOKEN_DIGIT: Record<string, string> = {
  zero: "0", oh: "0", owe: "0",
  one: "1", won: "1",
  two: "2", to: "2", too: "2",
  three: "3", tree: "3",
  four: "4", for: "4", fore: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8", ate: "8",
  nine: "9", niner: "9",
};

/**
 * Expand a run of digit-or-spoken-digit tokens immediately after the prefix
 * into one identifier's digits ("van 2 for 1" -> "241"). Context-bounded (only
 * right after the prefix), clause-final gated (a trailing unit/word means the
 * digits are a quantity — "van 2 for 3 hours" is NOT VAN-243), and returns null
 * for a pure-digit run (the literal #284 path already handles those, so this
 * only ever ADDS a homophone reading).
 */
function expandSpokenDigitRun(rest: string, baseDigits: string): string | null {
  let digits = baseDigits;
  let cursor = 0;
  let sawWord = false;
  let tokens = 0;
  const tokenRe = /^[ -]([A-Za-z]+|\d{1,6})/;
  for (;;) {
    const m = tokenRe.exec(rest.slice(cursor));
    if (!m) break;
    const tok = m[1]!;
    let value: string;
    if (/^\d+$/.test(tok)) {
      value = tok;
    } else {
      const mapped = SPOKEN_DIGIT[tok.toLowerCase()];
      if (mapped === undefined) break; // a non-digit word ends the run
      value = mapped;
      sawWord = true;
    }
    if (digits.length + value.length > 6) break;
    digits += value;
    cursor += m[0].length;
    tokens += 1;
  }
  if (!sawWord) return null; // pure-digit run: literal path owns it
  // Require >=2 trailing tokens (review of #287): a single trailing adverb
  // ("van 2 too") is not a dictated ID — expanding it would over-clarify.
  if (tokens < 2) return null;
  if (!DIGIT_RUN_CLAUSE_FINAL_RE.test(rest.slice(cursor))) return null;
  return digits;
}

export async function resolveExplicitWorkCommand(
  db: Db,
  input: { companyId: string; body: string },
): Promise<ExplicitWorkResolution | null> {
  const trimmed = input.body.trim();
  if (!trimmed || trimmed.length > 200) return null;
  const verb = EXPLICIT_WORK_VERB_RE.exec(trimmed);
  if (!verb) return null;
  // Negation anywhere before the verb kills the command ("don't rerun ...").
  if (EXPLICIT_NEGATION_RE.test(trimmed.slice(0, verb.index))) return null;
  return scanWorkIdCandidates(db, { companyId: input.companyId, trimmed });
}

/**
 * READ-ONLY work-ID reference resolution for the receipts-or-silence gate
 * (2026-08-11 production failure): the founder's utterance arrived as a
 * TRUNCATED FRAGMENT ("on van 241.") — a durable ID with the command verb
 * lost to voice capture. No command resolves (no verb ⇒ never a dispatch),
 * but the gate needs to know WHICH task the fragment named so its ONE
 * clarification can bind the founder's "yes" to the right work. Same
 * candidate machinery as resolveExplicitWorkCommand, minus the verb gate;
 * negation ANYWHERE kills the reference (a "don't touch van 241" fragment
 * must never seed a rerun clarify). Resolves and reads; mutates nothing.
 */
/** Broader than EXPLICIT_NEGATION_RE (which is shared with the command path
 * and must not change behavior there): a FRAGMENT carrying any negative or
 * dismissive token must never seed a rerun clarify — "not van 241" names a
 * target the founder is steering AWAY from. */
const REFERENCE_NEGATION_RE = /\b(?:not|no|nope|never|leave|forget|ignore|skip|without)\b/i;

export async function resolveWorkIdReference(
  db: Db,
  input: { companyId: string; body: string },
): Promise<ExplicitWorkResolution | null> {
  const trimmed = input.body.trim();
  if (!trimmed || trimmed.length > 200) return null;
  if (EXPLICIT_NEGATION_RE.test(trimmed) || REFERENCE_NEGATION_RE.test(trimmed)) return null;
  return scanWorkIdCandidates(db, { companyId: input.companyId, trimmed });
}

/** The shared candidate scan behind both resolvers: literal + homophone
 * readings, existence-gated against the store, clarify on ambiguity. */
async function scanWorkIdCandidates(
  db: Db,
  input: { companyId: string; trimmed: string },
): Promise<ExplicitWorkResolution | null> {
  const { trimmed } = input;
  const company = await db
    .select({ issuePrefix: companies.issuePrefix })
    .from(companies)
    .where(eq(companies.id, input.companyId))
    .then((r) => r[0] ?? null);
  const configured = company?.issuePrefix?.trim().toUpperCase() ?? null;
  // Each prefix-match yields a LITERAL reading (#284: base + clause-final
  // literal digit-run) and, for the configured prefix, an optional HOMOPHONE-
  // EXPANDED reading ("van 2 for 1" -> VAN-241). Both are additive and
  // existence-gated. When a SINGLE match resolves to more than one REAL task we
  // fail closed and clarify rather than confidently resolving the wrong one
  // (founder regression 2026-08-10: "van 2 for 1" -> VAN-2 not VAN-241).
  type Cand = { id: string; expanded: boolean };
  const perMatch: Cand[][] = [];
  const allIds = new Set<string>();
  for (const match of trimmed.matchAll(WORK_ID_CANDIDATE_RE)) {
    const rawPrefix = match[1]!;
    const spaceSeparated = trimmed[match.index! + rawPrefix.length] === " ";
    const prefix = rawPrefix.toUpperCase();
    // STT space-normalization ("van 241" -> VAN-241) is trusted ONLY for the
    // configured prefix; every other prefix needs the strict form (#273 B2/B3).
    if (spaceSeparated && rawPrefix !== prefix && prefix !== configured) continue;
    const baseDigits = match[2]!;
    const afterBase = match.index! + rawPrefix.length + 1 + baseDigits.length;
    const rest = trimmed.slice(afterBase);
    const cands: Cand[] = [];
    // LITERAL (#284): concatenate a clause-final run of literal digit groups.
    let literalDigits = baseDigits;
    if (prefix === configured) {
      const run = /^(?:[ -]\d{1,6})+/.exec(rest);
      if (run) {
        const afterRun = rest.slice(run[0].length);
        const runDigits = run[0].replace(/[ -]/g, "");
        if (DIGIT_RUN_CLAUSE_FINAL_RE.test(afterRun) && literalDigits.length + runDigits.length <= 6) {
          literalDigits += runDigits;
        }
      }
    }
    const literalId = `${prefix}-${literalDigits}`;
    cands.push({ id: literalId, expanded: false });
    allIds.add(literalId);
    // HOMOPHONE-EXPANDED (configured prefix only, additive): "van 2 for 1" ->
    // VAN-241. Only added when it differs from the literal reading.
    if (prefix === configured) {
      const expandedDigits = expandSpokenDigitRun(rest, baseDigits);
      if (expandedDigits && expandedDigits !== literalDigits) {
        const expandedId = `${prefix}-${expandedDigits}`;
        cands.push({ id: expandedId, expanded: true });
        allIds.add(expandedId);
      }
    }
    perMatch.push(cands);
  }
  if (perMatch.length === 0) return null;
  const rows = await db
    .select({ id: issues.id, identifier: issues.identifier, title: issues.title })
    .from(issues)
    .where(and(eq(issues.companyId, input.companyId), inArray(issues.identifier, [...allIds])));
  const rowById = new Map(rows.map((r) => [r.identifier, r] as const));
  const toTarget = (id: string): ContinuationTarget => {
    const row = rowById.get(id)!;
    return {
      issueId: row.id,
      identifier: row.identifier,
      title: row.title ?? "",
      greetingMessageId: null,
    };
  };
  // Utterance order: the FIRST match with a real reading wins.
  for (const cands of perMatch) {
    const literal = cands.find((c) => !c.expanded)!;
    const expanded = cands.find((c) => c.expanded);
    const literalReal = rowById.has(literal.id);
    const expandedReal = Boolean(expanded && rowById.has(expanded.id));
    if (!literalReal && !expandedReal) continue;
    // A homophone-EXPANDED reading may NEVER be dispatched confidently (review
    // of #287: "van 7 too" must not silently re-run VAN-72). Whenever the
    // expanded reading is real it becomes a clarify `suggested` — asked, never
    // resolved — regardless of whether the literal is also real.
    if (expandedReal && expanded) {
      const alternatives = [literal.id, expanded.id].filter((id) => rowById.has(id));
      return { kind: "clarify", suggested: toTarget(expanded.id), alternatives };
    }
    // Only the literal reading is real: confident target (all-digit #284 runs
    // included — they never use a homophone substitution).
    return { kind: "target", target: toTarget(literal.id) };
  }
  // Unknown ID: claim the turn ONLY when the prefix is plausibly this company's
  // (configured prefix, or a prefix its existing identifiers use). Foreign
  // tokens ("route 66") fall through to the model.
  for (const cands of perMatch) {
    for (const cand of cands) {
      const candidatePrefix = cand.id.slice(0, cand.id.indexOf("-"));
      if (configured && candidatePrefix === configured) {
        return { kind: "not_found", identifier: cand.id };
      }
      const sibling = await db
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(eq(issues.companyId, input.companyId), like(issues.identifier, `${candidatePrefix}-%`)),
        )
        .limit(1)
        .then((r) => r[0] ?? null);
      if (sibling) return { kind: "not_found", identifier: cand.id };
    }
  }
  return null;
}

/** Name-bearing tokens of an actor phrase: generic collectives and filler
 * name nobody, so "the engineering team" never contradicts an executor. */
const GENERIC_ACTOR_TOKENS = new Set([
  "the", "a", "an", "team", "teams", "engineering", "someone", "somebody",
  "anyone", "please", "have", "get", "ask", "worker", "workers", "agent",
  "agents", "them", "they",
]);

function specificNameTokens(phrase: string | null | undefined): string[] {
  if (!phrase) return [];
  return phrase
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((token) => token.length >= 3 && !GENERIC_ACTOR_TOKENS.has(token));
}

export type ResumeOutcome =
  | {
      kind: "resumed";
      issueId: string;
      identifier: string | null;
      executorAgentId: string;
      executorName: string;
      prose: string;
      wake: { issueId: string; assigneeAgentId: string; status: string };
    }
  | { kind: "already_running"; issueId: string; executorName: string; prose: string }
  | { kind: "decision_needed"; issueId: string; missing: string; prose: string }
  | { kind: "error"; prose: string };

function resumedProse(
  title: string,
  identifier: string | null,
  executorName: string,
  opts?: { explicit?: boolean; hadBlockedOutcome?: boolean },
): string {
  // Subject, not recitation (founder contract, P2b slice 2): the title is a
  // label; speech names the topic and keeps the identifier as the handle.
  const subject = deriveWorkSubject(title, identifier);
  const label =
    identifier && !subject.includes(identifier) ? `${subject} (${identifier})` : subject;
  const opening = opts?.explicit
    ? `Rerunning ${label}: ${executorName} is picking it back up now.`
    : `That work already exists, so I'm resuming it rather than creating a ` +
      `duplicate. ${executorName} is picking ${label} back up now.`;
  // Honest expectation-setting from the record: a rerun into an unchanged
  // environment will likely rediscover the same blocker.
  const caveat = opts?.hadBlockedOutcome
    ? ` Heads up: the last run ended with a blocker on the task, so the same wall may come back unless the environment changed.`
    : "";
  return `${opening}${caveat} I'll update you when there's a result.`;
}

/**
 * Advance the EXISTING work. Every action taken here corresponds to a
 * durable receipt: the issue update, the wake request, and the commitment
 * record transitions. Never creates issues, cards, or duplicate commitments.
 */
export async function resumeCommitmentWork(
  db: Db,
  input: {
    companyId: string;
    roomId: string;
    target: ContinuationTarget;
    continuationMessageId: string;
    continuationBody: string;
    actorUserId: string | null;
    updateIssue: (
      issueId: string,
      data: {
        status: string;
        assigneeAgentId: string | null;
        assigneeUserId: string | null;
        actorUserId: string | null;
      },
    ) => Promise<unknown>;
    queueWake: (issue: {
      id: string;
      assigneeAgentId: string;
      status: string;
    }) => Promise<unknown>;
    /** Founder typed/said the durable ID themselves ("rerun VAN-241"):
     * rerun-flavored prose plus a blocker-history caveat. */
    explicitCommand?: boolean;
    /** Actor the founder NAMED on this turn ("Have Marcus rerun VAN-241").
     * A specific name that contradicts the resolved executor is a genuine
     * decision, surfaced before anything mutates (review #273 C1). */
    requestedExecutorPhrase?: string | null;
    /** The founder already confirmed this rerun (affirmed a clarify/reopen
     * prompt): reopen terminal (done/cancelled) work under that confirmation
     * instead of asking a second "reopen it?" question. */
    allowReopen?: boolean;
  },
): Promise<ResumeOutcome> {
  try {
    const issue = await db
      .select()
      .from(issues)
      .where(and(eq(issues.id, input.target.issueId), eq(issues.companyId, input.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!issue) {
      return {
        kind: "error",
        prose:
          "I couldn't find that work anymore, so I haven't changed anything. " +
          "Nothing new was created.",
      };
    }

    const commitments = commitmentRecordService(db);
    // Adopt: pre-spine work gets a record at its first resumption; the
    // founder's continuation message is the origin of the renewed commitment.
    let record = await commitments.findByIssueId(issue.id);
    const hadBlockedOutcome = record?.completionState === "blocked" || issue.status === "blocked";
    if (!record) {
      record = await commitments.create({
        companyId: input.companyId,
        kind: "delegation",
        idempotencyKey: `adopt:${issue.id}`,
        originRoomId: input.roomId,
        originMessageId: input.continuationMessageId,
        requestExcerpt: input.continuationBody,
        requestedAt: new Date(),
      });
      await commitments.linkIssue(record.id, issue.id, issue.assigneeAgentId ?? null);
      await commitments.transitionCompletion(record.id, "work_created", {
        refType: "issue",
        refId: issue.id,
        tier: "verified_result",
        label: issue.identifier ?? "adopted existing issue",
      });
    }

    // Genuine blocker first: a pending founder decision outranks re-dispatch.
    const pendingInteraction = await db
      .select()
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.status, "pending"),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (pendingInteraction) {
      const prompt =
        (pendingInteraction.payload as { prompt?: string } | null)?.prompt ??
        pendingInteraction.title ??
        "a decision from you";
      return {
        kind: "decision_needed",
        issueId: issue.id,
        missing: prompt,
        prose:
          `That work is waiting on one decision from you before it can ` +
          `continue: ${prompt}`,
      };
    }

    // Issue-level founder blockers and finished work outrank re-dispatch
    // (review B4/S1): a founder_input block IS a recorded decision need, and
    // reopening done/cancelled work is a new boundary, not existing authority.
    if (issue.status === "blocked" && issue.blockedReasonType === "founder_input") {
      return {
        kind: "decision_needed",
        issueId: issue.id,
        missing: "this work is blocked on input from you",
        prose:
          "That work is blocked on input from you before it can continue. " +
          "What would you like to do?",
      };
    }
    const terminal = issue.status === "done" || issue.status === "cancelled";
    if (terminal && !input.allowReopen) {
      return {
        kind: "decision_needed",
        issueId: issue.id,
        missing: `that work is already ${issue.status}; reopen it?`,
        prose:
          `That work is already ${issue.status}. One decision is needed: ` +
          "do you want me to reopen it?",
      };
    }
    // allowReopen: the founder already confirmed the rerun, so terminal work is
    // reopened here — the resume path below sets status back to "todo" (the
    // reopen) and dispatches. Record the reopen as durable evidence.
    if (terminal && input.allowReopen) {
      await observeCommitment(
        commitments.appendEvidence(record.id, {
          refType: "issue_reopened",
          refId: issue.id,
          tier: "verified_result",
          label: `reopened from ${issue.status} on confirmed founder rerun`,
        }),
      );
    }

    // Executor: the assignee, else the commitment's recorded executor, else
    // the last agent who actually worked the issue.
    let executorAgentId: string | null = issue.assigneeAgentId ?? record.executorAgentId ?? null;
    if (!executorAgentId) {
      // Skip upkeep authors: the wiki maintainer commenting last must never
      // become the executor of engineering work (review S2, run-proven).
      const commentRows = await db
        .select({ authorAgentId: issueComments.authorAgentId, role: agents.role })
        .from(issueComments)
        .leftJoin(agents, eq(agents.id, issueComments.authorAgentId))
        .where(eq(issueComments.issueId, issue.id))
        .orderBy(desc(issueComments.createdAt))
        .limit(20);
      executorAgentId =
        commentRows.find(
          (row) => row.authorAgentId && row.role !== "knowledge-maintainer",
        )?.authorAgentId ?? null;
    }
    if (!executorAgentId) {
      return {
        kind: "decision_needed",
        issueId: issue.id,
        missing: "which worker should continue this",
        prose:
          "That work exists but has no worker attached yet. One decision is " +
          "needed: who should continue it?",
      };
    }

    const executorRow = await db
      .select()
      .from(agents)
      .where(eq(agents.id, executorAgentId))
      .then((rows) => rows[0] ?? null);
    const executorName = executorRow?.name ?? "the assigned worker";
    const requestedName = specificNameTokens(input.requestedExecutorPhrase);
    if (
      requestedName.length > 0 &&
      !requestedName.some((token) => executorName.toLowerCase().includes(token))
    ) {
      return {
        kind: "decision_needed",
        issueId: issue.id,
        missing: `the work is with ${executorName}; move it to ${input.requestedExecutorPhrase}?`,
        prose:
          `That work is with ${executorName}. One decision is needed: ` +
          `do you want me to move it to ${input.requestedExecutorPhrase}?`,
      };
    }
    if (executorRow?.status === "terminated") {
      return {
        kind: "decision_needed",
        issueId: issue.id,
        missing: "the previous worker is no longer active; who should continue this",
        prose:
          "The worker who had this is no longer active. One decision is " +
          "needed: who should continue it?",
      };
    }

    if (issue.status === "in_progress" && issue.assigneeAgentId) {
      return {
        kind: "already_running",
        issueId: issue.id,
        executorName,
        prose:
          `That work is already underway with ${executorName}. I'll update ` +
          `you when there's a result.`,
      };
    }

    // Proceed under existing authority: the founder already accepted this
    // work; resuming it is reversible and crosses no new boundary. Every
    // step is receipted AS IT LANDS: a later failure must never let the
    // prose deny a mutation that already happened (review B2).
    await input.updateIssue(issue.id, {
      status: "todo",
      assigneeAgentId: executorAgentId,
      assigneeUserId: null,
      actorUserId: input.actorUserId,
    });
    await observeCommitment(
      commitments.appendEvidence(record.id, {
        refType: "issue_resumed",
        refId: issue.id,
        tier: "verified_result",
        label: `resumed by founder continuation, reassigned to ${executorName}`,
      }),
    );
    // The record FIELD, not just the label: return briefings name the
    // executor from record.executorAgentId, which survives the post-run
    // assignee ping-pong that parks the issue back on the founder.
    await observeCommitment(commitments.setExecutor(record.id, executorAgentId));

    let wakeQueued = true;
    try {
      await input.queueWake({ id: issue.id, assigneeAgentId: executorAgentId, status: "todo" });
    } catch (wakeError) {
      wakeQueued = false;
      logger.warn({ err: wakeError, issueId: issue.id }, "resume wake failed after reassignment");
      await observeCommitment(
        commitments.appendEvidence(record.id, {
          refType: "issue_resume_wake_failed",
          refId: issue.id,
          tier: "blocker",
          label: "reassigned but wake failed; stranded-issue reconciliation will retry",
        }),
      );
    }
    if (record.completionState === "blocked") {
      await observeCommitment(
        commitments.transitionCompletion(record.id, "executing", {
          refType: "issue_resumed",
          refId: issue.id,
          tier: "verified_result",
        }),
      );
    }

    logger.info(
      { issueId: issue.id, executorAgentId, commitmentRecordId: record.id },
      "commitment work resumed from continuation",
    );

    return {
      kind: "resumed",
      issueId: issue.id,
      identifier: issue.identifier ?? null,
      executorAgentId,
      executorName,
      prose: wakeQueued
        ? resumedProse(issue.title, issue.identifier ?? null, executorName, {
            explicit: input.explicitCommand,
            hadBlockedOutcome,
          })
        : `I reassigned "${issue.title}" back to ${executorName}, but couldn't ` +
          "wake them just now. The platform's reconciliation will pick it up; " +
          "I'll update you when there's a result.",
      wake: { issueId: issue.id, assigneeAgentId: executorAgentId, status: "todo" },
    };
  } catch (error) {
    logger.warn({ err: error }, "commitment resume failed");
    return {
      kind: "error",
      prose:
        "I couldn't resume that work just now. Nothing was changed and " +
        "nothing new was created. Please try once more.",
    };
  }
}
