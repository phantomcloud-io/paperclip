import express from "express";
import { createHmac } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { companyIntegrationRoutes } from "../routes/company-integrations.js";
import { errorHandler } from "../middleware/error-handler.js";
import { forbidden, HttpError } from "../errors.js";

const mockService = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  disconnect: vi.fn(),
  listGrants: vi.fn(),
  setGrants: vi.fn(),
  listCredentialRefsForAgent: vi.fn(),
  issueCredentialToken: vi.fn(),
  startGitHubManifest: vi.fn(),
  completeGitHubManifestCallback: vi.fn(),
  completeGitHubInstall: vi.fn(),
  configureGitHubManual: vi.fn(),
  configureGitHubPat: vi.fn(),
  testGitHubConnection: vi.fn(),
  startGoogleDriveOAuth: vi.fn(),
  completeGoogleDriveOAuthCallback: vi.fn(),
  handleGitHubWebhook: vi.fn(),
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
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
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
    purpose: "git",
  },
};

const runId = "55555555-5555-5555-5555-555555555555";

const sampleIssuedToken = {
  token: "ghs_install_token_xyz",
  tokenType: "github_installation",
  expiresAt: "2026-07-04T06:00:00.000Z",
  scopes: { contents: "read" as const },
  provider: "github",
  integrationId,
  externalRef: "987654",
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

  it("rejects non-board actors on mutating routes", async () => {
    const res = await request(
      createApp({
        type: "agent",
        agentId: "agent-1",
        companyId,
      }),
    ).post(`/api/companies/${companyId}/integrations`).send({ provider: "github" });

    expect(res.status).toBe(403);
    expect(mockService.create).not.toHaveBeenCalled();
  });

  it("allows agent callers to list integrations read-only", async () => {
    mockService.list.mockResolvedValue([sampleIntegration]);

    const res = await request(
      createApp({
        type: "agent",
        agentId,
        companyId,
        source: "agent_jwt",
      }),
    ).get(`/api/companies/${companyId}/integrations`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([sampleIntegration]);
    expect(mockService.list).toHaveBeenCalledWith(companyId);
  });

  it("allows agent callers to get a single integration read-only", async () => {
    mockService.get.mockResolvedValue(sampleIntegration);

    const res = await request(
      createApp({
        type: "agent",
        agentId,
        companyId,
        source: "agent_jwt",
      }),
    ).get(`/api/companies/${companyId}/integrations/${integrationId}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(sampleIntegration);
    expect(mockService.get).toHaveBeenCalledWith(companyId, integrationId);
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

  it("starts GitHub manifest flow for admin", async () => {
    const pending = {
      ...sampleIntegration,
      status: "disconnected",
      externalRef: null,
      secretId: null,
      config: { flow: "manifest", phase: "awaiting_manifest_callback" },
    };
    mockService.startGitHubManifest.mockResolvedValue({
      integration: pending,
      manifest: {
        name: "Proxy by Phantom Agent",
        default_permissions: { contents: "read", metadata: "read" },
      },
      githubManifestUrl: "https://github.com/settings/apps/new",
      state: "state-token",
    });

    const res = await request(createApp())
      .post(`/api/companies/${companyId}/integrations/github/manifest/start`)
      .send({});

    expect(res.status).toBe(201);
    expect(res.body.state).toBe("state-token");
    expect(res.body.githubManifestUrl).toContain("settings/apps/new");
    expect(JSON.stringify(res.body)).not.toMatch(/BEGIN RSA|private_key|client_secret/i);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "company_integration.github_manifest_started",
      }),
    );
  });

  it("rejects GitHub manifest start for non-admin membership", async () => {
    mockService.startGitHubManifest.mockRejectedValue(
      forbidden("Only Owner/Admin can manage company integrations"),
    );

    const res = await request(
      createApp({
        type: "board",
        userId: "user-1",
        source: "session",
        companyIds: [companyId],
        memberships: [
          {
            companyId,
            status: "active",
            membershipRole: "operator",
          },
        ],
      }),
    )
      .post(`/api/companies/${companyId}/integrations/github/manifest/start`)
      .send({});

    expect(mockService.startGitHubManifest).toHaveBeenCalledWith(
      companyId,
      { contentsPermission: "read" },
      expect.objectContaining({ membershipRole: "operator" }),
      expect.any(String),
    );
    expect(res.status).toBe(403);
  });

  it("redirects browser manifest callback to install URL", async () => {
    mockService.completeGitHubManifestCallback.mockResolvedValue({
      integration: sampleIntegration,
      installUrl: "https://github.com/apps/paperclip-acme/installations/new",
    });

    const res = await request(createApp()).get(
      `/api/companies/${companyId}/integrations/github/manifest/callback` +
        `?code=one-time-code&state=state-token`,
    );

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      "https://github.com/apps/paperclip-acme/installations/new",
    );
    expect(mockService.completeGitHubManifestCallback).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({ code: "one-time-code", state: "state-token" }),
      expect.anything(),
    );
  });

  it("completes manifest callback without leaking secrets", async () => {
    mockService.completeGitHubManifestCallback.mockResolvedValue({
      integration: {
        ...sampleIntegration,
        status: "disconnected",
        externalRef: null,
        config: { flow: "manifest", phase: "awaiting_install", appId: "42", appSlug: "paperclip-acme" },
      },
      installUrl: "https://github.com/apps/paperclip-acme/installations/new",
    });

    const res = await request(createApp())
      .post(`/api/companies/${companyId}/integrations/github/manifest/callback`)
      .send({ integrationId, code: "one-time-code", state: "state-token" });

    expect(res.status).toBe(200);
    expect(res.body.installUrl).toContain("/installations/new");
    expect(JSON.stringify(res.body)).not.toMatch(/BEGIN RSA|private_key|client_secret|pem/i);
  });

  it("completes install and persists repos", async () => {
    mockService.completeGitHubInstall.mockResolvedValue({
      integration: {
        ...sampleIntegration,
        status: "connected",
        externalRef: "987654",
        config: { repos: ["acme/api"], phase: "connected" },
      },
    });

    const res = await request(createApp())
      .post(`/api/companies/${companyId}/integrations/github/install/complete`)
      .send({
        integrationId,
        installationId: "987654",
        repos: ["acme/api"],
      });

    expect(res.status).toBe(200);
    expect(res.body.integration.status).toBe("connected");
    expect(res.body.integration.config.repos).toEqual(["acme/api"]);
  });

  it("PAT configure stores token without returning secret material", async () => {
    mockService.configureGitHubPat.mockResolvedValue({
      integration: {
        ...sampleIntegration,
        externalRef: "pat",
        config: { flow: "pat", phase: "connected", contentsPermission: "write" },
        credentialRef: { provider: "github", kind: "github_personal_access_token" },
      },
    });

    const res = await request(createApp())
      .post(`/api/companies/${companyId}/integrations/github/pat`)
      .send({
        token: "ghp_test_token_value",
        contentsPermission: "write",
      });

    expect(res.status).toBe(201);
    expect(res.body.integration.credentialRef.kind).toBe("github_personal_access_token");
    expect(JSON.stringify(res.body)).not.toMatch(/ghp_test_token_value/);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "company_integration.github_pat_configured",
      }),
    );
  });

  it("GitHub test connection returns verification result", async () => {
    mockService.testGitHubConnection.mockResolvedValue({
      ok: true,
      flow: "pat",
      accountLogin: "local-dev",
      scopes: ["repo"],
    });

    const res = await request(createApp())
      .post(`/api/companies/${companyId}/integrations/github/test`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.accountLogin).toBe("local-dev");
    expect(mockService.testGitHubConnection).toHaveBeenCalledWith(
      companyId,
      expect.objectContaining({ membershipRole: "admin" }),
      {},
    );
  });

  it("manual configure stores same shape without returning PEM", async () => {
    mockService.configureGitHubManual.mockResolvedValue({
      integration: sampleIntegration,
    });

    const res = await request(createApp())
      .post(`/api/companies/${companyId}/integrations/github/manual`)
      .send({
        appId: "12345",
        installationId: "987654",
        privateKey:
          "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF7PZqH+example\n-----END RSA PRIVATE KEY-----",
        repos: ["acme/api"],
      });

    expect(res.status).toBe(201);
    expect(res.body.integration.credentialRef.kind).toBe("github_app_installation");
    expect(JSON.stringify(res.body)).not.toMatch(/BEGIN RSA PRIVATE KEY/);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "company_integration.github_manual_configured",
        details: expect.objectContaining({
          hasSecretId: true,
          hasExternalRef: true,
        }),
      }),
    );
    expect(JSON.stringify(mockLogActivity.mock.calls.at(-1)?.[1])).not.toMatch(
      /BEGIN RSA|private_key/i,
    );
  });

  it("issues credential tokens for run-scoped agents and audits without token material", async () => {
    mockService.issueCredentialToken.mockResolvedValue(sampleIssuedToken);

    const res = await request(
      createApp({
        type: "agent",
        agentId,
        companyId,
        runId,
        source: "agent_jwt",
      }),
    )
      .post(`/api/companies/${companyId}/integrations/${integrationId}/credentials/token`)
      .set("X-Paperclip-Run-Id", runId)
      .send({ purpose: "git", requestedAccess: "read", agentId });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(sampleIssuedToken);
    expect(mockService.issueCredentialToken).toHaveBeenCalledWith(
      companyId,
      integrationId,
      { purpose: "git", requestedAccess: "read", agentId },
      { agentId, companyId, runId },
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "company_integration.credential_token_issued",
        agentId,
        runId,
        details: expect.objectContaining({
          purpose: "git",
          requestedAccess: "read",
          outcome: "issued",
          scopes: { contents: "read" },
        }),
      }),
    );
    expect(JSON.stringify(mockLogActivity.mock.calls.at(-1)?.[1])).not.toMatch(
      /ghs_install_token|BEGIN RSA|privateKey|client_secret/i,
    );
  });

  it("rejects board callers on token-issue", async () => {
    const res = await request(createApp())
      .post(`/api/companies/${companyId}/integrations/${integrationId}/credentials/token`)
      .send({ purpose: "git", agentId });

    expect(res.status).toBe(403);
    expect(mockService.issueCredentialToken).not.toHaveBeenCalled();
  });

  it("audits write denials without token material", async () => {
    mockService.issueCredentialToken.mockRejectedValue(
      new HttpError(403, "Write access is not enabled for this integration"),
    );

    const res = await request(
      createApp({
        type: "agent",
        agentId,
        companyId,
        runId,
        source: "agent_jwt",
      }),
    )
      .post(`/api/companies/${companyId}/integrations/${integrationId}/credentials/token`)
      .send({ purpose: "git", requestedAccess: "write", agentId });

    expect(res.status).toBe(403);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "company_integration.credential_token_denied",
        details: expect.objectContaining({
          outcome: "denied",
          status: 403,
          requestedAccess: "write",
        }),
      }),
    );
    expect(JSON.stringify(mockLogActivity.mock.calls.at(-1)?.[1])).not.toMatch(/ghs_/i);
  });

  it("starts Google Drive OAuth for admin", async () => {
    mockService.startGoogleDriveOAuth.mockResolvedValue({
      integration: { ...sampleIntegration, provider: "google", status: "disconnected" },
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
      state: "oauth-state",
    });

    const res = await request(createApp())
      .post(`/api/companies/${companyId}/integrations/google/oauth/start`)
      .send({
        driveAccess: "read",
        clientId: "client-id.apps.googleusercontent.com",
        clientSecret: "client-secret",
      });

    expect(res.status).toBe(201);
    expect(res.body.authorizationUrl).toContain("accounts.google.com");
    expect(mockService.startGoogleDriveOAuth).toHaveBeenCalledOnce();
  });

  it("accepts signed GitHub App webhooks without board auth", async () => {
    const payload = {
      action: "opened",
      installation: { id: 4213403, app_id: 1001 },
      repository: { full_name: "PhantomOrganization/paperclip" },
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const signature = `sha256=${createHmac("sha256", "hook-secret").update(rawBody).digest("hex")}`;

    mockService.handleGitHubWebhook.mockResolvedValue({
      ok: true,
      event: "issues",
      integrationId,
      companyId,
      action: "opened",
      deliveryId: "delivery-1",
    });

    const res = await request(createApp({ type: "none", source: "none" }))
      .post("/api/integrations/github/webhook")
      .set("x-github-event", "issues")
      .set("x-github-delivery", "delivery-1")
      .set("x-hub-signature-256", signature)
      .set("Content-Type", "application/json")
      .send(payload);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      event: "issues",
      action: "opened",
      integrationId,
      companyId,
    });
    expect(mockService.handleGitHubWebhook).toHaveBeenCalledWith({
      hubSignatureHeader: signature,
      githubEvent: "issues",
      deliveryId: "delivery-1",
      rawBody: expect.any(Buffer),
    });
  });

  it("returns 401 when GitHub webhook signature verification fails", async () => {
    mockService.handleGitHubWebhook.mockRejectedValue(new HttpError(401, "Unauthorized"));

    const res = await request(createApp({ type: "none", source: "none" }))
      .post("/api/integrations/github/webhook")
      .set("x-github-event", "ping")
      .set("x-hub-signature-256", "sha256=invalid")
      .send({ zen: "ping" });

    expect(res.status).toBe(401);
  });
});
