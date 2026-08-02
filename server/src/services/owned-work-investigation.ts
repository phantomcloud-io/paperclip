/**
 * Durable owned-work investigation jobs — enqueue on knowledge miss,
 * claim-before-process, post follow-up room message when ready.
 */

import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { ownedWorkJobs } from "@paperclipai/db";
import type { CompanyKnowledgeChunk, RoomRecommendationPayload } from "@paperclipai/shared";
import { isInvestigationIntent } from "./conference-room-investigation-gate.js";
import {
  hashKnowledgeQuery,
  retrieveFacilitatorKnowledge,
  truncateKnowledgeExcerpt,
} from "./conference-room-knowledge-context.js";
import { logActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

export const INVESTIGATION_ENQUEUE_SYNC_STRING =
  "I don't have a definitive answer yet. I'll look into it and get back to you once I do.";

export const INVESTIGATION_ANSWER_MISS_BODY =
  "I looked through our documentation and couldn't find a recorded answer for that yet.";

const DEFAULT_OWNED_WORK_RETRIEVAL_LIMIT = 15;
const DEFAULT_CLAIM_LIMIT = 20;
const DEFAULT_ANSWER_SNIPPET_CHARS = 120;

export function normalizeInvestigationComparableText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function assistantMatchesOwnershipEnqueueSignal(assistantText: string): boolean {
  const normalized = normalizeInvestigationComparableText(assistantText);
  const signal = normalizeInvestigationComparableText(INVESTIGATION_ENQUEUE_SYNC_STRING);
  return normalized === signal;
}

export function shouldEnqueueOwnedWorkInvestigation(input: {
  humanText: string;
  knowledgeChunkCount: number;
  assistantText: string;
  hasRecommendation: boolean;
}): boolean {
  if (!isInvestigationIntent(input.humanText)) return false;
  if (input.hasRecommendation) return false;
  if (input.knowledgeChunkCount === 0) return true;
  return assistantMatchesOwnershipEnqueueSignal(input.assistantText);
}

export function buildInvestigationAnswerSnippet(
  answerBody: string,
  maxChars = DEFAULT_ANSWER_SNIPPET_CHARS,
): string {
  const normalized = answerBody.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1)}…`;
}

export function buildInvestigationAnswerFromChunks(
  chunks: ReadonlyArray<CompanyKnowledgeChunk>,
  opts: { maxChunks?: number; maxExcerptChars?: number } = {},
): { answerBody: string; answerSnippet: string } {
  const maxChunks = opts.maxChunks ?? 5;
  const maxExcerptChars = opts.maxExcerptChars ?? 220;
  const top = chunks.slice(0, maxChunks);
  const lines = ["Here's what I found in our documentation:"];

  for (const chunk of top) {
    const heading = chunk.title?.trim() || chunk.path.split("/").pop() || chunk.path;
    const excerpt = truncateKnowledgeExcerpt(chunk.text, maxExcerptChars);
    lines.push(`- **${heading}** (\`${chunk.path}\`): ${excerpt}`);
  }

  const answerBody = lines.join("\n");
  return {
    answerBody,
    answerSnippet: buildInvestigationAnswerSnippet(answerBody),
  };
}

export function synthesizeOwnedWorkInvestigationAnswer(
  chunks: ReadonlyArray<CompanyKnowledgeChunk>,
): { answerBody: string; answerSnippet: string } {
  if (chunks.length === 0) {
    return {
      answerBody: INVESTIGATION_ANSWER_MISS_BODY,
      answerSnippet: buildInvestigationAnswerSnippet(INVESTIGATION_ANSWER_MISS_BODY),
    };
  }
  return buildInvestigationAnswerFromChunks(chunks);
}

export type OwnedWorkJobProcessResult = {
  jobId: string;
  companyId: string;
  roomId: string;
  userId: string | null;
  triggerMessageId: string;
  query: string;
  answerBody: string;
  answerSnippet: string;
};

export async function applyOwnedWorkInvestigationEnqueue(
  db: Db,
  input: {
    companyId: string;
    roomId: string;
    triggerMessageId: string;
    userId?: string | null;
    humanText: string;
    knowledgeChunkCount: number;
    assistantText: string;
    recommendation: RoomRecommendationPayload | null;
  },
): Promise<{
  assistantText: string;
  recommendation: RoomRecommendationPayload | null;
}> {
  const shouldEnqueue = shouldEnqueueOwnedWorkInvestigation({
    humanText: input.humanText,
    knowledgeChunkCount: input.knowledgeChunkCount,
    assistantText: input.assistantText,
    hasRecommendation: input.recommendation != null,
  });

  if (!shouldEnqueue) {
    return {
      assistantText: input.assistantText,
      recommendation: input.recommendation,
    };
  }

  try {
    await enqueueOwnedWorkInvestigation(db, {
      companyId: input.companyId,
      roomId: input.roomId,
      triggerMessageId: input.triggerMessageId,
      query: input.humanText,
      userId: input.userId,
    });
  } catch (err) {
    logger.warn(
      { err, roomId: input.roomId, triggerMessageId: input.triggerMessageId },
      "owned-work investigation enqueue failed",
    );
  }

  return {
    assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
    recommendation: null,
  };
}

export async function enqueueOwnedWorkInvestigation(
  db: Db,
  input: {
    companyId: string;
    roomId: string;
    triggerMessageId: string;
    query: string;
    userId?: string | null;
    subtype?: string;
  },
): Promise<string | null> {
  const query = input.query.trim();
  if (!query) return null;

  const inserted = await db
    .insert(ownedWorkJobs)
    .values({
      companyId: input.companyId,
      roomId: input.roomId,
      triggerMessageId: input.triggerMessageId,
      query,
      queryHash: hashKnowledgeQuery(query),
      userId: input.userId?.trim() || null,
      subtype: input.subtype?.trim() || "investigation",
      status: "pending",
    })
    .onConflictDoNothing({ target: ownedWorkJobs.triggerMessageId })
    .returning({ id: ownedWorkJobs.id });

  if (inserted[0]?.id) return inserted[0].id;

  const existing = await db
    .select({ id: ownedWorkJobs.id })
    .from(ownedWorkJobs)
    .where(eq(ownedWorkJobs.triggerMessageId, input.triggerMessageId))
    .limit(1);

  return existing[0]?.id ?? null;
}

export async function claimAndProcessPendingOwnedWork(
  db: Db,
  input: {
    limit?: number;
    retrievalLimit?: number;
    now?: Date;
    onProcessed?: (result: OwnedWorkJobProcessResult) => void | Promise<void>;
  } = {},
): Promise<OwnedWorkJobProcessResult[]> {
  const now = input.now ?? new Date();
  const limit = input.limit ?? DEFAULT_CLAIM_LIMIT;
  const retrievalLimit = input.retrievalLimit ?? DEFAULT_OWNED_WORK_RETRIEVAL_LIMIT;

  const due = await db
    .select()
    .from(ownedWorkJobs)
    .where(and(eq(ownedWorkJobs.status, "pending"), isNull(ownedWorkJobs.claimedAt)))
    .limit(limit);

  const results: OwnedWorkJobProcessResult[] = [];

  for (const row of due) {
    const claimedRows = await db
      .update(ownedWorkJobs)
      .set({
        status: "running",
        claimedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(ownedWorkJobs.id, row.id),
          eq(ownedWorkJobs.status, "pending"),
          isNull(ownedWorkJobs.claimedAt),
        ),
      )
      .returning();

    if (claimedRows.length === 0) continue;
    const job = claimedRows[0]!;

    try {
      const knowledge = await retrieveFacilitatorKnowledge(db, job.companyId, job.query, {
        limit: retrievalLimit,
      });
      const chunks = knowledge?.chunks ?? [];
      const { answerBody, answerSnippet } = synthesizeOwnedWorkInvestigationAnswer(chunks);

      await db
        .update(ownedWorkJobs)
        .set({
          answerBody,
          answerSnippet,
          queryHash: hashKnowledgeQuery(job.query),
          updatedAt: new Date(),
        })
        .where(eq(ownedWorkJobs.id, job.id));

      const result: OwnedWorkJobProcessResult = {
        jobId: job.id,
        companyId: job.companyId,
        roomId: job.roomId,
        userId: job.userId,
        triggerMessageId: job.triggerMessageId,
        query: job.query,
        answerBody,
        answerSnippet,
      };
      results.push(result);
      await input.onProcessed?.(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn({ err, jobId: job.id }, "owned-work investigation retrieval failed");
      await db
        .update(ownedWorkJobs)
        .set({
          status: "failed",
          failedAt: new Date(),
          error: message,
          updatedAt: new Date(),
        })
        .where(eq(ownedWorkJobs.id, job.id));
    }
  }

  return results;
}

export type ProcessOwnedWorkTickDeps = {
  postRoomMessage: (input: {
    roomId: string;
    companyId: string;
    body: string;
    replyToMessageId?: string;
  }) => Promise<{ id: string }>;
  limit?: number;
  retrievalLimit?: number;
  issueId?: string | null;
};

export async function processOwnedWorkTick(
  db: Db,
  deps: ProcessOwnedWorkTickDeps,
): Promise<{ claimed: number; posted: number; failed: number }> {
  let posted = 0;
  let failed = 0;

  const processed = await claimAndProcessPendingOwnedWork(db, {
    limit: deps.limit,
    retrievalLimit: deps.retrievalLimit,
  });

  for (const result of processed) {
    try {
      const message = await deps.postRoomMessage({
        roomId: result.roomId,
        companyId: result.companyId,
        body: result.answerBody,
        replyToMessageId: result.triggerMessageId,
      });

      const now = new Date();
      await db
        .update(ownedWorkJobs)
        .set({
          status: "succeeded",
          completedAt: now,
          replyMessageId: message.id,
          updatedAt: now,
        })
        .where(eq(ownedWorkJobs.id, result.jobId));

      if (result.userId) {
        await logActivity(db, {
          companyId: result.companyId,
          actorType: "system",
          actorId: "proxy-owned-work-investigation",
          action: "conference_room.work.ready",
          entityType: "room_message",
          entityId: message.id,
          details: {
            ownedWorkJobId: result.jobId,
            roomId: result.roomId,
            messageId: message.id,
            userId: result.userId,
            answerSnippet: result.answerSnippet,
            ...(deps.issueId ? { issueId: deps.issueId } : {}),
          },
        });
      }

      posted += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn({ err, jobId: result.jobId }, "owned-work investigation post failed");
      await db
        .update(ownedWorkJobs)
        .set({
          status: "failed",
          failedAt: new Date(),
          error: message,
          updatedAt: new Date(),
        })
        .where(eq(ownedWorkJobs.id, result.jobId));
      failed += 1;
    }
  }

  return { claimed: processed.length, posted, failed };
}
