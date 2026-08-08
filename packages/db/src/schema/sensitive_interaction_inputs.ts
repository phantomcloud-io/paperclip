import { pgTable, uuid, text, timestamp, index } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * SensitiveInteractionInput — the single durable sink for a one-time
 * authorization secret (e.g. a pasted OAuth code) answered into a
 * `sensitiveResponse` ask_user_questions interaction.
 *
 * The raw pasted value is written here ONLY as an AES-256-GCM blob in
 * `valueEncrypted` (reusing the local-encrypted secrets master key). It is
 * deliberately kept OUT of `issue_thread_interactions.result`, comments, logs,
 * telemetry, and any HTTP response body. Rows are short-lived (`expiresAt`),
 * single-use (hard-deleted on consume), and destroyed on ceremony cancel — the
 * plaintext must never outlive the request that consumes it.
 *
 * Bound to the exact interaction (`interactionId`); `connectionId`/`sessionId`
 * are optional provenance so a cancel can destroy pending codes by session.
 */
export const sensitiveInteractionInputs = pgTable(
  "sensitive_interaction_inputs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    // The interaction this secret is a response to; the binding key for consume.
    interactionId: uuid("interaction_id").notNull(),
    // Optional ceremony provenance (never carries credential bytes).
    connectionId: uuid("connection_id"),
    sessionId: uuid("session_id"),
    // AES-256-GCM blob (encryptEphemeralSecret) — never plaintext.
    valueEncrypted: text("value_encrypted").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    interactionIdx: index("sensitive_interaction_inputs_interaction_idx").on(table.interactionId),
    companySessionIdx: index("sensitive_interaction_inputs_company_session_idx").on(
      table.companyId,
      table.sessionId,
    ),
  }),
);
