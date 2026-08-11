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
  if (!isContinuationReply(input.userMessageBody)) return null;

  let lastUserIndex = -1;
  for (let index = input.history.length - 1; index >= 0; index -= 1) {
    if (input.history[index]?.authorType === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex <= 0) return null;

  for (let index = lastUserIndex - 1; index >= 0; index -= 1) {
    const message = input.history[index]!;
    if (message.authorType !== "agent" || message.authorAgentId !== input.ceoAgentId) {
      continue;
    }
    const referenced = readReferencedWork(message.metadata);
    if (!referenced) return null;
    return { ...referenced, greetingMessageId: message.id ?? null };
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
  | { kind: "not_found"; identifier: string };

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
  const company = await db
    .select({ issuePrefix: companies.issuePrefix })
    .from(companies)
    .where(eq(companies.id, input.companyId))
    .then((r) => r[0] ?? null);
  const configured = company?.issuePrefix?.trim().toUpperCase() ?? null;
  const candidates: string[] = [];
  for (const match of trimmed.matchAll(WORK_ID_CANDIDATE_RE)) {
    const rawPrefix = match[1]!;
    const spaceSeparated = trimmed[match.index! + rawPrefix.length] === " ";
    const prefix = rawPrefix.toUpperCase();
    // STT space-normalization ("van 241" -> VAN-241) is trusted ONLY for the
    // company's configured prefix; every other prefix needs the strict form
    // (hyphenated, or spoken uppercase). Review #273 B2/B3, run-proven: with
    // a colliding identifier like STEP-4 on the board, "retry step 4" and
    // "continue step 4 of the rollout" would re-dispatch an unrelated issue.
    if (spaceSeparated && rawPrefix !== prefix && prefix !== configured) continue;
    let digits = match[2]!;
    // Configured-prefix digit-run (STT spoken IDs): "two four one" arrives as
    // separate digit groups — "van 2-4-1" or "van 2 4 1" — that the base regex
    // stops at the first group ("van 2" -> VAN-2, the founder's 2026-08-10
    // mis-resolve). Concatenate a run of space/hyphen-separated digit groups
    // immediately after the base into one identifier: VAN-241. Configured
    // prefix ONLY (a spoken-ID artifact); non-configured prefixes keep the
    // strict single-group form so "step 4 1" can't fabricate STEP-41. Comma or
    // any other separator (a real list, "van 2, then 4") is NOT a run.
    //
    // CLAUSE-FINAL GATE (review of #284, same discriminator as #283 round-3):
    // only concatenate a run that ENDS the clause. A unit/word after the run
    // means the trailing digits are a QUANTITY, not part of the ID:
    // "rerun van 2 3 times" -> VAN-2 (the 3 is a count), "van 23 1 more time"
    // -> VAN-23. The founder's spoken-ID forms are all clause-final, so this
    // has zero recall cost.
    if (prefix === configured) {
      const afterBase = match.index! + rawPrefix.length + 1 + digits.length;
      const run = /^(?:[ -]\d{1,6})+/.exec(trimmed.slice(afterBase));
      if (run) {
        const afterRun = trimmed.slice(afterBase + run[0].length);
        const runDigits = run[0].replace(/[ -]/g, "");
        if (
          DIGIT_RUN_CLAUSE_FINAL_RE.test(afterRun) &&
          digits.length + runDigits.length <= 6
        ) {
          digits += runDigits;
        }
      }
    }
    const normalized = `${prefix}-${digits}`;
    if (!candidates.includes(normalized)) candidates.push(normalized);
  }
  if (candidates.length === 0) return null;
  const rows = await db
    .select({ id: issues.id, identifier: issues.identifier, title: issues.title })
    .from(issues)
    .where(and(eq(issues.companyId, input.companyId), inArray(issues.identifier, candidates)));
  // Utterance order wins when several IDs are named.
  for (const candidate of candidates) {
    const row = rows.find((r) => r.identifier === candidate);
    if (row) {
      return {
        kind: "target",
        target: {
          issueId: row.id,
          identifier: row.identifier,
          title: row.title ?? "",
          greetingMessageId: null,
        },
      };
    }
  }
  // Unknown ID: claim the turn ONLY when the prefix is plausibly this
  // company's — the configured issue prefix, or a prefix its existing
  // identifiers actually use (VAN-999 is plausible because VAN-241 exists).
  // Foreign-looking tokens ("route 66") fall through to the model.
  for (const candidate of candidates) {
    const candidatePrefix = candidate.slice(0, candidate.indexOf("-"));
    if (configured && candidatePrefix === configured) {
      return { kind: "not_found", identifier: candidate };
    }
    const sibling = await db
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, input.companyId),
          like(issues.identifier, `${candidatePrefix}-%`),
        ),
      )
      .limit(1)
      .then((r) => r[0] ?? null);
    if (sibling) return { kind: "not_found", identifier: candidate };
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
    if (issue.status === "done" || issue.status === "cancelled") {
      return {
        kind: "decision_needed",
        issueId: issue.id,
        missing: `that work is already ${issue.status}; reopen it?`,
        prose:
          `That work is already ${issue.status}. One decision is needed: ` +
          "do you want me to reopen it?",
      };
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
