import express from "express";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { rooms, agents, authUsers, roomMessages } from "@paperclipai/db";
import {
  buildUserModelTurnDirective,
  DELEGATION_TURN_DIRECTIVE_PREFIX,
  OFFER_SETTLEMENT_TURN_DIRECTIVE_PREFIX,
  USER_MODEL_TURN_DIRECTIVE_PREFIX,
} from "../services/conference-room-facilitator-stream.js";

// ---------------------------------------------------------------------------
// Route-level proof for the ephemeral post-history turn-directive. Drives the
// REAL facilitator/stream handler (its message assembly, append, and stream
// dispatch run for real) and observes two things a unit test cannot:
//   1. the ACTUAL messages array handed to the model (captured from the stream
//      dependency), and
//   2. that the directive is NEVER written to the persisted room_messages store.
// Only DEPENDENCIES are faked (services that supply inputs / perform side
// effects); the assembly seam under test is untouched.
// ---------------------------------------------------------------------------

type StoredMessage = {
  id: string;
  roomId: string;
  authorType: string;
  authorUserId: string | null;
  authorAgentId: string | null;
  body: string;
  metadata: Record<string, unknown> | null;
};

const h = vi.hoisted(() => ({
  store: [] as StoredMessage[],
  // Rows returned by the fake db for direct roomMessages selects (the
  // handoff branch loads the advisor message straight from the db).
  dbRoomMessages: [] as StoredMessage[],
  streamMock: vi.fn(),
  postFacilitatorReplyMock: vi.fn(),
  acceptRecMock: vi.fn(),
  ownedWorkMock: vi.fn(),
  userModelMarkdown: "" as string,
  /** Main facilitator stream output (default: empty = no reply persisted). */
  mainStreamOutput: "" as string,
  /** Constrained materialization call output (JSON string). */
  materializationOutput: "" as string,
}));

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  exec: vi.fn(),
  execSync: vi.fn(),
  execFileSync: vi.fn(),
}));

vi.mock("../middleware/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimental: vi.fn().mockResolvedValue({
      enableConferenceRoomMultiplayer: true,
      enableCrossCompanyProjectRooms: false,
    }),
  }),
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({ wakeup: vi.fn() }),
}));

vi.mock("../services/conference-rooms.js", () => ({
  conferenceRoomService: () => ({
    listMessages: vi.fn(async () => [...h.store]),
    postMessage: vi.fn(async (_roomId: string, body: { body: string }) => {
      const msg: StoredMessage = {
        id: `user-msg-${h.store.length + 1}`,
        roomId: "room-1",
        authorType: "user",
        authorUserId: "user-1",
        authorAgentId: null,
        body: body.body,
        metadata: null,
      };
      h.store.push(msg);
      return msg;
    }),
    getRoom: vi.fn(async () => ({
      participants: [{ role: "facilitator", agentId: "ceo-1" }],
    })),
    listSeatedAdvisors: vi.fn(async () => []),
    postFacilitatorReply: vi.fn(async (roomId: string, body: { body: string }) => {
      h.postFacilitatorReplyMock(body);
      const msg: StoredMessage = {
        id: `assistant-msg-${h.store.length + 1}`,
        roomId,
        authorType: "agent",
        authorUserId: null,
        authorAgentId: "ceo-1",
        body: body.body,
        metadata: null,
      };
      h.store.push(msg);
      return msg;
    }),
    acceptRoomRecommendation: h.acceptRecMock,
    updateRoomMode: vi.fn(),
  }),
}));

vi.mock("../services/model-providers.js", () => ({
  hasDirectModelCredentials: () => true,
  modelProviderService: () => ({
    resolveDefaultForConcierge: vi.fn(async () => ({
      provider: "openai",
      model: "gpt-4o-mini",
      apiKey: "sk-test",
      apiBaseUrl: undefined,
      bedrock: undefined,
    })),
  }),
}));

vi.mock("../services/stream-via-phantom.js", () => ({
  resolvePhantomRouting: vi.fn(async () => ({ route: "direct" })),
  isPhantomChatRoute: (r: { route: string }) =>
    r.route === "phantom_platform" || r.route === "phantom_byok",
  streamViaPhantom: vi.fn(),
  llmFundingBlockedHttpBody: (code: string) => ({ error: "blocked", code }),
  PhantomTrialExhaustedError: class extends Error {},
  PhantomCredentialMissingError: class extends Error {},
}));

vi.mock("../services/board-chat-llm-stream.js", () => ({
  // Capture the ACTUAL assembled payload; produce no output so finalize skips
  // the assistant-reply persistence (keeps the store to pre-existing history).
  streamBoardChatLlm: (input: { systemPrompt?: string }) => {
    h.streamMock(input);
    if (input.systemPrompt?.includes("exactly ONE governed task")) {
      return Promise.resolve(h.materializationOutput);
    }
    return Promise.resolve(h.mainStreamOutput);
  },
}));

vi.mock("../services/working-understanding.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/working-understanding.js")>()),
  assembleWorkingUnderstanding: vi.fn(async () => ({
    knowledge: { adequacy: { adequate: false, topScore: 0 }, result: null, query: "q" },
    project: { turnHome: undefined, workingContextMarkdown: undefined, projectMemoryMarkdown: undefined },
    company: { markdown: undefined },
    person: { status: "loaded", markdown: h.userModelMarkdown },
  })),
  buildFacilitatorPromptInputsFromBundle: () => ({
    companyStateMarkdown: undefined,
    knowledgeMarkdown: undefined,
    promptOptions: { userModelMarkdown: h.userModelMarkdown },
  }),
}));

vi.mock("../services/understanding-sufficiency.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/understanding-sufficiency.js")>()),
  assessUnderstandingSufficiency: () => undefined,
  renderUnderstandingPostureMarkdown: () => "",
}));

vi.mock("../services/conference-room-facilitator-actions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/conference-room-facilitator-actions.js")>()),
  listAccessibleRoomsForActor: vi.fn(async () => []),
  processFacilitatorActOnBehalf: vi.fn(async (input: { fullResponse: string }) => ({
    cleanedResponse: input.fullResponse ?? "",
    actionResults: [],
  })),
}));

vi.mock("../services/owned-work-investigation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/owned-work-investigation.js")>()),
  applyOwnedWorkInvestigationEnqueue: vi.fn(async (_db: unknown, input: { assistantText: string; recommendation: unknown }) => ({
    ...(h.ownedWorkMock(input) ?? {}),
    assistantText: input.assistantText ?? "",
    recommendation: input.recommendation ?? null,
    knowledgeOutcome: "none",
    knowledgeDisposition: "none",
    ownedWorkJobId: null,
    inlineChunkIds: [],
    topScore: 0,
    knowledgeQueryHash: "",
  })),
}));

vi.mock("../services/conference-room-knowledge-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/conference-room-knowledge-context.js")>()),
  buildKnowledgeReceipt: () => ({}),
  knowledgeReceiptDispositionForOutcome: () => "none",
}));

vi.mock("./authz.js", () => ({
  getActorInfo: () => ({ actorType: "user", actorId: "user-1", agentId: null, runId: null }),
  assertBoard: () => {},
  assertBoardOrAgent: () => {},
  assertCompanyAccess: () => {},
}));

const ROOM = {
  id: "room-1",
  companyId: "company-1",
  projectId: "proj-1", // non-null disables act-on-behalf, keeping the path lean
  title: "Test Room",
  conversationMode: "discussion",
  modeObjective: null,
  metadata: null,
};
const AGENT_ROW = { id: "ceo-1", companyId: "company-1", name: "CEO", adapterConfig: null };
const USER_ROW = { id: "user-1", name: "Ben", email: "ben@example.com" };

function makeFakeDb() {
  const rowsFor = (table: unknown): unknown[] => {
    if (table === rooms) return [ROOM];
    if (table === agents) return [AGENT_ROW];
    if (table === authUsers) return [USER_ROW];
    if (table === roomMessages) return h.dbRoomMessages;
    return [];
  };
  const builder = () => {
    let current: unknown[] = [];
    const b: Record<string, unknown> = {
      from: (t: unknown) => {
        current = rowsFor(t);
        return b;
      },
      where: () => b,
      limit: () => b,
      orderBy: () => b,
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(current).then(resolve, reject),
    };
    return b;
  };
  return { select: () => builder() } as unknown as import("@paperclipai/db").Db;
}

async function createApp() {
  const { conferenceRoomRoutes } = await import("../routes/conference-rooms.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: unknown }).actor = {
      type: "board",
      source: "session",
      userId: "user-1",
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }],
    };
    next();
  });
  app.use("/api", conferenceRoomRoutes(makeFakeDb()));
  return app;
}

describe("facilitator/stream route: post-history turn-directive persistence proof", () => {
  beforeAll(async () => {
    // Pay the (cold) transform/import cost of the heavy route graph once, up
    // front, so it is not charged against an individual test's timeout.
    await import("../routes/conference-rooms.js");
  }, 60_000);
  beforeEach(() => {
    h.store.length = 0;
    h.dbRoomMessages.length = 0;
    // Pre-existing room history: one prior facilitator turn.
    h.store.push({
      id: "seed-agent-1",
      roomId: "room-1",
      authorType: "agent",
      authorUserId: null,
      authorAgentId: "ceo-1",
      body: "Hello, how can I help?",
      metadata: null,
    });
    h.streamMock.mockClear();
    h.postFacilitatorReplyMock.mockClear();
    h.acceptRecMock.mockClear();
    h.ownedWorkMock.mockClear();
    h.mainStreamOutput = "";
    h.materializationOutput = "";
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("appends the directive AFTER history as a system message and NEVER persists it", { timeout: 30_000 }, async () => {
    h.userModelMarkdown = [
      "## What is known about this user (approved)",
      "",
      "- Based on what you have shared so far: Commits fastest against hard deadlines. How to act: Propose a date",
    ].join("\n");

    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({ body: "Plan the launch." });

    expect(res.status).toBe(200);

    // 1) The ACTUAL payload handed to the model.
    expect(h.streamMock).toHaveBeenCalledTimes(1);
    const payload = h.streamMock.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    const msgs = payload.messages;
    const last = msgs[msgs.length - 1]!;
    expect(last.role).toBe("system");
    expect(last.content.startsWith(USER_MODEL_TURN_DIRECTIVE_PREFIX)).toBe(true);
    expect(last.content).toContain(h.userModelMarkdown);
    // Tier hedge survives verbatim into the model payload.
    expect(last.content).toContain("Based on what you have shared so far:");

    // Directive is strictly after the current user message.
    const userIdx = msgs.findIndex((m) => m.content === "[Ben]: Plan the launch.");
    expect(userIdx).toBeGreaterThanOrEqual(0);
    expect(msgs.length - 1).toBeGreaterThan(userIdx);
    // Exactly one system message, and it is the trailing directive (history
    // turns are user/assistant only).
    expect(msgs.filter((m) => m.role === "system")).toHaveLength(1);

    // 2) Persistence: the directive is NOWHERE in the room_messages store.
    for (const stored of h.store) {
      expect(stored.body).not.toContain(USER_MODEL_TURN_DIRECTIVE_PREFIX);
      expect(stored.authorType).not.toBe("system");
    }
    // The only user-authored persisted message is the human's own text.
    const userStored = h.store.filter((m) => m.authorType === "user");
    expect(userStored).toHaveLength(1);
    expect(userStored[0]!.body).toBe("Plan the launch.");
    // The assistant-reply persistence never received the directive.
    for (const call of h.postFacilitatorReplyMock.mock.calls) {
      expect((call[0] as { body: string }).body).not.toContain(
        USER_MODEL_TURN_DIRECTIVE_PREFIX,
      );
    }
  });

  it("a delegation turn stacks the delegation directive LAST, after the user-model directive, and persists neither", { timeout: 30_000 }, async () => {
    h.userModelMarkdown = "- Prefers dates over vibes. How to act: Propose a date";
    const delegationSentence =
      "Have the engineering team look into why the organization view in the mobile app doesn't refresh after new agents are created.";

    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({ body: delegationSentence });

    expect(res.status).toBe(200);
    const payload = h.streamMock.mock.calls.find(
      (c) => !(c[0] as { systemPrompt?: string }).systemPrompt?.includes("exactly ONE governed task"),
    )![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    const msgs = payload.messages;

    // Both post-history directives, in seam order: user model, then the
    // delegation turn requirement closest to the inference boundary.
    const systems = msgs.filter((m) => m.role === "system");
    expect(systems).toHaveLength(2);
    expect(msgs[msgs.length - 2]!.content.startsWith(USER_MODEL_TURN_DIRECTIVE_PREFIX)).toBe(true);
    const last = msgs[msgs.length - 1]!;
    expect(last.role).toBe("system");
    expect(last.content.startsWith(DELEGATION_TURN_DIRECTIVE_PREFIX)).toBe(true);
    expect(last.content).toContain('"the engineering team"');

    // Neither directive is ever persisted to room_messages.
    for (const stored of h.store) {
      expect(stored.body).not.toContain(DELEGATION_TURN_DIRECTIVE_PREFIX);
      expect(stored.body).not.toContain(USER_MODEL_TURN_DIRECTIVE_PREFIX);
      expect(stored.authorType).not.toBe("system");
    }
    const userStored = h.store.filter((m) => m.authorType === "user");
    expect(userStored).toHaveLength(1);
    expect(userStored[0]!.body).toBe(delegationSentence);
  });

  it("a non-delegation turn appends NO delegation directive", { timeout: 30_000 }, async () => {
    h.userModelMarkdown = "";

    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({ body: "can you look into why the organization view doesn't refresh?" });

    expect(res.status).toBe(200);
    const payload = h.streamMock.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(payload.messages.some((m) => m.role === "system")).toBe(false);
  });

  it("an advisor-handoff turn NEVER computes delegation, even from delegation-shaped agent text", { timeout: 30_000 }, async () => {
    h.userModelMarkdown = "";
    const advisorMsgId = "3f8a2e64-9a1b-4c2d-8e3f-5a6b7c8d9e0f";
    const advisorMsg: StoredMessage = {
      id: advisorMsgId,
      roomId: "room-1",
      authorType: "agent",
      authorUserId: null,
      authorAgentId: "advisor-1",
      body: "Have the engineering team look into the checkout flow before we commit.",
      metadata: null,
    };
    h.store.push(advisorMsg);
    h.dbRoomMessages.push(advisorMsg);

    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({ replyToAgentMessageId: advisorMsgId });

    expect(res.status).toBe(200);
    expect(h.streamMock).toHaveBeenCalledTimes(1);
    const payload = h.streamMock.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(payload.messages.some((m) => m.content.startsWith(DELEGATION_TURN_DIRECTIVE_PREFIX))).toBe(false);
    expect(payload.messages.some((m) => m.role === "system")).toBe(false);
  });

  it('"Yes." after Proxy\'s own prose offer appends the settlement directive LAST with the offer quoted, and persists nothing', { timeout: 30_000 }, async () => {
    h.userModelMarkdown = "";
    const offer =
      "If you'd like, I can assign them to investigate why the organization view in the Proxy mobile app isn't refreshing after new agents are created.";
    h.store.push(
      {
        id: "seed-user-q",
        roomId: "room-1",
        authorType: "user",
        authorUserId: "user-1",
        authorAgentId: null,
        body: "How are the engineering team?",
        metadata: null,
      },
      {
        id: "seed-offer-1",
        roomId: "room-1",
        authorType: "agent",
        authorUserId: null,
        authorAgentId: "ceo-1",
        body: `The engineering team is currently available and ready to take on new tasks.\n\n${offer} Would you like to proceed with that?`,
        metadata: null,
      },
    );

    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({ body: "Yes." });

    expect(res.status).toBe(200);
    const payload = h.streamMock.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    const last = payload.messages[payload.messages.length - 1]!;
    expect(last.role).toBe("system");
    expect(last.content.startsWith(OFFER_SETTLEMENT_TURN_DIRECTIVE_PREFIX)).toBe(true);
    expect(last.content).toContain(`"${offer}"`);
    // The bare "Yes." itself never reads as delegation.
    expect(payload.messages.some((m) => m.content.startsWith(DELEGATION_TURN_DIRECTIVE_PREFIX))).toBe(false);
    for (const stored of h.store) {
      expect(stored.body).not.toContain(OFFER_SETTLEMENT_TURN_DIRECTIVE_PREFIX);
      expect(stored.authorType).not.toBe("system");
    }
  });

  it('"Yes." with a PENDING recommendation card uses the existing verbal-accept path and never double-settles', { timeout: 30_000 }, async () => {
    h.userModelMarkdown = "";
    h.store.push(
      {
        id: "seed-user-q",
        roomId: "room-1",
        authorType: "user",
        authorUserId: "user-1",
        authorAgentId: null,
        body: "staff the team",
        metadata: null,
      },
      {
        id: "seed-card-1",
        roomId: "room-1",
        authorType: "agent",
        authorUserId: null,
        authorAgentId: "ceo-1",
        body: "If you'd like, I can assign the team to investigate the refresh defect. The plan is ready for your approval.",
        metadata: {
          recommendation: {
            status: "pending",
            kind: "organization_change",
            title: "Staff the investigation team",
          },
        },
      },
    );

    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({ body: "Yes." });

    expect(res.status).toBe(200);
    expect(h.acceptRecMock).toHaveBeenCalledWith(
      "room-1",
      "seed-card-1",
      expect.anything(),
      expect.anything(),
    );
    const payload = h.streamMock.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(
      payload.messages.some((m) => m.content.startsWith(OFFER_SETTLEMENT_TURN_DIRECTIVE_PREFIX)),
    ).toBe(false);
  });

  it('an ordinary conversational "Yes." with no prior offer appends nothing', { timeout: 30_000 }, async () => {
    h.userModelMarkdown = "";
    // Seed history ends with a plain Proxy pleasantry (the default seed).
    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({ body: "Yes." });

    expect(res.status).toBe(200);
    const payload = h.streamMock.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(payload.messages.some((m) => m.role === "system")).toBe(false);
  });

  it("replay-7 shape: delegation turn where the model defers is RECOVERED into a governed card, never owned investigation", { timeout: 30_000 }, async () => {
    h.userModelMarkdown = "";
    h.mainStreamOutput =
      "I don't have a definitive answer yet. I'll look into it and get back to you once I do.";
    h.materializationOutput = JSON.stringify({
      canMaterialize: true,
      title: "Investigate stale Organization view after agent creation",
      description: "Find out why the Organization view does not refresh after new agents are created.",
      assigneeRole: "Backend Engineer",
    });

    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({
        body: "Have the engineering team look into why the organization view doesn't refresh after new agents are created",
      });

    expect(res.status).toBe(200);
    // The delegation directive rode the primary payload.
    const primary = h.streamMock.mock.calls.find(
      (c) => !(c[0] as { systemPrompt?: string }).systemPrompt?.includes("exactly ONE governed task"),
    )![0] as { messages: Array<{ role: string; content: string }> };
    expect(
      primary.messages.some((m) => m.content.startsWith(DELEGATION_TURN_DIRECTIVE_PREFIX)),
    ).toBe(true);
    // The materialization call ran (model deferred, no card).
    expect(
      h.streamMock.mock.calls.some((c) =>
        (c[0] as { systemPrompt?: string }).systemPrompt?.includes("exactly ONE governed task"),
      ),
    ).toBe(true);
    // Owned-work was called with delegation dominance: never investigation.
    expect(h.ownedWorkMock).toHaveBeenCalledTimes(1);
    const ownedArgs = h.ownedWorkMock.mock.calls[0]![0] as {
      treatAsInvestigation?: boolean;
      recommendation: { title?: string } | null;
      assistantText: string;
    };
    expect(ownedArgs.treatAsInvestigation).toBe(false);
    expect(ownedArgs.recommendation?.title).toContain("Organization view");
    expect(ownedArgs.assistantText).toContain("ready for your Accept");
    // The persisted reply is the recovery prose + card, with the receipt.
    expect(h.postFacilitatorReplyMock).toHaveBeenCalledTimes(1);
    const posted = h.postFacilitatorReplyMock.mock.calls[0]![0] as {
      body: string;
      recommendation?: { title?: string } | null;
      extraMetadata?: Record<string, unknown>;
    };
    expect(posted.body).toContain("ready for your Accept");
    expect(posted.body).not.toContain("I'll look into it");
    expect(posted.recommendation?.title).toContain("Organization view");
    expect(posted.extraMetadata?.delegationReceipt).toEqual({
      actorPhrase: "the engineering team",
      outcome: "materialized",
    });
  });

  it("a NON-delegation turn keeps today's owned-work routing untouched", { timeout: 30_000 }, async () => {
    h.userModelMarkdown = "";
    h.mainStreamOutput = "Here is a plain answer.";

    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({ body: "What did we decide about onboarding last week?" });

    expect(res.status).toBe(200);
    expect(h.ownedWorkMock).toHaveBeenCalledTimes(1);
    const ownedArgs = h.ownedWorkMock.mock.calls[0]![0] as { treatAsInvestigation?: boolean };
    expect(ownedArgs.treatAsInvestigation).not.toBe(false);
    // No materialization call on non-delegation turns.
    expect(
      h.streamMock.mock.calls.some((c) =>
        (c[0] as { systemPrompt?: string }).systemPrompt?.includes("exactly ONE governed task"),
      ),
    ).toBe(false);
    const posted = h.postFacilitatorReplyMock.mock.calls[0]![0] as {
      extraMetadata?: Record<string, unknown>;
    };
    expect(posted.extraMetadata?.delegationReceipt).toBeUndefined();
  });

  it("materialization failure surfaces honestly: explicit failure prose, no card, no investigation", { timeout: 30_000 }, async () => {
    h.userModelMarkdown = "";
    h.mainStreamOutput = "I'll get the team on it.";
    h.materializationOutput = "not json at all";

    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({
        body: "Have the engineering team look into why the organization view doesn't refresh after new agents are created",
      });

    expect(res.status).toBe(200);
    const ownedArgs = h.ownedWorkMock.mock.calls[0]![0] as {
      treatAsInvestigation?: boolean;
      recommendation: unknown;
    };
    expect(ownedArgs.treatAsInvestigation).toBe(false);
    expect(ownedArgs.recommendation).toBeNull();
    const posted = h.postFacilitatorReplyMock.mock.calls[0]![0] as {
      body: string;
      extraMetadata?: Record<string, unknown>;
    };
    expect(posted.body).toContain("Nothing was filed yet");
    expect(posted.body).not.toContain("I'll get the team on it");
    expect(posted.extraMetadata?.delegationReceipt).toEqual({
      actorPhrase: "the engineering team",
      outcome: "error",
    });
  });

  it("appends NOTHING when no approved insight was selected (A/B off)", { timeout: 30_000 }, async () => {
    h.userModelMarkdown = "";

    const app = await createApp();
    const res = await request(app)
      .post("/api/conference-rooms/room-1/facilitator/stream")
      .send({ body: "Plan the launch." });

    expect(res.status).toBe(200);
    expect(h.streamMock).toHaveBeenCalledTimes(1);
    const payload = h.streamMock.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>;
    };
    const msgs = payload.messages;
    expect(msgs.some((m) => m.role === "system")).toBe(false);
    expect(msgs[msgs.length - 1]!.role).toBe("user");
    // Sanity: builder agrees there is no directive for empty markdown.
    expect(buildUserModelTurnDirective(h.userModelMarkdown)).toBeNull();
  });
});
