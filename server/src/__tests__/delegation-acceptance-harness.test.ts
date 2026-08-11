/**
 * Delegation acceptance harness (founder directive, replay 8).
 *
 * Exercises the REAL facilitator route + REAL conference-room service + REAL
 * Postgres rows with the exact production replay fixture. Only the model
 * transports are faked. Assertions are on DURABLE STATE, never prose alone.
 *
 * Only two results are legitimate for a delegation turn:
 *   1. a governed task recommendation referencing a real active agent (or
 *      functional role), with a delegationReceipt saying which path made it;
 *   2. a structured missing_decision naming the one unresolved requirement.
 * Everything else fails the harness: owned-work self-investigation rows,
 * canned investigation acks, empty promises, or silent nothing.
 *
 * The Accept chain is exercised through the real accept mutation to durable
 * issue rows and the heartbeat wake seam (heartbeat execution itself is
 * covered by the serialized heartbeat suites with fake adapters).
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  commitmentRecords,
  companies,
  companyMemberships,
  createDb,
  instanceSettings,
  issueComments,
  issues,
  ownedWorkJobs,
  projects,
  roomMessages,
  rooms,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.setConfig({ testTimeout: 30_000 });

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const mockStreamLlm = vi.hoisted(() => vi.fn());
const mockStreamViaPhantom = vi.hoisted(() => vi.fn());
const mockResolvePhantomRouting = vi.hoisted(() => vi.fn());
const mockWakeup = vi.hoisted(() => vi.fn());

vi.mock("../services/board-chat-llm-stream.js", () => ({
  streamBoardChatLlm: mockStreamLlm,
}));

vi.mock("../services/model-providers.js", () => ({
  modelProviderService: () => ({
    resolveDefaultForConcierge: async () => ({
      provider: "openai",
      model: "gpt-test",
      // Deliberately credential-less, mirroring production platform routing:
      // the replay-8 401 happened because a recovery call went direct.
      apiKey: undefined,
      apiBaseUrl: undefined,
      bedrock: undefined,
    }),
  }),
  hasDirectModelCredentials: () => true,
}));

vi.mock("../services/stream-via-phantom.js", () => ({
  resolvePhantomRouting: mockResolvePhantomRouting,
  streamViaPhantom: mockStreamViaPhantom,
  isPhantomChatRoute: (result: { route: string }) =>
    result.route === "phantom_platform" || result.route === "phantom_byok",
  llmFundingBlockedHttpBody: (code: string) => ({ error: code, code }),
  PhantomTrialExhaustedError: class PhantomTrialExhaustedError extends Error {},
  PhantomCredentialMissingError: class PhantomCredentialMissingError extends Error {},
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({ wakeup: mockWakeup }),
}));

type Db = ReturnType<typeof createDb>;

const REPLAY_SENTENCE =
  "Have the engineering team look into why the organization view doesn’t refresh after new agents are created";

const DEFERRAL_PROSE =
  "I don't have a definitive answer yet. I'll look into it and get back to you once I do.";

const JUDGMENT_MARKER = "WHO should own";

function boardActor(input: { userId: string; companyIds: string[] }): Express.Request["actor"] {
  return {
    type: "board",
    userId: input.userId,
    companyIds: input.companyIds,
    source: "session",
    isInstanceAdmin: false,
    memberships: input.companyIds.map((companyId) => ({
      companyId,
      status: "active",
      membershipRole: "owner",
    })),
  };
}

async function createApp(db: Db, actor: Express.Request["actor"]) {
  const { conferenceRoomRoutes } = await import("../routes/conference-rooms.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", conferenceRoomRoutes(db));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message ?? "Internal server error" });
  });
  return app;
}

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping delegation acceptance harness on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("delegation acceptance harness (real route, durable state)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-delegation-harness-");
    db = createDb(tempDb.connectionString);
    await db
      .update(instanceSettings)
      .set({ experimental: { enableConferenceRoomMultiplayer: true } });
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  beforeEach(() => {
    mockStreamLlm.mockReset();
    mockStreamViaPhantom.mockReset();
    mockResolvePhantomRouting.mockReset();
    mockResolvePhantomRouting.mockResolvedValue({ route: "direct" });
    mockWakeup.mockReset();
    mockWakeup.mockImplementation(async () => {});
  });

  /** Primary model defers; judgment resolves per `judgmentOutput`. */
  function primeDirectTransport(judgmentOutput: string | Error) {
    mockStreamLlm.mockImplementation(
      async (input: { systemPrompt?: string; onChunk?: (text: string) => void }) => {
        if (input.systemPrompt?.includes(JUDGMENT_MARKER)) {
          if (judgmentOutput instanceof Error) throw judgmentOutput;
          return judgmentOutput;
        }
        input.onChunk?.(DEFERRAL_PROSE);
        return DEFERRAL_PROSE;
      },
    );
  }

  async function seedCompany(label: string) {
    const userId = `user-${randomUUID()}`;
    const company = await db
      .insert(companies)
      .values({
        name: `Delegation ${label}`,
        issuePrefix: `DH${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      })
      .returning()
      .then((rows) => rows[0]!);
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    const room = await db
      .insert(rooms)
      .values({
        companyId: company.id,
        title: "Proxy",
        kind: "conference",
        status: "active",
        createdByUserId: userId,
      })
      .returning()
      .then((rows) => rows[0]!);
    const engineerNames = ["MichaelDavis", "ShirleyNguyen", "SophiaGarcia", "JamesSmith"];
    for (const name of engineerNames) {
      await db.insert(agents).values({
        companyId: company.id,
        name,
        role: "engineer",
        title: "Engineer",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
        budgetMonthlyCents: 5000,
        spentMonthlyCents: 0,
      });
    }
    const actor = boardActor({ userId, companyIds: [company.id] });
    const app = await createApp(db, actor);
    // First room open auto-creates the CEO facilitator.
    const roomRes = await request(app).get(`/api/conference-rooms/${room.id}`);
    expect(roomRes.status).toBe(200);
    return { app, company, room, userId };
  }

  async function latestAgentMessage(roomId: string) {
    const rows = await db.select().from(roomMessages).where(eq(roomMessages.roomId, roomId));
    const agentRows = rows
      .filter((row) => row.authorType === "agent")
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    return agentRows[agentRows.length - 1] ?? null;
  }

  async function ownedWorkRowCount(companyId: string) {
    const rows = await db
      .select()
      .from(ownedWorkJobs)
      .where(eq(ownedWorkJobs.companyId, companyId));
    return rows.length;
  }

  it("replay fixture, success path: deferral is RECOVERED into a governed card referencing a real active agent; no self-investigation exists", async () => {
    const { app, company, room } = await seedCompany("success");
    primeDirectTransport(JSON.stringify({ canResolve: true, assigneeAgentName: "MichaelDavis" }));

    const res = await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: REPLAY_SENTENCE });
    expect(res.status).toBe(200);

    const reply = await latestAgentMessage(room.id);
    expect(reply).toBeTruthy();
    const metadata = reply!.metadata as Record<string, any>;
    // Durable governed object, deterministic title, real active assignee.
    expect(metadata.recommendation?.kind).toBe("task");
    expect(metadata.recommendation?.status).toBe("pending");
    expect(metadata.recommendation?.title).toBe(
      "Look into why the organization view doesn’t refresh after new agents are created",
    );
    expect(metadata.recommendation?.assigneeAgentName).toBe("MichaelDavis");
    const assignee = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, company.id), eq(agents.name, "MichaelDavis")))
      .then((rows) => rows[0]!);
    expect(assignee.status).not.toBe("terminated");
    expect(metadata.delegationReceipt).toEqual({
      actorPhrase: "the engineering team",
      outcome: "materialized",
    });
    // Delegation dominance: no Proxy-owned investigation was created and the
    // canned ack never replaced the reply.
    expect(await ownedWorkRowCount(company.id)).toBe(0);
    expect(reply!.body).toContain("ready for your Accept");
    expect(reply!.body).not.toContain("I'll look into it");

    // CommitmentRecord P1: the promise became a durable record that OWNS the
    // return address.
    const records = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.companyId, company.id));
    expect(records.length).toBe(1);
    const record = records[0]!;
    expect(record.kind).toBe("delegation");
    expect(record.completionState).toBe("promised");
    expect(record.deliveryState).toBe("undelivered");
    expect(record.recommendationMessageId).toBe(reply!.id);
    expect(record.returnAddress.roomId).toBe(room.id);
    expect(record.returnAddress.requestExcerpt).toContain("Have the engineering team");
    const userRows = await db
      .select()
      .from(roomMessages)
      .where(eq(roomMessages.roomId, room.id));
    const founderMessage = userRows.find((row) => row.authorType === "user")!;
    expect(record.originMessageId).toBe(founderMessage.id);
  });

  it("Accept chain: the recovered card flows through the REAL accept mutation into a durable issue", async () => {
    const { app, company, room } = await seedCompany("accept");
    primeDirectTransport(JSON.stringify({ canResolve: true, assigneeAgentName: "ShirleyNguyen" }));

    await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: REPLAY_SENTENCE });
    const cardMessage = await latestAgentMessage(room.id);
    expect((cardMessage!.metadata as Record<string, any>).recommendation?.status).toBe("pending");

    const acceptRes = await request(app).post(
      `/api/conference-rooms/${room.id}/messages/${cardMessage!.id}/recommendation/accept`,
    );
    expect(acceptRes.status).toBe(200);

    // Durable state: recommendation accepted, issue row exists with the
    // deterministic title, and the work is attributed to the delegate.
    const updated = await db
      .select()
      .from(roomMessages)
      .where(eq(roomMessages.id, cardMessage!.id))
      .then((rows) => rows[0]!);
    expect((updated.metadata as Record<string, any>).recommendation?.status).toBe("accepted");

    const issueRows = await db
      .select()
      .from(issues)
      .where(eq(issues.companyId, company.id));
    expect(issueRows.length).toBe(1);
    expect(issueRows[0]!.title).toBe(
      "Look into why the organization view doesn’t refresh after new agents are created",
    );
    // Assignment resolution: the issue references the chosen engineer.
    const shirley = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, company.id), eq(agents.name, "ShirleyNguyen")))
      .then((rows) => rows[0]!);
    expect(issueRows[0]!.assigneeAgentId).toBe(shirley.id);

    // CommitmentRecord P1: Accept linked the durable work and recorded the
    // transition with platform-fact evidence and the real executor.
    const record = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.companyId, company.id))
      .then((rows) => rows[0]!);
    expect(record.completionState).toBe("work_created");
    expect(record.issueId).toBe(issueRows[0]!.id);
    expect(record.executorAgentId).toBe(shirley.id);
    const issueEvidence = record.evidence.find((e) => e.refType === "issue");
    expect(issueEvidence?.tier).toBe("verified_result");
    expect(issueEvidence?.refId).toBe(issueRows[0]!.id);
  });

  it("governed failure: missing_decision surfaces the one unresolved requirement; nothing else is created", async () => {
    const { app, company, room } = await seedCompany("missing");
    primeDirectTransport(
      JSON.stringify({
        canResolve: false,
        missingDecision: "no staffed worker covers mobile client work",
      }),
    );

    await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: REPLAY_SENTENCE });

    const reply = await latestAgentMessage(room.id);
    const metadata = reply!.metadata as Record<string, any>;
    expect(metadata.recommendation).toBeUndefined();
    expect(metadata.delegationReceipt).toEqual({
      actorPhrase: "the engineering team",
      outcome: "missing_decision",
    });
    expect(reply!.body).toContain("no staffed worker covers mobile client work");
    expect(await ownedWorkRowCount(company.id)).toBe(0);
    const issueRows = await db.select().from(issues).where(eq(issues.companyId, company.id));
    expect(issueRows.length).toBe(0);
  });

  it("replay-8 reproduction: judgment transport failure ends in an explicit honest error, never self-investigation", async () => {
    const { app, company, room } = await seedCompany("transport");
    primeDirectTransport(new Error("Model provider API error (401): no key"));

    await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: REPLAY_SENTENCE });

    const reply = await latestAgentMessage(room.id);
    const metadata = reply!.metadata as Record<string, any>;
    expect(metadata.delegationReceipt).toEqual({
      actorPhrase: "the engineering team",
      outcome: "error",
    });
    expect(reply!.body).toContain("Nothing was filed yet");
    expect(reply!.body).not.toContain("I'll look into it");
    expect(await ownedWorkRowCount(company.id)).toBe(0);
  });

  it("401 regression pin: with platform routing, the judgment call rides the SAME transport as the primary call, never direct", async () => {
    const { app, room } = await seedCompany("phantom");
    mockResolvePhantomRouting.mockResolvedValue({
      route: "phantom_platform",
      platformFundingReason: "trial",
    });
    mockStreamViaPhantom.mockImplementation(
      async (input: { systemPrompt: string; onChunk: (text: string) => void }) => {
        if (input.systemPrompt.includes(JUDGMENT_MARKER)) {
          input.onChunk(JSON.stringify({ canResolve: true, assigneeAgentName: "JamesSmith" }));
          return;
        }
        input.onChunk(DEFERRAL_PROSE);
      },
    );

    const res = await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: REPLAY_SENTENCE });
    expect(res.status).toBe(200);

    // The direct transport was NEVER used: primary and judgment both rode
    // the platform route (this is the exact replay-8 failure, inverted).
    expect(mockStreamLlm).not.toHaveBeenCalled();
    const judgmentCalls = mockStreamViaPhantom.mock.calls.filter((call) =>
      (call[0] as { systemPrompt: string }).systemPrompt.includes(JUDGMENT_MARKER),
    );
    expect(judgmentCalls.length).toBe(1);

    const reply = await latestAgentMessage(room.id);
    const metadata = reply!.metadata as Record<string, any>;
    expect(metadata.recommendation?.assigneeAgentName).toBe("JamesSmith");
    expect(metadata.delegationReceipt?.outcome).toBe("materialized");
  });

  it("RESUMPTION (founder acceptance case): a greeting-referenced continuation ADVANCES the existing work; zero duplicates; receipts for every action", async () => {
    const { app, company, room, userId } = await seedCompany("resume");
    const shirley = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, company.id), eq(agents.name, "ShirleyNguyen")))
      .then((rows) => rows[0]!);
    // The VAN-241 shape: parked in review on the founder, no agent assignee.
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "DH-241",
        title: "Look into why the organization view doesn’t refresh after new agents are created",
        status: "in_review",
        assigneeUserId: userId,
      })
      .returning()
      .then((rows) => rows[0]!);
    // The last worker who actually touched it (executor fallback source).
    await db.insert(issueComments).values({
      companyId: company.id,
      issueId: issue.id,
      authorAgentId: shirley.id,
      body: "Run summary: found the cache invalidation path; verification blocked.",
    });
    // The greeting that solicited continuation, carrying the durable target.
    await db.insert(roomMessages).values({
      roomId: room.id,
      companyId: company.id,
      authorType: "agent",
      authorAgentId: (await db
        .select()
        .from(agents)
        .where(and(eq(agents.companyId, company.id), eq(agents.role, "ceo")))
        .then((rows) => rows[0]!)).id,
      body: "Still here. Want to keep going on the organization view work?",
      metadata: {
        sessionOpen: true,
        greetingKind: "soft_reopen",
        hideInTranscript: true,
        referencedWork: { issueId: issue.id, identifier: "DH-241", title: issue.title },
      },
    });
    mockStreamLlm.mockImplementation(async (input: { onChunk?: (t: string) => void }) => {
      input.onChunk?.("I'll delegate the investigation to the engineering team right away.");
      return "I'll delegate the investigation to the engineering team right away.";
    });

    const res = await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: "Yes, please continue with that work" });
    expect(res.status).toBe(200);

    // Zero duplicates: still exactly one issue, and no card anywhere.
    const issueRows = await db.select().from(issues).where(eq(issues.companyId, company.id));
    expect(issueRows.length).toBe(1);
    const reply = await latestAgentMessage(room.id);
    const metadata = reply!.metadata as Record<string, any>;
    expect(metadata.recommendation).toBeUndefined();
    expect(metadata.resumeReceipt).toEqual({ issueId: issue.id, outcome: "resumed" });
    // Async handoff ends the synchronous conversation (founder rule): the
    // resumed reply carries the session-closing disposition the client
    // already honors.
    expect(metadata.voiceDisposition).toBe("idle");
    // The model's theater was discarded for the deterministic resume prose.
    expect(reply!.body).toContain("resuming it rather than creating a duplicate");
    expect(reply!.body).toContain("ShirleyNguyen");
    expect(reply!.body).not.toContain("I'll delegate the investigation");
    // The EXISTING work advanced: reassigned to the last real worker, todo,
    // founder ownership released, wake queued.
    const updated = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(updated.status).toBe("todo");
    expect(updated.assigneeAgentId).toBe(shirley.id);
    expect(updated.assigneeUserId).toBeNull();
    expect(mockWakeup).toHaveBeenCalledWith(shirley.id, expect.anything());
    // The commitment spine adopted the pre-spine work with receipts.
    const record = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.companyId, company.id))
      .then((rows) => rows[0]!);
    expect(record.kind).toBe("delegation");
    expect(record.issueId).toBe(issue.id);
    expect(record.completionState).toBe("work_created");
    expect(record.evidence.some((e) => e.refType === "issue_resumed" && e.tier === "verified_result")).toBe(true);
    expect(await ownedWorkRowCount(company.id)).toBe(0);
  });

  it("RESUMPTION with a genuinely pending decision surfaces THAT decision and touches nothing", async () => {
    const { app, company, room, userId } = await seedCompany("resume-blocked");
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "DH-242",
        title: "Ship the billing reconciliation report",
        status: "in_review",
        assigneeUserId: userId,
      })
      .returning()
      .then((rows) => rows[0]!);
    const { issueThreadInteractions } = await import("@paperclipai/db");
    await db.insert(issueThreadInteractions).values({
      companyId: company.id,
      issueId: issue.id,
      kind: "request_confirmation",
      idempotencyKey: `harness-pending:${issue.id}`,
      status: "pending",
      title: "Worker run finished: review outcome",
      continuationPolicy: "none",
      notificationCategory: "action_confirmation",
      notificationUrgency: "normal",
      payload: { version: 1, prompt: "Review the run summary and confirm the outcome." },
    });
    const ceo = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, company.id), eq(agents.role, "ceo")))
      .then((rows) => rows[0]!);
    await db.insert(roomMessages).values({
      roomId: room.id,
      companyId: company.id,
      authorType: "agent",
      authorAgentId: ceo.id,
      body: "Still here. Want to keep going on the billing report work?",
      metadata: {
        sessionOpen: true,
        greetingKind: "soft_reopen",
        hideInTranscript: true,
        referencedWork: { issueId: issue.id, identifier: "DH-242", title: issue.title },
      },
    });
    mockStreamLlm.mockImplementation(async (input: { onChunk?: (t: string) => void }) => {
      input.onChunk?.("Sure, continuing.");
      return "Sure, continuing.";
    });

    const res = await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: "yes continue" });
    expect(res.status).toBe(200);

    const reply = await latestAgentMessage(room.id);
    const metadata = reply!.metadata as Record<string, any>;
    expect(metadata.resumeReceipt?.outcome).toBe("decision_needed");
    // A pending question keeps the floor open: no session-closing disposition.
    expect(metadata.voiceDisposition).toBeUndefined();
    expect(reply!.body).toContain("Review the run summary and confirm the outcome.");
    // Nothing moved: the decision is the blocker, not the dispatch.
    const untouched = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(untouched.status).toBe("in_review");
    expect(untouched.assigneeUserId).toBe(userId);
    expect(mockWakeup).not.toHaveBeenCalled();
    const issueRows = await db.select().from(issues).where(eq(issues.companyId, company.id));
    expect(issueRows.length).toBe(1);
  });

  it("RESUMPTION guards (review B2/B4/S1): founder_input blocks and finished work surface decisions; wake failure is receipted and honest", async () => {
    const { company, room, userId } = await seedCompany("resume-guards");
    const { resumeCommitmentWork } = await import("../services/commitment-resume.js");

    // B4: blocked(founder_input) is a decision, never a silent re-dispatch.
    const blocked = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "DH-301",
        title: "Rework the pricing page",
        status: "blocked",
        blockedReasonType: "founder_input",
        assigneeUserId: userId,
      })
      .returning()
      .then((rows) => rows[0]!);
    const blockedOutcome = await resumeCommitmentWork(db, {
      companyId: company.id,
      roomId: room.id,
      target: { issueId: blocked.id, identifier: "DH-301", title: blocked.title, greetingMessageId: null },
      continuationMessageId: (await db
        .insert(roomMessages)
        .values({ roomId: room.id, companyId: company.id, authorType: "user", authorUserId: userId, body: "yes continue" })
        .returning()
        .then((rows) => rows[0]!)).id,
      continuationBody: "yes continue",
      actorUserId: userId,
      updateIssue: async () => {
        throw new Error("must not be called");
      },
      queueWake: async () => {
        throw new Error("must not be called");
      },
    });
    expect(blockedOutcome.kind).toBe("decision_needed");
    expect(
      (await db.select().from(issues).where(eq(issues.id, blocked.id)).then((r) => r[0]!)).status,
    ).toBe("blocked");

    // S1: done work is a reopen decision, not existing authority.
    const done = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "DH-302",
        title: "Write the launch email",
        status: "done",
      })
      .returning()
      .then((rows) => rows[0]!);
    const originMsg = await db
      .insert(roomMessages)
      .values({ roomId: room.id, companyId: company.id, authorType: "user", authorUserId: userId, body: "keep going" })
      .returning()
      .then((rows) => rows[0]!);
    const doneOutcome = await resumeCommitmentWork(db, {
      companyId: company.id,
      roomId: room.id,
      target: { issueId: done.id, identifier: "DH-302", title: done.title, greetingMessageId: null },
      continuationMessageId: originMsg.id,
      continuationBody: "keep going",
      actorUserId: userId,
      updateIssue: async () => {
        throw new Error("must not be called");
      },
      queueWake: async () => {
        throw new Error("must not be called");
      },
    });
    expect(doneOutcome.kind).toBe("decision_needed");
    if (doneOutcome.kind !== "decision_needed") throw new Error("unreachable");
    expect(doneOutcome.prose).toContain("already done");

    // B2: wake failure after reassignment is receipted and HONEST — the
    // prose admits the reassignment instead of denying it.
    const shirley = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, company.id), eq(agents.name, "ShirleyNguyen")))
      .then((rows) => rows[0]!);
    const wakeIssue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "DH-303",
        title: "Fix the export job",
        status: "in_review",
        assigneeAgentId: shirley.id,
      })
      .returning()
      .then((rows) => rows[0]!);
    const wakeMsg = await db
      .insert(roomMessages)
      .values({ roomId: room.id, companyId: company.id, authorType: "user", authorUserId: userId, body: "resume it" })
      .returning()
      .then((rows) => rows[0]!);
    const wakeOutcome = await resumeCommitmentWork(db, {
      companyId: company.id,
      roomId: room.id,
      target: { issueId: wakeIssue.id, identifier: "DH-303", title: wakeIssue.title, greetingMessageId: null },
      continuationMessageId: wakeMsg.id,
      continuationBody: "resume it",
      actorUserId: userId,
      updateIssue: async (issueId, data) => {
        await db
          .update(issues)
          .set({ status: data.status, assigneeAgentId: data.assigneeAgentId, assigneeUserId: data.assigneeUserId })
          .where(eq(issues.id, issueId));
      },
      queueWake: async () => {
        throw new Error("wake transport down");
      },
    });
    expect(wakeOutcome.kind).toBe("resumed");
    if (wakeOutcome.kind !== "resumed") throw new Error("unreachable");
    expect(wakeOutcome.prose).toContain("couldn't");
    expect(wakeOutcome.prose).toContain("reassigned");
    expect(wakeOutcome.prose).not.toContain("Nothing was changed");
    const mutated = await db.select().from(issues).where(eq(issues.id, wakeIssue.id)).then((r) => r[0]!);
    expect(mutated.status).toBe("todo");
    const record = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.issueId, wakeIssue.id))
      .then((rows) => rows[0]!);
    expect(record.evidence.some((e) => e.refType === "issue_resumed" && e.tier === "verified_result")).toBe(true);
    expect(record.evidence.some((e) => e.refType === "issue_resume_wake_failed" && e.tier === "blocker")).toBe(true);
  });

  it("P2b: the greeting briefs from the RECORD (receipts, tiers, referencedWork), marks delivered, and the facilitator prompt carries the receipts block", async () => {
    const { app, company, room } = await seedCompany("briefing");
    const shirley = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, company.id), eq(agents.name, "ShirleyNguyen")))
      .then((rows) => rows[0]!);
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "DH-401",
        title: "Look into why the organization view doesn’t refresh after new agents are created",
        status: "in_review",
      })
      .returning()
      .then((rows) => rows[0]!);
    const origin = await db
      .insert(roomMessages)
      .values({ roomId: room.id, companyId: company.id, authorType: "user", authorUserId: "u", body: "have the engineering team look into it" })
      .returning()
      .then((rows) => rows[0]!);
    const { commitmentRecordService } = await import("../services/commitment-records.js");
    const svc = commitmentRecordService(db);
    const record = await svc.create({
      companyId: company.id,
      kind: "delegation",
      idempotencyKey: `p2b-fixture:${issue.id}`,
      originRoomId: room.id,
      originMessageId: origin.id,
      requestExcerpt: "have the engineering team look into it",
      requestedAt: new Date(),
      executorAgentId: shirley.id,
    });
    await svc.linkIssue(record.id, issue.id, shirley.id);
    await svc.transitionCompletion(record.id, "work_created", {
      refType: "issue", refId: issue.id, tier: "verified_result", label: "DH-401",
    });
    await svc.transitionCompletion(record.id, "executing", {
      refType: "heartbeat_run", refId: issue.id, tier: "verified_result", label: "worker run",
    });
    await svc.transitionCompletion(record.id, "work_completed", {
      refType: "heartbeat_run_output", refId: issue.id, tier: "unverified_worker_claim",
      label: "found the stale cache path; verification blocked by the worker environment",
    });
    await svc.transitionDelivery(record.id, "delivery_pending", {
      refType: "issue_thread_interaction", refId: issue.id,
    });

    // A prior first-use greeting exists, so this open resolves session_open.
    await db.insert(roomMessages).values({
      roomId: room.id,
      companyId: company.id,
      authorType: "agent",
      body: "Hey, I'm Proxy.",
      metadata: { greetingKind: "first_use", sessionOpen: true, hideInTranscript: true },
    });
    // The founder answered, so the next open resolves session_open (not a
    // soft_reopen nudge).
    await db.insert(roomMessages).values({
      roomId: room.id,
      companyId: company.id,
      authorType: "user",
      authorUserId: "u",
      body: "thanks",
    });
    // Session-open: the greeting comes from the record, not stitched titles.
    const openRes = await request(app)
      .post(`/api/companies/${company.id}/conference-rooms/${room.id}/session-open`)
      .send({ channel: "voice" });
    expect(openRes.status).toBe(201);
    const greeting = await latestAgentMessage(room.id);
    // Slice 2: the SUBJECT is spoken, never the stored title (founder contract).
    expect(greeting!.body).toContain(
      "ShirleyNguyen reports finishing the organization view refresh issue (DH-401)",
    );
    expect(greeting!.body).not.toContain("doesn’t refresh after new agents are created");
    expect(greeting!.body).toContain("Ask me what happened for the details.");
    const gmeta = greeting!.metadata as Record<string, any>;
    expect(gmeta.referencedWork?.issueId).toBe(issue.id);
    // Delivered, with the greeting as the receipt.
    const after = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.id, record.id))
      .then((rows) => rows[0]!);
    expect(after.deliveryState).toBe("delivered");
    expect(after.evidence.some((e) => e.refType === "room_message" && e.refId === greeting!.id)).toBe(true);

    // Facilitator turn: the receipts block rides the system prompt, so
    // "what happened?" is answerable from durable truth.
    mockStreamLlm.mockImplementation(async (input: { onChunk?: (t: string) => void }) => {
      input.onChunk?.("Here is what happened.");
      return "Here is what happened.";
    });
    const res = await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: "What happened?" });
    expect(res.status).toBe(200);
    const streamCall = mockStreamLlm.mock.calls.find((c) =>
      ((c[0] as { systemPrompt?: string }).systemPrompt ?? "").includes("Recent delegated work results"),
    );
    expect(streamCall).toBeTruthy();
    const prompt = (streamCall![0] as { systemPrompt: string }).systemPrompt;
    expect(prompt).toContain('Worker REPORTED (unverified; say "reported", never assert): found the stale cache path');
    expect(prompt).toContain("worked by ShirleyNguyen");

    // Slice 2: the ANSWER is deterministic — receipts in, chief-of-staff
    // prose out, the model's text discarded. Founder contract: reported vs
    // verified split, next-state interpretation, receipts on the reply, and
    // the conversation ends (no pending decision).
    const answer = await latestAgentMessage(room.id);
    expect(answer!.body).toContain(
      "ShirleyNguyen investigated the organization view refresh issue.",
    );
    expect(answer!.body).toContain(
      "What was reported, not yet verified: found the stale cache path",
    );
    expect(answer!.body).toContain("The next step is to verify the reported result");
    expect(answer!.body).not.toContain("Here is what happened.");
    expect(answer!.body).not.toMatch(/I['’]ll follow up/i);
    const ameta = answer!.metadata as Record<string, any>;
    expect(ameta.briefingAnswerReceipt).toMatchObject({ issueId: issue.id, outcome: "answered" });
    expect(ameta.voiceDisposition).toBe("idle");
    expect(ameta.briefingPromptInjected).toBe(true);
    // The answer keeps naming the work: follow-ups resolve against it.
    expect(ameta.referencedWork?.issueId).toBe(issue.id);
  });

  it("EXPLICIT-ID rerun (founder replay 2026-08-10): the live STT utterance resumes the existing issue — no card, no lookup, session ends", async () => {
    const { app, company, room } = await seedCompany("explicit");
    // Live shape: the spoken prefix matches the company's configured one
    // ("van 241" under prefix VAN). The prefix gate (review B2/B3) trusts
    // space-normalization only for the configured prefix.
    await db.update(companies).set({ issuePrefix: "DH" }).where(eq(companies.id, company.id));
    const shirley = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, company.id), eq(agents.name, "ShirleyNguyen")))
      .then((rows) => rows[0]!);
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "DH-501",
        title: "Look into why the organization view doesn’t refresh after new agents are created",
        status: "in_review",
        assigneeAgentId: shirley.id,
      })
      .returning()
      .then((rows) => rows[0]!);

    // The model improvises card theater, exactly like the live failure. The
    // deterministic path must discard it.
    mockStreamLlm.mockImplementation(async (input: { onChunk?: (t: string) => void }) => {
      const theater =
        "I'll reassign the task to Shirley Nguyen to rerun DH-501. Here's the task recommendation for this action:\n\n\n\nPlease accept to proceed.";
      input.onChunk?.(theater);
      return theater;
    });
    const res = await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: "Can you rerun the TAS dh 501?" });
    expect(res.status).toBe(200);

    const reply = await latestAgentMessage(room.id);
    // Deterministic rerun prose: subject-based, honest, model theater gone.
    expect(reply!.body).toContain("Rerunning the organization view refresh issue (DH-501)");
    expect(reply!.body).toContain("ShirleyNguyen is picking it back up now.");
    expect(reply!.body).not.toContain("recommendation");
    expect(reply!.body).not.toContain("Please accept");
    const meta = reply!.metadata as Record<string, any>;
    expect(meta.resumeReceipt).toMatchObject({
      issueId: issue.id,
      outcome: "resumed",
      command: "explicit_id",
    });
    // Terminal action closes the voice session (founder acceptance rule 2).
    expect(meta.voiceDisposition).toBe("idle");
    expect(meta.recommendation).toBeUndefined();
    // The existing issue advanced; nothing new was minted.
    const after = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(after.status).toBe("todo");
    expect(after.assigneeAgentId).toBe(shirley.id);
    expect(
      await db.select().from(issues).where(eq(issues.companyId, company.id)),
    ).toHaveLength(1);
    expect(await ownedWorkRowCount(company.id)).toBe(0);
  });

  it("EXPLICIT-ID rerun of a nonexistent task: definitive honest inability, session ends, nothing minted", async () => {
    const { app, company, room } = await seedCompany("explicit404");
    // A sibling identifier establishes the prefix as this company's: DH-999
    // is plausible because DH-500 exists (live shape: VAN-999 vs VAN-241).
    await db.insert(issues).values({
      companyId: company.id,
      identifier: "DH-500",
      title: "Ship the exports fix",
      status: "todo",
    });
    mockStreamLlm.mockImplementation(async (input: { onChunk?: (t: string) => void }) => {
      input.onChunk?.("Let me create that task for you.");
      return "Let me create that task for you.";
    });
    const res = await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: "rerun DH-999" });
    expect(res.status).toBe(200);
    const reply = await latestAgentMessage(room.id);
    expect(reply!.body).toBe(
      "I couldn't find a task with the ID DH-999, so I haven't changed anything.",
    );
    const meta = reply!.metadata as Record<string, any>;
    expect(meta.resumeReceipt).toMatchObject({ outcome: "not_found", command: "explicit_id" });
    expect(meta.voiceDisposition).toBe("idle");
    expect(await db.select().from(issues).where(eq(issues.companyId, company.id))).toHaveLength(1);
    expect(await ownedWorkRowCount(company.id)).toBe(0);
  });

  it("non-delegation turns keep today's owned-work routing (control)", async () => {
    const { app, company, room } = await seedCompany("control");
    mockStreamLlm.mockImplementation(
      async (input: { onChunk?: (text: string) => void }) => {
        input.onChunk?.(DEFERRAL_PROSE);
        return DEFERRAL_PROSE;
      },
    );

    const res = await request(app)
      .post(`/api/conference-rooms/${room.id}/facilitator/stream`)
      .send({ body: "What did we decide about onboarding last week?" });
    expect(res.status).toBe(200);

    const reply = await latestAgentMessage(room.id);
    const metadata = reply!.metadata as Record<string, any>;
    expect(metadata.delegationReceipt).toBeUndefined();
    // The legacy investigation path is intact for genuine discovery turns.
    expect(await ownedWorkRowCount(company.id)).toBeGreaterThan(0);

    // CommitmentRecord P1: even Proxy's own investigation is a commitment,
    // work_created with the enqueued job as platform-fact evidence.
    const record = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.companyId, company.id))
      .then((rows) => rows[0]);
    expect(record?.kind).toBe("self_investigation");
    expect(record?.completionState).toBe("work_created");
    expect(record?.evidence.some((e) => e.refType === "owned_work_job" && e.tier === "verified_result")).toBe(true);
  });
});
