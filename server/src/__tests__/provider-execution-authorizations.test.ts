import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  companies,
  companyModelProviders,
  companySecrets,
  createDb,
  providerConnections,
  providerExecutionAuthorizations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  HEARTBEAT_TTL_MS,
  providerExecutionAuthorizationService,
} from "../services/provider-execution-authorizations.js";
import { providerExecutionRoutes } from "../routes/provider-executions.js";
import { errorHandler } from "../middleware/error-handler.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping provider-execution-authorization tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const SERVICE_KEY = "test-phantom-service-key";

describeEmbeddedPostgres("providerExecutionAuthorizationService", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof providerExecutionAuthorizationService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-provider-exec-auth-");
    db = createDb(tempDb.connectionString);
    svc = providerExecutionAuthorizationService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(providerExecutionAuthorizations);
    await db.delete(companyModelProviders);
    await db.delete(providerConnections);
    await db.delete(companySecrets);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const [company] = await db
      .insert(companies)
      .values({
        name: "Exec Auth Co",
        issuePrefix: `E${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      })
      .returning();
    return company;
  }

  function baseBinding(companyId: string) {
    return {
      companyId,
      providerConnectionId: randomUUID(),
      credentialRefIntegrationId: randomUUID(),
      secretId: randomUUID(),
    };
  }

  it("authorize creates a record with the frozen binding tuple, state authorized, authorized_until ~ now+90s", async () => {
    const company = await seedCompany();
    const binding = baseBinding(company.id);
    const before = Date.now();
    const record = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 1,
      idempotencyKey: "k1",
      ...binding,
    });

    expect(record).toMatchObject({
      executionId: "exec-1",
      attemptId: "attempt-1",
      state: "authorized",
      sequence: 1,
      companyId: binding.companyId,
      providerConnectionId: binding.providerConnectionId,
      credentialRefIntegrationId: binding.credentialRefIntegrationId,
      secretId: binding.secretId,
      lastIdempotencyKey: "k1",
      terminatedAt: null,
    });
    expect(HEARTBEAT_TTL_MS).toBe(90_000);
    const until = record.authorizedUntil!.getTime();
    expect(until).toBeGreaterThanOrEqual(before + HEARTBEAT_TTL_MS - 2_000);
    expect(until).toBeLessThanOrEqual(Date.now() + HEARTBEAT_TTL_MS + 2_000);

    // The gate accepts a live authorized record.
    const checked = await svc.checkAuthorized({ executionId: "exec-1", attemptId: "attempt-1" });
    expect(checked?.id).toBe(record.id);
  });

  it("duplicate event (same idempotencyKey) is a no-op", async () => {
    const company = await seedCompany();
    const binding = baseBinding(company.id);
    const first = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 1,
      idempotencyKey: "dup",
      ...binding,
    });
    // Same idempotencyKey, higher sequence — still a no-op.
    const second = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 99,
      idempotencyKey: "dup",
      ...binding,
    });
    expect(second.sequence).toBe(1);
    expect(second.authorizedUntil!.getTime()).toBe(first.authorizedUntil!.getTime());
    expect(second.lastIdempotencyKey).toBe("dup");
  });

  it("out-of-order (sequence <= stored) authorize and heartbeat are ignored", async () => {
    const company = await seedCompany();
    const binding = baseBinding(company.id);
    const authorized = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 5,
      idempotencyKey: "k5",
      ...binding,
    });

    const staleAuthorize = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 3,
      idempotencyKey: "k3",
      ...binding,
    });
    expect(staleAuthorize.sequence).toBe(5);
    expect(staleAuthorize.authorizedUntil!.getTime()).toBe(authorized.authorizedUntil!.getTime());

    const staleHeartbeat = await svc.heartbeat({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 5,
      idempotencyKey: "k5-again",
    });
    // sequence 5 <= stored 5 -> no-op.
    expect(staleHeartbeat?.sequence).toBe(5);
    expect(staleHeartbeat?.authorizedUntil!.getTime()).toBe(authorized.authorizedUntil!.getTime());
  });

  it("heartbeat renews authorized_until and bumps sequence when in order", async () => {
    const company = await seedCompany();
    const binding = baseBinding(company.id);
    const authorized = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 1,
      idempotencyKey: "k1",
      ttlMs: 1_000,
      ...binding,
    });

    const beat = await svc.heartbeat({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 2,
      idempotencyKey: "k2",
      ttlMs: 120_000,
    });
    expect(beat?.sequence).toBe(2);
    expect(beat?.state).toBe("authorized");
    expect(beat!.authorizedUntil!.getTime()).toBeGreaterThan(authorized.authorizedUntil!.getTime());
    expect(beat?.lastIdempotencyKey).toBe("k2");
  });

  it("heartbeat before authorize is a no-op (returns null)", async () => {
    const beat = await svc.heartbeat({
      executionId: "no-such-exec",
      attemptId: "no-such-attempt",
      sequence: 1,
      idempotencyKey: "k1",
    });
    expect(beat).toBeNull();
  });

  it("heartbeat after terminated is a NO-OP (state stays terminated, window not extended)", async () => {
    const company = await seedCompany();
    const binding = baseBinding(company.id);
    const authorized = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 1,
      idempotencyKey: "k1",
      ...binding,
    });
    await svc.terminate({ executionId: "exec-1", attemptId: "attempt-1", sequence: 2 });

    const beat = await svc.heartbeat({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 10,
      idempotencyKey: "k10",
      ttlMs: 600_000,
    });
    expect(beat?.state).toBe("terminated");
    // The window was NOT extended by the post-terminal heartbeat.
    expect(beat!.authorizedUntil!.getTime()).toBe(authorized.authorizedUntil!.getTime());
    // Gate is closed for a terminated attempt.
    expect(await svc.checkAuthorized({ executionId: "exec-1", attemptId: "attempt-1" })).toBeNull();
  });

  it("terminate is irreversible: a later authorize (higher seq) and heartbeat never reopen it", async () => {
    const company = await seedCompany();
    const binding = baseBinding(company.id);
    await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 1,
      idempotencyKey: "k1",
      ...binding,
    });
    await svc.terminate({ executionId: "exec-1", attemptId: "attempt-1", sequence: 2 });

    // A delayed `started`/authorize with a much higher sequence must NOT reopen.
    const reAuthorize = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 100,
      idempotencyKey: "k100",
      ...binding,
    });
    expect(reAuthorize.state).toBe("terminated");

    const beat = await svc.heartbeat({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 101,
      idempotencyKey: "k101",
    });
    expect(beat?.state).toBe("terminated");
    expect(await svc.checkAuthorized({ executionId: "exec-1", attemptId: "attempt-1" })).toBeNull();
  });

  it("terminate is idempotent: re-terminate is a no-op (terminatedAt preserved)", async () => {
    const company = await seedCompany();
    const binding = baseBinding(company.id);
    await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 1,
      idempotencyKey: "k1",
      ...binding,
    });
    const terminated = await svc.terminate({ executionId: "exec-1", attemptId: "attempt-1", sequence: 2 });
    const reterminated = await svc.terminate({ executionId: "exec-1", attemptId: "attempt-1", sequence: 3 });
    expect(reterminated?.state).toBe("terminated");
    expect(reterminated!.terminatedAt!.getTime()).toBe(terminated!.terminatedAt!.getTime());
  });

  it("terminate for an unknown attempt is a no-op (returns null)", async () => {
    const gone = await svc.terminate({ executionId: "nope", attemptId: "nope" });
    expect(gone).toBeNull();
  });

  it("heartbeat-loss / expiry: checkAuthorized fails closed once authorized_until is in the past", async () => {
    const company = await seedCompany();
    const binding = baseBinding(company.id);
    const record = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 1,
      idempotencyKey: "k1",
      ...binding,
    });
    // Simulate a lapsed heartbeat: the window is in the past, no terminal event.
    await db
      .update(providerExecutionAuthorizations)
      .set({ authorizedUntil: new Date(Date.now() - 1_000) })
      .where(eq(providerExecutionAuthorizations.id, record.id));

    expect(await svc.checkAuthorized({ executionId: "exec-1", attemptId: "attempt-1" })).toBeNull();
    // The row itself is still in `authorized` state — the gate fails closed on TTL alone.
    const [row] = await db
      .select()
      .from(providerExecutionAuthorizations)
      .where(eq(providerExecutionAuthorizations.id, record.id));
    expect(row.state).toBe("authorized");
  });

  it("retry = distinct attempt: a new attemptId is a separate record; the old attempt is untouched", async () => {
    const company = await seedCompany();
    const binding = baseBinding(company.id);
    const first = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-1",
      sequence: 1,
      idempotencyKey: "a1",
      ...binding,
    });
    const second = await svc.authorize({
      executionId: "exec-1",
      attemptId: "attempt-2",
      sequence: 1,
      idempotencyKey: "a2",
      ...baseBinding(company.id),
    });
    expect(second.id).not.toBe(first.id);

    // checkAuthorized keys on (executionId, attemptId): each resolves to its own row.
    expect((await svc.checkAuthorized({ executionId: "exec-1", attemptId: "attempt-1" }))?.id).toBe(
      first.id,
    );
    expect((await svc.checkAuthorized({ executionId: "exec-1", attemptId: "attempt-2" }))?.id).toBe(
      second.id,
    );

    // Terminating the OLD attempt does not touch the new one.
    await svc.terminate({ executionId: "exec-1", attemptId: "attempt-1" });
    expect(await svc.checkAuthorized({ executionId: "exec-1", attemptId: "attempt-1" })).toBeNull();
    expect((await svc.checkAuthorized({ executionId: "exec-1", attemptId: "attempt-2" }))?.id).toBe(
      second.id,
    );
  });
});

describeEmbeddedPostgres("provider-execution internal endpoints (service-caller auth)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-provider-exec-auth-http-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(providerExecutionAuthorizations);
    await db.delete(companyModelProviders);
    await db.delete(providerConnections);
    await db.delete(companySecrets);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp() {
    const app = express();
    app.use(express.json());
    app.use(
      "/internal/provider-executions",
      providerExecutionRoutes(db, { serviceAuth: { allowedKeys: [SERVICE_KEY] } }),
    );
    app.use(errorHandler);
    return app;
  }

  async function seedCompany() {
    const [company] = await db
      .insert(companies)
      .values({
        name: "HTTP Exec Auth Co",
        issuePrefix: `H${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      })
      .returning();
    return company;
  }

  function authorizeBody(companyId: string) {
    return {
      executionId: "exec-http-1",
      attemptId: "attempt-http-1",
      sequence: 1,
      idempotencyKey: "k1",
      companyId,
    };
  }

  it("rejects a missing service key with 401 SERVICE_AUTH_INVALID", async () => {
    const company = await seedCompany();
    const res = await request(createApp())
      .post("/internal/provider-executions/authorize")
      .send(authorizeBody(company.id));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("SERVICE_AUTH_INVALID");
  });

  it("rejects an invalid service key with 401", async () => {
    const company = await seedCompany();
    const res = await request(createApp())
      .post("/internal/provider-executions/authorize")
      .set("X-Internal-Service-Key", "wrong-key")
      .send(authorizeBody(company.id));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("SERVICE_AUTH_INVALID");
  });

  it("accepts a valid X-Internal-Service-Key and authorizes", async () => {
    const company = await seedCompany();
    const res = await request(createApp())
      .post("/internal/provider-executions/authorize")
      .set("X-Internal-Service-Key", SERVICE_KEY)
      .send(authorizeBody(company.id));
    expect(res.status).toBe(200);
    expect(res.body.record).toMatchObject({
      executionId: "exec-http-1",
      attemptId: "attempt-http-1",
      state: "authorized",
      sequence: 1,
      companyId: company.id,
    });
  });

  it("resolves providerConnectionId + secretId from the projection when Phantom sends only credentialRefIntegrationId", async () => {
    const company = await seedCompany();
    // A custodied secret + a connection + its runtime-facing projection sharing the secret.
    const [secret] = await db
      .insert(companySecrets)
      .values({
        companyId: company.id,
        scope: "company",
        key: `provider-connection-${randomUUID()}`,
        name: `pc-${randomUUID()}`,
        provider: "local_encrypted",
        status: "active",
        managedMode: "paperclip_managed",
        latestVersion: 1,
      })
      .returning();
    const [connection] = await db
      .insert(providerConnections)
      .values({
        companyId: company.id,
        ownerUserId: "local-board",
        provider: "anthropic",
        authenticationMethod: "oauth",
        status: "active",
        secretId: secret.id,
      })
      .returning();
    const [projection] = await db
      .insert(companyModelProviders)
      .values({
        companyId: company.id,
        provider: "anthropic",
        status: "connected",
        secretId: secret.id,
        providerConnectionId: connection.id,
      })
      .returning();

    // Phantom posts only the fields it knows from FROZEN execution state.
    const res = await request(createApp())
      .post("/internal/provider-executions/authorize")
      .set("X-Internal-Service-Key", SERVICE_KEY)
      .send({
        executionId: "exec-resolve-1",
        attemptId: "attempt-resolve-1",
        sequence: 1,
        idempotencyKey: "kres",
        companyId: company.id,
        credentialRefIntegrationId: projection.id,
      })
      .expect(200);

    // The authorize route froze the custody pointers from the projection.
    expect(res.body.record).toMatchObject({
      credentialRefIntegrationId: projection.id,
      providerConnectionId: connection.id,
      secretId: secret.id,
    });
  });

  it("accepts a valid Authorization: Bearer key on heartbeat and terminate", async () => {
    const company = await seedCompany();
    const app = createApp();
    await request(app)
      .post("/internal/provider-executions/authorize")
      .set("Authorization", `Bearer ${SERVICE_KEY}`)
      .send(authorizeBody(company.id))
      .expect(200);

    const beat = await request(app)
      .post("/internal/provider-executions/heartbeat")
      .set("Authorization", `Bearer ${SERVICE_KEY}`)
      .send({
        executionId: "exec-http-1",
        attemptId: "attempt-http-1",
        sequence: 2,
        idempotencyKey: "k2",
      });
    expect(beat.status).toBe(200);
    expect(beat.body.record.sequence).toBe(2);

    const term = await request(app)
      .post("/internal/provider-executions/terminate")
      .set("Authorization", `Bearer ${SERVICE_KEY}`)
      .send({ executionId: "exec-http-1", attemptId: "attempt-http-1", sequence: 3 });
    expect(term.status).toBe(200);
    expect(term.body.record.state).toBe("terminated");
  });

  it("rejects unknown fields in the request body (strict validation)", async () => {
    const company = await seedCompany();
    const res = await request(createApp())
      .post("/internal/provider-executions/authorize")
      .set("X-Internal-Service-Key", SERVICE_KEY)
      .send({ ...authorizeBody(company.id), bogusField: "nope" });
    expect(res.status).toBe(400);
  });

  it("rejects legacy caller-derived agentId/runId as unknown fields (server-authoritative binding only)", async () => {
    const company = await seedCompany();
    const withAgent = await request(createApp())
      .post("/internal/provider-executions/authorize")
      .set("X-Internal-Service-Key", SERVICE_KEY)
      .send({ ...authorizeBody(company.id), agentId: "agent-1" });
    expect(withAgent.status).toBe(400);

    const withRun = await request(createApp())
      .post("/internal/provider-executions/authorize")
      .set("X-Internal-Service-Key", SERVICE_KEY)
      .send({ ...authorizeBody(company.id), runId: "run-1" });
    expect(withRun.status).toBe(400);
  });
});
