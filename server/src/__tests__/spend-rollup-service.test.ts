import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  createDb,
  companies,
  agents,
  projects,
  costEvents,
  financeEvents,
  heartbeatRuns,
} from "@paperclipai/db";
import { spendRollupService } from "../services/spend-rollup.ts";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("spendRollupService", () => {
  let db!: ReturnType<typeof createDb>;
  let spendRollup!: ReturnType<typeof spendRollupService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-spend-rollup-");
    db = createDb(tempDb.connectionString);
    spendRollup = spendRollupService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(financeEvents);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("merges inference and platform spend by project without costEventId linkage", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const marketingProjectId = randomUUID();
    const heartbeatRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Marketing Agent",
      role: "engineer",
      status: "active",
      adapterType: "phantom_agent",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: marketingProjectId,
      companyId,
      name: "Marketing Department",
      status: "active",
    });

    await db.insert(heartbeatRuns).values({
      id: heartbeatRunId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      status: "completed",
      startedAt: new Date("2026-07-01T12:00:00.000Z"),
      finishedAt: new Date("2026-07-01T12:02:00.000Z"),
    });

    await db.insert(costEvents).values({
      companyId,
      agentId,
      projectId: marketingProjectId,
      heartbeatRunId,
      provider: "anthropic",
      biller: "anthropic",
      billingType: "metered_api",
      model: "claude-sonnet-4-6",
      inputTokens: 3000,
      cachedInputTokens: 0,
      outputTokens: 4,
      costCents: 1,
      occurredAt: new Date("2026-07-01T12:00:00.000Z"),
    });

    await db.insert(financeEvents).values({
      companyId,
      agentId,
      projectId: marketingProjectId,
      heartbeatRunId,
      eventKind: "provisioned_capacity_charge",
      direction: "debit",
      biller: "phantom",
      provider: "phantom",
      executionAdapterType: "phantom_agent",
      quantity: 120,
      unit: "runtime_seconds",
      amountCents: 25,
      estimated: true,
      occurredAt: new Date("2026-07-01T12:00:00.000Z"),
    });

    const range = {
      from: new Date("2026-07-01T00:00:00.000Z"),
      to: new Date("2026-07-31T23:59:59.999Z"),
    };

    const companyRollup = await spendRollup.rollup({
      companyId,
      dimension: "company",
      range,
    });

    expect(companyRollup.inferenceCents).toBe(1);
    expect(companyRollup.platformCents).toBe(25);
    expect(companyRollup.totalCents).toBe(26);
    expect(companyRollup.tokenCount).toBe(3004);
    expect(companyRollup.runtimeSeconds).toBe(120);
    expect(companyRollup.children).toHaveLength(1);
    expect(companyRollup.children?.[0]).toMatchObject({
      id: marketingProjectId,
      name: "Marketing Department",
      inferenceCents: 1,
      platformCents: 25,
      totalCents: 26,
      tokenCount: 3004,
      runtimeSeconds: 120,
    });

    const projectRollup = await spendRollup.rollup({
      companyId,
      dimension: "project",
      projectId: marketingProjectId,
      range,
    });

    expect(projectRollup.name).toBe("Marketing Department");
    expect(projectRollup.inferenceCents).toBe(1);
    expect(projectRollup.platformCents).toBe(25);
    expect(projectRollup.children?.[0]).toMatchObject({
      id: agentId,
      name: "Marketing Agent",
      inferenceCents: 1,
      platformCents: 25,
    });
  });
});
