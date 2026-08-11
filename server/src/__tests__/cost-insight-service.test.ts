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
import {
  buildCompareRange,
  costInsightService,
  formatDeltaPercent,
  formatSpendChangeHeadline,
  formatAgentRunHeadline,
  sharePercent,
} from "../services/cost-insight.ts";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("cost insight helpers", () => {
  it("buildCompareRange returns prior period of equal length", () => {
    const range = {
      from: new Date("2026-07-08T00:00:00.000Z"),
      to: new Date("2026-07-14T23:59:59.999Z"),
    };
    const compare = buildCompareRange(range);
    expect(compare.to.toISOString()).toBe("2026-07-07T23:59:59.999Z");
    expect(compare.from.toISOString()).toBe("2026-07-01T00:00:00.000Z");
  });

  it("formatSpendChangeHeadline handles increase and flat spend", () => {
    expect(formatSpendChangeHeadline(25, 20, 80, 100)).toBe("Spend up 25% vs prior period");
    expect(formatSpendChangeHeadline(0, 0, 50, 50)).toBe("Spend unchanged vs prior period");
    expect(formatSpendChangeHeadline(null, 10, 0, 10)).toBe("New spend this period");
    expect(formatSpendChangeHeadline(-100, -50, 50, 0)).toBe("Spend down 100% vs prior period");
    expect(formatSpendChangeHeadline(0, 0, 0, 0)).toBe("No spend in this period");
  });

  it("formatDeltaPercent handles zero prior", () => {
    expect(formatDeltaPercent(100, 0)).toBeNull();
    expect(formatDeltaPercent(0, 0)).toBe(0);
    expect(formatDeltaPercent(125, 100)).toBe(25);
  });

  it("sharePercent rounds to one decimal", () => {
    expect(sharePercent(78, 100)).toBe(78);
    expect(sharePercent(1, 3)).toBe(33.3);
  });

  it("formatAgentRunHeadline omits tiny deltas under one cent", () => {
    expect(formatAgentRunHeadline("CEO", 6, 0)).toBe("CEO = 6 runs");
    expect(formatAgentRunHeadline("CEO", 1, 0)).toBe("CEO = 1 run");
    expect(formatAgentRunHeadline("CEO", 6, 18)).toBe("CEO = 6 runs (+$0.18)");
    expect(formatAgentRunHeadline("CEO", 2, -5)).toBe("CEO = 2 runs (-$0.05)");
  });
});

describeEmbeddedPostgres("costInsightService", () => {
  let db!: ReturnType<typeof createDb>;
  let costInsights!: ReturnType<typeof costInsightService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  const companyId = randomUUID();
  const ceoAgentId = randomUUID();
  const marketingProjectId = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cost-insight-");
    db = createDb(tempDb.connectionString);
    costInsights = costInsightService(db);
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

  async function seedFixture() {
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: ceoAgentId,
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
      name: "Marketing",
      status: "active",
    });
  }

  it("returns spend change, model, agent, and ledger insights", async () => {
    await seedFixture();

    const priorRun1 = randomUUID();
    const priorRun2 = randomUUID();
    const currentRuns = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];

    for (const [index, runId] of [priorRun1, priorRun2].entries()) {
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId: ceoAgentId,
        invocationSource: "on_demand",
        status: "completed",
        startedAt: new Date(`2026-06-2${index}T12:00:00.000Z`),
        finishedAt: new Date(`2026-06-2${index}T12:02:00.000Z`),
      });
      await db.insert(costEvents).values({
        companyId,
        agentId: ceoAgentId,
        projectId: marketingProjectId,
        heartbeatRunId: runId,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        model: "claude-sonnet-4-6",
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 100,
        costCents: 9,
        occurredAt: new Date(`2026-06-2${index}T12:00:00.000Z`),
      });
    }

    for (const [index, runId] of currentRuns.entries()) {
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId: ceoAgentId,
        invocationSource: "on_demand",
        status: "completed",
        startedAt: new Date(`2026-07-0${index + 1}T12:00:00.000Z`),
        finishedAt: new Date(`2026-07-0${index + 1}T12:02:00.000Z`),
      });
      await db.insert(costEvents).values({
        companyId,
        agentId: ceoAgentId,
        projectId: marketingProjectId,
        heartbeatRunId: runId,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        model: "claude-sonnet-4-6",
        inputTokens: 2000,
        cachedInputTokens: 0,
        outputTokens: 200,
        costCents: index === 0 ? 14 : 13,
        occurredAt: new Date(`2026-07-0${index + 1}T12:00:00.000Z`),
      });
    }

    await db.insert(financeEvents).values({
      companyId,
      agentId: ceoAgentId,
      projectId: marketingProjectId,
      heartbeatRunId: currentRuns[0],
      eventKind: "provisioned_capacity_charge",
      direction: "debit",
      biller: "phantom",
      provider: "phantom",
      executionAdapterType: "phantom_agent",
      quantity: 60,
      unit: "runtime_seconds",
      amountCents: 4,
      estimated: true,
      occurredAt: new Date("2026-07-01T12:00:00.000Z"),
    });

    const range = {
      from: new Date("2026-07-01T00:00:00.000Z"),
      to: new Date("2026-07-07T23:59:59.999Z"),
    };

    const summary = await costInsights.summary({ companyId, range });

    expect(summary.comparePeriod.from.toISOString()).toBe("2026-06-24T00:00:00.000Z");
    expect(summary.insights[0]).toMatchObject({
      kind: "spend_change",
      deltaCents: expect.any(Number),
    });
    expect(summary.insights[0]?.deltaCents).toBeGreaterThan(0);

    const modelInsight = summary.insights.find((item) => item.dimension === "model");
    expect(modelInsight?.headline).toContain("Claude Sonnet");
    expect(modelInsight?.drivers?.[0]?.sharePercent).toBeGreaterThanOrEqual(70);

    const agentInsight = summary.insights.find((item) => item.dimension === "agent");
    expect(agentInsight?.headline).toContain("CEO");
    expect(agentInsight?.headline).toContain("6 runs");

    const ledgerInsight = summary.insights.find((item) => item.dimension === "ledger");
    expect(ledgerInsight?.drivers).toHaveLength(2);

    const drivers = await costInsights.drivers({ companyId, range }, "agent");
    expect(drivers.drivers[0]).toMatchObject({
      name: "CEO",
      runCount: 6,
    });
  });

  it("returns no-spend headline for an empty company", async () => {
    await seedFixture();
    const range = {
      from: new Date("2026-07-01T00:00:00.000Z"),
      to: new Date("2026-07-07T23:59:59.999Z"),
    };

    const summary = await costInsights.summary({ companyId, range });

    expect(summary.insights[0]?.headline).toBe("No spend in this period");
    expect(summary.insights.filter((item) => item.kind === "top_driver")).toHaveLength(0);
  });

  it("returns new spend headline when prior period had zero spend", async () => {
    await seedFixture();

    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId: ceoAgentId,
      invocationSource: "on_demand",
      status: "completed",
      startedAt: new Date("2026-07-01T12:00:00.000Z"),
      finishedAt: new Date("2026-07-01T12:02:00.000Z"),
    });
    await db.insert(costEvents).values({
      companyId,
      agentId: ceoAgentId,
      projectId: marketingProjectId,
      heartbeatRunId: runId,
      provider: "anthropic",
      biller: "anthropic",
      billingType: "metered_api",
      model: "claude-sonnet-4-6",
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 100,
      costCents: 12,
      occurredAt: new Date("2026-07-01T12:00:00.000Z"),
    });

    const range = {
      from: new Date("2026-07-01T00:00:00.000Z"),
      to: new Date("2026-07-07T23:59:59.999Z"),
    };

    const summary = await costInsights.summary({ companyId, range });

    expect(summary.insights[0]).toMatchObject({
      kind: "spend_change",
      headline: "New spend this period",
      deltaPercent: undefined,
    });
    expect(summary.insights[0]?.headline).not.toContain("Infinity");
  });

  it("scopes insights to a project filter", async () => {
    await seedFixture();
    const engineeringProjectId = randomUUID();
    await db.insert(projects).values({
      id: engineeringProjectId,
      companyId,
      name: "Engineering",
      status: "active",
    });

    const marketingRun = randomUUID();
    const engineeringRun = randomUUID();

    for (const [projectId, runId, cents] of [
      [marketingProjectId, marketingRun, 40],
      [engineeringProjectId, engineeringRun, 10],
    ] as const) {
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId: ceoAgentId,
        invocationSource: "on_demand",
        status: "completed",
        startedAt: new Date("2026-07-01T12:00:00.000Z"),
        finishedAt: new Date("2026-07-01T12:02:00.000Z"),
      });
      await db.insert(costEvents).values({
        companyId,
        agentId: ceoAgentId,
        projectId,
        heartbeatRunId: runId,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        model: "claude-sonnet-4-6",
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 100,
        costCents: cents,
        occurredAt: new Date("2026-07-01T12:00:00.000Z"),
      });
    }

    const range = {
      from: new Date("2026-07-01T00:00:00.000Z"),
      to: new Date("2026-07-07T23:59:59.999Z"),
    };

    const companySummary = await costInsights.summary({ companyId, range });
    const marketingSummary = await costInsights.summary({
      companyId,
      range,
      projectId: marketingProjectId,
    });

    expect(companySummary.insights[0]?.headline).toBe("New spend this period");
    expect(marketingSummary.insights[0]?.headline).toBe("New spend this period");
    expect(companySummary.insights.find((item) => item.dimension === "project")).toBeDefined();
    expect(marketingSummary.insights.find((item) => item.dimension === "project")).toBeUndefined();

    const marketingAgent = marketingSummary.insights.find((item) => item.dimension === "agent");
    expect(marketingAgent?.detail).toContain("100%");
    expect(marketingAgent?.drivers?.[0]?.cents).toBe(40);
  });

  it("keeps model and agent sharePercent at or below 100% when spend is unattributed to a project", async () => {
    // Regression test for the hosted P2.1 bug: "Claude Sonnet = 270.7% of inference" and
    // "CEO = 152.9% of total spend". Root cause was spend-rollup.ts's company-dimension
    // totals (used as the sharePercent denominator here) excluding cost/finance events
    // with no resolvable project, while inferenceByModel() and the agent-dimension rollup
    // (the numerators) summed ALL events unfiltered. Project-link an event AND leave one
    // fully unattributed (no projectId, no heartbeatRunId) to reproduce the mismatch.
    await seedFixture();

    const linkedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: linkedRunId,
      companyId,
      agentId: ceoAgentId,
      invocationSource: "on_demand",
      status: "completed",
      startedAt: new Date("2026-07-01T12:00:00.000Z"),
      finishedAt: new Date("2026-07-01T12:02:00.000Z"),
    });
    await db.insert(costEvents).values({
      companyId,
      agentId: ceoAgentId,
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

    // Unattributed: no projectId, no heartbeatRunId at all.
    await db.insert(costEvents).values({
      companyId,
      agentId: ceoAgentId,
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

    const range = {
      from: new Date("2026-07-01T00:00:00.000Z"),
      to: new Date("2026-07-07T23:59:59.999Z"),
    };

    const summary = await costInsights.summary({ companyId, range });

    const modelInsight = summary.insights.find((item) => item.dimension === "model");
    for (const driver of modelInsight?.drivers ?? []) {
      expect(driver.sharePercent).toBeLessThanOrEqual(100);
    }
    expect(modelInsight?.drivers?.[0]?.sharePercent).toBe(100);
    expect(modelInsight?.headline).toContain("100%");

    const agentInsight = summary.insights.find((item) => item.dimension === "agent");
    for (const driver of agentInsight?.drivers ?? []) {
      expect(driver.sharePercent).toBeLessThanOrEqual(100);
    }
    expect(agentInsight?.detail).toContain("100%");

    const modelDrivers = await costInsights.drivers({ companyId, range }, "model");
    for (const driver of modelDrivers.drivers) {
      expect(driver.sharePercent).toBeLessThanOrEqual(100);
    }

    const agentDrivers = await costInsights.drivers({ companyId, range }, "agent");
    for (const driver of agentDrivers.drivers) {
      expect(driver.sharePercent).toBeLessThanOrEqual(100);
    }
  });
});
