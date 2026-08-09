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
import { projects } from "./projects.js";
import { rooms, roomMessages } from "./rooms.js";
import { agents } from "./agents.js";
import { issues } from "./issues.js";

/** Trust tier for a piece of commitment evidence. Worker self-reports enter
 * as unverified_worker_claim and are NEVER promoted without independent
 * verification (CommitmentRecord design, founder-locked). */
export type CommitmentEvidenceTier =
  | "verified_result"
  | "likely_finding"
  | "unverified_worker_claim"
  | "blocker";

export type CommitmentEvidenceRef = {
  /** What kind of durable object this points at (run, issue, interaction, message, commit_claim, ...). */
  refType: string;
  refId: string;
  tier: CommitmentEvidenceTier;
  /** Short factual label, never prose synthesis. */
  label?: string;
  at: string;
};

/** Where the conversation resumes and what context is reconstructed there.
 * The record OWNS the return address (founder requirement, 2026-08-09). */
export type CommitmentReturnAddress = {
  roomId: string;
  originMessageId: string;
  /** Founder's request words, capped; the briefing's context layer seed. */
  requestExcerpt: string;
};

/**
 * The spine between what Proxy promised and what actually happened.
 * One record per commitment, many linked work objects. Links, never copies.
 * P1 is observe-only: rows are written alongside existing machinery and
 * nothing consumes them yet.
 */
export const commitmentRecords = pgTable(
  "commitment_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    /** Dedup key for the creating seam (e.g. "delegation:<originMessageId>"). */
    idempotencyKey: text("idempotency_key").notNull(),
    originRoomId: uuid("origin_room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    originMessageId: uuid("origin_message_id")
      .notNull()
      .references(() => roomMessages.id, { onDelete: "cascade" }),
    requestExcerpt: text("request_excerpt").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    executorAgentId: uuid("executor_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    executorRole: text("executor_role"),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    resourceScope: text("resource_scope"),
    recommendationMessageId: uuid("recommendation_message_id").references(() => roomMessages.id, {
      onDelete: "set null",
    }),
    issueId: uuid("issue_id").references(() => issues.id, { onDelete: "set null" }),
    runIds: jsonb("run_ids").$type<string[]>().notNull().default([]),
    interactionIds: jsonb("interaction_ids").$type<string[]>().notNull().default([]),
    evidence: jsonb("evidence").$type<CommitmentEvidenceRef[]>().notNull().default([]),
    completionState: text("completion_state").notNull().default("promised"),
    deliveryState: text("delivery_state").notNull().default("undelivered"),
    // Deliberately no FK: interactions live in a hot table and the spine must
    // survive interaction pruning; referential reads go through interactionIds.
    dispositionInteractionId: uuid("disposition_interaction_id"),
    returnAddress: jsonb("return_address").$type<CommitmentReturnAddress>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    idempotencyUq: uniqueIndex("commitment_records_idempotency_uq").on(table.idempotencyKey),
    companyIdx: index("commitment_records_company_idx").on(table.companyId),
    issueIdx: index("commitment_records_issue_idx").on(table.issueId),
    deliveryIdx: index("commitment_records_delivery_idx").on(
      table.companyId,
      table.deliveryState,
    ),
  }),
);
