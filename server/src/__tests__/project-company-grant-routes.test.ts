import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, companyMemberships, createDb, projectCompanyGrants, projects } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// routes/projects.js has a large transitive import graph (workspace-runtime,
// environment-selection, secrets, telemetry, ...); the first dynamic
// import() inside createApp() below can alone exceed vitest's 5s default,
// on top of embedded-postgres startup -- bump the default for this file.
vi.setConfig({ testTimeout: 20_000 });

/**
 * End-to-end proof that a project-company grant (docs/SHARED_PROJECTS.md
 * "Phase 1" in proxy-mobile) is actually reachable through the real HTTP
 * route, not just through authorizationService.decide() called directly.
 *
 * A prior review pass proved the authorization.ts logic is correct in
 * isolation (server/src/__tests__/authorization-service.test.ts), but found
 * that assertCompanyAccess -- a synchronous, membership-only, DB-free gate
 * called before the grant-aware decide() -- would 403 a real grant holder
 * before that logic ever ran. This file proves the fix
 * (assertCompanyAccessOrProjectGrant in routes/projects.ts) closes that gap
 * on the real GET /projects/:id route, against a real database.
 */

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
  };
}

async function createApp(db: Db, actor: Express.Request["actor"]) {
  const { projectRoutes } = await import("../routes/projects.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", projectRoutes(db));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message ?? "Internal server error" });
  });
  return app;
}

async function seedCompany(db: Db, label: string) {
  return db
    .insert(companies)
    .values({
      name: `Grant Route ${label}`,
      issuePrefix: `GR${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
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

describeEmbeddedPostgres("GET /projects/:id -- project-company grant reachability", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-project-grant-routes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(projectCompanyGrants);
    await db.delete(companyMemberships);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  it("returns 200 for a collaborator with an active grant and no company membership at all", async () => {
    const ownerCompany = await seedCompany(db, "Owner");
    const collaboratorCompany = await seedCompany(db, "Collaborator");
    const userId = `user-${randomUUID()}`;
    const project = await seedProject(db, ownerCompany.id, "Shared");
    await db.insert(projectCompanyGrants).values({
      projectId: project.id,
      grantedToCompanyId: collaboratorCompany.id,
      userId,
      status: "active",
    });

    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app).get(`/api/projects/${project.id}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(project.id);
  });

  it("returns 403 for the same user/project shape with no grant row at all", async () => {
    const ownerCompany = await seedCompany(db, "OwnerNoGrant");
    const collaboratorCompany = await seedCompany(db, "CollaboratorNoGrant");
    const userId = `user-${randomUUID()}`;
    const project = await seedProject(db, ownerCompany.id, "NotShared");

    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app).get(`/api/projects/${project.id}`);

    expect(res.status).toBe(403);
  });

  it("returns 403 when the grant exists but is revoked", async () => {
    const ownerCompany = await seedCompany(db, "OwnerRevoked");
    const collaboratorCompany = await seedCompany(db, "CollaboratorRevoked");
    const userId = `user-${randomUUID()}`;
    const project = await seedProject(db, ownerCompany.id, "RevokedShare");
    await db.insert(projectCompanyGrants).values({
      projectId: project.id,
      grantedToCompanyId: collaboratorCompany.id,
      userId,
      status: "revoked",
    });

    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app).get(`/api/projects/${project.id}`);

    expect(res.status).toBe(403);
  });

  it("still returns 200 for an actual company member, unaffected by the grant fallback", async () => {
    const ownerCompany = await seedCompany(db, "OwnerMember");
    const project = await seedProject(db, ownerCompany.id, "OwnedDirectly");
    const userId = `user-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId: ownerCompany.id,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "member",
    });

    const app = await createApp(db, boardActor({ userId, companyIds: [ownerCompany.id] }));
    const res = await request(app).get(`/api/projects/${project.id}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(project.id);
  });

  it("does not let a grant on one project leak into GET /companies/:companyId/projects (company-wide list)", async () => {
    const ownerCompany = await seedCompany(db, "OwnerList");
    const collaboratorCompany = await seedCompany(db, "CollaboratorList");
    const userId = `user-${randomUUID()}`;
    const project = await seedProject(db, ownerCompany.id, "GrantedButListed");
    await db.insert(projectCompanyGrants).values({
      projectId: project.id,
      grantedToCompanyId: collaboratorCompany.id,
      userId,
      status: "active",
    });

    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app).get(`/api/companies/${ownerCompany.id}/projects`);

    // The bulk list route was never touched by the fix -- a single project
    // grant must not unlock the owning company's whole project list.
    expect(res.status).toBe(403);
  });

  it("returns 200 for GET /projects/:id/external-object-summary with an active grant", async () => {
    const ownerCompany = await seedCompany(db, "OwnerEos");
    const collaboratorCompany = await seedCompany(db, "CollaboratorEos");
    const userId = `user-${randomUUID()}`;
    const project = await seedProject(db, ownerCompany.id, "SharedEos");
    await db.insert(projectCompanyGrants).values({
      projectId: project.id,
      grantedToCompanyId: collaboratorCompany.id,
      userId,
      status: "active",
    });

    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app).get(`/api/projects/${project.id}/external-object-summary`);
    expect(res.status).toBe(200);
  });

  it("still 403s GET /projects/:id/workspaces for a grant-only actor (workspace leave-alone lock)", async () => {
    const ownerCompany = await seedCompany(db, "OwnerWs");
    const collaboratorCompany = await seedCompany(db, "CollaboratorWs");
    const userId = `user-${randomUUID()}`;
    const project = await seedProject(db, ownerCompany.id, "SharedWs");
    await db.insert(projectCompanyGrants).values({
      projectId: project.id,
      grantedToCompanyId: collaboratorCompany.id,
      userId,
      status: "active",
    });

    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app).get(`/api/projects/${project.id}/workspaces`);
    expect(res.status).toBe(403);
  });
});
