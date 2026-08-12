/**
 * Blocked-outcome return bridge (founder doctrine, 2026-08-10):
 * "'I'll update you when there's a result' includes blocked as a result."
 *
 * When a delegated run ends with the worker having durably recorded a
 * blocker (issue status = blocked, blocker comment on the task), every
 * corrective guard correctly stands down — but the COMMITMENT still owes
 * the founder its return. This bridge closes that gap:
 *
 *   blocker recorded -> CommitmentRecord transitions to blocked (blocker
 *   evidence from the worker's own comment) -> delivery RE-ARMED (a newer
 *   blocked receipt supersedes an older "reports finishing" briefing) ->
 *   ONE notification (work.blocked push; explicitly NOT an approval — no
 *   decision object, nothing in Approvals) -> the next session-open greets
 *   with the blocker and "What happened?" answers from the receipts.
 *
 * Idempotent by CAS: only the transition winner emits the notification.
 */
import { and, desc, eq, gte } from "drizzle-orm";
import { issueComments, roomMessages, type Db } from "@paperclipai/db";
import { commitmentRecordService } from "./commitment-records.js";
import { deriveWorkSubject } from "./work-subject.js";
import { logActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

export type BlockedBridgeOutcome =
  | { kind: "bridged"; recordId: string; notified: boolean }
  | { kind: "skipped"; reason: string };

export async function bridgeBlockedRunOutcome(
  db: Db,
  input: {
    issue: {
      id: string;
      companyId: string;
      identifier: string | null;
      title: string;
      status: string;
      responsibleUserId: string | null;
    };
    run: { id: string; createdAt: Date };
    agent: { id: string; name: string };
  },
): Promise<BlockedBridgeOutcome> {
  const { issue, run, agent } = input;
  const commitments = commitmentRecordService(db);
  const record = await commitments.findByIssueId(issue.id);
  if (!record) return { kind: "skipped", reason: "no commitment record" };

  await commitments.appendRun(record.id, run.id);
  await commitments.setExecutor(record.id, agent.id);

  // The worker's own blocker comment is the evidence. Latest comment by this
  // agent since the run started; the record keeps the raw excerpt (durable
  // truth), renderers scrub backend terms at speech time.
  const comment = await db
    .select({ id: issueComments.id, body: issueComments.body })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.issueId, issue.id),
        eq(issueComments.authorAgentId, agent.id),
        gte(issueComments.createdAt, new Date(run.createdAt.getTime() - 60_000)),
      ),
    )
    .orderBy(desc(issueComments.createdAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  const excerpt = comment?.body?.replace(/\s+/g, " ").trim().slice(0, 220) || null;
  if (!comment || !excerpt) {
    // No worker report in the run window means this run produced no
    // attributable blocker OUTCOME — the block may be the founder's own
    // manual act (review #269 P2: bridging here notified "Shirley hit a
    // blocker" for a founder-blocked issue). No report, no return: the
    // bridge stands down rather than misattribute or push vagueness.
    return { kind: "skipped", reason: "no worker blocker report in the run window" };
  }

  // CAS gate: the winner of this transition owns the (single) notification.
  // A refused/lost transition means another finalizer pass already bridged
  // this outcome — or the record is in a state that cannot block.
  const blocked = await commitments.transitionCompletion(record.id, "blocked", {
    refType: "issue_comment",
    refId: comment.id,
    tier: "blocker",
    label: excerpt,
  });
  if (!blocked) return { kind: "skipped", reason: "blocked transition refused or lost" };

  // Re-arm delivery: the founder is owed a FRESH briefing on next open.
  await commitments.transitionDelivery(record.id, "delivery_pending", {
    refType: "issue_comment",
    refId: comment.id,
  });

  // Notify target: the responsible human, else whoever asked for the work.
  let userId = issue.responsibleUserId?.trim() || null;
  if (!userId && record.originMessageId) {
    userId = await db
      .select({ authorUserId: roomMessages.authorUserId })
      .from(roomMessages)
      .where(eq(roomMessages.id, record.originMessageId))
      .then((rows) => rows[0]?.authorUserId?.trim() || null);
  }
  if (!userId || !record.originRoomId) {
    logger.warn(
      { issueId: issue.id, commitmentRecordId: record.id },
      "blocked bridge has no notify target; record transitioned without notification",
    );
    return { kind: "bridged", recordId: record.id, notified: false };
  }

  await logActivity(db, {
    companyId: issue.companyId,
    actorType: "system",
    actorId: "commitment-blocked-bridge",
    agentId: agent.id,
    runId: run.id,
    action: "conference_room.work.blocked",
    entityType: "issue",
    entityId: issue.id,
    details: {
      issueId: issue.id,
      roomId: record.originRoomId,
      userId,
      title: issue.title,
      issueIdentifier: issue.identifier,
      assigneeAgentName: agent.name,
      // Spoken subject computed server-side; the push plugin has no access
      // to the subject machinery and must never recite raw titles.
      workSubject: deriveWorkSubject(issue.title, issue.identifier),
    },
  });
  return { kind: "bridged", recordId: record.id, notified: true };
}
