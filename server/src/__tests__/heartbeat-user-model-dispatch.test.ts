/**
 * S5 production-wiring proof: the ONE dispatch call site, not the builder.
 *
 * user-model-dispatch-context.test.ts proves the selection seam and calls
 * buildPaperclipTaskMarkdown directly with a hand-passed userModelMarkdown, so
 * it cannot tell whether heartbeat's executeRun actually forwards the compiled
 * block. This suite drives the real assembly: heartbeat.wakeup -> executeRun ->
 * loadUserModelMarkdownForDispatch -> buildPaperclipTaskMarkdown -> the context
 * the adapter receives and the row persisted in heartbeat_runs.contextSnapshot.
 *
 * Deleting `userModelMarkdown,` from the buildPaperclipTaskMarkdown call in
 * services/heartbeat.ts fails "delivers the compiled user model to the
 * dispatched adapter and the persisted run snapshot" here.
 *
 * Only the adapter process boundary is faked (the run must not spawn a real
 * agent). Everything from the wake through the selection seam, the audience
 * derivation, the receipt write, the renderer, and the markdown assembly is
 * real, against a real database.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  companySkills,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  userModelItems,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

type AdapterInvocation = { runId: string; context: Record<string, unknown> };

const adapterInvocations = vi.hoisted(() => [] as AdapterInvocation[]);
const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (input: { runId: string; context: Record<string, unknown> }) => {
    // Snapshot the context: executeRun keeps mutating the same object after
    // the adapter returns, so a live reference would not prove what was sent.
    // Keyed by runId because a finished run can leave a follow-up wake behind;
    // every assertion below reads the invocation for its own run.
    adapterInvocations.push({ runId: input.runId, context: { ...input.context } });
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "User-model dispatch wiring test run.",
      provider: "test",
      model: "test-model",
    };
  }),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres user-model dispatch wiring tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const USER_MODEL_HEADING = "## What is known about this user (approved)";
const STATEMENT = "Commits fastest against hard external deadlines";
const IMPLICATION = "Propose a concrete date when planning work";

describeEmbeddedPostgres("heartbeat dispatch user-model wiring", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-user-model-dispatch-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    adapterInvocations.length = 0;
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    // executeRun keeps writing (runtime state, run events) after the run row
    // reaches a terminal status, so "no running rows" alone is not quiescence:
    // deleting agents too early produces FK teardown errors unrelated to the
    // assertions. Require several consecutive idle polls before truncating.
    let idlePolls = 0;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const activeRuns = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.status, "running"));
      if (activeRuns.length === 0) {
        idlePolls += 1;
        if (idlePolls >= 8) break;
      } else {
        idlePolls = 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await db.delete(heartbeatRunEvents);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(userModelItems);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function waitForRun(runId: string) {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const run = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      if (run && run.status !== "queued" && run.status !== "running") return run;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
  }

  /**
   * Seed a company whose only active human member is the issue creator, one
   * approved (active) insight for that subject, and an agent assigned the
   * issue. Extra active humans are added by the caller when the multi-human
   * refusal is what is being proven.
   */
  async function seedSoleHumanDispatch() {
    const companyId = randomUUID();
    const subjectUserId = `subject-${randomUUID()}`;
    const agentId = randomUUID();
    const issueId = randomUUID();
    const insightId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `U${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: subjectUserId,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: subjectUserId,
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Ship the dispatch wiring",
      status: "todo",
      assigneeAgentId: agentId,
      createdByUserId: subjectUserId,
      responsibleUserId: subjectUserId,
    });
    await db.insert(userModelItems).values({
      id: insightId,
      companyId,
      userId: subjectUserId,
      kind: "insight",
      status: "active",
      payload: {
        statement: STATEMENT,
        category: "decision_pattern",
        temporalScope: "evolving",
        evidenceIds: ["obs-1"],
        implication: IMPLICATION,
        falsifier: "The pattern stops appearing",
        tier: "confirmed",
        firstObservedAt: "2026-08-01T00:00:00.000Z",
        approvedAt: "2026-08-02T00:00:00.000Z",
      },
    });

    return { companyId, subjectUserId, agentId, issueId, insightId };
  }

  async function dispatchIssue(agentId: string, issueId: string) {
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
    });
    expect(run).not.toBeNull();
    const completed = await waitForRun(run!.id);
    expect(completed?.status).toBe("succeeded");
    const invocations = adapterInvocations.filter((entry) => entry.runId === run!.id);
    expect(invocations).toHaveLength(1);
    return { run: completed!, context: invocations[0]!.context };
  }

  async function readDispatchReceipt(companyId: string, userId: string) {
    const rows = await db
      .select()
      .from(userModelItems)
      .where(
        and(
          eq(userModelItems.companyId, companyId),
          eq(userModelItems.userId, userId),
          eq(userModelItems.kind, "receipt"),
        ),
      );
    return rows.map((row) => row.payload as Record<string, unknown>);
  }

  it("delivers the compiled user model to the dispatched adapter and the persisted run snapshot", async () => {
    const { companyId, subjectUserId, agentId, issueId, insightId } = await seedSoleHumanDispatch();

    const { run: completed, context: adapterContext } = await dispatchIssue(agentId, issueId);

    // 1. What the dispatched runtime actually received.
    const adapterTaskMarkdown = adapterContext.paperclipTaskMarkdown;
    expect(typeof adapterTaskMarkdown).toBe("string");
    expect(adapterTaskMarkdown as string).toContain(USER_MODEL_HEADING);
    expect(adapterTaskMarkdown as string).toContain(`- ${STATEMENT} How to act: ${IMPLICATION}`);
    // Assembled into the ONE task-context block, before the assignment footer.
    expect((adapterTaskMarkdown as string).indexOf(USER_MODEL_HEADING)).toBeLessThan(
      (adapterTaskMarkdown as string).indexOf("Use this task context as the current assignment."),
    );

    // 2. The company-readable surface the v1 audience rule is reasoning about.
    const persistedContext = completed.contextSnapshot as Record<string, unknown>;
    expect(persistedContext.paperclipTaskMarkdown).toBe(adapterTaskMarkdown);

    // 3. The receipt the real call site produced (subject, audience, taskHint).
    const receipts = await readDispatchReceipt(companyId, subjectUserId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      surface: "dispatch",
      includedIds: [insightId],
      omissions: [],
      context: { dispatchAudience: "sole_human_subject", taskHint: issueId },
    });
  }, 30_000);

  it("compiles nothing into the dispatched task when a second active human joins the company", async () => {
    const { companyId, subjectUserId, agentId, issueId, insightId } = await seedSoleHumanDispatch();
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: `coworker-${randomUUID()}`,
      membershipRole: "member",
      status: "active",
    });

    const { run: completed, context: adapterContext } = await dispatchIssue(agentId, issueId);

    const adapterTaskMarkdown = adapterContext.paperclipTaskMarkdown;
    // The task block still assembles; only the person context is withheld.
    expect(typeof adapterTaskMarkdown).toBe("string");
    expect(adapterTaskMarkdown as string).toContain("Ship the dispatch wiring");
    expect(adapterTaskMarkdown as string).not.toContain(USER_MODEL_HEADING);
    expect(adapterTaskMarkdown as string).not.toContain(STATEMENT);

    const persistedContext = completed.contextSnapshot as Record<string, unknown>;
    expect(persistedContext.paperclipTaskMarkdown as string).not.toContain(STATEMENT);

    const receipts = await readDispatchReceipt(companyId, subjectUserId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      surface: "dispatch",
      includedIds: [],
      omissions: [{ id: insightId, rule: "multi_human_company" }],
      context: { dispatchAudience: "multi_human_company", taskHint: issueId },
    });
  }, 30_000);
});
