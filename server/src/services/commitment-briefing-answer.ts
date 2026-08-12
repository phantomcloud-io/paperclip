/**
 * "What happened?" — the deterministic briefing answer (P2b slice 2).
 *
 * Founder contract: when the founder asks what happened with briefed work,
 * the answer comes DIRECTLY from the CommitmentRecord and its receipts —
 * what the worker actually reported, what is verified vs unverified, what
 * blocked completion, and the next recommended action. A briefing is not
 * complete until it contains a next-state interpretation.
 *
 * And: Proxy never says "I'll follow up" without a durable action. When the
 * record holds no substantive report, this module TAKES the real action —
 * a clarification request posted on the task, receipted on the record —
 * and says exactly what it did.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import {
  agents,
  companies,
  issueComments,
  issues,
  type CommitmentEvidenceRef,
  type Db,
} from "@paperclipai/db";
import { cleanForRender } from "./commitment-briefing.js";
import { commitmentRecordService, observeCommitment } from "./commitment-records.js";
import { readReferencedWork } from "./commitment-resume.js";
import { deriveWorkSubject } from "./work-subject.js";
import type { RoomMessageForSummaryDetection } from "./conference-room-facilitator-stream.js";
import { logger } from "../middleware/logger.js";

export type BriefingQuestionTarget = {
  issueId: string;
  identifier: string | null;
  title: string;
  greetingMessageId: string | null;
};

/**
 * The what-happened question class. Anchored phrases, bounded length, and a
 * remainder that must stay target-neutral — precision doctrine: a false
 * positive hijacks the turn with a deterministic answer about the wrong
 * thing, so recall misses are the acceptable side.
 */
const BRIEFING_QUESTION_RE =
  /^(?:so|ok(?:ay)?|and|hey)?[,.!\s]*(?:what(?:'s| is| was)? (?:happened|the (?:result|outcome|status|details?))|what happened|what did (?:she|he|they|it|the worker) (?:find|do|report|say)|how did (?:it|that|the work) go|tell me what happened|what were the findings|give me the details)\b/i;

/**
 * The remainder after the anchor must be TARGET-NEUTRAL (review #267,
 * run-proven: "what's the status of the migration?" and nine other
 * of/with/about/at/from pivots hijacked the path under a blocklist). Only
 * punctuation or generic back-references to the already-referenced work may
 * follow; any remainder introducing a new noun phrase falls through to the
 * model, which carries the receipts block. Same doctrine as continuation
 * B1: recall misses are acceptable, wrong-target hijacks are not.
 */
const NEUTRAL_REMAINDER_RE =
  /^(?:[\s,.!?]*|\s*(?:with|on|to)?\s*(?:it|that|this|that one|that work|the work|the task|there)[\s,.!?]*)$/i;

export function isBriefingQuestion(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed || trimmed.length > 80) return false;
  const match = BRIEFING_QUESTION_RE.exec(trimmed);
  if (!match) return false;
  const remainder = trimmed.slice(match.index + match[0].length);
  return NEUTRAL_REMAINDER_RE.test(remainder);
}

/**
 * Same immediacy contract as the P2a continuation settlement: the question
 * resolves against the MOST RECENT Proxy turn, and only when that turn
 * carried a durable work reference. The founder's words select intent; the
 * target comes only from metadata.
 */
export function detectBriefingQuestion(input: {
  history: ReadonlyArray<RoomMessageForSummaryDetection>;
  userMessageBody: string;
  ceoAgentId: string;
}): BriefingQuestionTarget | null {
  if (!isBriefingQuestion(input.userMessageBody)) return null;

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
 * Explicit-ID status query (founder dogfood 2026-08-10): "What's the status of
 * VAN-241?" must be answered FROM DURABLE RECORDS, never routed to a background
 * lookup ("I don't have that available right now, and I couldn't start a
 * background look-up"). Unlike detectBriefingQuestion — which resolves the
 * target from a prior greeting's referencedWork metadata — this resolves an
 * explicit durable ID the founder named in the QUESTION itself, against the
 * store. Same STT/ID doctrine as the explicit-work COMMAND resolver, but with
 * no resume verb: this is a question, and the answer path is answerBriefingQuestion.
 *
 * Precision (review of #285): the explicit ID must be GOVERNED by the status
 * construct — merely co-present is not enough. "what's for lunch? also I filed
 * van 241 yesterday" must NOT answer VAN-241, because a thin record makes
 * answerBriefingQuestion POST a clarification comment on the incidentally-named
 * issue (a mutation). Each pattern binds a status/what-happened construct
 * directly to the ID; the ID is always the last three capture groups
 * (prefix, separator, digits). The store-resolved ID then guarantees a match
 * answers about the RIGHT work.
 */
const STATUS_ID = "([A-Za-z]{2,12})([ -])(\\d{1,6})";
// CORE-CUT (review 4 of #285, reviewer verdict): polysemy is unbounded —
// done/ready/live/working/blocked are ordinary predicates, "up"/"out" leak, a
// determiner guard misses "its"/bare verb-objects, and bare "where's" locates.
// So the resolver keeps ONLY the high-precision governed core, where the ID is
// bound by a preposition, a possessive, or an interrogative; pure juxtaposition
// ("is <ID> done", "did <ID> ship", bare "where's <ID>", clause-final "<ID>
// status" with no possessive/'?') falls through to today's model behavior (or
// the future #276 ask-flow). The governed core was leak-free across all rounds.
// VOICE CONSTRAINT: the founder's channel is voice and STT emits NO "?", so the
// core is NOT gated on a trailing "?"; the preposition/possessive forms are the
// disambiguator for voice AND text. The founder's real failing case
// "what's the status of VAN-241" is "status of <ID>" -> KEPT.
const GOVERNED_STATUS_PATTERNS: RegExp[] = [
  // Preposition-bound: "what's the status/result/outcome/update/latest/progress/
  // news of|on|for|with|about <ID>", "what happened with <ID>", "what's going on
  // with <ID>", and bare "status|update|progress|news|result|outcome|the latest
  // ... of|on|for|with|about <ID>". The preposition binds the ID as the object.
  new RegExp(
    `(?:what(?:'s| is| was)?\\s+(?:happened|going\\s+on|the\\s+(?:status|result|outcome|update|latest|deal|news|progress))|the\\s+latest|(?:any\\s+)?(?:status|update|progress|news|result|outcome))\\s+(?:with|of|on|for|about)\\s+${STATUS_ID}`,
    "gi",
  ),
  // Interrogative "how('s| is| are| did| goes| going) <ID> ...": the how-suffix
  // is REQUIRED (bare "how <ID>" is not a status query), AND the ID must bind to
  // STATUS INTENT — clause-final or followed by a progress token (review 4b of
  // #285). Otherwise non-status "how" questions mis-answer with a status
  // readout: "how is van 241 different from van 4" (comparison), "how did van
  // 241 become a blocker" (causation), "how are van 241 tickets triaged"
  // (process), "how's van 241 spelled" (spelling).
  new RegExp(
    `how(?:'s|\\s+is|\\s+are|\\s+did|\\s+goes|\\s+going)\\s+(?:is\\s+|are\\s+)?${STATUS_ID}(?=\\s*(?:[.!?,;)]|$)|\\s+(?:go|goes|going|come|comes|coming|doing|looking|progressing|along|tracking|track|stand|stands|standing)\\b)`,
    "gi",
  ),
  // "where do things stand with <ID>" (governed). Bare "where's <ID>" is DROPPED
  // (it locates, it doesn't query status).
  new RegExp(
    `where\\s+do(?:es)?\\s+(?:we|things|it)\\s+stand(?:s)?\\s+(?:with|on)\\s+${STATUS_ID}\\b`,
    "gi",
  ),
  // "what's up with <ID>".
  new RegExp(`what(?:'s| is| was)?\\s+up\\s+with\\s+${STATUS_ID}`, "gi"),
  // "tell me about|the status of <ID>".
  new RegExp(`tell\\s+me\\s+(?:about|the\\s+status\\s+of)\\s+${STATUS_ID}`, "gi"),
  // "give me a(n) update|status of|on|for <ID>".
  new RegExp(
    `give\\s+me\\s+(?:an?\\s+)?(?:update|status)\\s+(?:of|on|for)\\s+${STATUS_ID}`,
    "gi",
  ),
  // Possessive "<ID>'s status|update|progress" (the possessive binds), clause-
  // final so "van 241's status page" does not leak. Works for voice.
  new RegExp(
    `${STATUS_ID}'s\\s+(?:status|update|progress)(?=\\s*(?:[.!?,;)]|$))`,
    "gi",
  ),
  // Question-marked TEXT form "<ID> status?" — an explicit "?" is REQUIRED for
  // this non-possessive juxtaposition (kept for typed chat; voice never emits
  // "?" and relies on the preposition/possessive forms above).
  new RegExp(`${STATUS_ID}\\s+(?:status|update|progress)\\s*\\?`, "gi"),
];

export async function resolveExplicitStatusQuery(
  db: Db,
  input: { companyId: string; body: string },
): Promise<BriefingQuestionTarget | null> {
  const trimmed = input.body.trim();
  if (!trimmed || trimmed.length > 200) return null;
  // Collect every governed ID mention, in utterance order.
  const mentions: { index: number; prefix: string; sep: string; digits: string }[] = [];
  for (const re of GOVERNED_STATUS_PATTERNS) {
    for (const m of trimmed.matchAll(re)) {
      const [prefix, sep, digits] = m.slice(-3) as [string, string, string];
      mentions.push({ index: m.index ?? 0, prefix, sep, digits });
    }
  }
  if (mentions.length === 0) return null;
  mentions.sort((a, b) => a.index - b.index);
  const company = await db
    .select({ issuePrefix: companies.issuePrefix })
    .from(companies)
    .where(eq(companies.id, input.companyId))
    .then((r) => r[0] ?? null);
  const configured = company?.issuePrefix?.trim().toUpperCase() ?? null;
  const candidates: string[] = [];
  for (const mention of mentions) {
    const prefix = mention.prefix.toUpperCase();
    const spaceSeparated = mention.sep === " ";
    // Same STT trust rule as resolveExplicitWorkCommand (#273): space
    // normalization ("van 241" -> VAN-241) is trusted ONLY for the configured
    // prefix; every other prefix needs the strict hyphenated/uppercase form,
    // so "the status of step 4" cannot resolve an unrelated STEP-4.
    if (spaceSeparated && mention.prefix !== prefix && prefix !== configured) continue;
    const normalized = `${prefix}-${mention.digits}`;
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
        issueId: row.id,
        identifier: row.identifier,
        title: row.title ?? "",
        greetingMessageId: null,
      };
    }
  }
  return null;
}

export type BriefingAnswerOutcome =
  | { kind: "answered"; issueId: string; prose: string }
  | {
      kind: "asked_worker";
      issueId: string;
      prose: string;
      commentId: string | null;
    }
  | { kind: "error"; issueId: string | null; prose: string };

/** Seam-authored placeholders are not a report: they mean the worker never
 * recorded one. Matching is on the NORMALIZED form (review #267 S4: the
 * spoken normalization strips trailing periods, so the set must hold the
 * same shape or a placeholder is spoken as a substantive report). No length
 * gate: "Fixed the bug." is a real finding (review #267 S5). */
function normalizeClaim(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().replace(/[.\s]+$/g, "").toLowerCase();
}
const PLACEHOLDER_CLAIMS = new Set(
  [
    "run finished without a recorded next step",
    "The run reported progress, but did not choose a next step.",
  ].map(normalizeClaim),
);

/** Worker-authored text that Proxy will SPEAK: same hardening as the
 * greeting/prompt renderers (review #267 S6 — markers and control chars in a
 * run summary were spoken verbatim). */
function speakableLabel(raw: string): string {
  // Terminal periods stripped: the answer templates append their own, and
  // "…blocked by the runtime.. What blocked…" is not speakable (review note).
  return (cleanForRender(raw, 200) ?? "").replace(/[.\s]+$/g, "");
}

export async function answerBriefingQuestion(
  db: Db,
  input: {
    companyId: string;
    target: BriefingQuestionTarget;
    actorUserId: string | null;
    postComment: (issueId: string, body: string) => Promise<{ id: string }>;
  },
): Promise<BriefingAnswerOutcome> {
  try {
    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, input.target.issueId))
      .then((rows) => rows[0] ?? null);
    if (!issue || issue.companyId !== input.companyId) {
      return {
        kind: "error",
        issueId: null,
        prose: "I couldn't find that work on the board just now.",
      };
    }
    const subject = deriveWorkSubject(issue.title, issue.identifier);

    const commitments = commitmentRecordService(db);
    const record = await commitments.findByIssueId(issue.id);
    if (!record) {
      return {
        kind: "answered",
        issueId: issue.id,
        prose:
          `I don't have durable receipts for ${subject} yet, so I can't say ` +
          `what actually happened. The task itself is the source of truth right now.`,
      };
    }

    const evidence = (record.evidence ?? []) as CommitmentEvidenceRef[];
    const byTier = (tier: string) =>
      evidence
        .filter((ref) => ref.tier === tier && ref.label)
        .map((ref) => speakableLabel(ref.label!))
        .filter(Boolean);
    const reported = byTier("unverified_worker_claim").filter(
      (label) => !PLACEHOLDER_CLAIMS.has(normalizeClaim(label)),
    );
    const blockers = byTier("blocker");

    // Executor name: the record's executor survives assignee ping-pong;
    // fall back to the issue's agent assignee, then the last non-upkeep
    // agent who actually commented (same chain as resumption, review S2).
    let executorAgentId = record.executorAgentId ?? issue.assigneeAgentId ?? null;
    if (!executorAgentId) {
      const commentRows = await db
        .select({ authorAgentId: issueComments.authorAgentId, role: agents.role })
        .from(issueComments)
        .leftJoin(agents, eq(agents.id, issueComments.authorAgentId))
        .where(eq(issueComments.issueId, issue.id))
        .orderBy(desc(issueComments.createdAt))
        .limit(20);
      executorAgentId =
        commentRows.find((row) => row.authorAgentId && row.role !== "knowledge-maintainer")
          ?.authorAgentId ?? null;
    }
    const executorName = executorAgentId
      ? await db
          .select({ name: agents.name })
          .from(agents)
          .where(eq(agents.id, executorAgentId))
          .then((rows) => rows[0]?.name ?? "The assigned worker")
      : "The assigned worker";

    const verb = /^(?:please\s+)?(?:look|investigat|find out|why|debug|diagnos)/i.test(
      issue.title ?? "",
    )
      ? "investigated"
      : "worked on";

    if (reported.length > 0 || blockers.length > 0) {
      // Chief-of-staff shape: what was reported, at what trust level, what
      // blocked it, and the next-state interpretation. Receipts only.
      const parts: string[] = [`${executorName} ${verb} ${subject}.`];
      if (reported.length > 0) {
        parts.push(`What was reported, not yet verified: ${reported.slice(0, 3).join("; ")}.`);
      }
      if (blockers.length > 0) {
        parts.push(`What blocked completion: ${blockers.slice(0, 3).join("; ")}.`);
      }
      if (reported.length > 0) {
        parts.push(`None of that is verified yet.`);
      }
      parts.push(
        blockers.length > 0
          ? `The next step is to clear that blocker and rerun the work.`
          : `The next step is to verify the reported result before treating it as done.`,
      );
      return { kind: "answered", issueId: issue.id, prose: parts.join(" ") };
    }

    // No substantive report on the record. The founder's rule: take ONE real
    // action or say why none can be taken — never "I'll follow up" theater.
    let commentId: string | null = null;
    try {
      const comment = await input.postComment(
        issue.id,
        `Return briefing needs your actual findings for ${issue.identifier ?? "this task"}: ` +
          `what you found, what you verified versus could not verify, what blocked you, ` +
          `and your recommended next step. Reply here on this task.`,
      );
      commentId = comment.id;
    } catch (commentError) {
      logger.warn(
        { err: commentError, issueId: issue.id },
        "briefing clarification comment failed",
      );
      return {
        kind: "error",
        issueId: issue.id,
        prose:
          `${executorName}'s run finished, but no findings were recorded, and I ` +
          `couldn't post a request for them on the task just now. The task is ` +
          `unchanged. Say "continue that work" to re-dispatch ${executorName}.`,
      };
    }
    await observeCommitment(
      commitments.appendEvidence(record.id, {
        refType: "issue_comment",
        refId: commentId,
        tier: "verified_result",
        label: "clarification requested on the task",
      }),
    );
    return {
      kind: "asked_worker",
      issueId: issue.id,
      commentId,
      prose:
        `${executorName}'s run finished, but the report didn't include what was ` +
        `actually found. That gap is on the task, not on you. I've posted a ` +
        `request on the task for the findings, what's verified, and what blocked ` +
        `completion. Say "continue that work" if you want ${executorName} ` +
        `re-dispatched to answer it now.`,
    };
  } catch (error) {
    logger.warn({ err: error, issueId: input.target.issueId }, "briefing answer failed");
    return {
      kind: "error",
      issueId: input.target.issueId,
      prose: "I couldn't read the receipts for that work just now.",
    };
  }
}
