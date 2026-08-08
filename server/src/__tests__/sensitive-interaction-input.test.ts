import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, sensitiveInteractionInputs } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { sensitiveInteractionInputService } from "../services/sensitive-interaction-inputs.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("sensitiveInteractionInputService", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof sensitiveInteractionInputService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-sensitive-interaction-input-");
    db = createDb(tempDb.connectionString);
    svc = sensitiveInteractionInputService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(sensitiveInteractionInputs);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const [company] = await db
      .insert(companies)
      .values({ name: "Sink Co", issuePrefix: `S${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}` })
      .returning();
    return company;
  }

  it("stores the value encrypted (never as plaintext) and consumes it exactly once", async () => {
    const company = await seedCompany();
    const interactionId = randomUUID();
    const secret = "SECRET-CODE-123";

    await svc.put({ companyId: company.id, interactionId, value: secret, ttlMs: 60_000 });

    // At-rest invariant: the stored column is an AES blob, not the plaintext.
    const [stored] = await db
      .select()
      .from(sensitiveInteractionInputs)
      .where(eq(sensitiveInteractionInputs.interactionId, interactionId));
    expect(stored.valueEncrypted).not.toContain(secret);
    expect(stored.valueEncrypted.length).toBeGreaterThan(secret.length);

    // Single-use: first consume returns the exact plaintext...
    const first = await svc.consumeOnce({ companyId: company.id, interactionId });
    expect(first).toBe(secret);

    // ...and the row is hard-destroyed, so a second consume returns null.
    const second = await svc.consumeOnce({ companyId: company.id, interactionId });
    expect(second).toBeNull();

    const remaining = await db
      .select()
      .from(sensitiveInteractionInputs)
      .where(eq(sensitiveInteractionInputs.interactionId, interactionId));
    expect(remaining).toHaveLength(0);
  });

  it("replaces any prior row for the same interaction on put", async () => {
    const company = await seedCompany();
    const interactionId = randomUUID();

    await svc.put({ companyId: company.id, interactionId, value: "old", ttlMs: 60_000 });
    await svc.put({ companyId: company.id, interactionId, value: "new", ttlMs: 60_000 });

    const rows = await db
      .select()
      .from(sensitiveInteractionInputs)
      .where(eq(sensitiveInteractionInputs.interactionId, interactionId));
    expect(rows).toHaveLength(1);

    const consumed = await svc.consumeOnce({ companyId: company.id, interactionId });
    expect(consumed).toBe("new");
  });

  it("does not return an expired row", async () => {
    const company = await seedCompany();
    const interactionId = randomUUID();

    await svc.put({ companyId: company.id, interactionId, value: "stale", ttlMs: 60_000 });
    // Force the row past its expiry.
    await db
      .update(sensitiveInteractionInputs)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sensitiveInteractionInputs.interactionId, interactionId));

    const consumed = await svc.consumeOnce({ companyId: company.id, interactionId });
    expect(consumed).toBeNull();
  });

  it("hard-deletes matching rows via destroyForInteraction", async () => {
    const company = await seedCompany();
    const interactionId = randomUUID();

    await svc.put({ companyId: company.id, interactionId, value: "boom", ttlMs: 60_000 });
    const destroyed = await svc.destroyForInteraction({ companyId: company.id, interactionId });
    expect(destroyed).toBe(1);

    const consumed = await svc.consumeOnce({ companyId: company.id, interactionId });
    expect(consumed).toBeNull();
    const rows = await db
      .select()
      .from(sensitiveInteractionInputs)
      .where(eq(sensitiveInteractionInputs.interactionId, interactionId));
    expect(rows).toHaveLength(0);
  });

  it("hard-deletes matching rows via destroyForSession", async () => {
    const company = await seedCompany();
    const sessionId = randomUUID();
    const interactionId = randomUUID();
    const otherInteractionId = randomUUID();

    await svc.put({ companyId: company.id, interactionId, sessionId, value: "s1", ttlMs: 60_000 });
    await svc.put({
      companyId: company.id,
      interactionId: otherInteractionId,
      sessionId,
      value: "s2",
      ttlMs: 60_000,
    });

    const destroyed = await svc.destroyForSession({ companyId: company.id, sessionId });
    expect(destroyed).toBe(2);

    const rows = await db
      .select()
      .from(sensitiveInteractionInputs)
      .where(eq(sensitiveInteractionInputs.sessionId, sessionId));
    expect(rows).toHaveLength(0);
  });

  it("isolates by company: another company's caller cannot consume or destroy", async () => {
    const companyA = await seedCompany();
    const companyB = await seedCompany();
    const interactionId = randomUUID();

    await svc.put({ companyId: companyA.id, interactionId, value: "A-only", ttlMs: 60_000 });

    expect(await svc.consumeOnce({ companyId: companyB.id, interactionId })).toBeNull();
    expect(await svc.destroyForInteraction({ companyId: companyB.id, interactionId })).toBe(0);
    // The rightful owner still gets it.
    expect(await svc.consumeOnce({ companyId: companyA.id, interactionId })).toBe("A-only");
  });

  it("purges rows past their expiry", async () => {
    const company = await seedCompany();
    const liveId = randomUUID();
    const deadId = randomUUID();

    await svc.put({ companyId: company.id, interactionId: liveId, value: "live", ttlMs: 60_000 });
    await svc.put({ companyId: company.id, interactionId: deadId, value: "dead", ttlMs: 60_000 });
    await db
      .update(sensitiveInteractionInputs)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sensitiveInteractionInputs.interactionId, deadId));

    const purged = await svc.purgeExpired();
    expect(purged).toBe(1);

    const survivors = await db
      .select()
      .from(sensitiveInteractionInputs)
      .where(and(eq(sensitiveInteractionInputs.companyId, company.id)));
    expect(survivors).toHaveLength(1);
    expect(survivors[0].interactionId).toBe(liveId);
  });
});
