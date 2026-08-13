import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  companies,
  companyModelProviders,
  companySecretVersions,
  companySecrets,
  createDb,
  providerAuthenticationSessions,
  providerConnections,
  providerExecutionAuthorizations,
  providerResolutionJtis,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { providerConnectionsResolveRoutes } from "../routes/provider-connections-resolve.js";
import { errorHandler } from "../middleware/error-handler.js";
import { providerConnectionsService } from "../services/provider-connections.js";
import { secretService } from "../services/secrets.js";
import { providerExecutionAuthorizationService } from "../services/provider-execution-authorizations.js";
import {
  ASSERTION_ACTION,
  ASSERTION_AUD,
  ASSERTION_TYP,
  type AssertionVerifierOptions,
} from "../services/provider-assertion-verifier.js";
import type { ProviderResolveRateLimitConfig } from "../services/provider-resolve-rate-limiter.js";
import { logger } from "../middleware/logger.js";

/**
 * The execution-bound resolve endpoint over REAL HTTP: real embedded-pg, real
 * secretService custody, real assertion mint/verify (asymmetric RSA), real
 * providerConnectionsService seeding. Proves the ordered two-LAYER verification
 * fails closed at each step and that the custodied credential leaks NOWHERE
 * (audit / logs / error bodies) while the direct credential equals the exact
 * artifact (never a shortened/fabricated token).
 */

// A raw artifact with no surrounding whitespace (attachCredential trims).
const ARTIFACT = "sk-ant-EXEC-BOUND-RESOLVE-ARTIFACT-7c21";
const SERVICE_KEY = "test-phantom-service-key";
const KID = "test-assertion-kid-1";
const ISS = "phantom-api";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping provider-connections resolve (internal) HTTP tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// Phantom holds the private key (signing); Paperclip holds only the public key
// (verification). Generated once for the suite.
const signingPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKeyPem = signingPair.publicKey.export({ type: "spki", format: "pem" }).toString();
// A DIFFERENT key, used only to forge a bad signature.
const foreignPair = generateKeyPairSync("rsa", { modulusLength: 2048 });

function base64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

type MintInput = {
  executionId: string;
  attemptId: string;
  companyId: string;
  credentialRefIntegrationId: string;
  jti?: string;
};

type MintOverrides = {
  typ?: string;
  aud?: string;
  iss?: string;
  action?: string;
  alg?: string;
  kid?: string;
  expSeconds?: number;
  signWithForeignKey?: boolean;
  tamperSignature?: boolean;
};

function mintAssertion(input: MintInput, overrides: MintOverrides = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = {
    alg: overrides.alg ?? "RS256",
    typ: overrides.typ ?? ASSERTION_TYP,
    kid: overrides.kid ?? KID,
  };
  const payload = {
    aud: overrides.aud ?? ASSERTION_AUD,
    iss: overrides.iss ?? ISS,
    action: overrides.action ?? ASSERTION_ACTION,
    executionId: input.executionId,
    attemptId: input.attemptId,
    companyId: input.companyId,
    credentialRefIntegrationId: input.credentialRefIntegrationId,
    jti: input.jti ?? randomUUID(),
    iat: now,
    exp: overrides.expSeconds ?? now + 60,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const key = overrides.signWithForeignKey ? foreignPair.privateKey : signingPair.privateKey;
  let signature = signer.sign(key).toString("base64url");
  if (overrides.tamperSignature) {
    signature = `${signature.slice(0, -2)}${signature.slice(-2) === "AA" ? "BB" : "AA"}`;
  }
  return `${signingInput}.${signature}`;
}

const assertionOptions: AssertionVerifierOptions = {
  keys: [{ kid: KID, pem: publicKeyPem, alg: "RS256" }],
  expectedIss: ISS,
};

const HIGH_CAP: ProviderResolveRateLimitConfig = {
  perExecution: { limit: 1000, windowMs: 60_000 },
  perCompany: { limit: 1000, windowMs: 60_000 },
};

describeEmbeddedPostgres("provider-connections resolve (internal, execution-bound) over real HTTP", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof providerConnectionsService>;
  let execAuth!: ReturnType<typeof providerExecutionAuthorizationService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-provider-conn-resolve-internal-");
    db = createDb(tempDb.connectionString);
    svc = providerConnectionsService(db);
    execAuth = providerExecutionAuthorizationService(db);
    // Prove the JIT resolve uses the same custody plane the route does.
    secretService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(providerResolutionJtis);
    await db.delete(providerExecutionAuthorizations);
    await db.delete(activityLog);
    await db.delete(providerAuthenticationSessions);
    await db.delete(companyModelProviders);
    await db.delete(providerConnections);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(companies);
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(overrides?: {
    rateLimit?: ProviderResolveRateLimitConfig;
    assertion?: AssertionVerifierOptions;
  }) {
    const app = express();
    app.use(express.json());
    app.use(
      "/internal/provider-connections",
      providerConnectionsResolveRoutes(db, {
        serviceAuth: { allowedKeys: [SERVICE_KEY] },
        assertion: overrides?.assertion ?? assertionOptions,
        rateLimit: overrides?.rateLimit ?? HIGH_CAP,
      }),
    );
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

  /** Custody a real projection through the real attach path. */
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
    const [projection] = await db
      .select()
      .from(companyModelProviders)
      .where(eq(companyModelProviders.id, attach.providerRowId!));
    return { connectionId: connection.id, projectionId: attach.providerRowId!, secretId: projection.secretId! };
  }

  /** Seed a fully resolvable execution: custodied projection + a live frozen authorization. */
  async function setupResolvable(name: string) {
    const company = await seedCompany(name);
    const { connectionId, projectionId, secretId } = await seedCustodiedProjection(company.id);
    const binding = {
      executionId: `exec-${randomUUID().slice(0, 8)}`,
      attemptId: `attempt-${randomUUID().slice(0, 8)}`,
      companyId: company.id,
      credentialRefIntegrationId: projectionId,
    };
    await execAuth.authorize({
      executionId: binding.executionId,
      attemptId: binding.attemptId,
      sequence: 1,
      idempotencyKey: "k1",
      companyId: company.id,
      providerConnectionId: connectionId,
      credentialRefIntegrationId: projectionId,
      secretId,
    });
    return { company, connectionId, projectionId, secretId, binding };
  }

  function resolve(app: express.Express, assertion: string) {
    return request(app)
      .post("/internal/provider-connections/resolve")
      .set("X-Internal-Service-Key", SERVICE_KEY)
      .set("X-Phantom-Execution-Assertion", assertion)
      .send({});
  }

  it("happy path: valid 2-layer + live authorization + connected projection + fresh jti → 200 with the exact custodied artifact", async () => {
    const { binding, projectionId } = await setupResolvable("Resolve Happy Co");
    const app = createApp();

    const res = await resolve(app, mintAssertion(binding));

    expect(res.status).toBe(200);
    // The DIRECT credential equals the exact custodied artifact — a real encrypted
    // decrypt round-trip, NOT a shortened/fabricated token.
    expect(res.body.token).toBe(ARTIFACT);
    // The ceremony connection is an OAuth connection (authenticationMethod=oauth).
    expect(res.body.tokenType).toBe("provider_oauth_token");
    expect(res.body.provider).toBe("anthropic");
    expect(res.body.integrationId).toBe(projectionId);
    // The api_key connection has no expiry — Paperclip does NOT fabricate one.
    expect(res.body.expiresAt).toBeNull();
  });

  it("service-auth invalid → 401 SERVICE_AUTH_INVALID (Layer 1)", async () => {
    const { binding } = await setupResolvable("Resolve NoService Co");
    const app = createApp();

    const res = await request(app)
      .post("/internal/provider-connections/resolve")
      .set("X-Phantom-Execution-Assertion", mintAssertion(binding))
      .send({});

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("SERVICE_AUTH_INVALID");
    expect(JSON.stringify(res.body)).not.toContain(ARTIFACT);
  });

  it("assertion invalid: bad signature / wrong typ / wrong aud / wrong action / expired → 401 ASSERTION_INVALID", async () => {
    const { binding } = await setupResolvable("Resolve BadAssertion Co");
    const app = createApp();

    const cases: MintOverrides[] = [
      { tamperSignature: true },
      { signWithForeignKey: true },
      { typ: "phantom.paperclip.WRONG.v1" },
      { aud: "paperclip://WRONG" },
      { action: "provider-credential:WRONG" },
      { expSeconds: Math.floor(Date.now() / 1000) - 10 },
    ];
    for (const overrides of cases) {
      // Each case uses a fresh jti so it is the ASSERTION check that fails, not replay.
      const res = await resolve(app, mintAssertion({ ...binding, jti: randomUUID() }, overrides));
      expect(res.status, JSON.stringify(overrides)).toBe(401);
      expect(res.body.code).toBe("ASSERTION_INVALID");
    }
  });

  it("missing assertion header → 401 ASSERTION_INVALID", async () => {
    await setupResolvable("Resolve NoAssertion Co");
    const app = createApp();
    const res = await request(app)
      .post("/internal/provider-connections/resolve")
      .set("X-Internal-Service-Key", SERVICE_KEY)
      .send({});
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("ASSERTION_INVALID");
  });

  it("jti replay: the SAME assertion reused → 409 ASSERTION_REPLAY", async () => {
    const { binding } = await setupResolvable("Resolve Replay Co");
    const app = createApp();
    const assertion = mintAssertion(binding);

    const first = await resolve(app, assertion);
    expect(first.status).toBe(200);

    const second = await resolve(app, assertion);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("ASSERTION_REPLAY");
  });

  it("jti replay: same jti substituted onto a DIFFERENT execution → 409 ASSERTION_REPLAY", async () => {
    const a = await setupResolvable("Resolve ReplayCrossA Co");
    const b = await setupResolvable("Resolve ReplayCrossB Co");
    const app = createApp();

    const jti = randomUUID();
    const firstAssertion = mintAssertion({ ...a.binding, jti });
    expect((await resolve(app, firstAssertion)).status).toBe(200);

    // Reuse the SAME jti on a different (also-live) execution.
    const substituted = mintAssertion({ ...b.binding, jti });
    const res = await resolve(app, substituted);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("ASSERTION_REPLAY");
  });

  it("binding mismatch: assertion companyId/integrationId ≠ frozen tuple → 403 EXECUTION_BINDING_MISMATCH", async () => {
    const { binding } = await setupResolvable("Resolve Binding Co");
    const app = createApp();

    // The SERVER-AUTHORITATIVE binding fields (beyond execution/attempt identity,
    // which checkAuthorized pins) are companyId + credentialRefIntegrationId.
    const mismatches: Array<Partial<MintInput>> = [
      { companyId: randomUUID() },
      { credentialRefIntegrationId: randomUUID() },
    ];
    for (const patch of mismatches) {
      const res = await resolve(app, mintAssertion({ ...binding, jti: randomUUID(), ...patch }));
      expect(res.status, JSON.stringify(patch)).toBe(403);
      expect(res.body.code).toBe("EXECUTION_BINDING_MISMATCH");
    }
  });

  it("cross-execution rejection: an assertion carrying execution A's company/credential cannot resolve under execution B's live authorization → 403 EXECUTION_BINDING_MISMATCH", async () => {
    const a = await setupResolvable("Resolve CrossExecA Co");
    const b = await setupResolvable("Resolve CrossExecB Co");
    const app = createApp();

    // Forge an assertion that presents execution B's execution/attempt identity
    // (so it is looked up against B's live authorization) but A's authoritative
    // company + credential-ref. Since the binding is server-authoritative, B's
    // frozen tuple ≠ A's company/credential → mismatch (a valid signature is
    // necessary, NOT sufficient).
    const crossed = mintAssertion({
      executionId: b.binding.executionId,
      attemptId: b.binding.attemptId,
      companyId: a.company.id,
      credentialRefIntegrationId: a.projectionId,
      jti: randomUUID(),
    });
    const res = await resolve(app, crossed);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("EXECUTION_BINDING_MISMATCH");
  });

  it("missing authoritative field fails closed: an assertion with an empty companyId claim → 401 ASSERTION_INVALID", async () => {
    const { binding } = await setupResolvable("Resolve MissingField Co");
    const app = createApp();
    // An empty required binding claim is treated as absent by the verifier.
    const res = await resolve(
      app,
      mintAssertion({ ...binding, companyId: "", jti: randomUUID() }),
    );
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("ASSERTION_INVALID");
  });

  it("not live: no authorization record → 403 EXECUTION_NOT_LIVE", async () => {
    const company = await seedCompany("Resolve NotLive Co");
    const { projectionId } = await seedCustodiedProjection(company.id);
    const app = createApp();
    // Never authorized: no state-machine record for this execution/attempt.
    const binding: MintInput = {
      executionId: `exec-${randomUUID().slice(0, 8)}`,
      attemptId: `attempt-${randomUUID().slice(0, 8)}`,
      companyId: company.id,
      credentialRefIntegrationId: projectionId,
    };
    const res = await resolve(app, mintAssertion(binding));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("EXECUTION_NOT_LIVE");
  });

  it("not live: terminated authorization → 403 EXECUTION_NOT_LIVE", async () => {
    const { binding } = await setupResolvable("Resolve Terminated Co");
    await execAuth.terminate({ executionId: binding.executionId, attemptId: binding.attemptId, sequence: 2 });
    const app = createApp();
    const res = await resolve(app, mintAssertion(binding));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("EXECUTION_NOT_LIVE");
  });

  it("not live: lapsed heartbeat window (authorized_until in the past) → 403 EXECUTION_NOT_LIVE", async () => {
    const { binding } = await setupResolvable("Resolve Lapsed Co");
    await db
      .update(providerExecutionAuthorizations)
      .set({ authorizedUntil: new Date(Date.now() - 1_000) })
      .where(
        and(
          eq(providerExecutionAuthorizations.executionId, binding.executionId),
          eq(providerExecutionAuthorizations.attemptId, binding.attemptId),
        ),
      );
    const app = createApp();
    const res = await resolve(app, mintAssertion(binding));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("EXECUTION_NOT_LIVE");
  });

  it("connection revoked after authorization → 409 CONNECTION_NOT_CONNECTED (revocation-sensitive recheck)", async () => {
    const { binding, connectionId, company } = await setupResolvable("Resolve Revoked Co");
    const app = createApp();

    // Sanity: resolves while connected.
    expect((await resolve(app, mintAssertion(binding))).status).toBe(200);

    // Revoke: flips the projection off (status disconnected + secret cleared).
    const disabled = await svc.disableConnection({
      companyId: company.id,
      connectionId,
      actor: { userId: "local-board" },
    });
    expect(disabled.disabled).toBe(true);

    const res = await resolve(app, mintAssertion({ ...binding, jti: randomUUID() }));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CONNECTION_NOT_CONNECTED");
  });

  it("projection integrity: frozen authorization secretId diverges from the projection secret → 409 PROJECTION_INTEGRITY", async () => {
    const { binding } = await setupResolvable("Resolve Integrity Co");
    // Corrupt the FROZEN authorization's secretId so it no longer matches custody.
    await db
      .update(providerExecutionAuthorizations)
      .set({ secretId: randomUUID() })
      .where(
        and(
          eq(providerExecutionAuthorizations.executionId, binding.executionId),
          eq(providerExecutionAuthorizations.attemptId, binding.attemptId),
        ),
      );
    const app = createApp();
    const res = await resolve(app, mintAssertion(binding));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PROJECTION_INTEGRITY");
  });

  it("rate limit: per-execution cap exceeded → 429 RATE_LIMITED", async () => {
    const { binding } = await setupResolvable("Resolve RateLimit Co");
    const app = createApp({
      rateLimit: {
        perExecution: { limit: 1, windowMs: 60_000 },
        perCompany: { limit: 1000, windowMs: 60_000 },
      },
    });

    // First fresh-jti call passes the cap.
    expect((await resolve(app, mintAssertion({ ...binding, jti: randomUUID() }))).status).toBe(200);
    // Second fresh-jti call for the SAME execution exceeds the per-execution cap.
    const res = await resolve(app, mintAssertion({ ...binding, jti: randomUUID() }));
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("RATE_LIMITED");
  });

  it("secret-leak audit: the custodied token appears in NO audit row, NO log, NO error body; the direct credential equals the artifact", async () => {
    const { binding, company } = await setupResolvable("Resolve LeakAudit Co");
    const app = createApp();

    // Spy every logger level and capture all serialized args.
    const logged: string[] = [];
    for (const level of ["fatal", "error", "warn", "info", "debug", "trace"] as const) {
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        logged.push(JSON.stringify(args));
        return undefined as never;
      }) as never);
    }

    const okAssertion = mintAssertion(binding);
    const res = await resolve(app, okAssertion);
    expect(res.status).toBe(200);
    // The direct credential equals the exact custodied artifact (not shortened/fabricated).
    expect(res.body.token).toBe(ARTIFACT);

    // No log line carries the token.
    expect(logged.join("\n")).not.toContain(ARTIFACT);

    // The audit row exists, carries the non-secret metadata, and never the token.
    const auditRows = await db.select().from(activityLog).where(eq(activityLog.companyId, company.id));
    const resolved = auditRows.find((r) => r.action === "provider_connection.resolution");
    expect(resolved).toBeTruthy();
    expect(resolved?.details).toMatchObject({
      outcome: "resolved",
      provider: "anthropic",
      integrationId: binding.credentialRefIntegrationId,
      executionId: binding.executionId,
    });
    expect(JSON.stringify(auditRows)).not.toContain(ARTIFACT);

    // And the response body is the ONLY carrier — a denial body never carries it.
    const denied = await resolve(app, okAssertion); // same jti reused → replay → 409
    expect(denied.status).toBe(409);
    expect(JSON.stringify(denied.body)).not.toContain(ARTIFACT);
  });
});
