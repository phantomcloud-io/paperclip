import { pgTable, text, timestamp, index } from "drizzle-orm/pg-core";

/**
 * ProviderResolutionJti — the short-TTL replay-prevention store for the
 * execution-bound provider-credential resolve endpoint. It records the `jti` of
 * every Phantom-minted resolution assertion that has been seen, so the SAME
 * assertion can never be replayed and a `jti` can never be substituted across
 * executions.
 *
 * This is jti BOOKKEEPING ONLY — it never holds plaintext credential bytes. The
 * `jti` is the assertion's unique id (unique PK); `execution_id` binds the jti
 * to the one execution it was minted for (a jti seen with a different
 * execution_id is a cross-execution substitution and is rejected — though the
 * unique PK already rejects any reuse). `expires_at = assertion.exp`; rows are
 * purgeable once expired (the assertion is worthless past its exp anyway).
 */
export const providerResolutionJtis = pgTable(
  "provider_resolution_jtis",
  {
    // The assertion's unique id. PRIMARY KEY: any second insert of the same jti
    // conflicts, which is exactly the replay signal.
    jti: text("jti").primaryKey(),
    // The execution the jti was minted for (binds jti <-> execution).
    executionId: text("execution_id").notNull(),
    // The assertion's exp; the row is safe to purge once this is in the past.
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    expiresIdx: index("provider_resolution_jtis_expires_idx").on(table.expiresAt),
  }),
);
