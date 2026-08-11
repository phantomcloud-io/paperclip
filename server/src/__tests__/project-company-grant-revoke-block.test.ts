import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  issues,
  projectCompanyGrants,
  projects,
} from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import { projectCompanyGrantService } from "../services/project-company-grants.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.setConfig({ testTimeout: 20_000 });

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

/**
 * WP4 lean revoke: after revoke/leave, block all new creates/assigns from that
 * membership; allow controlled completion of issues already in_progress.
 */
describeEmbeddedPostgres("Shared Projects Phase 3 — revoke blocks new work", () => {
  let db!: Db;
  let issuesSvc!: ReturnType<typeof issueService>;
  let grantsSvc!: ReturnType<typeof projectCompanyGrantService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-grant-revoke-block-");
    db = createDb(tempDb.connectionString);
    issuesSvc = issueService(db);
    grantsSvc = projectCompanyGrantService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(projectCompanyGrants);
    await db.delete(issues);
    await db.delete(agents);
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
        name: `Revoke ${label}`,
        issuePrefix: `RV${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      })
      .returning()
      .then((rows) => rows[0]!);
  }

  async function seedAgent(companyId: string) {
    return db
      .insert(agents)
      .values({
        companyId,
        name: `Agent ${randomUUID().slice(0, 8)}`,
        role: "engineer",
        status: "active",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })
      .returning()
      .then((rows) => rows[0]!);
  }

  async function seedSharedProject() {
    const owner = await seedCompany("Owner");
    const collaborator = await seedCompany("Collaborator");
    const project = await db
      .insert(projects)
      .values({ companyId: owner.id, name: `Shared ${randomUUID()}` })
      .returning()
      .then((rows) => rows[0]!);
    const userId = `user-${randomUUID()}`;
    const grant = await db
      .insert(projectCompanyGrants)
      .values({
        projectId: project.id,
        grantedToCompanyId: collaborator.id,
        userId,
        status: "active",
      })
      .returning()
      .then((rows) => rows[0]!);
    return { owner, collaborator, project, grant, userId };
  }

  it("revoke then blocks collaborator create on the shared project", async () => {
    const { owner, collaborator, project, grant } = await seedSharedProject();

    await grantsSvc.revoke({
      grantId: grant.id,
      actorCompanyIds: [owner.id],
    });

    await expect(
      issuesSvc.create(collaborator.id, {
        title: "Post-revoke create",
        projectId: project.id,
        status: "todo",
        priority: "medium",
      }),
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/revoked|blocked/i),
    });
  });

  it("leave then blocks collaborator create on the shared project", async () => {
    const { collaborator, project, grant, userId } = await seedSharedProject();

    await grantsSvc.leave({
      grantId: grant.id,
      actorUserId: userId,
    });

    await expect(
      issuesSvc.create(collaborator.id, {
        title: "Post-leave create",
        projectId: project.id,
        status: "todo",
        priority: "medium",
      }),
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/revoked|blocked/i),
    });
  });

  it("revoke blocks new assign and starting work; allows in_progress completion", async () => {
    const { owner, collaborator, project, grant } = await seedSharedProject();
    const agent = await seedAgent(collaborator.id);

    const inFlight = await issuesSvc.create(collaborator.id, {
      title: "Already running",
      projectId: project.id,
      status: "todo",
      priority: "medium",
      assigneeAgentId: agent.id,
    });
    const started = await issuesSvc.update(inFlight.id, { status: "in_progress" });
    expect(started?.status).toBe("in_progress");

    const parked = await issuesSvc.create(collaborator.id, {
      title: "Parked todo",
      projectId: project.id,
      status: "todo",
      priority: "medium",
    });

    await grantsSvc.revoke({
      grantId: grant.id,
      actorCompanyIds: [owner.id],
    });

    await expect(
      issuesSvc.update(parked.id, { assigneeAgentId: agent.id }),
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/revoked|blocked/i),
    });

    await expect(
      issuesSvc.update(parked.id, {
        status: "in_progress",
        assigneeAgentId: agent.id,
      }),
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/revoked|blocked/i),
    });

    const completed = await issuesSvc.update(inFlight.id, { status: "done" });
    expect(completed?.status).toBe("done");
  });

  it("revoke blocks checkout that starts new work; allows same-agent in_progress continuation", async () => {
    const { owner, collaborator, project, grant } = await seedSharedProject();
    const agent = await seedAgent(collaborator.id);

    const inFlight = await issuesSvc.create(collaborator.id, {
      title: "Checked out already",
      projectId: project.id,
      status: "todo",
      priority: "medium",
      assigneeAgentId: agent.id,
    });
    await issuesSvc.update(inFlight.id, { status: "in_progress" });

    const todo = await issuesSvc.create(collaborator.id, {
      title: "Not started",
      projectId: project.id,
      status: "todo",
      priority: "medium",
    });

    await grantsSvc.revoke({
      grantId: grant.id,
      actorCompanyIds: [owner.id],
    });

    await expect(
      issuesSvc.checkout(todo.id, agent.id, ["todo", "backlog"], null),
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/revoked|blocked/i),
    });

    // Same-agent continuation on already in_progress must not hit the revoke gate
    // (null checkoutRunId avoids heartbeat_runs FK; gate is what we assert).
    const continued = await issuesSvc.checkout(inFlight.id, agent.id, ["in_progress"], null);
    expect(continued?.status).toBe("in_progress");
    expect(continued?.assigneeAgentId).toBe(agent.id);
  });

  it("owner company is unaffected by collaborator revoke", async () => {
    const { owner, project, grant } = await seedSharedProject();
    await grantsSvc.revoke({
      grantId: grant.id,
      actorCompanyIds: [owner.id],
    });

    const issue = await issuesSvc.create(owner.id, {
      title: "Owner still works",
      projectId: project.id,
      status: "todo",
      priority: "medium",
    });
    expect(issue.companyId).toBe(owner.id);
    expect(issue.projectId).toBe(project.id);
  });
});
