import { pgTable, uuid, text, timestamp, index } from "drizzle-orm/pg-core";
import { providerConnections } from "./provider_connections.js";

/**
 * ApplicationAuthenticationSession — one in-flight "Sign in with <provider>"
 * ceremony attempt against a ProviderConnection. Ordinary lifecycle state
 * (status transitions, timestamps) mutates in place; a reauth/rotation makes a
 * new connection with `supersedesId`, not a new row per status change.
 *
 * The column set backs the mobile `ProviderSignInSession` DTO verbatim, so the
 * wire status strings are exactly what the client parses:
 *   starting | waiting_for_url | waiting_for_user | finalizing
 *          | succeeded | cancelled | expired | failed
 *
 * `completion` (code_entry | device_poll) is the only per-provider difference;
 * device_poll carries a `userCode`, code_entry an `interactionId` to answer
 * through. companyId/ownerUserId are denormalized off the connection so the
 * "newest non-terminal session for the caller" resume query is a single-table,
 * tenancy-scoped index scan.
 *
 * No PKCE verifier / credential column: in the CLI-adapter model the provider
 * CLI owns the OAuth secret exchange, and the sensitive pasted code rides the
 * bound respond channel into CLI stdin — never this row.
 */
export const providerAuthenticationSessions = pgTable(
  "provider_authentication_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => providerConnections.id, { onDelete: "cascade" }),
    // Denormalized from the connection for tenancy-scoped resume queries.
    companyId: uuid("company_id").notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    provider: text("provider").notNull(),
    // starting|waiting_for_url|waiting_for_user|finalizing|succeeded|cancelled|expired|failed
    status: text("status").notNull().default("starting"),
    // code_entry | device_poll
    completion: text("completion").notNull(),
    // The ceremony interaction (code_entry answers channel); minted by the agent.
    interactionId: uuid("interaction_id"),
    issueId: uuid("issue_id"),
    authorizationUrl: text("authorization_url"),
    authorizationUrlExpiresAt: timestamp("authorization_url_expires_at", { withTimezone: true }),
    // device_poll only: the code the user enters AT the provider.
    userCode: text("user_code"),
    // The model-providers list row surfaced on success (what the UI shows).
    providerRowId: uuid("provider_row_id"),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    connectionIdx: index("provider_auth_sessions_connection_idx").on(table.connectionId),
    // Resume-on-mount: newest non-terminal session for the authenticated caller.
    companyOwnerStatusIdx: index("provider_auth_sessions_company_owner_status_idx").on(
      table.companyId,
      table.ownerUserId,
      table.status,
    ),
  }),
);
