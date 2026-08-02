/**
 * Durable unanswered-recommendation reminders for Proxy push loop A.
 * Claim-before-send so multi-instance hosts do not double-push.
 */

import { and, eq, isNull, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { roomRecommendationReminders } from "@paperclipai/db";
import { listRoomPresence } from "./room-presence.js";
import { logActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

export const DEFAULT_RECOMMENDATION_REMIND_MS = 90_000;

export function recommendationRemindMs(): number {
  const raw = process.env.PROXY_RECOMMENDATION_REMIND_MS?.trim();
  if (!raw) return DEFAULT_RECOMMENDATION_REMIND_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 15_000 ? Math.floor(n) : DEFAULT_RECOMMENDATION_REMIND_MS;
}

export function roomRecommendationReminderService(db: Db) {
  return {
    async schedule(input: {
      companyId: string;
      roomId: string;
      messageId: string;
      userId: string;
      title: string;
      remindAt?: Date;
    }): Promise<void> {
      const userId = input.userId.trim();
      if (!userId) return;
      const title = input.title.trim() || "Proposed work";
      const remindAt = input.remindAt ?? new Date(Date.now() + recommendationRemindMs());
      await db
        .insert(roomRecommendationReminders)
        .values({
          companyId: input.companyId,
          roomId: input.roomId,
          messageId: input.messageId,
          userId,
          title,
          remindAt,
        })
        .onConflictDoNothing({ target: roomRecommendationReminders.messageId });
    },

    async cancelForMessage(messageId: string): Promise<void> {
      await db
        .update(roomRecommendationReminders)
        .set({ cancelledAt: new Date() })
        .where(
          and(
            eq(roomRecommendationReminders.messageId, messageId),
            isNull(roomRecommendationReminders.cancelledAt),
          ),
        );
    },

    /**
     * Claim due reminders, suppress if founder is present in the room (re-arm),
     * else emit plugin domain event and mark sent.
     */
    async tick(now = new Date()): Promise<{ claimed: number; sent: number; deferred: number }> {
      const due = await db
        .select()
        .from(roomRecommendationReminders)
        .where(
          and(
            isNull(roomRecommendationReminders.cancelledAt),
            isNull(roomRecommendationReminders.reminderSentAt),
            isNull(roomRecommendationReminders.claimedAt),
            lte(roomRecommendationReminders.remindAt, now),
          ),
        )
        .limit(50);

      let claimed = 0;
      let sent = 0;
      let deferred = 0;

      for (const row of due) {
        const claimedRows = await db
          .update(roomRecommendationReminders)
          .set({ claimedAt: now })
          .where(
            and(
              eq(roomRecommendationReminders.id, row.id),
              isNull(roomRecommendationReminders.cancelledAt),
              isNull(roomRecommendationReminders.reminderSentAt),
              isNull(roomRecommendationReminders.claimedAt),
              lte(roomRecommendationReminders.remindAt, now),
            ),
          )
          .returning();
        if (claimedRows.length === 0) continue;
        claimed += 1;
        const reminder = claimedRows[0]!;

        const present = listRoomPresence(reminder.roomId).some(
          (p) => p.userId === reminder.userId,
        );
        if (present) {
          const next = new Date(Date.now() + recommendationRemindMs());
          await db
            .update(roomRecommendationReminders)
            .set({ claimedAt: null, remindAt: next })
            .where(eq(roomRecommendationReminders.id, reminder.id));
          deferred += 1;
          continue;
        }

        try {
          await logActivity(db, {
            companyId: reminder.companyId,
            actorType: "system",
            actorId: "proxy-recommendation-reminder",
            action: "conference_room.recommendation.reminder",
            entityType: "room_message",
            entityId: reminder.messageId,
            details: {
              roomId: reminder.roomId,
              messageId: reminder.messageId,
              userId: reminder.userId,
              title: reminder.title,
            },
          });
          await db
            .update(roomRecommendationReminders)
            .set({ reminderSentAt: new Date() })
            .where(eq(roomRecommendationReminders.id, reminder.id));
          sent += 1;
        } catch (err) {
          logger.warn(
            { err, reminderId: reminder.id },
            "recommendation reminder emit failed — releasing claim",
          );
          await db
            .update(roomRecommendationReminders)
            .set({ claimedAt: null })
            .where(
              and(
                eq(roomRecommendationReminders.id, reminder.id),
                isNull(roomRecommendationReminders.reminderSentAt),
              ),
            );
        }
      }

      return { claimed, sent, deferred };
    },
  };
}

/** Test helper — clear claim without send (unused in prod). */
export function __reminderSqlNow() {
  return sql`now()`;
}
