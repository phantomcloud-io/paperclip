/**
 * CommitmentRecord service — P1, observe-only spine.
 * Design of record: proxy-mobile docs/plans/2026-08-09-commitment-record-design.md
 * (APPROVED 2026-08-09, founder rulings in §9).
 *
 * The spine between what Proxy promised and what actually happened: one
 * record per commitment, many linked work objects, links never copies. In P1
 * nothing consumes these rows; creation seams write them alongside existing
 * machinery, fire-and-forget, and MUST NOT disturb the main flow.
 *
 * State doctrine (founder-locked):
 * - completion and delivery are SEPARATE machines;
 * - every completion transition requires a durable evidence ref;
 * - evidence carries a trust tier and worker self-reports enter as
 *   unverified_worker_claim, never promoted here;
 * - the record OWNS the return address.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  commitmentRecords,
  type CommitmentEvidenceRef,
  type CommitmentEvidenceTier,
  type CommitmentReturnAddress,
  type Db,
} from "@paperclipai/db";
import { logger } from "../middleware/logger.js";

export type CommitmentKind =
  | "delegation"
  | "self_investigation"
  | "offer"
  | "staffing"
  | "support_case"
  | "capability_invocation";

export type CompletionState =
  | "promised"
  | "work_created"
  | "executing"
  | "work_completed"
  | "blocked"
  | "cannot";

export type DeliveryState =
  | "undelivered"
  | "delivery_pending"
  | "delivered"
  | "next_decision_captured";

const COMPLETION_TRANSITIONS: Record<CompletionState, readonly CompletionState[]> = {
  promised: ["work_created", "cannot"],
  work_created: ["executing", "blocked", "cannot"],
  executing: ["work_completed", "blocked", "cannot"],
  // Founder invariant (blocked-return lane): a newer blocked outcome from a
  // re-run supersedes an earlier reported completion — "reports finishing"
  // is a claim, and a subsequent run may durably refute it.
  work_completed: ["blocked", "executing"],
  blocked: ["executing", "work_completed", "cannot"],
  cannot: [],
};

const DELIVERY_TRANSITIONS: Record<DeliveryState, readonly DeliveryState[]> = {
  undelivered: ["delivery_pending"],
  delivery_pending: ["delivered"],
  // delivered -> delivery_pending is the RE-ARM: a newer outcome (blocked
  // after a re-run) makes the old briefing stale, so the founder is owed a
  // fresh one. "I'll update you when there's a result" includes blocked.
  delivered: ["next_decision_captured", "delivery_pending"],
  next_decision_captured: [],
};

export type CommitmentRecordRow = typeof commitmentRecords.$inferSelect;

function logTransition(row: CommitmentRecordRow, field: "completion" | "delivery") {
  // Enum-only observability; never content.
  logger.info(
    {
      commitmentRecordId: row.id,
      kind: row.kind,
      completionState: row.completionState,
      deliveryState: row.deliveryState,
      transitioned: field,
    },
    "commitment record transition",
  );
}

export function commitmentRecordService(db: Db) {
  async function getById(id: string): Promise<CommitmentRecordRow | null> {
    return db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.id, id))
      .then((rows) => rows[0] ?? null);
  }

  return {
    getById,

    /** Idempotent on idempotencyKey: the creating seam may fire more than once. */
    create: async (input: {
      companyId: string;
      kind: CommitmentKind;
      idempotencyKey: string;
      originRoomId: string;
      originMessageId: string;
      requestExcerpt: string;
      requestedAt: Date;
      executorAgentId?: string | null;
      executorRole?: string | null;
      projectId?: string | null;
      recommendationMessageId?: string | null;
    }): Promise<CommitmentRecordRow> => {
      const returnAddress: CommitmentReturnAddress = {
        roomId: input.originRoomId,
        originMessageId: input.originMessageId,
        requestExcerpt: input.requestExcerpt.slice(0, 300),
      };
      const inserted = await db
        .insert(commitmentRecords)
        .values({
          companyId: input.companyId,
          kind: input.kind,
          idempotencyKey: input.idempotencyKey,
          originRoomId: input.originRoomId,
          originMessageId: input.originMessageId,
          requestExcerpt: input.requestExcerpt.slice(0, 600),
          requestedAt: input.requestedAt,
          executorAgentId: input.executorAgentId ?? null,
          executorRole: input.executorRole ?? null,
          projectId: input.projectId ?? null,
          recommendationMessageId: input.recommendationMessageId ?? null,
          returnAddress,
        })
        .onConflictDoNothing({ target: commitmentRecords.idempotencyKey })
        .returning()
        .then((rows) => rows[0] ?? null);
      if (inserted) {
        logTransition(inserted, "completion");
        return inserted;
      }
      const existing = await db
        .select()
        .from(commitmentRecords)
        .where(eq(commitmentRecords.idempotencyKey, input.idempotencyKey))
        .then((rows) => rows[0] ?? null);
      if (!existing) throw new Error("commitment record insert race lost both ways");
      return existing;
    },

    findByRecommendationMessageId: async (
      messageId: string,
    ): Promise<CommitmentRecordRow | null> => {
      return db
        .select()
        .from(commitmentRecords)
        .where(eq(commitmentRecords.recommendationMessageId, messageId))
        .then((rows) => rows[0] ?? null);
    },

    findByIssueId: async (issueId: string): Promise<CommitmentRecordRow | null> => {
      return db
        .select()
        .from(commitmentRecords)
        .where(eq(commitmentRecords.issueId, issueId))
        .then((rows) => rows[0] ?? null);
    },

    linkIssue: async (
      id: string,
      issueId: string,
      executorAgentId?: string | null,
    ): Promise<void> => {
      await db
        .update(commitmentRecords)
        .set({
          issueId,
          ...(executorAgentId ? { executorAgentId } : {}),
          updatedAt: new Date(),
        })
        .where(eq(commitmentRecords.id, id));
    },

    /** Record who actually holds/held the work. Fill-only: never overwrites
     * an existing executor, so the record keeps its original owner through
     * post-run assignee ping-pong (the issue's assignee goes back to the
     * founder; the executor who did the work must not vanish with it). */
    setExecutor: async (id: string, executorAgentId: string): Promise<void> => {
      await db
        .update(commitmentRecords)
        .set({ executorAgentId, updatedAt: new Date() })
        .where(and(eq(commitmentRecords.id, id), isNull(commitmentRecords.executorAgentId)));
    },

    appendRun: async (id: string, runId: string): Promise<void> => {
      await db
        .update(commitmentRecords)
        .set({
          runIds: sql`(
            CASE WHEN ${commitmentRecords.runIds} @> ${JSON.stringify([runId])}::jsonb
            THEN ${commitmentRecords.runIds}
            ELSE ${commitmentRecords.runIds} || ${JSON.stringify([runId])}::jsonb END
          )`,
          updatedAt: new Date(),
        })
        .where(eq(commitmentRecords.id, id));
    },

    /** dispositionInteractionId is last-wins: P1 has exactly one disposition
     * per record (the delegated-run-review confirmation). Revisit in P2 if a
     * record can carry several concurrent dispositions. */
    appendInteraction: async (id: string, interactionId: string): Promise<void> => {
      await db
        .update(commitmentRecords)
        .set({
          interactionIds: sql`(
            CASE WHEN ${commitmentRecords.interactionIds} @> ${JSON.stringify([interactionId])}::jsonb
            THEN ${commitmentRecords.interactionIds}
            ELSE ${commitmentRecords.interactionIds} || ${JSON.stringify([interactionId])}::jsonb END
          )`,
          dispositionInteractionId: interactionId,
          updatedAt: new Date(),
        })
        .where(eq(commitmentRecords.id, id));
    },

    /**
     * Appends by default. Pass `{ dedupe: true }` to suppress a byte-identical replay.
     *
     * Only the delivery seam opts in: run finalization is re-entrant (the
     * delegated-run-review interaction is idempotent and RETURNS the existing row rather
     * than throwing, so a re-finalized run falls straight through to its evidence writes
     * again), and re-running the same evaluator over the same resultJson reproduces the
     * same rows exactly. Making that guard universal was a mistake -- it silently erased
     * the resume lane's repeated events, whose whole point is that they repeat.
     */
    appendEvidence: async (
      id: string,
      ref: { refType: string; refId: string; tier: CommitmentEvidenceTier; label?: string },
      opts?: { dedupe?: boolean },
    ): Promise<void> => {
      const entry: CommitmentEvidenceRef = { ...ref, at: new Date().toISOString() };
      if (!opts?.dedupe) {
        // Default: append. Most events are genuinely repeatable — the resume lane records
        // issue_resumed / issue_reopened / issue_resume_wake_failed against the SAME issue
        // id every time they occur, and issue_resume_wake_failed's label is a constant, so
        // any content-based guard would erase the second and every later occurrence. A
        // repeated wake failure is exactly the signal an operator needs to see twice.
        await db
          .update(commitmentRecords)
          .set({
            evidence: sql`${commitmentRecords.evidence} || ${JSON.stringify([entry])}::jsonb`,
            updatedAt: new Date(),
          })
          .where(eq(commitmentRecords.id, id));
        return;
      }
      // Opt-in, used by the delivery seam only. Match on the whole fact EXCEPT `at`. Deduping on (refType, refId) alone was
      // wrong: the resume lane legitimately re-appends issue_reopened / issue_resumed /
      // issue_resume_wake_failed with the SAME refId (the issue) and a DIFFERENT label
      // carrying the from-status or the new executor, and a replay of one of those is a
      // distinct event, not a duplicate. A true replay of the same finalization produces a
      // byte-identical label, so the delivery case still dedupes.
      const identity: Record<string, unknown> = {
        refType: ref.refType,
        refId: ref.refId,
        tier: ref.tier,
      };
      if (ref.label !== undefined) {
        identity.label = ref.label;
      }
      const duplicate = JSON.stringify([identity]);
      await db
        .update(commitmentRecords)
        .set({
          evidence: sql`(
            CASE WHEN ${commitmentRecords.evidence} @> ${duplicate}::jsonb
            THEN ${commitmentRecords.evidence}
            ELSE ${commitmentRecords.evidence} || ${JSON.stringify([entry])}::jsonb END
          )`,
          updatedAt: new Date(),
        })
        .where(eq(commitmentRecords.id, id));
    },

    /**
     * Evidence-gated: refuses illegal transitions and transitions without a
     * durable evidence ref. Returns the updated row or null when refused
     * (refusals are logged, never thrown — P1 must not disturb callers).
     */
    transitionCompletion: async (
      id: string,
      to: CompletionState,
      evidence: { refType: string; refId: string; tier: CommitmentEvidenceTier; label?: string },
    ): Promise<CommitmentRecordRow | null> => {
      const row = await getById(id);
      if (!row) return null;
      const from = row.completionState as CompletionState;
      if (!COMPLETION_TRANSITIONS[from]?.includes(to)) {
        logger.warn(
          { commitmentRecordId: id, from, to },
          "commitment completion transition refused",
        );
        return null;
      }
      const entry: CommitmentEvidenceRef = { ...evidence, at: new Date().toISOString() };
      // CAS on the from-state: concurrent finalizers must not both win (a
      // run-proven race let work_completed and blocked apply in parallel).
      // Zero rows updated = refused, same as an illegal transition.
      const updated = await db
        .update(commitmentRecords)
        .set({
          completionState: to,
          evidence: sql`${commitmentRecords.evidence} || ${JSON.stringify([entry])}::jsonb`,
          updatedAt: new Date(),
        })
        .where(and(eq(commitmentRecords.id, id), eq(commitmentRecords.completionState, from)))
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!updated) {
        logger.warn({ commitmentRecordId: id, from, to }, "commitment completion transition lost race");
        return null;
      }
      logTransition(updated, "completion");
      return updated;
    },

    transitionDelivery: async (
      id: string,
      to: DeliveryState,
      receipt: { refType: string; refId: string },
    ): Promise<CommitmentRecordRow | null> => {
      const row = await getById(id);
      if (!row) return null;
      const from = row.deliveryState as DeliveryState;
      if (!DELIVERY_TRANSITIONS[from]?.includes(to)) {
        logger.warn(
          { commitmentRecordId: id, from, to },
          "commitment delivery transition refused",
        );
        return null;
      }
      const entry: CommitmentEvidenceRef = {
        ...receipt,
        tier: "verified_result",
        label: "delivery receipt",
        at: new Date().toISOString(),
      };
      const updated = await db
        .update(commitmentRecords)
        .set({
          deliveryState: to,
          evidence: sql`${commitmentRecords.evidence} || ${JSON.stringify([entry])}::jsonb`,
          updatedAt: new Date(),
        })
        .where(and(eq(commitmentRecords.id, id), eq(commitmentRecords.deliveryState, from)))
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!updated) {
        logger.warn({ commitmentRecordId: id, from, to }, "commitment delivery transition lost race");
        return null;
      }
      logTransition(updated, "delivery");
      return updated;
    },
  };
}

/**
 * Awaited-but-swallowed wrapper for observe-only call sites: deterministic
 * ordering (writes land before the caller proceeds) and never throws, so the
 * main flow cannot be disturbed by spine failures.
 */
export async function observeCommitment(work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch (error) {
    logger.warn({ err: error }, "commitment record observe-only write failed");
  }
}
