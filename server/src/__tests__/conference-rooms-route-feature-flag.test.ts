import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetExperimental = vi.hoisted(() => vi.fn());
const mockSpawn = vi.hoisted(() => vi.fn());

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ getExperimental: mockGetExperimental }),
}));

vi.mock("../services/conference-rooms.js", () => ({
  conferenceRoomService: () => ({
    listRooms: vi.fn(),
  }),
}));

// heartbeatService is instantiated synchronously when conferenceRoomRoutes() is
// called; mock it to prevent the real module from loading node:child_process and
// adapters/registry at test time.
vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => ({ wakeup: vi.fn() }),
}));

// Prevent transitive load of adapters/registry → claude-local → execFile.
vi.mock("../services/stream-via-phantom.js", () => ({
  resolvePhantomRouting: vi.fn(),
  streamViaPhantom: vi.fn(),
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
  isTrialActive: vi.fn(),
}));

vi.mock("../services/phantom-trial-budget-sync.js", () => ({
  syncTrialBudgetToPhantomFireAndForget: vi.fn(),
}));

vi.mock("../services/costs.js", () => ({
  costService: () => ({ createEvent: vi.fn() }),
}));

vi.mock("node:child_process", () => ({ spawn: mockSpawn, execFile: vi.fn(), exec: vi.fn(), execSync: vi.fn(), execFileSync: vi.fn() }));

vi.mock("../routes/authz.js", () => ({
  getActorInfo: () => ({ actorType: "user", actorId: "user-1", agentId: null, runId: null }),
  assertBoard: () => {},
  assertCompanyAccess: () => {},
}));

async function createApp() {
  const { conferenceRoomRoutes } = await import("../routes/conference-rooms.js");
  const app = express();
  app.use(express.json());
  app.use("/api", conferenceRoomRoutes({} as any));
  return app;
}

describe("conference room multiplayer feature flag", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 403 FEATURE_DISABLED when enableConferenceRoomMultiplayer is off", { timeout: 20_000 }, async () => {
    mockGetExperimental.mockResolvedValue({ enableConferenceRoomMultiplayer: false });
    const app = await createApp();

    const res = await request(app).get("/api/companies/company-1/conference-rooms");

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: "Conference Room multiplayer is not enabled",
      code: "FEATURE_DISABLED",
    });
  });
});
