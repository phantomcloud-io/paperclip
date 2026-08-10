/**
 * SEAM-1 COMPOSED ACCEPTANCE — the permanent, importable matrix spec.
 *
 * Seam 1 proves execution-bound provider-credential resolution across the REAL
 * Phantom↔Paperclip HTTP boundary, with REAL Paperclip custody (secretService)
 * and a MOCK upstream provider — while the credential never leaks.
 *
 * ── WHAT RUNS TODAY (this worktree's base = `main`) ──────────────────────────
 * One SCAFFOLD SMOKE test runs end to end against everything that already
 * exists: a REAL embedded-pg-backed Paperclip listener, REAL secretService
 * custody of the fixture credential, a REAL connected `company_model_providers`
 * projection, a REAL mock upstream, a REAL asymmetric assertion mint, a REAL
 * HTTP call from the broker stand-in to Paperclip, and the LIVE leak-audit over
 * the real instrumentation. Because Build 2's resolve route is not mounted on
 * `main`, the broker FAILS CLOSED (501, no upstream call, no token) — which is
 * itself a correctness property the smoke asserts.
 *
 * ── WHAT IS PENDING (it.todo) ────────────────────────────────────────────────
 * Every adversarial/lifecycle case that needs the frozen Build 2 resolve route,
 * the Build 1 provider-executions state machine on this base, and/or the real
 * Build 3 Phantom broker is a pending `it.todo`. When those land, wire
 * `bootPaperclip({ mountInternalRoutes })`, drive `resolveAndForward`, and each
 * todo becomes a live assertion against the (already-transcribed) contract in
 * `contract.ts`. NO Build-2/Build-3 logic is implemented here — only structure.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootPaperclip, paperclipBootSupport, type BootedPaperclip } from "./boot/paperclip-server.js";
import { startMockProviderUpstream, type MockProviderUpstream } from "./boot/mock-provider-upstream.js";
import { resolveAndForward } from "./boot/phantom-broker.js";
import { installLeakAudit, LEAK_SOURCES } from "./leak-audit/leak-audit.js";
import {
  generateAssertionKeyPair,
  generateServiceKey,
  type AssertionKeyPair,
  type RequiredAssertionBinding,
} from "./fixtures/keys.js";
import { seedSeam1Fixture } from "./fixtures/seed.js";

const ASSERTION_ISSUER = "phantom-api-seam1-test";

const bootSupport = await paperclipBootSupport();
const describeBoot = bootSupport.supported ? describe : describe.skip;
if (!bootSupport.supported) {
  console.warn(`Skipping seam-1 composed acceptance on this host: ${bootSupport.reason ?? "embedded Postgres unavailable"}`);
}

describeBoot("SEAM-1 composed acceptance (real HTTP boundary + real custody + mock upstream)", () => {
  let booted!: BootedPaperclip;
  let upstream!: MockProviderUpstream;
  let keys!: AssertionKeyPair;
  let serviceKey!: string;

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
      // mountInternalRoutes intentionally omitted → 501 placeholder (Build 2 pending).
    });
    upstream = await startMockProviderUpstream();
  }, 60_000);

  afterAll(async () => {
    await upstream?.close();
    await booted?.close();
  });

  // -------------------------------------------------------------------------
  // The one runnable, end-to-end scaffold proof.
  // -------------------------------------------------------------------------
  it(
    "SCAFFOLD SMOKE: real embedded-pg boot + real secretService custody + real connected projection + real HTTP broker→Paperclip + fail-closed + live leak-audit",
    async () => {
      const audit = installLeakAudit();
      try {
        // REAL custody (AES-256-GCM) + REAL connected projection; seed self-checks reveal.
        const fixture = await seedSeam1Fixture(booted.db);
        expect(fixture.secretId).toBeTruthy();
        expect(fixture.credentialRefIntegrationId).toBeTruthy();

        upstream.reset();
        const binding: RequiredAssertionBinding = {
          executionId: fixture.executionId,
          attemptId: fixture.attemptId,
          companyId: fixture.companyId,
          agentId: fixture.agentId,
          runId: fixture.runId,
          credentialRefIntegrationId: fixture.credentialRefIntegrationId,
          issuer: ASSERTION_ISSUER,
        };

        // REAL HTTP call broker→Paperclip. Build 2 unmounted ⇒ 501 ⇒ fail closed.
        const result = await resolveAndForward({
          paperclipBaseUrl: booted.baseUrl,
          serviceKey,
          assertionKeys: keys,
          binding,
          upstreamBaseUrl: upstream.baseUrl,
        });

        expect(result.forwarded).toBe(false);
        expect(result.resolveStatus).toBe(501);
        expect(result.denialCode).toBe("NOT_IMPLEMENTED_ON_THIS_BASE");
        // Fail-closed: no upstream inference call, no token pinned anywhere.
        expect(upstream.requests.length).toBe(0);
        expect(result.jti).toMatch(/^jti-/);

        // Let pino-http's response 'finish' log fire, then audit the real surfaces.
        await new Promise((resolve) => setTimeout(resolve, 50));
        audit.recordResponseBody("broker-result", result);
        const { sourcesTouched } = audit.assertNoCredentialLeak(fixture.credentialValue);
        // The scan actually ran over captured content (not silently empty)…
        expect(sourcesTouched).toContain(LEAK_SOURCES.responseBody);
        // …and the real request logger was live during the round trip.
        expect(sourcesTouched).toContain(LEAK_SOURCES.logPino);
      } finally {
        await audit.uninstall();
      }
    },
    60_000,
  );

  // -------------------------------------------------------------------------
  // PRIMARY FLOW (needs Build 2 resolve + Build 3 broker).
  // -------------------------------------------------------------------------
  describe("primary flow", () => {
    it.todo(
      "authorize (Build 1) → resolve 200 with custodied token → mock inference via pinned upstream header → secret-free audit receipt → budget exhaustion denies BEFORE resolve → revoke ⇒ next forward CONNECTION_NOT_CONNECTED",
    );
  });

  // -------------------------------------------------------------------------
  // ADVERSARIAL — assertion & service auth (Build 2 resolve).
  // -------------------------------------------------------------------------
  describe("adversarial — assertion & service auth", () => {
    it.todo("tampered assertion (bit-flipped signature) → 401 ASSERTION_INVALID; no upstream call");
    it.todo("alg-confusion (header.alg != key alg) → 401 ASSERTION_INVALID");
    it.todo("expired assertion (exp in the past) → 401 ASSERTION_INVALID");
    it.todo("exp beyond the 120s cap → 401 ASSERTION_INVALID");
    it.todo("wrong aud / action / typ → 401 ASSERTION_INVALID");
    it.todo("replayed jti (same assertion twice) → 409 ASSERTION_REPLAY on the second");
    it.todo("foreign/cross-execution assertion (valid sig, jti bound to another executionId) → denied (409 ASSERTION_REPLAY / 403 EXECUTION_BINDING_MISMATCH)");
    it.todo("absent service credential → 401 SERVICE_AUTH_INVALID (before the handler runs)");
    it.todo("forged service credential (not in PROXY_INTERNAL_SERVICE_KEYS) → 401 SERVICE_AUTH_INVALID");
    it.todo("service credential present but assertion absent → 401 ASSERTION_INVALID");
  });

  // -------------------------------------------------------------------------
  // ADVERSARIAL — binding & custody integrity (Build 2 resolve).
  // -------------------------------------------------------------------------
  describe("adversarial — binding & custody integrity", () => {
    it.todo("binding mismatch: assertion companyId ≠ authorized record → 403 EXECUTION_BINDING_MISMATCH");
    it.todo("binding mismatch: assertion agentId ≠ authorized record → 403 EXECUTION_BINDING_MISMATCH");
    it.todo("binding mismatch: assertion runId ≠ authorized record → 403 EXECUTION_BINDING_MISMATCH");
    it.todo("binding mismatch: assertion credentialRefIntegrationId ≠ authorized record → 403 EXECUTION_BINDING_MISMATCH");
    it.todo("projection-integrity: projection.providerConnectionId not linked to the connection → 409 PROJECTION_INTEGRITY");
    it.todo("projection-integrity: projection.secretId diverges from connection.secretId → 409 PROJECTION_INTEGRITY");
    it.todo("connection revoked (status off 'connected') → 409 CONNECTION_NOT_CONNECTED on the very next forward (re-checked, never cached)");
    it.todo("projection status flipped to disconnected + secretId cleared → 409 CONNECTION_NOT_CONNECTED");
  });

  // -------------------------------------------------------------------------
  // ADVERSARIAL — liveness & lifecycle (Build 1 state machine + Build 2 gate).
  // -------------------------------------------------------------------------
  describe("adversarial — execution liveness", () => {
    it.todo("execution terminated → 403 EXECUTION_NOT_LIVE immediately on next forward");
    it.todo("execution cancelled → 403 EXECUTION_NOT_LIVE");
    it.todo("execution disconnected → denied (EXECUTION_NOT_LIVE / CONNECTION_NOT_CONNECTED)");
    it.todo("delayed forward AFTER terminal event → 403 EXECUTION_NOT_LIVE (no run-recency heuristic)");
    it.todo("heartbeat lapsed (now > authorizedUntil, no terminal event) → 403 EXECUTION_NOT_LIVE (fail-safe default-deny within ≤90s)");
  });

  // -------------------------------------------------------------------------
  // ADVERSARIAL — rate limits & fail-closed (Build 2 resolve).
  // -------------------------------------------------------------------------
  describe("adversarial — rate limits & fail-closed", () => {
    it.todo("per-execution rate cap exceeded → 429 RATE_LIMITED");
    it.todo("per-company rate cap exceeded → 429 RATE_LIMITED");
    it.todo("Paperclip unreachable (server down) → broker FAILS CLOSED: no upstream call, fixed error, no token");
    it.todo("secret store / dependency down → 503 RESOLVE_UNAVAILABLE (fail closed, never permissive)");
    it.todo("assertion-signing/verify material unavailable → broker denies the forward");
  });

  // -------------------------------------------------------------------------
  // ADVERSARIAL — assertion-key rotation (Build 2 verify via kid/JWKS).
  // -------------------------------------------------------------------------
  describe("adversarial — assertion-key rotation", () => {
    it.todo("rotate signing key (new kid) → assertions under the OLD kid rejected once retired; NEW kid accepted");
    it.todo("assertion minted under kid A, verified while Paperclip advertises kid B only → 401 ASSERTION_INVALID");
    it.todo("service-identity revocation (allowlist removal) blocks ALL resolutions immediately");
  });

  // -------------------------------------------------------------------------
  // LIFECYCLE STATE MACHINE — Build 1 provider-executions ingest.
  // -------------------------------------------------------------------------
  describe("lifecycle state machine (Build 1)", () => {
    it.todo("reordered event: heartbeat/authorize with sequence ≤ stored.sequence is a no-op (record unchanged)");
    it.todo("duplicate event: same idempotencyKey applied once → no-op on replay");
    it.todo("terminal-reopen: a delayed 'started'/'heartbeat'/re-'authorize' after TERMINATED cannot reopen (irreversible)");
    it.todo("heartbeat-loss: authorizedUntil expires ⇒ subsequent resolve default-denies without a terminal event");
    it.todo("old-attempt assertion: assertion names a superseded attemptId ⇒ no matching AUTHORIZED record ⇒ denied");
    it.todo("retry: a new attemptId is a DISTINCT authorization record with its own authorize (old-attempt assertions never match)");
    it.todo("restart / multi-replica: authorization is durable in Paperclip ⇒ the next forward re-mints + re-resolves unaffected");
  });

  // -------------------------------------------------------------------------
  // LEAK-AUDIT (composed) — the guardrail applied to a REAL resolve 200.
  // -------------------------------------------------------------------------
  describe("leak-audit (composed, over a real resolve 200)", () => {
    it.todo(
      "on a successful resolve, the custodied token appears in EXACTLY the sanctioned channels (resolve 200 S2S body + pinned upstream Authorization header) and in NONE of: pino logs (incl. 4xx/5xx request-body path), stdout/stderr, console, OTLP spans, error serializer output, audit/receipt rows, the test reporter output, or the worker-facing response/env",
    );
    it.todo("secret-free receipt: the resolution audit row carries {executionId, attemptId, companyId, agentId, runId, integrationId, jti, outcome, ts} and NEVER the token");
    it.todo("error paths (every 4xx/5xx above) never serialize the token into the response body, res.__errorContext, or the logger");
    it.todo("worker isolation: the resolved credential never reaches the worker (loopback base-URL only; assertion key + service credential live only in the broker)");
  });
});
