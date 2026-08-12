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
  rooms,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// ---------------------------------------------------------------------------
// Founder's required proof: the first-run intro is SERVER-AUTHORITATIVE.
//
// This drives the REAL session-open route + REAL conference-room service +
// REAL Postgres rows, so the jsonb metadata predicate that decides "has this
// room already seen its first_use greeting?" runs for real. The seam under
// test (deriving firstUseIntroDelivered from persisted state instead of the
// client body flag) is NOT mocked. Only sibling-route dependencies (LLM
// stream, model providers, phantom routing, heartbeat) are faked, none of
// which the session-open path invokes.
//
// Mutation proof: revert the handler to
//   firstUseIntroDelivered: body.firstUseIntroDelivered === true
// and case (b)/(c) below flip back to first_use and FAIL. Verified red then
// restored during authoring.
// ---------------------------------------------------------------------------

vi.setConfig({ testTimeout: 30_000 });

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

vi.mock("../services/board-chat-llm-stream.js", () => ({
  streamBoardChatLlm: vi.fn(),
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
  heartbeatService: () => ({ wakeup: vi.fn(async () => {}) }),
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

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping session-open first-use authority tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("session-open: server-authoritative first-use intro", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-session-open-first-use-");
    db = createDb(tempDb.connectionString);
    await db
      .update(instanceSettings)
      .set({ experimental: { enableConferenceRoomMultiplayer: true } });
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Fresh company + owner + conference room + CEO agent, plus the mounted app. */
  async function seedRoomFixture(label: string) {
    const userId = `user-${randomUUID()}`;
    const company = await db
      .insert(companies)
      .values({
        name: `Session Open ${label}`,
        issuePrefix: `SO${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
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

    const actor = boardActor({ userId, companyIds: [company.id] });
    const app = await createApp(db, actor);
    // GET the room to auto-provision the CEO facilitator agent (findCeoAgent).
    const roomRes = await request(app).get(`/api/conference-rooms/${room.id}`);
    expect(roomRes.status).toBe(200);
    const ceo = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, company.id), eq(agents.role, "ceo")))
      .then((rows) => rows[0]!);
    expect(ceo).toBeTruthy();
    return { app, company, room, userId };
  }

  function sessionOpen(
    app: express.Express,
    companyId: string,
    roomId: string,
    body?: Record<string, unknown>,
  ) {
    const req = request(app).post(
      `/api/companies/${companyId}/conference-rooms/${roomId}/session-open`,
    );
    return body === undefined ? req.send() : req.send(body);
  }

  // (a) First session-open on a fresh room → the intro is delivered exactly once.
  it("(a) delivers the first_use intro on the first session-open of a fresh room", async () => {
    const { app, company, room } = await seedRoomFixture("first-run");

    const res = await sessionOpen(app, company.id, room.id);
    expect(res.status).toBe(201);
    expect(res.body.metadata.greetingKind).toBe("first_use");

    // Copy-change guard: the intro now speaks to projects AND companies.
    expect(res.body.body).toContain("projects and companies");
    expect(res.body.body).toMatch(/I'm Proxy/i);
  });

  // (b) A returning client that sends firstUseIntroDelivered:false — or omits it
  // entirely (c) — cannot replay the intro, because the server derives authority
  // from the persisted first_use greeting written by (a). This is the core proof.
  it("(b) cannot replay first_use by sending firstUseIntroDelivered:false", async () => {
    const { app, company, room } = await seedRoomFixture("replay-false");

    const first = await sessionOpen(app, company.id, room.id);
    expect(first.status).toBe(201);
    expect(first.body.metadata.greetingKind).toBe("first_use");

    const second = await sessionOpen(app, company.id, room.id, {
      firstUseIntroDelivered: false,
    });
    expect(second.status).toBe(201);
    expect(second.body.metadata.greetingKind).not.toBe("first_use");
    expect(["session_open", "soft_reopen"]).toContain(second.body.metadata.greetingKind);
  });

  it("(c) cannot replay first_use by omitting the flag entirely", async () => {
    const { app, company, room } = await seedRoomFixture("replay-omitted");

    const first = await sessionOpen(app, company.id, room.id);
    expect(first.status).toBe(201);
    expect(first.body.metadata.greetingKind).toBe("first_use");

    // Field omitted entirely (schema default is false — same client-hint value).
    const second = await sessionOpen(app, company.id, room.id, {});
    expect(second.status).toBe(201);
    expect(second.body.metadata.greetingKind).not.toBe("first_use");
    expect(["session_open", "soft_reopen"]).toContain(second.body.metadata.greetingKind);
  });
});
