import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.setConfig({ testTimeout: 60_000 });

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Delegated work completed.",
    provider: "test",
    model: "test-model",
  })),
);

// The adapter is a dependency of the finalizer, not the seam: the heartbeat
// service, the issues service, and Postgres are all real below.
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

import { heartbeatService } from "../services/heartbeat.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping delegated run finalizer tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type Db = ReturnType<typeof createDb>;

describeEmbeddedPostgres("delegated run terminal finalizer (5A)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-delegated-finalizer-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    // End the client BEFORE stopping the server: the finalizer path leaves
    // background work (e.g. queued heartbeat execution) issuing queries after
    // the last assertion; end() drains or rejects them as handled
    // CONNECTION_ENDED errors. Killing the server first crashes the driver's
    // scheduled nextWrite on a nulled socket — an uncaught TypeError that
    // fails the whole CI shard even with every test green (issue #254,
    // reproduced locally at ~40% before this fix).
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    mockAdapterExecute.mockClear();
    mockAdapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Delegated work completed.",
      provider: "test",
      model: "test-model",
    }));
  });

  async function seedFixture(input?: {
    adapterType?: string;
    issueStatus?: string;
    responsibleUserId?: string | null;
    agentName?: string;
    issueTitle?: string;
    originKind?: string;
    billingCode?: string | null;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const humanUserId = `human-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: humanUserId,
      name: "Responsible Human",
      email: `${humanUserId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const issuePrefix = `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Delegated Co",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: humanUserId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: input?.agentName ?? "Phantom Worker",
      role: "engineer",
      status: "idle",
      adapterType: input?.adapterType ?? "claude_code_phantom_agent",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: input?.issueTitle ?? "Delegated work item",
      status: input?.issueStatus ?? "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId:
        input?.responsibleUserId === undefined ? humanUserId : input.responsibleUserId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      originKind: input?.originKind ?? "manual",
      billingCode: input?.billingCode ?? null,
    });
    return { companyId, agentId, issueId, humanUserId };
  }

  async function driveRun(agentId: string, issueId: string) {
    const heartbeat = heartbeatService(db);
    return heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      requestedByActorType: "system",
      requestedByActorId: "test",
      payload: { issueId },
      contextSnapshot: { issueId },
    });
  }

  async function readIssue(issueId: string) {
    return db
      .select()
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
  }

  async function readIssueComments(issueId: string) {
    return db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
  }

  async function readRuns(agentId: string) {
    return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
  }

  const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out"]);

  /** Poll for a finalizer effect instead of sleeping: the writes land after the
   * run reaches terminal, and a fixed sleep made this suite flaky. */
  async function waitForIssueStatus(issueId: string, status: string, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const issue = await readIssue(issueId);
      if (issue?.status === status) return issue;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return readIssue(issueId);
  }

  /** The review notice is written after the status change; poll for it too. */
  async function waitForInteraction(issueId: string, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rows = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.issueId, issueId));
      if (rows.length > 0) return rows[0]!;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  /** The failure-half comment is written after the run reaches terminal. */
  async function waitForIssueComment(issueId: string, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rows = await readIssueComments(issueId);
      if (rows.length > 0) return rows;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return readIssueComments(issueId);
  }

  /** Let the finalizer finish before asserting that it did nothing. */
  async function settleFinalizer(agentId: string) {
    await waitForTerminalRun(agentId);
    await new Promise((resolve) => setTimeout(resolve, 400));
  }

  /** The wakeup returns before the run finalizes; the finalizer runs after. */
  async function waitForTerminalRun(agentId: string, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const runs = await readRuns(agentId);
      const terminal = runs.find((run) => TERMINAL_RUN_STATUSES.has(run.status));
      if (terminal) return terminal;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  }

  it("marks an unreported successful phantom run for human review and comments the summary", async () => {
    const { agentId, issueId, humanUserId } = await seedFixture();
    await driveRun(agentId, issueId);
    const terminalRun = await waitForTerminalRun(agentId);
    expect(terminalRun?.status).toBe("succeeded");

    const issue = await waitForIssueStatus(issueId, "in_review");
    // Never silently done, never silently untouched.
    expect(issue?.status).toBe("in_review");
    // A real reviewer path: in_review with an agent assignee and no user owner
    // is in_review_without_action_path in issue-graph-liveness, which would
    // just launder the stall into a different queue.
    expect(issue?.assigneeUserId).toBe(humanUserId);
    // Single-assignee invariant: ownership genuinely moved to the human.
    expect(issue?.assigneeAgentId).toBeNull();
    const comments = await readIssueComments(issueId);
    expect(comments.length).toBeGreaterThan(0);

    // The completion half: a comment and a status change notify nobody. The
    // human must actually be told the work finished.
    const notice = await waitForInteraction(issueId);
    expect(notice).toBeTruthy();
    const interactions = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, issueId));
    expect(interactions).toHaveLength(1);
    expect(interactions[0]?.kind).toBe("request_confirmation");
    expect(interactions[0]?.status).toBe("pending");
    expect(interactions[0]?.sourceRunId).toBe(terminalRun?.id);

    // Writing the row is NOT delivery. Independent review 2026-08-06 found the
    // first version asserted the notificationCategory COLUMN, which drives
    // nothing on this path: push is triggered by the plugin event behind this
    // activity action, and planPushMessages reads the category off the event
    // payload. Assert the thing that actually reaches the device.
    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId));
    const created = activity.find(
      (row) => row.action === "issue.thread_interaction_created",
    );
    expect(created).toBeTruthy();
    const details = created!.details as Record<string, unknown>;
    expect(details.interactionId).toBe(interactions[0]?.id);
    expect(details.notificationCategory).toBe("action_confirmation");
  });

  it("auto-completes Wiki Maintainer upkeep without a phone review notice", async () => {
    const { agentId, issueId } = await seedFixture({
      agentName: "Wiki Maintainer",
      issueTitle: "refresh llm wiki index",
      originKind: "plugin:paperclipai.plugin-llm-wiki:operation",
      billingCode: "plugin-llm-wiki:maintenance",
    });
    await driveRun(agentId, issueId);
    const terminalRun = await waitForTerminalRun(agentId);
    expect(terminalRun?.status).toBe("succeeded");

    const issue = await waitForIssueStatus(issueId, "done");
    expect(issue?.status).toBe("done");
    expect(issue?.assigneeAgentId).toBeNull();
    expect(issue?.assigneeUserId).toBeNull();
    const comments = await readIssueComments(issueId);
    expect(comments.length).toBeGreaterThan(0);

    await settleFinalizer(agentId);
    const interactions = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, issueId));
    expect(interactions).toHaveLength(0);

    const activity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId));
    expect(activity.some((row) => row.action === "issue.thread_interaction_created")).toBe(false);
    expect(activity.some((row) => row.action === "issue.delegated_run_auto_completed")).toBe(true);
  });

  it("accepting the review notice does not un-finalize the work", async () => {
    // Independent review 2026-08-06 found this exact failure: an interaction
    // carrying createdByAgentId arms resolveAcceptedInteractionContinuationAgent,
    // so the human clicking "Reviewed" reassigned the issue back to the agent as
    // `todo` with no human owner, and reconcileStrandedAssignedIssues skips a
    // succeeded `todo` run, burying the work. The notice must be system-authored.
    const { agentId, issueId, humanUserId } = await seedFixture();
    await driveRun(agentId, issueId);
    await waitForTerminalRun(agentId);
    await waitForIssueStatus(issueId, "in_review");

    const interaction = await waitForInteraction(issueId);
    expect(interaction).toBeTruthy();
    expect(interaction!.createdByAgentId).toBeNull();

    const { issueThreadInteractionService } = await import(
      "../services/issue-thread-interactions.js"
    );
    await issueThreadInteractionService(db).acceptInteraction(
      { id: issueId, companyId: interaction!.companyId, projectId: null, goalId: null },
      interaction!.id,
      {},
      { userId: humanUserId },
    );

    const issue = await readIssue(issueId);
    expect(issue?.status).toBe("in_review");
    expect(issue?.assigneeUserId).toBe(humanUserId);
    expect(issue?.assigneeAgentId).toBeNull();
  });

  it("does not notify when nothing was finalized", async () => {
    const { agentId, issueId } = await seedFixture({ responsibleUserId: null });
    await driveRun(agentId, issueId);
    await settleFinalizer(agentId);

    const interactions = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, issueId));
    expect(interactions).toHaveLength(0);
  });

  it("respects the handoff guards: an unproductive successful run is not finalized", async () => {
    // This pins WHERE the finalizer runs, not what it decides. It must sit after
    // decideSuccessfulRunHandoff's guards; a run with no progress evidence fails
    // isProductiveSuccessfulRun, so nothing may touch the issue. If the block is
    // ever moved back ahead of that decision, this test fails.
    const { agentId, issueId } = await seedFixture();
    mockAdapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: null,
      provider: "test",
      model: "test-model",
    }));

    await driveRun(agentId, issueId);
    const terminalRun = await waitForTerminalRun(agentId);
    expect(terminalRun?.status).toBe("succeeded");

    const issue = await readIssue(issueId);
    expect(issue?.status).toBe("in_progress");
    expect(issue?.assigneeUserId).toBeNull();
    expect(issue?.assigneeAgentId).toBe(agentId);
  });

  it("refuses to move the issue when there is no human to review it", async () => {
    const { agentId, issueId } = await seedFixture({ responsibleUserId: null });
    await driveRun(agentId, issueId);
    const terminalRun = await waitForTerminalRun(agentId);
    expect(terminalRun?.status).toBe("succeeded");

    // Fails closed: better an honest in_progress than a review state with no
    // reviewer, which the liveness detector classifies as a defect.
    const issue = await readIssue(issueId);
    expect(issue?.status).not.toBe("in_review");
    expect(issue?.assigneeUserId).toBeNull();
  });

  it("comments the run summary on a terminal failure without marking it for review", async () => {
    const { agentId, issueId } = await seedFixture();
    mockAdapterExecute.mockImplementation(async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: "401 Unauthorized: invalid credentials",
      summary: "Delegated work failed.",
      provider: "test",
      model: "test-model",
    }));

    await driveRun(agentId, issueId);
    const terminalRun = await waitForTerminalRun(agentId);
    expect(terminalRun).not.toBeNull();
    await waitForIssueComment(issueId);
    // Settle before asserting: without this, the finalizer's writes race the
    // negative assertions and a guard bypass can slip past green (independent
    // review, 2026-08-08 — the exact failure mode this PR's history guards).
    await settleFinalizer(agentId);

    const issue = await readIssue(issueId);
    expect(issue?.status).not.toBe("in_review");
    const comments = await readIssueComments(issueId);
    expect(comments.length).toBeGreaterThan(0);
  });

  it("leaves a non-phantom successful run to the existing recovery paths", async () => {
    const { agentId, issueId } = await seedFixture({ adapterType: "codex_local" });
    await driveRun(agentId, issueId);
    const terminalRun = await waitForTerminalRun(agentId);
    expect(terminalRun?.status).toBe("succeeded");

    const issue = await readIssue(issueId);
    expect(issue?.status).not.toBe("in_review");
    expect(issue?.assigneeUserId).toBeNull();
  });
});
