import { pgTable, uuid, text, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { projects } from "./projects.js";

/**
 * Cross-company project sharing grant ("bring your own Proxy" model, see
 * docs/SHARED_PROJECTS.md in proxy-mobile). Deliberately NOT reusing
 * project_memberships, which is an intra-company (project owner's own
 * company) membership table -- this table is the opt-in for a *different*
 * company's user to read/write a project they don't own.
 *
 * Narrow by design: this table (+ the one authorization.ts check it backs)
 * is the entire cross-company surface. Workspace files, agent
 * assignability, trust presets, and company knowledge stay hard-denied
 * across companies regardless of a grant here.
 */
export const projectCompanyGrants = pgTable(
  "project_company_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    /** The collaborating company -- NOT the project's owner company. */
    grantedToCompanyId: uuid("granted_to_company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** Soft ref, no FK -- matches company_memberships.principal_id convention (packages/db/src/schema/company_memberships.ts). */
    userId: text("user_id").notNull(),
    role: text("role").notNull().default("collaborator"),
    status: text("status").notNull().default("pending"),
    invitedByUserId: text("invited_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => ({
    // The authorization.ts hot path: "does grantedToCompanyId have an active grant on projectId."
    projectCompanyStatusIdx: index("project_company_grants_project_company_status_idx").on(
      table.projectId,
      table.grantedToCompanyId,
      table.status,
    ),
    companyUserIdx: index("project_company_grants_company_user_idx").on(table.grantedToCompanyId, table.userId),
    projectCompanyUserUq: uniqueIndex("project_company_grants_project_company_user_uq").on(
      table.projectId,
      table.grantedToCompanyId,
      table.userId,
    ),
  }),
);
