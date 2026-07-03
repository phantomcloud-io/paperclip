import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetExperimental = vi.hoisted(() => vi.fn());

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ getExperimental: mockGetExperimental }),
}));

vi.mock("../services/conference-rooms.js", () => ({
  conferenceRoomService: () => ({
    listRooms: vi.fn(),
  }),
}));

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

  it("returns 403 FEATURE_DISABLED when enableConferenceRoomMultiplayer is off", async () => {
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
