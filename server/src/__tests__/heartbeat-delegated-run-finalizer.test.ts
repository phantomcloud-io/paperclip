import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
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

  async function seedFixture(input?: { adapterType?: string; issueStatus?: string }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Delegated Co",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Phantom Worker",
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
      title: "Delegated work item",
      status: input?.issueStatus ?? "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    return { companyId, agentId, issueId };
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

  /** The wakeup returns before the run finalizes; the finalizer runs after. */
  async function waitForTerminalRun(agentId: string, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const runs = await readRuns(agentId);
      const terminal = runs.find((run) => TERMINAL_RUN_STATUSES.has(run.status));
      if (terminal) {
        // Let the post-terminal finalizer writes land before asserting.
        await new Promise((resolve) => setTimeout(resolve, 250));
        return terminal;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  }

  it("marks an unreported successful phantom run for human review and comments the summary", async () => {
    const { agentId, issueId } = await seedFixture();
    await driveRun(agentId, issueId);
    const terminalRun = await waitForTerminalRun(agentId);
    expect(terminalRun?.status).toBe("succeeded");

    const issue = await readIssue(issueId);
    // Never silently done, never silently untouched.
    expect(issue?.status).toBe("in_review");
    const comments = await readIssueComments(issueId);
    expect(comments.length).toBeGreaterThan(0);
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
  });
});
