import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb, issues, projectCompanyGrants, projects } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

/**
 * Regression test for a real bug caught in review of the project-company
 * grant reachability fix (see project-company-grant-routes.test.ts): the
 * mechanical replace that wired GET /projects/:id and GET /issues/:id up to
 * the grant fallback also swept in three MUTATION routes that happened to
 * share the exact same "assertCompanyAccess(...); if (!(await
 * assertIssueReadAllowed(...))) return;" text --
 * PUT/DELETE /issues/:id/watchdog and POST /issues/:id/low-trust/promotions
 * -- silently downgrading their real gate (company membership) to something
 * a read-only grant could also satisfy. Fixed by reverting those three call
 * sites to plain assertCompanyAccess. This file proves a grant-only actor
 * (no company_memberships row at all) is rejected by all three routes.
 */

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
  };
}

async function createApp(db: Db, actor: Express.Request["actor"]) {
  const { issueRoutes } = await import("../routes/issues.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", issueRoutes(db, {} as any));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message ?? "Internal server error" });
  });
  return app;
}

async function seedCompany(db: Db, label: string) {
  return db
    .insert(companies)
    .values({
      name: `Grant Mutation Boundary ${label}`,
      issuePrefix: `MB${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    })
    .returning()
    .then((rows) => rows[0]!);
}

describeEmbeddedPostgres("project-company grant does not extend to mutation routes", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let ownerCompany!: Awaited<ReturnType<typeof seedCompany>>;
  let collaboratorCompany!: Awaited<ReturnType<typeof seedCompany>>;
  let userId!: string;
  let issue!: { id: string; companyId: string; projectId: string | null };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-grant-mutation-boundary-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(projectCompanyGrants);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  async function seedGrantedIssue() {
    ownerCompany = await seedCompany(db, "Owner");
    collaboratorCompany = await seedCompany(db, "Collaborator");
    userId = `user-${randomUUID()}`;
    const project = await db
      .insert(projects)
      .values({ companyId: ownerCompany.id, name: `Shared ${randomUUID()}` })
      .returning()
      .then((rows) => rows[0]!);
    issue = await db
      .insert(issues)
      .values({
        companyId: ownerCompany.id,
        identifier: `${ownerCompany.issuePrefix}-1`,
        title: "Owner's issue",
        status: "todo",
        priority: "medium",
        projectId: project.id,
      })
      .returning()
      .then((rows) => rows[0]!);
    await db.insert(projectCompanyGrants).values({
      projectId: project.id,
      grantedToCompanyId: collaboratorCompany.id,
      userId,
      status: "active",
    });
  }

  it("still rejects PUT /issues/:id/watchdog for a grant-only actor with no company membership", async () => {
    await seedGrantedIssue();
    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app)
      .put(`/api/issues/${issue.id}/watchdog`)
      .send({ agentId: randomUUID() });
    expect(res.status).toBe(403);
  });

  it("still rejects DELETE /issues/:id/watchdog for a grant-only actor with no company membership", async () => {
    await seedGrantedIssue();
    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app).delete(`/api/issues/${issue.id}/watchdog`);
    expect(res.status).toBe(403);
  });

  it("still rejects POST /issues/:id/low-trust/promotions for a grant-only actor with no company membership", async () => {
    await seedGrantedIssue();
    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app)
      .post(`/api/issues/${issue.id}/low-trust/promotions`)
      .send({
        sourceArtifactKind: "issue",
        sourceArtifactId: randomUUID(),
        title: "Promote",
        summary: "Attempted promotion by a read-only grant holder.",
      });
    expect(res.status).toBe(403);
  });

  it("does still allow the read-only GET /issues/:id/attachments for a grant-only actor -- proves the revert didn't overcorrect", async () => {
    await seedGrantedIssue();
    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app).get(`/api/issues/${issue.id}/attachments`);
    expect(res.status).toBe(200);
  });

  it("still rejects GET /issues/:id/interactions for a grant-only actor -- looks like a read but expires interactions and writes activity log as a side effect", async () => {
    await seedGrantedIssue();
    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    const res = await request(app).get(`/api/issues/${issue.id}/interactions`);
    expect(res.status).toBe(403);
  });

  it("allows the other previously-missed read-only issue sub-resource GETs for a grant-only actor", async () => {
    await seedGrantedIssue();
    const app = await createApp(db, boardActor({ userId, companyIds: [collaboratorCompany.id] }));
    for (const path of [
      `/api/issues/${issue.id}/external-objects`,
      `/api/issues/${issue.id}/external-object-summary`,
      `/api/issues/${issue.id}/approvals`,
    ]) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(200);
    }
  });
});
