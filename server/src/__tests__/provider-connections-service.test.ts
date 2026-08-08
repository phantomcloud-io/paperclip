import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import { companies, createDb, providerAuthenticationSessions, providerConnections } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { providerConnectionsService } from "../services/provider-connections.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("providerConnectionsService", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof providerConnectionsService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-provider-connections-svc-");
    db = createDb(tempDb.connectionString);
    svc = providerConnectionsService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(providerAuthenticationSessions);
    await db.delete(providerConnections);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const [company] = await db
      .insert(companies)
      .values({ name: "Conn Co", issuePrefix: `C${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}` })
      .returning();
    return company;
  }

  it("creates a pending company-default oauth connection", async () => {
    const company = await seedCompany();
    const conn = await svc.createConnection({
      companyId: company.id,
      ownerUserId: "local-board",
      provider: "anthropic",
    });
    expect(conn).toMatchObject({
      companyId: company.id,
      ouId: null,
      ownerUserId: "local-board",
      provider: "anthropic",
      authenticationMethod: "oauth",
      status: "pending",
    });
  });

  it("rejects an unsupported provider", async () => {
    const company = await seedCompany();
    await expect(
      svc.createConnection({ companyId: company.id, ownerUserId: "u", provider: "google" }),
    ).rejects.toMatchObject({ status: 400, details: { code: "PROVIDER_UNSUPPORTED" } });
  });

  it("refuses a second live connection for the same scope (409 PROVIDER_ALREADY_CONNECTED)", async () => {
    const company = await seedCompany();
    await svc.createConnection({ companyId: company.id, ownerUserId: "local-board", provider: "openai" });
    await expect(
      svc.createConnection({ companyId: company.id, ownerUserId: "someone-else", provider: "openai" }),
    ).rejects.toMatchObject({ status: 409, details: { code: "PROVIDER_ALREADY_CONNECTED" } });
  });

  it("selects completion mode by provider and returns the mobile session DTO shape", async () => {
    const company = await seedCompany();
    const anthropic = await svc.createConnection({
      companyId: company.id,
      ownerUserId: "local-board",
      provider: "anthropic",
    });
    const openai = await svc.createConnection({
      companyId: company.id,
      ownerUserId: "local-board",
      provider: "openai",
    });

    const a = await svc.startAuthenticationSession({
      companyId: company.id,
      ownerUserId: "local-board",
      connectionId: anthropic.id,
    });
    const o = await svc.startAuthenticationSession({
      companyId: company.id,
      ownerUserId: "local-board",
      connectionId: openai.id,
    });

    expect(a.resumed).toBe(false);
    expect(a.session.completion).toBe("code_entry");
    expect(o.session.completion).toBe("device_poll");
    // DTO carries exactly the fields the mobile parses.
    expect(Object.keys(a.session).sort()).toEqual(
      [
        "authorizationUrl",
        "authorizationUrlExpiresAt",
        "completion",
        "connectionId",
        "failureCode",
        "failureMessage",
        "interactionId",
        "issueId",
        "providerRowId",
        "provider",
        "sessionId",
        "status",
        "userCode",
      ].sort(),
    );
    expect(a.session).toMatchObject({
      connectionId: anthropic.id,
      provider: "anthropic",
      status: "starting",
      authorizationUrl: null,
      userCode: null,
      providerRowId: null,
    });
  });

  it("resumes an in-flight session instead of starting a second ceremony", async () => {
    const company = await seedCompany();
    const conn = await svc.createConnection({
      companyId: company.id,
      ownerUserId: "local-board",
      provider: "anthropic",
    });
    const first = await svc.startAuthenticationSession({
      companyId: company.id,
      ownerUserId: "local-board",
      connectionId: conn.id,
    });
    const second = await svc.startAuthenticationSession({
      companyId: company.id,
      ownerUserId: "local-board",
      connectionId: conn.id,
    });
    expect(second.resumed).toBe(true);
    expect(second.session.sessionId).toBe(first.session.sessionId);

    const rows = await db.select().from(providerAuthenticationSessions);
    expect(rows).toHaveLength(1);
  });

  it("forbids starting a session for a connection owned by another user", async () => {
    const company = await seedCompany();
    const conn = await svc.createConnection({
      companyId: company.id,
      ownerUserId: "owner-a",
      provider: "anthropic",
    });
    await expect(
      svc.startAuthenticationSession({
        companyId: company.id,
        ownerUserId: "intruder-b",
        connectionId: conn.id,
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("reads a session by (company, connection) and the newest active session for the caller", async () => {
    const company = await seedCompany();
    const conn = await svc.createConnection({
      companyId: company.id,
      ownerUserId: "local-board",
      provider: "openai",
    });
    const started = await svc.startAuthenticationSession({
      companyId: company.id,
      ownerUserId: "local-board",
      connectionId: conn.id,
    });

    const fetched = await svc.getSession({
      companyId: company.id,
      connectionId: conn.id,
      sessionId: started.session.sessionId,
    });
    expect(fetched?.sessionId).toBe(started.session.sessionId);

    const active = await svc.getActiveSession({ companyId: company.id, ownerUserId: "local-board" });
    expect(active?.sessionId).toBe(started.session.sessionId);

    // Cross-company isolation: another company's caller sees nothing.
    const other = await seedCompany();
    const none = await svc.getActiveSession({ companyId: other.id, ownerUserId: "local-board" });
    expect(none).toBeNull();
  });

  it("cancels race-safely and is idempotent (a late cancel cannot resurrect a completed session)", async () => {
    const company = await seedCompany();
    const conn = await svc.createConnection({
      companyId: company.id,
      ownerUserId: "local-board",
      provider: "anthropic",
    });
    const started = await svc.startAuthenticationSession({
      companyId: company.id,
      ownerUserId: "local-board",
      connectionId: conn.id,
    });

    // Simulate the ceremony completing first (the adapter would do this).
    await db
      .update(providerAuthenticationSessions)
      .set({ status: "succeeded", providerRowId: randomUUID() })
      .where(eq(providerAuthenticationSessions.id, started.session.sessionId));

    // A cancel that lands after completion is a no-op — status stays succeeded.
    const afterCancel = await svc.cancelSession({
      companyId: company.id,
      connectionId: conn.id,
      sessionId: started.session.sessionId,
    });
    expect(afterCancel?.status).toBe("succeeded");

    // Cancelling a still-active session does transition it, and re-cancelling is idempotent.
    const conn2 = await svc.createConnection({
      companyId: company.id,
      ownerUserId: "local-board",
      provider: "openai",
    });
    const s2 = await svc.startAuthenticationSession({
      companyId: company.id,
      ownerUserId: "local-board",
      connectionId: conn2.id,
    });
    const c1 = await svc.cancelSession({
      companyId: company.id,
      connectionId: conn2.id,
      sessionId: s2.session.sessionId,
    });
    expect(c1?.status).toBe("cancelled");
    const c2 = await svc.cancelSession({
      companyId: company.id,
      connectionId: conn2.id,
      sessionId: s2.session.sessionId,
    });
    expect(c2?.status).toBe("cancelled");
  });
});
