import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  companies,
  companyModelProviders,
  createDb,
  providerAuthenticationSessions,
  providerConnections,
} from "./index.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres provider-connections schema tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("provider connections schema", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    // Spinning this up applies every migration in the folder, including 0156 —
    // so a broken 0156 SQL fails here.
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-provider-connections-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("persists a company-default connection and its authentication session round-trip", async () => {
    const [company] = await db
      .insert(companies)
      .values({ name: "Connections Co", issuePrefix: "CON" })
      .returning();

    const [connection] = await db
      .insert(providerConnections)
      .values({
        companyId: company.id,
        ouId: null,
        ownerUserId: "local-board",
        provider: "anthropic",
        authenticationMethod: "oauth",
        status: "pending",
        credentialRef: null,
      })
      .returning();

    expect(connection).toMatchObject({
      companyId: company.id,
      ouId: null,
      ownerUserId: "local-board",
      provider: "anthropic",
      authenticationMethod: "oauth",
      status: "pending",
      secretId: null,
      supersedesId: null,
      revokedAt: null,
    });

    const [session] = await db
      .insert(providerAuthenticationSessions)
      .values({
        connectionId: connection.id,
        companyId: company.id,
        ownerUserId: "local-board",
        provider: "anthropic",
        status: "waiting_for_user",
        completion: "code_entry",
        authorizationUrl: "https://claude.ai/oauth/authorize?x=1",
        authorizationUrlExpiresAt: new Date(Date.now() + 600_000),
      })
      .returning();

    expect(session).toMatchObject({
      connectionId: connection.id,
      companyId: company.id,
      ownerUserId: "local-board",
      provider: "anthropic",
      status: "waiting_for_user",
      completion: "code_entry",
      userCode: null,
      providerRowId: null,
      failureCode: null,
      failureMessage: null,
    });

    // Every field the mobile ProviderSignInSession DTO reads exists on the row.
    const [readBack] = await db
      .select()
      .from(providerAuthenticationSessions)
      .where(eq(providerAuthenticationSessions.id, session.id));
    for (const key of [
      "connectionId",
      "interactionId",
      "issueId",
      "provider",
      "status",
      "completion",
      "authorizationUrl",
      "authorizationUrlExpiresAt",
      "userCode",
      "providerRowId",
      "failureCode",
      "failureMessage",
    ] as const) {
      expect(key in readBack).toBe(true);
    }
  });

  it("enforces one live connection per (company, provider, company-default scope)", async () => {
    const [company] = await db
      .insert(companies)
      .values({ name: "Single Default Co", issuePrefix: "SDC" })
      .returning();

    await db.insert(providerConnections).values({
      companyId: company.id,
      ouId: null,
      ownerUserId: "local-board",
      provider: "openai",
      authenticationMethod: "oauth",
      status: "active",
    });

    // A second live company-default connection for the same provider collides
    // (coalesce(ou_id,'') makes the two nulls equal) — this is the DB-level
    // guarantee behind 409 PROVIDER_ALREADY_CONNECTED.
    await expect(
      db.insert(providerConnections).values({
        companyId: company.id,
        ouId: null,
        ownerUserId: "someone-else",
        provider: "openai",
        authenticationMethod: "oauth",
        status: "pending",
      }),
    ).rejects.toThrow();
  });

  it("frees the scope once the prior connection is revoked (tombstone does not block reconnect)", async () => {
    const [company] = await db
      .insert(companies)
      .values({ name: "Reconnect Co", issuePrefix: "RCC" })
      .returning();

    const [first] = await db
      .insert(providerConnections)
      .values({
        companyId: company.id,
        ouId: null,
        ownerUserId: "local-board",
        provider: "anthropic",
        authenticationMethod: "oauth",
        status: "active",
      })
      .returning();

    // Truthful disconnect retains the row as a REVOKED tombstone.
    await db
      .update(providerConnections)
      .set({ status: "revoked", revokedAt: new Date(), revocationClass: "provider_ttl_only" })
      .where(eq(providerConnections.id, first.id));

    // The revoked tombstone is excluded from the partial unique index, so a
    // fresh connection for the same scope inserts cleanly.
    const [second] = await db
      .insert(providerConnections)
      .values({
        companyId: company.id,
        ouId: null,
        ownerUserId: "local-board",
        provider: "anthropic",
        authenticationMethod: "oauth",
        status: "active",
        supersedesId: first.id,
      })
      .returning();

    expect(second.supersedesId).toBe(first.id);

    const live = await db
      .select()
      .from(providerConnections)
      .where(and(eq(providerConnections.companyId, company.id), eq(providerConnections.status, "active")));
    expect(live).toHaveLength(1);
    expect(live[0].id).toBe(second.id);
  });

  it("links a model-provider projection to its authority connection and enforces one projection per connection", async () => {
    const [company] = await db
      .insert(companies)
      .values({ name: "Projection Co", issuePrefix: "PRJ" })
      .returning();

    const [connection] = await db
      .insert(providerConnections)
      .values({
        companyId: company.id,
        ouId: null,
        ownerUserId: "local-board",
        provider: "anthropic",
        authenticationMethod: "oauth",
        status: "active",
      })
      .returning();

    // The runtime-facing projection carries the explicit link back to the authority.
    const [projection] = await db
      .insert(companyModelProviders)
      .values({
        companyId: company.id,
        provider: "anthropic",
        status: "connected",
        providerConnectionId: connection.id,
      })
      .returning();
    expect(projection.providerConnectionId).toBe(connection.id);

    // A second projection for the SAME connection collides (partial unique index):
    // the idempotency key that keeps attachCredential's upsert unambiguous.
    await expect(
      db.insert(companyModelProviders).values({
        companyId: company.id,
        provider: "anthropic",
        status: "connected",
        providerConnectionId: connection.id,
      }),
    ).rejects.toThrow();

    // Legacy paste-a-key rows (null link) are excluded from the unique index, so
    // multiple null-linked projections coexist without colliding.
    await db.insert(companyModelProviders).values({
      companyId: company.id,
      provider: "openai",
      status: "connected",
      providerConnectionId: null,
    });
    await expect(
      db.insert(companyModelProviders).values({
        companyId: company.id,
        provider: "openai",
        status: "connected",
        providerConnectionId: null,
      }),
    ).resolves.toBeDefined();
  });

  it("isolates scope per company (same provider, different company is not a collision)", async () => {
    const [companyA] = await db
      .insert(companies)
      .values({ name: "Company A", issuePrefix: "CMA" })
      .returning();
    const [companyB] = await db
      .insert(companies)
      .values({ name: "Company B", issuePrefix: "CMB" })
      .returning();

    await db.insert(providerConnections).values({
      companyId: companyA.id,
      ouId: null,
      ownerUserId: "user-a",
      provider: "anthropic",
      authenticationMethod: "oauth",
      status: "active",
    });

    // Same provider + company-default scope, different company — no collision.
    await expect(
      db.insert(providerConnections).values({
        companyId: companyB.id,
        ouId: null,
        ownerUserId: "user-b",
        provider: "anthropic",
        authenticationMethod: "oauth",
        status: "active",
      }),
    ).resolves.toBeDefined();
  });
});
