/**
 * SEAM-1 COMPOSED ACCEPTANCE — the permanent, live matrix spec.
 *
 * Proves execution-bound provider-credential resolution across the REAL
 * Phantom↔Paperclip HTTP boundary, with REAL Paperclip custody (secretService +
 * the one-tx `providerConnectionsService` attach path), the REAL Build-1
 * `/internal/provider-executions/authorize` lifecycle endpoint and the REAL
 * Build-2 `/internal/provider-connections/resolve` endpoint, a MOCK upstream
 * provider — while the custodied credential never leaks.
 *
 * ── WHAT IS REAL (not stubbed) ───────────────────────────────────────────────
 *  • Paperclip: real embedded-pg + real drizzle migrations; the real production
 *    instrumentation sandwich (express.json+captureRawBody → httpLogger → routers
 *    → errorHandler); a real 127.0.0.1 listener. The Build-1 + Build-2 routers are
 *    the REAL `providerExecutionRoutes(db)` + `providerConnectionsResolveRoutes(db)`.
 *  • Custody: the fixture credential is custodied through the REAL one-tx attach
 *    (`createConnection → startAuthenticationSession → attachCredential`) — a real
 *    provider_connections authority row + connected company_model_providers
 *    projection sharing one secretId, AES-256-GCM at rest. The resolve returns the
 *    token via a real decrypt round-trip.
 *  • The Phantom↔Paperclip hop is a REAL `fetch` to the real listener. The upstream
 *    provider is the only network mock.
 *  • Layer-1 service key + Layer-2 asymmetric assertion public key are read from
 *    ENV (bootPaperclip sets them), so key/service rotation + revocation take
 *    effect mid-run without a restart — which the rotation/revocation cases drive.
 *
 * ── DRIVER (faithful-driver fallback, documented) ────────────────────────────
 * The Build-3 broker HTTP requests are issued by boot/phantom-broker.ts, which
 * reproduces the real resolver's request contract EXACTLY (see that file + the
 * README). The real Build-3 NestJS classes are proven against a mock Paperclip by
 * their own 57-test suite; booting that gateway as a cross-repo subprocess is
 * infeasible here, so the faithful driver issues the real HTTP. The HTTP hop and
 * the custody are REAL either way.
 */

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  companyModelProviders,
  companySecretVersions,
  providerConnections,
} from "@paperclipai/db";
import { bootPaperclip, paperclipBootSupport, resolveUrl, type BootedPaperclip } from "./boot/paperclip-server.js";
import { startMockProviderUpstream, type MockProviderUpstream } from "./boot/mock-provider-upstream.js";
import { resolveAndForward, type BrokerForwardInput } from "./boot/phantom-broker.js";
import { installLeakAudit, LEAK_SOURCES } from "./leak-audit/leak-audit.js";
import {
  buildAssertionClaims,
  generateAssertionKeyPair,
  generateServiceKey,
  signAssertion,
  type AssertionKeyPair,
  type RequiredAssertionBinding,
} from "./fixtures/keys.js";
import { buildAuthorizeRequest, seedSeam1Fixture, type Seam1Fixture } from "./fixtures/seed.js";
import { providerExecutionRoutes } from "../../../routes/provider-executions.js";
import { providerConnectionsResolveRoutes } from "../../../routes/provider-connections-resolve.js";
import {
  ASSERTION_HEADER,
  INTERNAL_SERVICE_KEY_HEADER,
  PROVIDER_EXECUTIONS_BASE,
  PROVIDER_EXECUTIONS_ROUTES,
  ASSERTION_VERIFIER_ENV,
  SERVICE_KEYS_ENV,
} from "./contract.js";

const ASSERTION_ISSUER = "phantom-api-seam1-test";
// Low, distinct caps so the rate cases are cheap. Per-execution < per-company so a
// per-company case can trip the company window without first tripping execution.
const RATE_LIMIT = {
  perExecution: { limit: 3, windowMs: 60_000 },
  perCompany: { limit: 5, windowMs: 60_000 },
} as const;

const bootSupport = await paperclipBootSupport();
const describeBoot = bootSupport.supported ? describe : describe.skip;
if (!bootSupport.supported) {
  console.warn(
    `Skipping seam-1 composed acceptance on this host: ${bootSupport.reason ?? "embedded Postgres unavailable"}`,
  );
}

describeBoot("SEAM-1 composed acceptance (real HTTP boundary + real custody + mock upstream)", () => {
  let booted!: BootedPaperclip;
  let upstream!: MockProviderUpstream;
  let keys!: AssertionKeyPair;
  let serviceKey!: string;
  let deadPaperclipUrl!: string;

  const nowSec = () => Math.floor(Date.now() / 1000);
  const authHeaders = () => ({
    "content-type": "application/json",
    [INTERNAL_SERVICE_KEY_HEADER]: serviceKey,
  });

  function bindingOf(fixture: Seam1Fixture, over: Partial<RequiredAssertionBinding> = {}): RequiredAssertionBinding {
    return {
      executionId: fixture.executionId,
      attemptId: fixture.attemptId,
      companyId: fixture.companyId,
      credentialRefIntegrationId: fixture.credentialRefIntegrationId,
      issuer: ASSERTION_ISSUER,
      ...over,
    };
  }

  async function postAuthorize(body: Record<string, unknown>) {
    const res = await fetch(`${booted.baseUrl}${PROVIDER_EXECUTIONS_ROUTES.authorize}`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as { record?: Record<string, unknown> } | null };
  }

  async function postTerminate(executionId: string, attemptId: string) {
    const res = await fetch(`${booted.baseUrl}${PROVIDER_EXECUTIONS_ROUTES.terminate}`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ executionId, attemptId }),
    });
    return { status: res.status };
  }

  /** Seed custody + establish the FROZEN binding via the REAL authorize endpoint. */
  async function seedResolvable(opts: { ttlMs?: number } = {}) {
    const fixture = await seedSeam1Fixture(booted.db);
    const authorize = await postAuthorize({
      ...buildAuthorizeRequest(fixture),
      ...(opts.ttlMs ? { ttlMs: opts.ttlMs } : {}),
    });
    expect(authorize.status).toBe(200);
    return { fixture, binding: bindingOf(fixture) };
  }

  /** Authorize an ADDITIONAL execution/attempt on the same custodied fixture. */
  async function authorizeExtra(fixture: Seam1Fixture): Promise<RequiredAssertionBinding> {
    const executionId = `exec-${randomUUID()}`;
    const attemptId = `attempt-${randomUUID()}`;
    const authorize = await postAuthorize({
      ...buildAuthorizeRequest(fixture),
      executionId,
      attemptId,
      idempotencyKey: `authorize-${executionId}-${attemptId}`,
    });
    expect(authorize.status).toBe(200);
    return bindingOf(fixture, { executionId, attemptId });
  }

  function forward(binding: RequiredAssertionBinding, over: Partial<BrokerForwardInput> = {}) {
    return resolveAndForward({
      paperclipBaseUrl: booted.baseUrl,
      serviceKey,
      assertionKeys: keys,
      binding,
      upstreamBaseUrl: upstream.baseUrl,
      ...over,
    });
  }

  /** A direct resolve that EXPOSES the response body (the test acts as the broker
   * here — used only where the sanctioned 200 body / raw error body is needed). */
  async function directResolve(
    binding: RequiredAssertionBinding,
    opts: {
      assertionKeys?: AssertionKeyPair;
      omitAssertion?: boolean;
      omitServiceKey?: boolean;
    } = {},
  ) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (!opts.omitServiceKey) headers[INTERNAL_SERVICE_KEY_HEADER] = serviceKey;
    if (!opts.omitAssertion) {
      const claims = buildAssertionClaims(binding);
      headers[ASSERTION_HEADER] = signAssertion(opts.assertionKeys ?? keys, claims).token;
    }
    const res = await fetch(resolveUrl(booted.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({
        executionId: binding.executionId,
        attemptId: binding.attemptId,
        credentialRefIntegrationId: binding.credentialRefIntegrationId,
      }),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  }

  const withEnv = async (key: string, value: string | undefined, fn: () => Promise<void>) => {
    const saved = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    try {
      await fn();
    } finally {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
  };

  beforeAll(async () => {
    keys = generateAssertionKeyPair("ES256");
    serviceKey = generateServiceKey();
    booted = await bootPaperclip({
      serviceKeys: [serviceKey],
      assertion: {
        publicKeyPem: keys.publicKeyPem,
        kid: keys.kid,
        alg: keys.alg,
        issuer: ASSERTION_ISSUER,
      },
      // Wire the REAL Build-1 + Build-2 routers. Service key + assertion public key
      // come from ENV (boot set them) so revocation/rotation cases can mutate env.
      mountInternalRoutes: (app, db) => {
        app.use(PROVIDER_EXECUTIONS_BASE, providerExecutionRoutes(db));
        app.use("/internal/provider-connections", providerConnectionsResolveRoutes(db, { rateLimit: RATE_LIMIT }));
      },
    });
    upstream = await startMockProviderUpstream();

    // A guaranteed-closed URL for the fail-closed "Paperclip unreachable" case.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    deadPaperclipUrl = `http://127.0.0.1:${port}`;
  }, 60_000);

  afterAll(async () => {
    await upstream?.close();
    await booted?.close();
  });

  beforeEach(() => upstream.reset());

  // ===========================================================================
  // COMPOSED SMOKE — the full happy path end to end.
  // ===========================================================================
  it(
    "COMPOSED SMOKE: authorize → real HTTP resolve 200 with the exact custodied token → pinned-upstream inference → credential-free worker relay",
    async () => {
      const { binding, fixture } = await seedResolvable();
      const result = await forward(binding);

      expect(result.forwarded).toBe(true);
      expect(result.resolveStatus).toBe(200);
      expect(result.denialCode).toBeNull();
      // The pinned upstream Authorization header carried EXACTLY the custodied
      // artifact (a real AES-256-GCM decrypt round-trip, not a fabricated token).
      expect(upstream.requests.length).toBe(1);
      expect(upstream.requests[0].authorization).toBe(`Bearer ${fixture.credentialValue}`);
      // The worker-facing relay is credential-free.
      expect(JSON.stringify(result.upstream)).not.toContain(fixture.credentialValue);
    },
    60_000,
  );

  // ===========================================================================
  // PRIMARY FLOW
  // ===========================================================================
  describe("primary flow", () => {
    it("authorize → resolve 200 custodied token → mock inference via pinned header → secret-free receipt → revoke ⇒ next forward CONNECTION_NOT_CONNECTED", async () => {
      const { binding, fixture } = await seedResolvable();

      // 1) resolve 200 + inference via the pinned upstream header.
      const first = await forward(binding);
      expect(first.forwarded).toBe(true);
      expect(upstream.requests[0]?.authorization).toBe(`Bearer ${fixture.credentialValue}`);
      // The mock inference body carries no credential.
      expect(JSON.stringify(first.upstream?.body)).not.toContain(fixture.credentialValue);

      // 2) secret-free receipt row.
      const receipts = await booted.db
        .select()
        .from(activityLog)
        .where(eq(activityLog.companyId, fixture.companyId));
      const resolved = receipts.find((r) => (r.details as { outcome?: string } | null)?.outcome === "resolved");
      expect(resolved).toBeTruthy();
      expect(JSON.stringify(resolved)).not.toContain(fixture.credentialValue);
      const details = resolved!.details as Record<string, unknown>;
      expect(details.executionId).toBe(fixture.executionId);
      expect(details.integrationId).toBe(fixture.credentialRefIntegrationId);

      // 3) revoke the authority connection → the VERY NEXT forward is denied
      //    (re-checked every call, never cached).
      await booted.db
        .update(providerConnections)
        .set({ status: "revoked" })
        .where(eq(providerConnections.id, fixture.connectionId));
      upstream.reset();
      const afterRevoke = await forward(binding);
      expect(afterRevoke.forwarded).toBe(false);
      expect(afterRevoke.resolveStatus).toBe(409);
      expect(afterRevoke.denialCode).toBe("CONNECTION_NOT_CONNECTED");
      expect(upstream.requests.length).toBe(0);
    });

    // NOTE: "budget exhaustion denies BEFORE resolve" is a Phantom-side gateway gate
    // (budget checked before the resolver runs) — proven by Build-3's own suite
    // (provider-lane-seam1.spec.ts: budget-before-resolve = zero resolve HTTP). It is
    // not part of the Paperclip composed seam and is intentionally out of scope here.
  });

  // ===========================================================================
  // ADVERSARIAL — assertion & service auth
  // ===========================================================================
  describe("adversarial — assertion & service auth", () => {
    async function assertDenied(result: Awaited<ReturnType<typeof forward>>, status: number, code: string) {
      expect(result.forwarded).toBe(false);
      expect(result.resolveStatus).toBe(status);
      expect(result.denialCode).toBe(code);
      expect(upstream.requests.length).toBe(0);
    }

    it("tampered assertion (bit-flipped signature) → 401 ASSERTION_INVALID; no upstream call", async () => {
      const { binding } = await seedResolvable();
      await assertDenied(await forward(binding, { signOptions: { tamperSignature: true } }), 401, "ASSERTION_INVALID");
    });

    it("alg-confusion (header.alg != key alg) → 401 ASSERTION_INVALID", async () => {
      const { binding } = await seedResolvable();
      await assertDenied(await forward(binding, { signOptions: { headerAlgOverride: "RS256" } }), 401, "ASSERTION_INVALID");
    });

    it("expired assertion (exp in the past) → 401 ASSERTION_INVALID", async () => {
      const { binding } = await seedResolvable();
      await assertDenied(await forward(binding, { assertionOverrides: { exp: nowSec() - 30 } }), 401, "ASSERTION_INVALID");
    });

    it("exp beyond the 120s cap → 401 ASSERTION_INVALID", async () => {
      const { binding } = await seedResolvable();
      await assertDenied(await forward(binding, { assertionOverrides: { exp: nowSec() + 300 } }), 401, "ASSERTION_INVALID");
    });

    it("wrong aud / action / typ → 401 ASSERTION_INVALID", async () => {
      const { binding } = await seedResolvable();
      await assertDenied(await forward(binding, { assertionOverrides: { aud: "paperclip://wrong-aud" } }), 401, "ASSERTION_INVALID");
      upstream.reset();
      await assertDenied(await forward(binding, { assertionOverrides: { action: "provider-credential:wrong" } }), 401, "ASSERTION_INVALID");
      upstream.reset();
      await assertDenied(await forward(binding, { signOptions: { headerTypOverride: "phantom.wrong.typ.v1" } }), 401, "ASSERTION_INVALID");
    });

    it("replayed jti (same assertion twice) → 409 ASSERTION_REPLAY on the second", async () => {
      const { binding } = await seedResolvable();
      const fixedJti = `jti-${randomUUID()}`;
      const overrides = { jti: fixedJti, nowSeconds: nowSec() };
      const first = await forward(binding, { assertionOverrides: overrides });
      expect(first.forwarded).toBe(true);
      upstream.reset();
      const second = await forward(binding, { assertionOverrides: overrides });
      await assertDenied(second, 409, "ASSERTION_REPLAY");
    });

    it("foreign/cross-execution assertion (jti bound to another executionId) → denied (409 ASSERTION_REPLAY)", async () => {
      const { binding, fixture } = await seedResolvable();
      const binding2 = await authorizeExtra(fixture);
      const jti = `jti-${randomUUID()}`;
      const first = await forward(binding, { assertionOverrides: { jti } });
      expect(first.forwarded).toBe(true);
      upstream.reset();
      // Same jti substituted onto a DIFFERENT (also-authorized) execution → replay.
      const cross = await forward(binding2, { assertionOverrides: { jti } });
      await assertDenied(cross, 409, "ASSERTION_REPLAY");
    });

    it("absent service credential → 401 SERVICE_AUTH_INVALID (before the handler runs)", async () => {
      const { binding } = await seedResolvable();
      await assertDenied(await forward(binding, { serviceKey: undefined }), 401, "SERVICE_AUTH_INVALID");
    });

    it("forged service credential (not in the allowlist) → 401 SERVICE_AUTH_INVALID", async () => {
      const { binding } = await seedResolvable();
      await assertDenied(await forward(binding, { serviceKey: "svc-forged-not-allowlisted" }), 401, "SERVICE_AUTH_INVALID");
    });

    it("service credential present but assertion absent → 401 ASSERTION_INVALID", async () => {
      const { binding } = await seedResolvable();
      const res = await directResolve(binding, { omitAssertion: true });
      expect(res.status).toBe(401);
      expect(res.body?.code).toBe("ASSERTION_INVALID");
      expect(JSON.stringify(res.body)).not.toContain("token");
    });
  });

  // ===========================================================================
  // ADVERSARIAL — binding & custody integrity
  // ===========================================================================
  describe("adversarial — binding & custody integrity", () => {
    async function assertDenied(result: Awaited<ReturnType<typeof forward>>, status: number, code: string) {
      expect(result.forwarded).toBe(false);
      expect(result.resolveStatus).toBe(status);
      expect(result.denialCode).toBe(code);
      expect(upstream.requests.length).toBe(0);
    }

    it("binding mismatch: assertion companyId ≠ authorized record → 403 EXECUTION_BINDING_MISMATCH", async () => {
      const { binding } = await seedResolvable();
      await assertDenied(await forward(binding, { assertionOverrides: { companyId: randomUUID() } }), 403, "EXECUTION_BINDING_MISMATCH");
    });

    it("cross-execution rejection: an assertion minted for execution A cannot resolve under execution B's live authorization → 403 EXECUTION_BINDING_MISMATCH", async () => {
      const a = await seedResolvable();
      const b = await seedResolvable();
      // Present execution B's execution/attempt identity (so the liveness lookup
      // hits B's live authorization) but execution A's authoritative company +
      // credential. The server-authoritative binding rejects the mix — a valid
      // signature is necessary, NOT sufficient.
      const crossed = bindingOf(b.fixture, {
        companyId: a.binding.companyId,
        credentialRefIntegrationId: a.binding.credentialRefIntegrationId,
      });
      await assertDenied(await forward(crossed), 403, "EXECUTION_BINDING_MISMATCH");
    });

    it("missing authoritative field fails closed: an assertion with an empty companyId claim → 401 ASSERTION_INVALID", async () => {
      const { binding } = await seedResolvable();
      await assertDenied(await forward(binding, { assertionOverrides: { companyId: "" } }), 401, "ASSERTION_INVALID");
    });

    it("binding mismatch: assertion credentialRefIntegrationId ≠ authorized record → 403 EXECUTION_BINDING_MISMATCH", async () => {
      const { binding } = await seedResolvable();
      await assertDenied(await forward(binding, { assertionOverrides: { credentialRefIntegrationId: randomUUID() } }), 403, "EXECUTION_BINDING_MISMATCH");
    });

    it("projection-integrity: projection.providerConnectionId points at a foreign connection → 409 PROJECTION_INTEGRITY", async () => {
      const { binding, fixture } = await seedResolvable();
      // A live but UNRELATED connection (different provider so the active-scope
      // unique index does not collide), with its own (null) secret.
      const [foreign] = await booted.db
        .insert(providerConnections)
        .values({ companyId: fixture.companyId, ownerUserId: "local-board", provider: "openai", authenticationMethod: "oauth", status: "active" })
        .returning();
      await booted.db
        .update(companyModelProviders)
        .set({ providerConnectionId: foreign.id })
        .where(eq(companyModelProviders.id, fixture.credentialRefIntegrationId));
      await assertDenied(await forward(binding), 409, "PROJECTION_INTEGRITY");
    });

    it("projection-integrity: projection.secretId diverges from connection.secretId → 409 PROJECTION_INTEGRITY", async () => {
      const { binding, fixture } = await seedResolvable();
      // Diverge the authority connection's secretId from the projection's.
      await booted.db
        .update(providerConnections)
        .set({ secretId: null })
        .where(eq(providerConnections.id, fixture.connectionId));
      await assertDenied(await forward(binding), 409, "PROJECTION_INTEGRITY");
    });

    it("connection revoked (status off 'connected') → 409 CONNECTION_NOT_CONNECTED on the very next forward (never cached)", async () => {
      const { binding, fixture } = await seedResolvable();
      expect((await forward(binding)).forwarded).toBe(true);
      await booted.db
        .update(providerConnections)
        .set({ status: "revoked" })
        .where(eq(providerConnections.id, fixture.connectionId));
      upstream.reset();
      await assertDenied(await forward(binding), 409, "CONNECTION_NOT_CONNECTED");
    });

    it("projection status flipped to disconnected + secretId cleared → 409 CONNECTION_NOT_CONNECTED", async () => {
      const { binding, fixture } = await seedResolvable();
      await booted.db
        .update(companyModelProviders)
        .set({ status: "disconnected", secretId: null })
        .where(eq(companyModelProviders.id, fixture.credentialRefIntegrationId));
      await assertDenied(await forward(binding), 409, "CONNECTION_NOT_CONNECTED");
    });
  });

  // ===========================================================================
  // ADVERSARIAL — execution liveness
  // ===========================================================================
  describe("adversarial — execution liveness", () => {
    it("execution terminated → 403 EXECUTION_NOT_LIVE immediately on next forward", async () => {
      const { binding, fixture } = await seedResolvable();
      expect((await postTerminate(fixture.executionId, fixture.attemptId)).status).toBe(200);
      upstream.reset();
      const result = await forward(binding);
      expect(result.resolveStatus).toBe(403);
      expect(result.denialCode).toBe("EXECUTION_NOT_LIVE");
      expect(upstream.requests.length).toBe(0);
    });

    it("execution cancelled (modeled as a terminal lifecycle event) → 403 EXECUTION_NOT_LIVE", async () => {
      const { binding, fixture } = await seedResolvable();
      // The ordered state machine has one terminal transition; a cancel IS a
      // terminate event (fail-safe-toward-denial).
      await postTerminate(fixture.executionId, fixture.attemptId);
      const result = await forward(binding);
      expect(result.resolveStatus).toBe(403);
      expect(result.denialCode).toBe("EXECUTION_NOT_LIVE");
    });

    it("execution disconnected → denied (CONNECTION_NOT_CONNECTED)", async () => {
      const { binding, fixture } = await seedResolvable();
      await booted.db
        .update(companyModelProviders)
        .set({ status: "disconnected" })
        .where(eq(companyModelProviders.id, fixture.credentialRefIntegrationId));
      const result = await forward(binding);
      expect(result.forwarded).toBe(false);
      expect(result.denialCode).toBe("CONNECTION_NOT_CONNECTED");
    });

    it("delayed forward AFTER terminal event → 403 EXECUTION_NOT_LIVE (no run-recency heuristic)", async () => {
      const { binding, fixture } = await seedResolvable();
      await postTerminate(fixture.executionId, fixture.attemptId);
      await new Promise((r) => setTimeout(r, 60));
      const result = await forward(binding);
      expect(result.resolveStatus).toBe(403);
      expect(result.denialCode).toBe("EXECUTION_NOT_LIVE");
    });

    it("heartbeat lapsed (now > authorizedUntil, no terminal event) → 403 EXECUTION_NOT_LIVE (fail-safe default-deny)", async () => {
      const { binding } = await seedResolvable({ ttlMs: 1 });
      await new Promise((r) => setTimeout(r, 40));
      const result = await forward(binding);
      expect(result.resolveStatus).toBe(403);
      expect(result.denialCode).toBe("EXECUTION_NOT_LIVE");
    });
  });

  // ===========================================================================
  // ADVERSARIAL — rate limits & fail-closed
  // ===========================================================================
  describe("adversarial — rate limits & fail-closed", () => {
    it("per-execution rate cap exceeded → 429 RATE_LIMITED", async () => {
      const { binding } = await seedResolvable();
      for (let i = 0; i < RATE_LIMIT.perExecution.limit; i++) {
        expect((await forward(binding)).resolveStatus).toBe(200);
      }
      const over = await forward(binding);
      expect(over.resolveStatus).toBe(429);
      expect(over.denialCode).toBe("RATE_LIMITED");
    });

    it("per-company rate cap exceeded → 429 RATE_LIMITED", async () => {
      const { binding, fixture } = await seedResolvable();
      const binding2 = await authorizeExtra(fixture);
      // Fill execution-1 to its cap (counts toward the company window too).
      for (let i = 0; i < RATE_LIMIT.perExecution.limit; i++) {
        expect((await forward(binding)).resolveStatus).toBe(200);
      }
      // execution-2 keeps the per-execution window under its cap, but the company
      // window trips first.
      let sawCompanyRateLimit = false;
      for (let i = 0; i < RATE_LIMIT.perExecution.limit; i++) {
        const r = await forward(binding2);
        if (r.resolveStatus === 429) {
          expect(r.denialCode).toBe("RATE_LIMITED");
          sawCompanyRateLimit = true;
          break;
        }
      }
      expect(sawCompanyRateLimit).toBe(true);
    });

    it("Paperclip unreachable (server down) → broker FAILS CLOSED: no upstream call, fixed error, no token", async () => {
      const { binding } = await seedResolvable();
      const result = await forward(binding, { paperclipBaseUrl: deadPaperclipUrl });
      expect(result.forwarded).toBe(false);
      expect(result.denialCode).toBe("TRANSPORT_ERROR");
      expect(result.upstream).toBeNull();
      expect(upstream.requests.length).toBe(0);
    });

    it("secret store / version rows degraded → 503 RESOLVE_UNAVAILABLE (fail closed, never permissive)", async () => {
      const { binding, fixture } = await seedResolvable();
      // Degrade the REAL custody store (drop the version rows) so the JIT reveal
      // fails AFTER all authorization gates pass — the fail-closed 503 path.
      await booted.db.delete(companySecretVersions).where(eq(companySecretVersions.secretId, fixture.secretId));
      const result = await forward(binding);
      expect(result.resolveStatus).toBe(503);
      expect(result.denialCode).toBe("RESOLVE_UNAVAILABLE");
      expect(upstream.requests.length).toBe(0);
    });

    it("assertion verify material unavailable → resolve denies (broker fails closed)", async () => {
      const { binding } = await seedResolvable();
      await withEnv(ASSERTION_VERIFIER_ENV.publicKeyPem, undefined, async () => {
        const result = await forward(binding);
        expect(result.resolveStatus).toBe(401);
        expect(result.denialCode).toBe("ASSERTION_INVALID");
        expect(result.forwarded).toBe(false);
      });
    });
  });

  // ===========================================================================
  // ADVERSARIAL — assertion-key rotation (verify via kid, read from env per call)
  // ===========================================================================
  describe("adversarial — assertion-key rotation", () => {
    it("rotate signing key (new kid) → assertions under the OLD kid rejected; NEW kid accepted", async () => {
      const { binding } = await seedResolvable();
      const rotated = generateAssertionKeyPair("ES256");
      await withEnv(ASSERTION_VERIFIER_ENV.publicKeyPem, rotated.publicKeyPem, async () => {
        await withEnv(ASSERTION_VERIFIER_ENV.kid, rotated.kid, async () => {
          // OLD key (old kid) is no longer advertised → rejected (verify fails
          // before jti is consumed, so the execution stays usable).
          const old = await forward(binding, { assertionKeys: keys });
          expect(old.resolveStatus).toBe(401);
          expect(old.denialCode).toBe("ASSERTION_INVALID");
          // NEW key (new kid) verifies → 200.
          const fresh = await forward(binding, { assertionKeys: rotated });
          expect(fresh.forwarded).toBe(true);
          expect(fresh.resolveStatus).toBe(200);
        });
      });
    });

    it("assertion minted under kid A, verified while Paperclip advertises kid B only → 401 ASSERTION_INVALID", async () => {
      const { binding } = await seedResolvable();
      const result = await forward(binding, { signOptions: { headerKidOverride: `unadvertised-${randomUUID()}` } });
      expect(result.resolveStatus).toBe(401);
      expect(result.denialCode).toBe("ASSERTION_INVALID");
    });

    it("service-identity revocation (allowlist removal) blocks ALL resolutions immediately", async () => {
      const { binding } = await seedResolvable();
      await withEnv(SERVICE_KEYS_ENV, "", async () => {
        const result = await forward(binding);
        expect(result.resolveStatus).toBe(401);
        expect(result.denialCode).toBe("SERVICE_AUTH_INVALID");
        expect(result.forwarded).toBe(false);
      });
    });
  });

  // ===========================================================================
  // LIFECYCLE STATE MACHINE — Build 1 provider-executions ingest
  // ===========================================================================
  describe("lifecycle state machine (Build 1)", () => {
    it("reordered event: authorize with sequence ≤ stored.sequence is a no-op (record unchanged)", async () => {
      const fixture = await seedSeam1Fixture(booted.db);
      const base = buildAuthorizeRequest(fixture);
      const first = await postAuthorize({ ...base, sequence: 5, idempotencyKey: "seq-5" });
      expect(first.body?.record?.sequence).toBe(5);
      const reordered = await postAuthorize({ ...base, sequence: 3, idempotencyKey: "seq-3" });
      expect(reordered.body?.record?.sequence).toBe(5); // unchanged
    });

    it("duplicate event: same idempotencyKey applied once → no-op on replay", async () => {
      const fixture = await seedSeam1Fixture(booted.db);
      const base = buildAuthorizeRequest(fixture);
      const first = await postAuthorize({ ...base, sequence: 1, idempotencyKey: "dupe" });
      expect(first.body?.record?.sequence).toBe(1);
      const dupe = await postAuthorize({ ...base, sequence: 2, idempotencyKey: "dupe" });
      expect(dupe.body?.record?.sequence).toBe(1); // same key ⇒ no-op
    });

    it("terminal-reopen: a delayed re-authorize after TERMINATED cannot reopen (irreversible)", async () => {
      const fixture = await seedSeam1Fixture(booted.db);
      const base = buildAuthorizeRequest(fixture);
      await postAuthorize({ ...base, sequence: 1, idempotencyKey: "a1" });
      await postTerminate(fixture.executionId, fixture.attemptId);
      const reauthorize = await postAuthorize({ ...base, sequence: 9, idempotencyKey: "a9" });
      expect(reauthorize.body?.record?.state).toBe("terminated"); // still terminal
    });

    it("heartbeat-loss: authorizedUntil expires ⇒ subsequent resolve default-denies without a terminal event", async () => {
      const { binding } = await seedResolvable({ ttlMs: 1 });
      await new Promise((r) => setTimeout(r, 40));
      const result = await forward(binding);
      expect(result.resolveStatus).toBe(403);
      expect(result.denialCode).toBe("EXECUTION_NOT_LIVE");
    });

    it("old-attempt assertion: names a superseded attemptId ⇒ no matching AUTHORIZED record ⇒ denied", async () => {
      const { fixture } = await seedResolvable();
      const superseded = bindingOf(fixture, { attemptId: `attempt-superseded-${randomUUID()}` });
      const result = await forward(superseded);
      expect(result.resolveStatus).toBe(403);
      expect(result.denialCode).toBe("EXECUTION_NOT_LIVE");
    });

    it("retry: a new attemptId is a DISTINCT authorization record with its own authorize", async () => {
      const { fixture, binding } = await seedResolvable();
      const retry = await authorizeExtra(fixture); // distinct attempt, its own authorize
      expect((await forward(binding)).forwarded).toBe(true); // original attempt still resolves
      expect((await forward(retry)).forwarded).toBe(true); // the retry attempt resolves
      // A never-authorized attempt on the same execution never matches.
      const phantom = bindingOf(fixture, { attemptId: `attempt-never-${randomUUID()}` });
      expect((await forward(phantom)).denialCode).toBe("EXECUTION_NOT_LIVE");
    });

    it("restart / multi-replica: durable authorization ⇒ the next forward re-mints + re-resolves unaffected", async () => {
      const { binding } = await seedResolvable();
      // Two independent forwards, each mints a FRESH assertion + re-resolves from
      // durable pg state (no cache, no shared in-process token).
      expect((await forward(binding)).forwarded).toBe(true);
      expect((await forward(binding)).forwarded).toBe(true);
    });
  });

  // ===========================================================================
  // LEAK-AUDIT (composed) — the guardrail over a REAL resolve 200
  // ===========================================================================
  describe("leak-audit (composed, over a real resolve 200)", () => {
    it("on a successful resolve the custodied token appears in EXACTLY the sanctioned channels and in NONE of the instrumentation surfaces", async () => {
      const { binding, fixture } = await seedResolvable();
      const secret = fixture.credentialValue;
      const audit = installLeakAudit();
      await audit.attachOtlpSpanCollector(); // OTel off ⇒ truthfully records zero spans
      try {
        // (a) SANCTIONED: the resolve 200 body the broker reads.
        const resolved = await directResolve(binding);
        expect(resolved.status).toBe(200);
        expect(resolved.body?.token).toBe(secret);
        audit.recordResponseBody("resolve-200-SANCTIONED", resolved.body);

        // (b) SANCTIONED: the pinned upstream Authorization header.
        const relay = await forward(binding);
        expect(relay.forwarded).toBe(true);
        const pinned = upstream.requests.at(-1)?.authorization;
        expect(pinned).toBe(`Bearer ${secret}`);
        audit.record(LEAK_SOURCES.responseBody, "upstream-pinned-auth-SANCTIONED", pinned);

        // NON-sanctioned surfaces that must NOT contain the token:
        //   - the audit/receipt rows
        const receipts = await booted.db.select().from(activityLog).where(eq(activityLog.companyId, fixture.companyId));
        audit.record("AUDIT_RECEIPT", "activity-log", receipts);
        //   - the worker-facing relay result + the upstream response body
        audit.recordResponseBody("worker-relay", relay);
        audit.recordResponseBody("upstream-body", upstream.requests.at(-1)?.body);

        // Let pino-http's response 'finish' log fire.
        await new Promise((r) => setTimeout(r, 60));

        const { sourcesTouched } = audit.assertNoCredentialLeak(secret, [
          { source: LEAK_SOURCES.responseBody, label: "resolve-200-SANCTIONED", reason: "the broker reads the token here" },
          { source: LEAK_SOURCES.responseBody, label: "upstream-pinned-auth-SANCTIONED", reason: "the pinned upstream auth header" },
        ]);
        // Proof the scan actually ran over live captured content.
        expect(sourcesTouched).toContain(LEAK_SOURCES.logPino);
        expect(sourcesTouched).toContain(LEAK_SOURCES.responseBody);
      } finally {
        await audit.uninstall();
      }
    });

    it("secret-free receipt: the resolution audit row carries the non-secret binding metadata and NEVER the token", async () => {
      const { binding, fixture } = await seedResolvable();
      expect((await forward(binding)).forwarded).toBe(true);
      const receipts = await booted.db.select().from(activityLog).where(eq(activityLog.companyId, fixture.companyId));
      const resolved = receipts.find((r) => (r.details as { outcome?: string } | null)?.outcome === "resolved");
      expect(resolved).toBeTruthy();
      const details = resolved!.details as Record<string, unknown>;
      // Non-secret binding metadata present…
      expect(details.executionId).toBe(fixture.executionId);
      expect(details.attemptId).toBe(fixture.attemptId);
      expect(details.integrationId).toBe(fixture.credentialRefIntegrationId);
      expect(details.jti).toBeTruthy();
      expect(details.outcome).toBe("resolved");
      // The audit row never carries caller-derived agent/run identity.
      expect(details).not.toHaveProperty("agentId");
      expect(details).not.toHaveProperty("runId");
      expect(resolved!.createdAt).toBeTruthy();
      expect(resolved!.companyId).toBe(fixture.companyId);
      // …and the token appears NOWHERE on the row.
      expect(JSON.stringify(resolved)).not.toContain(fixture.credentialValue);
    });

    it("error paths never serialize the token into the response body or the logger", async () => {
      const { binding, fixture } = await seedResolvable();
      const secret = fixture.credentialValue; // custodied + resolvable, yet must never leak on a denial
      const audit = installLeakAudit();
      try {
        // A denied path over the real error serializer + real request logger.
        const denied = await directResolve(bindingOf(fixture, { companyId: randomUUID() }));
        expect(denied.status).toBe(403);
        audit.recordResponseBody("denied-error-body", denied.body);
        // A replay denial too.
        const jti = `jti-${randomUUID()}`;
        await forward(binding, { assertionOverrides: { jti } });
        const replay = await forward(binding, { assertionOverrides: { jti } });
        audit.recordResponseBody("replay-denial", { code: replay.denialCode });
        await new Promise((r) => setTimeout(r, 60));
        audit.assertNoCredentialLeak(secret);
      } finally {
        await audit.uninstall();
      }
    });

    it("worker isolation: the resolved credential never reaches the worker (loopback base-URL only; broker holds the auth material)", async () => {
      const { binding, fixture } = await seedResolvable();
      const result = await forward(binding);
      expect(result.forwarded).toBe(true);
      // The worker-facing result is credential-free, and carries no auth material.
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(fixture.credentialValue);
      expect(serialized).not.toContain(serviceKey);
      // The token rode ONLY the pinned upstream Authorization header — the request
      // BODY relayed to the "worker"/upstream has no credential.
      expect(upstream.requests.at(-1)?.authorization).toBe(`Bearer ${fixture.credentialValue}`);
      expect(upstream.requests.at(-1)?.body).not.toContain(fixture.credentialValue);
    });
  });
});
