import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { qaBoardSessionBridgeRoutes } from "../routes/qa-board-session-bridge.js";
import { errorHandler } from "../middleware/error-handler.js";
import { HttpError } from "../errors.js";

const mockIssueBoardSessionToken = vi.hoisted(() => vi.fn());
const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/qa-board-session-bridge.js", () => ({
  qaBoardSessionBridgeService: () => ({
    issueBoardSessionToken: mockIssueBoardSessionToken,
  }),
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

const companyId = "11111111-1111-4111-8111-111111111111";
const agentId = "22222222-2222-4222-8222-222222222222";
const runId = "33333333-3333-4333-8333-333333333333";
const memberUserId = "user-member-1";

const sampleIssued = {
  boardSessionToken: "pcp_board_testtoken",
  expiresAt: "2026-07-08T00:00:00.000Z",
  memberUserId,
  memberUserEmail: "qa-member@example.com",
  companyId,
  runId,
};

function createApp(actor: Express.Request["actor"] = {
  type: "agent",
  agentId,
  companyId,
  runId,
  source: "agent_jwt",
}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", qaBoardSessionBridgeRoutes({} as never));
  app.use(errorHandler);
  return app;
}

describe("qa board session bridge routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIssueBoardSessionToken.mockResolvedValue(sampleIssued);
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("issues board session tokens for run-scoped QA agents", async () => {
    const app = createApp();

    const res = await request(app)
      .post("/api/agents/me/qa-board-session-bridge")
      .set("X-Paperclip-Run-Id", runId)
      .send({ memberUserId });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(sampleIssued);
    expect(mockIssueBoardSessionToken).toHaveBeenCalledWith(
      { memberUserId },
      expect.objectContaining({ agentId, companyId, runId, source: "agent_jwt" }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "qa_board_session_bridge.issued",
        agentId,
        runId,
        details: expect.objectContaining({
          memberUserId,
          outcome: "issued",
        }),
      }),
    );
    expect(JSON.stringify(mockLogActivity.mock.calls.at(-1)?.[1])).not.toContain("pcp_board_testtoken");
  });

  it("rejects board callers", async () => {
    const app = createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      companyIds: [companyId],
    });

    const res = await request(app)
      .post("/api/agents/me/qa-board-session-bridge")
      .send({ memberUserId });

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("Run-scoped agent credential required");
    expect(mockIssueBoardSessionToken).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated callers", async () => {
    const app = createApp({ type: "none", source: "none" });

    const res = await request(app)
      .post("/api/agents/me/qa-board-session-bridge")
      .send({ memberUserId });

    expect(res.status).toBe(401);
    expect(mockIssueBoardSessionToken).not.toHaveBeenCalled();
  });

  it("audits denials without token material", async () => {
    mockIssueBoardSessionToken.mockRejectedValue(new HttpError(403, "QA board session bridge is not enabled"));
    const app = createApp();

    const res = await request(app)
      .post("/api/agents/me/qa-board-session-bridge")
      .set("X-Paperclip-Run-Id", runId)
      .send({ memberUserId });

    expect(res.status).toBe(403);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        details: expect.objectContaining({
          outcome: "denied",
          reason: "QA board session bridge is not enabled",
        }),
      }),
    );
  });
});
