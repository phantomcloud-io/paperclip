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
import { spendRollupService, UNATTRIBUTED_PROJECT_ID, UNATTRIBUTED_PROJECT_NAME } from "../services/spend-rollup.ts";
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
    await tempDb?.cleanup(db);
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

  it("includes unattributed spend in company totals so project shares never exceed 100%", async () => {
    // Regression test for P2.1: cost/finance events with no resolvable project (no direct
    // projectId, no heartbeatRunId, or a heartbeatRunId not linked to any issue/project via
    // activityLog) used to be silently excluded from company.inferenceCents/platformCents
    // because inferenceByProject/platformByProject INNER JOINed projects. That let
    // cost-insight.ts divide unfiltered numerators (e.g. per-model or per-agent totals,
    // which apply no project filter) by an artificially small company total, producing
    // sharePercent > 100%.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const marketingProjectId = randomUUID();
    const linkedRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CEO",
      role: "ceo",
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
      id: linkedRunId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      status: "completed",
      startedAt: new Date("2026-07-01T12:00:00.000Z"),
      finishedAt: new Date("2026-07-01T12:02:00.000Z"),
    });

    // Project-linked cost + finance events.
    await db.insert(costEvents).values({
      companyId,
      agentId,
      projectId: marketingProjectId,
      heartbeatRunId: linkedRunId,
      provider: "anthropic",
      biller: "anthropic",
      billingType: "metered_api",
      model: "claude-sonnet-4-6",
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 100,
      costCents: 100,
      occurredAt: new Date("2026-07-01T12:00:00.000Z"),
    });
    await db.insert(financeEvents).values({
      companyId,
      agentId,
      projectId: marketingProjectId,
      heartbeatRunId: linkedRunId,
      eventKind: "provisioned_capacity_charge",
      direction: "debit",
      biller: "phantom",
      provider: "phantom",
      executionAdapterType: "phantom_agent",
      quantity: 60,
      unit: "runtime_seconds",
      amountCents: 20,
      estimated: true,
      occurredAt: new Date("2026-07-01T12:00:00.000Z"),
    });

    // Unattributed cost + finance events: no projectId and no heartbeatRunId, so there is
    // no run->issue->project link to resolve either. These are the events the old company
    // rollup silently dropped.
    await db.insert(costEvents).values({
      companyId,
      agentId,
      provider: "anthropic",
      biller: "anthropic",
      billingType: "metered_api",
      model: "claude-sonnet-4-6",
      inputTokens: 2000,
      cachedInputTokens: 0,
      outputTokens: 200,
      costCents: 260,
      occurredAt: new Date("2026-07-01T13:00:00.000Z"),
    });
    await db.insert(financeEvents).values({
      companyId,
      agentId,
      eventKind: "provisioned_capacity_charge",
      direction: "debit",
      biller: "phantom",
      provider: "phantom",
      executionAdapterType: "phantom_agent",
      quantity: 40,
      unit: "runtime_seconds",
      amountCents: 4,
      estimated: true,
      occurredAt: new Date("2026-07-01T13:00:00.000Z"),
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

    // Company totals must reflect ALL cost/finance events, not just project-linked ones:
    // 100 (linked) + 260 (unattributed) = 360 inference; 20 + 4 = 24 platform.
    expect(companyRollup.inferenceCents).toBe(360);
    expect(companyRollup.platformCents).toBe(24);
    expect(companyRollup.totalCents).toBe(384);

    // Per-model share (mirrors cost-insight.ts's inferenceByModel, which is unfiltered by
    // project) must never exceed 100% of the company inference total.
    const modelCents = 360; // single model in this fixture, summed across both events
    const modelSharePercent = Number(((modelCents / companyRollup.inferenceCents) * 100).toFixed(1));
    expect(modelSharePercent).toBeLessThanOrEqual(100);
    expect(modelSharePercent).toBe(100);

    // The project breakdown must gain a stable "Unattributed" bucket, and children must
    // still sum to the company total (no spend silently dropped or double-counted).
    const unattributed = companyRollup.children?.find((row) => row.id === UNATTRIBUTED_PROJECT_ID);
    expect(unattributed).toMatchObject({
      id: UNATTRIBUTED_PROJECT_ID,
      name: UNATTRIBUTED_PROJECT_NAME,
      inferenceCents: 260,
      platformCents: 4,
      totalCents: 264,
    });

    const childrenTotalCents = (companyRollup.children ?? []).reduce((sum, row) => sum + row.totalCents, 0);
    expect(childrenTotalCents).toBe(companyRollup.totalCents);
  });
});
