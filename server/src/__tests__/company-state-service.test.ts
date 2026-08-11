import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  approvals,
  companies,
  companyIntegrations,
  createDb,
  goals,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  companyStateService,
  formatCompanyStateSnapshotMarkdown,
} from "../services/company-state.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres company state service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describe("formatCompanyStateSnapshotMarkdown", () => {
  it("renders integrations and run health for facilitator injection", () => {
    const markdown = formatCompanyStateSnapshotMarkdown({
      companyId: "company-1",
      generatedAt: "2026-07-05T23:00:00.000Z",
      initiatives: [{ title: "Hosted migration", status: "active", level: "company" }],
      activeIssues: [
        {
          identifier: "PHA-1011",
          title: "Company State injection",
          status: "in_progress",
          priority: "high",
          assigneeName: "Repository Engineer",
        },
      ],
      blockedIssues: [],
      recentlyDoneIssues: [],
      agents: [{ name: "Repository Engineer", role: "engineer", status: "running", currentIssueIdentifier: "PHA-1011" }],
      integrations: [{ provider: "github", status: "connected", externalRef: "paperclipai/paperclip" }],
      runHealthToday: {
        date: "2026-07-05",
        succeeded: 8,
        failed: 1,
        total: 9,
        successRatePercent: 88.9,
      },
      pendingApprovals: [{ type: "request_board_approval", title: "Approve deploy", requestedAt: "2026-07-05T22:00:00.000Z" }],
      taskCounts: { open: 12, inProgress: 3, blocked: 1, inReview: 2 },
    });

    expect(markdown).toContain("### Integrations");
    expect(markdown).toContain("github: connected · paperclipai/paperclip");
    expect(markdown).toContain("[PHA-1011] Company State injection");
    expect(markdown).toContain("88.9% success");
    expect(markdown).toContain("Approve deploy");
  });
});

describeEmbeddedPostgres("company state service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-company-state-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(approvals);
    await db.delete(companyIntegrations);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  it("snapshots integrations, active work, and run health for a company", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const now = new Date();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PHA",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Repository Engineer",
      role: "engineer",
      status: "running",
      adapterType: "cursor",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(companyIntegrations).values({
      companyId,
      provider: "github",
      status: "connected",
      externalRef: "paperclipai/paperclip",
      config: {},
    });

    await db.insert(goals).values({
      companyId,
      title: "Enterprise control plane",
      status: "active",
      level: "company",
    });

    await db.insert(issues).values({
      companyId,
      title: "Company State injection",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      identifier: "PHA-1011",
      issueNumber: 1011,
      completedAt: null,
    });

    await db.insert(approvals).values({
      companyId,
      type: "request_board_approval",
      status: "pending",
      payload: { title: "Approve deploy" },
    });

    await db.insert(heartbeatRuns).values([
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        createdAt: now,
      },
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        createdAt: now,
      },
    ]);

    const snapshot = await companyStateService(db).snapshot(companyId);
    expect(snapshot.integrations).toEqual([
      { provider: "github", status: "connected", externalRef: "paperclipai/paperclip" },
    ]);
    expect(snapshot.activeIssues[0]?.identifier).toBe("PHA-1011");
    expect(snapshot.agents[0]).toMatchObject({
      name: "Repository Engineer",
      status: "running",
      currentIssueIdentifier: "PHA-1011",
    });
    expect(snapshot.runHealthToday.total).toBe(2);
    expect(snapshot.pendingApprovals[0]?.title).toBe("Approve deploy");

    const markdown = await companyStateService(db).snapshotMarkdown(companyId);
    expect(markdown).toContain("github: connected · paperclipai/paperclip");
    expect(markdown).toContain("[PHA-1011] Company State injection");
  });
});
