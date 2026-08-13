import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  brokerSessionCapabilities,
  companies,
  createDb,
  providerExecutionAuthorizations,
} from "./index.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres broker-session-capabilities schema tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("broker_session_capabilities schema (0166)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  // Spinning this up applies EVERY migration in the folder, including 0166 — so a
  // broken 0166 SQL fails right here (this is the "migration applies cleanly" gate).
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-broker-session-capabilities-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedAuthorization(companyName: string, issuePrefix: string, attemptId = "attempt-1") {
    const [company] = await db
      .insert(companies)
      .values({ name: companyName, issuePrefix })
      .returning();
    const [auth] = await db
      .insert(providerExecutionAuthorizations)
      .values({
        executionId: `exec-${company.id}`,
        attemptId,
        state: "authorized",
        sequence: 1,
        companyId: company.id,
      })
      .returning();
    return { company, auth };
  }

  it("round-trips a capability and applies column defaults (state=active, permitted_*=[])", async () => {
    const { company, auth } = await seedAuthorization("Cap Co", "CAP");

    const [cap] = await db
      .insert(brokerSessionCapabilities)
      .values({
        tokenId: "tok_roundtrip",
        digest: "a".repeat(64), // sha256 hex placeholder — never a real secret
        authorizationId: auth.id,
        companyId: company.id,
        serviceId: "phantom-broker",
        provider: "anthropic",
        runtime: "claude",
        expiresAt: new Date(Date.now() + 600_000),
      })
      .returning();

    expect(cap).toMatchObject({
      tokenId: "tok_roundtrip",
      digest: "a".repeat(64),
      authorizationId: auth.id,
      companyId: company.id,
      serviceId: "phantom-broker",
      provider: "anthropic",
      runtime: "claude",
      permittedModels: [],
      permittedOps: [],
      state: "active",
      revokedAt: null,
    });
    expect(cap.expiresAt).toBeInstanceOf(Date);
    expect(cap.createdAt).toBeInstanceOf(Date);

    // Every column the authorize-request path reads exists on the row.
    const [readBack] = await db
      .select()
      .from(brokerSessionCapabilities)
      .where(eq(brokerSessionCapabilities.tokenId, "tok_roundtrip"));
    for (const key of [
      "tokenId",
      "digest",
      "authorizationId",
      "companyId",
      "serviceId",
      "provider",
      "runtime",
      "permittedModels",
      "permittedOps",
      "state",
      "expiresAt",
      "revokedAt",
      "createdAt",
      "updatedAt",
    ] as const) {
      expect(key in readBack).toBe(true);
    }
  });

  it("enforces ONE capability per authorization (unconditional UNIQUE authorization_id)", async () => {
    const { company, auth } = await seedAuthorization("Unique Co", "UNQ");

    await db.insert(brokerSessionCapabilities).values({
      tokenId: "tok_first",
      digest: "b".repeat(64),
      authorizationId: auth.id,
      companyId: company.id,
      provider: "openai",
      runtime: "codex",
      expiresAt: new Date(Date.now() + 600_000),
    });

    // A second capability bound to the SAME authorization collides — this is the
    // DB-enforced "exactly one capability per authorization" invariant (req #3).
    await expect(
      db.insert(brokerSessionCapabilities).values({
        tokenId: "tok_second",
        digest: "c".repeat(64),
        authorizationId: auth.id,
        companyId: company.id,
        provider: "openai",
        runtime: "codex",
        expiresAt: new Date(Date.now() + 600_000),
      }),
    ).rejects.toThrow();
  });

  it("enforces the authorization_id foreign key (no capability without a real authorization)", async () => {
    const [company] = await db
      .insert(companies)
      .values({ name: "Orphan Co", issuePrefix: "ORP" })
      .returning();

    await expect(
      db.insert(brokerSessionCapabilities).values({
        tokenId: "tok_orphan",
        digest: "d".repeat(64),
        authorizationId: "00000000-0000-0000-0000-000000000000", // no such authorization
        companyId: company.id,
        provider: "anthropic",
        runtime: "claude",
        expiresAt: new Date(Date.now() + 600_000),
      }),
    ).rejects.toThrow();
  });

  it("rejects an out-of-domain state (DB check constraint: active | revoked)", async () => {
    const { company, auth } = await seedAuthorization("State Co", "STC");

    await expect(
      db.insert(brokerSessionCapabilities).values({
        tokenId: "tok_badstate",
        digest: "e".repeat(64),
        authorizationId: auth.id,
        companyId: company.id,
        provider: "anthropic",
        runtime: "claude",
        state: "bogus",
        expiresAt: new Date(Date.now() + 600_000),
      }),
    ).rejects.toThrow();
  });

  it("does NOT let an authorization be deleted out from under its capability (audit-preserving no-action FK)", async () => {
    const { company, auth } = await seedAuthorization("NoAction Co", "NAC");

    await db.insert(brokerSessionCapabilities).values({
      tokenId: "tok_noaction",
      digest: "f".repeat(64),
      authorizationId: auth.id,
      companyId: company.id,
      provider: "anthropic",
      runtime: "claude",
      expiresAt: new Date(Date.now() + 600_000),
    });

    // Deleting just the authorization must fail while a capability references it.
    await expect(
      db.delete(providerExecutionAuthorizations).where(eq(providerExecutionAuthorizations.id, auth.id)),
    ).rejects.toThrow();
  });

  it("tenant offboarding still cleans up: deleting the company cascades away both rows", async () => {
    const { company, auth } = await seedAuthorization("Cascade Co", "CSC");

    await db.insert(brokerSessionCapabilities).values({
      tokenId: "tok_cascade",
      digest: "0".repeat(64),
      authorizationId: auth.id,
      companyId: company.id,
      provider: "anthropic",
      runtime: "claude",
      expiresAt: new Date(Date.now() + 600_000),
    });

    // company cascade removes the authorization AND the capability in one statement;
    // the no-action FK is satisfied at end-of-statement (capability already gone).
    await db.delete(companies).where(eq(companies.id, company.id));

    const capsLeft = await db
      .select()
      .from(brokerSessionCapabilities)
      .where(eq(brokerSessionCapabilities.tokenId, "tok_cascade"));
    expect(capsLeft).toHaveLength(0);
    const authsLeft = await db
      .select()
      .from(providerExecutionAuthorizations)
      .where(eq(providerExecutionAuthorizations.id, auth.id));
    expect(authsLeft).toHaveLength(0);
  });
});
