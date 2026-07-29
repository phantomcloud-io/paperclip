import express from "express";
import { EventEmitter } from "node:events";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetExperimental = vi.hoisted(() => vi.fn());
const mockIssueService = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  addComment: vi.fn(),
  listComments: vi.fn(),
}));
const mockModelProviderService = vi.hoisted(() => ({
  resolveDefaultForConcierge: vi.fn(),
  resolveCompanyDefaultModel: vi.fn(),
}));
const mockStreamBoardChatLlm = vi.hoisted(() => vi.fn());
const mockSpawn = vi.hoisted(() => vi.fn());
const mockResolvePhantomRouting = vi.hoisted(() => vi.fn());
const mockStreamViaPhantom = vi.hoisted(() => vi.fn());
const mockIsTrialActive = vi.hoisted(() => vi.fn());
const mockSyncTrialBudgetToPhantomFireAndForget = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  instanceSettingsService: () => ({ getExperimental: mockGetExperimental }),
  issueService: () => mockIssueService,
}));

vi.mock("../services/model-providers.js", () => ({
  modelProviderService: () => mockModelProviderService,
  hasDirectModelCredentials: (resolved: { apiKey?: string; bedrock?: unknown } | null | undefined) =>
    Boolean(resolved?.apiKey || resolved?.bedrock),
}));

vi.mock("../services/board-chat-llm-stream.js", () => ({
  streamBoardChatLlm: mockStreamBoardChatLlm,
}));

// Prevent transitive load of adapters/registry → claude-local → execFile,
// which would violate the strict node:child_process mock below.
vi.mock("../services/stream-via-phantom.js", () => ({
  resolvePhantomRouting: mockResolvePhantomRouting,
  streamViaPhantom: mockStreamViaPhantom,
  isPhantomChatRoute: (result: { route: string }) =>
    result.route === "phantom_platform" || result.route === "phantom_byok",
  llmFundingBlockedHttpBody: (code: string) => ({
    error: code === "TRIAL_BUDGET_EXHAUSTED" ? "Trial budget exhausted" : "BYOK required",
    code,
  }),
  PhantomTrialExhaustedError: class PhantomTrialExhaustedError extends Error {},
  PhantomCredentialMissingError: class PhantomCredentialMissingError extends Error {},
}));

vi.mock("../services/trial-balance.js", () => ({
  isTrialActive: mockIsTrialActive,
}));

vi.mock("../services/phantom-trial-budget-sync.js", () => ({
  syncTrialBudgetToPhantomFireAndForget: mockSyncTrialBudgetToPhantomFireAndForget,
}));

vi.mock("../services/costs.js", () => ({
  costService: () => ({ createEvent: vi.fn() }),
}));

vi.mock("node:child_process", () => ({ spawn: mockSpawn }));

vi.mock("../routes/authz.js", () => ({
  getActorInfo: () => ({ actorId: "user-1", agentId: null, runId: null }),
  assertCompanyAccess: () => {},
}));

async function createApp(deploymentMode: "local_trusted" | "authenticated" = "local_trusted") {
  const { boardChatRoutes } = await import("../routes/board-chat.js");
  const app = express();
  app.use(express.json());
  app.use("/api", boardChatRoutes({} as any, { deploymentMode }));
  return app;
}

describe("POST /api/board/chat/stream feature flag guard (PAP-137)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Day-0 intent without Connect Provider credentials.
    mockModelProviderService.resolveDefaultForConcierge.mockResolvedValue({
      provider: "openai",
      model: "gpt-4o",
    });
    mockResolvePhantomRouting.mockResolvedValue({ route: "direct" });
    mockIsTrialActive.mockResolvedValue(false);
    mockSyncTrialBudgetToPhantomFireAndForget.mockReturnValue(undefined);
  });

  it("returns 403 FEATURE_DISABLED when enableConferenceRoomChat is off", async () => {
    mockGetExperimental.mockResolvedValue({ enableConferenceRoomChat: false });
    const app = await createApp();

    const res = await request(app)
      .post("/api/board/chat/stream")
      .send({ companyId: "company-1", message: "hello" });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: "Conference Room Chat is not enabled",
      code: "FEATURE_DISABLED",
    });
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockIssueService.create).not.toHaveBeenCalled();
  });

  it("returns 422 MODEL_PROVIDER_REQUIRED on authenticated when no provider is configured", async () => {
    mockGetExperimental.mockResolvedValue({ enableConferenceRoomChat: true });
    mockModelProviderService.resolveDefaultForConcierge.mockResolvedValue({
      provider: "openai",
      model: "gpt-4o",
    });
    const app = await createApp("authenticated");

    const res = await request(app)
      .post("/api/board/chat/stream")
      .send({ companyId: "company-1", message: "hello" });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("MODEL_PROVIDER_REQUIRED");
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("lets requests past the guard when the flag is on (400 on missing body, not 403)", async () => {
    mockGetExperimental.mockResolvedValue({ enableConferenceRoomChat: true });
    const app = await createApp();

    const res = await request(app).post("/api/board/chat/stream").send({});

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "companyId and message are required" });
  });

  it("streams via model provider when configured on authenticated", async () => {
    mockGetExperimental.mockResolvedValue({ enableConferenceRoomChat: true });
    mockModelProviderService.resolveDefaultForConcierge.mockResolvedValue({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      apiKey: "sk-test",
      apiBaseUrl: "https://api.anthropic.com",
    });
    mockIssueService.list.mockResolvedValue([
      { id: "issue-1", title: "Board Operations", status: "todo" },
    ]);
    mockIssueService.addComment.mockResolvedValue({ id: "comment-1" });
    mockIssueService.listComments.mockResolvedValue([]);
    mockStreamBoardChatLlm.mockImplementation(async ({ onChunk }) => {
      onChunk("Hello");
      return "Hello";
    });

    const app = await createApp("authenticated");
    const res = await request(app)
      .post("/api/board/chat/stream")
      .send({ companyId: "company-1", message: "status update?" });

    expect(res.status).toBe(200);
    expect(res.text).toContain('"type":"chunk"');
    expect(res.text).toContain("Hello");
    expect(mockStreamBoardChatLlm).toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

describe("board-chat client disconnect", () => {
  function makeFakeProc() {
    const proc = new EventEmitter() as any;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = { write: vi.fn(), end: vi.fn() };
    proc.exitCode = null;
    proc.killed = false;
    proc.kill = vi.fn(() => {
      proc.killed = true;
    });
    return proc;
  }

  beforeEach(() => {
    mockModelProviderService.resolveDefaultForConcierge.mockResolvedValue({
      provider: "openai",
      model: "gpt-4o",
    });
    mockResolvePhantomRouting.mockResolvedValue({ route: "direct" });
    mockIsTrialActive.mockResolvedValue(false);
    mockSyncTrialBudgetToPhantomFireAndForget.mockReturnValue(undefined);
  });

  it("kills the spawned subprocess when the client disconnects mid-stream", async () => {
    mockGetExperimental.mockResolvedValue({ enableConferenceRoomChat: true });
    mockIssueService.list.mockResolvedValue([
      { id: "issue-1", title: "Board Operations", status: "todo" },
    ]);
    mockIssueService.addComment.mockResolvedValue({ id: "comment-1" });
    mockIssueService.listComments.mockResolvedValue([]);
    const fakeProc = makeFakeProc();
    mockSpawn.mockReturnValue(fakeProc);
    const app = await createApp();

    const req = request(app)
      .post("/api/board/chat/stream")
      .send({ companyId: "company-1", message: "hello" });
    const pending = req.then(
      () => undefined,
      () => undefined,
    );

    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
    expect(fakeProc.kill).not.toHaveBeenCalled();

    req.abort();
    await vi.waitFor(() => expect(fakeProc.kill).toHaveBeenCalledWith("SIGTERM"));

    fakeProc.exitCode = 143;
    fakeProc.emit("close", 143);
    await pending;
  });
});

describe("board-chat history role classification", () => {
  it("treats only board-concierge comments as assistant turns", async () => {
    const { isConciergeReply } = await import("../routes/board-chat.js");

    expect(
      isConciergeReply({ authorAgentId: null, authorUserId: "board-concierge" }),
    ).toBe(true);
    expect(isConciergeReply({ authorAgentId: null, authorUserId: "user-1" })).toBe(false);
    expect(
      isConciergeReply({ authorAgentId: "agent-1", authorUserId: null }),
    ).toBe(false);
    expect(
      isConciergeReply({ authorAgentId: "agent-1", authorUserId: "board-concierge" }),
    ).toBe(false);
  });
});
