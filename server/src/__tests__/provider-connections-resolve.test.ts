import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  companyModelProviders,
  companySecrets,
  companySecretVersions,
  createDb,
  heartbeatRuns,
  providerAuthenticationSessions,
  providerConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { companyIntegrationRoutes } from "../routes/company-integrations.js";
import { errorHandler } from "../middleware/error-handler.js";
import { providerConnectionsService } from "../services/provider-connections.js";
import { secretService } from "../services/secrets.js";

/**
 * The custody boundary over REAL HTTP: stand up the run-scoped credential-token
 * route against a real embedded-pg + real secretService, seed a projection via
 * the real attachCredential path, and prove that a run-scoped agent can resolve
 * the exact custodied artifact — and that every non-matching caller is denied.
 */

// A raw artifact with no surrounding whitespace (the endpoint trims the token).
const ARTIFACT = "sk-ant-REAL-HTTP-CUSTODY-ARTIFACT-9f3a";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping provider-connections resolve HTTP tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type AgentActor = {
  type: "agent";
  agentId: string;
  companyId: string;
  runId?: string;
  source: "agent_key";
};

describeEmbeddedPostgres("credential-token resolve over real HTTP (custody boundary)", () => {
  let db!: ReturnType<typeof createDb>;
  let secrets!: ReturnType<typeof secretService>;
  let svc!: ReturnType<typeof providerConnectionsService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-provider-connections-resolve-");
    db = createDb(tempDb.connectionString);
    secrets = secretService(db);
    svc = providerConnectionsService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(providerAuthenticationSessions);
    await db.delete(companyModelProviders);
    await db.delete(providerConnections);
    await db.delete(agents);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  /**
   * The route reads `req.actor` (set by the real auth middleware in prod). Here a
   * thin middleware mirrors that derivation: a run-scoped agent actor whose runId
   * comes from the `X-Paperclip-Run-Id` header — exactly the run-scoped auth the
   * PaperclipCredentialProvider sends (Bearer serviceCredential + run header).
   */
  function createApp(actor: AgentActor) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const runIdHeader = req.header("x-paperclip-run-id");
      (req as express.Request & { actor: unknown }).actor = {
        ...actor,
        runId: runIdHeader ?? actor.runId,
      };
      next();
    });
    app.use("/api", companyIntegrationRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedCompany(name: string) {
    const [company] = await db
      .insert(companies)
      .values({ name, issuePrefix: `R${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}` })
      .returning();
    return company;
  }

  async function seedAgent(companyId: string) {
    const [agent] = await db
      .insert(agents)
      .values({ companyId, name: "Runner" })
      .returning();
    return agent;
  }

  async function seedActiveRun(companyId: string, agentId: string) {
    const [run] = await db
      .insert(heartbeatRuns)
      .values({ companyId, agentId, status: "running" })
      .returning();
    return run;
  }

  /** Custody a real projection through the real attach path; returns the projection id. */
  async function seedCustodiedProjection(companyId: string, artifact = ARTIFACT) {
    const connection = await svc.createConnection({
      companyId,
      ownerUserId: "local-board",
      provider: "anthropic",
    });
    const { session } = await svc.startAuthenticationSession({
      companyId,
      ownerUserId: "local-board",
      connectionId: connection.id,
    });
    const attach = await svc.attachCredential({
      companyId,
      connectionId: connection.id,
      sessionId: session.sessionId,
      artifact,
      actor: { userId: "local-board" },
    });
    expect(attach.attached).toBe(true);
    return { connectionId: connection.id, projectionId: attach.providerRowId! };
  }

  it("resolves the exact custodied artifact for a run-scoped agent (real secretService decrypt over HTTP)", async () => {
    const company = await seedCompany("Resolve Co");
    const agent = await seedAgent(company.id);
    const run = await seedActiveRun(company.id, agent.id);
    const { projectionId } = await seedCustodiedProjection(company.id);

    const app = createApp({ type: "agent", agentId: agent.id, companyId: company.id, source: "agent_key" });

    const res = await request(app)
      .post(`/api/companies/${company.id}/integrations/${projectionId}/credentials/token`)
      .set("X-Paperclip-Run-Id", run.id)
      .send({ purpose: "llm", requestedAccess: "read", agentId: agent.id });

    expect(res.status).toBe(200);
    // The token equals the custodied artifact — a real encrypted decrypt round-trip.
    expect(res.body.token).toBe(ARTIFACT);
    expect(res.body.tokenType).toBe("llm_api_key");
    expect(res.body.provider).toBe("anthropic");
    expect(res.body.integrationId).toBe(projectionId);

    // Secret-leak audit: the credential-issue audit row logs metadata only — never
    // the artifact. The resolve endpoint legitimately returns the token in its body
    // to the run-scoped caller, but nothing else may carry it.
    const auditRows = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.companyId, company.id));
    const issued = auditRows.find(
      (r) => r.action === "company_integration.credential_token_issued",
    );
    expect(issued).toBeTruthy();
    expect(JSON.stringify(auditRows)).not.toContain(ARTIFACT);
    // …and the audit still carries the non-secret metadata.
    expect(issued?.details).toMatchObject({ purpose: "llm", provider: "anthropic", outcome: "issued" });
  });

  it("denies a caller-supplied foreign integrationId (resolves the secret server-side, never from the caller)", async () => {
    const company = await seedCompany("Foreign Ref Co");
    const agent = await seedAgent(company.id);
    const run = await seedActiveRun(company.id, agent.id);
    // A real projection exists, but the caller names a different (nonexistent) id.
    await seedCustodiedProjection(company.id);

    const app = createApp({ type: "agent", agentId: agent.id, companyId: company.id, source: "agent_key" });

    const res = await request(app)
      .post(`/api/companies/${company.id}/integrations/${randomUUID()}/credentials/token`)
      .set("X-Paperclip-Run-Id", run.id)
      .send({ purpose: "llm", requestedAccess: "read", agentId: agent.id });

    // Unknown row id → not found (never leaks whether a secret exists elsewhere).
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(ARTIFACT);
  });

  it("has no way to pass a raw secretId: the strict body rejects any extra field", async () => {
    const company = await seedCompany("Strict Body Co");
    const agent = await seedAgent(company.id);
    const run = await seedActiveRun(company.id, agent.id);
    const { projectionId } = await seedCustodiedProjection(company.id);
    const targetSecret = (
      await db.select().from(companySecrets).where(eq(companySecrets.companyId, company.id))
    )[0];

    const app = createApp({ type: "agent", agentId: agent.id, companyId: company.id, source: "agent_key" });

    const res = await request(app)
      .post(`/api/companies/${company.id}/integrations/${projectionId}/credentials/token`)
      .set("X-Paperclip-Run-Id", run.id)
      // Attempt to smuggle a caller-selected secret reference.
      .send({ purpose: "llm", requestedAccess: "read", agentId: agent.id, secretId: targetSecret.id });

    // The .strict() schema rejects the unknown field outright — no bypass.
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain(ARTIFACT);
  });

  it("denies an agentId that does not match the authenticated agent (403)", async () => {
    const company = await seedCompany("Agent Mismatch Co");
    const agent = await seedAgent(company.id);
    const run = await seedActiveRun(company.id, agent.id);
    const { projectionId } = await seedCustodiedProjection(company.id);

    const app = createApp({ type: "agent", agentId: agent.id, companyId: company.id, source: "agent_key" });

    const res = await request(app)
      .post(`/api/companies/${company.id}/integrations/${projectionId}/credentials/token`)
      .set("X-Paperclip-Run-Id", run.id)
      // Body claims a different agent than the authenticated one.
      .send({ purpose: "llm", requestedAccess: "read", agentId: randomUUID() });

    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain(ARTIFACT);
  });

  it("denies a cross-company caller (agent scoped to another company → 403)", async () => {
    const company = await seedCompany("Owner Co");
    const agent = await seedAgent(company.id);
    const run = await seedActiveRun(company.id, agent.id);
    const { projectionId } = await seedCustodiedProjection(company.id);

    // The agent's key is scoped to a DIFFERENT company than the URL company.
    const app = createApp({ type: "agent", agentId: agent.id, companyId: randomUUID(), source: "agent_key" });

    const res = await request(app)
      .post(`/api/companies/${company.id}/integrations/${projectionId}/credentials/token`)
      .set("X-Paperclip-Run-Id", run.id)
      .send({ purpose: "llm", requestedAccess: "read", agentId: agent.id });

    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain(ARTIFACT);
  });

  it("denies a foreign run that belongs to another agent (run-active gate → 403)", async () => {
    const company = await seedCompany("Foreign Run Co");
    const agent = await seedAgent(company.id);
    const otherAgent = await seedAgent(company.id);
    // An active run, but it belongs to a DIFFERENT agent.
    const foreignRun = await seedActiveRun(company.id, otherAgent.id);
    const { projectionId } = await seedCustodiedProjection(company.id);

    const app = createApp({ type: "agent", agentId: agent.id, companyId: company.id, source: "agent_key" });

    const res = await request(app)
      .post(`/api/companies/${company.id}/integrations/${projectionId}/credentials/token`)
      .set("X-Paperclip-Run-Id", foreignRun.id)
      .send({ purpose: "llm", requestedAccess: "read", agentId: agent.id });

    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain(ARTIFACT);
  });

  it("denies resolution after the connection is disabled/revoked ('not connected')", async () => {
    const company = await seedCompany("Revoked Co");
    const agent = await seedAgent(company.id);
    const run = await seedActiveRun(company.id, agent.id);
    const { connectionId, projectionId } = await seedCustodiedProjection(company.id);

    const app = createApp({ type: "agent", agentId: agent.id, companyId: company.id, source: "agent_key" });

    // Sanity: it resolves while connected.
    const ok = await request(app)
      .post(`/api/companies/${company.id}/integrations/${projectionId}/credentials/token`)
      .set("X-Paperclip-Run-Id", run.id)
      .send({ purpose: "llm", requestedAccess: "read", agentId: agent.id });
    expect(ok.status).toBe(200);

    // Revoke: flips the projection off (status disconnected + secret cleared).
    const disabled = await svc.disableConnection({
      companyId: company.id,
      connectionId,
      actor: { userId: "local-board" },
    });
    expect(disabled.disabled).toBe(true);

    const denied = await request(app)
      .post(`/api/companies/${company.id}/integrations/${projectionId}/credentials/token`)
      .set("X-Paperclip-Run-Id", run.id)
      .send({ purpose: "llm", requestedAccess: "read", agentId: agent.id });

    // 422 unprocessable — "Model provider is not connected".
    expect(denied.status).toBe(422);
    expect(JSON.stringify(denied.body)).not.toContain(ARTIFACT);

    // The projection secret pointer is really gone.
    const [projection] = await db
      .select()
      .from(companyModelProviders)
      .where(and(eq(companyModelProviders.id, projectionId), eq(companyModelProviders.companyId, company.id)));
    expect(projection.status).toBe("disconnected");
    expect(projection.secretId).toBeNull();
  });
});
