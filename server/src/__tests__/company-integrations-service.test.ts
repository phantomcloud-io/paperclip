import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentIntegrationGrants,
  agents,
  companies,
  companyIntegrations,
  companyModelProviders,
  companySecrets,
  companySecretVersions,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  companyIntegrationService,
  githubAppManifestName,
} from "../services/company-integrations.js";
import { modelProviderService } from "../services/model-providers.js";
import { runtimeProviderService } from "../services/runtime-providers.js";
import type { CompanyIntegrationActor } from "../services/company-integrations.js";
import { HttpError } from "../errors.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const SAMPLE_PEM = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
}).privateKey;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping company integrations service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("companyIntegrationService", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof companyIntegrationService>;
  let fetchFn = vi.fn<typeof fetch>();

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("company-integrations-service");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
    svc = companyIntegrationService(db, {
      publicBaseUrl: "https://paperclip.test",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
  });

  afterEach(async () => {
    fetchFn.mockReset();
    await db.delete(heartbeatRuns);
    await db.delete(agentIntegrationGrants);
    await db.delete(companyModelProviders);
    await db.delete(companyIntegrations);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  async function seedCompany(name = "Acme") {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name,
      issuePrefix: `T${companyId.slice(0, 7)}`.toUpperCase(),
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return companyId;
  }

  async function seedAgent(companyId: string, name = "Coder") {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name,
      role: "engineer",
      adapterType: "process",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return agentId;
  }

  async function seedSecret(companyId: string) {
    const secretId = randomUUID();
    await db.insert(companySecrets).values({
      id: secretId,
      companyId,
      key: `integration-${secretId.slice(0, 8)}`,
      name: `Integration secret ${secretId.slice(0, 8)}`,
      provider: "local_encrypted",
      status: "active",
      managedMode: "paperclip_managed",
      latestVersion: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return secretId;
  }

  function adminActor(): CompanyIntegrationActor {
    return {
      actorType: "user",
      actorId: "user-admin",
      userId: "user-admin",
      membershipRole: "admin",
      isLocalImplicit: false,
    };
  }

  function operatorActor(): CompanyIntegrationActor {
    return {
      actorType: "user",
      actorId: "user-operator",
      userId: "user-operator",
      membershipRole: "operator",
      isLocalImplicit: false,
    };
  }

  it("creates and lists integrations with credentialRef and no secret material", async () => {
    const companyId = await seedCompany();
    const secretId = await seedSecret(companyId);

    const created = await svc.create(
      companyId,
      {
        provider: "github",
        externalRef: "inst-42",
        secretId,
        config: { repos: ["acme/api"] },
      },
      adminActor(),
    );

    expect(created.status).toBe("connected");
    expect(created.secretId).toBe(secretId);
    expect(created.credentialRef).toEqual({
      provider: "github",
      integrationId: created.id,
      kind: "github_app_installation",
      externalRef: "inst-42",
      purpose: "git",
    });
    expect(created.credentialRef.requestedAccess).toBeUndefined();
    expect(JSON.stringify(created)).not.toMatch(/BEGIN RSA|private_key|token_value|plaintext/i);

    const listed = await svc.list(companyId);
    expect(listed).toHaveLength(1);
    expect(listed[0].credentialRef.integrationId).toBe(created.id);
  });

  it("creates AWS STS integrations and emits aws_inventory_readonly credentialRefs", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const roleArn = "arn:aws:iam::611987108860:role/paperclip-phantom-inventory-ro";

    const created = await svc.create(
      companyId,
      {
        provider: "aws",
        externalRef: roleArn,
        config: {
          externalId: companyId,
          region: "us-east-1",
          sessionDurationSeconds: 3600,
          workerPrincipalArn: "arn:aws:iam::611987108860:role/paperclip-worker-execution",
          sessionTags: {
            "paperclip:companyId": companyId,
            "paperclip:purpose": "inventory",
          },
        },
      },
      adminActor(),
    );

    expect(created.provider).toBe("aws");
    expect(created.credentialRef).toEqual({
      provider: "aws",
      integrationId: created.id,
      kind: "sts_assume_role",
      externalRef: roleArn,
      purpose: "aws_inventory_readonly",
      requestedAccess: "read",
    });

    const refs = await svc.listCredentialRefsForAgent(companyId, agentId);
    expect(refs).toEqual([
      {
        provider: "aws",
        integrationId: created.id,
        kind: "sts_assume_role",
        externalRef: roleArn,
        purpose: "aws_inventory_readonly",
        requestedAccess: "read",
      },
    ]);
  });

  it("rejects create/update/grant for non-admin membership", async () => {
    const companyId = await seedCompany();

    await expect(
      svc.create(companyId, { provider: "github", externalRef: "x" }, operatorActor()),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<HttpError>);

    const created = await svc.create(
      companyId,
      { provider: "github", externalRef: "x" },
      adminActor(),
    );

    await expect(
      svc.update(companyId, created.id, { status: "error" }, operatorActor()),
    ).rejects.toMatchObject({ status: 403 });

    const agentId = await seedAgent(companyId);
    await expect(
      svc.setGrants(
        companyId,
        created.id,
        { grants: [{ agentId, allowed: true }] },
        operatorActor(),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("rejects secretId from another company", async () => {
    const companyA = await seedCompany("A");
    const companyB = await seedCompany("B");
    const foreignSecretId = await seedSecret(companyB);

    await expect(
      svc.create(
        companyA,
        { provider: "github", secretId: foreignSecretId },
        adminActor(),
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("gives all company agents access to connected integrations", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const created = await svc.create(
      companyId,
      { provider: "github", externalRef: "inst-9", status: "connected" },
      adminActor(),
    );

    const refs = await svc.listCredentialRefsForAgent(companyId, agentId);
    expect(refs).toEqual([
      {
        provider: "github",
        integrationId: created.id,
        kind: "github_app_installation",
        externalRef: "inst-9",
        purpose: "git",
      },
      {
        provider: "github",
        integrationId: created.id,
        kind: "github_app_installation",
        externalRef: "inst-9",
        purpose: "actions",
        requestedAccess: "read",
      },
    ]);
    expect(JSON.stringify(refs)).not.toMatch(/ghs_|BEGIN RSA|privateKey|client_secret/i);

    const disconnected = await svc.disconnect(companyId, created.id, adminActor());
    expect(disconnected.status).toBe("disconnected");

    const refsAfterDisconnect = await svc.listCredentialRefsForAgent(companyId, agentId);
    expect(refsAfterDisconnect).toEqual([]);
  });

  it("omits integrations with an explicit deny grant from credentialRefs", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const created = await svc.create(
      companyId,
      { provider: "github", externalRef: "inst-deny", status: "connected" },
      adminActor(),
    );
    await svc.setGrants(
      companyId,
      created.id,
      { grants: [{ agentId, allowed: false }] },
      adminActor(),
    );

    const refs = await svc.listCredentialRefsForAgent(companyId, agentId);
    expect(refs).toEqual([]);
  });

  it("rejects grants for agents outside the company", async () => {
    const companyA = await seedCompany("A");
    const companyB = await seedCompany("B");
    const foreignAgentId = await seedAgent(companyB);
    const created = await svc.create(
      companyA,
      { provider: "github", externalRef: "inst-1" },
      adminActor(),
    );

    await expect(
      svc.setGrants(
        companyA,
        created.id,
        { grants: [{ agentId: foreignAgentId, allowed: true }] },
        adminActor(),
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("formats GitHub App manifest names as Proxy by Phantom Agent (product default)", () => {
    expect(githubAppManifestName("Phantom")).toBe("Proxy by Phantom Agent");
    expect(githubAppManifestName("Phantom Agent")).toBe("Proxy by Phantom Agent");
    expect(githubAppManifestName("Acme")).toBe("Proxy by Phantom Agent");
    expect(githubAppManifestName("")).toBe("Proxy by Phantom Agent");
  });

  it("omits webhook hook_attributes for localhost public base URL", async () => {
    const localSvc = companyIntegrationService(db, {
      publicBaseUrl: "http://127.0.0.1:3100",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const companyId = await seedCompany("Local Manifest Co");
    const started = await localSvc.startGitHubManifest(companyId, {}, adminActor());
    expect(started.manifest.redirect_url).toMatch(/^http:\/\/localhost:3100\//);
    expect(started.manifest.redirect_url).not.toContain("?");
    expect(started.manifest.hook_attributes).toBeUndefined();
  });

  it("requests contents write when contentsPermission is write", async () => {
    const companyId = await seedCompany("Write Access Co");
    const started = await svc.startGitHubManifest(
      companyId,
      { contentsPermission: "write" },
      adminActor(),
    );
    expect(started.manifest.default_permissions).toMatchObject({ contents: "write" });
    expect(started.integration.config).toMatchObject({ contentsPermission: "write" });
  });

  it("runs manifest start → callback → install without leaking PEM", async () => {
    const companyId = await seedCompany("Manifest Co");

    const started = await svc.startGitHubManifest(companyId, {}, adminActor());
    expect(started.githubManifestUrl).toMatch(
      /^https:\/\/github\.com\/settings\/apps\/new\?state=/,
    );
    expect(started.githubManifestUrl).toContain(started.state);
    // GitHub rejects query strings on manifest redirect_url / setup_url.
    expect(started.manifest.redirect_url).toBe(
      `https://paperclip.test/api/companies/${companyId}/integrations/github/manifest/callback`,
    );
    expect(started.manifest.redirect_url).not.toContain("?");
    expect(started.manifest.name).toBe("Proxy by Phantom Agent");
    expect(started.manifest.description).toBe(
      "Proxy company integration for agent repository access",
    );
    expect(started.manifest.setup_url).toBe(
      `https://paperclip.test/api/companies/${companyId}/integrations/github/setup`,
    );
    expect(started.manifest.setup_url).not.toContain("?");
    expect(started.manifest.hook_attributes).toEqual({
      url: "https://paperclip.test/api/integrations/github/webhook",
      active: true,
    });
    expect(started.manifest.default_permissions).toMatchObject({
      contents: "read",
      metadata: "read",
      pull_requests: "read",
      issues: "write",
      actions: "write",
    });
    expect(started.integration.status).toBe("disconnected");
    expect(started.integration.config).toMatchObject({
      contentsPermission: "read",
      flow: "manifest",
      phase: "awaiting_manifest_callback",
    });
    expect(JSON.stringify(started)).not.toMatch(/BEGIN RSA|private_key|client_secret|pem/i);

    fetchFn.mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 4242,
          slug: "paperclip-manifest-co",
          client_id: "Iv1.client",
          client_secret: "super-secret-client",
          webhook_secret: "super-secret-webhook",
          pem: SAMPLE_PEM,
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    );

    const converted = await svc.completeGitHubManifestCallback(
      companyId,
      {
        code: "one-time-code",
        state: started.state,
      },
      adminActor(),
    );

    expect(converted.installUrl).toBe(
      `https://github.com/apps/paperclip-manifest-co/installations/new?state=${encodeURIComponent(started.state)}`,
    );
    expect(converted.integration.secretId).toBeTruthy();
    expect(converted.integration.config).toMatchObject({
      phase: "awaiting_install",
      appId: "4242",
      appSlug: "paperclip-manifest-co",
    });
    expect(JSON.stringify(converted)).not.toMatch(
      /BEGIN RSA|super-secret-client|super-secret-webhook|privateKey/i,
    );
    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.github.com/app-manifests/one-time-code/conversions",
      expect.objectContaining({ method: "POST" }),
    );

    const installed = await svc.completeGitHubInstall(
      companyId,
      {
        integrationId: started.integration.id,
        installationId: "987654",
        repos: ["manifest-co/api", "manifest-co/ui"],
        accountLogin: "manifest-co",
      },
      adminActor(),
    );

    expect(installed.integration.status).toBe("connected");
    expect(installed.integration.externalRef).toBe("987654");
    expect(installed.integration.config).toMatchObject({
      phase: "connected",
      repos: ["manifest-co/api", "manifest-co/ui"],
      accountLogin: "manifest-co",
    });
    expect(installed.integration.credentialRef).toEqual({
      provider: "github",
      integrationId: started.integration.id,
      kind: "github_app_installation",
      externalRef: "987654",
      purpose: "git",
    });
    expect(JSON.stringify(installed)).not.toMatch(/BEGIN RSA|super-secret|privateKey/i);
  });

  it("rejects manifest callback for non-admin and invalid state", async () => {
    const companyId = await seedCompany();
    const started = await svc.startGitHubManifest(companyId, {}, adminActor());

    await expect(
      svc.completeGitHubManifestCallback(
        companyId,
        {
          integrationId: started.integration.id,
          code: "code",
          state: started.state,
        },
        operatorActor(),
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      svc.completeGitHubManifestCallback(
        companyId,
        {
          integrationId: started.integration.id,
          code: "code",
          state: "wrong-state",
        },
        adminActor(),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("configures GitHub PAT when legacy PAT connect is enabled and issues credential tokens", async () => {
    const prior = process.env.PAPERCLIP_GITHUB_PAT_CONNECT_ENABLED;
    process.env.PAPERCLIP_GITHUB_PAT_CONNECT_ENABLED = "1";
    try {
    const companyId = await seedCompany();
    const localSvc = companyIntegrationService(db, {
      publicBaseUrl: "https://paperclip.test",
      deploymentMode: "local_trusted",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const result = await localSvc.configureGitHubPat(
      companyId,
      {
        token: "ghp_test_local_token",
        contentsPermission: "write",
      },
      adminActor(),
    );

    expect(result.integration.status).toBe("connected");
    expect(result.integration.config).toMatchObject({
      flow: "pat",
      phase: "connected",
      contentsPermission: "write",
    });
    expect(JSON.stringify(result)).not.toMatch(/ghp_test_local_token/);

    const agentId = await seedAgent(companyId);
    const runId = await seedRunningRun(companyId, agentId);
    const tokenResult = await localSvc.issueCredentialToken(
      companyId,
      result.integration.id,
      { purpose: "git", requestedAccess: "write", agentId },
      { agentId, companyId, runId },
    );
    expect(tokenResult.token).toBe("ghp_test_local_token");

    fetchFn.mockImplementation(async (url: string | URL) => {
      const href = typeof url === "string" ? url : url.toString();
      if (href.endsWith("/user")) {
        return new Response(JSON.stringify({ login: "local-dev" }), {
          status: 200,
          headers: { "x-oauth-scopes": "repo, read:user" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const testResult = await localSvc.testGitHubConnection(companyId, adminActor());
    expect(testResult.ok).toBe(true);
    expect(testResult.flow).toBe("pat");
    expect(testResult.accountLogin).toBe("local-dev");
    expect(testResult.scopes).toEqual(["repo", "read:user"]);
    } finally {
      if (prior === undefined) delete process.env.PAPERCLIP_GITHUB_PAT_CONNECT_ENABLED;
      else process.env.PAPERCLIP_GITHUB_PAT_CONNECT_ENABLED = prior;
    }
  });

  it("starts GitHub App manifest flow in local_trusted mode", async () => {
    const companyId = await seedCompany();
    const localSvc = companyIntegrationService(db, {
      publicBaseUrl: "https://paperclip.test",
      deploymentMode: "local_trusted",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const manifest = await localSvc.startGitHubManifest(companyId, { flow: "org" }, adminActor());
    expect(manifest.integration.id).toBeTruthy();
    expect(manifest.githubManifestUrl).toContain("github.com");
  });

  it("rejects PAT connect by default even in local_trusted mode", async () => {
    const prior = process.env.PAPERCLIP_GITHUB_PAT_CONNECT_ENABLED;
    delete process.env.PAPERCLIP_GITHUB_PAT_CONNECT_ENABLED;
    try {
      const companyId = await seedCompany();
      const localSvc = companyIntegrationService(db, {
        publicBaseUrl: "https://paperclip.test",
        deploymentMode: "local_trusted",
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      await expect(
        localSvc.configureGitHubPat(
          companyId,
          { token: "ghp_test_local_token", contentsPermission: "read" },
          adminActor(),
        ),
      ).rejects.toMatchObject({ status: 422 });
    } finally {
      if (prior === undefined) delete process.env.PAPERCLIP_GITHUB_PAT_CONNECT_ENABLED;
      else process.env.PAPERCLIP_GITHUB_PAT_CONNECT_ENABLED = prior;
    }
  });

  it("manually configures GitHub App and stores PEM via secrets", async () => {
    const companyId = await seedCompany();

    const result = await svc.configureGitHubManual(
      companyId,
      {
        appId: "1001",
        installationId: "2002",
        privateKey: SAMPLE_PEM,
        repos: ["acme/api"],
        apiBaseUrl: "https://api.github.com",
      },
      adminActor(),
    );

    expect(result.integration.status).toBe("connected");
    expect(result.integration.externalRef).toBe("2002");
    expect(result.integration.secretId).toBeTruthy();
    expect(result.integration.config).toMatchObject({
      flow: "manual",
      phase: "connected",
      appId: "1001",
      repos: ["acme/api"],
    });
    expect(JSON.stringify(result)).not.toMatch(/BEGIN RSA|privateKey|MIIEowIBAAKCAQEA/i);

    await expect(
      svc.configureGitHubManual(
        companyId,
        {
          appId: "1001",
          installationId: "2002",
          privateKey: SAMPLE_PEM,
        },
        operatorActor(),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("verifies GitHub webhook signatures and acknowledges ping/issues events", async () => {
    const companyId = await seedCompany();
    const webhookSecret = "super-secret-webhook";

    await svc.configureGitHubManual(
      companyId,
      {
        appId: "1001",
        installationId: "4213403",
        privateKey: SAMPLE_PEM,
        webhookSecret,
        repos: ["PhantomOrganization/paperclip"],
      },
      adminActor(),
    );

    const sign = (payload: Record<string, unknown>) => {
      const rawBody = Buffer.from(JSON.stringify(payload));
      const hubSignatureHeader = `sha256=${createHmac("sha256", webhookSecret).update(rawBody).digest("hex")}`;
      return { rawBody, hubSignatureHeader };
    };

    const pingPayload = {
      zen: "Design for failure.",
      hook_id: 123,
      installation: { id: 4213403, app_id: 1001 },
    };
    const ping = sign(pingPayload);
    const pingResult = await svc.handleGitHubWebhook({
      hubSignatureHeader: ping.hubSignatureHeader,
      githubEvent: "ping",
      deliveryId: "delivery-ping",
      rawBody: ping.rawBody,
    });
    expect(pingResult).toMatchObject({
      ok: true,
      event: "ping",
      companyId,
    });

    const issuesPayload = {
      action: "opened",
      installation: { id: 4213403, app_id: 1001 },
      repository: { full_name: "PhantomOrganization/paperclip" },
      issue: { number: 16, title: "B6 smoke" },
    };
    const issues = sign(issuesPayload);
    const issuesResult = await svc.handleGitHubWebhook({
      hubSignatureHeader: issues.hubSignatureHeader,
      githubEvent: "issues",
      deliveryId: "delivery-issues",
      rawBody: issues.rawBody,
    });
    expect(issuesResult).toMatchObject({
      ok: true,
      event: "issues",
      action: "opened",
      companyId,
      deliveryId: "delivery-issues",
    });

    await expect(
      svc.handleGitHubWebhook({
        hubSignatureHeader: "sha256=deadbeef",
        githubEvent: "issues",
        rawBody: issues.rawBody,
      }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("rejects reconnect while GitHub integration is already connected", async () => {
    const companyId = await seedCompany();
    await svc.configureGitHubManual(
      companyId,
      {
        appId: "1",
        installationId: "2",
        privateKey: SAMPLE_PEM,
      },
      adminActor(),
    );

    await expect(svc.startGitHubManifest(companyId, {}, adminActor())).rejects.toMatchObject({
      status: 409,
    });
  });

  it("resolves a GitHub installation token without leaking PEM", async () => {
    const companyId = await seedCompany();
    await svc.configureGitHubManual(
      companyId,
      {
        appId: "4242",
        installationId: "987654",
        privateKey: SAMPLE_PEM,
      },
      adminActor(),
    );

    fetchFn.mockResolvedValue(
      new Response(JSON.stringify({ token: "ghs_install_token_xyz" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const token = await svc.resolveGitHubInstallationToken(companyId);
    expect(token).toBe("ghs_install_token_xyz");
    expect(token).not.toMatch(/BEGIN RSA|privateKey/i);
    expect(fetchFn).toHaveBeenCalledWith(
      "https://api.github.com/app/installations/987654/access_tokens",
      expect.objectContaining({ method: "POST" }),
    );

    const missing = await svc.resolveGitHubInstallationToken(randomUUID());
    expect(missing).toBeNull();
  });

  async function seedRunningRun(companyId: string, agentId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "on_demand",
      startedAt: new Date(),
    });
    return runId;
  }

  it("issues a Path B credential token with purpose and no secret leakage", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRunningRun(companyId, agentId);
    const configured = await svc.configureGitHubManual(
      companyId,
      {
        appId: "4242",
        installationId: "987654",
        privateKey: SAMPLE_PEM,
        contentsPermission: "read",
      },
      adminActor(),
    );

    const expiresAt = "2026-07-04T06:00:00.000Z";
    fetchFn.mockResolvedValue(
      new Response(
        JSON.stringify({
          token: "ghs_install_token_xyz",
          expires_at: expiresAt,
          permissions: { contents: "read", pull_requests: "read" },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    );

    const issued = await svc.issueCredentialToken(
      companyId,
      configured.integration.id,
      { purpose: "git", requestedAccess: "read", agentId },
      { agentId, companyId, runId },
    );

    expect(issued).toEqual({
      token: "ghs_install_token_xyz",
      tokenType: "github_installation",
      expiresAt,
      scopes: { contents: "read", pull_requests: "read", issues: "write", actions: "write" },
      provider: "github",
      integrationId: configured.integration.id,
      externalRef: "987654",
    });
    expect(JSON.stringify(issued)).not.toMatch(/BEGIN RSA|privateKey|client_secret|webhook/i);
  });

  it("denies write when integration contentsPermission is read-only", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRunningRun(companyId, agentId);
    const configured = await svc.configureGitHubManual(
      companyId,
      {
        appId: "4242",
        installationId: "987654",
        privateKey: SAMPLE_PEM,
        contentsPermission: "read",
      },
      adminActor(),
    );

    await expect(
      svc.issueCredentialToken(
        companyId,
        configured.integration.id,
        { purpose: "git", requestedAccess: "write", agentId },
        { agentId, companyId, runId },
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects token issue for disconnected integrations", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRunningRun(companyId, agentId);
    const configured = await svc.configureGitHubManual(
      companyId,
      {
        appId: "4242",
        installationId: "987654",
        privateKey: SAMPLE_PEM,
      },
      adminActor(),
    );
    await svc.disconnect(companyId, configured.integration.id, adminActor());

    await expect(
      svc.issueCredentialToken(
        companyId,
        configured.integration.id,
        { purpose: "git", agentId },
        { agentId, companyId, runId },
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("rejects token issue when agentId does not match caller", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const otherAgentId = await seedAgent(companyId, "Other");
    const runId = await seedRunningRun(companyId, agentId);
    const configured = await svc.configureGitHubManual(
      companyId,
      {
        appId: "4242",
        installationId: "987654",
        privateKey: SAMPLE_PEM,
      },
      adminActor(),
    );

    await expect(
      svc.issueCredentialToken(
        companyId,
        configured.integration.id,
        { purpose: "git", agentId: otherAgentId },
        { agentId, companyId, runId },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("honors explicit deny grants on token issue", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRunningRun(companyId, agentId);
    const configured = await svc.configureGitHubManual(
      companyId,
      {
        appId: "4242",
        installationId: "987654",
        privateKey: SAMPLE_PEM,
      },
      adminActor(),
    );
    await svc.setGrants(
      companyId,
      configured.integration.id,
      { grants: [{ agentId, allowed: false }] },
      adminActor(),
    );

    await expect(
      svc.issueCredentialToken(
        companyId,
        configured.integration.id,
        { purpose: "git", agentId },
        { agentId, companyId, runId },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("starts and completes Google Drive OAuth without leaking refresh tokens", async () => {
    process.env.GOOGLE_CLIENT_ID = "test-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";

    const companyId = await seedCompany();
    fetchFn
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "access-123",
            expires_in: 3600,
            refresh_token: "refresh-123",
            scope: "https://www.googleapis.com/auth/drive",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ sub: "google-subject", email: "ops@example.com" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    const started = await svc.startGoogleDriveOAuth(
      companyId,
      {
        driveAccess: "write",
        rootFolderId: "folder-1",
        clientId: "test-client-id",
        clientSecret: "test-client-secret",
      },
      adminActor(),
    );

    expect(started.authorizationUrl).toContain("accounts.google.com");
    expect(started.integration.provider).toBe("google");
    expect(started.integration.config).toMatchObject({
      phase: "awaiting_oauth_callback",
      driveAccess: "write",
      rootFolderId: "folder-1",
    });

    const completed = await svc.completeGoogleDriveOAuthCallback(
      companyId,
      { code: "auth-code", state: started.state },
      adminActor(),
    );

    expect(completed.integration.status).toBe("connected");
    expect(completed.integration.externalRef).toBe("google-subject");
    expect(completed.integration.config).toMatchObject({
      connectedEmail: "ops@example.com",
      driveAccess: "write",
    });
    expect(JSON.stringify(completed)).not.toMatch(/refresh-123|refresh_token/i);

    const agentId = await seedAgent(companyId);
    const refs = await svc.listCredentialRefsForAgent(companyId, agentId);
    expect(refs).toHaveLength(2);
    expect(refs.map((ref) => ref.purpose)).toEqual(["drive_read", "drive_write"]);
  });

  it("issues Google Drive access tokens for drive_read", async () => {
    process.env.GOOGLE_CLIENT_ID = "test-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";

    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRunningRun(companyId, agentId);

    fetchFn
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "access-123",
            expires_in: 3600,
            refresh_token: "refresh-123",
            scope: "https://www.googleapis.com/auth/drive",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ sub: "google-subject", email: "ops@example.com" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    const started = await svc.startGoogleDriveOAuth(
      companyId,
      {
        driveAccess: "read",
        clientId: "test-client-id",
        clientSecret: "test-client-secret",
      },
      adminActor(),
    );
    const connected = await svc.completeGoogleDriveOAuthCallback(
      companyId,
      { code: "auth-code", state: started.state },
      adminActor(),
    );

    fetchFn.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          access_token: "google-access-token",
          expires_in: 3600,
          scope: "https://www.googleapis.com/auth/drive",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const issued = await svc.issueCredentialToken(
      companyId,
      connected.integration.id,
      { purpose: "drive_read", requestedAccess: "read", agentId },
      { agentId, companyId, runId },
    );

    expect(issued.token).toBe("google-access-token");
    expect(issued.tokenType).toBe("google_oauth");
    expect(issued.scopes).toEqual({ drive: "read" });
    expect(JSON.stringify(issued)).not.toMatch(/refresh-123|refresh_token/i);
  });

  it("denies drive_write token issue when integration is read-only", async () => {
    process.env.GOOGLE_CLIENT_ID = "test-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";

    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRunningRun(companyId, agentId);

    fetchFn
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "access-123",
            expires_in: 3600,
            refresh_token: "refresh-123",
            scope: "https://www.googleapis.com/auth/drive",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ sub: "google-subject", email: "ops@example.com" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    const started = await svc.startGoogleDriveOAuth(
      companyId,
      {
        driveAccess: "read",
        clientId: "test-client-id",
        clientSecret: "test-client-secret",
      },
      adminActor(),
    );
    const connected = await svc.completeGoogleDriveOAuthCallback(
      companyId,
      { code: "auth-code", state: started.state },
      adminActor(),
    );

    await expect(
      svc.issueCredentialToken(
        companyId,
        connected.integration.id,
        { purpose: "drive_write", requestedAccess: "write", agentId },
        { agentId, companyId, runId },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("issues a Path B llm token for a connected anthropic model provider", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRunningRun(companyId, agentId);
    const providers = modelProviderService(db);

    const connected = await providers.connect(
      companyId,
      { provider: "anthropic", apiKey: "sk-ant-test-key", isDefault: true },
      {
        actorType: "user",
        actorId: "user-admin",
        userId: "user-admin",
        membershipRole: "admin",
        isLocalImplicit: false,
      },
    );

    const issued = await svc.issueCredentialToken(
      companyId,
      connected.id,
      { purpose: "llm", requestedAccess: "read", agentId },
      { agentId, companyId, runId },
    );

    expect(issued.provider).toBe("anthropic");
    expect(issued.tokenType).toBe("llm_api_key");
    expect(issued.token).toBe("sk-ant-test-key");
    expect(issued.integrationId).toBe(connected.id);
  });

  it("issues a Path B agent_runtime token for a connected cursor runtime provider", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const runId = await seedRunningRun(companyId, agentId);
    const providers = runtimeProviderService(db);

    const connected = await providers.connect(
      companyId,
      { provider: "cursor", apiKey: "sk-cursor-test-key", isDefault: true },
      {
        actorType: "user",
        actorId: "user-admin",
        userId: "user-admin",
        membershipRole: "admin",
        isLocalImplicit: false,
      },
    );

    const issued = await svc.issueCredentialToken(
      companyId,
      connected.id,
      { purpose: "agent_runtime", requestedAccess: "read", agentId },
      { agentId, companyId, runId },
    );

    expect(issued.provider).toBe("cursor");
    expect(issued.tokenType).toBe("agent_runtime_api_key");
    expect(issued.token).toBe("sk-cursor-test-key");
    expect(issued.integrationId).toBe(connected.id);
  });
});
