import { pgTable, uuid, text, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Per-site browser session grants for Proxy Connected Accounts / Access Browser.
 * Lean V1 metadata only — encrypted hydration blobs and Phantom stream gateway
 * are out of scope here. Cross-company reads forbidden at the route layer.
 */
export const browserSessions = pgTable(
  "browser_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    /** Granting user — soft ref, matches company_memberships.principal_id convention. */
    userId: text("user_id").notNull(),
    /** Browser profile principal (HydrationGrant join key). */
    profileId: text("profile_id").notNull(),
    /** Comma-separated site binding ids (HydrationGrant join key). */
    siteBindingIds: text("site_binding_ids").notNull(),
    siteLabel: text("site_label").notNull(),
    host: text("host").notNull(),
    /** Lifecycle: active | revoking | revoked */
    status: text("status").notNull().default("active"),
    contextLabel: text("context_label"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => ({
    companyStatusIdx: index("browser_sessions_company_status_idx").on(table.companyId, table.status),
    companyProfileIdx: index("browser_sessions_company_profile_idx").on(table.companyId, table.profileId),
    companyProfileBindingUq: uniqueIndex("browser_sessions_company_profile_binding_uq").on(
      table.companyId,
      table.profileId,
      table.siteBindingIds,
    ),
  }),
);
