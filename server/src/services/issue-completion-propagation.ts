/**
 * Upward propagation of a completed task.
 *
 * When a task reaches a terminal status, work UPSTREAM of it becomes runnable:
 * a parent whose last child just landed, and every blocked dependent whose last
 * blocker just cleared. That rollup used to be written inline in
 * `routes/issues.ts` — twice — which meant it fired only for callers that came
 * through those two HTTP handlers. A task closed by the founder's "Reviewed"
 * click goes through `issueThreadInteractionService.acceptInteraction`, which
 * calls `issueService.update` directly, so it woke nobody: the work landed and
 * the manager holding the parent was never told (Lane D, matrix item 17).
 *
 * This module owns the PLAN, not a second completion policy: the decisions
 * about who is wakeable still belong to `issueService`
 * (`listWakeableBlockedDependents`, `getWakeableParentAfterChildCompletion`)
 * and the idempotency key still belongs to `issue-dependency-wakeups`. All this
 * does is make that one plan reachable from every caller that completes a task.
 *
 * Two entry points, because the two kinds of caller need different halves:
 *   - `collectIssueCompletionPropagationWakeups` — returns the plan, for callers
 *     that already batch/dedupe wakes and dispatch them themselves (the routes).
 *   - `propagateIssueCompletion` — collects AND dispatches, for callers that
 *     complete a task outside the routes (the review-accept path).
 */
import type { Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { issueService } from "./issues.js";
import {
  buildIssueBlockersResolvedWakeIdempotencyKey,
  findExistingIssueBlockersResolvedWake,
  ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
} from "./issue-dependency-wakeups.js";

/** The wake shape `heartbeatService.wakeup` accepts, structurally. */
export interface IssueCompletionWakeupRequest {
  source: "timer" | "assignment" | "on_demand" | "automation";
  triggerDetail: "manual" | "ping" | "callback" | "system";
  reason: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  requestedByActorType?: "user" | "agent" | "system";
  requestedByActorId?: string | null;
  contextSnapshot: Record<string, unknown>;
}

/** Wake records only carry these principal kinds; anything else is unattributed. */
function normalizeActorType(
  actorType: string | null | undefined,
): "user" | "agent" | "system" | undefined {
  return actorType === "user" || actorType === "agent" || actorType === "system"
    ? actorType
    : undefined;
}

export interface PlannedIssueCompletionWakeup {
  agentId: string;
  wakeup: IssueCompletionWakeupRequest;
}

/**
 * The two rollup queries this module plans from. Injectable because the issue
 * ROUTES already hold their own `issueService` instance (and their tests
 * substitute it); re-deriving one from `db` here would silently bypass the
 * caller's service and, in tests, run the real implementation against a stub.
 */
export interface IssueCompletionRollupReader {
  listWakeableBlockedDependents: (
    blockerIssueId: string,
  ) => Promise<Array<{ id: string; assigneeAgentId: string; blockerIssueIds: string[] }>>;
  getWakeableParentAfterChildCompletion: (parentIssueId: string) => Promise<
    | {
        id: string;
        assigneeAgentId: string;
        childIssueIds: string[];
        childIssueSummaries?: unknown;
        childIssueSummaryTruncated?: unknown;
      }
    | null
  >;
}

export interface IssueCompletionPropagationInput {
  issue: {
    id: string;
    companyId: string;
    parentId?: string | null;
  };
  /** The task moved INTO `done` on this mutation (not already done). */
  becameDone: boolean;
  /** The task moved INTO `done` or `cancelled` on this mutation. */
  becameTerminal: boolean;
  actor?: { actorType?: string | null; actorId?: string | null };
  /** Audit breadcrumbs on the dependency wake; defaults describe a completion. */
  dependencySource?: string;
  dependencyMutation?: string;
  /** Defaults to `issueService(db)`; the routes pass the instance they hold. */
  issues?: IssueCompletionRollupReader;
}

/**
 * The wakes a completion owes upstream. Pure planning: reads durable state,
 * writes nothing, dispatches nothing — so a caller can merge these into its own
 * wake batch without double-firing.
 */
export async function collectIssueCompletionPropagationWakeups(
  db: Db,
  input: IssueCompletionPropagationInput,
): Promise<PlannedIssueCompletionWakeup[]> {
  const svc = input.issues ?? issueService(db);
  const planned: PlannedIssueCompletionWakeup[] = [];
  const actorType = normalizeActorType(input.actor?.actorType);
  const actorId = input.actor?.actorId ?? null;

  if (input.becameDone) {
    const dependents = await svc.listWakeableBlockedDependents(input.issue.id);
    for (const dependent of dependents) {
      const idempotencyKey = buildIssueBlockersResolvedWakeIdempotencyKey({
        dependentIssueId: dependent.id,
        resolvedBlockerIssueId: input.issue.id,
      });
      try {
        // A wake already queued for this (dependent, blocker) pair is the same
        // event; re-firing it would run the dependent twice for one unblock.
        const existing = await findExistingIssueBlockersResolvedWake(db, {
          companyId: input.issue.companyId,
          idempotencyKey,
        });
        if (existing) continue;
      } catch (err) {
        // Fail OPEN here, deliberately, and only here: the idempotency key is
        // also enforced downstream, so the cost of a lookup failure is at worst
        // a duplicate suppressed later — while skipping the wake would leave
        // the dependent asleep with nothing to re-trigger it.
        logger.warn(
          { err, issueId: dependent.id, idempotencyKey },
          "failed to check existing dependency wake before completion propagation",
        );
      }
      planned.push({
        agentId: dependent.assigneeAgentId,
        wakeup: {
          source: "automation",
          triggerDetail: "system",
          reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
          payload: {
            issueId: dependent.id,
            resolvedBlockerIssueId: input.issue.id,
            blockerIssueIds: dependent.blockerIssueIds,
            mutation: input.dependencyMutation ?? "blocker_done",
          },
          idempotencyKey,
          requestedByActorType: actorType,
          requestedByActorId: actorId,
          contextSnapshot: {
            issueId: dependent.id,
            taskId: dependent.id,
            wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
            // Dependency-resolution wakes must be able to reach a still-blocked
            // dependent; the blocked-issue guard is exempted for this reason at
            // the guard sites, and stamping it here keeps the exemption visible
            // on the persisted wake record.
            forceExecute: true,
            source: input.dependencySource ?? "issue.blockers_resolved",
            resolvedBlockerIssueId: input.issue.id,
            blockerIssueIds: dependent.blockerIssueIds,
          },
        },
      });
    }
  }

  if (input.becameTerminal && input.issue.parentId) {
    const parent = await svc.getWakeableParentAfterChildCompletion(input.issue.parentId);
    if (parent) {
      planned.push({
        agentId: parent.assigneeAgentId,
        wakeup: {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_children_completed",
          payload: {
            issueId: parent.id,
            completedChildIssueId: input.issue.id,
            childIssueIds: parent.childIssueIds,
            childIssueSummaries: parent.childIssueSummaries,
            childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
          },
          requestedByActorType: actorType,
          requestedByActorId: actorId,
          contextSnapshot: {
            issueId: parent.id,
            taskId: parent.id,
            wakeReason: "issue_children_completed",
            source: "issue.children_completed",
            completedChildIssueId: input.issue.id,
            childIssueIds: parent.childIssueIds,
            childIssueSummaries: parent.childIssueSummaries,
            childIssueSummaryTruncated: parent.childIssueSummaryTruncated,
          },
        },
      });
    }
  }

  return planned;
}

/**
 * Collect AND dispatch, for callers that complete a task outside the issue
 * routes.
 *
 * MUST be called AFTER the completing transaction commits. A wake dispatched
 * from inside the transaction races its own commit: the woken agent reads the
 * board through a different connection and would see the task still open, which
 * is precisely the "nothing happened" symptom this propagation exists to fix.
 * And it must not be skipped when the transaction DID commit, so the caller
 * awaits this on the success path rather than firing it and forgetting.
 *
 * Never throws: the completion it reports on is already durable, so a wake
 * failure must not unwind it. Failures are logged and left for the standing
 * liveness sweeps.
 */
export async function propagateIssueCompletion(
  db: Db,
  input: IssueCompletionPropagationInput,
): Promise<PlannedIssueCompletionWakeup[]> {
  let planned: PlannedIssueCompletionWakeup[] = [];
  try {
    planned = await collectIssueCompletionPropagationWakeups(db, input);
  } catch (err) {
    logger.warn(
      { err, issueId: input.issue.id },
      "failed to plan upward propagation for a completed issue",
    );
    return [];
  }
  if (planned.length === 0) return planned;

  // Imported lazily: heartbeat imports the interaction service, which imports
  // this module, so a static import would close a cycle at module-init time.
  const { heartbeatService } = await import("./heartbeat.js");
  const heartbeat = heartbeatService(db);

  for (const { agentId, wakeup } of planned) {
    try {
      const wakeRun = await heartbeat.wakeup(agentId, wakeup);
      if (wakeup.reason !== ISSUE_BLOCKERS_RESOLVED_WAKE_REASON) continue;
      await logActivity(db, {
        companyId: input.issue.companyId,
        actorType: "system",
        actorId: "issue_completion_propagation",
        agentId,
        // Only claim "emitted" when the wake actually produced a run; a
        // skipped/deferred wake gets its own distinct action.
        action: wakeRun
          ? "issue.blockers_resolved_wake_emitted"
          : "issue.blockers_resolved_wake_skipped",
        entityType: "issue",
        entityId: typeof wakeup.payload.issueId === "string"
          ? wakeup.payload.issueId
          : input.issue.id,
        details: {
          source: wakeup.contextSnapshot.source ?? "issue.blockers_resolved",
          wakeupRunId: (wakeRun as { id?: string } | null)?.id ?? null,
          idempotencyKey: wakeup.idempotencyKey ?? null,
          resolvedBlockerIssueId: input.issue.id,
          blockerIssueIds: Array.isArray(wakeup.payload.blockerIssueIds)
            ? wakeup.payload.blockerIssueIds
            : [],
        },
      });
    } catch (err) {
      logger.warn(
        { err, issueId: input.issue.id, agentId },
        "failed to wake an upstream agent after issue completion",
      );
    }
  }
  return planned;
}
