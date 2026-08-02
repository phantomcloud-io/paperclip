import { pgTable, uuid, text, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { projects } from "./projects.js";
import { rooms, roomMessages } from "./rooms.js";

/** Durable async investigation follow-up for conference-room knowledge misses. */
export const ownedWorkJobs = pgTable(
  "owned_work_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    subtype: text("subtype").notNull().default("investigation"),
    status: text("status").notNull().default("pending"),
    triggerMessageId: uuid("trigger_message_id")
      .notNull()
      .references(() => roomMessages.id, { onDelete: "cascade" }),
    replyMessageId: uuid("reply_message_id").references(() => roomMessages.id, {
      onDelete: "set null",
    }),
    userId: text("user_id"),
    query: text("query").notNull(),
    queryHash: text("query_hash"),
    answerBody: text("answer_body"),
    answerSnippet: text("answer_snippet"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    failedAt: timestamp("failed_at", { withTimezone: true }),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    triggerMessageUq: uniqueIndex("owned_work_jobs_trigger_message_id_uq").on(table.triggerMessageId),
    pendingIdx: index("owned_work_jobs_pending_idx").on(table.createdAt),
    companyIdx: index("owned_work_jobs_company_idx").on(table.companyId),
  }),
);
