import { and, desc, eq, gt, isNull, lt } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { sensitiveInteractionInputs } from "@paperclipai/db";
import { decryptEphemeralSecret, encryptEphemeralSecret } from "../secrets/local-encrypted-provider.js";

/**
 * The sink for one-time authorization secrets (a pasted OAuth code) answered
 * into a `sensitiveResponse` ask_user_questions interaction. The raw value NEVER
 * touches the interaction result, a comment, a log, telemetry, or an HTTP body —
 * it is encrypted at rest here (AES-256-GCM via the local-encrypted master key),
 * short-lived, single-use, and destroyed on consume/cancel.
 *
 * The service takes a `Db` handle so callers can pass either the pooled `db` or
 * a transaction handle (`tx as unknown as Db`), keeping the sink write atomic
 * with the interaction status flip that produced it — mirroring how other
 * tx-scoped services in this codebase accept the handle.
 */
export function sensitiveInteractionInputService(db: Db) {
  return {
    /**
     * Store the raw value for `interactionId`, replacing any prior row for the
     * same interaction. The plaintext is encrypted before it ever hits a column;
     * the row expires `ttlMs` from now.
     */
    put: async (input: {
      companyId: string;
      interactionId: string;
      connectionId?: string | null;
      sessionId?: string | null;
      value: string;
      ttlMs: number;
    }): Promise<{ id: string }> => {
      // A single interaction has at most one pending secret; supersede any prior.
      await db
        .delete(sensitiveInteractionInputs)
        .where(
          and(
            eq(sensitiveInteractionInputs.companyId, input.companyId),
            eq(sensitiveInteractionInputs.interactionId, input.interactionId),
          ),
        );

      const [row] = await db
        .insert(sensitiveInteractionInputs)
        .values({
          companyId: input.companyId,
          interactionId: input.interactionId,
          connectionId: input.connectionId ?? null,
          sessionId: input.sessionId ?? null,
          valueEncrypted: encryptEphemeralSecret(input.value),
          expiresAt: new Date(Date.now() + input.ttlMs),
        })
        .returning({ id: sensitiveInteractionInputs.id });
      return row;
    },

    /**
     * Atomic single-use read: return the newest unconsumed, unexpired value for
     * (companyId, interactionId) exactly once, hard-deleting the row inside the
     * same transaction. A concurrent second call skips the locked row and gets
     * null; a later sequential call finds the row already gone and gets null.
     */
    consumeOnce: async (input: {
      companyId: string;
      interactionId: string;
    }): Promise<string | null> => {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select({
            id: sensitiveInteractionInputs.id,
            valueEncrypted: sensitiveInteractionInputs.valueEncrypted,
          })
          .from(sensitiveInteractionInputs)
          .where(
            and(
              eq(sensitiveInteractionInputs.companyId, input.companyId),
              eq(sensitiveInteractionInputs.interactionId, input.interactionId),
              isNull(sensitiveInteractionInputs.consumedAt),
              gt(sensitiveInteractionInputs.expiresAt, new Date()),
            ),
          )
          .orderBy(desc(sensitiveInteractionInputs.createdAt))
          .limit(1)
          .for("update", { skipLocked: true });
        if (!row) return null;

        const [deleted] = await tx
          .delete(sensitiveInteractionInputs)
          .where(eq(sensitiveInteractionInputs.id, row.id))
          .returning({ id: sensitiveInteractionInputs.id });
        if (!deleted) return null;

        return decryptEphemeralSecret(row.valueEncrypted);
      });
    },

    /** Hard-delete every pending secret bound to `interactionId`. */
    destroyForInteraction: async (input: {
      companyId: string;
      interactionId: string;
    }): Promise<number> => {
      const deleted = await db
        .delete(sensitiveInteractionInputs)
        .where(
          and(
            eq(sensitiveInteractionInputs.companyId, input.companyId),
            eq(sensitiveInteractionInputs.interactionId, input.interactionId),
          ),
        )
        .returning({ id: sensitiveInteractionInputs.id });
      return deleted.length;
    },

    /** Hard-delete every pending secret recorded against `sessionId`. */
    destroyForSession: async (input: {
      companyId: string;
      sessionId: string;
    }): Promise<number> => {
      const deleted = await db
        .delete(sensitiveInteractionInputs)
        .where(
          and(
            eq(sensitiveInteractionInputs.companyId, input.companyId),
            eq(sensitiveInteractionInputs.sessionId, input.sessionId),
          ),
        )
        .returning({ id: sensitiveInteractionInputs.id });
      return deleted.length;
    },

    /** Sweep rows past their expiry (a background reaper hook). */
    purgeExpired: async (): Promise<number> => {
      const deleted = await db
        .delete(sensitiveInteractionInputs)
        .where(lt(sensitiveInteractionInputs.expiresAt, new Date()))
        .returning({ id: sensitiveInteractionInputs.id });
      return deleted.length;
    },
  };
}
