import { lt } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { providerResolutionJtis } from "@paperclipai/db";

/**
 * provider-resolution-jtis — the short-TTL replay-prevention store for the
 * execution-bound provider-credential resolve endpoint. It records the `jti` of
 * every assertion that has been consumed so the SAME assertion (and any jti
 * substituted across executions) can never be replayed.
 *
 * jti BOOKKEEPING ONLY — never plaintext credential bytes.
 */

export type RecordJtiInput = {
  jti: string;
  executionId: string;
  /** The assertion's exp — the row is safe to purge once this is in the past. */
  expiresAt: Date;
};

export type RecordJtiResult =
  | { accepted: true }
  /** The jti was already seen — a replay (or cross-execution substitution). */
  | { accepted: false; reason: "replay" };

export function providerResolutionJtiStore(db: Db) {
  return {
    /**
     * Atomically claim the jti. Uses `INSERT ... ON CONFLICT (jti) DO NOTHING`:
     * a first use inserts and returns `accepted:true`; ANY re-use of the jti
     * (same execution replay OR a jti substituted onto a different execution)
     * conflicts on the primary key and returns `accepted:false` — fail closed.
     */
    async record(input: RecordJtiInput): Promise<RecordJtiResult> {
      const inserted = await db
        .insert(providerResolutionJtis)
        .values({
          jti: input.jti,
          executionId: input.executionId,
          expiresAt: input.expiresAt,
        })
        .onConflictDoNothing({ target: providerResolutionJtis.jti })
        .returning({ jti: providerResolutionJtis.jti });
      if (inserted.length === 0) return { accepted: false, reason: "replay" };
      return { accepted: true };
    },

    /** Purge expired jti bookkeeping rows. Safe to call opportunistically. */
    async purgeExpired(now: Date = new Date()): Promise<number> {
      const deleted = await db
        .delete(providerResolutionJtis)
        .where(lt(providerResolutionJtis.expiresAt, now))
        .returning({ jti: providerResolutionJtis.jti });
      return deleted.length;
    },
  };
}

export type ProviderResolutionJtiStore = ReturnType<typeof providerResolutionJtiStore>;
