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
import { and, desc, eq } from "drizzle-orm";
import {
  agents,
  issueComments,
  issues,
  issueThreadInteractions,
  type Db,
} from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { commitmentRecordService } from "./commitment-records.js";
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

export function isContinuationReply(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed || trimmed.length > 120) return false;
  return isAffirmativeUserReply(trimmed) || CONTINUATION_REPLY_RE.test(trimmed);
}

function readReferencedWork(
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

function resumedProse(title: string, identifier: string | null, executorName: string): string {
  const label = identifier ? `${title} (${identifier})` : title;
  return (
    `That work already exists, so I'm resuming it rather than creating a ` +
    `duplicate. ${executorName} is picking "${label}" back up now. ` +
    `I'll update you when there's a result.`
  );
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

    // Executor: the assignee, else the commitment's recorded executor, else
    // the last agent who actually worked the issue.
    let executorAgentId: string | null = issue.assigneeAgentId ?? record.executorAgentId ?? null;
    if (!executorAgentId) {
      const lastAgentComment = await db
        .select({ authorAgentId: issueComments.authorAgentId })
        .from(issueComments)
        .where(eq(issueComments.issueId, issue.id))
        .orderBy(desc(issueComments.createdAt))
        .limit(20)
        .then((rows) => rows.find((row) => row.authorAgentId)?.authorAgentId ?? null);
      executorAgentId = lastAgentComment;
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
    // work; resuming it is reversible and crosses no new boundary.
    await input.updateIssue(issue.id, {
      status: "todo",
      assigneeAgentId: executorAgentId,
      assigneeUserId: null,
      actorUserId: input.actorUserId,
    });
    await input.queueWake({ id: issue.id, assigneeAgentId: executorAgentId, status: "todo" });

    await commitments.appendEvidence(record.id, {
      refType: "issue_resumed",
      refId: issue.id,
      tier: "verified_result",
      label: `resumed by founder continuation, reassigned to ${executorName}`,
    });
    if (record.completionState === "blocked") {
      await commitments.transitionCompletion(record.id, "executing", {
        refType: "issue_resumed",
        refId: issue.id,
        tier: "verified_result",
      });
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
      prose: resumedProse(issue.title, issue.identifier ?? null, executorName),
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
