import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { activityLog, agents, authUsers, companies, companyMemberships, createDb, instanceSettings, projectCompanyGrants, projects, roomMembers, roomParticipants, rooms } from "@paperclipai/db";
import { createCompanySearchRateLimiter } from "../services/company-search-rate-limit.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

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

/** Matches middleware/auth.ts's deploymentMode: "local_trusted" actor shape -- no companyIds field at all. */
function localImplicitActor(): Express.Request["actor"] {
  return {
    type: "board",
    userId: "local-board",
    source: "local_implicit",
    isInstanceAdmin: true,
  };
}

async function createApp(
  db: Db,
  actor: Express.Request["actor"],
  routeOpts: Parameters<typeof import("../routes/project-company-grants.js").projectCompanyGrantRoutes>[1] = {},
) {
  const { projectCompanyGrantRoutes } = await import("../routes/project-company-grants.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", projectCompanyGrantRoutes(db, routeOpts));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message ?? "Internal server error" });
  });
  return app;
}

async function seedCompany(db: Db, label: string) {
  return db
    .insert(companies)
    .values({
      name: `Grant Write ${label}`,
      issuePrefix: `GW${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    })
    .returning()
    .then((rows) => rows[0]!);
}

async function seedProject(db: Db, companyId: string, label: string) {
  return db
    .insert(projects)
    .values({ companyId, name: `Project ${label} ${randomUUID()}` })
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

async function seedAuthUser(db: Db, input: { id: string; email: string; name?: string }) {
  await db.insert(authUsers).values({
    id: input.id,
    name: input.name ?? input.id,
    email: input.email,
    emailVerified: true,
    image: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

async function setCrossCompanyProjectRoomsEnabled(db: Db, enabled: boolean) {
  const now = new Date();
  const existing = await db.select().from(instanceSettings).then((rows) => rows[0] ?? null);
  if (existing) {
    const experimental = {
      ...((existing.experimental as Record<string, unknown> | null) ?? {}),
      enableCrossCompanyProjectRooms: enabled,
    };
    await db
      .update(instanceSettings)
      .set({ experimental, updatedAt: now })
      .where(eq(instanceSettings.id, existing.id));
    return;
  }
  await db.insert(instanceSettings).values({
    singletonKey: "default",
    general: {},
    experimental: { enableCrossCompanyProjectRooms: enabled },
    createdAt: now,
    updatedAt: now,
  });
}

async function seedCeo(db: Db, companyId: string) {
  await db.insert(agents).values({
    companyId,
    name: "Proxy",
    role: "ceo",
    status: "active",
  });
}

describeEmbeddedPostgres("project-company grant write APIs", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-project-grant-writes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(projectCompanyGrants);
    await db.delete(companyMemberships);
    await db.delete(roomParticipants);
    await db.delete(roomMembers);
    await db.delete(rooms);
    await db.delete(agents);
    await db.delete(projects);
    await db.delete(activityLog);
    await db.delete(companies);
    await db.delete(authUsers);
    await db.delete(instanceSettings);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  it("owner invites → active grant; collaborator listed on connections", async () => {
    const ownerCompany = await seedCompany(db, "Owner");
    const collabCompany = await seedCompany(db, "Collab");
    const ownerUserId = `owner-${randomUUID()}`;
    const collabUserId = `collab-${randomUUID()}`;
    await seedMembership(db, ownerCompany.id, ownerUserId);
    await seedMembership(db, collabCompany.id, collabUserId);
    const project = await seedProject(db, ownerCompany.id, "Shared");

    const ownerApp = await createApp(db, boardActor({ userId: ownerUserId, companyIds: [ownerCompany.id] }));
    const inviteRes = await request(ownerApp)
      .post(`/api/projects/${project.id}/grants`)
      .send({ userId: collabUserId, companyId: collabCompany.id });

    expect(inviteRes.status).toBe(201);
    expect(inviteRes.body.status).toBe("active");
    expect(inviteRes.body.grantedToCompanyId).toBe(collabCompany.id);

    const listRes = await request(ownerApp).get(`/api/projects/${project.id}/grants`);
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(1);

    const connRes = await request(ownerApp).get(`/api/companies/${ownerCompany.id}/project-connections`);
    expect(connRes.status).toBe(200);
    expect(connRes.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: collabUserId,
          companyId: collabCompany.id,
          projectIds: expect.arrayContaining([project.id]),
        }),
      ]),
    );
  });

  it("collaborator can leave; owner can revoke", async () => {
    const ownerCompany = await seedCompany(db, "Owner2");
    const collabCompany = await seedCompany(db, "Collab2");
    const ownerUserId = `owner-${randomUUID()}`;
    const collabUserId = `collab-${randomUUID()}`;
    await seedMembership(db, ownerCompany.id, ownerUserId);
    await seedMembership(db, collabCompany.id, collabUserId);
    const project = await seedProject(db, ownerCompany.id, "Leave");

    const [grant] = await db
      .insert(projectCompanyGrants)
      .values({
        projectId: project.id,
        grantedToCompanyId: collabCompany.id,
        userId: collabUserId,
        status: "active",
        invitedByUserId: ownerUserId,
      })
      .returning();

    const collabApp = await createApp(db, boardActor({ userId: collabUserId, companyIds: [collabCompany.id] }));
    const leaveRes = await request(collabApp).post(`/api/project-company-grants/${grant!.id}/leave`);
    expect(leaveRes.status).toBe(200);
    expect(leaveRes.body.status).toBe("revoked");

    // Re-invite then owner revokes
    const ownerApp = await createApp(db, boardActor({ userId: ownerUserId, companyIds: [ownerCompany.id] }));
    const reinvite = await request(ownerApp)
      .post(`/api/projects/${project.id}/grants`)
      .send({ userId: collabUserId, companyId: collabCompany.id });
    expect(reinvite.status).toBe(201);
    expect(reinvite.body.status).toBe("active");

    const revokeRes = await request(ownerApp).post(`/api/project-company-grants/${reinvite.body.id}/revoke`);
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.status).toBe("revoked");
  });

  it("rejects invite to owner company and non-member invitee", async () => {
    const ownerCompany = await seedCompany(db, "Owner3");
    const ownerUserId = `owner-${randomUUID()}`;
    await seedMembership(db, ownerCompany.id, ownerUserId);
    const project = await seedProject(db, ownerCompany.id, "Bad");

    const ownerApp = await createApp(db, boardActor({ userId: ownerUserId, companyIds: [ownerCompany.id] }));
    const selfInvite = await request(ownerApp)
      .post(`/api/projects/${project.id}/grants`)
      .send({ userId: ownerUserId, companyId: ownerCompany.id });
    expect(selfInvite.status).toBe(400);

    const stranger = await request(ownerApp)
      .post(`/api/projects/${project.id}/grants`)
      .send({ userId: `stranger-${randomUUID()}`, companyId: (await seedCompany(db, "Other")).id });
    expect(stranger.status).toBe(400);
  });

  it("pending accept activates grant for invitee only", async () => {
    const ownerCompany = await seedCompany(db, "Owner4");
    const collabCompany = await seedCompany(db, "Collab4");
    const ownerUserId = `owner-${randomUUID()}`;
    const collabUserId = `collab-${randomUUID()}`;
    await seedMembership(db, ownerCompany.id, ownerUserId);
    await seedMembership(db, collabCompany.id, collabUserId);
    const project = await seedProject(db, ownerCompany.id, "Pending");

    const ownerApp = await createApp(db, boardActor({ userId: ownerUserId, companyIds: [ownerCompany.id] }));
    const inviteRes = await request(ownerApp)
      .post(`/api/projects/${project.id}/grants`)
      .send({ userId: collabUserId, companyId: collabCompany.id, status: "pending" });
    expect(inviteRes.status).toBe(201);
    expect(inviteRes.body.status).toBe("pending");

    const otherApp = await createApp(
      db,
      boardActor({ userId: `other-${randomUUID()}`, companyIds: [collabCompany.id] }),
    );
    const steal = await request(otherApp).post(`/api/project-company-grants/${inviteRes.body.id}/accept`);
    expect(steal.status).toBe(403);

    const collabApp = await createApp(db, boardActor({ userId: collabUserId, companyIds: [collabCompany.id] }));
    const accept = await request(collabApp).post(`/api/project-company-grants/${inviteRes.body.id}/accept`);
    expect(accept.status).toBe(200);
    expect(accept.body.status).toBe("active");
  });

  it("revoke works under deploymentMode: local_trusted (local_implicit actor, no companyIds)", async () => {
    const ownerCompany = await seedCompany(db, "OwnerLocal");
    const collabCompany = await seedCompany(db, "CollabLocal");
    const collabUserId = `collab-${randomUUID()}`;
    await seedMembership(db, collabCompany.id, collabUserId);
    const project = await seedProject(db, ownerCompany.id, "Local");

    const [grant] = await db
      .insert(projectCompanyGrants)
      .values({
        projectId: project.id,
        grantedToCompanyId: collabCompany.id,
        userId: collabUserId,
        status: "active",
      })
      .returning();

    const localApp = await createApp(db, localImplicitActor());
    const revokeRes = await request(localApp).post(`/api/project-company-grants/${grant!.id}/revoke`);
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.status).toBe("revoked");
  });

  it("rejects an invalid status value instead of silently upgrading it to active", async () => {
    const ownerCompany = await seedCompany(db, "OwnerBadStatus");
    const collabCompany = await seedCompany(db, "CollabBadStatus");
    const ownerUserId = `owner-${randomUUID()}`;
    const collabUserId = `collab-${randomUUID()}`;
    await seedMembership(db, ownerCompany.id, ownerUserId);
    await seedMembership(db, collabCompany.id, collabUserId);
    const project = await seedProject(db, ownerCompany.id, "BadStatus");

    const ownerApp = await createApp(db, boardActor({ userId: ownerUserId, companyIds: [ownerCompany.id] }));
    const res = await request(ownerApp)
      .post(`/api/projects/${project.id}/grants`)
      .send({ userId: collabUserId, companyId: collabCompany.id, status: "revoked" });

    expect(res.status).toBe(400);

    const grants = await db.select().from(projectCompanyGrants).where(eq(projectCompanyGrants.projectId, project.id));
    expect(grants).toHaveLength(0);
  });

  it("proxy-user-lookup prefers oldest active owned company when invitee has siblings", async () => {
    const searchingCompany = await seedCompany(db, "LookupOldestSearcher");
    const olderCompany = await seedCompany(db, "LookupOldestOwned");
    const newerCompany = await seedCompany(db, "LookupNewerSibling");
    const searcherUserId = `searcher-${randomUUID()}`;
    const targetUserId = `target-${randomUUID()}`;
    await seedMembership(db, searchingCompany.id, searcherUserId);
    await seedAuthUser(db, { id: targetUserId, email: `${targetUserId}@example.com` });

    const olderAt = new Date("2026-01-01T00:00:00.000Z");
    const newerAt = new Date("2026-06-01T00:00:00.000Z");
    // Insert newer first so unordered SELECT would prefer it; lookup must still pick oldest.
    await db.insert(companyMemberships).values({
      companyId: newerCompany.id,
      principalType: "user",
      principalId: targetUserId,
      status: "active",
      membershipRole: "owner",
      createdAt: newerAt,
      updatedAt: newerAt,
    });
    await db.insert(companyMemberships).values({
      companyId: olderCompany.id,
      principalType: "user",
      principalId: targetUserId,
      status: "active",
      membershipRole: "owner",
      createdAt: olderAt,
      updatedAt: olderAt,
    });

    const app = await createApp(db, boardActor({ userId: searcherUserId, companyIds: [searchingCompany.id] }));
    const res = await request(app).get(
      `/api/companies/${searchingCompany.id}/proxy-user-lookup?email=${encodeURIComponent(`${targetUserId}@example.com`)}`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      userId: targetUserId,
      companyId: olderCompany.id,
      email: `${targetUserId}@example.com`,
    });
  });

  it("proxy-user-lookup ignores archived companies when resolving personal company", async () => {
    const searchingCompany = await seedCompany(db, "LookupArchSearcher");
    const archivedCompany = await seedCompany(db, "LookupArchived");
    const activeCompany = await seedCompany(db, "LookupActiveOwned");
    const searcherUserId = `searcher-${randomUUID()}`;
    const targetUserId = `target-${randomUUID()}`;
    await seedMembership(db, searchingCompany.id, searcherUserId);
    await seedAuthUser(db, { id: targetUserId, email: `${targetUserId}@example.com` });

    await db
      .update(companies)
      .set({ status: "archived", updatedAt: new Date() })
      .where(eq(companies.id, archivedCompany.id));

    const archivedAt = new Date("2026-01-01T00:00:00.000Z");
    const activeAt = new Date("2026-06-01T00:00:00.000Z");
    await db.insert(companyMemberships).values({
      companyId: archivedCompany.id,
      principalType: "user",
      principalId: targetUserId,
      status: "active",
      membershipRole: "owner",
      createdAt: archivedAt,
      updatedAt: archivedAt,
    });
    await db.insert(companyMemberships).values({
      companyId: activeCompany.id,
      principalType: "user",
      principalId: targetUserId,
      status: "active",
      membershipRole: "owner",
      createdAt: activeAt,
      updatedAt: activeAt,
    });

    const app = await createApp(db, boardActor({ userId: searcherUserId, companyIds: [searchingCompany.id] }));
    const res = await request(app).get(
      `/api/companies/${searchingCompany.id}/proxy-user-lookup?email=${encodeURIComponent(`${targetUserId}@example.com`)}`,
    );

    expect(res.status).toBe(200);
    expect(res.body.companyId).toBe(activeCompany.id);
  });

  it("rate-limits repeated proxy-user-lookup calls before hitting the DB again", async () => {
    const searchingCompany = await seedCompany(db, "LookupSearcher");
    const targetCompany = await seedCompany(db, "LookupTarget");
    const searcherUserId = `searcher-${randomUUID()}`;
    const targetUserId = `target-${randomUUID()}`;
    await seedMembership(db, searchingCompany.id, searcherUserId);
    await seedMembership(db, targetCompany.id, targetUserId);
    await seedAuthUser(db, { id: targetUserId, email: `${targetUserId}@example.com` });

    const app = await createApp(
      db,
      boardActor({ userId: searcherUserId, companyIds: [searchingCompany.id] }),
      { proxyUserLookupRateLimiter: createCompanySearchRateLimiter({ maxRequests: 1, windowMs: 60_000, now: () => 1_000 }) },
    );

    const first = await request(app).get(
      `/api/companies/${searchingCompany.id}/proxy-user-lookup?email=${encodeURIComponent(`${targetUserId}@example.com`)}`,
    );
    expect(first.status).toBe(200);
    expect(first.body.userId).toBe(targetUserId);

    const limited = await request(app).get(
      `/api/companies/${searchingCompany.id}/proxy-user-lookup?email=${encodeURIComponent(`${targetUserId}@example.com`)}`,
    );
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ error: "Lookup rate limit exceeded", retryAfterSeconds: 60 });
    expect(limited.headers["retry-after"]).toBe("60");
  });

  it("active invite does not create a project room when enableCrossCompanyProjectRooms is off", async () => {
    await setCrossCompanyProjectRoomsEnabled(db, false);
    const ownerCompany = await seedCompany(db, "OwnerRoomOff");
    const collabCompany = await seedCompany(db, "CollabRoomOff");
    const ownerUserId = `owner-${randomUUID()}`;
    const collabUserId = `collab-${randomUUID()}`;
    await seedMembership(db, ownerCompany.id, ownerUserId);
    await seedMembership(db, collabCompany.id, collabUserId);
    await seedCeo(db, ownerCompany.id);
    const project = await seedProject(db, ownerCompany.id, "RoomOff");

    const [privateRoom] = await db
      .insert(rooms)
      .values({
        companyId: ownerCompany.id,
        title: "Proxy",
        kind: "conference",
        status: "active",
        createdByUserId: ownerUserId,
      })
      .returning();

    const ownerApp = await createApp(db, boardActor({ userId: ownerUserId, companyIds: [ownerCompany.id] }));
    const inviteRes = await request(ownerApp)
      .post(`/api/projects/${project.id}/grants`)
      .send({ userId: collabUserId, companyId: collabCompany.id });

    expect(inviteRes.status).toBe(201);
    const projectRooms = await db.select().from(rooms).where(eq(rooms.projectId, project.id));
    expect(projectRooms).toHaveLength(0);
    const privateMembers = await db.select().from(roomMembers).where(eq(roomMembers.roomId, privateRoom!.id));
    expect(privateMembers.some((member) => member.userId === collabUserId)).toBe(false);
  });

  it("active invite creates a project_shared room when enableCrossCompanyProjectRooms is on", async () => {
    await setCrossCompanyProjectRoomsEnabled(db, true);
    const ownerCompany = await seedCompany(db, "OwnerRoomOn");
    const collabCompany = await seedCompany(db, "CollabRoomOn");
    const ownerUserId = `owner-${randomUUID()}`;
    const collabUserId = `collab-${randomUUID()}`;
    await seedMembership(db, ownerCompany.id, ownerUserId);
    await seedMembership(db, collabCompany.id, collabUserId);
    await seedCeo(db, ownerCompany.id);
    const project = await seedProject(db, ownerCompany.id, "RoomOn");

    const [privateRoom] = await db
      .insert(rooms)
      .values({
        companyId: ownerCompany.id,
        title: "Proxy",
        kind: "conference",
        status: "active",
        createdByUserId: ownerUserId,
      })
      .returning();
    await db.insert(roomMembers).values({
      roomId: privateRoom!.id,
      companyId: ownerCompany.id,
      userId: ownerUserId,
      role: "member",
    });

    const ownerApp = await createApp(db, boardActor({ userId: ownerUserId, companyIds: [ownerCompany.id] }));
    const inviteRes = await request(ownerApp)
      .post(`/api/projects/${project.id}/grants`)
      .send({ userId: collabUserId, companyId: collabCompany.id });

    expect(inviteRes.status).toBe(201);
    const projectRooms = await db.select().from(rooms).where(eq(rooms.projectId, project.id));
    expect(projectRooms).toHaveLength(1);
    expect(projectRooms[0]).toMatchObject({
      kind: "project_shared",
      companyId: ownerCompany.id,
      projectId: project.id,
    });

    const privateMembers = await db.select().from(roomMembers).where(eq(roomMembers.roomId, privateRoom!.id));
    expect(privateMembers).toHaveLength(1);
    expect(privateMembers[0]?.userId).toBe(ownerUserId);
    expect(privateMembers.some((member) => member.userId === collabUserId)).toBe(false);
  });

  it("accept creates a project_shared room when enableCrossCompanyProjectRooms is on", async () => {
    await setCrossCompanyProjectRoomsEnabled(db, true);
    const ownerCompany = await seedCompany(db, "OwnerAcceptRoom");
    const collabCompany = await seedCompany(db, "CollabAcceptRoom");
    const ownerUserId = `owner-${randomUUID()}`;
    const collabUserId = `collab-${randomUUID()}`;
    await seedMembership(db, ownerCompany.id, ownerUserId);
    await seedMembership(db, collabCompany.id, collabUserId);
    await seedCeo(db, ownerCompany.id);
    const project = await seedProject(db, ownerCompany.id, "AcceptRoom");

    const ownerApp = await createApp(db, boardActor({ userId: ownerUserId, companyIds: [ownerCompany.id] }));
    const inviteRes = await request(ownerApp)
      .post(`/api/projects/${project.id}/grants`)
      .send({ userId: collabUserId, companyId: collabCompany.id, status: "pending" });
    expect(inviteRes.status).toBe(201);
    expect(await db.select().from(rooms).where(eq(rooms.projectId, project.id))).toHaveLength(0);

    const collabApp = await createApp(db, boardActor({ userId: collabUserId, companyIds: [collabCompany.id] }));
    const accept = await request(collabApp).post(`/api/project-company-grants/${inviteRes.body.id}/accept`);
    expect(accept.status).toBe(200);

    const projectRooms = await db.select().from(rooms).where(eq(rooms.projectId, project.id));
    expect(projectRooms).toHaveLength(1);
    expect(projectRooms[0]?.kind).toBe("project_shared");
  });
});
