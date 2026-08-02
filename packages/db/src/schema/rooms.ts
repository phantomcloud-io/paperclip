import {
  pgTable,
  uuid,
  text,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { agents } from "./agents.js";
import { projects } from "./projects.js";

export const rooms = pgTable(
  "rooms",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    kind: text("kind").notNull().default("conference"),
    status: text("status").notNull().default("active"),
    standingIssueId: uuid("standing_issue_id").references(() => issues.id, { onDelete: "set null" }),
    conversationMode: text("conversation_mode").notNull().default("discussion"),
    modeObjective: text("mode_objective"),
    modeStartedAt: timestamp("mode_started_at", { withTimezone: true }),
    modeExpiresAt: timestamp("mode_expires_at", { withTimezone: true }),
    createdByUserId: text("created_by_user_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyStatusIdx: index("rooms_company_status_idx").on(table.companyId, table.status),
    companyKindIdx: index("rooms_company_kind_idx").on(table.companyId, table.kind),
    projectIdIdx: index("rooms_project_id_idx").on(table.projectId),
    projectIdUq: uniqueIndex("rooms_project_id_uq").on(table.projectId),
  }),
);

export const roomParticipants = pgTable(
  "room_participants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    participantType: text("participant_type").notNull(),
    userId: text("user_id"),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("facilitator"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    leftAt: timestamp("left_at", { withTimezone: true }),
  },
  (table) => ({
    roomIdx: index("room_participants_room_idx").on(table.roomId),
    companyIdx: index("room_participants_company_idx").on(table.companyId),
    roomAgentUq: uniqueIndex("room_participants_room_agent_uq").on(table.roomId, table.agentId),
    roomUserUq: uniqueIndex("room_participants_room_user_uq").on(table.roomId, table.userId),
  }),
);

export const roomMembers = pgTable(
  "room_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    role: text("role").notNull().default("member"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    leftAt: timestamp("left_at", { withTimezone: true }),
  },
  (table) => ({
    roomUserUq: uniqueIndex("room_members_room_user_uq").on(table.roomId, table.userId),
    companyUserIdx: index("room_members_company_user_idx").on(table.companyId, table.userId),
    roomIdx: index("room_members_room_idx").on(table.roomId),
  }),
);

export const roomMessages = pgTable(
  "room_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    authorType: text("author_type").notNull(),
    authorUserId: text("author_user_id"),
    authorAgentId: uuid("author_agent_id").references(() => agents.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    roomCreatedIdx: index("room_messages_room_created_idx").on(table.roomId, table.createdAt),
    companyIdx: index("room_messages_company_idx").on(table.companyId),
  }),
);

/** Unanswered recommendation → delayed approval push (claim before send). */
export const roomRecommendationReminders = pgTable(
  "room_recommendation_reminders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    messageId: uuid("message_id")
      .notNull()
      .references(() => roomMessages.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    title: text("title").notNull(),
    remindAt: timestamp("remind_at", { withTimezone: true }).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    messageUq: uniqueIndex("room_recommendation_reminders_message_id_uq").on(table.messageId),
    companyIdx: index("room_recommendation_reminders_company_idx").on(table.companyId),
    dueIdx: index("room_recommendation_reminders_due_idx").on(table.remindAt),
  }),
);

export const proposals = pgTable(
  "proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    roomId: uuid("room_id").references(() => rooms.id, { onDelete: "set null" }),
    source: text("source").notNull().default("conference_room"),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    status: text("status").notNull().default("open"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyStatusIdx: index("proposals_company_status_idx").on(table.companyId, table.status),
    roomIdx: index("proposals_room_idx").on(table.roomId),
  }),
);

export const proposalApprovals = pgTable(
  "proposal_approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => proposals.id, { onDelete: "cascade" }),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    principalType: text("principal_type").notNull().default("user"),
    principalId: text("principal_id").notNull(),
    value: text("value").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    proposalIdx: index("proposal_approvals_proposal_idx").on(table.proposalId),
    companyIdx: index("proposal_approvals_company_idx").on(table.companyId),
  }),
);

export const decisions = pgTable(
  "decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => proposals.id, { onDelete: "restrict" }),
    roomId: uuid("room_id").references(() => rooms.id, { onDelete: "set null" }),
    summary: text("summary").notNull(),
    outcome: text("outcome").notNull().default("approved"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdx: index("decisions_company_idx").on(table.companyId),
    proposalUq: uniqueIndex("decisions_proposal_uq").on(table.proposalId),
    roomIdx: index("decisions_room_idx").on(table.roomId),
  }),
);

export const decisionTimelineEvents = pgTable(
  "decision_timeline_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    decisionId: uuid("decision_id").references(() => decisions.id, { onDelete: "cascade" }),
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => proposals.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    actorType: text("actor_type").notNull().default("user"),
    actorId: text("actor_id"),
    payload: jsonb("payload").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    proposalCreatedIdx: index("decision_timeline_events_proposal_created_idx").on(
      table.proposalId,
      table.createdAt,
    ),
    decisionCreatedIdx: index("decision_timeline_events_decision_created_idx").on(
      table.decisionId,
      table.createdAt,
    ),
    companyIdx: index("decision_timeline_events_company_idx").on(table.companyId),
  }),
);

export const decisionAssignments = pgTable(
  "decision_assignments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    decisionId: uuid("decision_id")
      .notNull()
      .references(() => decisions.id, { onDelete: "cascade" }),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    assigneeAgentId: uuid("assignee_agent_id").references(() => agents.id, { onDelete: "set null" }),
    assignedByUserId: text("assigned_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    decisionIdx: index("decision_assignments_decision_idx").on(table.decisionId),
    issueUq: uniqueIndex("decision_assignments_issue_uq").on(table.issueId),
    companyIdx: index("decision_assignments_company_idx").on(table.companyId),
  }),
);
