import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, browserSessions, companies, companyMemberships, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const attemptPhantomBrowserProfileRevoke = vi.hoisted(() =>
  vi.fn(async () => ({
    ok: true as const,
    profileId: "profile-from-row",
    customerId: 1,
    revoked: true as const,
    supervisorSessionStopped: false,
  })),
);

const attemptPhantomLiveSessionsList = vi.hoisted(() =>
  vi.fn(async () => ({
    ok: false as const,
    reason: "phantom_not_configured" as const,
  })),
);

vi.mock("../services/phantom-browser-profile-revoke.js", () => ({
  attemptPhantomBrowserProfileRevoke,
}));

vi.mock("../services/phantom-browser-live-sessions.js", () => ({
  attemptPhantomLiveSessionsList,
}));

vi.setConfig({ testTimeout: 20_000 });

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

function boardActor(input: { userId: string; companyIds: string[] }): Express.Request["actor"] {
  return {
    type: "board",
    userId: input.userId,
    companyIds: input.companyIds,
    source: "session",
    isInstanceAdmin: false,
    memberships: input.companyIds.map((companyId) => ({
      companyId,
      status: "active",
      membershipRole: "owner",
    })),
  };
}

async function createApp(db: Db, actor: Express.Request["actor"]) {
  const { browserSessionRoutes } = await import("../routes/browser-sessions.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", browserSessionRoutes(db));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message ?? "Internal server error" });
  });
  return app;
}

async function seedCompany(db: Db, label: string) {
  return db
    .insert(companies)
    .values({
      name: `Browser Session ${label}`,
      issuePrefix: `BS${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    })
    .returning()
    .then((rows) => rows[0]!);
}

async function seedMembership(db: Db, companyId: string, userId: string) {
  await db.insert(companyMemberships).values({
    companyId,
    principalType: "user",
    principalId: userId,
    status: "active",
    membershipRole: "owner",
  });
}

describeEmbeddedPostgres("browser session grant-store routes", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-browser-sessions-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    attemptPhantomBrowserProfileRevoke.mockClear();
    attemptPhantomLiveSessionsList.mockClear();
    attemptPhantomLiveSessionsList.mockResolvedValue({
      ok: false as const,
      reason: "phantom_not_configured" as const,
    });
    await db.delete(browserSessions);
    await db.delete(companyMemberships);
    await db.delete(activityLog);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  it("lists, upserts, revokes, and blocks cross-company access", async () => {
    const companyA = await seedCompany(db, "A");
    const companyB = await seedCompany(db, "B");
    const userA = `user-${randomUUID()}`;
    const userB = `user-${randomUUID()}`;
    await seedMembership(db, companyA.id, userA);
    await seedMembership(db, companyB.id, userB);

    const appA = await createApp(db, boardActor({ userId: userA, companyIds: [companyA.id] }));
    const appB = await createApp(db, boardActor({ userId: userB, companyIds: [companyB.id] }));

    const createRes = await request(appA).post("/api/browser-sessions").send({
      companyId: companyA.id,
      profileId: "profile-demo",
      siteBindingIds: ["site-legalzoom"],
      siteLabel: "LegalZoom",
      host: "legalzoom.com",
      contextLabel: "LLC formation",
    });
    expect(createRes.status).toBe(201);
    expect(createRes.body.siteLabel).toBe("LegalZoom");
    const sessionId = createRes.body.id as string;

    const listRes = await request(appA).get(`/api/browser-sessions?companyId=${companyA.id}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(1);

    const lookupRes = await request(appA).get(
      `/api/browser-sessions?companyId=${companyA.id}&siteLabel=LegalZoom`,
    );
    expect(lookupRes.status).toBe(200);
    expect(lookupRes.body[0]?.id).toBe(sessionId);

    const crossList = await request(appB).get(`/api/browser-sessions?companyId=${companyA.id}`);
    expect(crossList.status).toBe(403);

    const upsertRes = await request(appA).post("/api/browser-sessions").send({
      companyId: companyA.id,
      profileId: "profile-demo",
      siteBindingIds: ["site-legalzoom"],
      siteLabel: "LegalZoom LLC",
      host: "legalzoom.com",
    });
    expect(upsertRes.status).toBe(201);
    expect(upsertRes.body.id).toBe(sessionId);
    expect(upsertRes.body.siteLabel).toBe("LegalZoom LLC");

    const revokeRes = await request(appA).post(`/api/browser-sessions/${sessionId}/revoke`);
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.status).toBe("revoked");

    const afterRevoke = await request(appA).get(`/api/browser-sessions?companyId=${companyA.id}`);
    expect(afterRevoke.body).toEqual([]);
  });

  it("mints viewer with null streamUrl when Phantom is not configured", async () => {
    const company = await seedCompany(db, "Viewer");
    const userId = `user-${randomUUID()}`;
    await seedMembership(db, company.id, userId);
    const app = await createApp(db, boardActor({ userId, companyIds: [company.id] }));

    const createRes = await request(app).post("/api/browser-sessions").send({
      companyId: company.id,
      profileId: "profile-demo",
      siteBindingIds: ["site-delta"],
      siteLabel: "Delta",
      host: "delta.com",
    });
    expect(createRes.status).toBe(201);
    const sessionId = createRes.body.id as string;

    const viewerRes = await request(app)
      .post(`/api/browser-sessions/${sessionId}/viewer`)
      .send({ companyId: company.id });
    expect(viewerRes.status).toBe(200);
    expect(viewerRes.body.streamUrl).toBeNull();
    expect(viewerRes.body.status).toBe("unavailable");
    expect(typeof viewerRes.body.reason).toBe("string");
  });

  it("HTTP stream probe returns 503 when Phantom is not configured", async () => {
    const company = await seedCompany(db, "Stream");
    const userId = `user-${randomUUID()}`;
    await seedMembership(db, company.id, userId);
    const app = await createApp(db, boardActor({ userId, companyIds: [company.id] }));

    const streamRes = await request(app).get(
      "/api/browser-sessions/viewer/relay-token-xyz/stream",
    );
    expect(streamRes.status).toBe(503);
    expect(streamRes.body.error).toBe("stream_not_ready");
    expect(streamRes.body.relayToken).toBe("relay-to");
    expect(JSON.stringify(streamRes.body)).not.toMatch(/phantom\.|wss:\/\//i);
  });

  it("revoke-profile clears all sessions for a profile", async () => {
    const company = await seedCompany(db, "Profile");
    const userId = `user-${randomUUID()}`;
    await seedMembership(db, company.id, userId);
    const app = await createApp(db, boardActor({ userId, companyIds: [company.id] }));

    for (const site of [
      { label: "Delta", host: "delta.com", binding: "site-delta" },
      { label: "Notion", host: "notion.so", binding: "site-notion" },
    ]) {
      const res = await request(app).post("/api/browser-sessions").send({
        companyId: company.id,
        profileId: "profile-demo",
        siteBindingIds: [site.binding],
        siteLabel: site.label,
        host: site.host,
      });
      expect(res.status).toBe(201);
    }

    const revokeAll = await request(app).post("/api/browser-sessions/revoke-profile").send({
      companyId: company.id,
      profileId: "profile-demo",
    });
    expect(revokeAll.status).toBe(200);
    expect(revokeAll.body.revokedCount).toBe(2);

    const list = await request(app).get(`/api/browser-sessions?companyId=${company.id}`);
    expect(list.body).toEqual([]);
  });

  it("nest-profile-revoke rejects client-supplied profileId without sessionId (Nest not called)", async () => {
    const company = await seedCompany(db, "NestRevokeNeg");
    const userId = `user-${randomUUID()}`;
    await seedMembership(db, company.id, userId);
    const app = await createApp(db, boardActor({ userId, companyIds: [company.id] }));

    const res = await request(app).post("/api/browser-sessions/nest-profile-revoke").send({
      companyId: company.id,
      profileId: "arbitrary-attacker-profile",
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/sessionId/i);
    expect(attemptPhantomBrowserProfileRevoke).not.toHaveBeenCalled();
  });

  it("nest-profile-revoke binds Nest target to grant-store row.profileId", async () => {
    const company = await seedCompany(db, "NestRevokeOk");
    const userId = `user-${randomUUID()}`;
    await seedMembership(db, company.id, userId);
    const app = await createApp(db, boardActor({ userId, companyIds: [company.id] }));

    const createRes = await request(app).post("/api/browser-sessions").send({
      companyId: company.id,
      profileId: "profile-owned-by-session",
      siteBindingIds: ["site-owned"],
      siteLabel: "Owned",
      host: "owned.example",
    });
    expect(createRes.status).toBe(201);
    const sessionId = createRes.body.id as string;

    attemptPhantomBrowserProfileRevoke.mockResolvedValueOnce({
      ok: true as const,
      profileId: "profile-owned-by-session",
      customerId: 9,
      revoked: true as const,
      blobDeleted: true,
      supervisorSessionStopped: false,
    });

    const res = await request(app).post("/api/browser-sessions/nest-profile-revoke").send({
      sessionId,
      // Client-supplied profileId must not become the Nest target.
      profileId: "arbitrary-attacker-profile",
      companyId: company.id,
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("revoked");
    expect(res.body.profileId).toBe("profile-owned-by-session");
    expect(res.body.sessionId).toBe(sessionId);
    expect(attemptPhantomBrowserProfileRevoke).toHaveBeenCalledTimes(1);
    expect(attemptPhantomBrowserProfileRevoke).toHaveBeenCalledWith({
      db,
      profileId: "profile-owned-by-session",
    });
  });

  it("nest-profile-revoke returns 403 for cross-company sessionId (Nest not called)", async () => {
    const companyA = await seedCompany(db, "NestA");
    const companyB = await seedCompany(db, "NestB");
    const userA = `user-${randomUUID()}`;
    const userB = `user-${randomUUID()}`;
    await seedMembership(db, companyA.id, userA);
    await seedMembership(db, companyB.id, userB);

    const appA = await createApp(db, boardActor({ userId: userA, companyIds: [companyA.id] }));
    const appB = await createApp(db, boardActor({ userId: userB, companyIds: [companyB.id] }));

    const createRes = await request(appA).post("/api/browser-sessions").send({
      companyId: companyA.id,
      profileId: "profile-a-only",
      siteBindingIds: ["site-a"],
      siteLabel: "A",
      host: "a.example",
    });
    expect(createRes.status).toBe(201);

    const res = await request(appB).post("/api/browser-sessions/nest-profile-revoke").send({
      sessionId: createRes.body.id,
      profileId: "profile-a-only",
    });
    expect(res.status).toBe(403);
    expect(attemptPhantomBrowserProfileRevoke).not.toHaveBeenCalled();
  });

  it("live inventory skips when Phantom not configured (empty sessions)", async () => {
    const company = await seedCompany(db, "LiveSkip");
    const userId = `user-${randomUUID()}`;
    await seedMembership(db, company.id, userId);
    const app = await createApp(db, boardActor({ userId, companyIds: [company.id] }));

    const res = await request(app).get(`/api/browser-sessions/live?companyId=${company.id}`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("skipped");
    expect(res.body.reason).toBe("phantom_not_configured");
    expect(res.body.sessions).toEqual([]);
    expect(typeof res.body.listedAt).toBe("string");
    expect(attemptPhantomLiveSessionsList).toHaveBeenCalledTimes(1);
  });

  it("live inventory returns Nest sessions and blocks cross-company", async () => {
    const companyA = await seedCompany(db, "LiveA");
    const companyB = await seedCompany(db, "LiveB");
    const userA = `user-${randomUUID()}`;
    const userB = `user-${randomUUID()}`;
    await seedMembership(db, companyA.id, userA);
    await seedMembership(db, companyB.id, userB);

    const appA = await createApp(db, boardActor({ userId: userA, companyIds: [companyA.id] }));
    const appB = await createApp(db, boardActor({ userId: userB, companyIds: [companyB.id] }));

    attemptPhantomLiveSessionsList.mockResolvedValueOnce({
      ok: true as const,
      listedAt: "2026-08-01T12:00:00.000Z",
      sessions: [
        {
          logicalSessionId: "sess-1",
          profileId: "default-v1",
          status: "ACTIVE" as const,
          startedAt: "2026-08-01T11:00:00.000Z",
          lastActivityAt: "2026-08-01T11:30:00.000Z",
          viewerConnected: true,
          agentAttached: false,
          runtimeId: "42",
          source: "supervisor" as const,
        },
      ],
    });

    const ok = await request(appA).get(
      `/api/browser-sessions/live?companyId=${companyA.id}&profileId=default-v1`,
    );
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe("ok");
    expect(ok.body.sessions).toHaveLength(1);
    expect(ok.body.sessions[0].logicalSessionId).toBe("sess-1");
    expect(ok.body.sessions[0].source).toBe("supervisor");
    expect(attemptPhantomLiveSessionsList).toHaveBeenCalledWith({
      db,
      profileId: "default-v1",
      siteBindingId: undefined,
    });

    const cross = await request(appB).get(`/api/browser-sessions/live?companyId=${companyA.id}`);
    expect(cross.status).toBe(403);
  });

  it("live inventory fail-closed on Nest error (no silent local fallback)", async () => {
    const company = await seedCompany(db, "LiveFail");
    const userId = `user-${randomUUID()}`;
    await seedMembership(db, company.id, userId);
    const app = await createApp(db, boardActor({ userId, companyIds: [company.id] }));

    attemptPhantomLiveSessionsList.mockResolvedValueOnce({
      ok: false as const,
      reason: "phantom_live_sessions_error" as const,
      detail: "supervisor unreachable",
      status: 503,
    });

    const res = await request(app).get(`/api/browser-sessions/live?companyId=${company.id}`);
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/supervisor unreachable|live sessions/i);
  });
});
