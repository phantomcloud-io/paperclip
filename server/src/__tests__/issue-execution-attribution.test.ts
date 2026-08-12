import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  companies,
  createDb,
  issues,
  projectCompanyGrants,
  projects,
} from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.setConfig({ testTimeout: 20_000 });

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

describeEmbeddedPostgres("Shared Projects Phase 2 — issue execution attribution", () => {
  let db!: Db;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-attribution-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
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

  async function seedCompany(label: string) {
    return db
      .insert(companies)
      .values({
        name: `Attribution ${label}`,
        issuePrefix: `AT${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      })
      .returning()
      .then((rows) => rows[0]!);
  }

  it("stamps createdByCompanyId/executionCompanyId to actor company, not project.companyId", async () => {
    const owner = await seedCompany("Owner");
    const collaborator = await seedCompany("Collaborator");
    const project = await db
      .insert(projects)
      .values({ companyId: owner.id, name: `Shared ${randomUUID()}` })
      .returning()
      .then((rows) => rows[0]!);
    await db.insert(projectCompanyGrants).values({
      projectId: project.id,
      grantedToCompanyId: collaborator.id,
      userId: `user-${randomUUID()}`,
      status: "active",
    });

    const issue = await svc.create(collaborator.id, {
      title: "Collaborator task",
      projectId: project.id,
      status: "todo",
      priority: "medium",
    });

    expect(issue.companyId).toBe(collaborator.id);
    expect(issue.createdByCompanyId).toBe(collaborator.id);
    expect(issue.executionCompanyId).toBe(collaborator.id);
    expect(issue.createdByCompanyId).not.toBe(owner.id);
    expect(issue.projectId).toBe(project.id);
  });

  it("rejects create on a foreign project without an active grant", async () => {
    const owner = await seedCompany("OwnerNoGrant");
    const stranger = await seedCompany("Stranger");
    const project = await db
      .insert(projects)
      .values({ companyId: owner.id, name: `Private ${randomUUID()}` })
      .returning()
      .then((rows) => rows[0]!);

    await expect(
      svc.create(stranger.id, {
        title: "Should fail",
        projectId: project.id,
        status: "todo",
        priority: "medium",
      }),
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/revoked|No active project grant/i),
    });
  });

  it("lists all project issues for grant holders and project owners", async () => {
    const owner = await seedCompany("OwnerList");
    const collaborator = await seedCompany("CollabList");
    const viewerUserId = `user-${randomUUID()}`;
    const project = await db
      .insert(projects)
      .values({ companyId: owner.id, name: `Board ${randomUUID()}` })
      .returning()
      .then((rows) => rows[0]!);
    await db.insert(projectCompanyGrants).values({
      projectId: project.id,
      grantedToCompanyId: collaborator.id,
      userId: viewerUserId,
      status: "active",
    });

    const ownerIssue = await svc.create(owner.id, {
      title: "Owner task",
      projectId: project.id,
      status: "todo",
      priority: "medium",
    });
    const collabIssue = await svc.create(collaborator.id, {
      title: "Collaborator task",
      projectId: project.id,
      status: "todo",
      priority: "medium",
    });

    const ownerBoard = await svc.list(owner.id, {
      projectId: project.id,
      viewerUserId: `owner-${randomUUID()}`,
    });
    const ownerIds = ownerBoard.map((row) => row.id);
    expect(ownerIds).toEqual(expect.arrayContaining([ownerIssue.id, collabIssue.id]));

    const collabBoard = await svc.list(collaborator.id, {
      projectId: project.id,
      viewerUserId,
    });
    const collabIds = collabBoard.map((row) => row.id);
    expect(collabIds).toEqual(expect.arrayContaining([ownerIssue.id, collabIssue.id]));

    const ownerRow = collabBoard.find((row) => row.id === ownerIssue.id);
    const collabRow = ownerBoard.find((row) => row.id === collabIssue.id);
    expect(ownerRow?.executionCompanyId).toBe(owner.id);
    expect(collabRow?.executionCompanyId).toBe(collaborator.id);
  });

  it("ignores client overrides for attribution fields on create", async () => {
    const company = await seedCompany("Override");
    const other = await seedCompany("Other");
    const project = await db
      .insert(projects)
      .values({ companyId: company.id, name: `Own ${randomUUID()}` })
      .returning()
      .then((rows) => rows[0]!);

    const issue = await svc.create(company.id, {
      title: "No override",
      projectId: project.id,
      status: "todo",
      priority: "medium",
      // @ts-expect-error — clients must not set attribution; service strips it
      createdByCompanyId: other.id,
      executionCompanyId: other.id,
    } as Parameters<typeof svc.create>[1]);

    expect(issue.createdByCompanyId).toBe(company.id);
    expect(issue.executionCompanyId).toBe(company.id);
  });
});
