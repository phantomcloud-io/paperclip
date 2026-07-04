import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { companyIntegrationRoutes } from "../routes/company-integrations.js";
import { errorHandler } from "../middleware/error-handler.js";

const mockService = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  disconnect: vi.fn(),
  listGrants: vi.fn(),
  setGrants: vi.fn(),
  listCredentialRefsForAgent: vi.fn(),
}));
const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/company-integrations.js", () => ({
  companyIntegrationService: () => mockService,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

function createApp(
  actor: Record<string, unknown> = {
    type: "board",
    userId: "user-1",
    source: "session",
    companyIds: ["11111111-1111-1111-1111-111111111111"],
    memberships: [
      {
        companyId: "11111111-1111-1111-1111-111111111111",
        status: "active",
        membershipRole: "admin",
      },
    ],
  },
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", companyIntegrationRoutes({} as any));
  app.use(errorHandler);
  return app;
}

const companyId = "11111111-1111-1111-1111-111111111111";
const integrationId = "22222222-2222-2222-2222-222222222222";
const agentId = "33333333-3333-3333-3333-333333333333";

const sampleIntegration = {
  id: integrationId,
  companyId,
  provider: "github",
  status: "connected",
  externalRef: "987654",
  secretId: "44444444-4444-4444-4444-444444444444",
  config: { repos: ["acme/api"] },
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  credentialRef: {
    provider: "github",
    integrationId,
    kind: "github_app_installation",
    externalRef: "987654",
  },
};

describe("company integration routes", () => {
  beforeEach(() => {
    for (const mock of Object.values(mockService)) {
      mock.mockReset();
    }
    mockLogActivity.mockReset();
  });

  it("lists integrations for board callers with company access", async () => {
    mockService.list.mockResolvedValue([sampleIntegration]);

    const res = await request(createApp()).get(`/api/companies/${companyId}/integrations`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([sampleIntegration]);
    expect(JSON.stringify(res.body)).not.toMatch(/BEGIN RSA PRIVATE KEY|token_value|plaintext/i);
  });

  it("rejects non-board actors", async () => {
    const res = await request(
      createApp({
        type: "agent",
        agentId: "agent-1",
        companyId,
      }),
    ).get(`/api/companies/${companyId}/integrations`);

    expect(res.status).toBe(403);
    expect(mockService.list).not.toHaveBeenCalled();
  });

  it("rejects cross-company access", async () => {
    const res = await request(
      createApp({
        type: "board",
        userId: "user-1",
        source: "session",
        companyIds: ["55555555-5555-5555-5555-555555555555"],
        memberships: [
          {
            companyId: "55555555-5555-5555-5555-555555555555",
            status: "active",
            membershipRole: "admin",
          },
        ],
      }),
    ).get(`/api/companies/${companyId}/integrations`);

    expect(res.status).toBe(403);
    expect(mockService.list).not.toHaveBeenCalled();
  });

  it("creates an integration and logs activity without secret material", async () => {
    mockService.create.mockResolvedValue(sampleIntegration);

    const res = await request(createApp())
      .post(`/api/companies/${companyId}/integrations`)
      .send({
        provider: "github",
        externalRef: "987654",
        secretId: "44444444-4444-4444-4444-444444444444",
      });

    expect(res.status).toBe(201);
    expect(res.body.credentialRef).toEqual(sampleIntegration.credentialRef);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "company_integration.created",
        details: expect.objectContaining({
          hasSecretId: true,
          hasExternalRef: true,
        }),
      }),
    );
    expect(JSON.stringify(mockLogActivity.mock.calls[0][1])).not.toMatch(
      /BEGIN RSA|private_key|token_value/i,
    );
  });

  it("sets agent grants", async () => {
    const grants = [
      {
        id: "66666666-6666-6666-6666-666666666666",
        agentId,
        companyIntegrationId: integrationId,
        allowed: true,
        createdAt: new Date().toISOString(),
      },
    ];
    mockService.setGrants.mockResolvedValue(grants);

    const res = await request(createApp())
      .put(`/api/companies/${companyId}/integrations/${integrationId}/grants`)
      .send({ grants: [{ agentId, allowed: true }] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(grants);
    expect(mockService.setGrants).toHaveBeenCalledWith(
      companyId,
      integrationId,
      { grants: [{ agentId, allowed: true }] },
      expect.objectContaining({ membershipRole: "admin" }),
    );
  });

  it("disconnects an integration", async () => {
    mockService.disconnect.mockResolvedValue({
      ...sampleIntegration,
      status: "disconnected",
    });

    const res = await request(createApp()).post(
      `/api/companies/${companyId}/integrations/${integrationId}/disconnect`,
    );

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("disconnected");
  });
});
