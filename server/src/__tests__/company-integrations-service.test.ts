import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentIntegrationGrants,
  agents,
  companies,
  companyIntegrations,
  companySecrets,
  companySecretVersions,
  createDb,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { companyIntegrationService } from "../services/company-integrations.js";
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
    await db.delete(agentIntegrationGrants);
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
    });
    expect(JSON.stringify(created)).not.toMatch(/BEGIN RSA|private_key|token_value|plaintext/i);

    const listed = await svc.list(companyId);
    expect(listed).toHaveLength(1);
    expect(listed[0].credentialRef.integrationId).toBe(created.id);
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

  it("disconnects an integration and grants agent access", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const created = await svc.create(
      companyId,
      { provider: "github", externalRef: "inst-9", status: "connected" },
      adminActor(),
    );

    const grants = await svc.setGrants(
      companyId,
      created.id,
      { grants: [{ agentId, allowed: true }] },
      adminActor(),
    );
    expect(grants).toHaveLength(1);
    expect(grants[0].allowed).toBe(true);

    const refs = await svc.listCredentialRefsForAgent(companyId, agentId);
    expect(refs).toEqual([
      {
        provider: "github",
        integrationId: created.id,
        kind: "github_app_installation",
        externalRef: "inst-9",
      },
    ]);

    const disconnected = await svc.disconnect(companyId, created.id, adminActor());
    expect(disconnected.status).toBe("disconnected");

    const refsAfterDisconnect = await svc.listCredentialRefsForAgent(companyId, agentId);
    expect(refsAfterDisconnect).toEqual([]);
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
    expect(started.manifest.setup_url).toBe(
      `https://paperclip.test/api/companies/${companyId}/integrations/github/setup`,
    );
    expect(started.manifest.setup_url).not.toContain("?");
    expect(started.manifest.default_permissions).toMatchObject({
      contents: "read",
      metadata: "read",
      pull_requests: "write",
      issues: "write",
    });
    expect(started.manifest.default_permissions).not.toHaveProperty("actions");
    expect(started.integration.status).toBe("disconnected");
    expect(started.integration.config).toMatchObject({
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
});
