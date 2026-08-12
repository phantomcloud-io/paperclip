import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  instanceSettings,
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
const mockWakeup = vi.hoisted(() => vi.fn());

// LLM synthesis is a dependency of the suppression path under test, not the
// seam: the responsibility parse, the investigation resolution, the quiet
// competence gate, and recommendation persistence all run for real below on
// the real route + real service + real Postgres rows.
vi.mock("../services/board-chat-llm-stream.js", () => ({
  streamBoardChatLlm: mockStreamLlm,
}));

vi.mock("../services/model-providers.js", () => ({
  modelProviderService: () => ({
    resolveDefaultForConcierge: async () => ({
      provider: "openai",
      model: "gpt-test",
      apiKey: "sk-test",
      apiBaseUrl: undefined,
      bedrock: undefined,
    }),
  }),
  hasDirectModelCredentials: () => true,
}));

vi.mock("../services/stream-via-phantom.js", () => ({
  resolvePhantomRouting: async () => ({ route: "direct" }),
  streamViaPhantom: vi.fn(),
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

const RESPONSIBILITY = (kind: string, extra: Record<string, unknown> = {}) =>
  `\n%%RESPONSIBILITY%%\n${JSON.stringify({ kind, owner: "proxy", ...extra })}\n%%/RESPONSIBILITY%%`;

const RECOMMENDATION = (payload: Record<string, unknown>) =>
  `\n%%RECOMMENDATION%%\n${JSON.stringify(payload)}\n%%/RECOMMENDATION%%`;

const CREATE_PROJECT_CARD = {
  kind: "organization_change",
  action: "create_project",
  title: "Create Phantom Agent",
  projectName: "Phantom Agent",
  reason: "Repeated agent work deserves its own home",
  benefit: "Keeps Personal clean and groups related tasks",
};

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping responsibility suppression tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("recommendation survival across responsibility turns", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-responsibility-rec-");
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
    mockWakeup.mockReset();
    mockWakeup.mockImplementation(async () => {});
  });

  async function seedRoomFixture(label: string) {
    const userId = `user-${randomUUID()}`;
    const company = await db
      .insert(companies)
      .values({
        name: `Responsibility ${label}`,
        issuePrefix: `RR${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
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
    await db.insert(agents).values({
      companyId: company.id,
      name: "Repo Engineer",
      role: "engineer",
      title: "Engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
    });

    const actor = boardActor({ userId, companyIds: [company.id] });
    const app = await createApp(db, actor);
    const roomRes = await request(app).get(`/api/conference-rooms/${room.id}`);
    expect(roomRes.status).toBe(200);
    const ceo = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, company.id), eq(agents.role, "ceo")))
      .then((rows) => rows[0]!);
    expect(ceo).toBeTruthy();
    return { app, company, room, userId, ceo };
  }

  /** The recommendation persisted on the latest facilitator reply, if any. */
  async function readLatestRecommendation(roomId: string) {
    const rows = await db
      .select()
      .from(roomMessages)
      .where(eq(roomMessages.roomId, roomId));
    const agentRows = rows
      .filter((row) => row.authorType === "agent")
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    const latest = agentRows[agentRows.length - 1];
    const metadata = latest?.metadata as Record<string, any> | null;
    return (metadata?.recommendation ?? null) as Record<string, unknown> | null;
  }

  async function streamTurn(app: express.Express, roomId: string, body: string, reply: string) {
    mockStreamLlm.mockImplementation(async ({ onChunk }: { onChunk: (text: string) => void }) => {
      onChunk(reply);
    });
    const res = await request(app)
      .post(`/api/conference-rooms/${roomId}/facilitator/stream`)
      .send({ body });
    expect(res.status).toBe(200);
    return res;
  }

  it("keeps an organization_change card on an organization_judgment responsibility turn", async () => {
    const { app, room } = await seedRoomFixture("org-change-survives");
    await streamTurn(
      app,
      room.id,
      "So first we need to create a new project called Phantom Agent.",
      `Phantom Agent deserves its own home, so work stops piling into Personal.${RECOMMENDATION(
        CREATE_PROJECT_CARD,
      )}${RESPONSIBILITY("organization_judgment", {
        answered: true,
        grounded: false,
        needsApproval: false,
        backgroundAllowed: true,
      })}`,
    );

    const recommendation = await readLatestRecommendation(room.id);
    expect(recommendation).not.toBeNull();
    expect(recommendation?.kind).toBe("organization_change");
    expect(recommendation?.action).toBe("create_project");
    expect(recommendation?.projectName).toBe("Phantom Agent");
    expect(recommendation?.status).toBe("pending");
  });

  it("keeps a task card on a produce_work responsibility turn", async () => {
    const { app, room } = await seedRoomFixture("produce-work-survives");
    await streamTurn(
      app,
      room.id,
      "Please build the launch checklist for the mobile release.",
      `Here is the shape of that work.${RECOMMENDATION({
        kind: "task",
        title: "Draft launch checklist",
        description: "Checklist covering launch prep",
      })}${RESPONSIBILITY("produce_work", { answered: true, grounded: false })}`,
    );

    const recommendation = await readLatestRecommendation(room.id);
    expect(recommendation).not.toBeNull();
    expect(recommendation?.kind).toBe("task");
    expect(recommendation?.title).toBe("Draft launch checklist");
  });

  it("posts an unbacked promise reply unchanged: the commitment lint observes, never blocks", async () => {
    const { app, room } = await seedRoomFixture("lint-log-only");
    const promise =
      "Absolutely. I'll create the new project titled Phantom Agent. Please hold on for a moment.";
    await streamTurn(
      app,
      room.id,
      "So first we need to create a new project called Phantom Agent.",
      promise,
    );

    const rows = await db.select().from(roomMessages).where(eq(roomMessages.roomId, room.id));
    const agentRows = rows
      .filter((row) => row.authorType === "agent")
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    const latest = agentRows[agentRows.length - 1];
    // Log-only: the reply reaches the human byte-for-byte, nothing is rewritten
    // or withheld. The lint's only output is a log line.
    expect(latest?.body).toBe(promise);
    expect(await readLatestRecommendation(room.id)).toBeNull();
  });

  // Founder acceptance 2026-08-06: the product must not require imperative
  // wording to be capable of acting. All four phrasings of the same structural
  // ask must keep the card. Question-phrased asks previously tripped
  // hasQuestionSentence and lost it.
  it.each([
    ["imperative", "Create a project called Phantom Agent."],
    ["question", "Can you create a project called Phantom Agent?"],
    ["desire", "I want a new Phantom Agent project."],
    ["set up", "Set up a project for Phantom Agent."],
    ["where-question", "Where should the Phantom Agent project live?"],
  ])("keeps the structural card for a %s phrasing", async (label, humanText) => {
    const { app, room } = await seedRoomFixture(`phrasing-${label}`);
    await streamTurn(
      app,
      room.id,
      humanText,
      `Phantom Agent deserves its own home.${RECOMMENDATION(
        CREATE_PROJECT_CARD,
      )}${RESPONSIBILITY("organization_judgment", { answered: true, grounded: false })}`,
    );

    const recommendation = await readLatestRecommendation(room.id);
    expect(recommendation).not.toBeNull();
    expect(recommendation?.kind).toBe("organization_change");
    expect(recommendation?.action).toBe("create_project");
  });

  it("still suppresses cards on an ungrounded knowledge_retrieval responsibility turn", async () => {
    const { app, room } = await seedRoomFixture("knowledge-suppressed");
    await streamTurn(
      app,
      room.id,
      "What did we decide about the payments vendor?",
      `I do not have the specifics yet. Would you like me to create a task to follow up?${RECOMMENDATION(
        {
          kind: "task",
          title: "Follow up on payments vendor decision",
          description: "Check past discussions",
        },
      )}${RESPONSIBILITY("knowledge_retrieval", { answered: false, grounded: false })}`,
    );

    expect(await readLatestRecommendation(room.id)).toBeNull();
  });

  it("still suppresses cards on a recall turn with no responsibility block (legacy path)", async () => {
    const { app, room } = await seedRoomFixture("legacy-suppressed");
    await streamTurn(
      app,
      room.id,
      "What did we decide about the payments vendor?",
      `I do not have the specifics yet. Would you like me to create a task to follow up?${RECOMMENDATION(
        {
          kind: "task",
          title: "Follow up on payments vendor decision",
          description: "Check past discussions",
        },
      )}`,
    );

    expect(await readLatestRecommendation(room.id)).toBeNull();
  });
});
