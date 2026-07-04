import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentIntegrationGrants,
  agents,
  companies,
  companyIntegrations,
  companySecrets,
  createDb,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { companyIntegrationService } from "../services/company-integrations.js";
import type { CompanyIntegrationActor } from "../services/company-integrations.js";
import { HttpError } from "../errors.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping company integrations service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("companyIntegrationService", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof companyIntegrationService>;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("company-integrations-service");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
    svc = companyIntegrationService(db);
  });

  afterEach(async () => {
    await db.delete(agentIntegrationGrants);
    await db.delete(companyIntegrations);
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
});
