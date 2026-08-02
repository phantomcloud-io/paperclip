import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, roomMessages } from "@paperclipai/db";
import { logActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

const WORK_NEEDS_YOU_ACTION = "conference_room.work.needs_you";

export type WorkNeedsYouIssue = {
  id: string;
  companyId: string;
  title: string;
  blockedReasonType?: string | null;
  createdByUserId?: string | null;
  responsibleUserId?: string | null;
  assigneeUserId?: string | null;
  originKind?: string | null;
  originId?: string | null;
};

export async function notifyWorkNeedsYou(db: Db, issue: WorkNeedsYouIssue): Promise<void> {
  try {
    const reasonType = issue.blockedReasonType?.trim() ?? null;
    if (reasonType !== "founder_input") return;

    const userId =
      issue.createdByUserId?.trim()
      || issue.responsibleUserId?.trim()
      || issue.assigneeUserId?.trim()
      || null;
    if (!userId) return;

    const existing = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.action, WORK_NEEDS_YOU_ACTION),
          eq(activityLog.entityId, issue.id),
        ),
      )
      .limit(1);
    if (existing.length > 0) return;

    let roomId: string | undefined;
    if (issue.originKind === "conference_room_recommendation" && issue.originId?.trim()) {
      const message = await db
        .select({ roomId: roomMessages.roomId })
        .from(roomMessages)
        .where(eq(roomMessages.id, issue.originId.trim()))
        .then((rows) => rows[0] ?? null);
      if (message?.roomId) roomId = message.roomId;
    }

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: "proxy-work-needs-you",
      action: WORK_NEEDS_YOU_ACTION,
      entityType: "issue",
      entityId: issue.id,
      details: {
        issueId: issue.id,
        userId,
        title: issue.title,
        ...(roomId ? { roomId } : {}),
        blockedReasonType: "founder_input",
      },
    });
  } catch (err) {
    logger.warn({ err, issueId: issue.id }, "work.needs_you notification failed");
  }
}
