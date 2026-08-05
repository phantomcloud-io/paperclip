import {
  type AnyPgColumn,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Per-user model store (Person-Private scope, PROXY_USER_MODEL.md).
 *
 * One table, three kinds of row, all scoped to (companyId, userId):
 * - kind "observation": one piece of behavioral evidence with provenance
 *   (status "recorded"). Liberal, cheap, never user-facing.
 * - kind "insight": an evidenced claim about the person
 *   (status "proposed" | "active" | "superseded" | "rejected").
 *   Nothing becomes "active" autonomously; activation always requires the
 *   subject user's explicit approval (see services/user-model.ts).
 * - kind "receipt": a selection receipt recording which insight ids a
 *   compiled context included and which rules excluded the rest
 *   (status "recorded"). Receipts are Person-Private like everything else here.
 *
 * Many rows per (company, user) by design: no unique-per-user constraint
 * (unlike company_user_sidebar_preferences, which this table's keying follows).
 * supersededBy points at the newer revision that replaced an insight.
 */
export const userModelItems = pgTable(
  "user_model_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull(),
    supersededBy: uuid("superseded_by").references((): AnyPgColumn => userModelItems.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    scopeIdx: index("user_model_items_scope_idx").on(
      table.companyId,
      table.userId,
      table.kind,
      table.status,
    ),
  }),
);
